/**
 * Worker-tile activity for the cockpit.
 *
 * Working/Fixing/Reviewing are explicit assignment intent. Bytes are redraws,
 * never model computation. Submission is Unknown until a fresh, bounded PM
 * handoff confirmation binds the session/task/execution. Reloads restore only
 * versioned Bridge evidence; stale or disconnected observations lose green.
 */

export const WORKER_ACTIVITY_PHASES = ["idle", "working", "fixing", "reviewing", "needs-input", "ready", "unknown"] as const;
export type WorkerActivityPhase = (typeof WORKER_ACTIVITY_PHASES)[number];

export type WorkerActivitySnapshot = {
  phase: WorkerActivityPhase;
  /** Set only by a Bridge ready report with non-empty evidence. */
  readyEvidence: string | null;
  needsInput: boolean;
  outputActive: boolean;
  /** Set only by an explicit working report, not by PTY bytes. */
  explicitWorking: boolean;
  /** Bridge row `at` for a ready report. Optional so older snapshots still typecheck. */
  completedAt?: string | null;
  /** Bridge handoff `at`: when the PM confirmed. Never a submission time. */
  confirmedAt?: string | null;
  taskId?: string;
  executionId?: string;
  revision?: number;
  reason?: string | null;
  confidence?: string;
  reportedAt?: string | null;
  explicitPhase?: WorkerActivityPhase;
  invalidatedRevision?: number;
  previousSubmission?: string | null;
};

export const IDLE_WORKER_ACTIVITY: WorkerActivitySnapshot = {
  phase: "idle",
  readyEvidence: null,
  needsInput: false,
  outputActive: false,
  explicitWorking: false,
  completedAt: null,
  confirmedAt: null,
};

/** Local events only: terminal bytes and process death. Explicit reports
 * (ready / needs-input / working) arrive solely through the Bridge snapshot
 * (`applyBridgeActivitySnapshot`); there is no window CustomEvent channel. */
export type WorkerActivityEvent =
  | { type: "output" }
  | { type: "silence" }
  | { type: "process-dead" };

/**
 * Explicit reports win. Output bytes are only a heuristic that the terminal
 * is being redrawn (a spinner counts), so they must not cover needs-input
 * or ready. A new task clears those reports and lets bytes mean working again.
 */
/** Bridge `at` when it parses. Missing or junk is omitted, not replaced with now. */
export function readyCompletedAt(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !Number.isFinite(Date.parse(trimmed))) return null;
  return trimmed;
}

/**
 * Visible stamp is month, day, and local hour:minute. Tooltip is the full
 * local date and time including the year. `timeZone` is for tests.
 */
export function formatReadyStamp(
  at: string | null | undefined,
  locales?: Intl.LocalesArgument,
  timeZone?: string,
): { label: string | null; tooltip: string | null } {
  const completedAt = readyCompletedAt(at);
  if (!completedAt) return { label: null, tooltip: null };
  const date = new Date(completedAt);
  const label = new Intl.DateTimeFormat(locales, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(date);
  const tooltip = new Intl.DateTimeFormat(locales, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone,
  }).format(date);
  return { label, tooltip };
}

/**
 * The current task/execution-bound Ready or Needs input report, if any.
 * Evidence without a task AND execution binding is never a task report:
 * unbound local reports stay out, and a new task or execution drops the
 * old evidence instead of inheriting it. Needs-input wins over ready
 * evidence, matching phase precedence: it is the current blocking state.
 * Origin is a worker submission unless the Bridge row was PM-confirmed;
 * nothing here is acceptance.
 */
export type TaskReport =
  | { kind: "none" }
  | {
      kind: "ready";
      origin: "worker-submission" | "pm-confirmed";
      evidence: string;
      at: string | null;
      confirmedAt: string | null;
      taskId: string;
      executionId: string;
      revision?: number;
    }
  | {
      kind: "needs-input";
      reason: string | null;
      at: string | null;
      taskId: string;
      executionId: string;
      revision?: number;
    };

export function taskReportFor(snapshot: WorkerActivitySnapshot): TaskReport {
  const taskId = snapshot.taskId;
  const executionId = snapshot.executionId;
  if (!taskId || !executionId) return { kind: "none" };
  if (snapshot.needsInput) {
    const reason = snapshot.reason?.trim();
    return {
      kind: "needs-input",
      reason: reason ? reason : null,
      at: snapshot.reportedAt ?? null,
      taskId,
      executionId,
      revision: snapshot.revision,
    };
  }
  const evidence = snapshot.readyEvidence?.trim();
  if (!evidence) return { kind: "none" };
  return {
    kind: "ready",
    origin:
      snapshot.phase === "ready" && snapshot.confidence === "pm-confirmed"
        ? "pm-confirmed"
        : "worker-submission",
    evidence,
    at: snapshot.completedAt ?? snapshot.reportedAt ?? null,
    confirmedAt: snapshot.confirmedAt ?? null,
    taskId,
    executionId,
    revision: snapshot.revision,
  };
}

export function phaseFor(flags: {
  outputActive: boolean;
  needsInput: boolean;
  readyEvidence: string | null;
  explicitWorking?: boolean;
  explicitPhase?: WorkerActivityPhase;
}): WorkerActivityPhase {
  if (flags.needsInput) return "needs-input";
  if (flags.explicitPhase) return flags.explicitPhase;
  if (flags.readyEvidence) return "unknown";
  if (flags.explicitWorking) return "working";
  if (flags.outputActive) return "unknown";
  return "idle";
}

function snapshot(flags: Omit<WorkerActivitySnapshot, "phase">): WorkerActivitySnapshot {
  return { ...flags, completedAt: flags.completedAt ?? null, phase: phaseFor(flags) };
}

export function reduceWorkerActivity(
  state: WorkerActivitySnapshot,
  event: WorkerActivityEvent,
): WorkerActivitySnapshot {
  switch (event.type) {
    case "output":
      return snapshot({ ...state, outputActive: true });
    case "silence":
      return snapshot({ ...state, outputActive: false });
    case "process-dead":
      return snapshot({ ...state, outputActive: false, explicitPhase: state.taskId || state.readyEvidence ? "unknown" : undefined, reason: "Session disconnected", invalidatedRevision: state.revision });
    default:
      return state;
  }
}

const sessions = new Map<string, WorkerActivitySnapshot>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/**
 * Idle and unbound: safe to drop. A Bridge-bound row (it has an execution id)
 * is kept even when idle and silent, because the tile's slice bar is looked up
 * through that binding. Dropping it tied the bar to PTY bytes: the bar's own
 * resize made the harness repaint, the repaint was output, and the tile
 * flickered on every poll.
 */
function isIdle(state: WorkerActivitySnapshot): boolean {
  return (
    state.phase === "idle" &&
    state.executionId === undefined &&
    state.readyEvidence === null &&
    !state.needsInput &&
    !state.outputActive &&
    !state.explicitWorking
  );
}

export function getWorkerActivity(sessionId: string): WorkerActivitySnapshot {
  return sessions.get(sessionId) ?? IDLE_WORKER_ACTIVITY;
}

export function dispatchWorkerActivity(
  sessionId: string,
  event: WorkerActivityEvent,
): WorkerActivitySnapshot {
  if (!sessionId) return IDLE_WORKER_ACTIVITY;
  const prev = sessions.get(sessionId) ?? IDLE_WORKER_ACTIVITY;
  const next = reduceWorkerActivity(prev, event);
  if (isIdle(next)) {
    if (sessions.delete(sessionId)) emit();
    return IDLE_WORKER_ACTIVITY;
  }
  if (
    sessions.has(sessionId) && JSON.stringify(prev) === JSON.stringify(next)
  ) {
    return prev;
  }
  sessions.set(sessionId, next);
  emit();
  return next;
}

export function clearWorkerActivity(sessionId: string): void {
  if (sessions.delete(sessionId)) emit();
}

export function subscribeWorkerActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Drop every session. Tests, and nothing else, should call this. */
export function _resetWorkerActivityForTests(): void {
  sessions.clear();
  bridgeBound.clear();
  listeners.clear();
  bridgeEpoch = undefined;
  snapshotRevision = -1;
  retiredEpochs.clear();
}

export type BridgeActivityRow = {
  /** Original report time; polling must never renew a working lease. */
  reportedAt?: string | null;
  sessionId: string;
  taskId: string;
  kind: WorkerActivityPhase | null;
  evidence: string | null;
  /** Bridge `at` for a ready row. Absent when the bridge sent none. */
  completedAt?: string | null;
  executionId?: string;
  revision?: number;
  reason?: string | null;
  confidence?: string;
  submission?: { evidence: string; at: string; executionId: string } | null;
  handoff?: { evidence: string; at: string } | null;
  history?: Array<{ taskId: string; executionId: string; evidence: string; at: string }>;
};
export type ActivityRows = BridgeActivityRow[] & { epoch?: string; snapshotRevision?: number };
let bridgeEpoch: string | undefined;
let snapshotRevision = -1;
const retiredEpochs = new Set<string>();

/** Sessions whose explicit flags came from a Bridge snapshot. */
const bridgeBound = new Set<string>();

function writeSession(sessionId: string, next: WorkerActivitySnapshot): boolean {
  if (isIdle(next)) return sessions.delete(sessionId);
  const prev = sessions.get(sessionId);
  if (
    prev && JSON.stringify(prev) === JSON.stringify(next)
  ) {
    return false;
  }
  sessions.set(sessionId, next);
  return true;
}

/**
 * Replace explicit flags from a read-only snapshot. Keeps local byte
 * activity. A ready row with blank evidence is ignored. Sessions that
 * dropped out of the snapshot lose explicit flags and fall back to bytes.
 */
export function applyBridgeActivitySnapshot(rows: readonly BridgeActivityRow[]): void {
  const meta = rows as ActivityRows;
  if (meta.epoch) {
    if (retiredEpochs.has(meta.epoch)) return;
    if (bridgeEpoch !== meta.epoch) {
      if (bridgeEpoch) retiredEpochs.add(bridgeEpoch);
      bridgeEpoch = meta.epoch;
      snapshotRevision = -1;
      markWorkerActivityUnknown("Bridge restarted; activity unverified");
      for (const [id, state] of sessions) sessions.set(id, { ...state, revision: undefined, invalidatedRevision: undefined, executionId: undefined });
    }
    if ((meta.snapshotRevision ?? -1) < snapshotRevision) return;
    snapshotRevision = meta.snapshotRevision ?? snapshotRevision;
  }
  const seen = new Set<string>();
  let changed = false;
  for (const row of rows) {
    if (!row || typeof row.sessionId !== "string" || !row.sessionId) continue;
    if (row.kind === "ready" && (typeof row.evidence !== "string" || !row.evidence.trim())) continue;
    seen.add(row.sessionId);
    bridgeBound.add(row.sessionId);
    const prev = sessions.get(row.sessionId) ?? IDLE_WORKER_ACTIVITY;
    if (prev.executionId === row.executionId && row.revision !== undefined &&
        row.revision <= (prev.invalidatedRevision ?? -1)) continue;
    if (prev.revision !== undefined && row.revision !== undefined && row.revision < prev.revision && meta.epoch === bridgeEpoch) continue;
    // A submission carries its own execution binding: only the row's own
    // execution may attach it. Anything else is old evidence leaking
    // onto a new execution, which the details must never show.
    const submission =
      row.submission && row.submission.executionId === row.executionId ? row.submission : undefined;
    const validIdentity = !!row.executionId && row.revision !== undefined;
    const confirmed = validIdentity && row.kind === "ready" && row.confidence === "pm-confirmed" && !!row.handoff?.evidence && !!readyCompletedAt(row.reportedAt);
    // Age never changes the phase. A Working or PM-confirmed Ready row has no
    // heartbeat source, so demoting it after 30 s would call a busy worker
    // Unknown: a silence timer in disguise, which the status-truth contract
    // forbids. The observation age stays visible beside the badge instead.
    const phase: WorkerActivityPhase = row.kind === null ? "idle" : row.kind === "ready" && !confirmed ? "unknown" : row.kind;
    changed = writeSession(row.sessionId, snapshot({
      ...prev,
      outputActive: prev.outputActive,
      taskId: row.taskId,
      executionId: row.executionId,
      revision: row.revision,
      explicitPhase: phase,
      reason: row.kind === "ready" && !confirmed ? "Submitted · activity unverified" : row.reason,
      confidence: row.confidence,
      reportedAt: row.reportedAt,
      previousSubmission: row.history?.length ? row.history[row.history.length - 1]?.evidence : null,
      needsInput: row.kind === "needs-input",
      // An acknowledged row (kind null) keeps `submission` on the Bridge as the
      // record of what was sent, but it is cleared work: no surface may treat
      // it as a pending candidate. The next begin moves it into history.
      readyEvidence: row.kind === null ? null : submission?.evidence ?? (row.kind === "ready" ? row.evidence!.trim() : null),
      explicitWorking: row.kind === "working",
      completedAt: readyCompletedAt(submission?.at ?? row.completedAt),
      confirmedAt: row.confidence === "pm-confirmed" ? readyCompletedAt(row.handoff?.at) : null,
    })) || changed;
  }
  for (const sessionId of [...bridgeBound]) {
    if (seen.has(sessionId)) continue;
    bridgeBound.delete(sessionId);
    const prev = sessions.get(sessionId);
    if (!prev) continue;
    changed = writeSession(sessionId, snapshot({
      ...prev,
      explicitPhase: "unknown",
      reason: "Assignment missing; activity unverified",
      outputActive: prev.outputActive,
      needsInput: false,
      readyEvidence: prev.readyEvidence,
      explicitWorking: false,
      completedAt: prev.completedAt,
    })) || changed;
  }
  if (changed) emit();
}

export function markWorkerActivityUnknown(reason: string): void {
  let changed = false;
  for (const [id, state] of sessions) {
    changed = writeSession(id, { ...state, phase: "unknown", explicitPhase: "unknown", reason }) || changed;
  }
  if (changed) emit();
}

export function invalidateWorkerHandoff(sessionId: string, reason: string): WorkerActivitySnapshot {
  const prev = getWorkerActivity(sessionId);
  if (!prev.readyEvidence) return prev;
  const next = { ...prev, phase: "unknown" as const, explicitPhase: "unknown" as const, reason, invalidatedRevision: prev.revision };
  if (writeSession(sessionId, next)) emit();
  return next;
}
