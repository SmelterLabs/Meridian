/**
 * Cross-project attention summary — who needs the maintainer right now.
 *
 * Read-only derivation over the shared workerActivity store and the activity
 * freshness cache: Needs input and Submitted for review (a worker submission
 * is never confused with a PM-confirmed Ready). Only things the maintainer can act on
 * appear: an Unknown row with no submission (an unconfirmed dispatch paste, a
 * lost assignment) is the PM's to resolve and its tile pill shows it. No new request,
 * endpoint or poll lives here; classification reuses taskReportFor so the
 * summary can never disagree with the tile badges about what a report means.
 */

import { workersFromProject } from "./builderFolders";
import { normPath } from "./projectModel";
import {
  getWorkerActivity,
  taskReportFor,
  type WorkerActivitySnapshot,
} from "./workerActivity";
import {
  getActivityFreshness,
  type ActivityFreshness,
} from "../transport/workerActivity";

/** Structural subset of the registered project row (a real `Project` fits). */
export type AttentionProjectInput = {
  name: string;
  folder: string;
  /** Registered worker seats; read through `workersFromProject`. */
  workers?: unknown;
};

/** Structural subset of a live session row (a real `ProjectSessionRow` fits). */
export type AttentionSessionRow = {
  id: string;
  folder: string;
  status?: string;
};

/** Where a summarized terminal sits: owning project and seat. Dead/closed
 *  sessions are never enumerated — a summary row always has a live terminal. */
export type AttentionSessionSource = {
  sessionId: string;
  projectName: string;
  projectFolder: string;
  seatLabel: string | null;
};

export type AttentionSection = "needs-input" | "submitted";

export type AttentionEntry = {
  sessionId: string;
  section: AttentionSection;
  projectName: string;
  projectFolder: string;
  seatLabel: string | null;
  /** Bounded human line: reason, slice title, or submission evidence. */
  detail: string | null;
  /** The full unbounded line (still bridge-bounded at 280) for tooltips. */
  detailFull: string | null;
  /** True only for a PM-confirmed Ready whose execution the Bridge observed
   *  fresh at the SAME revision — ahead or behind is not current-ready. */
  currentReady: boolean;
  /** Worker submitted evidence the Bridge has not confirmed (never green). */
  unverifiedSubmission: boolean;
  pmConfirmed: boolean;
  invalidated: boolean;
  /** Seconds since the REPORT timestamp; null when the report carries none.
   *  Observation age is freshness only and never substitutes for this. */
  ageSeconds: number | null;
  ageLabel: string | null;
};

export type AttentionSummary = {
  needsInput: AttentionEntry[];
  submitted: AttentionEntry[];
};

export const EMPTY_ATTENTION_SUMMARY: AttentionSummary = {
  needsInput: [],
  submitted: [],
};

/** Rows keep one bounded line; the tooltip keeps the bridge-bounded full text. */
export const ATTENTION_DETAIL_LIMIT = 120;

function folderBasename(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

function seatLabelFor(
  project: AttentionProjectInput,
  sessionFolder: string,
): string | null {
  const target = normPath(sessionFolder);
  if (!target || target === normPath(project.folder)) return null;
  for (const worker of workersFromProject(project)) {
    if (typeof worker?.folder !== "string") continue;
    if (normPath(worker.folder) !== target) continue;
    if (typeof worker.label === "string" && worker.label.trim()) {
      return worker.label.trim();
    }
    if (typeof worker.number === "number") return `Worker ${worker.number}`;
    return folderBasename(worker.folder);
  }
  // Not a registered seat: still a named terminal under this project.
  return folderBasename(sessionFolder);
}

/**
 * Enumerate the live sessions a summary may cover, in project order. Dead or
 * closed rows are dropped BEFORE deduplication by session id (first remaining
 * project wins), so a stale dead duplicate cannot shadow the live session.
 * Leftover workspace keys with no registered project keep their rows rather
 * than silently dropping them.
 */
export function collectAttentionSessions(
  projects?: readonly AttentionProjectInput[] | null,
  sessionsByWorkspace?: ReadonlyMap<string, readonly AttentionSessionRow[]> | null,
): AttentionSessionSource[] {
  const out: AttentionSessionSource[] = [];
  const seen = new Set<string>();
  const covered = new Set<string>();
  const take = (
    project: { name: string; folder: string },
    rows: readonly AttentionSessionRow[] | undefined,
  ) => {
    const key = normPath(project.folder);
    if (covered.has(key)) return;
    covered.add(key);
    for (const row of rows ?? []) {
      if (!row || typeof row.id !== "string" || !row.id) continue;
      // Dead/closed sessions are omitted BEFORE deduplication: a stale dead
      // duplicate must never shadow the live session that shares its id.
      if (row.status === "dead") continue;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push({
        sessionId: row.id,
        projectName: project.name,
        projectFolder: project.folder,
        seatLabel: seatLabelFor(project, row.folder ?? ""),
      });
    }
  };
  for (const project of projects ?? []) {
    if (!project) continue;
    const key = normPath(project.folder);
    take(project, sessionsByWorkspace?.get(key));
  }
  if (sessionsByWorkspace) {
    for (const [key, rows] of sessionsByWorkspace) {
      if (covered.has(normPath(key))) continue;
      take({ name: folderBasename(key), folder: key }, rows);
    }
  }
  return out;
}

/** Compact age: 45s, 12m, 3h, 2d. Null stays null. */
export function formatAttentionAge(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function boundDetail(text: string | null | undefined): string | null {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return null;
  if (trimmed.length <= ATTENTION_DETAIL_LIMIT) return trimmed;
  return `${trimmed.slice(0, ATTENTION_DETAIL_LIMIT - 1).trimEnd()}…`;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Reported age comes from the REPORT's own timestamp, never from the
 * observation age: a freshly observed ten-minute-old report still reads ten
 * minutes. Observation data is freshness only; no timestamp is invented when
 * the report carries none.
 */
function ageFor(
  snapshot: WorkerActivitySnapshot,
  now: () => number,
): number | null {
  const reported = parseTime(snapshot.reportedAt) ?? parseTime(snapshot.completedAt);
  if (reported === null) return null;
  return Math.max(0, (now() - reported) / 1000);
}

function invalidatedSubmission(snapshot: WorkerActivitySnapshot): boolean {
  if (snapshot.invalidatedRevision === undefined) return false;
  if (snapshot.revision === undefined) return true;
  return snapshot.invalidatedRevision >= snapshot.revision;
}

/**
 * Derive the two sections from cached store state. Pure: store reads are
 * injected (defaulting to the live shared caches) and the clock is injected
 * too, so tests can pin all three.
 */
export function selectAttentionSummary({
  projects,
  sessionsByWorkspace,
  activityOf = getWorkerActivity,
  freshnessOf = getActivityFreshness,
  now = () => Date.now(),
}: {
  projects?: readonly AttentionProjectInput[] | null;
  sessionsByWorkspace?: ReadonlyMap<string, readonly AttentionSessionRow[]> | null;
  activityOf?: (sessionId: string) => WorkerActivitySnapshot;
  freshnessOf?: (executionId?: string) => ActivityFreshness;
  now?: () => number;
} = {}): AttentionSummary {
  const needsInput: AttentionEntry[] = [];
  const submitted: AttentionEntry[] = [];

  for (const source of collectAttentionSessions(projects, sessionsByWorkspace)) {
    const snapshot = activityOf(source.sessionId);
    // Idle is the store's "acked/cleared": an acknowledged Bridge row maps to
    // idle with no ready evidence, so it never appears; nor do sessions with
    // no report. Closed sessions are not enumerated.
    if (
      snapshot.phase === "idle" &&
      !snapshot.needsInput &&
      !snapshot.readyEvidence
    ) {
      continue;
    }
    if (snapshot.phase === "working" || snapshot.phase === "fixing" || snapshot.phase === "reviewing") {
      continue;
    }
    const report = taskReportFor(snapshot);
    const observation = freshnessOf(snapshot.executionId);
    const ageSeconds = ageFor(snapshot, now);
    const invalidated = invalidatedSubmission(snapshot);
    // Current-ready demands the Bridge observed THIS execution fresh at the
    // SAME revision the report carries: ahead or behind is not current, and a
    // PM-confirmed old report alone never implies it.
    const revisionMatch =
      observation.revision !== undefined &&
      snapshot.revision !== undefined &&
      observation.revision === snapshot.revision;
    const detailFull =
      snapshot.needsInput || report.kind === "needs-input"
        ? report.kind === "needs-input"
          ? report.reason
          : snapshot.reason?.trim() || null
        : report.kind === "ready" && !invalidated
          ? observation.slice?.title?.trim() || report.evidence
          : snapshot.reason?.trim() || observation.slice?.title?.trim() || null;

    let section: AttentionSection | null = null;
    let pmConfirmed = false;
    let unverifiedSubmission = false;
    if (snapshot.needsInput || report.kind === "needs-input") {
      section = "needs-input";
    } else if (
      report.kind === "ready" &&
      report.origin === "pm-confirmed" &&
      snapshot.phase === "ready"
    ) {
      section = "submitted";
      pmConfirmed = true;
    } else if (report.kind === "ready" && !invalidated) {
      section = "submitted";
      unverifiedSubmission = true;
    }
    if (!section) continue;

    const entry: AttentionEntry = {
      sessionId: source.sessionId,
      section,
      projectName: source.projectName,
      projectFolder: source.projectFolder,
      seatLabel: source.seatLabel,
      detail: boundDetail(detailFull),
      detailFull,
      currentReady: pmConfirmed && observation.freshness === "fresh" && revisionMatch,
      unverifiedSubmission,
      pmConfirmed,
      invalidated,
      ageSeconds,
      ageLabel: formatAttentionAge(ageSeconds),
    };
    (section === "needs-input" ? needsInput : submitted).push(entry);
  }

  return { needsInput, submitted };
}
