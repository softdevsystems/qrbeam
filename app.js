import {
  MAX_FILE_BYTES,
  base64ToBytes,
  bytesToBase64,
  combineChunks,
  createTransferId,
  crc32,
  crc32Text,
  decryptBytes,
  encryptBytes,
  formatBytes,
  formatDuration,
  makeDataAckFrame,
  makeDataFrame,
  makeDoneFrame,
  makeEndFrame,
  makeHeaderAckFrame,
  makeHeaderFrame,
  makeNakFrame,
  makeReadyFrame,
  parseFrame,
  randomBytes,
  safeFilename,
  sha256Hex,
  splitBytes,
  validateMetadata
} from "./protocol.js";

const CDN_DEPENDENCIES = [
  "https://cdn.jsdelivr.net/npm/qrcode-generator@2.0.4/dist/qrcode.js",
  "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js"
];

const $ = selector => document.querySelector(selector);
const $$ = selector => Array.from(document.querySelectorAll(selector));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function setMessage(element, text, type = "") {
  element.textContent = text;
  element.className = `message-box${type ? ` ${type}` : ""}`;
}

function setStatusDot(element, status = "") {
  element.className = `status-dot${status ? ` ${status}` : ""}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getChunkSize(profile) {
  return { reliable: 360, balanced: 560, fast: 760 }[profile] || 560;
}

function triggerHaptic() {
  try {
    if (navigator.vibrate) navigator.vibrate(18);
  } catch {
    // Vibration is optional.
  }
}

class QrRenderer {
  constructor(canvas, placeholder, label) {
    this.canvas = canvas;
    this.placeholder = placeholder;
    this.label = label;
    this.payload = "";
    this.currentLabel = "";
  }

  render(payload, label) {
    if (typeof window.qrcode !== "function") {
      throw new Error("The QR generator did not load. Connect to the internet once, reload, then reopen the installed app offline.");
    }
    this.payload = payload;
    this.currentLabel = label;
    QrRenderer.draw(this.canvas, payload);
    this.placeholder.hidden = true;
    this.label.textContent = label;
  }

  clear(label = "Not started") {
    const context = this.canvas.getContext("2d");
    context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.payload = "";
    this.currentLabel = label;
    this.placeholder.hidden = false;
    this.label.textContent = label;
  }

  copyTo(canvas) {
    if (!this.payload) return false;
    QrRenderer.draw(canvas, this.payload);
    return true;
  }

  static draw(canvas, payload) {
    const qr = window.qrcode(0, "L");
    qr.addData(payload, "Byte");
    qr.make();

    const context = canvas.getContext("2d", { alpha: false });
    const moduleCount = qr.getModuleCount();
    const quietZone = 4;
    const totalModules = moduleCount + quietZone * 2;
    const size = Math.min(canvas.width, canvas.height);
    const cell = Math.max(1, Math.floor(size / totalModules));
    const renderedSize = cell * totalModules;
    const offsetX = Math.floor((canvas.width - renderedSize) / 2);
    const offsetY = Math.floor((canvas.height - renderedSize) / 2);

    context.imageSmoothingEnabled = false;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#000000";

    for (let row = 0; row < moduleCount; row += 1) {
      for (let col = 0; col < moduleCount; col += 1) {
        if (qr.isDark(row, col)) {
          context.fillRect(
            offsetX + (col + quietZone) * cell,
            offsetY + (row + quietZone) * cell,
            cell,
            cell
          );
        }
      }
    }
  }
}

class CameraScanner {
  constructor({ video, canvas, placeholder, select, preferredFacing = "user" }) {
    this.video = video;
    this.canvas = canvas;
    this.placeholder = placeholder;
    this.select = select;
    this.preferredFacing = preferredFacing;
    this.stream = null;
    this.onCode = null;
    this.active = false;
    this.busy = false;
    this.scanTimer = null;
    this.detector = null;
    this.lastValue = "";
    this.lastValueAt = 0;
  }

  async start(onCode) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Camera access is unavailable. Open the app through HTTPS or localhost and allow camera permission.");
    }
    await this.stop();
    this.onCode = onCode;
    const selectedDevice = this.select.value;
    const videoConstraints = selectedDevice
      ? { deviceId: { exact: selectedDevice }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }
      : { facingMode: { ideal: this.preferredFacing }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };

    this.stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.placeholder.hidden = true;
    this.active = true;
    this.lastValue = "";
    this.lastValueAt = 0;
    await this.populateCameraList();
    await this.setupDetector();
    this.scheduleScan(80);
  }

  async setupDetector() {
    this.detector = null;
    if ("BarcodeDetector" in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (formats.includes("qr_code")) this.detector = new window.BarcodeDetector({ formats: ["qr_code"] });
      } catch {
        this.detector = null;
      }
    }
    if (!this.detector && typeof window.jsQR !== "function") {
      throw new Error("No QR scanner engine is available. Connect once to cache jsQR, then reload the app.");
    }
  }

  async populateCameraList() {
    try {
      const current = this.select.value;
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "videoinput");
      this.select.innerHTML = '<option value="">Front camera (recommended)</option>';
      devices.forEach((device, index) => {
        const option = document.createElement("option");
        option.value = device.deviceId;
        option.textContent = device.label || `Camera ${index + 1}`;
        this.select.appendChild(option);
      });
      if (current && devices.some(device => device.deviceId === current)) this.select.value = current;
    } catch {
      // Camera enumeration is optional after the stream is already active.
    }
  }

  scheduleScan(delay = 85) {
    clearTimeout(this.scanTimer);
    if (!this.active) return;
    this.scanTimer = setTimeout(() => this.scan(), delay);
  }

  async scan() {
    if (!this.active || this.busy || this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      this.scheduleScan(100);
      return;
    }
    this.busy = true;
    try {
      let value = null;
      if (this.detector) {
        const results = await this.detector.detect(this.video);
        value = results[0]?.rawValue || null;
      } else {
        const sourceWidth = this.video.videoWidth;
        const sourceHeight = this.video.videoHeight;
        if (sourceWidth && sourceHeight) {
          const maxWidth = 960;
          const scale = Math.min(1, maxWidth / sourceWidth);
          const width = Math.max(1, Math.floor(sourceWidth * scale));
          const height = Math.max(1, Math.floor(sourceHeight * scale));
          this.canvas.width = width;
          this.canvas.height = height;
          const context = this.canvas.getContext("2d", { willReadFrequently: true });
          context.drawImage(this.video, 0, 0, width, height);
          const image = context.getImageData(0, 0, width, height);
          const result = window.jsQR(image.data, width, height, { inversionAttempts: "dontInvert" });
          value = result?.data || null;
        }
      }

      if (value) {
        const now = performance.now();
        const isRepeatTooSoon = value === this.lastValue && now - this.lastValueAt < 800;
        if (!isRepeatTooSoon) {
          this.lastValue = value;
          this.lastValueAt = now;
          triggerHaptic();
          await this.onCode?.(value);
        }
      }
    } catch (error) {
      console.warn("QR scan attempt failed:", error);
    } finally {
      this.busy = false;
      this.scheduleScan(this.detector ? 90 : 70);
    }
  }

  async restart() {
    if (!this.active || !this.onCode) return;
    const callback = this.onCode;
    await this.start(callback);
  }

  async stop() {
    this.active = false;
    clearTimeout(this.scanTimer);
    this.scanTimer = null;
    if (this.stream) {
      this.stream.getTracks().forEach(track => track.stop());
      this.stream = null;
    }
    this.video.pause();
    this.video.srcObject = null;
    this.placeholder.hidden = false;
    this.busy = false;
  }
}

class WakeLockManager {
  constructor() {
    this.lock = null;
  }

  async request() {
    try {
      if ("wakeLock" in navigator && document.visibilityState === "visible") {
        this.lock = await navigator.wakeLock.request("screen");
      }
    } catch {
      this.lock = null;
    }
  }

  async release() {
    try {
      await this.lock?.release();
    } catch {
      // Ignore release failures.
    }
    this.lock = null;
  }
}

class SenderController {
  constructor() {
    this.file = null;
    this.transferId = null;
    this.metadata = null;
    this.metadataCrc = null;
    this.chunks = [];
    this.headerFrame = "";
    this.currentFrame = "";
    this.currentChecksum = "";
    this.currentIndex = 0;
    this.ackedCount = 0;
    this.state = "idle";
    this.resumeState = "idle";
    this.startedAt = 0;
    this.timer = null;
    this.preparing = false;
    this.wakeLock = new WakeLockManager();

    this.fileInput = $("#fileInput");
    this.dropZone = $("#dropZone");
    this.selectedCard = $("#selectedFileCard");
    this.selectedName = $("#selectedFileName");
    this.selectedMeta = $("#selectedFileMeta");
    this.passphrase = $("#senderPassphrase");
    this.profile = $("#transferProfile");
    this.prepareButton = $("#prepareSendButton");
    this.pauseButton = $("#pauseSendButton");
    this.cancelButton = $("#cancelSendButton");
    this.message = $("#senderMessage");
    this.statusDot = $("#senderStatusDot");
    this.progressText = $("#senderProgressText");
    this.progressPercent = $("#senderProgressPercent");
    this.progressBar = $("#senderProgressBar");
    this.stateStat = $("#senderStateStat");
    this.bytesStat = $("#senderBytesStat");
    this.rateStat = $("#senderRateStat");
    this.timeStat = $("#senderTimeStat");

    this.qr = new QrRenderer($("#senderQrCanvas"), $("#senderQrPlaceholder"), $("#senderFrameLabel"));
    this.scanner = new CameraScanner({
      video: $("#senderVideo"),
      canvas: $("#senderScanCanvas"),
      placeholder: $("#senderCameraPlaceholder"),
      select: $("#senderCameraSelect"),
      preferredFacing: "user"
    });

    this.bindEvents();
    this.updateProgress();
  }

  bindEvents() {
    this.fileInput.addEventListener("change", event => this.setFile(event.target.files?.[0] || null));
    $("#removeFileButton").addEventListener("click", () => this.setFile(null));
    this.prepareButton.addEventListener("click", () => this.prepareAndStart());
    this.pauseButton.addEventListener("click", () => this.togglePause());
    this.cancelButton.addEventListener("click", () => this.reset());
    this.scanner.select.addEventListener("change", () => this.restartCamera());

    ["dragenter", "dragover"].forEach(eventName => {
      this.dropZone.addEventListener(eventName, event => {
        event.preventDefault();
        this.dropZone.classList.add("dragover");
      });
    });
    ["dragleave", "drop"].forEach(eventName => {
      this.dropZone.addEventListener(eventName, event => {
        event.preventDefault();
        this.dropZone.classList.remove("dragover");
      });
    });
    this.dropZone.addEventListener("drop", event => this.setFile(event.dataTransfer?.files?.[0] || null));
  }

  setFile(file) {
    if (this.state !== "idle") return;
    if (!file) {
      this.file = null;
      this.fileInput.value = "";
      this.selectedCard.hidden = true;
      this.dropZone.hidden = false;
      setMessage(this.message, "Select a file, then start the sender camera.");
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setMessage(this.message, `This file is ${formatBytes(file.size)}. The app limit is ${formatBytes(MAX_FILE_BYTES)}.`, "error");
      this.fileInput.value = "";
      return;
    }
    this.file = file;
    this.selectedName.textContent = file.name;
    this.selectedMeta.textContent = `${formatBytes(file.size)} • ${file.type || "Unknown type"}`;
    this.selectedCard.hidden = false;
    this.dropZone.hidden = true;
    setMessage(this.message, "Ready to prepare the file. Both devices must keep this app open during transfer.");
  }

  async prepareAndStart() {
    if (this.preparing || this.state !== "idle") return;
    if (!this.file) {
      setMessage(this.message, "Select a file first.", "error");
      return;
    }
    if (!window.isSecureContext) {
      setMessage(this.message, "Open this app through HTTPS or localhost. Camera and encryption features may be blocked in an insecure context.", "error");
      return;
    }

    this.preparing = true;
    this.prepareButton.disabled = true;
    this.prepareButton.textContent = "Preparing file…";
    setMessage(this.message, "Reading, hashing, and dividing the file into QR-sized chunks…", "warning");
    setStatusDot(this.statusDot, "active");

    try {
      const originalBytes = new Uint8Array(await this.file.arrayBuffer());
      const plainHash = await sha256Hex(originalBytes);
      const encryptedResult = await encryptBytes(originalBytes, this.passphrase.value);
      const payloadBytes = encryptedResult.bytes;
      const payloadHash = await sha256Hex(payloadBytes);
      const chunkSize = getChunkSize(this.profile.value);
      this.chunks = splitBytes(payloadBytes, chunkSize);
      this.transferId = createTransferId();
      this.metadata = {
        version: 2,
        name: safeFilename(this.file.name),
        mime: this.file.type || "application/octet-stream",
        originalSize: originalBytes.length,
        payloadSize: payloadBytes.length,
        chunkSize,
        total: this.chunks.length,
        encrypted: encryptedResult.encrypted,
        salt: encryptedResult.salt ? bytesToBase64(encryptedResult.salt) : "",
        iv: encryptedResult.iv ? bytesToBase64(encryptedResult.iv) : "",
        payloadHash,
        plainHash
      };
      const metadataJson = JSON.stringify(this.metadata);
      this.metadataCrc = crc32Text(metadataJson);
      this.headerFrame = makeHeaderFrame(this.transferId, this.metadata);
      this.currentIndex = 0;
      this.ackedCount = 0;
      this.startedAt = performance.now();
      this.state = "header";
      this.showHeader();
      await this.scanner.start(raw => this.handleScannedFrame(raw));
      await this.wakeLock.request();
      this.startTimer();
      this.prepareButton.hidden = true;
      this.pauseButton.hidden = false;
      this.cancelButton.hidden = false;
      this.passphrase.disabled = true;
      this.profile.disabled = true;
      setMessage(this.message, "Sender started. Keep this QR visible to the receiver while this camera scans its acknowledgment QR.", "success");
    } catch (error) {
      console.error(error);
      this.state = "idle";
      setStatusDot(this.statusDot, "error");
      setMessage(this.message, error.message || "The sender could not start.", "error");
      await this.scanner.stop();
      await this.wakeLock.release();
    } finally {
      this.preparing = false;
      this.prepareButton.disabled = false;
      this.prepareButton.textContent = "Prepare & Start Sending";
    }
  }

  showHeader() {
    this.state = "header";
    this.currentFrame = this.headerFrame;
    this.currentChecksum = "";
    this.qr.render(this.currentFrame, `File header • Transfer ${this.transferId}`);
    this.stateStat.textContent = "Waiting for header ACK";
  }

  showData(index) {
    this.currentIndex = clamp(index, 0, this.chunks.length - 1);
    const frame = makeDataFrame(this.transferId, this.currentIndex, this.chunks.length, this.chunks[this.currentIndex]);
    this.currentFrame = frame.raw;
    this.currentChecksum = frame.checksum;
    this.state = "data";
    this.qr.render(this.currentFrame, `Chunk ${this.currentIndex + 1} of ${this.chunks.length}`);
    this.stateStat.textContent = `Waiting for chunk ${this.currentIndex + 1} ACK`;
  }

  showEnd() {
    this.state = "end";
    this.currentFrame = makeEndFrame(this.transferId, this.chunks.length, this.metadata.payloadHash);
    this.currentChecksum = "";
    this.qr.render(this.currentFrame, "All chunks sent • Waiting for final verification");
    this.stateStat.textContent = "Final verification";
    this.updateProgress();
  }

  async handleScannedFrame(raw) {
    if (["idle", "paused", "complete"].includes(this.state)) return;
    const frame = parseFrame(raw);
    if (!frame || frame.type === "INVALID") return;

    if (frame.type === "N" && frame.id === this.transferId) {
      if (frame.expected === "H") {
        setMessage(this.message, "Receiver requested the file header again. Resending it now.", "warning");
        this.showHeader();
        return;
      }
      const expected = Number(frame.expected);
      if (Number.isInteger(expected) && expected >= 0 && expected < this.chunks.length) {
        this.ackedCount = Math.min(this.ackedCount, expected);
        setMessage(this.message, `Receiver requested chunk ${expected + 1}. Rewinding to that chunk.`, "warning");
        this.showData(expected);
        this.updateProgress();
      }
      return;
    }

    if (this.state === "header" && frame.type === "A" && frame.ackType === "H") {
      if (frame.id !== this.transferId || frame.metadataCrc !== this.metadataCrc) return;
      const nextIndex = clamp(Number.isInteger(frame.nextIndex) ? frame.nextIndex : 0, 0, this.chunks.length);
      this.ackedCount = nextIndex;
      this.updateProgress();
      if (nextIndex >= this.chunks.length) this.showEnd();
      else this.showData(nextIndex);
      setMessage(this.message, nextIndex ? `Receiver resumed at chunk ${nextIndex + 1}.` : "Receiver accepted the file header. Sending file chunks now.", "success");
      return;
    }

    if (this.state === "data" && frame.type === "A" && frame.ackType === "D") {
      if (frame.id !== this.transferId || frame.index !== this.currentIndex || frame.checksum !== this.currentChecksum) return;
      this.ackedCount = this.currentIndex + 1;
      this.updateProgress();
      if (this.ackedCount >= this.chunks.length) this.showEnd();
      else this.showData(this.ackedCount);
      return;
    }

    if (this.state === "end" && frame.type === "Z") {
      if (frame.id !== this.transferId || frame.payloadHash !== this.metadata.payloadHash) return;
      if (frame.status === "OK") await this.complete();
      else setMessage(this.message, "Receiver reported a final verification failure. Keep both devices open or restart the transfer.", "error");
    }
  }

  updateProgress() {
    const total = this.chunks.length || 0;
    const count = Math.min(this.ackedCount, total);
    const percent = total ? (count / total) * 100 : 0;
    const transferred = this.metadata ? Math.min(this.metadata.payloadSize, count * this.metadata.chunkSize) : 0;
    const elapsed = this.startedAt ? (performance.now() - this.startedAt) / 1000 : 0;
    const rate = elapsed > 0 && transferred > 0 ? transferred / elapsed : 0;

    this.progressText.textContent = `${count} of ${total} chunks acknowledged`;
    this.progressPercent.textContent = `${Math.round(percent)}%`;
    this.progressBar.style.width = `${percent}%`;
    this.bytesStat.textContent = formatBytes(transferred);
    this.rateStat.textContent = rate ? `${formatBytes(rate)}/s` : "—";
    this.timeStat.textContent = formatDuration(elapsed);
    if (this.state === "idle") this.stateStat.textContent = "Idle";
  }

  startTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.updateProgress(), 500);
  }

  async togglePause() {
    if (this.state === "paused") {
      try {
        await this.scanner.start(raw => this.handleScannedFrame(raw));
        this.state = this.resumeState;
        this.pauseButton.textContent = "Pause";
        setMessage(this.message, "Sender resumed. The current QR remains unchanged until the receiver acknowledges it.", "success");
        await this.wakeLock.request();
      } catch (error) {
        setMessage(this.message, error.message, "error");
      }
      return;
    }
    if (["idle", "complete"].includes(this.state)) return;
    this.resumeState = this.state;
    this.state = "paused";
    await this.scanner.stop();
    await this.wakeLock.release();
    this.pauseButton.textContent = "Resume";
    this.stateStat.textContent = "Paused";
    setMessage(this.message, "Sender paused. The current QR stays visible and no acknowledgments are processed.", "warning");
  }

  async restartCamera() {
    if (!this.scanner.active || this.state === "paused") return;
    try {
      await this.scanner.restart();
      setMessage(this.message, "Sender camera changed successfully.", "success");
    } catch (error) {
      setMessage(this.message, error.message, "error");
    }
  }

  async complete() {
    this.state = "complete";
    this.ackedCount = this.chunks.length;
    this.updateProgress();
    this.progressBar.style.width = "100%";
    this.progressPercent.textContent = "100%";
    this.stateStat.textContent = "Completed";
    setMessage(this.message, "Transfer complete. The receiver verified the full payload and returned its final acknowledgment.", "success");
    setStatusDot(this.statusDot, "active");
    this.pauseButton.hidden = true;
    await this.scanner.stop();
    await this.wakeLock.release();
    clearInterval(this.timer);
  }

  async reset() {
    await this.scanner.stop();
    await this.wakeLock.release();
    clearInterval(this.timer);
    this.timer = null;
    this.transferId = null;
    this.metadata = null;
    this.metadataCrc = null;
    this.chunks = [];
    this.headerFrame = "";
    this.currentFrame = "";
    this.currentChecksum = "";
    this.currentIndex = 0;
    this.ackedCount = 0;
    this.state = "idle";
    this.resumeState = "idle";
    this.startedAt = 0;
    this.qr.clear();
    this.prepareButton.hidden = false;
    this.prepareButton.disabled = false;
    this.prepareButton.textContent = "Prepare & Start Sending";
    this.pauseButton.hidden = true;
    this.pauseButton.textContent = "Pause";
    this.cancelButton.hidden = true;
    this.passphrase.disabled = false;
    this.profile.disabled = false;
    setStatusDot(this.statusDot);
    setMessage(this.message, this.file ? "File still selected. Start again when the receiver is ready." : "Select a file, then start the sender camera.");
    this.updateProgress();
  }
}

class ReceiverController {
  constructor() {
    this.transferId = null;
    this.metadata = null;
    this.metadataCrc = null;
    this.chunks = [];
    this.chunkChecksums = [];
    this.payloadBytes = null;
    this.state = "idle";
    this.resumeState = "idle";
    this.startedAt = 0;
    this.timer = null;
    this.finalizing = false;
    this.downloadUrl = null;
    this.currentFrame = "";
    this.wakeLock = new WakeLockManager();

    this.passphrase = $("#receiverPassphrase");
    this.startButton = $("#startReceiveButton");
    this.pauseButton = $("#pauseReceiveButton");
    this.resetButton = $("#resetReceiveButton");
    this.unlockButton = $("#unlockFileButton");
    this.downloadButton = $("#downloadFileButton");
    this.message = $("#receiverMessage");
    this.statusDot = $("#receiverStatusDot");
    this.incomingCard = $("#incomingFileCard");
    this.incomingName = $("#incomingFileName");
    this.incomingMeta = $("#incomingFileMeta");
    this.progressText = $("#receiverProgressText");
    this.progressPercent = $("#receiverProgressPercent");
    this.progressBar = $("#receiverProgressBar");
    this.stateStat = $("#receiverStateStat");
    this.bytesStat = $("#receiverBytesStat");
    this.rateStat = $("#receiverRateStat");
    this.timeStat = $("#receiverTimeStat");

    this.qr = new QrRenderer($("#receiverQrCanvas"), $("#receiverQrPlaceholder"), $("#receiverFrameLabel"));
    this.scanner = new CameraScanner({
      video: $("#receiverVideo"),
      canvas: $("#receiverScanCanvas"),
      placeholder: $("#receiverCameraPlaceholder"),
      select: $("#receiverCameraSelect"),
      preferredFacing: "user"
    });

    this.bindEvents();
    this.updateProgress();
  }

  bindEvents() {
    this.startButton.addEventListener("click", () => this.start());
    this.pauseButton.addEventListener("click", () => this.togglePause());
    this.resetButton.addEventListener("click", () => this.reset());
    this.unlockButton.addEventListener("click", () => this.unlockFile());
    this.scanner.select.addEventListener("change", () => this.restartCamera());
  }

  async start() {
    if (this.state !== "idle") return;
    if (!window.isSecureContext) {
      setMessage(this.message, "Open this app through HTTPS or localhost. Camera access may be blocked in an insecure context.", "error");
      return;
    }
    this.state = "ready";
    this.startedAt = performance.now();
    this.showReady();
    setStatusDot(this.statusDot, "active");
    this.startButton.disabled = true;
    this.startButton.textContent = "Starting camera…";
    try {
      await this.scanner.start(raw => this.handleScannedFrame(raw));
      await this.wakeLock.request();
      this.startTimer();
      this.startButton.hidden = true;
      this.pauseButton.hidden = false;
      this.resetButton.hidden = false;
      this.stateStat.textContent = "Waiting for sender";
      setMessage(this.message, "Receiver is ready. Point this camera at the sender QR and let the sender camera see this acknowledgment QR.", "success");
    } catch (error) {
      await this.scanner.stop();
      this.state = "idle";
      setStatusDot(this.statusDot, "error");
      setMessage(this.message, error.message || "The receiver camera could not start.", "error");
      this.qr.clear();
    } finally {
      this.startButton.disabled = false;
      this.startButton.textContent = "Start Receiver";
    }
  }

  showReady() {
    this.currentFrame = makeReadyFrame(bytesToBase64(randomBytes(6)).replace(/[+/=]/g, ""));
    this.qr.render(this.currentFrame, "Receiver ready • Show this QR to sender");
  }

  showFrame(raw, label) {
    this.currentFrame = raw;
    this.qr.render(raw, label);
  }

  async handleScannedFrame(raw) {
    if (["idle", "paused"].includes(this.state) || this.finalizing) return;
    const frame = parseFrame(raw);
    if (!frame || frame.type === "INVALID") return;

    if (frame.type === "H") {
      await this.handleHeader(frame);
      return;
    }
    if (frame.type === "D") {
      this.handleData(frame);
      return;
    }
    if (frame.type === "E") {
      await this.handleEnd(frame);
    }
  }

  async handleHeader(frame) {
    if (!validateMetadata(frame.metadata)) {
      setMessage(this.message, "A file header was detected but its metadata is invalid.", "error");
      return;
    }

    const isSameTransfer = frame.id === this.transferId && frame.metadataCrc === this.metadataCrc;
    if (!isSameTransfer) {
      this.clearDownload();
      this.transferId = frame.id;
      this.metadata = frame.metadata;
      this.metadataCrc = frame.metadataCrc;
      this.chunks = [];
      this.chunkChecksums = [];
      this.payloadBytes = null;
      this.startedAt = performance.now();
      this.incomingName.textContent = this.metadata.name;
      this.incomingMeta.textContent = `${formatBytes(this.metadata.originalSize)} • ${this.metadata.total} chunks${this.metadata.encrypted ? " • Encrypted" : ""}`;
      this.incomingCard.hidden = false;
      this.unlockButton.hidden = true;
      this.downloadButton.hidden = true;
    }

    this.state = "receiving";
    const ack = makeHeaderAckFrame(this.transferId, this.metadataCrc, this.chunks.length);
    this.showFrame(ack, `Header accepted • Next chunk ${this.chunks.length + 1}`);
    this.stateStat.textContent = "Receiving chunks";
    setMessage(this.message, this.chunks.length ? `File header recognized. Resuming from chunk ${this.chunks.length + 1}.` : "File header accepted. Waiting for the first data chunk.", "success");
    this.updateProgress();
  }

  handleData(frame) {
    if (!this.metadata || frame.id !== this.transferId) {
      this.showFrame(makeNakFrame(frame.id, "H"), "Header required");
      setMessage(this.message, "A data chunk arrived before its file header. Asking the sender to resend the header.", "warning");
      return;
    }
    if (frame.total !== this.metadata.total) {
      this.showFrame(makeNakFrame(this.transferId, String(this.chunks.length)), `Expected chunk ${this.chunks.length + 1}`);
      return;
    }

    const expected = this.chunks.length;
    if (frame.index < expected) {
      const knownChecksum = this.chunkChecksums[frame.index];
      if (knownChecksum) this.showFrame(makeDataAckFrame(this.transferId, frame.index, knownChecksum), `Chunk ${frame.index + 1} already received`);
      return;
    }
    if (frame.index > expected) {
      this.showFrame(makeNakFrame(this.transferId, String(expected)), `Missing chunk ${expected + 1}`);
      setMessage(this.message, `Chunk ${frame.index + 1} arrived out of order. Requesting chunk ${expected + 1}.`, "warning");
      return;
    }

    const expectedLength = expected === this.metadata.total - 1
      ? this.metadata.payloadSize - (this.metadata.chunkSize * (this.metadata.total - 1))
      : this.metadata.chunkSize;
    if (frame.bytes.length !== expectedLength) {
      this.showFrame(makeNakFrame(this.transferId, String(expected)), `Chunk ${expected + 1} has an invalid size`);
      setMessage(this.message, `Chunk ${expected + 1} has an invalid byte length. Asking the sender to show it again.`, "warning");
      return;
    }

    const actualChecksum = crc32(frame.bytes);
    if (actualChecksum !== frame.checksum) {
      this.showFrame(makeNakFrame(this.transferId, String(expected)), `Chunk ${expected + 1} failed CRC`);
      setMessage(this.message, `Chunk ${expected + 1} failed its CRC-32 check. Asking the sender to show it again.`, "warning");
      return;
    }

    this.chunks.push(frame.bytes);
    this.chunkChecksums.push(frame.checksum);
    this.showFrame(makeDataAckFrame(this.transferId, frame.index, frame.checksum), `Acknowledged chunk ${frame.index + 1} of ${frame.total}`);
    this.state = "receiving";
    this.updateProgress();
    setMessage(this.message, `Received chunk ${frame.index + 1} of ${frame.total}.`, "success");
  }

  async handleEnd(frame) {
    if (!this.metadata || frame.id !== this.transferId) {
      this.showFrame(makeNakFrame(frame.id, "H"), "Header required");
      return;
    }
    if (this.chunks.length < this.metadata.total) {
      this.showFrame(makeNakFrame(this.transferId, String(this.chunks.length)), `Missing chunk ${this.chunks.length + 1}`);
      setMessage(this.message, `The sender reached the end, but chunk ${this.chunks.length + 1} is still missing.`, "warning");
      return;
    }
    if (this.state === "received" && this.payloadBytes) {
      this.showFrame(makeDoneFrame(this.transferId, "OK", this.metadata.payloadHash), "Payload verified • Transfer complete");
      return;
    }

    this.finalizing = true;
    this.state = "verifying";
    this.stateStat.textContent = "Verifying SHA-256";
    setMessage(this.message, "All chunks received. Verifying the complete payload…", "warning");
    try {
      const payload = combineChunks(this.chunks, this.metadata.payloadSize);
      if (payload.length !== this.metadata.payloadSize) throw new Error("The rebuilt payload has an unexpected size.");
      const payloadHash = await sha256Hex(payload);
      if (payloadHash !== this.metadata.payloadHash || frame.payloadHash !== this.metadata.payloadHash) {
        this.chunks = [];
        this.chunkChecksums = [];
        this.showFrame(makeNakFrame(this.transferId, "0"), "Payload mismatch • Restarting chunks");
        this.state = "receiving";
        setMessage(this.message, "The final SHA-256 check failed. The receiver cleared the chunks and requested a retransmission.", "error");
        this.updateProgress();
        return;
      }

      this.payloadBytes = payload;
      this.state = "received";
      this.showFrame(makeDoneFrame(this.transferId, "OK", this.metadata.payloadHash), "Payload verified • Transfer complete");
      this.stateStat.textContent = this.metadata.encrypted ? "Received — locked" : "Completed";
      this.updateProgress(true);
      if (this.metadata.encrypted) {
        this.unlockButton.hidden = false;
        setMessage(this.message, "Transfer verified. Enter the sender’s passphrase and select Unlock Encrypted File.", "success");
      } else {
        await this.createDownload(this.payloadBytes);
        setMessage(this.message, "Transfer verified. The received file is ready to download.", "success");
      }
    } catch (error) {
      setMessage(this.message, error.message || "The completed payload could not be verified.", "error");
      this.state = "receiving";
    } finally {
      this.finalizing = false;
    }
  }

  async unlockFile() {
    if (!this.payloadBytes || !this.metadata?.encrypted) return;
    this.unlockButton.disabled = true;
    this.unlockButton.textContent = "Unlocking…";
    setMessage(this.message, "Deriving the key and decrypting the received payload…", "warning");
    try {
      const salt = base64ToBytes(this.metadata.salt);
      const iv = base64ToBytes(this.metadata.iv);
      const plain = await decryptBytes(this.payloadBytes, this.passphrase.value, salt, iv);
      const plainHash = await sha256Hex(plain);
      if (plainHash !== this.metadata.plainHash || plain.length !== this.metadata.originalSize) {
        throw new Error("The decrypted file did not pass its final SHA-256 or size check.");
      }
      await this.createDownload(plain);
      this.unlockButton.hidden = true;
      this.stateStat.textContent = "Completed";
      setMessage(this.message, "Passphrase accepted. The decrypted file is verified and ready to download.", "success");
    } catch (error) {
      setMessage(this.message, error.message, "error");
    } finally {
      this.unlockButton.disabled = false;
      this.unlockButton.textContent = "Unlock Encrypted File";
    }
  }

  async createDownload(bytes) {
    this.clearDownload();
    const blob = new Blob([bytes], { type: this.metadata.mime || "application/octet-stream" });
    this.downloadUrl = URL.createObjectURL(blob);
    this.downloadButton.href = this.downloadUrl;
    this.downloadButton.download = safeFilename(this.metadata.name);
    this.downloadButton.textContent = `Download ${safeFilename(this.metadata.name)}`;
    this.downloadButton.hidden = false;
  }

  clearDownload() {
    if (this.downloadUrl) URL.revokeObjectURL(this.downloadUrl);
    this.downloadUrl = null;
    this.downloadButton.href = "#";
    this.downloadButton.hidden = true;
  }

  updateProgress(forceComplete = false) {
    const total = this.metadata?.total || 0;
    const count = forceComplete ? total : Math.min(this.chunks.length, total);
    const percent = total ? (count / total) * 100 : 0;
    const received = this.metadata ? Math.min(this.metadata.payloadSize, count * this.metadata.chunkSize) : 0;
    const elapsed = this.startedAt ? (performance.now() - this.startedAt) / 1000 : 0;
    const rate = elapsed > 0 && received > 0 ? received / elapsed : 0;

    this.progressText.textContent = `${count} of ${total} chunks received`;
    this.progressPercent.textContent = `${Math.round(percent)}%`;
    this.progressBar.style.width = `${percent}%`;
    this.bytesStat.textContent = formatBytes(received);
    this.rateStat.textContent = rate ? `${formatBytes(rate)}/s` : "—";
    this.timeStat.textContent = formatDuration(elapsed);
    if (this.state === "idle") this.stateStat.textContent = "Idle";
  }

  startTimer() {
    clearInterval(this.timer);
    this.timer = setInterval(() => this.updateProgress(this.state === "received"), 500);
  }

  async togglePause() {
    if (this.state === "paused") {
      try {
        await this.scanner.start(raw => this.handleScannedFrame(raw));
        this.state = this.resumeState;
        this.pauseButton.textContent = "Pause";
        setMessage(this.message, "Receiver resumed. Continue showing the current acknowledgment QR to the sender.", "success");
        await this.wakeLock.request();
      } catch (error) {
        setMessage(this.message, error.message, "error");
      }
      return;
    }
    if (this.state === "idle") return;
    this.resumeState = this.state;
    this.state = "paused";
    await this.scanner.stop();
    await this.wakeLock.release();
    this.pauseButton.textContent = "Resume";
    this.stateStat.textContent = "Paused";
    setMessage(this.message, "Receiver paused. Received chunks remain in memory while this page stays open.", "warning");
  }

  async restartCamera() {
    if (!this.scanner.active || this.state === "paused") return;
    try {
      await this.scanner.restart();
      setMessage(this.message, "Receiver camera changed successfully.", "success");
    } catch (error) {
      setMessage(this.message, error.message, "error");
    }
  }

  async reset() {
    await this.scanner.stop();
    await this.wakeLock.release();
    clearInterval(this.timer);
    this.timer = null;
    this.clearDownload();
    this.transferId = null;
    this.metadata = null;
    this.metadataCrc = null;
    this.chunks = [];
    this.chunkChecksums = [];
    this.payloadBytes = null;
    this.state = "idle";
    this.resumeState = "idle";
    this.startedAt = 0;
    this.finalizing = false;
    this.currentFrame = "";
    this.qr.clear();
    this.startButton.hidden = false;
    this.startButton.disabled = false;
    this.startButton.textContent = "Start Receiver";
    this.pauseButton.hidden = true;
    this.pauseButton.textContent = "Pause";
    this.resetButton.hidden = true;
    this.unlockButton.hidden = true;
    this.incomingCard.hidden = true;
    setStatusDot(this.statusDot);
    setMessage(this.message, "Start the camera, then point it toward the sender’s QR.");
    this.updateProgress();
  }
}

const sender = new SenderController();
const receiver = new ReceiverController();

function setupRoleTabs() {
  $$("[data-role-tab]").forEach(button => {
    button.addEventListener("click", () => {
      const role = button.dataset.roleTab;
      $$("[data-role-tab]").forEach(item => item.classList.toggle("active", item === button));
      const sendActive = role === "send";
      $("#sendPanel").hidden = !sendActive;
      $("#receivePanel").hidden = sendActive;
      $("#sendPanel").classList.toggle("active", sendActive);
      $("#receivePanel").classList.toggle("active", !sendActive);
    });
  });
}

function setupPasswordToggles() {
  $$("[data-password-target]").forEach(button => {
    button.addEventListener("click", () => {
      const input = document.getElementById(button.dataset.passwordTarget);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Hide" : "Show";
    });
  });
}

function setupFullscreen() {
  const modal = $("#fullscreenQrModal");
  const canvas = $("#fullscreenQrCanvas");
  const label = $("#fullscreenQrLabel");

  const open = renderer => {
    if (!renderer.copyTo(canvas)) return;
    label.textContent = renderer.currentLabel;
    modal.hidden = false;
    document.body.style.overflow = "hidden";
    modal.requestFullscreen?.().catch(() => {});
  };
  const close = async () => {
    modal.hidden = true;
    document.body.style.overflow = "";
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  };

  $("#senderFullscreenButton").addEventListener("click", () => open(sender.qr));
  $("#receiverFullscreenButton").addEventListener("click", () => open(receiver.qr));
  $("#closeFullscreenButton").addEventListener("click", close);
  modal.addEventListener("click", event => { if (event.target === modal) close(); });
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && !modal.hidden) {
      modal.hidden = true;
      document.body.style.overflow = "";
    }
  });
}

function setupNetworkStatus() {
  const badge = $("#networkBadge");
  const update = () => {
    if (navigator.onLine) {
      badge.textContent = "Online setup available";
      badge.className = "badge badge-online";
    } else {
      badge.textContent = "Offline mode";
      badge.className = "badge badge-offline";
    }
  };
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  update();
}

function setupInstallPrompt() {
  const button = $("#installButton");
  let deferredPrompt = null;
  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredPrompt = event;
    button.hidden = false;
  });
  button.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    button.hidden = true;
  });
  window.addEventListener("appinstalled", () => { button.hidden = true; });
}

async function cacheExternalDependencies() {
  if (!("caches" in window) || !navigator.onLine) return;
  try {
    const cache = await caches.open("qr-beam-external-v1");
    await Promise.allSettled(CDN_DEPENDENCIES.map(async url => {
      const response = await fetch(url, { mode: "cors", cache: "reload" });
      if (response.ok) await cache.put(url, response.clone());
    }));
  } catch (error) {
    console.warn("External dependency cache failed:", error);
  }
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    await cacheExternalDependencies();
  } catch (error) {
    console.warn("Service worker registration failed:", error);
  }
}

async function runSelfTest() {
  const element = $("#selfTestStatus");
  try {
    if (crc32(new TextEncoder().encode("123456789")) !== "cbf43926") throw new Error("CRC-32 test failed");
    const metadata = {
      version: 2,
      name: "self-test.txt",
      mime: "text/plain",
      originalSize: 4,
      payloadSize: 4,
      chunkSize: 360,
      total: 1,
      encrypted: false,
      salt: "",
      iv: "",
      payloadHash: "a".repeat(64),
      plainHash: "b".repeat(64)
    };
    const header = makeHeaderFrame("TEST123", metadata);
    const parsed = parseFrame(header);
    if (!parsed || parsed.type !== "H" || parsed.metadata.name !== metadata.name) throw new Error("Frame round-trip failed");
    const data = makeDataFrame("TEST123", 0, 1, new Uint8Array([1, 2, 3, 4]));
    const parsedData = parseFrame(data.raw);
    if (!parsedData || parsedData.checksum !== data.checksum || parsedData.bytes[3] !== 4) throw new Error("Data frame test failed");
    element.textContent = "Protocol self-test passed";
    element.style.color = "var(--success)";
  } catch (error) {
    element.textContent = `Protocol self-test failed: ${error.message}`;
    element.style.color = "var(--danger)";
  }
}

function setupVisibilityWakeLock() {
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible") return;
    if (!["idle", "paused", "complete"].includes(sender.state)) await sender.wakeLock.request();
    if (!["idle", "paused"].includes(receiver.state)) await receiver.wakeLock.request();
  });
}

setupRoleTabs();
setupPasswordToggles();
setupFullscreen();
setupNetworkStatus();
setupInstallPrompt();
setupVisibilityWakeLock();
runSelfTest();
registerServiceWorker();
