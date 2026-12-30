import { win32 } from "node:path";

// Generated proof is an attachment. Its report must remain useful after it is
// copied away from the task checkout and Chrome's temporary profile is gone.
export function portableArtifactReference(artifactPath) {
  if (typeof artifactPath !== "string" || artifactPath.length === 0) {
    throw new TypeError("artifact path must be a non-empty string");
  }
  return win32.basename(artifactPath);
}
