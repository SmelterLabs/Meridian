import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";

export type CliId = "claude" | "codex" | "opencode" | "grok" | "antigravity" | "muse";
/** `waiting`: the update is armed and runs at the first moment nothing is using the CLI. */
export type CliUpdateState = "ready" | "missing" | "unsupported" | "busy" | "waiting" | "queued" | "running" | "updated" | "current" | "failed";
/** What an update that needs the CLI free is waiting for, when Meridian will not close it itself. */
export interface CliUpdateBlocker {
  readonly kind: "tile" | "outside" | "unknown";
  readonly program?: string;
  readonly pid?: number;
}
export interface CliUpdateRow {
  readonly id: CliId;
  readonly name: string;
  readonly version: string | null;
  readonly previousVersion: string | null;
  readonly latestVersion?: string | null;
  readonly updateAvailable?: boolean;
  readonly installation: string | null;
  readonly state: CliUpdateState;
  readonly detail: string;
  readonly canUpdate: boolean;
  readonly activeSessions: number | null;
  readonly blocker?: CliUpdateBlocker;
  /** Something is using this CLI and its update needs it free: pressing Update waits, then runs. */
  readonly whenFree?: boolean;
  /** This CLI is updated without closing anything: running sessions keep the old version. */
  readonly whileInUse?: boolean;
}
export interface CliUpdatesSnapshot {
  readonly schema: "meridian-cli-updates/v1";
  readonly checkedAt: string | null;
  readonly running: boolean;
  readonly jobId: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly rows: readonly CliUpdateRow[];
  readonly error: string | null;
}

export const CLI_IDS: readonly CliId[] = ["claude", "codex", "opencode", "grok", "antigravity", "muse"];
const STATES: readonly CliUpdateState[] = ["ready", "missing", "unsupported", "busy", "waiting", "queued", "running", "updated", "current", "failed"];
const BLOCKERS: readonly CliUpdateBlocker["kind"][] = ["tile", "outside", "unknown"];
const validBlocker = (v: unknown) => v === undefined || (record(v) && BLOCKERS.includes(v.kind as CliUpdateBlocker["kind"]) &&
  (v.program === undefined || typeof v.program === "string") &&
  (v.pid === undefined || (typeof v.pid === "number" && Number.isSafeInteger(v.pid))));
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nullableString = (v: unknown) => v === null || typeof v === "string";

export function parseCliUpdatesSnapshot(value: unknown): CliUpdatesSnapshot {
  const invalid = () => new Error("The CLI updates service returned an invalid response. Reconcile status before updating.");
  if (!record(value) || value.schema !== "meridian-cli-updates/v1" || typeof value.running !== "boolean" ||
      !["checkedAt", "jobId", "startedAt", "finishedAt", "error"].every((key) => nullableString(value[key])) ||
      !Array.isArray(value.rows) || value.rows.length !== CLI_IDS.length) throw invalid();
  const seen = new Set<string>();
  for (const row of value.rows) {
    if (!record(row) || !CLI_IDS.includes(row.id as CliId) || seen.has(row.id as string) ||
        !STATES.includes(row.state as CliUpdateState) || typeof row.name !== "string" ||
        typeof row.detail !== "string" || typeof row.canUpdate !== "boolean" ||
        !["version", "previousVersion", "installation"].every((key) => nullableString(row[key])) ||
        (row.latestVersion !== undefined && !nullableString(row.latestVersion)) ||
        (row.updateAvailable !== undefined && typeof row.updateAvailable !== "boolean") ||
        (row.whenFree !== undefined && typeof row.whenFree !== "boolean") ||
        (row.whileInUse !== undefined && typeof row.whileInUse !== "boolean") || !validBlocker(row.blocker) ||
        !(row.activeSessions === null || (typeof row.activeSessions === "number" && Number.isSafeInteger(row.activeSessions) && row.activeSessions >= 0))) throw invalid();
    seen.add(row.id as string);
  }
  return value as unknown as CliUpdatesSnapshot;
}

export interface CliUpdatesOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
}

async function request(options: CliUpdatesOptions, action: "" | "/refresh" | "/run" | "/cancel", ids?: readonly CliId[]): Promise<CliUpdatesSnapshot> {
  const headers: Record<string, string> = {};
  if (action) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    // A 401 is denied before admission. A lost response is never retried here.
    response = await requestBridge(
      `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}/cli-updates${action}`,
      { method: action ? "POST" : "GET", headers, signal: options.signal,
        ...(action ? { body: JSON.stringify(ids ? { ids } : {}) } : {}) },
      options,
    );
  } catch (error) {
    if (error instanceof HttpTransportError) {
      if (error.status === 404) throw new Error("This Bridge does not support CLI updates. Ask the PM to activate the updated Bridge, then retry.");
      throw new Error(typeof error.body.error === "string" ? error.body.error
        : `CLI updates request failed (HTTP ${error.status}). Reconcile status before updating.`);
    }
    throw new Error("Couldn't reach the CLI updates service. Reconcile status before updating.");
  }
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new Error("The CLI updates service returned invalid JSON. Reconcile status before updating."); }
  return parseCliUpdatesSnapshot(body);
}

export const getCliUpdates = (options: CliUpdatesOptions = {}) => request(options, "");
export const refreshCliUpdates = (options: CliUpdatesOptions = {}) => request(options, "/refresh");
function checkIds(ids?: readonly CliId[]): void {
  if (ids && (!ids.length || new Set(ids).size !== ids.length || !ids.every((id) => CLI_IDS.includes(id)))) {
    throw new Error("Select unique supported CLI IDs.");
  }
}
export function runCliUpdates(options: CliUpdatesOptions = {}, ids?: readonly CliId[]) {
  checkIds(ids);
  return request(options, "/run", ids);
}
/** Stops waiting for the given CLIs' armed updates (all of them when none are named). */
export function cancelCliUpdates(options: CliUpdatesOptions = {}, ids?: readonly CliId[]) {
  checkIds(ids);
  return request(options, "/cancel", ids);
}
