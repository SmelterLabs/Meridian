import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ProcessRunner } from "./bounded-spawn.js";
import { terminalShells } from "./terminal-shells.js";
import {
  ALL_CLI_IDS,
  CLI_DISPLAY_NAMES,
  CLI_NPM_PACKAGES,
  checkPathExists,
  createDefaultExternalProcessScanner,
  detectCli as defaultDetectCli,
  detectInstalledClis as defaultDetectInstalledClis,
  fetchNpmLatestVersion,
  isExternalProcessRunningForCli,
  isNewerVersion,
  resolveDetectorDeps,
  type CliDetectorDeps,
  type CliId,
  type CliUpdateRow,
  type CliUpdateState,
  type ExternalProcessInfo,
  type ExternalProcessScanner,
  type UpdateCommandSpec,
} from "./cli-update-providers.js";

export type { CliId, CliUpdateRow, CliUpdateState };
export { ALL_CLI_IDS, CLI_DISPLAY_NAMES };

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

export interface CliUpdatesManagerDeps extends CliDetectorDeps {
  readonly termhostOrigin: string;
  readonly token: string;
  readonly listSessions?: () => Promise<Map<string, number> | null>;
  readonly detectCli?: typeof defaultDetectCli;
  readonly detectInstalledClis?: typeof defaultDetectInstalledClis;
  readonly fetchLatestVersion?: (packageName: string, signal?: AbortSignal) => Promise<string | null>;
  readonly latestVersionTtlMs?: number;
  readonly now?: () => number;
}

const DEFAULT_LATEST_VERSION_TTL_MS = 30 * 60 * 1000;

const RUNTIME_KNOWN_HARNESSES = new Set([
  "claude",
  "codex",
  ...terminalShells,
  "grok",
  "antigravity",
  "copilot",
  "opencode",
  "muse",
]);

/**
 * Validates the body of POST /cli-updates/run
 */
export function validateRunBody(body: unknown): {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string;
  readonly code?: string;
  readonly ids?: readonly CliId[];
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      status: 400,
      error: "Request body must be a JSON object.",
      code: "invalid_request",
    };
  }

  const keys = Object.keys(body);
  for (const k of keys) {
    if (k !== "ids") {
      return {
        ok: false,
        status: 400,
        error: `Unknown field in update run request: ${k}`,
        code: "invalid_request",
      };
    }
  }

  const record = body as { ids?: unknown };
  if (record.ids === undefined) {
    return { ok: true, status: 200, ids: ALL_CLI_IDS };
  }

  if (!Array.isArray(record.ids)) {
    return {
      ok: false,
      status: 400,
      error: "ids must be an array.",
      code: "invalid_request",
    };
  }

  if (record.ids.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "ids array cannot be empty.",
      code: "invalid_request",
    };
  }

  const seen = new Set<string>();
  const validatedIds: CliId[] = [];

  for (const rawId of record.ids) {
    if (typeof rawId !== "string") {
      return {
        ok: false,
        status: 400,
        error: "All ids must be strings.",
        code: "invalid_request",
      };
    }
    if (seen.has(rawId)) {
      return {
        ok: false,
        status: 400,
        error: `Duplicate CLI id: ${rawId}`,
        code: "invalid_request",
      };
    }
    seen.add(rawId);

    if (!ALL_CLI_IDS.includes(rawId as CliId)) {
      return {
        ok: false,
        status: 400,
        error: `Unknown CLI id: ${rawId}`,
        code: "invalid_request",
      };
    }
    validatedIds.push(rawId as CliId);
  }

  return { ok: true, status: 200, ids: validatedIds };
}

/**
 * Validates the body of POST /cli-updates/refresh
 */
export function validateRefreshBody(body: unknown): {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string;
  readonly code?: string;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      status: 400,
      error: "Request body must be a JSON object.",
      code: "invalid_request",
    };
  }

  if (Object.keys(body).length > 0) {
    return {
      ok: false,
      status: 400,
      error: "Refresh request body must be an empty object.",
      code: "invalid_request",
    };
  }

  return { ok: true, status: 200 };
}

/**
 * Fetches /pty/list_sessions from runtime using bounded fetch and strict validation.
 * Returns null if network error, non-200, malformed shape, or unknown harness found.
 */
export async function fetchLiveRuntimeSessions(
  termhostOrigin: string,
  token: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<{ id: string; harness: string }[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(`${termhostOrigin}/pty/list_sessions`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      return null;
    }

    const data: unknown = await res.json();
    if (!Array.isArray(data)) {
      return null;
    }

    const live: { id: string; harness: string }[] = [];

    for (const item of data) {
      if (typeof item !== "object" || item === null) {
        return null;
      }
      const record = item as { id?: unknown; alive?: unknown; harness?: unknown };
      if (typeof record.id !== "string" || record.id.length === 0) {
        return null;
      }
      if (typeof record.alive !== "boolean") {
        return null;
      }
      if (typeof record.harness !== "string") {
        return null;
      }

      // Check for unknown harness
      if (!RUNTIME_KNOWN_HARNESSES.has(record.harness)) {
        return null;
      }

      if (record.alive) {
        live.push({ id: record.id, harness: record.harness });
      }
    }

    return live;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRuntimeSessions(
  termhostOrigin: string,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<Map<string, number> | null> {
  const live = await fetchLiveRuntimeSessions(termhostOrigin, token, fetchFn);
  if (!live) return null;
  const counts = new Map<string, number>();
  for (const { harness } of live) counts.set(harness, (counts.get(harness) ?? 0) + 1);
  return counts;
}

export class CliUpdatesManager {
  private cachedSnapshot: CliUpdatesSnapshot | null = null;
  private latestCheckedAtMs: number | null = null;
  private inFlightRefresh: Promise<CliUpdatesSnapshot> | null = null;
  private inFlightLatestCheck: Promise<CliUpdatesSnapshot> | null = null;
  private inFlightBusyCheck: Promise<CliUpdatesSnapshot> | null = null;
  private activeRefreshAbortController: AbortController | null = null;
  private activeBusyCheckAbortController: AbortController | null = null;
  private snapshotGeneration = 0;
  private uncertainStart = false;
  private activeJob: {
    readonly jobId: string;
    readonly abortController: AbortController;
    readonly promise: Promise<void>;
  } | null = null;
  private inFlightPtyStarts = 0;
  private isClosed = false;
  private readonly runCompleteListeners = new Set<() => void>();
  private readonly deps: CliUpdatesManagerDeps;
  private readonly latestVersionTtlMs: number;
  private readonly now: () => number;

  constructor(deps: CliUpdatesManagerDeps) {
    this.deps = deps;
    this.latestVersionTtlMs = deps.latestVersionTtlMs ?? DEFAULT_LATEST_VERSION_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  onRunComplete(listener: () => void): () => void {
    this.runCompleteListeners.add(listener);
    return () => {
      this.runCompleteListeners.delete(listener);
    };
  }

  isUpdateRunning(): boolean {
    return this.activeJob !== null;
  }

  markUncertainStart(): void {
    this.uncertainStart = true;
  }

  setUncertainStart(uncertain: boolean): void {
    if (uncertain) {
      this.uncertainStart = true;
    }
  }

  hasUncertainStart(): boolean {
    return this.uncertainStart;
  }

  incrementInFlightStarts(): void {
    this.inFlightPtyStarts++;
  }

  decrementInFlightStarts(): void {
    this.inFlightPtyStarts = Math.max(0, this.inFlightPtyStarts - 1);
  }

  getInFlightStarts(): number {
    return this.inFlightPtyStarts;
  }

  private async getSessions(): Promise<Map<string, number> | null> {
    try {
      if (this.deps.listSessions) {
        return await this.deps.listSessions();
      }
      return await fetchRuntimeSessions(this.deps.termhostOrigin, this.deps.token);
    } catch {
      return null;
    }
  }

  private formatRow(
    row: CliUpdateRow,
    liveSessions: number | null,
  ): CliUpdateRow {
    let state = row.state;
    let detail = row.detail;
    // Detector readiness only means that an updater exists.
    if (liveSessions !== null && liveSessions > 0) {
      state = "busy";
      detail = `${liveSessions} active tile${liveSessions === 1 ? "" : "s"} open`;
    } else if (state === "ready" || state === "current" || state === "updated") {
      if (state !== "updated" && row.updateAvailable === false) {
        state = "current";
        detail = "Up to date";
      } else if (state === "current" && row.updateAvailable === true) {
        state = "ready";
      } else if (state === "ready" && row.updateAvailable === undefined) {
        detail = "Latest version unknown";
      }
      if (liveSessions === null && row.updateAvailable === true) {
        detail = "Runtime sessions unavailable; update blocked for safety";
      }
    }
    const canUpdate = liveSessions === 0 && row.updateAvailable === true &&
      (state === "ready" || state === "updated" || (state === "failed" && row.installation !== null));

    return {
      id: row.id,
      name: row.name,
      version: row.version,
      previousVersion: row.previousVersion,
      ...(row.latestVersion !== undefined ? { latestVersion: row.latestVersion } : {}),
      ...(row.updateAvailable !== undefined ? { updateAvailable: row.updateAvailable } : {}),
      installation: row.installation,
      state,
      detail,
      canUpdate,
      activeSessions: liveSessions,
    };
  }

  private async fetchLatestVersionsForRows(
    rows: readonly CliUpdateRow[],
    signal?: AbortSignal,
  ): Promise<Map<CliId, string | null>> {
    const latestByCli = new Map<CliId, string | null>();
    if (!this.deps.fetchLatestVersion) return latestByCli;
    const fetchLatest = this.deps.fetchLatestVersion;
    await Promise.all(
      rows.map(async (r) => {
        const pkgName = CLI_NPM_PACKAGES[r.id];
        if (!pkgName || r.version === null || r.state === "missing") return;
        try {
          const latest = await fetchLatest(pkgName, signal);
          latestByCli.set(r.id, latest);
        } catch {
          latestByCli.set(r.id, null);
        }
      }),
    );
    return latestByCli;
  }

  private mergeLatestVersion(
    row: CliUpdateRow,
    existingLatest: string | null | undefined,
    existingAvailable: boolean | undefined,
    latestByCli: Map<CliId, string | null>,
  ): { latestVersion?: string | null; updateAvailable?: boolean } {
    const fetchedLatest = latestByCli.get(row.id);
    // Preserve a previously known latestVersion when a transient registry lookup returns null.
    const latestVersion = fetchedLatest === null ? existingLatest ?? null : fetchedLatest ?? existingLatest;
    if (latestVersion !== undefined) {
      if (!latestVersion || !row.version) return { latestVersion };
      return { latestVersion, updateAvailable: isNewerVersion(row.version, latestVersion) };
    }
    if (existingAvailable !== undefined) {
      return { updateAvailable: existingAvailable };
    }
    return {};
  }

  private async refreshLatestVersions(): Promise<CliUpdatesSnapshot> {
    if (this.inFlightLatestCheck) {
      return this.inFlightLatestCheck;
    }
    const base = this.cachedSnapshot;
    if (!base || !this.deps.fetchLatestVersion || this.isUpdateRunning() || this.isClosed) {
      return base!;
    }
    const gen = this.snapshotGeneration;
    const abortController = new AbortController();
    const checkPromise = (async () => {
      try {
        const latestByCli = await this.fetchLatestVersionsForRows(base.rows, abortController.signal);
        const nowMs = this.now();
        if (this.snapshotGeneration !== gen || this.activeJob !== null || !this.cachedSnapshot) {
          return this.cachedSnapshot ?? base;
        }
        const rows = this.cachedSnapshot.rows.map((r) => {
          const merged = this.mergeLatestVersion(r, r.latestVersion, r.updateAvailable, latestByCli);
          const newlyAvailable = merged.updateAvailable && !r.updateAvailable &&
            (r.state === "ready" || r.state === "current");
          return this.formatRow({
            ...r, ...merged, detail: newlyAvailable ? "Ready to update" : r.detail,
          }, r.activeSessions);
        });
        const updated: CliUpdatesSnapshot = {
          ...this.cachedSnapshot,
          rows,
        };
        this.cachedSnapshot = updated;
        this.latestCheckedAtMs = nowMs;
        return updated;
      } finally {
        this.inFlightLatestCheck = null;
      }
    })();
    this.inFlightLatestCheck = checkPromise;
    return checkPromise;
  }

  private resolveExternalProcessScanner(): ExternalProcessScanner | undefined {
    return (
      this.deps.externalProcessScanner ??
      (this.deps.platform === "win32"
        ? createDefaultExternalProcessScanner(this.deps.runner, this.deps.env)
        : undefined)
    );
  }

  private async recheckBusyRows(): Promise<CliUpdatesSnapshot> {
    if (this.inFlightBusyCheck) {
      return this.inFlightBusyCheck;
    }
    const base = this.cachedSnapshot;
    if (!base || this.isUpdateRunning() || this.inFlightRefresh || this.isClosed) {
      return base!;
    }
    const busyRows = base.rows.filter((r) => r.state === "busy");
    if (busyRows.length === 0) {
      return base;
    }
    const gen = this.snapshotGeneration;
    const abortController = new AbortController();
    this.activeBusyCheckAbortController = abortController;
    const checkPromise = (async () => {
      try {
        const sessions = await this.getSessions();
        const needsExternalScan =
          sessions !== null && busyRows.some((r) => (sessions.get(r.id) ?? 0) === 0);
        const scanner = needsExternalScan ? this.resolveExternalProcessScanner() : undefined;
        let procs: readonly ExternalProcessInfo[] | null | undefined;
        if (scanner) {
          try {
            procs = await scanner(abortController.signal);
          } catch {
            procs = null;
          }
        }
        let museLocked = false;
        if (
          sessions !== null &&
          (sessions.get("muse") ?? 0) === 0 &&
          busyRows.some((r) => r.id === "muse")
        ) {
          const localappdata = this.deps.env?.LOCALAPPDATA ?? process.env.LOCALAPPDATA;
          if (localappdata) {
            try {
              museLocked = await checkPathExists(
                this.deps.fs,
                join(localappdata, "Programs", "muse", ".muse-update-lock"),
              );
            } catch {
              museLocked = true;
            }
          }
        }

        if (this.snapshotGeneration !== gen || this.activeJob !== null || !this.cachedSnapshot) {
          return this.cachedSnapshot ?? base;
        }

        const rows = this.cachedSnapshot.rows.map((r) => {
          if (r.state !== "busy") return r;
          const live = sessions ? (sessions.get(r.id) ?? 0) : null;
          if (live === null) {
            return {
              ...r,
              state: "busy" as CliUpdateState,
              detail: "Runtime sessions unavailable; update blocked for safety",
              canUpdate: false,
              activeSessions: null,
            };
          }
          if (live > 0) {
            return {
              ...r,
              state: "busy" as CliUpdateState,
              detail: `${live} active tile${live === 1 ? "" : "s"} open`,
              canUpdate: false,
              activeSessions: live,
            };
          }
          if (scanner) {
            if (procs === null || procs === undefined) {
              return {
                ...r,
                state: "busy" as CliUpdateState,
                detail: "External process inspection failed; update blocked",
                canUpdate: false,
                activeSessions: 0,
              };
            }
            const matchingPid = isExternalProcessRunningForCli(
              r.id,
              procs,
              this.deps.env ?? process.env,
            );
            if (matchingPid !== null) {
              return {
                ...r,
                state: "busy" as CliUpdateState,
                detail: `External process using this installation is running (PID ${matchingPid})`,
                canUpdate: false,
                activeSessions: 0,
              };
            }
          }
          if (r.id === "muse" && museLocked) {
            return {
              ...r,
              state: "busy" as CliUpdateState,
              detail: "Muse update lock is present (.muse-update-lock)",
              canUpdate: false,
              activeSessions: 0,
            };
          }
          if (r.installation === null) {
            return { ...r, activeSessions: 0 };
          }
          return this.formatRow({ ...r, state: "ready", detail: "Ready to update" }, 0);
        });

        const updated: CliUpdatesSnapshot = {
          ...this.cachedSnapshot,
          rows,
        };
        this.cachedSnapshot = updated;
        return updated;
      } finally {
        this.inFlightBusyCheck = null;
        if (this.activeBusyCheckAbortController === abortController) {
          this.activeBusyCheckAbortController = null;
        }
      }
    })();
    this.inFlightBusyCheck = checkPromise;
    return checkPromise;
  }

  async getSnapshot(): Promise<CliUpdatesSnapshot> {
    if (this.cachedSnapshot) {
      if (!this.isUpdateRunning() && !this.inFlightRefresh && !this.isClosed) {
        if (
          this.deps.fetchLatestVersion &&
          (this.latestCheckedAtMs === null || this.now() - this.latestCheckedAtMs >= this.latestVersionTtlMs)
        ) {
          await this.refreshLatestVersions();
        }
        if (this.cachedSnapshot?.rows.some((r) => r.state === "busy")) {
          return this.recheckBusyRows();
        }
      }
      return this.cachedSnapshot;
    }
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }
    return this.refresh();
  }

  async refresh(): Promise<CliUpdatesSnapshot> {
    if (this.isClosed) {
      const err = new Error("Server is shutting down.") as Error & {
        status: number;
        code: string;
      };
      err.status = 503;
      err.code = "shutting_down";
      throw err;
    }

    if (this.isUpdateRunning()) {
      const err = new Error("CLI update is in progress.") as Error & {
        status: number;
        code: string;
      };
      err.status = 409;
      err.code = "cli_update_in_progress";
      throw err;
    }

    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const gen = this.snapshotGeneration;
    const abortController = new AbortController();
    this.activeRefreshAbortController = abortController;

    let refreshPromise: Promise<CliUpdatesSnapshot>;
    refreshPromise = (async () => {
      try {
        const detectFn = this.deps.detectInstalledClis ?? defaultDetectInstalledClis;
        const rawRows = await detectFn({
          ...this.deps,
          signal: abortController.signal,
        });
        const sessions = await this.getSessions();
        const latestByCli = await this.fetchLatestVersionsForRows(rawRows, abortController.signal);
        const nowMs = this.now();

        const rows: CliUpdateRow[] = rawRows.map((r) => {
          const live = sessions ? (sessions.get(r.id) ?? 0) : null;
          // Preserve previousVersion if already known in cache
          const existing = this.cachedSnapshot?.rows.find((cached) => cached.id === r.id);
          const mergedLatest = this.mergeLatestVersion(
            r,
            existing?.latestVersion,
            existing?.updateAvailable,
            latestByCli,
          );
          const baseRow: CliUpdateRow = {
            ...r,
            previousVersion: existing?.previousVersion ?? null,
            ...mergedLatest,
          };
          return this.formatRow(baseRow, live);
        });

        const snapshot: CliUpdatesSnapshot = {
          schema: "meridian-cli-updates/v1",
          checkedAt: new Date(nowMs).toISOString(),
          running: false,
          jobId: this.cachedSnapshot?.jobId ?? null,
          startedAt: this.cachedSnapshot?.startedAt ?? null,
          finishedAt: this.cachedSnapshot?.finishedAt ?? null,
          rows,
          error: null,
        };

        // Fence stale commits!
        if (this.snapshotGeneration === gen && this.activeJob === null) {
          this.cachedSnapshot = snapshot;
          if (this.deps.fetchLatestVersion) {
            this.latestCheckedAtMs = nowMs;
          }
        }
        return snapshot;
      } finally {
        this.inFlightRefresh = null;
        if (this.activeRefreshAbortController === abortController) {
          this.activeRefreshAbortController = null;
        }
      }
    })();

    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  }

  startUpdate(ids?: readonly CliId[]): {
    readonly ok: boolean;
    readonly status: number;
    readonly error?: string;
    readonly code?: string;
    readonly snapshot?: CliUpdatesSnapshot;
  } {
    if (this.isClosed) {
      return {
        ok: false,
        status: 503,
        error: "Server is shutting down.",
        code: "shutting_down",
      };
    }

    if (this.isUpdateRunning()) {
      return {
        ok: false,
        status: 409,
        error: "CLI update is already in progress.",
        code: "cli_update_in_progress",
      };
    }

    if (this.inFlightRefresh) {
      return {
        ok: false,
        status: 409,
        error: "CLI discovery is in progress; retry.",
        code: "refresh_in_progress",
      };
    }

    if (this.inFlightPtyStarts > 0) {
      return {
        ok: false,
        status: 409,
        error: "Terminal launch is in progress; retry.",
        code: "pty_start_in_progress",
      };
    }

    if (this.uncertainStart) {
      return {
        ok: false,
        status: 409,
        error: "Ambiguous PTY start outcome pending; updates blocked until Bridge restart.",
        code: "pty_start_uncertain",
      };
    }

    const targetIds = ids && ids.length > 0 ? [...ids] : [...ALL_CLI_IDS];
    const jobId = randomUUID();
    const startedAt = new Date().toISOString();
    this.snapshotGeneration++;

    const baselineRows: readonly CliUpdateRow[] =
      this.cachedSnapshot?.rows ??
      ALL_CLI_IDS.map((id) => ({
        id,
        name: CLI_DISPLAY_NAMES[id],
        version: null,
        previousVersion: null,
        installation: null,
        state: "ready" as CliUpdateState,
        detail: "Not yet checked",
        canUpdate: false,
        activeSessions: null,
      }));

    const claimedRows: CliUpdateRow[] = baselineRows.map((r) => {
      if (targetIds.includes(r.id)) {
        return {
          ...r,
          state: "queued",
          detail: "Queued for update",
          canUpdate: false,
        };
      }
      return {
        ...r,
        canUpdate: false,
      };
    });

    const snapshot: CliUpdatesSnapshot = {
      schema: "meridian-cli-updates/v1",
      checkedAt: this.cachedSnapshot?.checkedAt ?? startedAt,
      running: true,
      jobId,
      startedAt,
      finishedAt: null,
      rows: claimedRows,
      error: null,
    };

    this.cachedSnapshot = snapshot;

    const abortController = new AbortController();
    const promise = this.runUpdateJob(jobId, targetIds, abortController.signal)
      .catch(() => {
        // Detached promise error caught - prevents unhandled rejection
      })
      .finally(() => {
        this.activeJob = null;
        if (!this.isClosed) {
          for (const listener of this.runCompleteListeners) {
            try {
              listener();
            } catch {
              // Completion listeners must never break update teardown
            }
          }
        }
      });

    this.activeJob = { jobId, abortController, promise };

    return {
      ok: true,
      status: 202,
      snapshot,
    };
  }

  private async runUpdateCommand(
    command: UpdateCommandSpec,
    step: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (signal.aborted) return `${step} cancelled`;
    const result = await this.deps.runner(command.executable, command.args, {
      cwd: command.cwd,
      env: command.env,
      timeoutMs: command.timeoutMs,
      signal,
    });
    if (result.timedOut) return `${step} timed out`;
    if (result.aborted) return `${step} cancelled`;
    if (result.exitCode !== 0) return `${step} process exited with code ${result.exitCode}`;
    return null;
  }

  private async runUpdateJob(
    jobId: string,
    targetIds: readonly CliId[],
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const detectFn = this.deps.detectCli ?? defaultDetectCli;

      // 1. If snapshot rows are unpopulated (e.g. started without prior GET), populate them!
      for (const row of this.cachedSnapshot?.rows ?? []) {
        if (row.version === null && row.installation === null) {
          try {
            const d = await detectFn(row.id, {
              ...this.deps,
              signal,
            });
            if (this.cachedSnapshot) {
              const rows = this.cachedSnapshot.rows.map((r) =>
                r.id === row.id
                  ? {
                      ...r,
                      name: d.name,
                      version: d.version,
                      installation: d.installation,
                      ...(targetIds.includes(r.id)
                        ? {}
                        : {
                            state: d.state as CliUpdateState,
                            detail: d.detail,
                          }),
                    }
                  : r,
              );
              this.cachedSnapshot = { ...this.cachedSnapshot, rows };
            }
          } catch {
            if (this.cachedSnapshot) {
              const rows = this.cachedSnapshot.rows.map((r) =>
                r.id === row.id
                  ? {
                      ...r,
                      state: "unsupported" as CliUpdateState,
                      detail: "Discovery failed",
                      canUpdate: false,
                    }
                  : r,
              );
              this.cachedSnapshot = { ...this.cachedSnapshot, rows };
            }
          }
        }
      }

      for (const id of targetIds) {
        if (signal.aborted) {
          break;
        }

        try {
          // Set row state to running
          if (this.cachedSnapshot) {
            const rows = this.cachedSnapshot.rows.map((r) =>
              r.id === id ? { ...r, state: "running" as CliUpdateState, detail: "Updating...", canUpdate: false } : r,
            );
            this.cachedSnapshot = { ...this.cachedSnapshot, rows };
            this.snapshotGeneration++;
          }

          // Recheck sessions immediately before running
          const sessions = await this.getSessions();
          if (sessions === null) {
            if (this.cachedSnapshot) {
              const rows = this.cachedSnapshot.rows.map((r) =>
                r.id === id
                  ? {
                      ...r,
                      state: "busy" as CliUpdateState,
                      detail: "Runtime session safety unavailable; update skipped",
                      canUpdate: false,
                      activeSessions: null,
                    }
                  : r,
              );
              this.cachedSnapshot = { ...this.cachedSnapshot, rows };
              this.snapshotGeneration++;
            }
            continue;
          }

          const liveCount = sessions.get(id) ?? 0;
          if (liveCount > 0) {
            if (this.cachedSnapshot) {
              const rows = this.cachedSnapshot.rows.map((r) =>
                r.id === id
                  ? {
                      ...r,
                      state: "busy" as CliUpdateState,
                      detail: `${liveCount} active tile${liveCount === 1 ? "" : "s"} open; update skipped`,
                      canUpdate: false,
                      activeSessions: liveCount,
                    }
                  : r,
              );
              this.cachedSnapshot = { ...this.cachedSnapshot, rows };
              this.snapshotGeneration++;
            }
            continue;
          }

          // Check external process scanner before updater child exists
          const scanner = this.resolveExternalProcessScanner();
          if (scanner) {
            const procs = await scanner(signal);
            if (procs === null) {
              if (this.cachedSnapshot) {
                const rows = this.cachedSnapshot.rows.map((r) =>
                  r.id === id
                    ? {
                        ...r,
                        state: "busy" as CliUpdateState,
                        detail: "External process inspection failed; update skipped",
                        canUpdate: false,
                        activeSessions: liveCount,
                      }
                    : r,
                );
                this.cachedSnapshot = { ...this.cachedSnapshot, rows };
                this.snapshotGeneration++;
              }
              continue;
            }
            const matchingPid = isExternalProcessRunningForCli(id, procs, this.deps.env ?? process.env);
            if (matchingPid !== null) {
              if (this.cachedSnapshot) {
                const rows = this.cachedSnapshot.rows.map((r) =>
                  r.id === id
                    ? {
                        ...r,
                        state: "busy" as CliUpdateState,
                        detail: `External process using this installation is running (PID ${matchingPid}); update skipped`,
                        canUpdate: false,
                        activeSessions: liveCount,
                      }
                    : r,
                );
                this.cachedSnapshot = { ...this.cachedSnapshot, rows };
                this.snapshotGeneration++;
              }
              continue;
            }
          }

          // Special check for Muse lock file before updater execution
          if (id === "muse") {
            const localappdata = this.deps.env?.LOCALAPPDATA ?? process.env.LOCALAPPDATA;
            if (localappdata) {
              const lockPath = join(localappdata, "Programs", "muse", ".muse-update-lock");
              if (await checkPathExists(this.deps.fs, lockPath)) {
                if (this.cachedSnapshot) {
                  const rows = this.cachedSnapshot.rows.map((r) =>
                    r.id === id
                      ? {
                          ...r,
                          state: "busy" as CliUpdateState,
                          detail: "Muse update lock is present (.muse-update-lock)",
                          canUpdate: false,
                          activeSessions: liveCount,
                        }
                      : r,
                  );
                  this.cachedSnapshot = { ...this.cachedSnapshot, rows };
                  this.snapshotGeneration++;
                }
                continue;
              }
            }
          }

          // Detect target
          const detected = await detectFn(id, {
            ...this.deps,
            signal,
          });
          if (signal.aborted) {
            break;
          }

          // Populate detected details onto row
          if (this.cachedSnapshot) {
            const rows = this.cachedSnapshot.rows.map((r) =>
              r.id === id
                ? {
                    ...r,
                    name: detected.name,
                    version: detected.version ?? r.version,
                    installation: detected.installation ?? r.installation,
                  }
                : r,
            );
            this.cachedSnapshot = { ...this.cachedSnapshot, rows };
          }

          if (detected.state !== "ready" || !detected.supported || !detected.updateCommand) {
            if (this.cachedSnapshot) {
              const rows = this.cachedSnapshot.rows.map((r) =>
                r.id === id
                  ? {
                      ...r,
                      state: detected.state,
                      detail: detected.detail,
                      canUpdate: false,
                      activeSessions: liveCount,
                    }
                  : r,
              );
              this.cachedSnapshot = { ...this.cachedSnapshot, rows };
              this.snapshotGeneration++;
            }
            continue;
          }

          const previousVersion = detected.version;
          let failure = await this.runUpdateCommand(detected.updateCommand, "Update", signal);
          if (!failure && detected.postinstallCommand) {
            failure = await this.runUpdateCommand(detected.postinstallCommand, "Postinstall", signal);
          }
          const postVersion = failure ? null : await detected.verifyPostUpdate({ ...this.deps, signal });
          if (!failure && postVersion !== null && detected.cleanupCommand) {
            failure = await this.runUpdateCommand(detected.cleanupCommand, "Previous package removal", signal);
          }
          if (!failure && postVersion !== null && detected.linkCommand) {
            failure = await this.runUpdateCommand(detected.linkCommand, "Command link", signal);
          }
          if (failure || postVersion === null) {
            if (this.cachedSnapshot) {
              const rows = this.cachedSnapshot.rows.map((r) =>
                r.id === id
                  ? {
                      ...r,
                      state: "failed" as CliUpdateState,
                      detail: failure ?? "Post-update version verification failed",
                      canUpdate: false,
                      activeSessions: liveCount,
                    }
                  : r,
              );
              this.cachedSnapshot = { ...this.cachedSnapshot, rows };
              this.snapshotGeneration++;
            }
            continue;
          }

          const isUpdated = previousVersion !== postVersion;
          const newState: CliUpdateState = isUpdated ? "updated" : "current";
          const newDetail = isUpdated
            ? `Updated from ${previousVersion ?? "unknown"} to ${postVersion}`
            : `No version change observed (version ${postVersion})`;

          if (this.cachedSnapshot) {
            const rows = this.cachedSnapshot.rows.map((r) =>
              r.id === id
                ? {
                    ...r,
                    version: postVersion,
                    installation: detected.updatedInstallation ?? r.installation,
                    previousVersion: previousVersion,
                    ...(r.latestVersion
                      ? {
                          updateAvailable: isNewerVersion(postVersion, r.latestVersion),
                        }
                      : {}),
                    state: newState,
                    detail: newDetail,
                    canUpdate: false,
                    activeSessions: liveCount,
                  }
                : r,
            );
            this.cachedSnapshot = { ...this.cachedSnapshot, rows };
            this.snapshotGeneration++;
          }
        } catch {
          if (this.cachedSnapshot) {
            const rows = this.cachedSnapshot.rows.map((r) =>
              r.id === id
                ? {
                    ...r,
                    state: "failed" as CliUpdateState,
                    detail: "Update failed",
                    canUpdate: false,
                  }
                : r,
            );
            this.cachedSnapshot = { ...this.cachedSnapshot, rows };
            this.snapshotGeneration++;
          }
        }
      }
    } finally {
      // Re-evaluate session safety & canUpdate for final snapshot
      let finalSessions: Map<string, number> | null = null;
      try {
        finalSessions = await this.getSessions();
      } catch {
        finalSessions = null;
      }
      if (this.cachedSnapshot) {
        const finishedAt = new Date().toISOString();
        const rows = this.cachedSnapshot.rows.map((r) => {
          const live = finalSessions ? (finalSessions.get(r.id) ?? 0) : null;
          let row = r;
          if (row.state === "queued" || row.state === "running") {
            row = {
              ...row,
              state: "failed",
              detail: "Update stopped unexpectedly",
            };
          }
          return this.formatRow(row, live);
        });

        this.cachedSnapshot = {
          ...this.cachedSnapshot,
          running: false,
          finishedAt,
          rows,
        };
        this.snapshotGeneration++;
      }
    }
  }

  async close(): Promise<void> {
    this.isClosed = true;
    if (this.activeRefreshAbortController) {
      this.activeRefreshAbortController.abort();
    }
    if (this.activeBusyCheckAbortController) {
      this.activeBusyCheckAbortController.abort();
    }
    if (this.activeJob) {
      this.activeJob.abortController.abort();
      try {
        await this.activeJob.promise;
      } catch {
        // Ignore
      }
    }
    if (this.inFlightRefresh) {
      try {
        await this.inFlightRefresh;
      } catch {
        // Ignore
      }
    }
    if (this.inFlightBusyCheck) {
      try {
        await this.inFlightBusyCheck;
      } catch {
        // Ignore
      }
    }
  }
}

export function createProductionCliUpdatesManager(options: {
  readonly termhostOrigin: string;
  readonly token: string;
  readonly nodePath?: string;
  readonly listSessions?: () => Promise<Map<string, number> | null>;
  readonly runner?: ProcessRunner;
  readonly fetchLatestVersion?: (packageName: string, signal?: AbortSignal) => Promise<string | null>;
}): CliUpdatesManager {
  const detectorDeps = resolveDetectorDeps({
    ...(options.nodePath ? { nodePath: options.nodePath } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  });

  return new CliUpdatesManager({
    ...detectorDeps,
    termhostOrigin: options.termhostOrigin,
    token: options.token,
    fetchLatestVersion: options.fetchLatestVersion ?? fetchNpmLatestVersion,
    ...(options.listSessions ? { listSessions: options.listSessions } : {}),
  });
}
