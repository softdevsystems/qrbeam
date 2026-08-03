import assert from "node:assert/strict";
import {
  MAX_FILE_BYTES,
  base64ToBytes,
  bytesToBase64,
  combineChunks,
  crc32,
  crc32Text,
  decryptBytes,
  encryptBytes,
  makeDataAckFrame,
  makeDataFrame,
  makeDoneFrame,
  makeEndFrame,
  makeHeaderAckFrame,
  makeHeaderFrame,
  makeNakFrame,
  makeReadyFrame,
  parseFrame,
  sha256Hex,
  splitBytes,
  validateMetadata
} from "../protocol.js";

const encoder = new TextEncoder();
const equalBytes = (actual, expected) => assert.deepEqual(Array.from(actual), Array.from(expected));

assert.equal(crc32(encoder.encode("123456789")), "cbf43926");
assert.equal(crc32Text("header"), crc32(encoder.encode("header")));

const binary = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
equalBytes(base64ToBytes(bytesToBase64(binary)), binary);
assert.equal(await sha256Hex(encoder.encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

const ready = parseFrame(makeReadyFrame("NONCE"));
assert.equal(ready.type, "R");
assert.equal(ready.nonce, "NONCE");

const source = new Uint8Array(4096);
crypto.getRandomValues(source);
const chunkSize = 560;
const chunks = splitBytes(source, chunkSize);
const payloadHash = await sha256Hex(source);
const metadata = {
  version: 2,
  name: "sample.bin",
  mime: "application/octet-stream",
  originalSize: source.length,
  payloadSize: source.length,
  chunkSize,
  total: chunks.length,
  encrypted: false,
  salt: "",
  iv: "",
  payloadHash,
  plainHash: payloadHash
};
assert.equal(validateMetadata(metadata), true);
assert.equal(validateMetadata({ ...metadata, total: metadata.total + 1 }), false);
assert.equal(validateMetadata({ ...metadata, originalSize: MAX_FILE_BYTES + 1, payloadSize: MAX_FILE_BYTES + 1 }), false);

const headerRaw = makeHeaderFrame("TRANSFER01", metadata);
const header = parseFrame(headerRaw);
assert.equal(header.type, "H");
assert.deepEqual(header.metadata, metadata);
assert.equal(header.metadataCrc, crc32Text(JSON.stringify(metadata)));

const tamperedHeader = `${headerRaw.slice(0, -1)}${headerRaw.endsWith("0") ? "1" : "0"}`;
assert.equal(parseFrame(tamperedHeader).type, "INVALID");

const rebuiltChunks = [];
for (let index = 0; index < chunks.length; index += 1) {
  const encoded = makeDataFrame("TRANSFER01", index, chunks.length, chunks[index]);
  const parsed = parseFrame(encoded.raw);
  assert.equal(parsed.type, "D");
  assert.equal(parsed.index, index);
  assert.equal(parsed.total, chunks.length);
  assert.equal(crc32(parsed.bytes), parsed.checksum);
  equalBytes(parsed.bytes, chunks[index]);
  rebuiltChunks.push(parsed.bytes);

  const ack = parseFrame(makeDataAckFrame("TRANSFER01", index, parsed.checksum));
  assert.equal(ack.type, "A");
  assert.equal(ack.ackType, "D");
  assert.equal(ack.index, index);
}
const rebuilt = combineChunks(rebuiltChunks, source.length);
equalBytes(rebuilt, source);
assert.equal(await sha256Hex(rebuilt), payloadHash);
assert.throws(() => combineChunks(rebuiltChunks, source.length - 1), /size mismatch/i);

const headerAck = parseFrame(makeHeaderAckFrame("TRANSFER01", header.metadataCrc, 3));
assert.equal(headerAck.ackType, "H");
assert.equal(headerAck.nextIndex, 3);
assert.equal(parseFrame(makeNakFrame("TRANSFER01", "2")).expected, "2");
assert.equal(parseFrame(makeEndFrame("TRANSFER01", chunks.length, payloadHash)).payloadHash, payloadHash);
assert.equal(parseFrame(makeDoneFrame("TRANSFER01", "OK", payloadHash)).status, "OK");

const plaintext = encoder.encode("AES-GCM optical transfer test");
const encrypted = await encryptBytes(plaintext, "correct horse battery staple");
assert.equal(encrypted.encrypted, true);
assert.equal(encrypted.bytes.length, plaintext.length + 16);
const decrypted = await decryptBytes(encrypted.bytes, "correct horse battery staple", encrypted.salt, encrypted.iv);
equalBytes(decrypted, plaintext);
await assert.rejects(
  decryptBytes(encrypted.bytes, "wrong passphrase", encrypted.salt, encrypted.iv),
  /incorrect|damaged/i
);

const encryptedMetadata = {
  version: 2,
  name: "secret.txt",
  mime: "text/plain",
  originalSize: plaintext.length,
  payloadSize: encrypted.bytes.length,
  chunkSize: 360,
  total: Math.max(1, Math.ceil(encrypted.bytes.length / 360)),
  encrypted: true,
  salt: bytesToBase64(encrypted.salt),
  iv: bytesToBase64(encrypted.iv),
  payloadHash: await sha256Hex(encrypted.bytes),
  plainHash: await sha256Hex(plaintext)
};
assert.equal(validateMetadata(encryptedMetadata), true);
assert.equal(validateMetadata({ ...encryptedMetadata, iv: bytesToBase64(new Uint8Array(8)) }), false);

const empty = new Uint8Array(0);
const emptyChunks = splitBytes(empty, 360);
assert.equal(emptyChunks.length, 1);
assert.equal(emptyChunks[0].length, 0);
equalBytes(combineChunks(emptyChunks, 0), empty);

console.log(`Protocol tests passed: ${chunks.length} data frames, CRC-32, SHA-256, AES-GCM, metadata validation, and reconstruction.`);
