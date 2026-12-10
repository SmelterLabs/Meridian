declare global {
  const __MERIDIAN_VERSION__: string | undefined;
  const __MERIDIAN_BUILD_SHA__: string | undefined;
  const __MERIDIAN_BUILD_DATE__: string | undefined;
  const __MERIDIAN_UI_SOURCE_SHA__: string | undefined;
  const __MERIDIAN_BRIDGE_SOURCE_SHA__: string | undefined;
}

export function formatTabTitle(version?: string | null, isDev?: boolean, product = "Meridian"): string {
  if (isDev) {
    return `${product} · dev`;
  }
  const normalized = version?.trim();
  if (normalized) {
    return `${product} · v${normalized}`;
  }
  return product;
}

export function initTabTitle(product = "Meridian"): void {
  if (typeof document === "undefined") return;
  const isDev = Boolean(import.meta.env.DEV);
  const version = typeof __MERIDIAN_VERSION__ !== "undefined" ? __MERIDIAN_VERSION__ : undefined;
  document.title = formatTabTitle(version, isDev, product);
}

/** The product version comes from the repository's root VERSION file. The
 * diagnostic Git SHA and build date are stamped separately at build time. */
export interface BuildInfo {
  /** User-facing semantic version — e.g. `v1.0.0`. Empty when unstamped. */
  version: string;
  /** Diagnostic short Git SHA. Empty when unavailable. */
  sha: string;
  /** Date this version was built/deployed — `YYYY-MM-DD`. Empty when unstamped. */
  date: string;
}

/**
 * What a build knows about the two packages' source: the last commit that
 * changed `apps/ui` and the last commit that changed `apps/bridge`, as of the
 * commit that build was made from. Empty when a stamp is unavailable.
 */
export interface SourceShas { ui: string; bridge: string }

export interface BridgeBuildIdentity {
  sha: string;
  date: string;
  dirty: boolean | null;
  /** Absent on a Bridge built before source stamps existed. */
  source?: SourceShas;
}

function stampString(value: unknown): string {
  return typeof value === "string" && value.trim() && value.trim() !== "unstamped" ? value.trim() : "";
}

export function parseBridgeBuildIdentity(body: unknown): BridgeBuildIdentity {
  const raw = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const source = { ui: stampString(raw.uiSourceSha), bridge: stampString(raw.bridgeSourceSha) };
  return { sha: typeof raw.buildSha === "string" && raw.buildSha.trim() ? raw.buildSha.trim() : "unstamped",
    date: typeof raw.buildDate === "string" && raw.buildDate.trim() ? raw.buildDate.trim() : "unstamped",
    dirty: typeof raw.dirty === "boolean" ? raw.dirty : null,
    ...(source.ui && source.bridge ? { source } : {}) };
}

function sameCommit(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left === right) return true;
  const hex = /^[0-9a-f]{7,40}$/;
  return hex.test(left) && hex.test(right) && (left.startsWith(right) || right.startsWith(left));
}

/**
 * True only when the running Bridge and this UI bundle cannot belong together:
 * the Bridge's code differs from the Bridge code this UI was built beside, AND
 * this UI's code differs from the UI code the Bridge was built beside.
 *
 * The two are released separately (a UI-only fix rebuilds only the UI), so
 * their build commits differ most of the time and that alone means nothing
 * (the maintainer, 2026-11-20: the notice was on "most of the time"). Agreement on
 * either package's source proves the older build is still current. A missing
 * stamp on either side proves nothing, so it never raises the notice.
 */
export function buildIdentityMismatch(ui: SourceShas, bridge: BridgeBuildIdentity): boolean {
  if (!ui.ui || !ui.bridge || !bridge.source) return false;
  return !sameCommit(ui.bridge, bridge.source.bridge) && !sameCommit(ui.ui, bridge.source.ui);
}

export function readSourceShas(): SourceShas {
  return {
    ui: typeof __MERIDIAN_UI_SOURCE_SHA__ !== "undefined" ? (__MERIDIAN_UI_SOURCE_SHA__ ?? "").trim() : "",
    bridge: typeof __MERIDIAN_BRIDGE_SOURCE_SHA__ !== "undefined" ? (__MERIDIAN_BRIDGE_SOURCE_SHA__ ?? "").trim() : "",
  };
}

export function readBuildInfo(): BuildInfo {
  const rawVersion =
    typeof __MERIDIAN_VERSION__ !== "undefined" ? (__MERIDIAN_VERSION__ ?? "").trim() : "";
  const sha =
    typeof __MERIDIAN_BUILD_SHA__ !== "undefined" ? (__MERIDIAN_BUILD_SHA__ ?? "").trim() : "";
  const date =
    typeof __MERIDIAN_BUILD_DATE__ !== "undefined" ? (__MERIDIAN_BUILD_DATE__ ?? "").trim() : "";
  return { version: rawVersion ? `v${rawVersion}` : "", sha, date };
}
