/**
 * Pure diagnostics assembler and sanitized export (slice F-D-module).
 *
 * `buildDiagnostics` normalizes typed collector inputs into the diagnostics
 * response — it never probes anything itself and never infers: every
 * missing or invalid input degrades its entry to `unknown`/`unstamped`
 * (or null) with a reason in `unsupported`. `sanitizeForExport` rebuilds
 * the response from an allowlist of known fields and scrubs free text, so
 * the export carries metadata only. Mismatched builds are flagged, never
 * fixed; nothing here restarts anything.
 */
import { hostname } from "node:os";

export const DIAGNOSTICS_SCHEMA = "meridian-diagnostics/v1";

import type {
  DiagnosticsBuildEntry,
  DiagnosticsFreshness,
  DiagnosticsFreshnessState,
  DiagnosticsHealthEntry,
  DiagnosticsHealthState,
  DiagnosticsLastError,
  DiagnosticsLastErrorUnknown,
  DiagnosticsLifecycle,
  DiagnosticsResponse,
  DiagnosticsUnsupportedEntry,
} from "../../../shared/contracts/diagnostics.js";

export type {
  DiagnosticsBuildEntry,
  DiagnosticsFreshness,
  DiagnosticsFreshnessState,
  DiagnosticsHealthEntry,
  DiagnosticsHealthState,
  DiagnosticsLastError,
  DiagnosticsLastErrorUnknown,
  DiagnosticsLifecycle,
  DiagnosticsResponse,
  DiagnosticsUnsupportedEntry,
};

export interface DiagnosticsBuildInput {
  readonly version?: string | null;
  readonly sha?: string | null;
  readonly date?: string | null;
  readonly dirty?: boolean | null;
}

export interface DiagnosticsHealthInput {
  readonly state?: string | null;
  readonly checkedAt?: string | null;
  readonly detail?: string | null;
}

export interface DiagnosticsFreshnessInput {
  readonly lastActivityRefreshAt?: string | null;
  readonly state?: string | null;
}

export interface DiagnosticsLastErrorInput {
  readonly at?: string | null;
  readonly kind?: string | null;
  readonly message?: string | null;
}

export interface DiagnosticsLifecycleInput {
  readonly replayResyncCount?: number | null;
  readonly lastResyncAt?: string | null;
  readonly lastError?: DiagnosticsLastErrorInput | null;
}

export interface DiagnosticsUnsupportedInput {
  readonly source?: string | null;
  readonly reason?: string | null;
}

export interface DiagnosticsInputs {
  readonly build?: {
    readonly ui?: DiagnosticsBuildInput | null;
    readonly bridge?: DiagnosticsBuildInput | null;
    readonly runtime?: DiagnosticsBuildInput | null;
  } | null;
  readonly health?: {
    readonly bridgeHttp?: DiagnosticsHealthInput | null;
    readonly runtimeHttp?: DiagnosticsHealthInput | null;
    readonly runtimeWs?: DiagnosticsHealthInput | null;
  } | null;
  readonly freshness?: DiagnosticsFreshnessInput | null;
  readonly lifecycle?: DiagnosticsLifecycleInput | null;
  readonly unsupported?: readonly DiagnosticsUnsupportedInput[] | null;
}

export interface DiagnosticsOptions {
  /** `generatedAt` override for deterministic tests. */
  readonly now?: string;
}

const HEALTH_STATES: readonly DiagnosticsHealthState[] = ["ok", "unreachable", "mismatch", "unknown"];

const FRESHNESS_STATES: readonly DiagnosticsFreshnessState[] = ["ok", "stale", "unknown"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Opaque stamp/timestamp strings: blank or non-string reads as unknown (null). */
function cleanString(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  return value;
}

const BUILD_SIDES = ["ui", "bridge", "runtime"] as const;
const BUILD_FIELDS = ["version", "sha", "date"] as const;
const HEALTH_ENDPOINTS = ["bridgeHttp", "runtimeHttp", "runtimeWs"] as const;

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Assemble collector inputs into a diagnostics response. Total function:
 * garbage in degrades to unknown entries with reasons, never throws.
 * Reasons explain verdicts (`unstamped`, `unknown`); timestamps and
 * annotations read null when absent without further comment.
 */
export function buildDiagnostics(
  inputs: DiagnosticsInputs,
  opts: DiagnosticsOptions = {},
): DiagnosticsResponse {
  const root = recordOrEmpty(inputs as unknown);
  const unsupported: DiagnosticsUnsupportedEntry[] = [];

  for (const entry of Array.isArray(root.unsupported) ? root.unsupported : []) {
    if (!isRecord(entry)) continue;
    const source = cleanString(entry.source);
    const reason = cleanString(entry.reason);
    if (source && reason) unsupported.push({ source, reason });
  }
  if (root.unsupported !== undefined && root.unsupported !== null && !Array.isArray(root.unsupported)) {
    unsupported.push({ source: "unsupported", reason: "malformed unsupported list" });
  }

  const buildInput = recordOrEmpty(root.build);
  const build = {} as Record<(typeof BUILD_SIDES)[number], DiagnosticsBuildEntry>;
  for (const side of BUILD_SIDES) {
    const sideInput = recordOrEmpty(buildInput[side]);
    const values = {
      version: cleanString(sideInput.version),
      sha: cleanString(sideInput.sha),
      date: cleanString(sideInput.date),
    };
    for (const field of BUILD_FIELDS) {
      if (values[field] === null) {
        unsupported.push({ source: `build.${side}`, reason: `missing ${field}` });
      }
    }
    build[side] = {
      ...values,
      dirty: typeof sideInput.dirty === "boolean" ? sideInput.dirty : null,
      source: BUILD_FIELDS.every((field) => values[field] !== null) ? "stamped" : "unstamped",
    };
  }

  const healthInput = recordOrEmpty(root.health);
  const health = {} as Record<(typeof HEALTH_ENDPOINTS)[number], DiagnosticsHealthEntry>;
  for (const endpoint of HEALTH_ENDPOINTS) {
    const endpointInput = recordOrEmpty(healthInput[endpoint]);
    const rawState = endpointInput.state;
    const checkedAt = cleanString(endpointInput.checkedAt);
    let state = HEALTH_STATES.find((candidate) => candidate === rawState) ?? "unknown";
    if (state === "unknown" && rawState !== "unknown") {
      unsupported.push({
        source: `health.${endpoint}`,
        reason: rawState === undefined || rawState === null ? "missing state" : `invalid state ${JSON.stringify(rawState) ?? "?"}`,
      });
    } else if (state === "ok" && checkedAt === null) {
      // An all-clear without a check time is a guess, not a reading. Alarms
      // keep their state: degrading one would hide it.
      state = "unknown";
      unsupported.push({ source: `health.${endpoint}`, reason: "ok reported without a check time" });
    }
    health[endpoint] = {
      state,
      checkedAt,
      detail: cleanString(endpointInput.detail),
    };
  }

  const freshnessInput = recordOrEmpty(root.freshness);
  const rawFreshness = freshnessInput.state;
  const freshnessState =
    FRESHNESS_STATES.find((candidate) => candidate === rawFreshness) ?? "unknown";
  if (freshnessState === "unknown" && rawFreshness !== "unknown") {
    unsupported.push({
      source: "freshness",
      reason:
        rawFreshness === undefined || rawFreshness === null
          ? "missing state"
          : `invalid state ${JSON.stringify(rawFreshness) ?? "?"}`,
    });
  }

  const lifecycleInput = recordOrEmpty(root.lifecycle);
  const rawCount = lifecycleInput.replayResyncCount;
  const replayResyncCount =
    typeof rawCount === "number" && Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : null;
  if (replayResyncCount === null) {
    unsupported.push({
      source: "lifecycle",
      reason:
        rawCount === undefined || rawCount === null
          ? "missing replayResyncCount"
          : "invalid replayResyncCount",
    });
  }
  const rawError = lifecycleInput.lastError;
  let lastError: DiagnosticsLifecycle["lastError"] = null;
  if (rawError === undefined) {
    lastError = { state: "unknown", reason: "no last-error input supplied" };
  } else if (rawError !== null) {
    if (!isRecord(rawError)) {
      unsupported.push({ source: "lifecycle", reason: "malformed lastError" });
    } else {
      const at = cleanString(rawError.at);
      const kind = cleanString(rawError.kind);
      const message = cleanString(rawError.message);
      if (at && kind && message) {
        lastError = { at, kind, message };
      } else {
        unsupported.push({ source: "lifecycle", reason: "incomplete lastError" });
      }
    }
  }

  const uiSha = build.ui.sha;
  const bridgeSha = build.bridge.sha;
  if (uiSha && bridgeSha && uiSha !== bridgeSha) {
    unsupported.push({
      source: "build",
      reason: `mismatched build set: UI sha ${shortSha(uiSha)} != Bridge sha ${shortSha(bridgeSha)}`,
    });
  }

  return {
    schema: DIAGNOSTICS_SCHEMA,
    build: { ui: build.ui, bridge: build.bridge, runtime: build.runtime },
    health: { bridgeHttp: health.bridgeHttp, runtimeHttp: health.runtimeHttp, runtimeWs: health.runtimeWs },
    freshness: {
      lastActivityRefreshAt: cleanString(freshnessInput.lastActivityRefreshAt),
      state: freshnessState,
    },
    lifecycle: {
      replayResyncCount,
      lastResyncAt: cleanString(lifecycleInput.lastResyncAt),
      lastError,
    },
    unsupported,
    generatedAt: opts.now ?? new Date().toISOString(),
  };
}

const HOME_WITH_USER = /(?:[a-z]:[\\/]users[\\/]|\/(?:home|Users)\/)[^\\/:\s"'`<>\*\?\|]+/gi;
const BEARER_TOKEN = /\bbearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi;
const URL_USERINFO = /(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s@]+@/g;
const JWT_SHAPED = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const GITHUB_TOKEN = /\bghp_[A-Za-z0-9]{8,}\b/g;
const SLACK_TOKEN = /\bxox[A-Za-z0-9_-]{8,}\b/g;
const LONG_HEX = /\b[0-9a-fA-F]{32,}\b/g;
const PRIVATE_HOSTNAME = /\b[a-z0-9-]+\.(?:local|lan|ts\.net|internal)\b/gi;
const ANY_ASSIGNMENT = /(^|[\s"'(`])([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*[^\r\n]*/gm;
const SECRET_COLON_ASSIGNMENT =
  /(^|[\s"'(`])([A-Za-z0-9_]*(?:secret|password|passwd|credential|token|api[_-]?key|apikey)[A-Za-z0-9_]*)(:\s*)\S+/gim;

export const DIAGNOSTICS_EXPORT_TEXT_CAP = 200;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function machineHostname(): string | null {
  try {
    const name = hostname();
    return typeof name === "string" && name.length >= 3 ? name : null;
  } catch {
    return null;
  }
}

/**
 * The one export scrubber. Every string entering the export passes through
 * it: home prefixes collapse to `<home>`; Bearer tokens, URL userinfo,
 * JWT-shaped and vendor-prefixed tokens, long hex runs, private hostnames,
 * and the machine hostname redact; `KEY=value` redacts the whole rest of
 * the line for ANY env-style key while `key:` stays secret-names-only so
 * ordinary prose survives. No exemptions: even a real build SHA quoted in
 * prose is indistinguishable from a leaked hex run, so it redacts � only
 * the validated struct field keeps it.
 */
function scrubText(value: string): string {
  let text = value
    .replace(HOME_WITH_USER, "<home>")
    .replace(BEARER_TOKEN, "Bearer <redacted>")
    .replace(URL_USERINFO, "$1<redacted>@")
    .replace(JWT_SHAPED, "<redacted>")
    .replace(SK_TOKEN, "<redacted>")
    .replace(GITHUB_TOKEN, "<redacted>")
    .replace(SLACK_TOKEN, "<redacted>")
    .replace(LONG_HEX, "<redacted>")
    .replace(PRIVATE_HOSTNAME, "<redacted>");
  const machine = machineHostname();
  if (machine) {
    text = text.replace(new RegExp(`\\b${escapeRegExp(machine)}\\b`, "gi"), "<redacted>");
  }
  return text
    .replace(ANY_ASSIGNMENT, "$1$2=<redacted>")
    .replace(SECRET_COLON_ASSIGNMENT, "$1$2$3<redacted>");
}

/** Free-text fields are capped after scrubbing; identity strings never are. */
function scrubFreeText(value: string): string {
  return scrubText(value).slice(0, DIAGNOSTICS_EXPORT_TEXT_CAP);
}

/**
 * The export carries no free text from external sources. Prose from a
 * health probe, an error message or a harness reason can be a prompt, a
 * transcript line or an environment value, and no pattern scrubber can tell
 * ordinary sentences apart from those. Such fields are exported as a
 * classification only: a short machine identifier (`[a-z][a-z0-9_.-]{0,47}`)
 * passes through, anything else becomes `<omitted>`. The local view still
 * shows the full text; only the export is reduced.
 */
const EXPORT_IDENTIFIER = /^[a-z][a-z0-9_.-]{0,47}$/;
const OMITTED = "<omitted>";

function classifyForExport(value: string): string {
  const cleaned = scrubText(value).trim().toLowerCase();
  return EXPORT_IDENTIFIER.test(cleaned) ? cleaned : OMITTED;
}

/** Lowercased 7-to-40 hex: the only sha shape the export trusts. */
const HEX_SHA = /^[0-9a-f]{7,40}$/;

function checkExportSha(sha: string | null): { sha: string | null; invalid: boolean } {
  if (sha === null) return { sha: null, invalid: false };
  if (typeof sha !== "string") return { sha: "<redacted>", invalid: true };
  const lowered = sha.toLowerCase();
  return HEX_SHA.test(lowered)
    ? { sha: lowered, invalid: false }
    : { sha: "<redacted>", invalid: true };
}

function scrubBuildSource(source: DiagnosticsBuildEntry["source"]): DiagnosticsBuildEntry["source"] {
  const cleaned = scrubText(source);
  return cleaned === "stamped" || cleaned === "unstamped" || cleaned === "invalid" ? cleaned : "invalid";
}

function scrubHealthState(state: DiagnosticsHealthState): DiagnosticsHealthState {
  const cleaned = scrubText(state);
  return cleaned === "ok" || cleaned === "unreachable" || cleaned === "mismatch" || cleaned === "unknown"
    ? cleaned
    : "unknown";
}

function scrubFreshnessState(state: DiagnosticsFreshnessState): DiagnosticsFreshnessState {
  const cleaned = scrubText(state);
  return cleaned === "ok" || cleaned === "stale" || cleaned === "unknown" ? cleaned : "unknown";
}

/**
 * Rebuild a diagnostics response as export-safe metadata, field by field
 * from an explicit allowlist at every nesting level � no spreads, so a
 * smuggled `build.ui.token` or `freshness.env` cannot survive. Every
 * string passes through the one scrubber, including sources and states;
 * free-text fields additionally cap at 200 chars. A build sha is exported
 * only as validated lowercase hex � anything else becomes `<redacted>`
 * with source `invalid`.
 */
export function sanitizeForExport(diag: DiagnosticsResponse): DiagnosticsResponse {
  const scrubBuild = (entry: DiagnosticsBuildEntry): DiagnosticsBuildEntry => {
    const checked = checkExportSha(entry.sha);
    return {
      version: entry.version === null ? null : scrubText(entry.version),
      sha: checked.sha,
      date: entry.date === null ? null : scrubText(entry.date),
      dirty: entry.dirty,
      source: checked.invalid ? "invalid" : scrubBuildSource(entry.source),
    };
  };
  const scrubHealth = (entry: DiagnosticsHealthEntry): DiagnosticsHealthEntry => ({
    state: scrubHealthState(entry.state),
    checkedAt: entry.checkedAt === null ? null : scrubText(entry.checkedAt),
    // Probe detail is external prose (status lines, error bodies): never exported.
    detail: null,
  });
  return {
    schema: DIAGNOSTICS_SCHEMA,
    build: {
      ui: scrubBuild(diag.build.ui),
      bridge: scrubBuild(diag.build.bridge),
      runtime: scrubBuild(diag.build.runtime),
    },
    health: {
      bridgeHttp: scrubHealth(diag.health.bridgeHttp),
      runtimeHttp: scrubHealth(diag.health.runtimeHttp),
      runtimeWs: scrubHealth(diag.health.runtimeWs),
    },
    freshness: {
      lastActivityRefreshAt:
        diag.freshness.lastActivityRefreshAt === null
          ? null
          : scrubText(diag.freshness.lastActivityRefreshAt),
      state: scrubFreshnessState(diag.freshness.state),
    },
    lifecycle: {
      replayResyncCount: diag.lifecycle.replayResyncCount,
      lastResyncAt:
        diag.lifecycle.lastResyncAt === null
          ? null
          : scrubText(diag.lifecycle.lastResyncAt),
      lastError:
        diag.lifecycle.lastError === null
          ? null
          : "state" in diag.lifecycle.lastError
            ? {
                state: "unknown" as const,
                reason: classifyForExport(diag.lifecycle.lastError.reason),
              }
            : {
                at: scrubText(diag.lifecycle.lastError.at),
                kind: classifyForExport(diag.lifecycle.lastError.kind),
                // Error text is external prose: the export keeps the kind only.
                message: OMITTED,
              },
    },
    unsupported: diag.unsupported.map((entry) => ({
      source: classifyForExport(entry.source),
      reason: classifyForExport(entry.reason),
    })),
    generatedAt: scrubText(diag.generatedAt),
  };
}
