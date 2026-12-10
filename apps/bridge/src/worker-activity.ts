import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { safeEqualString } from "./auth.js";

/** Interactive PTYs have no connected structured turn feed. Submission alone
 * cannot prove quiescence; PM handoff confirmation has explicit provenance. */
export const MAX_ACTIVITY_SESSIONS = 64;
export const MAX_ACTIVITY_ID_CHARS = 80;
export const MAX_ACTIVITY_EVIDENCE_CHARS = 280;
export const MAX_STATE_FILE_BYTES = 1024 * 1024; // 1 MiB
/** Age of the last explicit state observation, not native model activity. */
export const ACTIVITY_FRESH_MS = 30_000;
export const HARNESS_ACTIVITY_COVERAGE = {
  claude: "unverified", codex: "unverified", opencode: "unverified",
  grok: "unverified", antigravity: "unverified", muse: "unverified",
} as const;
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
export type StoredKind = "working" | "fixing" | "ready" | "reviewing" | "needs-input" | "unknown" | null;
export interface ActivitySlice { id: string; title: string }
export function validActivitySlice(value: unknown): value is ActivitySlice {
  if (!value || typeof value !== "object") return false;
  const slice = value as ActivitySlice;
  return [[slice.id, 24], [slice.title, 200]].every(([text, limit]) => typeof text === "string" &&
    text.trim().length > 0 && text.length <= Number(limit) && !/[\u0000-\u001f\u007f-\u009f]/.test(text));
}
export type ReportKind = StoredKind | "ack" | "confirm";
export interface ActivityRow {
  slice: ActivitySlice | null;
  observedAt?: string;
  freshness?: "fresh" | "stale" | "unverified";
  sessionId: string; taskId: string; executionId: string; revision: number;
  kind: StoredKind; evidence: string | null; at: string;
  reason: string | null; confidence: "unverified" | "pm-confirmed";
  submission: { evidence: string; at: string; executionId: string } | null;
  handoff: { evidence: string; at: string } | null;
  history: Array<{ taskId: string; executionId: string; evidence: string; at: string }>;
}
export interface ActivityAnswer { status: number; body: Record<string, unknown> }
export interface ActivityInput {
  slice?: unknown;
  force?: unknown;
  sessionId?: unknown; taskId?: unknown; executionId?: unknown;
  revision?: unknown; kind?: unknown; evidence?: unknown; reason?: unknown;
}
export interface ReportAuthority {
  pmAuthorized?: boolean;
  /** Raw report token. Present only when the caller is not the cockpit bearer. */
  reportToken?: string;
}
export interface WorkerActivityStore {
  begin(sessionId: string, input?: ActivityInput): ActivityAnswer;
  report(input: ActivityInput, authority?: ReportAuthority): ActivityAnswer;
  snapshot(): { version: 2; epoch: string; revision: number; bridgeTime: string; freshnessThresholdMs: number; activities: ActivityRow[] };
  prune(live: ReadonlySet<string>): void;
}
export interface WorkerActivityStoreIo {
  readFileSync: typeof readFileSync;
  writeFileSync: typeof writeFileSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
  existsSync: typeof existsSync;
  mkdirSync: typeof mkdirSync;
  statSync: typeof statSync;
}
export interface WorkerActivityStoreOptions {
  now?: () => Date;
  newTaskId?: () => string;
  maxSessions?: number;
  stateFilePath?: string;
  log?: (message: string) => void;
  fs?: Partial<WorkerActivityStoreIo>;
}
const DEFAULT_IO: WorkerActivityStoreIo = {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  statSync,
};
export function validActivityId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}
function isValidDateString(s: unknown): boolean {
  return typeof s === "string" && s.length > 0 && !Number.isNaN(Date.parse(s));
}
export function validPersistedRow(value: unknown): value is ActivityRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<ActivityRow>;
  if (!validActivityId(row.sessionId)) return false;
  if (!validActivityId(row.taskId)) return false;
  if (!validActivityId(row.executionId)) return false;
  if (!Number.isSafeInteger(row.revision) || (row.revision as number) < 0) return false;
  if (!["working", "fixing", "ready", "reviewing", "needs-input", "unknown", null].includes(row.kind as any)) {
    return false;
  }
  if (!("slice" in row) || row.slice === undefined) return false;
  if (row.slice !== null && !validActivitySlice(row.slice)) {
    return false;
  }
  if (!("evidence" in row) || row.evidence === undefined) return false;
  if (row.evidence !== null) {
    if (typeof row.evidence !== "string" || row.evidence.length > MAX_ACTIVITY_EVIDENCE_CHARS) {
      return false;
    }
  }
  if (!isValidDateString(row.at)) return false;
  if (row.observedAt !== undefined && row.observedAt !== null && !isValidDateString(row.observedAt)) {
    return false;
  }
  if (!("reason" in row) || row.reason === undefined) return false;
  if (row.reason !== null) {
    if (typeof row.reason !== "string" || row.reason.length > MAX_ACTIVITY_EVIDENCE_CHARS) {
      return false;
    }
  }
  if (row.confidence !== "unverified" && row.confidence !== "pm-confirmed") {
    return false;
  }
  if (!("submission" in row) || row.submission === undefined) return false;
  if (row.submission !== null) {
    if (!row.submission || typeof row.submission !== "object") return false;
    const sub = row.submission as any;
    if (typeof sub.evidence !== "string" || sub.evidence.length > MAX_ACTIVITY_EVIDENCE_CHARS) return false;
    if (!isValidDateString(sub.at)) return false;
    if (!validActivityId(sub.executionId)) return false;
  }
  if (!("handoff" in row) || row.handoff === undefined) return false;
  if (row.handoff !== null) {
    if (!row.handoff || typeof row.handoff !== "object") return false;
    const h = row.handoff as any;
    if (typeof h.evidence !== "string" || h.evidence.length > MAX_ACTIVITY_EVIDENCE_CHARS) return false;
    if (!isValidDateString(h.at)) return false;
  }
  if (!("history" in row) || !Array.isArray(row.history)) {
    return false;
  }
  for (const h of row.history) {
    if (!h || typeof h !== "object") return false;
    if (!validActivityId(h.taskId) || !validActivityId(h.executionId)) return false;
    if (typeof h.evidence !== "string" || h.evidence.length > MAX_ACTIVITY_EVIDENCE_CHARS) return false;
    if (!isValidDateString(h.at)) return false;
  }
  return true;
}

export function sessionIdsFromList(payload: unknown): string[] {
  const rows = Array.isArray(payload) ? payload : payload && typeof payload === "object" &&
    Array.isArray((payload as { sessions?: unknown }).sessions) ? (payload as { sessions: unknown[] }).sessions : [];
  return rows.flatMap((row) => row && typeof row === "object" && typeof row.id === "string" && row.id ? [row.id] : []);
}
const error = (status: number, message: string): ActivityAnswer => ({ status, body: { error: message } });
const boundedText = (value: unknown): string | null => typeof value === "string" && value.trim().length > 0 &&
  value.trim().length <= MAX_ACTIVITY_EVIDENCE_CHARS ? value.trim() : null;

function safeLog(log: ((msg: string) => void) | undefined, message: string): void {
  if (!log) return;
  try {
    log(message);
  } catch {
    // A throwing logger must never escape into caller
  }
}

function atomicWriteSync(
  targetPath: string,
  content: string,
  io: WorkerActivityStoreIo,
  log?: (msg: string) => void,
): void {
  const dir = dirname(targetPath);
  try {
    io.mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }

  const tmpPath = join(
    dir,
    `.worker-activity-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
  );

  try {
    io.writeFileSync(tmpPath, content, "utf8");
  } catch {
    safeLog(log, "[worker-activity] failed to persist state: write temp failed");
    return;
  }

  let renamed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      io.renameSync(tmpPath, targetPath);
      renamed = true;
      break;
    } catch {
      const start = Date.now();
      while (Date.now() - start < 5) {
        /* spin 5ms */
      }
    }
  }

  if (!renamed) {
    try {
      io.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    safeLog(log, "[worker-activity] failed to persist state: rename failed");
  }
}

export function createWorkerActivityStore(options?: WorkerActivityStoreOptions | string): WorkerActivityStore {
  const resolvedOptions: WorkerActivityStoreOptions =
    typeof options === "string" ? { stateFilePath: options } : (options ?? {});
  const now = resolvedOptions.now ?? (() => new Date());
  const newTaskId = resolvedOptions.newTaskId ?? (() => crypto.randomUUID());
  const stateFilePath = resolvedOptions.stateFilePath;
  const io: WorkerActivityStoreIo = { ...DEFAULT_IO, ...(resolvedOptions.fs ?? {}) };
  const log = resolvedOptions.log;
  const epoch = crypto.randomUUID();
  let revision = 0;
  const rows = new Map<string, ActivityRow>();
  const lastRequests = new Map<string, string>();
  // sha256 of the report token. The raw token is returned once from begin and never stored.
  // Same-user ACLs and DPAPI are not a boundary: this hash's scope is.
  const reportTokenHashes = new Map<string, string>();
  const loadedFromDisk = new Set<string>();

  if (stateFilePath) {
    try {
      if (io.existsSync(stateFilePath)) {
        let exceedsCap = false;
        try {
          if (io.statSync(stateFilePath).size > MAX_STATE_FILE_BYTES) {
            exceedsCap = true;
          }
        } catch {
          // ignore stat failure, will check buffer length below
        }
        if (exceedsCap) {
          safeLog(log, "[worker-activity] state file exceeds maximum size, ignoring");
        } else {
          const raw = io.readFileSync(stateFilePath, "utf8");
          if (Buffer.byteLength(raw, "utf8") > MAX_STATE_FILE_BYTES) {
            safeLog(log, "[worker-activity] state file exceeds maximum size, ignoring");
          } else {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") {
              if (typeof parsed.revision === "number" && Number.isSafeInteger(parsed.revision) && parsed.revision > 0) {
                revision = Math.max(revision, parsed.revision);
              }
              const rawRows = Array.isArray(parsed.rows)
                ? parsed.rows
                : Array.isArray(parsed.activities)
                  ? parsed.activities
                  : [];
              const deduped = new Map<string, ActivityRow & { lastRequest?: unknown; reportTokenHash?: unknown }>();
              for (const item of rawRows) {
                if (validPersistedRow(item)) {
                  revision = Math.max(revision, item.revision);
                  const prev = deduped.get(item.sessionId);
                  if (!prev || Date.parse(item.at) >= Date.parse(prev.at)) {
                    deduped.set(item.sessionId, item as ActivityRow & { lastRequest?: unknown; reportTokenHash?: unknown });
                  }
                }
              }
              const sorted = Array.from(deduped.values()).sort(
                (a, b) => Date.parse(b.at) - Date.parse(a.at),
              );
              const maxSessions = resolvedOptions.maxSessions ?? MAX_ACTIVITY_SESSIONS;
              for (const persisted of sorted.slice(0, maxSessions)) {
                const { lastRequest, reportTokenHash, ...item } = persisted;
                rows.set(item.sessionId, {
                  ...item,
                  history: item.history.slice(-8),
                });
                if (typeof lastRequest === "string" && /^[0-9a-f]{64}$/.test(lastRequest)) {
                  lastRequests.set(item.sessionId, lastRequest);
                }
                if (typeof reportTokenHash === "string" && /^[0-9a-f]{64}$/.test(reportTokenHash)) {
                  reportTokenHashes.set(item.sessionId, reportTokenHash);
                }
                loadedFromDisk.add(item.sessionId);
              }
            }
          }
        }
      }
    } catch {
      // Corrupt or truncated file does not crash and is ignored safely
    }
  }

  function persist(): void {
    if (!stateFilePath) return;
    const payload = {
      version: 2,
      revision,
      rows: Array.from(rows.values(), (row) => ({
        ...row,
        lastRequest: lastRequests.get(row.sessionId),
        reportTokenHash: reportTokenHashes.get(row.sessionId),
      })),
    };
    try {
      atomicWriteSync(stateFilePath, JSON.stringify(payload), io, log);
    } catch {
      // ignore
    }
  }

  function hashReportToken(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
  }
  function reportTokenMatches(sessionId: string, token: string): boolean {
    const stored = reportTokenHashes.get(sessionId);
    if (!stored || !token) return false;
    return safeEqualString(stored, hashReportToken(token));
  }
  function observed(row: ActivityRow): ActivityRow {
    const observedAt = row.observedAt ?? row.at;
    const age = now().getTime() - Date.parse(observedAt);
    let freshness: "fresh" | "stale" | "unverified";
    if (!Number.isFinite(age) || age < 0) {
      freshness = "unverified";
    } else if (loadedFromDisk.has(row.sessionId)) {
      freshness = "stale";
    } else {
      freshness = age >= ACTIVITY_FRESH_MS ? "stale" : "fresh";
    }
    const copy = structuredClone(row) as ActivityRow & { reportToken?: unknown; reportTokenHash?: unknown };
    delete copy.reportToken;
    delete copy.reportTokenHash;
    return { ...copy, observedAt, freshness };
  }
  function answer(row: ActivityRow): ActivityAnswer {
    return { status: 200, body: { ok: true, sessionId: row.sessionId, taskId: row.taskId,
      executionId: row.executionId, revision: row.revision, activity: observed(row) } };
  }
  function begin(sessionId: string, input: ActivityInput = {}): ActivityAnswer {
    if (!validActivityId(sessionId)) return error(400, "sessionId is not a bounded id.");
    if (input.slice !== undefined && !validActivitySlice(input.slice)) return error(400, "slice requires bounded id/title strings without control characters.");
    if (!rows.has(sessionId) && rows.size >= (resolvedOptions.maxSessions ?? MAX_ACTIVITY_SESSIONS)) return error(429, "Activity map is full.");
    const previous = rows.get(sessionId);
    const fixing = input.kind === "fixing";
    if (input.kind !== undefined && !fixing && input.kind !== "working") return error(400, "begin kind must be working or fixing.");
    if (fixing && (!previous || previous.taskId !== input.taskId || previous.executionId !== input.executionId || previous.revision !== input.revision)) {
      return error(409, "Stale task, execution or revision for correction.");
    }
    if (!fixing && input.force !== true && previous &&
        (previous.kind === "working" || previous.kind === "fixing" || (previous.kind !== null && previous.submission))) {
      return error(409, "Seat is working, fixing, or has an unacknowledged submission; use a correction or force to override.");
    }
    const taskId = fixing ? previous!.taskId : newTaskId();
    if (!validActivityId(taskId)) return error(500, "Could not mint a task id.");
    const row: ActivityRow = {
      sessionId, taskId, executionId: crypto.randomUUID(), revision: ++revision,
      kind: fixing ? "fixing" : "working", evidence: null, at: now().toISOString(),
      slice: input.slice !== undefined ? { id: (input.slice as ActivitySlice).id.trim(), title: (input.slice as ActivitySlice).title.trim() } : fixing ? previous!.slice : null,
      reason: null, confidence: "unverified", submission: null, handoff: null,
      history: [...(previous?.history ?? []), ...(previous?.submission ? [{ taskId: previous.taskId, ...previous.submission }] : [])].slice(-8),
    };
    const reportToken = randomBytes(32).toString("hex");
    reportTokenHashes.set(sessionId, hashReportToken(reportToken));
    rows.set(sessionId, row);
    lastRequests.delete(sessionId);
    loadedFromDisk.delete(sessionId);
    persist();
    const response = answer(row);
    response.body.reportToken = reportToken;
    return response;
  }
  function report(input: ActivityInput, authority?: ReportAuthority): ActivityAnswer {
    if (!validActivityId(input.sessionId) || !validActivityId(input.taskId)) return error(400, "sessionId and taskId must be bounded ids.");
    const current = rows.get(input.sessionId);
    if (!current || current.taskId !== input.taskId || current.executionId !== input.executionId) return error(409, "Stale task, session or execution.");
    const kind = input.kind;
    // Persist a fixed-size fingerprint so a lost reply remains safe to retry after restart.
    const requestKey = createHash("sha256")
      .update(JSON.stringify([kind, input.revision, input.evidence, input.reason])).digest("hex");
    const retry = lastRequests.get(current.sessionId) === requestKey;
    if (!retry && input.revision !== current.revision) return error(409, "Current revision required; missing or stale revision.");
    if (!["ready", "needs-input", "working", "reviewing", "unknown", "ack", "confirm"].includes(String(kind))) return error(400, "Unsupported report kind.");
    if (authority?.reportToken !== undefined) {
      if (kind !== "ready" && kind !== "needs-input" && kind !== "working") {
        return error(403, "A report token can only report ready, needs-input, or working on its own execution. It cannot begin, confirm, review, ack, or touch another row. Re-dispatch to mint a token for the current execution.");
      }
      if (!reportTokenMatches(current.sessionId, authority.reportToken)) {
        return error(401, "Report token does not match this execution.");
      }
    }
    if ((kind === "confirm" || kind === "reviewing" || kind === "ack") && !authority?.pmAuthorized) {
      return error(403, kind === "confirm" ? "Distinct PM credential required for confirmation." : "Distinct PM credential required.");
    }
    if (retry) return answer(current);
    const evidence = boundedText(input.evidence);
    if ((kind === "ready" || kind === "confirm") && !evidence) return error(400, "ready/confirm requires bounded evidence.");
    if (kind === "ready" && (!evidence || evidence === "<commit and gate summary>" || !/\b[0-9a-f]{7,40}\b/i.test(evidence))) return error(400, "ready evidence requires a commit token, not a placeholder.");
    // A duplicate never renews confidence or overturns a later state.
    if (kind === "ready" && current.submission?.executionId === current.executionId) {
      return current.submission.evidence === evidence ? answer(current) : error(409, "Execution already submitted; start a correction generation.");
    }
    if (kind === "working" && current.submission?.executionId === current.executionId) return error(409, "Submitted execution requires a new correction generation.");
    if (kind === "confirm" && (current.kind !== "unknown" || !["Submitted · activity unverified", "Handoff confirmation expired; activity unverified"].includes(current.reason ?? "") || current.submission?.executionId !== current.executionId)) return error(409, "No unverified current submission to confirm.");
    if (kind === "reviewing" && current.submission?.executionId !== current.executionId) return error(409, "Review requires a submitted candidate.");
    const reason = kind === "unknown" || kind === "needs-input" ? boundedText(input.reason) : null;
    if ((kind === "unknown" || kind === "needs-input") && !reason) return error(400, "unknown/needs-input requires a bounded reason.");
    const at = now().toISOString();
    const row: ActivityRow = { ...current, revision: ++revision, at, observedAt: at,
      kind: kind === "ack" ? null : kind === "confirm" ? "ready" : kind === "ready" ? "unknown" : kind as StoredKind,
      evidence: kind === "ready" ? evidence : current.evidence,
      reason: kind === "ready" ? "Submitted · activity unverified" : reason,
      confidence: kind === "confirm" ? "pm-confirmed" : "unverified",
      submission: kind === "ready" ? { evidence: evidence!, at, executionId: current.executionId } : current.submission,
      handoff: kind === "confirm" ? { evidence: evidence!, at } : null,
    };
    if (kind === "ack") reportTokenHashes.delete(row.sessionId);
    rows.set(row.sessionId, row);
    lastRequests.set(row.sessionId, requestKey);
    loadedFromDisk.delete(row.sessionId);
    persist();
    return answer(row);
  }
  return {
    begin, report,
    snapshot: () => ({ version: 2, epoch, revision, bridgeTime: now().toISOString(),
      freshnessThresholdMs: ACTIVITY_FRESH_MS, activities: [...rows.values()].map(observed) }),
    prune: (live) => {
      let changed = false;
      for (const id of rows.keys()) {
        if (!live.has(id)) {
          rows.delete(id);
          lastRequests.delete(id);
          reportTokenHashes.delete(id);
          loadedFromDisk.delete(id);
          revision++;
          changed = true;
        }
      }
      if (changed) persist();
    },
  };
}
