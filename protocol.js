export const PROTOCOL = "QFT2";
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const PBKDF2_ITERATIONS = 160000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

export function crc32Text(value) {
  return crc32(textEncoder.encode(value));
}

export function bytesToBase64(bytes) {
  let binary = "";
  const stride = 0x8000;
  for (let i = 0; i < bytes.length; i += stride) {
    const slice = bytes.subarray(i, Math.min(i + stride, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function utf8ToBase64(value) {
  return bytesToBase64(textEncoder.encode(value));
}

export function base64ToUtf8(value) {
  return textDecoder.decode(base64ToBytes(value));
}

export async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error("Web Crypto is unavailable in this browser context.");
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", source);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else {
    for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

export function createTransferId() {
  return bytesToBase64(randomBytes(9)).replace(/[+/=]/g, "").slice(0, 12).toUpperCase();
}

async function deriveAesKey(passphrase, salt, usage) {
  const material = await globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return globalThis.crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage]
  );
}

export async function encryptBytes(plainBytes, passphrase) {
  if (!passphrase) return { bytes: plainBytes, encrypted: false, salt: null, iv: null };
  if (!globalThis.crypto?.subtle) throw new Error("Encryption requires Web Crypto in an HTTPS or localhost context.");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveAesKey(passphrase, salt, "encrypt");
  const encrypted = await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainBytes);
  return { bytes: new Uint8Array(encrypted), encrypted: true, salt, iv };
}

export async function decryptBytes(cipherBytes, passphrase, salt, iv) {
  if (!passphrase) throw new Error("Enter the same passphrase used by the sender.");
  if (!globalThis.crypto?.subtle) throw new Error("Decryption requires Web Crypto in an HTTPS or localhost context.");
  try {
    const key = await deriveAesKey(passphrase, salt, "decrypt");
    const plain = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipherBytes);
    return new Uint8Array(plain);
  } catch {
    throw new Error("The passphrase is incorrect or the encrypted file is damaged.");
  }
}

export function makeHeaderFrame(id, metadata) {
  const json = JSON.stringify(metadata);
  const encoded = utf8ToBase64(json);
  return `${PROTOCOL}|H|${id}|${encoded}|${crc32Text(json)}`;
}

export function makeReadyFrame(nonce) {
  return `${PROTOCOL}|R|${nonce}`;
}

export function makeHeaderAckFrame(id, metadataCrc, nextIndex) {
  return `${PROTOCOL}|A|${id}|H|${metadataCrc}|${nextIndex}`;
}

export function makeDataFrame(id, index, total, payloadBytes) {
  const checksum = crc32(payloadBytes);
  return {
    raw: `${PROTOCOL}|D|${id}|${index}|${total}|${checksum}|${bytesToBase64(payloadBytes)}`,
    checksum
  };
}

export function makeDataAckFrame(id, index, checksum) {
  return `${PROTOCOL}|A|${id}|D|${index}|${checksum}`;
}

export function makeNakFrame(id, expected) {
  return `${PROTOCOL}|N|${id}|${expected}`;
}

export function makeEndFrame(id, total, payloadHash) {
  return `${PROTOCOL}|E|${id}|${total}|${payloadHash}`;
}

export function makeDoneFrame(id, status, payloadHash) {
  return `${PROTOCOL}|Z|${id}|${status}|${payloadHash}`;
}

export function parseFrame(rawValue) {
  if (typeof rawValue !== "string" || !rawValue.startsWith(`${PROTOCOL}|`)) return null;
  const parts = rawValue.split("|");
  const type = parts[1];

  try {
    if (type === "R" && parts.length >= 3) {
      return { type, nonce: parts[2], raw: rawValue };
    }
    if (type === "H" && parts.length >= 5) {
      const id = parts[2];
      const metadataJson = base64ToUtf8(parts[3]);
      const metadataCrc = parts[4];
      if (crc32Text(metadataJson) !== metadataCrc) return { type: "INVALID", reason: "header_crc" };
      const metadata = JSON.parse(metadataJson);
      return { type, id, metadata, metadataCrc, raw: rawValue };
    }
    if (type === "D" && parts.length >= 7) {
      const id = parts[2];
      const index = Number(parts[3]);
      const total = Number(parts[4]);
      const checksum = parts[5];
      const bytes = base64ToBytes(parts.slice(6).join("|"));
      return { type, id, index, total, checksum, bytes, raw: rawValue };
    }
    if (type === "A" && parts.length >= 6) {
      const id = parts[2];
      const ackType = parts[3];
      if (ackType === "H") return { type, id, ackType, metadataCrc: parts[4], nextIndex: Number(parts[5]), raw: rawValue };
      if (ackType === "D") return { type, id, ackType, index: Number(parts[4]), checksum: parts[5], raw: rawValue };
    }
    if (type === "N" && parts.length >= 4) {
      return { type, id: parts[2], expected: parts[3], raw: rawValue };
    }
    if (type === "E" && parts.length >= 5) {
      return { type, id: parts[2], total: Number(parts[3]), payloadHash: parts[4], raw: rawValue };
    }
    if (type === "Z" && parts.length >= 5) {
      return { type, id: parts[2], status: parts[3], payloadHash: parts[4], raw: rawValue };
    }
  } catch {
    return { type: "INVALID", reason: "parse" };
  }
  return null;
}

export function splitBytes(bytes, chunkSize) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(bytes.slice(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  if (chunks.length === 0) chunks.push(new Uint8Array(0));
  return chunks;
}

export function combineChunks(chunks, expectedSize = null) {
  const actualSize = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (expectedSize !== null && actualSize !== expectedSize) {
    throw new Error(`Chunk data size mismatch: expected ${expectedSize} bytes, received ${actualSize}.`);
  }
  const output = new Uint8Array(actualSize);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

export function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let size = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && size >= 1024; i += 1) {
    size /= 1024;
    unit = units[i];
  }
  return `${size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${unit}`;
}

export function formatDuration(secondsValue) {
  const seconds = Math.max(0, Math.floor(secondsValue || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
}

export function safeFilename(value) {
  const cleaned = String(value || "received-file")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned || "received-file";
}

export function validateMetadata(metadata) {
  if (!metadata || metadata.version !== 2) return false;
  const numeric = [metadata.total, metadata.payloadSize, metadata.originalSize, metadata.chunkSize];
  if (numeric.some(value => !Number.isInteger(value) || value < 0)) return false;
  if (metadata.originalSize > MAX_FILE_BYTES || metadata.payloadSize > MAX_FILE_BYTES + 16) return false;
  if (metadata.chunkSize < 64 || metadata.chunkSize > 1200) return false;
  const expectedTotal = Math.max(1, Math.ceil(metadata.payloadSize / metadata.chunkSize));
  if (metadata.total !== expectedTotal) return false;
  if (typeof metadata.name !== "string" || metadata.name.length < 1 || metadata.name.length > 260) return false;
  if (typeof metadata.mime !== "string" || metadata.mime.length > 160) return false;
  if (!/^[a-f0-9]{64}$/.test(metadata.payloadHash || "")) return false;
  if (!/^[a-f0-9]{64}$/.test(metadata.plainHash || "")) return false;
  if (typeof metadata.encrypted !== "boolean") return false;
  if (metadata.encrypted) {
    if (metadata.payloadSize !== metadata.originalSize + 16) return false;
    try {
      if (base64ToBytes(metadata.salt || "").length !== 16) return false;
      if (base64ToBytes(metadata.iv || "").length !== 12) return false;
    } catch {
      return false;
    }
  } else {
    if (metadata.payloadSize !== metadata.originalSize) return false;
    if (metadata.salt || metadata.iv) return false;
  }
  return true;
}
