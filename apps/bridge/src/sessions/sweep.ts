import { existsSync, readdirSync, rmdirSync, type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import type { ProjectChat } from "../project-chat.js";
import {
  checkSessionClose,
  cleanupBlocker,
  cleanupCommitBlocker,
  clearRemnants,
  forgetTask,
  formatProcessesInFolder,
  isManagedTaskBranch,
  isRegisteredWorktree,
  isTaskFolder,
  matchProcessesInFolder,
  pullRequestState,
  readProjectCleanupPaths,
  removeSessionWorktree,
  retainedFiles,
  runGh,
  runGit,
  snapshotRunningProcesses,
  taskFolderUnreachable,
  type GitRunner,
  type ProcessCheckResult,
  type ProcessFinder,
  type ProcessSnapshot,
  type TaskPullRequest,
} from "./worktree.js";

export interface SweepCleanedItem {
  project: string;
  folder: string;
  kind: "orphan-folder" | "orphan-worktree" | "landed-leftover" | "merged-pr";
  branch?: string;
  prNumber?: number;
}

export interface SweepSkippedItem {
  project: string;
  folder: string;
  reason: string;
  session?: string;
  branch?: string;
}

export interface TaskSweepReport {
  startedAt: string;
  finishedAt: string;
  projectsScanned: number;
  cleaned: SweepCleanedItem[];
  skipped: SweepSkippedItem[];
}

export type SweepProjectChat = Pick<
  ProjectChat,
  | "taskHome"
  | "reconcileInterrupted"
  | "canSweepRowlessWorktrees"
  | "getSweepSnapshot"
  | "landExternallyMergedTask"
  | "pullRequestReadAgain"
  | "recordPullRequestClosed"
  | "adoptOutsidePullRequest"
  | "retryMergedTaskCleanup"
  | "setTaskCleanupError"
>;

export interface TaskSweepDeps {
  readonly projectChat: SweepProjectChat;
  readonly listProjects: () => Promise<Array<{ key: string; folder: string }>>;
  readonly git?: GitRunner | undefined;
  readonly gh?: GitRunner | undefined;
  readonly findProcessesInFolder?: ProcessFinder | undefined;
  /** Takes the one process snapshot a sweep pass shares. Defaults to the system's own query. */
  readonly snapshotProcesses?: ProcessSnapshot | undefined;
  readonly log?: ((message: string) => void) | undefined;
  /** Delay before the initial startup sweep runs (default 15s, non-blocking). */
  readonly startupDelayMs?: number | undefined;
  /** Interval between scheduled reconciliation sweeps (default 30 minutes). */
  readonly intervalMs?: number | undefined;
  /** Cap on `gh pr view` calls per sweep pass (default 20). */
  readonly maxPrChecksPerSweep?: number | undefined;
  /** Base backoff delay for locked worktree removal retries during sweep (default 500ms). */
  readonly removeRetryDelayMs?: number | undefined;
  /** Max time `dispose()` waits for an in-flight sweep before letting shutdown continue (default 2000ms). */
  readonly disposeWaitMs?: number | undefined;
}

const DEFAULT_STARTUP_DELAY_MS = 15_000;
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_PR_CHECKS = 20;
const DEFAULT_DISPOSE_WAIT_MS = 2_000;
const SWEEP_REMOVE_ATTEMPTS = 3;

function isGhUnavailableError(stderr: string): boolean {
  return /was not found|error connecting to|could not resolve host|not logged into any github hosts|did not answer in time|rate limit/i.test(stderr);
}

/** Reconciles every registered project's task copies under `MERIDIAN_TASK_HOME`:
 *  1. Removes orphan/landed folders without `.git` ONLY if they are empty or hold only disposable caches/links
 *     (leaving non-disposable files untouched), after verifying no running process is using them.
 *  2. Removes orphan worktrees whose task row is already `landed: true`, or (only when the project-chat store
 *     loaded cleanly and owns `taskHome`) rowless worktrees on a `task/` branch two levels under `taskHome`,
 *     after verifying Rule 3 (process check succeeded with zero matches, clean tree, no unpushed commits on
 *     unlanded orphans).
 *  3. Checks open/tracked PRs via `gh pr view` (rate-limited; skipped when offline or `gh` is unavailable)
 *     and lands any PR that was merged outside Meridian under the per-project merge lock. */
export class TaskWorktreeSweeper {
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<TaskSweepReport> | null = null;
  private stopped = false;
  /** Last timestamp (ms) each open PR was checked via `gh pr view`, so capped sweeps rotate fairly. */
  private readonly prCheckedAt = new Map<string, number>();

  constructor(private readonly deps: TaskSweepDeps) {}

  start(): void {
    if (this.stopped || this.startupTimer || this.intervalTimer) return;
    const startupDelayMs = this.deps.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    const intervalMs = this.deps.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.stopped) return;
      void this.sweepNow().catch((error: unknown) => {
        this.deps.log?.(`[task-sweep] startup sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, startupDelayMs);
    this.startupTimer.unref();

    this.intervalTimer = setInterval(() => {
      if (this.stopped) return;
      void this.sweepNow().catch((error: unknown) => {
        this.deps.log?.(`[task-sweep] scheduled sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, intervalMs);
    this.intervalTimer.unref();
  }

  sweepNow(): Promise<TaskSweepReport> {
    if (this.inFlight) return this.inFlight;
    const run = this.runSweep().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.inFlight) {
      const waitMs = this.deps.disposeWaitMs ?? DEFAULT_DISPOSE_WAIT_MS;
      if (waitMs <= 0) return;
      await Promise.race([
        this.inFlight.catch(() => {}),
        new Promise<void>((resolveWait) => {
          setTimeout(resolveWait, waitMs).unref();
        }),
      ]);
    }
  }

  private async runSweep(): Promise<TaskSweepReport> {
    const startedAt = new Date().toISOString();
    const cleaned: SweepCleanedItem[] = [];
    const skipped: SweepSkippedItem[] = [];
    let projectsScanned = 0;

    const git = this.deps.git ?? runGit;
    const baseGh = this.deps.gh ?? runGh;
    const retryDelayMs = this.deps.removeRetryDelayMs ?? 500;
    let ghChecksRemaining = this.deps.maxPrChecksPerSweep ?? DEFAULT_MAX_PR_CHECKS;
    let ghUnavailable = false;

    // One lazy OS process snapshot per sweep pass (unless a custom finder is injected for tests).
    let cachedProcessSnapshot: ProcessCheckResult | null = null;
    const checkProcesses = async (folder: string): Promise<ProcessCheckResult> => {
      if (this.deps.findProcessesInFolder) {
        return this.deps.findProcessesInFolder(folder);
      }
      if (!cachedProcessSnapshot) {
        cachedProcessSnapshot = await (this.deps.snapshotProcesses ?? snapshotRunningProcesses)();
      }
      if (cachedProcessSnapshot.status !== "ok") {
        return cachedProcessSnapshot;
      }
      return {
        status: "ok",
        processes: matchProcessesInFolder(folder, cachedProcessSnapshot.processes),
      };
    };

    const guardedGh: GitRunner = async (args, cwd, timeoutMs) => {
      const res = await baseGh(args, cwd, timeoutMs);
      if (res.code !== 0 && isGhUnavailableError(res.stderr)) {
        ghUnavailable = true;
      }
      return res;
    };

    try {
      await this.deps.projectChat.reconcileInterrupted();
    } catch {
      // Best-effort before scanning.
    }

    const rowlessPolicy = this.deps.projectChat.canSweepRowlessWorktrees();

    const projects = await this.deps.listProjects().catch(() => []);
    const openPrCandidates: Array<{
      projectKey: string;
      session: string;
      root: string;
      folder: string;
      branch: string;
      /** Null for a task with commits and no pull request on its row: GitHub is asked for one by branch. */
      pr: TaskPullRequest | null;
    }> = [];
    for (const project of projects) {
      if (this.stopped) break;
      if (!project.folder || !existsSync(project.folder)) continue;
      projectsScanned++;

      const snapshot = this.deps.projectChat.getSweepSnapshot(project.key);
      // Clear stale cleanupError on a landed row whose copy is already gone (e.g. deleted by hand) while reachable.
      for (const row of snapshot.rows) {
        if (row.landed && row.cleanupError && !existsSync(row.folder) && !taskFolderUnreachable(row.folder)) {
          this.deps.projectChat.setTaskCleanupError(project.key, row.session, null);
          delete row.cleanupError;
        }
      }
      const rowsByFolder = new Map(
        snapshot.rows.map((row) => [resolve(row.folder).toLowerCase(), row]),
      );

      const extraCleanupPaths = readProjectCleanupPaths(project.folder);
      const projectTaskDir = join(this.deps.projectChat.taskHome, project.key);
      // During a sweep, every folder in `projectTaskDir` is checked individually with Rule 3
      // (`checkProcesses`, dirty/unpushed checks), so `forgetTask` must not opportunistically
      // delete unchecked empty sibling directories out from under the loop.
      const keepSiblingsForSweep = () => true;

      if (existsSync(projectTaskDir)) {
        let entries: Dirent[] = [];
        try {
          entries = readdirSync(projectTaskDir, { withFileTypes: true });
        } catch {
          entries = [];
        }

        for (const entry of entries) {
          if (this.stopped) break;
          if (!entry.isDirectory()) continue;
          const full = join(projectTaskDir, entry.name);
          if (!isTaskFolder(this.deps.projectChat.taskHome, full)) continue;
          const row = rowsByFolder.get(resolve(full).toLowerCase());
          if (row?.busy) continue;

          const hasGit = existsSync(join(full, ".git"));

          // 1. Orphan/landed folder with no `.git`: remove ONLY empty directories, symlinks (unfollowed),
          //    and disposable caches — never delete non-disposable files left behind by a partial close.
          if (!hasGit && (!row || row.landed)) {
            if (!row && !rowlessPolicy.allowed) {
              skipped.push({
                project: project.key,
                folder: full,
                reason: rowlessPolicy.reason ?? "project-chat store ownership could not be verified",
              });
              continue;
            }
            const procCheck = await checkProcesses(full);
            if (procCheck.status !== "ok") {
              const reason = `could not verify running processes (${procCheck.reason})`;
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch: row.branch } : {}),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }
            if (procCheck.processes.length > 0) {
              const reason = formatProcessesInFolder(procCheck.processes);
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch: row.branch } : {}),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }

            let cleared = false;
            let reason = "Could not remove the task folder.";
            for (let attempt = 1; attempt <= SWEEP_REMOVE_ATTEMPTS; attempt++) {
              try {
                const retained: string[] = [];
                cleared = await clearRemnants(full, true, retained, extraCleanupPaths);
                if (!cleared) reason = retainedFiles(retained);
                // Returned cleanly (true = removed, false = non-disposable files remain); only retry on thrown locks.
                break;
              } catch (error) {
                reason = String(error);
                cleared = false;
              }
              if (attempt < SWEEP_REMOVE_ATTEMPTS && retryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
              }
            }

            if (cleared && !existsSync(full)) {
              if (row?.landed) {
                // A landed row already gave up its branch. A newly created branch of the same name
                // is unrelated to the loose files we just cleared.
                this.deps.projectChat.setTaskCleanupError(project.key, row.session, null);
              }
              cleaned.push({
                project: project.key,
                folder: full,
                kind: row?.landed ? "landed-leftover" : "orphan-folder",
                ...(row ? { branch: row.branch } : {}),
              });
            } else {
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch: row.branch } : {}),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
            }
            continue;
          }

          // 2. Orphan worktree whose task row is gone or already `landed: true`.
          if (hasGit && (!row || row.landed)) {
            if (!row && !rowlessPolicy.allowed) {
              skipped.push({
                project: project.key,
                folder: full,
                reason: rowlessPolicy.reason ?? "project-chat store ownership could not be verified",
              });
              continue;
            }

            const procCheck = await checkProcesses(full);
            if (procCheck.status !== "ok") {
              const reason = `could not verify running processes (${procCheck.reason})`;
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch: row.branch } : {}),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }
            if (procCheck.processes.length > 0) {
              const reason = formatProcessesInFolder(procCheck.processes);
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch: row.branch } : {}),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }

            if (!row) {
              const isWt = await isRegisteredWorktree(project.folder, full, git);
              if (isWt !== true) {
                skipped.push({
                  project: project.key,
                  folder: full,
                  reason: isWt === false
                    ? "folder is not a registered worktree of this project"
                    : "could not verify worktree registration",
                });
                continue;
              }
            }

            let branch = row?.branch ?? "";
            if (!branch) {
              const sym = await git(["symbolic-ref", "--short", "-q", "HEAD"], full, 15_000);
              if (sym.code === 0) branch = sym.stdout.trim();
            }
            if (!isManagedTaskBranch(branch)) {
              const reason = `branch "${branch || "(detached)"}" is not a task/ or revert/ branch`;
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch: row.branch } : branch ? { branch } : {}),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }

            let closeCheck;
            try {
              closeCheck = await checkSessionClose(full, row?.seeded ?? [], row?.linked ?? [], git, {
                allowDisposableCaches: true,
                extraCleanupPaths,
              });
            } catch (error) {
              const reason = error instanceof Error && error.message ? error.message : "could not read git status";
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch } : { branch }),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }

            const reason = cleanupBlocker(closeCheck);
            if (reason) {
              skipped.push({
                project: project.key,
                folder: full,
                reason,
                ...(row ? { session: row.session, branch } : { branch }),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, reason);
              continue;
            }

            const commitBlock = await cleanupCommitBlocker({ root: project.folder, folder: full, branch }, row?.pr?.headSha, git);
            if (commitBlock) {
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, commitBlock);
              skipped.push({ project: project.key, folder: full, reason: commitBlock, branch });
              continue;
            }

            let removed = false;
            let lastReason = "could not remove worktree";
            for (let attempt = 1; attempt <= SWEEP_REMOVE_ATTEMPTS; attempt++) {
              const res = await removeSessionWorktree(project.folder, full, row?.linked ?? [], git, {
                removeCacheDirs: true, seeded: row?.seeded ?? [], extraCleanupPaths,
              });
              if (res.removed) {
                removed = true;
                break;
              }
              lastReason = res.reason ?? lastReason;
              if (!res.locked || attempt >= SWEEP_REMOVE_ATTEMPTS) break;
              if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
            }

            if (removed && !await forgetTask({ root: project.folder, folder: full, branch }, git, keepSiblingsForSweep)) {
              removed = false;
              lastReason = "Git could not confirm removal of the task branch and worktree record.";
            }
            if (removed) {
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, null);
              cleaned.push({
                project: project.key,
                folder: full,
                kind: row?.landed ? "landed-leftover" : "orphan-worktree",
                branch,
              });
            } else {
              skipped.push({
                project: project.key,
                folder: full,
                reason: lastReason,
                ...(row ? { session: row.session, branch } : { branch }),
              });
              if (row) this.deps.projectChat.setTaskCleanupError(project.key, row.session, lastReason);
            }
          }
        }
      }

      // 3a. Retry cleanup-only landing for tasks whose PR is already marked "merged" but whose previous
      //     cleanup failed (e.g. copy was in use or hit a Windows lock). No `gh` call, no repeated notices,
      //     and no repeated remote-branch delete or project fast-forward.
      for (const row of snapshot.rows) {
        if (this.stopped) break;
        if (row.landed || row.busy) continue;
        if (!row.pr || row.pr.state === "closed") {
          // No pull request of its own: one may have been opened or merged for its branch outside Meridian.
          if (row.commits > 0) {
            openPrCandidates.push({
              projectKey: project.key, session: row.session, root: row.root, folder: row.folder, branch: row.branch, pr: null,
            });
          }
          continue;
        }
        if (row.pr.state === "merged") {
          const backfillGh: GitRunner = async (args, cwd, timeoutMs) => {
            if (ghUnavailable || ghChecksRemaining <= 0) {
              return { code: 1, stdout: "", stderr: "gh unavailable" };
            }
            ghChecksRemaining--;
            return guardedGh(args, cwd, timeoutMs);
          };
          const result = await this.deps.projectChat.retryMergedTaskCleanup(
            project.key,
            row.session,
            keepSiblingsForSweep,
            backfillGh,
          );
          if (result.didCleanup) {
            cleaned.push({
              project: project.key,
              folder: row.folder,
              kind: "merged-pr",
              branch: row.branch,
              prNumber: row.pr.number,
            });
          } else if (!result.landed || result.cleanupError) {
            skipped.push({
              project: project.key,
              folder: row.folder,
              session: row.session,
              branch: row.branch,
              reason: result.cleanupError ?? "could not clean up merged task",
            });
          }
          continue;
        }
        if (row.pr.state === "open") {
          openPrCandidates.push({
            projectKey: project.key,
            session: row.session,
            root: row.root,
            folder: row.folder,
            branch: row.branch,
            pr: row.pr,
          });
        }
      }

      // Remove empty project task folder once all its copies are gone.
      try {
        if (existsSync(projectTaskDir) && readdirSync(projectTaskDir).length === 0) {
          rmdirSync(projectTaskDir);
        }
      } catch {
        // Ignore if busy or already gone.
      }
    }

    // 3b. Check open/tracked PRs via `gh pr view` in least-recently-checked order so the per-sweep
    //     cap never starves tasks beyond the first N rows.
    const activeOpenKeys = new Set(openPrCandidates.map((c) => `${c.projectKey}\u0000${c.session}`));
    for (const staleKey of [...this.prCheckedAt.keys()]) {
      if (!activeOpenKeys.has(staleKey)) this.prCheckedAt.delete(staleKey);
    }
    openPrCandidates.sort((a, b) => {
      const aTime = this.prCheckedAt.get(`${a.projectKey}\u0000${a.session}`) ?? 0;
      const bTime = this.prCheckedAt.get(`${b.projectKey}\u0000${b.session}`) ?? 0;
      return aTime - bTime;
    });
    for (const candidate of openPrCandidates) {
      if (this.stopped || ghUnavailable || ghChecksRemaining <= 0) break;
      ghChecksRemaining--;
      this.prCheckedAt.set(`${candidate.projectKey}\u0000${candidate.session}`, Date.now());
      if (!candidate.pr) {
        // The same lookup the task's own screen makes, and the same landing path for a merge it finds.
        const outside = await this.deps.projectChat.adoptOutsidePullRequest(
          candidate.projectKey, candidate.session, { fresh: true, gh: guardedGh, extraHeld: () => true },
        ).catch(() => null);
        if (outside?.found !== "merged" || !outside.landing) continue;
        if (outside.landing.didCleanup) {
          cleaned.push({
            project: candidate.projectKey, folder: candidate.folder, kind: "merged-pr", branch: candidate.branch,
            prNumber: outside.pr.number,
          });
        } else if (!outside.landing.landed || outside.landing.cleanupError) {
          skipped.push({
            project: candidate.projectKey, folder: candidate.folder, session: candidate.session, branch: candidate.branch,
            reason: outside.landing.cleanupError ?? "could not land merged PR",
          });
        }
        continue;
      }
      const seen = await pullRequestState(candidate.root, candidate.pr.url, guardedGh);
      // Still open: a task whose automation stopped over this pull request is looked at again.
      if (seen?.state === "open") this.deps.projectChat.pullRequestReadAgain(candidate.projectKey, candidate.session);
      this.deps.projectChat.recordPullRequestClosed(`${candidate.projectKey}\u0000${candidate.session}`, candidate.pr.url, seen);
      if (seen?.state === "merged") {
        const mergedPr: TaskPullRequest = {
          ...candidate.pr,
          state: "merged",
          conflicted: false,
          ...(seen.base ? { base: seen.base } : {}),
          ...(seen.headSha ? { headSha: seen.headSha } : {}),
          ...(seen.mergedAt ? { mergedAt: seen.mergedAt } : {}),
          ...(seen.mergeCommitSha ? { mergeCommitSha: seen.mergeCommitSha } : {}),
        };
        delete mergedPr.mergeError;
        const result = await this.deps.projectChat.landExternallyMergedTask(
          candidate.projectKey,
          candidate.session,
          mergedPr,
          () => true,
        );
        if (result.didCleanup) {
          cleaned.push({
            project: candidate.projectKey,
            folder: candidate.folder,
            kind: "merged-pr",
            branch: candidate.branch,
            prNumber: candidate.pr.number,
          });
        } else if (!result.landed || result.cleanupError) {
          skipped.push({
            project: candidate.projectKey,
            folder: candidate.folder,
            session: candidate.session,
            branch: candidate.branch,
            reason: result.cleanupError ?? "could not land merged PR",
          });
        }
      }
    }

    const finishedAt = new Date().toISOString();
    const report: TaskSweepReport = { startedAt, finishedAt, projectsScanned, cleaned, skipped };
    this.logSummary(report);
    return report;
  }

  private logSummary(report: TaskSweepReport): void {
    const log = this.deps.log;
    if (!log) return;
    log(`[task-sweep] scanned ${report.projectsScanned} project(s): cleaned ${report.cleaned.length}, skipped ${report.skipped.length}`);
    for (const item of report.cleaned) {
      const extra = item.prNumber ? ` (PR #${item.prNumber})` : item.branch ? ` (${item.branch})` : "";
      log(`[task-sweep] cleaned ${item.kind}: ${item.project}/${item.folder}${extra}`);
    }
    for (const item of report.skipped) {
      log(`[task-sweep] skipped ${item.project}/${item.folder}: ${item.reason}`);
    }
  }
}
