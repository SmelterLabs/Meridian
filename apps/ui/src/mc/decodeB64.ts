/**
 * Decode standard base64 to raw bytes via atob.
 * Shared by live pty:data and reattach buffer paths.
 * Do NOT use Uint8Array.fromBase64 — not guaranteed in WebView2.
 */
export function decodeB64(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
