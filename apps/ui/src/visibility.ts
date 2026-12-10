/** Shared document-visibility seam — all pollers gate through here. */

export function isDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden";
}

export function onVisibilityChange(cb: () => void): () => void {
  if (typeof document === "undefined") {
    return () => {};
  }
  const handler = () => cb();
  document.addEventListener("visibilitychange", handler);
  return () => document.removeEventListener("visibilitychange", handler);
}
