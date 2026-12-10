import { describe, it, expect } from "vitest";
import { decodeB64 } from "./decodeB64";

/** UTF-8 bytes → string without a text-decoding class (keeps the test hermetic). */
function utf8FromBytes(bytes: Uint8Array): string {
  return decodeURIComponent(escape(String.fromCharCode(...bytes)));
}

/** Old TerminalTile path: atob + per-byte charCodeAt → Uint8Array (no string decoding). */
function legacyDecodeToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

describe("decodeB64", () => {
  it("matches the legacy byte path for ASCII", () => {
    const b64 = btoa("hello\r\nworld");
    const got = decodeB64(b64);
    const legacy = legacyDecodeToBytes(b64);
    expect(Array.from(got)).toEqual(Array.from(legacy));
    expect(utf8FromBytes(got)).toBe("hello\r\nworld");
  });

  it("matches the legacy byte path for multi-byte UTF-8 (emoji + box-drawing)", () => {
    const text = "✓ spinner… 🚀 ─│┌";
    const b64 = btoa(unescape(encodeURIComponent(text)));
    const got = decodeB64(b64);
    const legacy = legacyDecodeToBytes(b64);
    expect(Array.from(got)).toEqual(Array.from(legacy));
    expect(utf8FromBytes(got)).toBe(text);
  });

  it("returns an empty Uint8Array for empty base64", () => {
    const got = decodeB64("");
    expect(got).toBeInstanceOf(Uint8Array);
    expect(got.length).toBe(0);
  });
});
