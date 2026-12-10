// @ts-check
/**
 * The one formatter for Meridian's own running version, imported by the cockpit (apps/ui) and the
 * Bridge (apps/bridge) alike. Plain JavaScript (ES module) with a hand-written `app-version.d.ts`
 * beside it, so the Bridge's tsc and Vite both import this one file with no build step.
 *
 *   exactly on a release tag:   Meridian v0.2.0
 *   ahead of the last release:  Meridian v0.2.0+9 · 53ad2b14
 *
 * The string is Meridian's version only. A connected CLI's or service's version is shown beside
 * it under its own label, never joined into it.
 */

/** @param {unknown} raw */
function withV(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return "";
  return /^v/i.test(text) ? `v${text.slice(1)}` : `v${text}`;
}

/**
 * @param {{ lastStableTag?: string | null, commitsAheadOfStable?: number | null, sha?: string | null, fallbackVersion?: string | null }} position
 * @param {string} [product]
 * @returns {string}
 */
export function formatRunningVersion(position, product = "Meridian") {
  const tag = withV(position.lastStableTag);
  const sha = typeof position.sha === "string" ? position.sha.trim() : "";
  const ahead = Number.isFinite(position.commitsAheadOfStable) ? Math.max(0, Math.trunc(Number(position.commitsAheadOfStable))) : 0;
  if (tag) {
    if (ahead === 0) return `${product} ${tag}`;
    return sha ? `${product} ${tag}+${ahead} · ${sha}` : `${product} ${tag}+${ahead}`;
  }
  // No release tag is known for this build, so it cannot claim to be exactly on one: name the
  // manifest version and the commit.
  const fallback = withV(position.fallbackVersion);
  return [fallback ? `${product} ${fallback}` : product, sha].filter(Boolean).join(" · ");
}
