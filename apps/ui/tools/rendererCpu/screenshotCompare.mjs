// PNG proof helpers for the reviewer screenshot entry point.
// Pure: no Chrome, no CDP. screenshot.mjs uses these on the live captures;
// the colocated test uses them as the negative-control path.

import { createHash } from "node:crypto";

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Floor for "this is a real screenshot, not an empty write". A 1280x720
 *  unpainted cream fill of this app compressed to ~4KB; a painted frame is
 *  well above this. */
export const MIN_PNG_BYTES = 8192;

/** Two captures "visibly differ" only if hashes differ AND enough bytes
 *  moved that compression noise cannot explain it. */
export const MIN_MATERIAL_BYTE_DELTA = 256;

export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function pngMagicOk(buf) {
  return Buffer.isBuffer(buf) && buf.length >= PNG_MAGIC.length && buf.subarray(0, 8).equals(PNG_MAGIC);
}

/** Read width/height from the IHDR chunk. Returns null if the buffer is not a PNG. */
export function pngIhdrSize(buf) {
  if (!pngMagicOk(buf) || buf.length < 24) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export function compareCaptures(a, b) {
  const bytesA = a?.length ?? 0;
  const bytesB = b?.length ?? 0;
  const n = Math.min(bytesA, bytesB);
  let differingBytes = Math.abs(bytesA - bytesB);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) differingBytes += 1;
  }
  const identical = bytesA === bytesB && bytesA > 0 && a.equals(b);
  const shaA = bytesA ? sha256Hex(a) : null;
  const shaB = bytesB ? sha256Hex(b) : null;
  const byteDelta = Math.abs(bytesA - bytesB);
  const material = Boolean(
    shaA && shaB && shaA !== shaB && (byteDelta >= MIN_MATERIAL_BYTE_DELTA || differingBytes >= MIN_MATERIAL_BYTE_DELTA),
  );
  return {
    bytesA,
    bytesB,
    sha256A: shaA,
    sha256B: shaB,
    identical,
    byteDelta,
    differingBytes,
    pngMagicA: pngMagicOk(a),
    pngMagicB: pngMagicOk(b),
    ihdrA: pngIhdrSize(a),
    ihdrB: pngIhdrSize(b),
    materialDifference: material,
  };
}

/** Fail closed: missing, tiny, non-PNG, hidden-document, unpainted, or identical frames. */
export function proofFailures(comparison, { hiddenA, hiddenB, paintedA, minBytes = MIN_PNG_BYTES } = {}) {
  const fails = [];
  if (!comparison.pngMagicA) fails.push("state A is not a PNG");
  if (!comparison.pngMagicB) fails.push("state B is not a PNG");
  if (comparison.bytesA < minBytes) fails.push(`state A is ${comparison.bytesA} bytes (min ${minBytes})`);
  if (comparison.bytesB < minBytes) fails.push(`state B is ${comparison.bytesB} bytes (min ${minBytes})`);
  if (hiddenA) fails.push("state A was captured with document.hidden=true (backgrounded frame)");
  if (hiddenB) fails.push("state B was captured with document.hidden=true (backgrounded frame)");
  if (paintedA === false) fails.push("state A was captured before the served UI painted (blank frame)");
  if (comparison.identical) fails.push("the two captures are byte-identical");
  if (!comparison.materialDifference) fails.push("the two captures did not differ by a material byte delta");
  return fails;
}
