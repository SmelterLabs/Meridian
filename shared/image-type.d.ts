export const IMAGE_TYPE_BYTES: number;
export function imageTypeOf(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null;
