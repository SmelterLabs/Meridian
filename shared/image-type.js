/** How many leading bytes `imageTypeOf` needs. */
export const IMAGE_TYPE_BYTES = 12;

/**
 * The type of a picture as its first bytes show it, or null when they are not those of a PNG, JPEG, GIF or
 * WebP. A browser names a file's type from its extension and a request can name any, so neither is proof.
 */
export function imageTypeOf(bytes) {
  const starts = (at, ...expected) => expected.every((byte, index) => bytes[at + index] === byte);
  const text = (at, word) => starts(at, ...Array.from(word, (letter) => letter.charCodeAt(0)));
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (text(0, "GIF87a") || text(0, "GIF89a")) return "image/gif";
  if (text(0, "RIFF") && text(8, "WEBP")) return "image/webp";
  return null;
}
