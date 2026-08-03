# QR Beam

QR Beam is a static progressive web app that transfers a file optically between two devices. During a transfer, file data travels only through QR codes displayed on one screen and scanned by the other device's camera. It does not open a Wi-Fi, Bluetooth, mobile-data, WebRTC, WebSocket, or server transfer channel.

## Important limitation

This is not a fast replacement for Wi-Fi Direct, Nearby Share, AirDrop, or Bluetooth. Every file is divided into hundreds or thousands of QR frames. It is intended for small files and radio-restricted situations. The source enforces a 20 MB ceiling, but practical transfers should normally be much smaller. Actual throughput depends on both cameras, both screens, distance, focus, glare, lighting, and browser performance.

## How the transfer works

1. Open the same installed app on both devices.
2. Place the devices so each front camera can see the other screen.
3. On the receiving device, select **Receive File** and start the receiver.
4. On the sending device, select **Send File**, choose a file, and start sending.
5. The sender displays a header or data QR and waits.
6. The receiver validates the frame and displays an acknowledgment QR.
7. The sender scans that acknowledgment before advancing to the next chunk.
8. At the end, the receiver rebuilds the file and checks the complete SHA-256 hash before enabling download.

The stop-and-wait handshake supports duplicate rejection, CRC-32 validation per data frame, a final SHA-256 check, retry requests, and resume from the receiver's next missing chunk.

## Optional encryption

The sender can enter a passphrase. QR Beam then encrypts the file contents with AES-256-GCM using a PBKDF2-derived key. The receiver must enter the same passphrase after all frames are received. The file name, MIME type, sizes, chunk count, and hashes remain visible in the transfer header; only the file content is encrypted.

## First setup

The app includes its own interface and protocol code. It loads two pinned QR libraries from jsDelivr on the first online opening and stores them in the service-worker cache:

- `qrcode-generator@2.0.4/dist/qrcode.js`
- `jsqr@1.4.0/dist/jsQR.js`

After the service worker and those dependencies are cached, close and reopen the installed app once while still online. Then test offline mode before relying on it. The devices do not need an internet or local-network connection during the actual QR transfer.

## Deploy on GitHub Pages

1. Create a repository.
2. Upload every file and folder from this project, preserving the directory structure.
3. Open **Settings → Pages**.
4. Under **Build and deployment**, select **Deploy from a branch**.
5. Select your default branch and the root folder, then save.
6. Open the generated HTTPS site on both devices.
7. Allow camera permission and install/add the PWA to the home screen when available.
8. Open it online once more so the offline cache is populated.

The camera API generally requires HTTPS or `localhost`. Opening `index.html` directly or serving the site over an insecure LAN HTTP address may block camera access.

## Local development

```bash
cd qr-file-transfer
python -m http.server 8080
```

Open `http://localhost:8080`. For testing on a second physical device, deploy to an HTTPS host instead of using a plain local-network IP address.

## Recommended physical setup

- Use two devices with front cameras.
- Set both screens to high brightness.
- Disable automatic screen locking or keep the app visible; the app requests a screen wake lock when supported.
- Keep the screens parallel and avoid reflections.
- Start with the **Reliable** profile.
- Use **Balanced** or **Fast** only after the cameras scan reliably.
- Do not move either device once the framing is stable.

## Project structure

```text
index.html                 Application interface
styles.css                 Responsive design
app.js                     Sender, receiver, camera scanner, PWA logic
protocol.js                QR frame protocol, checksums, hashes, encryption
sw.js                      Offline application and dependency cache
manifest.webmanifest       Installable PWA metadata
icons/                     PWA icons
tests/protocol.test.mjs    Protocol and cryptography tests
```

## Run automated checks

Node.js 20 or newer is recommended.

```bash
npm test
npm run check
```

These tests verify frame parsing, CRC-32, SHA-256, chunk reconstruction, metadata validation, AES-GCM encryption/decryption, and wrong-passphrase rejection. They do not replace a real two-device camera test.

## Browser notes

- Camera permission is required on both devices because each one must scan the other's acknowledgment QR.
- The app first tries the browser's native QR detector when available, then uses jsQR as the fallback scanner.
- Browser support for install prompts and wake locks varies. The core page can still run without those optional features.

## Security and privacy

- No file is uploaded by the application code.
- No analytics or tracking code is included.
- A person or camera that can see the displayed QR frames can capture the transmitted data. Use the optional passphrase for sensitive content.
- Keep both devices physically controlled during transfer.
- Review the code and third-party notices before production use.

## License

The original QR Beam source is provided under the MIT License. Third-party libraries keep their own licenses; see `THIRD_PARTY_NOTICES.md`.
