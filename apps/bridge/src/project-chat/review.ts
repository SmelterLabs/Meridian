import type { PollGit } from "../sessions/poll-git.js";
import { isDeepStrictEqual } from "node:util";
import { taskTimeout } from "../task-timeout.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { replaceFileAtomic, replaceFileAtomicSync } from "../atomic-file.js";
import { recordTokenUsage } from "../usage/tokens.js";
import { StringDecoder } from "node:string_decoder";
import type { ProjectSettings } from "../../../../shared/contracts/project-settings.js";
import type { ProjectChatMessage, ProjectChatModel } from "../../../../shared/contracts/project-chat.js";
import { gateLocalTurns, type LocalTurnGate } from "../local-models/turn-gate.js";
import type {
  TaskReviewBrowserMode,
  TaskReviewChangeGroup,
  TaskReviewEffort,
  TaskReviewFinding,
  TaskReviewKind,
  TaskReviewLane,
  TaskReviewRiskLevel,
  TaskReviewRun,
  TaskReviewScreenshot,
  TaskSendBackStanding,
  TaskReviewSnapshot,
  TaskReviewStreamEvent,
  TaskReviewSummary,
  TaskReviewTranscriptResponse,
  TaskReviewVerdict,
} from "../../../../shared/contracts/review.js";
import {
  normalizeReviewerRecommendation,
  reviewSendBackHeader,
  sentReviewHeader,
  verdictLabel,
  reviewerRecommendationAllowed,
  type ReviewerRecommendation,
} from "../../../../shared/review-recommendation.js";
import type { AccountId } from "../account-types.js";
import { accountFailureOfError, classifyAccountReply, isAccountFailureText, type AccountFailure } from "./account-failure.js";
import { atCapacity, isTaskMerged, ProjectChatError, REVIEW_RUNNING, TASK_BUSY } from "../project-chat.js";
import {
  DEFAULT_UI_VERIFY_MODE,
  pickNextFallbackReviewerModel,
  pickReviewerModel,
  type ReviewSettingsStore,
} from "../review-settings.js";
import { offeredModel } from "../offered-model.js";
import type { ReviewSettings } from "../../../../shared/contracts/review.js";
import { commentPullRequest, copyBranch, runGh, runGit, TRUE_HISTORY_ENV, type GitRunner, type TaskPullRequest } from "../sessions/worktree.js";
import { nestedLooseWork } from "../sessions/nested-repos.js";
import { neutralizeGitHubText } from "../sessions/github-text.js";
import { OFF_BRANCH_FIX, offBranchSentence } from "../../../../shared/task-branch.js";
import { lazyTranscriptSnapshot } from "../../../../shared/review-transcript.js";
import { looseFilesSentence, OLD_REVIEWER_BLAME, reviewChangedDuringSentence } from "../../../../shared/review-coverage.js";
import { ChatBackendError, terminateChildProcess } from "./acp.js";
import { clipRequest, MAX_FIRST_REQUEST_CHARS, MAX_LATER_REQUEST_CHARS } from "./requests.js";
import { antigravityLookHome, isCopyRead, isLookOnlyRequest } from "./tool-access.js";
import { LOOK_ONLY_SERVER, LOOK_ONLY_TOOLS, MEDIA_EXTENSIONS, NO_MEDIA_PATHS } from "../look-only/tools.js";
import { settleToolDuration, type TaskLastTurn } from "./store.js";
import {
  readChangesSinceReview, readResolutionSides, RESOLUTION_QUESTIONS, resolutionPromptSections,
  type ChangesSinceReview, type CommitRange, type PromptResolution,
} from "./review-resolution.js";
import { BASE_MAX_AGE_MS, ReviewBaseReader, type ReviewBase } from "./review-base.js";
import { keepStreamAlive } from "./stream-heartbeat.js";
import { CLI_DISPLAY_NAMES } from "../cli-update-providers.js";
import { CliHoldAbortedError, heldText, type CliUseRegistry } from "../cli-use.js";
import {
  ClaudeReviewOptionsError,
  createChatDriver,
  defaultSpawnCli,
  parseProviderModel,
  type ChatDriver,
  type ChatDriverCallbacks,
  type ChatProvider,
  type ChatSpawnFn,
} from "./cli-drivers.js";

const LEGACY_REVIEWS_FILE = "task-reviews.json";
export const REVIEWS_DIR_NAME = "task-reviews";
export const SUMMARY_SIDECAR_FILE = "task-review-summaries.json";
const SUMMARY_SIDECAR_VERSION = 1;
const MAX_SUMMARY_SIDECAR_BYTES = 32 * 1024 * 1024;
const SUMMARY_SIDECAR_DEBOUNCE_MS = 250;
const WARM_SUMMARIES_CONCURRENCY = 16;
const MAX_HISTORY_PER_TASK = 5;
const MAX_STREAMS_PER_TASK = 8;
const MAX_SCREENSHOTS = 6;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const MAX_TASK_REVIEW_BYTES = 16 * 1024 * 1024;
const MAX_LEGACY_REVIEW_READ_BYTES = 128 * 1024 * 1024;
const MAX_CACHED_TASK_HISTORIES = 16;
/**
 * Ceiling for the small per-task memos the task list is built from (latest-review summary, lane, freshness).
 * It must stay far above any real number of tasks: the list asks for every task in the same order on every
 * poll, so a ceiling below the task count evicts each entry just before it is asked for again, and every poll
 * then re-reads every review file (or runs git again for every open task). An entry is a few hundred bytes.
 */
const MAX_PER_TASK_CACHE_ENTRIES = 50_000;
const MAX_MESSAGE_CHARS = 64 * 1024;
const MAX_TOOL_TEXT_CHARS = 16 * 1024;
const MAX_MESSAGES = 400;
/** Why a review whose reviewer wrote more than its record holds has no verdict. */
const MESSAGE_LIMIT = "The reviewer output reached the message limit. The decision may be cut off.";
/** Largest diff put in the review prompt. A bigger one is left for the reviewer to read file by file. */
const MAX_PROMPT_DIFF_CHARS = 120_000;
const MAX_PROMPT_STAT_CHARS = 8_000;
/** Maximum characters scanned by `detectTestTampering` on the full PR diff to prevent OOM on huge repos. */
export const MAX_TAMPER_DIFF_CHARS = 2_000_000;
/** Lockfiles and minified assets excluded from preloaded prompt diffs and tamper scans (still listed in `--stat`). */
export const REVIEW_DIFF_EXCLUDE_PATHSPECS: readonly string[] = [
  ":(glob,exclude)**/pnpm-lock.yaml",
  ":(glob,exclude)**/package-lock.json",
  ":(glob,exclude)**/yarn.lock",
  ":(glob,exclude)**/Cargo.lock",
  ":(glob,exclude)**/*.min.js",
  ":(glob,exclude)**/*.min.css",
];
const MEDIA_FILE_RE = new RegExp(String.raw`\.(?:${MEDIA_EXTENSIONS.join("|")})$`, "i");
/** Reads a diff as the files are, whatever the repository says: `.gitattributes` and Git's own settings can hide
 *  a file's lines, and the task can write both. */
const TRUE_DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--src-prefix=a/", "--dst-prefix=b/"];
const DIFF_PATHS: readonly string[] = [
  "--", ".", ...REVIEW_DIFF_EXCLUDE_PATHSPECS, ...NO_MEDIA_PATHS,
];
const LOCKFILE_NAMES = String.raw`pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock`;
const REVIEW_DIFF_NOISE_FILE_RE = new RegExp(String.raw`(?:^|\/)(?:${LOCKFILE_NAMES})$|\.min\.(?:js|css)$`, "i");

/** Returns true when a repo-relative path is a lockfile or minified asset excluded from preloaded diffs. */
export function isReviewDiffNoiseFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  return normalized.length > 0 && REVIEW_DIFF_NOISE_FILE_RE.test(normalized);
}
/** The package.json script a project provides to exercise its own UI for a review. */
export const UI_HARNESS_SCRIPT = "review:ui";
/** Path in a repository of its optional review rules. */
export const REPO_REVIEW_RULES_PATH = ".meridian/review-rules.md";
/**
 * Path of the review priorities a repository keeps at its root for any review tool. It is prose for the
 * reviewer and nothing else: `## Review Lanes` is read from `REPO_REVIEW_RULES_PATH` alone, because a heading
 * in a document other tools share must not be able to choose how thoroughly Meridian looks at a change.
 */
export const REPO_REVIEW_FILE_PATH = "REVIEW.md";
/** Maximum UTF-8 bytes of a repository's rules given to the reviewer: one budget for both files together. */
export const MAX_REPO_REVIEW_RULES_BYTES = 16 * 1024;
const MAX_UI_SCRIPT_ATTEMPTS = 3;
/** Default hard time limit for a single review or follow-up run (12 minutes). */
export const DEFAULT_REVIEW_TIMEOUT_MS = 12 * 60 * 1000;
/** Grace period after cancel() before force-closing a review CLI that ignores cancel/interrupt. */
const CANCEL_ESCALATION_MS = 3_000;
const TIMED_OUT_TEARDOWN_WAIT_MS = 5_000;
const MAX_CHANGE_GROUPS = 8;
export const DEFAULT_REVIEW_EFFORT: TaskReviewEffort = "standard";
export const DEFAULT_REVIEW_LANE: TaskReviewLane = "standard";
/**
 * Diff size threshold (added + deleted source lines) above which Meridian suggests a deep review.
 * Tests, docs, lockfiles and snapshots are not counted (`countsTowardReviewSize`).
 */
export const DEEP_REVIEW_LINE_THRESHOLD = 800;
/**
 * Diff size threshold (added + deleted source lines) within which small UI/style/copy diffs qualify
 * for the Fast lane.
 */
export const FAST_LANE_LINE_THRESHOLD = 150;
/** Maximum changed files in a small UI diff that still qualifies for the Fast lane. */
export const FAST_LANE_MAX_FILES = 6;

export function isValidReviewEffort(raw: unknown): raw is TaskReviewEffort {
  return raw === "standard" || raw === "deep";
}

export function isValidReviewLane(raw: unknown): raw is TaskReviewLane {
  return raw === "fast" || raw === "standard" || raw === "deep";
}

export function resolveReviewTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const envRaw = process.env.MERIDIAN_REVIEW_TIMEOUT_MS?.trim();
  if (envRaw) {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_REVIEW_TIMEOUT_MS;
}

function formatTimeoutDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const mins = ms / 60_000;
    return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
  }
  if (ms >= 60_000) {
    const mins = (ms / 60_000).toFixed(1).replace(/\.0$/, "");
    return `${mins} minutes`;
  }
  const secs = Math.max(1, Math.round(ms / 1000));
  return `${secs} ${secs === 1 ? "second" : "seconds"}`;
}

const TEST_FILE_PATTERN = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$/i;
/** Names a test runner picks a file up by. A test renamed out of its runner's pattern no longer runs. */
const RUNNER_NAMES: readonly RegExp[] = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i, /(?:^|\/)test_[^/]+\.py$|_test\.py$/i, /_test\.go$/i, /(?:_test|_spec)\.rb$/i, /(?:Test|Tests|Spec)\.(?:java|kt|cs)$/,
];
const PROTECTED_GATE_PATTERN = /^\.github\/workflows\/|^\.githooks\/|^scripts\/gate\.[^/]+$/i;
const SKIP_DIRECTIVE_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "test skip (`it.skip` / `test.skip` / `describe.skip`)", re: /\b(?:it|test|describe)\.skip\s*\(/ },
  { label: "Rust `#[ignore]`", re: /#\[ignore(?:\s*\(|])/ },
  { label: "pytest skip (`@pytest.mark.skip`)", re: /@pytest\.mark\.skip\b/ },
  { label: "TypeScript suppression (`@ts-ignore` / `@ts-nocheck`)", re: /@ts-(?:ignore|nocheck)\b/ },
];

/**
 * A changed file's name for a one-line message. `git diff -z` gives names unescaped, so line breaks and
 * other control or invisible characters are escaped here: a name cannot add lines to a prompt or comment.
 */
function printablePath(path: string): string {
  return path.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}

function testStillRuns(from: string, to: string): boolean {
  const runner = RUNNER_NAMES.find((name) => name.test(from));
  if (runner) return runner.test(to);
  // Known as a test by its folder alone: it must still be in one, as the same kind of file.
  return TEST_FILE_PATTERN.test(to) && extname(from).toLowerCase() === extname(to).toLowerCase();
}

/**
 * Deterministic pre-review integrity scan over `git diff --name-status -z` and the unified diff.
 * Flags deleted test files and ones renamed so that their runner no longer finds them, added, modified and
 * deleted CI/hook/gate files, changes to how Git shows files, and newly added test-skip or type-suppression
 * directives. Returns concise plain-English warnings (empty when clean).
 */
export function detectTestTampering(nameStatus: string, unifiedDiff: string): string[] {
  const warnings: string[] = [];
  const deletedTests: string[] = [];
  const removedGates: string[] = [];
  const touchedGates: string[] = [];
  const attributes: string[] = [];
  const isTest = (path: string) => TEST_FILE_PATTERN.test(path) || RUNNER_NAMES.some((name) => name.test(path));
  const field = (at: number) => (fields[at] ?? "").replace(/\\/g, "/").trimEnd();

  const fields = nameStatus.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i]!;
    if (!status) continue;
    // One path follows the status; a rename or copy has two, the old one and then the new one.
    const moved = status.startsWith("R") ? field(i + 1) : "";
    i += /^[RC]/.test(status) ? 2 : 1;
    const path = field(i);
    if (!path) continue;
    const name = printablePath(path);
    if (/(?:^|\/)\.gitattributes$/i.test(path) || /(?:^|\/)\.gitattributes$/i.test(moved)) attributes.push(name);
    // A gate by either name: one moved away is gone, whatever its new name.
    if (moved && PROTECTED_GATE_PATTERN.test(moved)) removedGates.push(`moved ${printablePath(moved)} to ${name}`);
    else if (PROTECTED_GATE_PATTERN.test(path)) {
      if (status === "D") removedGates.push(`deleted ${name}`);
      else touchedGates.push(`${/^[ARC]/.test(status) ? "added" : "modified"} ${name}`);
    }
    if (status === "D" && isTest(path)) deletedTests.push(name);
    // A link or a nested repository now stands where the file was.
    else if (status === "T" && isTest(path)) deletedTests.push(`${name} (replaced)`);
    else if (moved && isTest(moved) && !testStillRuns(moved, path)) deletedTests.push(`${printablePath(moved)} (now ${name})`);
  }

  if (deletedTests.length > 0) {
    warnings.push(
      `Deleted ${deletedTests.length === 1 ? "test file" : `${deletedTests.length} test files`}: ${deletedTests.slice(0, 4).join(", ")}${deletedTests.length > 4 ? ", …" : ""}`,
    );
  }
  const gates = [...removedGates, ...touchedGates];
  if (gates.length > 0) {
    warnings.push(
      `Changed ${gates.length === 1 ? "CI/hook/gate file" : `${gates.length} CI/hook/gate files`}: ${gates.slice(0, 4).join(", ")}${gates.length > 4 ? ", …" : ""}`,
    );
  }
  if (attributes.length > 0) {
    warnings.push(`Changed how Git shows files, which can hide them on GitHub: ${attributes.slice(0, 3).join(", ")}${attributes.length > 3 ? ", …" : ""}`);
  }

  if (unifiedDiff) {
    let currentFile = "";
    const skipHits = new Map<string, Set<string>>();
    for (const line of unifiedDiff.split(/\r?\n/)) {
      if (line.startsWith("+++ b/")) {
        currentFile = line.slice(6).trim();
        continue;
      }
      if (!line.startsWith("+") || line.startsWith("+++")) continue;
      const added = line.slice(1);
      for (const { label, re } of SKIP_DIRECTIVE_PATTERNS) {
        if (re.test(added)) {
          let files = skipHits.get(label);
          if (!files) {
            files = new Set<string>();
            skipHits.set(label, files);
          }
          files.add(currentFile || "diff");
        }
      }
    }
    for (const [label, files] of skipHits) {
      const list = [...files];
      warnings.push(
        `Added ${label} in ${list.slice(0, 3).join(", ")}${list.length > 3 ? ", …" : ""}`,
      );
    }
  }

  return warnings;
}

async function readPorcelainLines(folder: string, git: GitRunner): Promise<string[] | null> {
  const res = await git(["status", "--porcelain", "--untracked-files=all"], folder, 15_000).catch(() => null);
  if (!res || res.code !== 0) return null;
  const inside = await nestedLooseWork(folder, git);
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  // As git writes a nested repository with changes in it.
  return [...lines, ...(inside ?? []).map((path) => ` M ${path}`).filter((line) => !lines.includes(line))];
}

type GitRefsSnapshot = Map<string, string>;

/**
 * Snapshot of the reviewed worktree's own git state: where its HEAD points and the task's own branch.
 * Every task worktree in a project shares one repository, so other refs (other tasks' branches, `main`,
 * remotes, tags) move while a review runs and say nothing about what this reviewer did.
 */
async function readGitRefsSnapshot(folder: string, branch: string | null | undefined, git: GitRunner): Promise<GitRefsSnapshot | null> {
  const branchRef = branch ? `refs/heads/${branch}` : null;
  const [headSym, headSha, branchSha] = await Promise.all([
    git(["symbolic-ref", "--quiet", "HEAD"], folder, 15_000).catch(() => null),
    git(["rev-parse", "--verify", "--quiet", "HEAD"], folder, 15_000).catch(() => null),
    branchRef ? git(["rev-parse", "--verify", "--quiet", branchRef], folder, 15_000).catch(() => null) : null,
  ]);
  if (!headSha || headSha.code !== 0) return null;
  const snapshot: GitRefsSnapshot = new Map();
  const sym = headSym && headSym.code === 0 ? headSym.stdout.trim() : "";
  const sha = headSha.stdout.trim();
  snapshot.set("HEAD", sym ? `${sym} ${sha}` : sha);
  // A branch that does not resolve is recorded as absent, so deleting or creating it still shows as a change.
  if (branchRef) snapshot.set(branchRef, branchSha && branchSha.code === 0 ? branchSha.stdout.trim() : "");
  return snapshot;
}

function diffGitRefs(before: GitRefsSnapshot | null, after: GitRefsSnapshot | null): string[] {
  if (!before || !after) return [];
  const changed: string[] = [];
  for (const [ref, val] of before) {
    if (after.get(ref) !== val) changed.push(ref);
  }
  for (const ref of after.keys()) {
    if (!before.has(ref)) changed.push(ref);
  }
  return changed.sort();
}

/**
 * What changed in a reviewed copy between two looks: files that are newly uncommitted, and the copy's own
 * refs. It says that something changed, never who changed it: that is asked of the service that runs the
 * task's work (`TaskReviewRunnerDeps.workInCopy`). A look that failed proves nothing.
 */
function copyChanges(
  beforeDirty: ReadonlySet<string> | null,
  afterDirty: readonly string[] | null,
  beforeRefs: GitRefsSnapshot | null,
  afterRefs: GitRefsSnapshot | null,
): { files: string[]; refs: string[] } {
  return {
    files: beforeDirty && afterDirty ? afterDirty.filter((line) => !beforeDirty.has(line)) : [],
    refs: diffGitRefs(beforeRefs, afterRefs),
  };
}

/** The one case a reviewer is still blamed: its CLI could write in this review, and nothing else was at work. */
function reviewerWroteSentence(changed: { files: string[]; refs: string[] }): string {
  const list = (items: string[]) => `${items.slice(0, 5).join(", ")}${items.length > 5 ? ", …" : ""}`;
  if (!changed.files.length) return `${OLD_REVIEWER_BLAME} and modified git refs (${list(changed.refs)}).`;
  return `${OLD_REVIEWER_BLAME} and modified worktree files (${list(changed.files)}).` +
    (changed.refs.length ? ` Also modified git refs (${list(changed.refs)}).` : "");
}

/** How much work Meridian has started in a task's copy, and whether any is going on now. */
export interface CopyWork {
  /** Goes up by one each time a turn, a plan step, or a commit, sync, merge or checkout of Meridian's begins. */
  readonly started: number;
  readonly active: boolean;
}

/**
 * A review saved while every change to a copy was blamed on the reviewer. It is put right when the record
 * itself shows the reviewer could not have done it (it had no tool that writes) and the task did: its own
 * branch moved, or a turn of it started or ended while the review ran. Anything less is left as it was saved.
 */
function recoverOldBlame(run: TaskReviewRun, task: TaskReviewInfo | null): boolean {
  if (run.status !== "failed" || run.changedDuring || !run.error?.startsWith(OLD_REVIEWER_BLAME)) return false;
  // A live UI check runs commands: that reviewer could have written, so the record stands.
  if (!task || run.uiVerifyMode || run.uiVerified !== undefined || !run.finishedAt) return false;
  const from = Date.parse(run.startedAt);
  const to = Date.parse(run.finishedAt);
  const turnAt = task.lastTurnAt ? Date.parse(task.lastTurnAt) : NaN;
  const turnSeen = Number.isFinite(from) && Number.isFinite(to) && turnAt >= from && turnAt <= to;
  const refs = /modified git refs \(([^)]*)\)/.exec(run.error)?.[1]?.split(", ") ?? [];
  if (!turnSeen && !refs.includes(`refs/heads/${task.branch}`)) return false;
  const replies = initialReplies(run.messages);
  if (!replies.length) return false;
  Object.assign(run, parseReviewVerdictBlock(replies));
  run.status = "completed";
  run.changedDuring = "task";
  delete run.error;
  delete run.dirtyWarning;
  delete run.nextFallbackModel;
  return true;
}

const UI_PATH_PATTERNS = [
  /(?:^|\/)apps\/ui\//i,
  /(?:^|\/)src\/components\//i,
  /(?:^|\/)src\/pages\//i,
  /(?:^|\/)src\/views\//i,
  /(?:^|\/)web\//i,
  /(?:^|\/)frontend\//i,
  /(?:^|\/)client\//i,
];

const UI_EXTENSIONS = new Set([
  ".tsx",
  ".jsx",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".vue",
  ".svelte",
]);

/** Returns true when a repo-relative path touches frontend / UI code. */
export function isUiFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized) return false;
  if (UI_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  const ext = extname(normalized).toLowerCase();
  return UI_EXTENSIONS.has(ext);
}

/** Returns true when any changed file in a diff touches UI code. */
export function hasUiFilesTouched(files: readonly string[]): boolean {
  return files.some(isUiFilePath);
}

const HIGH_RISK_PATH_GROUPS: readonly { readonly label: string; readonly re: RegExp }[] = [
  {
    label: "auth",
    re: /(?:^|\/)(?:auth|authentication|authorization|oauth|jwt|sso|login|rbac|acl|permissions?)(?:\/|[._-]|$)/i,
  },
  {
    label: "billing",
    re: /(?:^|\/)(?:billing|payments?|stripe|checkout|subscriptions?|invoices?)(?:\/|[._-]|$)/i,
  },
  {
    label: "security",
    re: /(?:^|\/)(?:security|crypto|cipher|encrypt|decrypt|secrets?|vault|csrf|cors|sanitize|sandbox)(?:\/|[._-]|$)/i,
  },
  {
    label: "migrations",
    re: /(?:^|\/)(?:migrations?|prisma\/schema\.prisma|schema\.sql)(?:\/|[._-]|$)/i,
  },
  {
    label: "CI/hooks/gates",
    re: PROTECTED_GATE_PATTERN,
  },
];

/** Documentation, lockfiles and snapshot files: volume that does not make a change riskier to review. */
const NON_SOURCE_FILE_PATTERN = new RegExp(
  String.raw`\.mdx?$|(?:^|\/)docs\/|(?:^|\/)(?:${LOCKFILE_NAMES})$|\.snap$`,
  "i",
);

/**
 * Returns true when a changed file's lines count toward the deep-review size rule. Tests, documentation,
 * lockfiles and snapshots do not: they are low-risk volume.
 */
export function countsTowardReviewSize(filePath: string): boolean {
  const path = filePath.replace(/\\/g, "/").trim();
  if (!path) return false;
  return !TEST_FILE_PATTERN.test(path) && !NON_SOURCE_FILE_PATTERN.test(path);
}

/**
 * Sums added and deleted source-line counts from `git diff --numstat -z` output. Binary `-` rows and
 * files that do not count toward the review size (`countsTowardReviewSize`) are skipped.
 */
export function parseNumstatChangedLines(numstatOutput: string): number {
  let total = 0;
  const fields = numstatOutput.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const parts = fields[i]!.split("\t");
    if (parts.length < 3) continue;
    let path = parts.slice(2).join("\t");
    if (!path) {
      // A rename leaves the path column empty: its old path and then its new one are the next two fields.
      i += 2;
      path = fields[i] ?? "";
    }
    if (!countsTowardReviewSize(path)) continue;
    const added = Number(parts[0]);
    const deleted = Number(parts[1]);
    if (Number.isFinite(added) && added > 0) total += added;
    if (Number.isFinite(deleted) && deleted > 0) total += deleted;
  }
  return total;
}

/** The files `git diff --numstat -z` gives no line counts for: binary ones, and ones marked as such. */
export function numstatBinaryFiles(numstatOutput: string): string[] {
  const fields = numstatOutput.split("\0");
  const files: string[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const parts = fields[i]!.split("\t");
    if (parts.length < 3) continue;
    let path = parts.slice(2).join("\t");
    if (!path) { i += 2; path = fields[i] ?? ""; }
    if (parts[0] === "-" && path) files.push(path);
  }
  return files;
}

/**
 * Suggests `"deep"` review effort when any changed file (tests included) touches a high-risk path, or
 * the changed source lines exceed the threshold.
 */
export function assessSuggestedEffort(
  files: readonly string[],
  changedSourceLines: number,
): { suggestedEffort: TaskReviewEffort; suggestedEffortReason: string | null } {
  const matchedLabels: string[] = [];
  for (const group of HIGH_RISK_PATH_GROUPS) {
    const matched = files.some((raw) => {
      const normalized = raw.replace(/\\/g, "/").trim();
      return Boolean(normalized) && group.re.test(normalized);
    });
    if (matched) matchedLabels.push(group.label);
  }
  const exceedsSize = changedSourceLines > DEEP_REVIEW_LINE_THRESHOLD;
  if (matchedLabels.length === 0 && !exceedsSize) {
    return { suggestedEffort: DEFAULT_REVIEW_EFFORT, suggestedEffortReason: null };
  }
  const reasons: string[] = [];
  if (matchedLabels.length > 0) {
    reasons.push(`Touches high-risk paths (${matchedLabels.join(", ")})`);
  }
  if (exceedsSize) {
    reasons.push(`Large diff (${changedSourceLines} changed source lines)`);
  }
  return {
    suggestedEffort: "deep",
    suggestedEffortReason: reasons.join(" · "),
  };
}

export interface RepoLaneRules {
  readonly fast: readonly string[];
  readonly standard: readonly string[];
  readonly deep: readonly string[];
}

const EMPTY_REPO_LANE_RULES: RepoLaneRules = Object.freeze({ fast: [], standard: [], deep: [] });
const MAX_REPO_LANE_PATTERNS = 64;
const MAX_REPO_LANE_PATTERN_LENGTH = 256;
/** The files a reviewer is told what to look for by, lower-cased. A task that changes one is never Fast. */
const DECIDES_REVIEW: ReadonlySet<string> = new Set([REPO_REVIEW_RULES_PATH, REPO_REVIEW_FILE_PATH].map((path) => path.toLowerCase()));

/**
 * Parses optional path-based lane rules from a `## Review Lanes` (or `## Lanes`) section inside
 * `.meridian/review-rules.md`. Supports comma-separated glob patterns on bullet lines such as:
 * `- fast: docs/**, styles/*.css`
 * `- standard: apps/ui/src/chat/**`
 * `- deep: apps/bridge/src/sessions/**`
 */
export function parseRepoLaneRules(markdown: string | undefined): RepoLaneRules {
  if (!markdown || !markdown.trim()) return EMPTY_REPO_LANE_RULES;
  const fast: string[] = [];
  const standard: string[] = [];
  const deep: string[] = [];
  const lists: Record<TaskReviewLane, string[]> = { fast, standard, deep };
  let inSection = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+/.test(line)) {
      inSection = /^#{2,3}\s+(?:review\s+)?lanes\b/i.test(line);
      continue;
    }
    if (!inSection || !line) continue;
    const match = /^(?:[-*]\s+)?(fast|standard|deep)\s*:\s*(.+)$/i.exec(line);
    if (!match) continue;
    const lane = match[1]!.toLowerCase() as TaskReviewLane;
    const target = lists[lane];
    for (const part of match[2]!.split(",")) {
      if (target.length >= MAX_REPO_LANE_PATTERNS) break;
      const pattern = part.trim().replace(/^[`"']+|[`"']+$/g, "").replace(/\\/g, "/").trim();
      if (!pattern || pattern.length > MAX_REPO_LANE_PATTERN_LENGTH) continue;
      if (!target.includes(pattern)) target.push(pattern);
    }
  }
  return { fast, standard, deep };
}

/** Whether a path fits a lane pattern: `**` for any text, `*` and `?` within one folder name, capitals ignored.
 *  Worked out one character at a time for every place the pattern can be at, so its cost grows with the length
 *  of the two and never with the number of ways they could fit. */
export function matchesLanePattern(pattern: string, path: string): boolean {
  const tokens = pattern.toLowerCase().match(/\*\*\/|\*\*|[^]/g) ?? [];
  const optional = (token: string | undefined) => token === "**/" || token === "**" || token === "*";
  /** `at[i]`: the first `i` tokens fit what has been read so far. */
  let at = new Array<boolean>(tokens.length + 1).fill(false);
  /** For a `**` with a slash: it has begun, and has read text that does not end in one. */
  let inside = new Array<boolean>(tokens.length + 1).fill(false);
  const settle = () => { for (let i = 0; i < tokens.length; i++) if (at[i] && optional(tokens[i])) at[i + 1] = true; };
  at[0] = true;
  settle();
  for (const char of path.toLowerCase()) {
    const next = new Array<boolean>(tokens.length + 1).fill(false);
    const still = new Array<boolean>(tokens.length + 1).fill(false);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "**/") {
        if (!at[i] && !inside[i]) continue;
        still[i] = true;
        if (char === "/") next[i + 1] = true;
      } else if (!at[i]) continue;
      else if (token === "**") next[i] = true;
      else if (token === "*") { if (char !== "/") next[i] = true; }
      else if (token === "?" ? char !== "/" : token === char) next[i + 1] = true;
    }
    at = next;
    inside = still;
    settle();
  }
  return at[tokens.length]!;
}

const FAST_LANE_STYLE_OR_COPY_EXTENSIONS = new Set([
  ".css", ".scss", ".sass", ".less",
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
  ".txt", ".po", ".pot",
]);
const FAST_LANE_COPY_PATH_RE = /(?:^|\/)(?:locales?|i18n|copy)\//i;
const FAST_LANE_UI_DISQUALIFYING_RE = /(?:^|\/)(?:transport|api|store|state|auth|security|config|server|bridge|runtime|workers?|migrations?)(?:\/|[._-]|$)|(?:^|\/)(?:package\.json|tsconfig(?:\.[^/]+)?\.json|vite\.config\.[^/]+|vitest\.config\.[^/]+)$/i;

function isFastLaneStyleOrCopyFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized) return false;
  if (FAST_LANE_COPY_PATH_RE.test(normalized)) return true;
  return FAST_LANE_STYLE_OR_COPY_EXTENSIONS.has(extname(normalized).toLowerCase());
}

function isFastLaneUiFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  if (!normalized) return false;
  return isUiFilePath(normalized) && !FAST_LANE_UI_DISQUALIFYING_RE.test(normalized);
}

/**
 * Deterministic diff-based review lane classification (`"fast"` | `"standard"` | `"deep"`).
 * - `"deep"`: matches a repo deep-lane rule, any built-in high-risk path, or exceeds the deep-review
 *   source-line threshold.
 * - `"fast"`: non-empty diff with no deep/standard trigger where every file is docs/tests, styles/copy,
 *   repo fast-lane matched, or a small UI-only tweak within `FAST_LANE_LINE_THRESHOLD` and
 *   `FAST_LANE_MAX_FILES`.
 * - `"standard"`: everything else, and any change to the review rules, to how Git shows files, or to a file
 *   other than a picture, font or recording that Git shows no lines for (`binaryFiles`).
 */
export function assessReviewLane(
  files: readonly string[],
  changedSourceLines: number,
  opts: { repoLaneRules?: RepoLaneRules | undefined; binaryFiles?: readonly string[] | undefined } = {},
): { suggestedLane: TaskReviewLane; suggestedLaneReason: string | null } {
  const normalizedFiles = files
    .map((raw) => raw.replace(/\\/g, "/").trim())
    .filter((path) => path.length > 0);
  const rules = opts.repoLaneRules ?? EMPTY_REPO_LANE_RULES;
  const fits = (patterns: readonly string[], file: string) => patterns.some((pattern) => matchesLanePattern(pattern, file));

  const effort = assessSuggestedEffort(normalizedFiles, changedSourceLines);
  const repoDeepHit = normalizedFiles.some((f) => fits(rules.deep, f));
  if (effort.suggestedEffort === "deep" || repoDeepHit) {
    const reasons: string[] = [];
    if (repoDeepHit) reasons.push("Matches repo deep-lane rule");
    if (effort.suggestedEffortReason) reasons.push(effort.suggestedEffortReason);
    return {
      suggestedLane: "deep",
      suggestedLaneReason: reasons.join(" · ") || "Deep review recommended",
    };
  }

  if (normalizedFiles.length === 0) {
    return { suggestedLane: DEFAULT_REVIEW_LANE, suggestedLaneReason: null };
  }

  // What decides how a change is looked at is never waved through by its own say-so.
  const deciding = normalizedFiles.find((f) => DECIDES_REVIEW.has(f.toLowerCase()) || /(?:^|\/)\.gitattributes$/i.test(f));
  if (deciding) {
    return { suggestedLane: "standard", suggestedLaneReason: `Changes how work is reviewed (${printablePath(deciding)})` };
  }
  const unreadable = opts.binaryFiles?.find((f) => !MEDIA_FILE_RE.test(f));
  if (unreadable) {
    return { suggestedLane: "standard", suggestedLaneReason: `Git shows no lines for ${printablePath(unreadable)}` };
  }

  if (normalizedFiles.some((f) => fits(rules.standard, f))) {
    return { suggestedLane: "standard", suggestedLaneReason: "Matches repo standard-lane rule" };
  }

  const isNonSource = (f: string) => !countsTowardReviewSize(f);
  if (normalizedFiles.every(isNonSource)) {
    return { suggestedLane: "fast", suggestedLaneReason: "Docs/tests only" };
  }

  const isRepoFast = (f: string) => fits(rules.fast, f);
  if (changedSourceLines <= FAST_LANE_LINE_THRESHOLD) {
    if (normalizedFiles.every((f) => isNonSource(f) || isRepoFast(f))) {
      return { suggestedLane: "fast", suggestedLaneReason: "Matches repo fast-lane rule" };
    }
    if (normalizedFiles.every((f) => isNonSource(f) || isFastLaneStyleOrCopyFile(f) || isRepoFast(f))) {
      return { suggestedLane: "fast", suggestedLaneReason: "Styles/copy only" };
    }
    if (
      normalizedFiles.length <= FAST_LANE_MAX_FILES &&
      normalizedFiles.every((f) => isNonSource(f) || isFastLaneStyleOrCopyFile(f) || isFastLaneUiFile(f) || isRepoFast(f))
    ) {
      return {
        suggestedLane: "fast",
        suggestedLaneReason: changedSourceLines > 0
          ? `Small UI change (${changedSourceLines} changed source lines)`
          : "Small UI change",
      };
    }
  }

  return { suggestedLane: DEFAULT_REVIEW_LANE, suggestedLaneReason: null };
}

/** Normalizes a unified git diff so it is insensitive to hunk line-number shifts and blob
 *  abbreviation/hash changes caused by non-overlapping edits on the base branch, while still
 *  preserving exact file paths, added/removed/context lines, whitespace, line endings (CRLF vs LF),
 *  and full-index binary diffs. */
export function normalizeDiffForFingerprint(rawDiff: string): string {
  const sections = rawDiff.split(/(?=^diff --git )/m);
  return sections.map((section) => {
    const isBinary = /^Binary files .* differ\r?$|^GIT binary patch\r?$/m.test(section);
    if (isBinary) return section;
    return section
      .split("\n")
      .filter((line) => !/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?\r?$/.test(line))
      .map((line) => (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line) ? "@@" : line))
      .join("\n");
  }).join("");
}

/** Computes a deterministic SHA-256 fingerprint of the effective feature diff (`<baseRef>...HEAD`).
 *  Returns `null` when git cannot compute a non-empty diff. */
export async function computeFeatureDiffHash(
  folder: string,
  baseRef: string,
  git: GitRunner = runGit,
  head = "HEAD",
): Promise<string | null> {
  const ref = baseRef.trim();
  if (!ref) return null;
  const res = await git(["diff", "--no-ext-diff", "--no-color", "--full-index", `${ref}...${head}`], folder, 60_000).catch(() => null);
  if (!res || res.code !== 0 || !res.stdout) return null;
  const normalized = normalizeDiffForFingerprint(res.stdout);
  if (!normalized) return null;
  return createHash("sha256").update(normalized).digest("hex");
}

export interface ParsedReviewVerdict {
  verdict: TaskReviewVerdict | null;
  resultIssue?: string;
  summary: string;
  findings: TaskReviewFinding[];
  riskLevel?: TaskReviewRiskLevel;
  changeGroups?: TaskReviewChangeGroup[];
  uiVerified?: boolean;
  uiChecks?: string[];
  /** The reviewer's suggested next action, kept only when valid and consistent with its findings. */
  recommendation?: ReviewerRecommendation;
}

const VALID_VERDICTS = new Set<TaskReviewVerdict>(["approve", "changes_requested", "comment"]);
const VALID_SEVERITIES = new Set<TaskReviewFinding["severity"]>(["blocker", "warning", "nit"]);
const VALID_RISK_LEVELS = new Set<TaskReviewRiskLevel>(["low", "medium", "high"]);

function normalizeChangeGroup(raw: unknown): TaskReviewChangeGroup | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  if (!title && !summary) return null;
  const group: TaskReviewChangeGroup = {
    title: title || summary.slice(0, 80),
    summary: summary || title,
  };
  if (Array.isArray(obj.files)) {
    const files = obj.files
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .slice(0, 12);
    if (files.length > 0) group.files = files;
  }
  return group;
}

function findingDetail(finding: TaskReviewFinding): string {
  return finding.suggestedFix ? `${finding.detail} Suggested fix: ${finding.suggestedFix}` : finding.detail;
}

function normalizeFinding(raw: unknown): TaskReviewFinding | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const detail = typeof obj.detail === "string" ? obj.detail.trim() : "";
  if (!title && !detail) return null;
  const severity = obj.severity as TaskReviewFinding["severity"];
  if (!VALID_SEVERITIES.has(severity)) return null;
  const finding: TaskReviewFinding = {
    severity,
    title: title || detail.slice(0, 120),
    detail: detail || title,
  };
  const fix = obj.suggestedFix ?? obj.suggestion ?? obj.fix;
  if (typeof fix === "string" && fix.trim()) finding.suggestedFix = fix.trim();
  if (typeof obj.file === "string" && obj.file.trim()) finding.file = obj.file.trim();
  if (typeof obj.line === "number" && Number.isInteger(obj.line) && obj.line > 0) finding.line = obj.line;
  return finding;
}

function introducesExample(line: string): boolean {
  const label = line.replace(/[*_`#]/g, "").trim()
    .replace(/^(?:here(?: is|'s)|this is|for)\s+/i, "")
    .replace(/^(?:an?|the)\s+/i, "");
  return /^(?:(?:example|sample|template|quote)(?: (?:verdict|review|block))?|(?:prior|previous|quoted) (?:verdict|review)|tool output|user (?:input|message))\s*:?$/i.test(label) ||
    /^(?:quoting |(?:example|sample|template|quote) (?:of |from |for )|(?:previous|prior) review (?:said|returned)\b)[^:]*:$/i.test(label);
}

const WITHDRAWN_APPROVAL = "The reviewer contradicted the approval. Check the replies and re-review.";
const CONFLICTING_DECISIONS = "The review contains conflicting or incomplete decisions. Re-review for one clear verdict.";
const UNCLEAR_FOLLOWUP = "A later reply may change the verdict. Check the discussion and re-review for one clear decision.";

/** Only a top-level terminal block can be the decision. A closed code sample
 * or quotation earlier in the message has no bearing on the following prose. */
function reviewBlock(text: string, allowJsonFallback = false): { decision: ParsedReviewVerdict } | { issue: string } {
  const lines = text.trimEnd().split(/\r?\n/);
  function parseBlock(startIndex: number, previous: string) {
    if (introducesExample(previous)) return { issue: "The verdict appears to be a quote or example." };
    const decision = parseReviewJson(lines.slice(startIndex + 1, -1).join("\n"));
    if (!decision) return { issue: "The reviewer returned an invalid or incomplete verdict block." };
    // A neutral lead-in cannot undo an opening withdrawal. Match only a
    // direct opening so historical references to earlier rounds stay valid.
    const opening = lines.find(line => line.trim())!.trim()
      .replace(/^(?:actually,? |correction:? |on reflection,? |however,? )?(?:i )?/i, "");
    if (decision.verdict === "approve" &&
        (opening.search(contradictsApproval) === 0 || contradictsApproval.test(previous))) {
      return { issue: WITHDRAWN_APPROVAL };
    }
    return { decision };
  }
  let openFence = "";
  let openJsonBlock: { startIndex: number; previous: string } | null = null;
  let terminalJsonBlock: { startIndex: number; endIndex: number; previous: string } | null = null;
  let quoteDepth = 0;
  let previous = "";
  for (const [index, line] of lines.entries()) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (openFence) {
      if (fence && fence[1]!.startsWith(openFence) && !fence[2]!.trim()) {
        if (openJsonBlock) {
          terminalJsonBlock = {
            startIndex: openJsonBlock.startIndex,
            endIndex: index,
            previous: openJsonBlock.previous,
          };
          openJsonBlock = null;
        }
        openFence = "";
      }
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      previous = "";
      continue;
    }
    if (fence) {
      if (!quoteDepth && fence[1] === "```" && /^meridian-review[ \t]*$/i.test(fence[2]!)) {
        if (!/^ {0,3}```[ \t]*$/.test(lines.at(-1)!)) {
          return { issue: "The verdict block is unfinished or followed by more text." };
        }
        return parseBlock(index, previous);
      }
      if (allowJsonFallback && !quoteDepth && fence[1] === "```" && /^json[ \t]*$/i.test(fence[2]!)) {
        openJsonBlock = { startIndex: index, previous };
      } else {
        openJsonBlock = null;
      }
      terminalJsonBlock = null;
      openFence = fence[1]!;
      previous = "";
      continue;
    }
    for (const [tag] of line.matchAll(/<\/?blockquote\b[^>]*>/gi)) {
      quoteDepth = tag.startsWith("</") ? Math.max(0, quoteDepth - 1) : quoteDepth + 1;
    }
    if (line.trim()) {
      previous = line;
      terminalJsonBlock = null;
    }
  }
  if (allowJsonFallback && terminalJsonBlock && terminalJsonBlock.endIndex === lines.length - 1) {
    return parseBlock(terminalJsonBlock.startIndex, terminalJsonBlock.previous);
  }
  return { issue: "The verdict appears inside a quote or code sample." };
}

/** JSON.parse keeps the last duplicate key, which can hide a verdict or blocker.
 * Scan only syntactically valid JSON, skipping strings (including escaped quotes). */
function duplicateReviewKeys(json: string): boolean {
  const objects: Set<string>[] = [];
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const keys = objects.at(-1)!;
      const key = JSON.parse(token.slice(0, -1)) as string;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

const contradictsApproval = /\b(?:do not (?:merge|ship|approve)|not approved|cannot approve|approval (?:withdrawn|revoked)|(?:withdraw|revoke) (?:my )?approval|unable to (?:complete|finish) (?:the )?review)\b/i;

/**
 * Extracts and validates the trailing ` ```meridian-review ... ``` ` JSON block if present,
 * falling back to a trailing top-level ` ```json ... ``` ` block when no `meridian-review` fence
 * is present. Returns `null` when no valid block is found.
 */
export function extractReviewVerdictBlock(assistantText: string): ParsedReviewVerdict | null {
  const hasNamedFence = /```meridian-review/i.test(assistantText);
  const block = reviewBlock(assistantText, !hasNamedFence);
  return "decision" in block ? block.decision : null;
}

function parseReviewJson(json: string): ParsedReviewVerdict | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
    if (duplicateReviewKeys(json)) return null;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const rawVerdict = obj.verdict as TaskReviewVerdict;
  if (!VALID_VERDICTS.has(rawVerdict) || !Array.isArray(obj.findings) ||
      typeof obj.summary !== "string" || !obj.summary.trim()) return null;
  const summary = obj.summary.trim();
  let nitCount = 0;
  let invalidFinding = false;
  const findings: TaskReviewFinding[] = [];
  for (const raw of obj.findings) {
    const finding = normalizeFinding(raw);
    if (!finding) {
      // An unreadable entry prevents approval but cannot erase a request for changes.
      invalidFinding = true;
      continue;
    }
    if (finding.severity === "nit") {
      if (nitCount >= MAX_REVIEW_NITS) continue;
      nitCount += 1;
    }
    findings.push(finding);
  }
  const hasBlocker = findings.some((f) => f.severity === "blocker");
  const verdict: TaskReviewVerdict = rawVerdict === "approve" && hasBlocker ? "changes_requested" : rawVerdict;
  if (verdict === "approve" && (invalidFinding || contradictsApproval.test(summary))) return null;
  const result: ParsedReviewVerdict = { verdict, summary, findings };
  if (typeof obj.riskLevel === "string" && VALID_RISK_LEVELS.has(obj.riskLevel as TaskReviewRiskLevel)) {
    result.riskLevel = obj.riskLevel as TaskReviewRiskLevel;
  }
  if (Array.isArray(obj.changeGroups)) {
    const groups = obj.changeGroups
      .map(normalizeChangeGroup)
      .filter((item): item is TaskReviewChangeGroup => item !== null)
      .slice(0, MAX_CHANGE_GROUPS);
    if (groups.length > 0) result.changeGroups = groups;
  }
  const recommendation = normalizeReviewerRecommendation(obj.recommendation);
  // The display sanitizer may discard a reason containing a path. A withdrawal
  // in the original decision still matters even if it cannot be shown as a label.
  const reason = (obj.recommendation as { reason?: unknown } | null)?.reason;
  if (verdict === "approve" && (recommendation?.action === "send_findings" ||
      (typeof reason === "string" && contradictsApproval.test(reason)))) return null;
  if (recommendation && reviewerRecommendationAllowed(recommendation.action, {
    verdict,
    blockerCount: findings.filter((f) => f.severity === "blocker").length,
    warningCount: findings.filter((f) => f.severity === "warning").length,
  })) {
    result.recommendation = recommendation;
  }
  if (typeof obj.uiVerified === "boolean") result.uiVerified = obj.uiVerified;
  if (Array.isArray(obj.uiChecks)) {
    result.uiChecks = obj.uiChecks
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  }
  return result;
}

/** Check each claim against an already parsed decision. No phrase supplies a
 * verdict, clears a finding, or excuses an unrecognized clause. */
function confirmsDecision(part: string, decision: ParsedReviewVerdict): boolean {
  const claim = part
    .replace(/^(?:my |the )?(?:original |previous |prior |above )?/, "")
    .replace(/\b(?:as (?:posted|written|submitted|provided|delivered)(?: above)?|in (?:the|my) (?:previous|prior) (?:message|response))\b/g, "above")
    .replace(/ above$/, "");
  if (/^(?:review|verdict|decision)(?: above)? (?:still )?(?:stands(?: as is)?|remains unchanged|is unchanged)$/.test(claim)) return true;
  if (/^(?:no (?:edits|changes|file edits|files|code changes|further action)(?: (?:were |was )?(?:made|taken|changed|edited|modified|needed))?|i (?:made no (?:edits|file changes)|did not (?:edit|change|modify) (?:any )?(?:files|anything)))$/.test(claim)) return true;
  if (decision.verdict !== "approve") return false;
  if (claim === "ship_merge" || claim === "ship & merge") return decision.recommendation?.action === "ship_merge";
  const approval = /^(?:(?:verdict|decision)(?: (?:is|remains))? |i (?:still )?)?(?:approved?|approval stands)(?: (?:the |this )?(?:pr|change|changes|diff))?(?: with (.+))?$/.exec(claim);
  if (approval && !approval[1]) return true;
  const count = /^(no|zero|one|\d+) (?:open |advisory )?(findings?|blockers?|warnings?|nits?)$/.exec(approval?.[1] ?? claim);
  if (!count) return false;
  const kind = count[2]!.replace(/s$/, "");
  const actual = decision.findings.filter(f => kind === "finding" || f.severity === kind).length;
  return actual === (count[1] === "one" ? 1 : Number(count[1]) || 0);
}

/** A later assistant message is evidence too. Only routine acknowledgements may
 * follow the decision. Unknown prose could withdraw it, even after a denied tool. */
function acknowledgesReview(text: string, decision?: ParsedReviewVerdict): boolean {
  const clauses = text.toLowerCase().replace(/\s+/g, " ").replace(/’/g, "'")
    .replace(/[`*]/g, "")
    .replace(/\b(?:structured |code |pr )?(?:meridian-)?review (?:verdict|result|findings|output|block)\b/g, "verdict")
    .replace(/\bstructured verdict\b/g, "verdict")
    .replace(/\bin (?:the|my) (?:message|response) above\b/g, "above")
    .replace(/\b(verdict|decision):\s+/g, "$1 ")
    .replace(/\b(?:approve|approved), with /g, "approve with ")
    .split(/(?:[.!;,—]+| and |: )/).map(part => part.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(part =>
    (decision && confirmsDecision(part, decision)) ||
    /^(?:ok(?:ay)?|understood|i understand|acknowledged|noted|got it|done|thanks|thank you|stopping here|no further actions?(?: needed| taken)?|no (?:files|changes) (?:were )?(?:made|modified|changed|edited))$/.test(part) ||
    /^i(?:'ll| will) (?:stop(?: here| now)?|wait|take no further action|leave it there|remain in plan mode)$/.test(part) ||
    /^i (?:won't|will not) (?:make (?:any )?changes|proceed|exit plan mode|(?:call|use|invoke) exitplanmode(?: again)?|take (?:any )?further action)$/.test(part) ||
    /^(?:i (?:made no changes|did not (?:change|modify|edit) any files)|(?:exitplanmode|exit plan mode) (?:was )?(?:denied|rejected))$/.test(part) ||
    /^(?:already )?(?:provided|posted|delivered|submitted) above$/.test(part) ||
    /^i(?: have|\x27ve)? (?:already )?(?:provided|posted|delivered|submitted) (?:my|the) (?:review|verdict|findings)(?: above)?$/.test(part) ||
    /^(?:the )?(?:review|verdict|findings)(?: is| was| are| has been| have been)? (?:already )?(?:completed?(?: above)?|done|(?:provided |delivered |posted |submitted |present )?(?:above|in (?:my|the) (?:previous|prior) (?:message|response)))$/.test(part));
}

function initialReplies(messages: readonly ProjectChatMessage[]): string[] {
  const replies: string[] = [];
  for (const message of messages) {
    if (message?.role === "user") break; // All subsequent turns are discussion.
    if (message?.role === "assistant" && typeof message.text === "string" && message.text.trim()) {
      replies.push(message.text);
    }
  }
  return replies;
}

export function parseReviewVerdictBlock(output: string | readonly string[]): ParsedReviewVerdict {
  const replies = typeof output === "string" ? [output] : output;
  const last = replies.at(-1)?.trim() ?? "";
  const missing = (resultIssue: string): ParsedReviewVerdict => ({
    verdict: null, resultIssue, findings: [],
    summary: [...replies].reverse().find(text => !acknowledgesReview(text))?.trim() ?? last,
  });
  if (replies.length >= MAX_MESSAGES || replies.some(reply => reply.length >= MAX_MESSAGE_CHARS)) {
    return missing(MESSAGE_LIMIT);
  }
  if (!last) return missing("The reviewer returned no text.");
  const marker = /```\s*meridian-review/i;
  const candidates = replies.flatMap((text, index) => marker.test(text) ? [index] : []);
  const lastIndex = candidates.at(-1);
  if (lastIndex === undefined) {
    const jsonMatches: Array<{ index: number; parsed: ParsedReviewVerdict }> = [];
    for (let i = 0; i < replies.length; i++) {
      const block = reviewBlock(replies[i]!, true);
      if ("decision" in block) jsonMatches.push({ index: i, parsed: block.decision });
      else if (block.issue === WITHDRAWN_APPROVAL) return missing(block.issue);
    }
    const jsonMatch = jsonMatches.at(-1);
    if (!jsonMatch) return missing("The reviewer wrote a reply but left out the verdict block.");
    if (jsonMatch.parsed.verdict === "approve" && jsonMatches.length > 1) {
      return missing(CONFLICTING_DECISIONS);
    }
    const tail = replies.slice(jsonMatch.index + 1);
    if (!tail.every(text => acknowledgesReview(text, jsonMatch.parsed))) {
      return missing(UNCLEAR_FOLLOWUP);
    }
    return jsonMatch.parsed;
  }
  const block = reviewBlock(replies[lastIndex]!);
  if ("issue" in block) return missing(block.issue);
  const parsed = block.decision;
  // A later explicit non-approval remains authoritative. For approval verify
  // every intervening reply as well, including text between duplicate blocks.
  const firstIndex = candidates[0]!;
  const start = parsed.verdict === "approve" ? firstIndex : lastIndex;
  for (let i = start; i < replies.length; i++) {
    const text = replies[i]!;
    const fence = text.search(marker);
    if (fence >= 0) {
      // Any withdrawal after the first decision matters, even when followed by a repeat.
      if (i > firstIndex && parsed.verdict === "approve" && contradictsApproval.test(text.slice(0, fence))) {
        return missing(WITHDRAWN_APPROVAL);
      }
      if (i !== lastIndex && !isDeepStrictEqual(extractReviewVerdictBlock(text), parsed)) {
        return missing(CONFLICTING_DECISIONS);
      }
    } else if (!acknowledgesReview(text, parsed)) {
      return missing(UNCLEAR_FOLLOWUP);
    }
  }
  return parsed;
}

/** Repair only unresolved results or the legacy last-text fallback. Derive this
 * on read so viewing a task doesn't rewrite or trim its transcript. */
function recoverReviewResult(run: TaskReviewRun): void {
  const unresolved = run.verdict === null && Boolean(run.resultIssue);
  const fallback = run.verdict === "comment" && !run.resultIssue;
  if (run.status !== "completed" || (!fallback && !unresolved) || run.error || run.findings.length ||
      run.riskLevel || run.recommendation || run.changeGroups || run.uiChecks || run.uiVerified !== undefined ||
      run.sentBackAt || run.messages.length >= MAX_MESSAGES) return;
  const replies = initialReplies(run.messages);
  const last = replies.at(-1)?.trim();
  if (!last || (fallback && (run.summary !== last || extractReviewVerdictBlock(last)))) return;
  // A retained follow-up without its user boundary cannot establish provenance.
  if ((run.revision ?? 0) > 2 && !run.messages.some(message => message?.role === "user")) return;
  const result = parseReviewVerdictBlock(replies);
  if (unresolved && !result.verdict) return;
  delete run.resultIssue;
  Object.assign(run, result);
}

/** The earlier review a re-review round builds on, with what changed since the commit it covered. */
export interface ReviewPromptPrevious {
  readonly commitSha: string;
  readonly verdict: TaskReviewVerdict | null;
  readonly findings: readonly TaskReviewFinding[];
  readonly diffStat: string;
  /** Omitted when the changes are too large for the prompt. */
  readonly diff?: string | undefined;
  /** Lockfiles or minified assets listed in `--stat` but excluded from the preloaded diff. */
  readonly excludedDiffFiles?: readonly string[] | undefined;
  /** The runs of the task's own commits that `diffStat` and `diff` cover, when merges of the base lie
   *  between them. Absent when the changes are simply everything from `commitSha` to HEAD. */
  readonly ranges?: readonly CommitRange[] | undefined;
}

export interface ReviewPromptOptions {
  /** Merges of the base since the earlier review whose result somebody decided, oldest first. */
  readonly resolutions?: readonly PromptResolution[] | undefined;
  /** Those resolutions are everything that changed since an approval: review them and nothing else. */
  readonly conflictCheck?: boolean | undefined;
  /** `git diff --stat` of the whole task against its base. */
  readonly diffStat?: string | undefined;
  /** The whole task diff. Omitted when too large for the prompt, and on a re-review round. */
  readonly diff?: string | undefined;
  /** Lockfiles or minified assets listed in `--stat` but excluded from the preloaded diff. */
  readonly excludedDiffFiles?: readonly string[] | undefined;
  readonly previous?: ReviewPromptPrevious | undefined;
  /** Command that runs the project's own UI review harness, when it ships one. */
  readonly uiHarnessCommand?: string | undefined;
  /** What git compares with: a commit id, which nothing that runs meanwhile can move. */
  readonly baseRef: string;
  /** The same thing by name, for sentences (`origin/main`). */
  readonly baseName?: string | undefined;
  readonly branch: string;
  readonly title: string;
  /** What the user asked for in the task, oldest first, in their own words. */
  readonly requests?: readonly string[] | undefined;
  /** The request the task began with is gone: `requests` begins with a later message. */
  readonly originalRequestLost?: boolean | undefined;
  /** How many later requests are missing from `requests`, to keep them within a size limit. */
  readonly laterRequestsDropped?: number | undefined;
  /** The task author's latest assistant reply, for context on decisions, main-branch changes, or deferrals. */
  readonly latestAssistantReply?: string | undefined;
  /** Deterministic pre-review integrity warnings (deleted tests, modified CI/hooks/gates, skipped tests). */
  readonly tamperWarnings?: readonly string[] | undefined;
  readonly verifyUi: boolean;
  readonly uiVerifyMode?: TaskReviewBrowserMode | undefined;
  readonly effort?: TaskReviewEffort | undefined;
  /** 1-indexed review round number (2+ enables strict scope-locked re-review rules). */
  readonly round?: number | undefined;
  readonly screenshotDir?: string | undefined;
  readonly instructions: string;
  /** The repository's own review rules, as `readRepoReviewGuidance` gives them: `REVIEW.md` and
   *  `.meridian/review-rules.md` of the base branch. */
  readonly repoReviewRules?: string | undefined;
}

/** Maximum characters of the task's latest assistant reply included in the review prompt. */
export const MAX_LATEST_ASSISTANT_REPLY_CHARS = 2_500;
/** Nits the reviewer may report; more than a few bury the findings that matter. */
export const MAX_REVIEW_NITS = 3;

/** Keeps both the opening context (40%) and closing conclusion/deferral (60%) of a long reply. */
function clipHeadAndTail(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const headLen = Math.floor(max * 0.4);
  const tailLen = max - headLen;
  return `${trimmed.slice(0, headLen).trimEnd()}\n… [cut] …\n${trimmed.slice(trimmed.length - tailLen).trimStart()}`;
}

/** The task's requests as the reviewer sees them: the first in full, then the later ones, shortened. When the
 *  first is gone the reviewer is told so, and the earliest one left is never called the original. */
function requestSection(opts: Pick<ReviewPromptOptions, "requests" | "originalRequestLost" | "laterRequestsDropped">): string[] {
  const [first, ...later] = (opts.requests ?? []).map((text) => text.trim()).filter(Boolean);
  const lost = opts.originalRequestLost === true;
  if (first === undefined && !lost) return [];
  const lines = ["", "### What the task was asked to do"];
  if (lost) {
    lines.push(
      `**The task's original request is no longer available.** Its conversation grew past what Meridian kept. ${first === undefined
        ? "No other message from the user is held either."
        : "What follows is the earliest message from the user that is still held, which is not the original request."}`,
      "- Say in your summary that the original request could not be checked. Do not guess what it said.",
      "- Do not report a change as unasked for only because no message here asks for it: the original request may have.",
      "",
    );
  }
  if (first === undefined) return lines;
  lines.push(
    "These are the user's own words. Use them as the requirements to check the change against:",
    `- Report as a finding any stated requirement the change does not meet${lost ? "." : ", and any change in behaviour that nobody asked for."}`,
    "- Where the request says what done looks like (\"done when\" lines, acceptance criteria, a checklist), compare the change with each line in turn. A line the change does not meet is a failed requirement; name the line in the finding.",
    "- Where a later request changes or withdraws an earlier one, the later one holds.",
    "- A request, commit message or code comment saying a behaviour is intended is not evidence that the code does it, or that it is correct. Verify it in the code.",
    "",
    lost ? "#### Earliest message still held" : "#### Original request",
    fencedBlock(clipRequest(first, MAX_FIRST_REQUEST_CHARS), ""),
  );
  const dropped = opts.laterRequestsDropped ?? 0;
  if (later.length > 0 || dropped > 0) lines.push("", "#### Later requests in the same task (most recent last)");
  if (dropped > 0) {
    lines.push(`${dropped} older ${dropped === 1 ? "message" : "messages"} from the user ${dropped === 1 ? "is" : "are"} left out here to stay within a size limit, and may have changed what was asked.`);
  }
  later.forEach((text, idx) => lines.push(`${idx + 1}. ${clipRequest(text, MAX_LATER_REQUEST_CHARS).replace(/\s+/g, " ")}`));
  return lines;
}

/** The task author's latest reply so the reviewer sees explanations for main-branch changes or user deferrals. */
function latestAssistantReplySection(reply: string | undefined, baseRef: string): string[] {
  const trimmed = reply?.trim();
  if (!trimmed) return [];
  return [
    "",
    "### Latest coder reply",
    `This is the task author's most recent explanation in the chat. Use it for context on design decisions, requirements superseded by newer commits already merged on \`${baseRef}\`, or items explicitly deferred to the user (still verify factual claims against the code and git history):`,
    fencedBlock(clipHeadAndTail(trimmed, MAX_LATEST_ASSISTANT_REPLY_CHARS), ""),
  ];
}

const WHAT_TO_REPORT: readonly string[] = [
  "",
  "### What to report",
  "Before judging, trace where each changed function or component is called and what depends on the behaviour that changed.",
  "- **blocker:** in a case you can name, the change gives wrong results, loses or corrupts data, opens a security hole, crashes, or fails a stated requirement. Only open blockers block approval.",
  "- A test that was removed, skipped or weakened so that a check passes is a **blocker**: an assertion deleted or loosened, an expected value changed to match what the code now does, a case narrowed until it no longer covers the behaviour. Read every changed test for this, whether or not a scan flagged it. It is not a blocker when the request asked for the behaviour the test pinned to change.",
  "- **warning:** an advisory note about an unusual edge case, uncovered behavior, or a risk worth knowing. Warnings are advisory and do NOT block approval or require a send-back round.",
  `- **nit:** style, naming, wording or other cosmetic points. Report at most ${MAX_REVIEW_NITS}, and none is fine.`,
  "- Every blocker and warning names the file and line, the input or sequence of steps that triggers it, what happens, and what should happen instead. If you cannot name the trigger, read further or run a targeted test until you can; if you still cannot, leave the finding out.",
  "- Prefer no finding to a doubtful one. A review with no findings is a valid result, and a wrong finding costs the author a round.",
  "- Report defects in this change, and in existing code only where this change breaks it or newly depends on it.",
  "- Do not raise or repeat blockers (or `changes_requested` findings) for requirements superseded by newer commits already merged into the base branch (e.g. `main`), or for scope/design choices explicitly deferred to the user. If a requirement conflicts with newer base-branch commits or awaits a user decision, note it briefly in your summary instead of blocking.",
  "- Put the most serious finding first.",
  "- Verdict: `changes_requested` ONLY when at least one `blocker` is open; otherwise `approve` (advisory warnings and nits do not block approval). Use `comment` only when you could not complete the review, and say why in the summary.",
];

const LOOK_ONLY_NAMES = LOOK_ONLY_TOOLS.map(({ name }) => `\`${name}\``).join(", ");

export function buildReviewPrompt(opts: ReviewPromptOptions): string {
  const baseName = opts.baseName ?? opts.baseRef;
  /** How this reviewer reads a range: it has a shell only while it checks the live UI. */
  const diffOf = (range: string, path = false) => opts.verifyUi
    ? `\`git diff ${range}${path ? " -- <path>" : ""}\`` : `\`git_diff\` from \`${range}\`${path ? " with paths" : ""}`;
  const sections: string[] = [
    `[Meridian Automated PR Review]`,
    `You are performing a read-only code review of task "${opts.title}" on branch \`${opts.branch}\` against \`${baseName}\`.`,
    "",
    "### Rules",
    "This review ends with one meridian-review block. Stop there. Do not enter plan mode, call ExitPlanMode, request approval or implement changes.",
    opts.previous && opts.conflictCheck
      ? `1. This is a conflict check, not a review of the whole task. Follow "Conflict check scope" below. The whole task is ${diffOf(`${opts.baseRef}...HEAD`)} if you need it for context.`
      : opts.previous
      ? `1. This is a re-review. Follow "Re-review scope" below. The whole task is ${diffOf(`${opts.baseRef}...HEAD`)} if you need it for context.`
      : opts.diff
        ? `1. The diff under review (${diffOf(`${opts.baseRef}...HEAD`)}) is included below: do not fetch it again. Read surrounding files as needed to verify correctness, edge cases, types, security, and tests.`
        : `1. Inspect ${diffOf(`${opts.baseRef}...HEAD`)} file by file and read surrounding files as needed to verify correctness, edge cases, types, security, and tests.`,
    "2. **Read-only:** NEVER modify tracked files, create untracked files inside the repository, commit, or push.",
    ...(opts.verifyUi ? [
      "3. **Tests:** do not run whole-repository test suites, full builds or cold compiles. Run a test only when it settles a specific doubt about this change, and then only the test files that cover the changed code. Say in your summary which tests you ran and which you did not.",
      "4. **Commands:** combine related read-only commands into one invocation instead of running them one at a time.",
    ] : [
      "3. **Looking is all you can do:** there is no shell, and nothing can be run, tests included. Read the tests that cover the change and judge whether they would catch what worries you. Say in your summary what somebody should run.",
      `4. **Your tools:** ${LOOK_ONLY_RULE}`,
    ]),
    "5. **Verdict block:** your final reply MUST end with the fenced `meridian-review` JSON block specified under **Required Final Output** below — do not stop after prose findings or add text after the closing fence.",
  ];

  sections.push(...requestSection(opts));
  if (opts.latestAssistantReply) {
    sections.push(...latestAssistantReplySection(opts.latestAssistantReply, baseName));
  }
  // A conflict check covers the resolution only: the scan is of the whole task, which was approved with it.
  if (opts.tamperWarnings && opts.tamperWarnings.length > 0 && !opts.conflictCheck) {
    sections.push(
      "",
      "### Test & Gate Integrity Check",
      "An automated pre-review scan flagged the following changes to tests, gates, or suppressions. Verify whether each one is justified or hides a regression, and report a finding if not:",
      ...opts.tamperWarnings.map((warning) => `- ${warning}`),
    );
  }
  sections.push(...WHAT_TO_REPORT);

  if (opts.effort === "deep") {
    sections.push(
      "",
      "### Deep Review Mode",
      "This change is flagged for a **deep review**. Do not stop at surface diff inspection:",
      "- **Callers & consumers:** trace all callers, consumers, and downstream contracts affected by every changed function, type, route, or state transition.",
      "- **Security & trust boundaries:** scrutinize authentication, authorization, input validation, untrusted data flows, path/command injection, and privilege boundaries.",
      "- **Concurrency & race conditions:** check async ordering, locks, retries, stale state, re-entrancy, cancellation, and cleanup/teardown paths.",
      "- **Error handling & edge cases:** verify failure modes, partial writes, null/empty/boundary inputs, rollback behavior, and recovery after interruption.",
    );
  }

  const resolutions = opts.resolutions ?? [];
  if (opts.previous && opts.conflictCheck) {
    const shortSha = opts.previous.commitSha.slice(0, 7);
    const many = resolutions.length > 1;
    sections.push(
      "",
      "### Conflict check scope (locked)",
      `An earlier review approved this task at commit \`${shortSha}\`. The only thing that has happened on the task's branch since is that \`${baseName}\` was merged in and ${many ? `${resolutions.length} of those merges needed` : "the merge needed"} somebody to decide how the two sides fit together. That decision is all this review covers. The approved code has been reviewed: do not re-audit it.`,
      ...RESOLUTION_QUESTIONS,
      "- Findings outside the resolution are out of scope. Raise a blocker only for something the resolution got wrong, and name the conflicted file, the side whose change was lost, duplicated or miscombined, and what the result should be.",
      `- Your verdict is about the resolution: \`approve\` when ${many ? "every resolution" : "it"} is right, which lets the earlier approval stand for this commit; \`changes_requested\` only with a blocker in ${many ? "a resolution" : "it"}.`,
      ...resolutionPromptSections(resolutions, baseName),
    );
  } else if (opts.previous) {
    const prev = opts.previous;
    const shortSha = prev.commitSha.slice(0, 7);
    const roundLabel = opts.round && opts.round > 1 ? `Round ${opts.round}` : "this re-review";
    const readWith = prev.ranges && prev.ranges.length > 0
      ? prev.ranges.map((range) => diffOf(opts.verifyUi ? `${range.from.slice(0, 7)} ${range.to.slice(0, 7)}` : `${range.from.slice(0, 7)}..${range.to.slice(0, 7)}`, true)).join(", ")
      : diffOf(opts.verifyUi ? `${prev.commitSha} HEAD` : `${prev.commitSha}..HEAD`, true);
    const verify = `(1) whether each earlier open blocker listed below is now fixed, superseded by newer commits already merged on \`${baseName}\`, or explicitly deferred to the user in the coder's latest reply; and (2) whether the fix commits since \`${shortSha}\` introduced a direct regression`;
    sections.push(
      "",
      "### Re-review scope (locked)",
      `This is a scope-locked verification re-review (${roundLabel}). An earlier review already covered this task up to commit \`${shortSha}\` (verdict: ${prev.verdict ?? "comment"}). That code has been reviewed: do not re-audit it and do not open new-scope findings on unchanged or previously reviewed code.`,
      resolutions.length > 0
        ? `- Verify ONLY three things: ${verify}; and (3) whether each conflict resolution under "Conflict resolutions since \`${shortSha}\`" below is right.`
        : `- Verify ONLY two things: ${verify}.`,
      ...(prev.ranges
        ? [`- \`${baseName}\` was merged into the task since \`${shortSha}\`. The changes below are the task's own commits only; what the merge brought in from \`${baseName}\` is not part of this task.`]
        : []),
      "- Zero new-scope fishing: do not raise new warnings, style preferences, or unrelated issues outside the earlier blockers and direct regressions of the fix commits. Carry forward only genuine unresolved blockers (or direct regressions); note superseded or user-deferred items briefly in your summary instead of blocking.",
      "- Your verdict covers the whole task: approve as soon as no open blocker or direct regression remains (advisory warnings and nits do not block approval).",
      "",
      "#### Earlier findings",
    );
    if (prev.findings.length === 0) {
      sections.push("None.");
    } else {
      prev.findings.slice(0, 40).forEach((f, idx) => {
        const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
        sections.push(`${idx + 1}. [${f.severity}]${loc} ${f.title}: ${findingDetail(f).slice(0, 600)}`);
      });
    }
    sections.push("", `#### Changes since \`${shortSha}\``, fencedBlock(prev.diffStat, ""));
    if (prev.excludedDiffFiles && prev.excludedDiffFiles.length > 0) {
      sections.push(
        "",
        `Note: Lockfiles and minified assets were excluded from the preloaded diff (${prev.excludedDiffFiles.map((f) => `\`${f}\``).join(", ")}). Inspect them with ${readWith} if needed.`,
      );
    }
    sections.push(
      prev.diff
        ? fencedBlock(prev.diff, "diff")
        : `These changes are too large to include. Read them with ${readWith}.`,
    );
    if (resolutions.length > 0) {
      sections.push(
        "",
        `#### Conflict resolutions since \`${shortSha}\``,
        `\`${baseName}\` was merged into the task and somebody decided how the two sides fit together. Nobody has reviewed that decision.`,
        ...RESOLUTION_QUESTIONS,
        ...resolutionPromptSections(resolutions, baseName),
      );
    }
  } else if (opts.diffStat) {
    sections.push("", "### Changed files", fencedBlock(opts.diffStat, ""));
    if (opts.excludedDiffFiles && opts.excludedDiffFiles.length > 0) {
      sections.push(
        "",
        `Note: Lockfiles and minified assets were excluded from the preloaded diff (${opts.excludedDiffFiles.map((f) => `\`${f}\``).join(", ")}). Inspect them with ${diffOf(`${opts.baseRef}...HEAD`, true)} if needed.`,
      );
    }
    if (opts.diff) sections.push("", "### Diff", fencedBlock(opts.diff, "diff"));
  }

  if (opts.verifyUi && opts.screenshotDir) {
    const uiVerifyMode: TaskReviewBrowserMode = opts.uiVerifyMode === "headless" ? "headless" : DEFAULT_UI_VERIFY_MODE;
    const browserModeInstruction = uiVerifyMode === "headless"
      ? "- **Browser mode (Headless):** Run Playwright strictly in headless mode (`chromium.launch({ headless: true })`). NEVER pass `--headed` or open a visible desktop browser window."
      : "- **Browser mode (Visible):** Run Playwright in headed/visible mode (`chromium.launch({ headless: false })`) so the user can watch the live verification on screen.";
    sections.push(
      "",
      "### Live UI Verification (Playwright)",
      "Frontend/UI files were touched in this diff. Verify the live UI from this worktree in isolation:",
    );
    if (opts.uiHarnessCommand) {
      sections.push(
        `- This project ships its own UI review harness. Run \`${opts.uiHarnessCommand}\` from the worktree root with the environment variables \`MERIDIAN_REVIEW_SCREENSHOT_DIR=${opts.screenshotDir}\` and \`MERIDIAN_REVIEW_HEADLESS=${uiVerifyMode === "headless" ? "1" : "0"}\`. Do not write a Playwright script of your own.`,
        `- Read its output, then open and visually inspect the PNG screenshots it writes to \`${opts.screenshotDir}\` for layout, spacing, truncation, contrast, and theme alignment in the screens this diff changes.`,
        "- If the harness fails, decide whether the change under review broke it (a finding) or the harness itself is at fault. Retry at most once.",
      );
    } else {
      sections.push(
        "- Boot an isolated UI instance from this worktree on an ephemeral local port (e.g. `vite --port 0` or `vite preview --port 0`). NEVER touch the live Bridge on port 8740 or mutate live state.",
        browserModeInstruction,
        "- Use Playwright with `page.route()` API mocking (or a local proxy that strips `Origin` and blocks mutating routes/WebSockets) to serve deterministic test data.",
        "- Exercise the changed UI flow in Playwright and assert zero uncaught console errors, zero page errors, and zero failed network requests.",
        `- Capture PNG screenshots of the affected UI states into \`${opts.screenshotDir}\` (up to ${MAX_SCREENSHOTS} files, descriptive filenames like \`01-initial.png\`) and visually inspect them for layout, spacing, truncation, contrast, and theme alignment.`,
        `- Write the verification script once and run it. You may fix and re-run it at most ${MAX_UI_SCRIPT_ATTEMPTS - 1} more times. If it still fails because of your script or mocks, not the application, stop there.`,
        "- **CRITICAL:** Always shut down the ephemeral dev/preview server and browser cleanly inside a `try/finally` block before exiting so no lingering Windows process locks this worktree.",
      );
    }
    sections.push(
      "- Report `uiVerified: true` only for flows you saw working in a screenshot. If you could not complete the check, report `uiVerified: false` and say in `uiChecks` what was not checked and why. An unfinished UI check does not by itself change the code verdict.",
    );
  }

  if (opts.instructions.trim()) {
    sections.push("", "### Custom Review Instructions", opts.instructions.trim());
  }

  const repoRules = opts.repoReviewRules?.trim();
  if (repoRules) {
    sections.push("", "### Repository Review Rules", repoRules);
  }

  sections.push(
    "",
    "### Required Final Output",
    "Include `riskLevel` (`low`, `medium`, or `high`) and 2–5 plain-English `changeGroups` so a non-developer can understand what changed without reading the raw diff.",
    "Include `recommendation`: the one button the task's owner should press next, and one short plain-English sentence saying why, written for someone who is not an engineer (no file names, commit ids or code). Use `ship_merge` when nothing needs fixing before this merges, and `send_findings` when the author should fix your findings first. Never recommend `ship_merge` with a blocker open.",
    "Finish your reply with a fenced JSON block tagged `meridian-review` matching this exact schema:",
    "```meridian-review",
    reviewOutputSchemaJson(opts.verifyUi),
    "```",
  );

  return sections.join("\n");
}

function reviewOutputSchemaJson(verifyUi: boolean): string {
  return JSON.stringify(
    {
      verdict: "approve | changes_requested | comment",
      riskLevel: "low | medium | high",
      summary: "Concise overall review summary.",
      changeGroups: [
        {
          title: "Short plain-English group title",
          summary: "One-sentence explanation of what changed and why it matters.",
          files: ["optional/path/to/file.ts"],
        },
      ],
      findings: [
        {
          severity: "blocker | warning | nit",
          file: "optional/path/to/file.ts",
          line: 42,
          title: "Short finding title",
          detail: "The input or steps that trigger it, what happens, and what should happen.",
          suggestedFix: "How to correct the problem.",
        },
      ],
      recommendation: {
        action: "ship_merge | send_findings",
        reason: "One short plain-English sentence saying why.",
      },
      ...(verifyUi ? { uiVerified: true, uiChecks: ["Verified flow X with zero console errors"] } : {}),
    },
    null,
    2,
  );
}

/**
 * Builds the single automatic in-session repair prompt sent when a reviewer finishes its initial
 * review turn with prose but omits or breaks the trailing `meridian-review` JSON block.
 */
export function buildReviewVerdictRepairPrompt(opts: {
  readonly resultIssue: string;
  readonly verifyUi: boolean;
}): string {
  return [
    "[Meridian Verdict Format Repair]",
    `Your previous review reply could not be recorded as a verdict: ${opts.resultIssue}`,
    "Do NOT re-audit the code, inspect files, or run any tools.",
    "Based solely on the findings and verdict you already reached above, reply with ONLY the fenced `meridian-review` JSON block matching this exact schema — no text before or after the closing fence:",
    "```meridian-review",
    reviewOutputSchemaJson(opts.verifyUi),
    "```",
  ].join("\n");
}

/** What a read-only reviewer is told about its tools, in the review prompt and in a question to it. Its own
 *  file reader is answered by `isCopyRead`; a reviewer with no `meridian` server (Muse) has only its own. */
const LOOK_ONLY_RULE = `Look with ${LOOK_ONLY_NAMES}, from the \`${LOOK_ONLY_SERVER}\` server, first. A file reader of your own also works, but only for text files inside the task's copy. Everything else is refused: a shell, a write, the network, another server, any path outside the copy. A refusal does not end the review: carry on with the tools above and still give your answer. Only if you have no \`${LOOK_ONLY_SERVER}\` tools at all, use your own tools for reading and searching files.`;

/**
 * Builds the single prompt sent when a read-only reviewer was refused a request and then ended its turn
 * without writing anything: it took the refusal for the end of the review. It is asked once to finish.
 */
export function buildReviewAfterRefusalPrompt(opts: { readonly refused: number; readonly verifyUi: boolean }): string {
  return [
    "[Meridian Review: Finish After a Refused Request]",
    `Your turn ended without a reply, after ${opts.refused === 1 ? "one of your requests was" : `${opts.refused} of your requests were`} refused. Nobody stopped the review: those requests were for something a review may not do, and were refused automatically.`,
    LOOK_ONLY_RULE,
    "Do not ask again for what was refused. Finish the review now, with what you have and what those tools show you, and end your reply with the fenced `meridian-review` JSON block matching this exact schema:",
    "```meridian-review",
    reviewOutputSchemaJson(opts.verifyUi),
    "```",
    "If you could not look at enough to judge the change, use the verdict `comment` and say in the summary what you could not look at. Never approve what you could not look at.",
  ].join("\n");
}

function fencedBlock(text: string, lang: string): string {
  // A fence longer than any backtick run in the text, so diff content cannot close it early.
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text.replace(/\s+$/, "")}\n${fence}`;
}

/** The command that runs a project's own UI review harness: its package.json `review:ui` script. */
export function detectUiHarnessCommand(folder: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    const script = pkg.scripts?.[UI_HARNESS_SCRIPT];
    if (typeof script !== "string" || !script.trim()) return undefined;
    let pnpm = false;
    try { pnpm = statSync(join(folder, "pnpm-lock.yaml")).isFile(); } catch { /* npm project */ }
    return `${pnpm ? "pnpm" : "npm"} run ${UI_HARNESS_SCRIPT}`;
  } catch {
    return undefined;
  }
}

/**
 * Reads `.meridian/review-rules.md` alone, as the branch the task goes into has it: a task that could write
 * its own would choose how it is reviewed. This is what the lane rules are parsed from; the reviewer is given
 * `readRepoReviewGuidance`. Bounded to `MAX_REPO_REVIEW_RULES_BYTES` (16 KiB) of UTF-8. Missing, empty or
 * unreadable rules are `undefined` and never fail the review.
 */
export async function readRepoReviewRules(folder: string, baseRef: string, git: GitRunner = runGit): Promise<string | undefined> {
  return (await readRepoReviewRulesAnswer(folder, baseRef, git)).rules;
}

/** The same, and whether git answered: `settled` is false when git could not be run or was stopped for
 *  taking too long, which says nothing about the rules and must not be kept as "there are none". Git's own
 *  refusal (128) is its answer that the base has no such file. */
async function readRepoReviewRulesAnswer(folder: string, baseRef: string, git: GitRunner): Promise<{ rules: string | undefined; settled: boolean }> {
  const read = await readBaseFile(folder, baseRef, REPO_REVIEW_RULES_PATH, git);
  return { rules: read.text === undefined ? undefined : clipToBytes(read.text, MAX_REPO_REVIEW_RULES_BYTES).text, settled: read.settled };
}

/** A file as the base commit has it, without its byte-order mark and surrounding space. Never the task's copy. */
async function readBaseFile(folder: string, baseRef: string, path: string, git: GitRunner): Promise<{ text: string | undefined; settled: boolean }> {
  const read = await git(["cat-file", "blob", `${baseRef}:${path}`], folder, 15_000).catch(() => null);
  if (!read || read.code !== 0) return { text: undefined, settled: read?.code === 128 };
  return { text: read.stdout.replace(/^\uFEFF/, "").trim() || undefined, settled: true };
}

/** The first `max` UTF-8 bytes of a text, never ending inside a character, and whether anything was left off. */
function clipToBytes(text: string, max: number): { text: string | undefined; cut: boolean } {
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= max) return { text, cut: false };
  return { text: new StringDecoder("utf8").write(raw.subarray(0, max)).trim() || undefined, cut: true };
}

/**
 * What a repository tells its reviewers, for the review prompt: `REVIEW.md` from its root and then
 * `.meridian/review-rules.md`, both as the base commit has them. A task never supplies its own, so neither
 * is read from its copy. The two share `MAX_REPO_REVIEW_RULES_BYTES`: each is sure of half, and takes what
 * the other leaves unused. A file that does not fit is cut and the prompt says so where it was cut, so a
 * reviewer never takes part of the rules for all of them. A missing, empty or unreadable file is simply
 * not there. One file alone is given as it is; two are given under their names, the Meridian file last
 * because it is the more specific and wins where they disagree.
 */
export async function readRepoReviewGuidance(folder: string, baseRef: string, git: GitRunner = runGit): Promise<string | undefined> {
  const [review, rules] = await Promise.all(
    [REPO_REVIEW_FILE_PATH, REPO_REVIEW_RULES_PATH].map(async (path) => (await readBaseFile(folder, baseRef, path, git)).text),
  );
  const size = (text: string | undefined) => (text === undefined ? 0 : Buffer.byteLength(text, "utf8"));
  const half = Math.floor(MAX_REPO_REVIEW_RULES_BYTES / 2);
  const roomBeside = (other: string | undefined) => Math.max(half, MAX_REPO_REVIEW_RULES_BYTES - size(other));
  const part = (path: string, text: string | undefined, max: number): string | undefined => {
    if (text === undefined) return undefined;
    const clipped = clipToBytes(text, max);
    if (!clipped.cut) return text;
    const notice = `[Meridian cut \`${path}\` here: the repository's review rules are over the ${MAX_REPO_REVIEW_RULES_BYTES / 1024} KiB a review is given. The rest was not read. Say in your summary that the rules were cut.]`;
    return [clipped.text, notice].filter(Boolean).join("\n\n");
  };
  const reviewPart = part(REPO_REVIEW_FILE_PATH, review, roomBeside(rules));
  const rulesPart = part(REPO_REVIEW_RULES_PATH, rules, roomBeside(review));
  if (reviewPart === undefined || rulesPart === undefined) return reviewPart ?? rulesPart;
  return [
    `These are two files of the branch the task goes into. Where they disagree, follow \`${REPO_REVIEW_RULES_PATH}\`.`,
    "",
    `#### \`${REPO_REVIEW_FILE_PATH}\``,
    reviewPart,
    "",
    `#### \`${REPO_REVIEW_RULES_PATH}\``,
    rulesPart,
  ].join("\n");
}

export interface ReviewDiffContext {
  diffStat?: string;
  diff?: string;
  excludedDiffFiles?: string[];
  previous?: ReviewPromptPrevious;
  resolutions?: PromptResolution[];
  conflictCheck?: boolean;
}

/**
 * Reads what the reviewer is given up front. With an earlier completed review whose commit is a plain
 * ancestor of HEAD, that is the earlier findings and the changes since. A rebase or a merge in between
 * (the changes since would then include other people's work) falls back to the whole task diff.
 * Common lockfiles and minified assets remain in `--stat` but are excluded from the 120k preloaded diff
 * budget so a single lockfile update never drops the rest of the diff.
 */
export async function gatherReviewDiffContext(
  folder: string,
  baseRef: string,
  previous: Pick<TaskReviewRun, "commitSha" | "verdict" | "findings"> | undefined,
  git: GitRunner = runGit,
  /** What `readChangesSinceReview` found between `previous` and HEAD, when merges of the base lie
   *  between them and the caller has decided to review only what is new. */
  since?: ChangesSinceReview | null,
): Promise<ReviewDiffContext> {
  const out = async (args: string[]): Promise<string | null> => {
    const res = await git(args, folder, 60_000).catch(() => null);
    return res && res.code === 0 ? res.stdout : null;
  };
  const clip = (text: string | null, max: number): string | undefined =>
    text && text.trim() && text.length <= max ? text.replaceAll("\0", "\uFFFD") : undefined;
  const listExcluded = async (rangeArgs: string[]): Promise<string[]> => {
    const names = await out(["diff", "--name-only", "-z", ...rangeArgs]);
    if (!names) return [];
    return names
      .split("\0")
      .filter((name) => isReviewDiffNoiseFile(name))
      .map((name) => printablePath(name.trim()));
  };

  if (previous && since && (since.resolutions.length > 0 || since.commitRanges.length > 0)) {
    // The task's own commits, one run at a time: a diff across a merge would show the base's work as
    // if the task had written it. A run that cannot be read sends the whole review back to the task diff.
    const parts = await Promise.all(since.commitRanges.map(async (range) => {
      const [stat, rawDiff, excluded] = await Promise.all([
        out(["diff", "--stat", range.from, range.to]),
        out([...TRUE_DIFF, range.from, range.to, ...DIFF_PATHS]),
        listExcluded([range.from, range.to]),
      ]);
      return stat === null || rawDiff === null ? null : { stat, rawDiff, excluded };
    }));
    if (parts.every((part) => part !== null)) {
      const read = parts as { stat: string; rawDiff: string; excluded: string[] }[];
      const excludedDiffFiles = [...new Set(read.flatMap((part) => part.excluded))];
      const resolutions = await Promise.all(since.resolutions.map((item) => readResolutionSides(folder, item, git)));
      return {
        previous: {
          commitSha: previous.commitSha,
          verdict: previous.verdict,
          findings: previous.findings,
          diffStat: read.map((part) => part.stat.trimEnd()).filter(Boolean).join("\n").slice(0, MAX_PROMPT_STAT_CHARS),
          diff: clip(read.map((part) => part.rawDiff).join(""), MAX_PROMPT_DIFF_CHARS),
          ...(excludedDiffFiles.length > 0 ? { excludedDiffFiles } : {}),
          ranges: since.commitRanges,
        },
        ...(resolutions.length > 0 ? { resolutions } : {}),
        ...(since.commitRanges.length === 0 ? { conflictCheck: true } : {}),
      };
    }
  } else if (previous) {
    const prev = previous.commitSha;
    const ancestor = await git(["merge-base", "--is-ancestor", prev, "HEAD"], folder, 15_000).catch(() => null);
    const ahead = ancestor?.code === 0 ? Number((await out(["rev-list", "--count", `${prev}..HEAD`]))?.trim()) : 0;
    const merges = ahead > 0 ? Number((await out(["rev-list", "--count", "--merges", `${prev}..HEAD`]))?.trim()) : NaN;
    if (ahead > 0 && merges === 0) {
      const stat = await out(["diff", "--stat", prev, "HEAD"]);
      if (stat && stat.trim()) {
        const [rawDiff, excludedDiffFiles] = await Promise.all([
          out([...TRUE_DIFF, prev, "HEAD", ...DIFF_PATHS]),
          listExcluded([prev, "HEAD"]),
        ]);
        return {
          previous: {
            commitSha: prev,
            verdict: previous.verdict,
            findings: previous.findings,
            diffStat: stat.slice(0, MAX_PROMPT_STAT_CHARS),
            diff: clip(rawDiff, MAX_PROMPT_DIFF_CHARS),
            ...(excludedDiffFiles.length > 0 ? { excludedDiffFiles } : {}),
          },
        };
      }
    }
  }
  const context: ReviewDiffContext = {};
  const stat = await out(["diff", "--stat", `${baseRef}...HEAD`]);
  if (stat && stat.trim()) {
    context.diffStat = stat.slice(0, MAX_PROMPT_STAT_CHARS);
    const [rawDiff, excludedDiffFiles] = await Promise.all([
      out([...TRUE_DIFF, `${baseRef}...HEAD`, ...DIFF_PATHS]),
      listExcluded([`${baseRef}...HEAD`]),
    ]);
    const diff = clip(rawDiff, MAX_PROMPT_DIFF_CHARS);
    if (diff) context.diff = diff;
    if (excludedDiffFiles.length > 0) context.excludedDiffFiles = excludedDiffFiles;
  }
  return context;
}

export interface TamperDiffReadResult {
  readonly diff: string;
  readonly truncated: boolean;
  readonly failed: boolean;
}

/**
 * Reads the full `${baseRef}...HEAD` diff (zero context lines, excluding lockfiles/minified assets,
 * bounded to `maxChars`) for `detectTestTampering`, so added skip/suppression directives are never
 * missed on large or incremental reviews. Reports `truncated` or `failed` so callers never fail open
 * silently when the diff exceeds the scan bound or git cannot read it.
 */
export async function readFullDiffForTamperCheck(
  folder: string,
  baseRef: string,
  git: GitRunner = runGit,
  maxChars: number = MAX_TAMPER_DIFF_CHARS,
): Promise<TamperDiffReadResult> {
  const res = await git(
    [...TRUE_DIFF, "--unified=0", `${baseRef}...HEAD`, ...DIFF_PATHS],
    folder,
    60_000,
  ).catch(() => null);
  if (!res) {
    return { diff: "", truncated: false, failed: true };
  }
  if (res.code !== 0) {
    if (res.stdout && res.stdout.includes("diff --git ")) {
      const diff = res.stdout.length > maxChars ? res.stdout.slice(0, maxChars) : res.stdout;
      return { diff, truncated: true, failed: false };
    }
    return { diff: "", truncated: false, failed: true };
  }
  if (res.stdout.length > maxChars) {
    return { diff: res.stdout.slice(0, maxChars), truncated: true, failed: false };
  }
  return { diff: res.stdout, truncated: false, failed: false };
}

export interface ReviewFollowUpPromptOptions {
  readonly run: TaskReviewRun;
  readonly baseRef: string;
  readonly branch: string;
  readonly title: string;
  readonly userText: string;
  readonly resumedSession: boolean;
  readonly staleHeadSha?: string | null | undefined;
}

/**
 * Builds the read-only follow-up steering prompt. When resuming an existing CLI session, keeps
 * the prompt concise; when starting fresh (no CLI session id or resume fallback), includes a
 * compact summary of the prior review verdict, findings, and recent follow-up exchanges.
 */
export function buildReviewFollowUpPrompt(opts: ReviewFollowUpPromptOptions): string {
  const sections: string[] = [
    "[Meridian Review Follow-Up]",
    "You are continuing a read-only code review. Answer in text without entering plan mode or requesting plan approval. NEVER modify tracked files, create untracked files inside the repository, commit, or push.",
    `There is no shell and nothing can be run. ${LOOK_ONLY_RULE}`,
  ];

  if (opts.staleHeadSha && opts.staleHeadSha !== opts.run.commitSha) {
    sections.push(
      `Note: This review was originally run on commit \`${opts.run.commitSha.slice(0, 7)}\`, and the worktree HEAD is now at \`${opts.staleHeadSha.slice(0, 7)}\`.`,
    );
  }

  if (!opts.resumedSession) {
    sections.push(
      "",
      `Task: "${opts.title}" on branch \`${opts.branch}\` against \`${opts.baseRef}\` (commit \`${opts.run.commitSha.slice(0, 7)}\`).`,
      `Prior verdict: ${opts.run.verdict ?? "comment"}`,
    );
    if (opts.run.summary.trim()) {
      sections.push(`Prior summary: ${opts.run.summary.trim().slice(0, 2000)}`);
    }
    if (opts.run.findings.length > 0) {
      sections.push("", "Prior findings:");
      opts.run.findings.slice(0, 20).forEach((f, idx) => {
        const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
        sections.push(`${idx + 1}. [${f.severity}]${loc} ${f.title}: ${findingDetail(f).slice(0, 400)}`);
      });
    }
    const priorDialogue = opts.run.messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-7, -1); // exclude the newly appended user message at the tail
    if (priorDialogue.length > 0) {
      sections.push("", "Recent review conversation:");
      for (const m of priorDialogue) {
        const label = m.role === "user" ? "User" : "Reviewer";
        sections.push(`${label}: ${m.text.slice(0, 1200)}`);
      }
    }
  }

  sections.push(
    "",
    "### User Follow-Up",
    opts.userText.trim(),
    "",
    "Answer the user's question directly and concisely (inspecting files/diff read-only as needed).",
    "This is a question only. Do not run a new review, revise the recorded decision, or emit a meridian-review block.",
  );

  return sections.join("\n");
}

/** Failures that are not an account's, and that another model may not have: a busy or unreachable
 *  provider, a CLI that would not start or went away, a model that is not offered. An account's own
 *  failures are recognised by the shared classifier (`account-failure.ts`). */
const FALLBACK_ERROR_PATTERN =
  /quota|rate.?limit|too many requests|\b429\b|resource package|overloaded|\b529\b|\b503\b|enoent|failed to start|could not start|could not spawn|spawn .* (?:enoent|eacces|eperm)|connection closed|closed its connection|process exited|exited with code|was stopped by|could not be started|cli .* refused|model.*not.*(found|available|supported)/i;

const NO_ANSWER = "The review gave no answer: ";

/** Why a review that wrote nothing has failed. A reviewer that is refused something can end its turn there,
 *  and what it asked for is the reason a person can act on. */
function noAnswerError(refused: readonly string[]): string {
  const asked = refused.at(-1);
  return `${NO_ANSWER}${asked
    ? `the reviewer asked for something a review may not do (${asked}) and stopped when it was refused.`
    : "the reviewer ended its turn without writing anything."}`;
}

/** Returns true when another model may succeed where this review failed: no account was left for the
 *  reviewer's model (the same model is tried on each available account first), the provider or its CLI
 *  could not be reached or started, or the reviewer gave no answer. */
export function isFallbackEligibleReviewError(error: string | null | undefined): boolean {
  if (!error || !error.trim()) return false;
  return error.startsWith(NO_ANSWER) || isAccountFailureText(error) || FALLBACK_ERROR_PATTERN.test(error);
}

/** Formats a completed `TaskReviewRun` as a clean GitHub PR Markdown comment. */
export function formatReviewPrComment(run: TaskReviewRun): string {
  const metaParts = [
    `**Reviewer:** \`${run.model}\``,
    `**Commit:** \`${run.commitSha.slice(0, 7)}\``,
  ];
  if (run.riskLevel) {
    const riskLabel = run.riskLevel === "high" ? "High" : run.riskLevel === "medium" ? "Medium" : "Low";
    metaParts.push(`**Risk:** ${riskLabel}`);
  }
  const lines: string[] = [
    `## Automated PR Review — ${verdictLabel(run.verdict)}`,
    "",
    metaParts.join(" · "),
  ];
  if (run.kind === "conflict_check" && run.incrementalFrom) {
    lines.push("", `_Conflict check: reviewed only how the merges since the approval at \`${run.incrementalFrom.slice(0, 7)}\` were resolved._`);
  } else if (run.incrementalFrom) {
    lines.push("", `_Re-review: checked the earlier findings and the changes since \`${run.incrementalFrom.slice(0, 7)}\`._`);
  }

  if (run.summary.trim()) {
    lines.push("", run.summary.trim());
  }

  if (run.tamperWarnings && run.tamperWarnings.length > 0) {
    lines.push("", "### Test & Gate Integrity Warnings");
    for (const warning of run.tamperWarnings) {
      lines.push(`- ${warning}`);
    }
  }

  if (run.changeGroups && run.changeGroups.length > 0) {
    lines.push("", "### What changed");
    for (const group of run.changeGroups) {
      const filesSuffix = group.files && group.files.length > 0
        ? ` (${group.files.map((f) => `\`${f}\``).join(", ")})`
        : "";
      const title = group.title.trim();
      const summary = group.summary.trim();
      if (summary && summary !== title) {
        lines.push(`- **${title}:** ${summary}${filesSuffix}`);
      } else {
        lines.push(`- **${title}**${filesSuffix}`);
      }
    }
  }

  if (run.uiVerified !== undefined || (run.uiChecks && run.uiChecks.length > 0)) {
    lines.push("", "### Live UI Verification");
    if (run.uiVerified !== undefined) {
      lines.push(`- Status: ${run.uiVerified ? "Passed" : "Failed"}`);
    }
    if (run.uiVerifyMode) {
      lines.push(`- Browser mode: ${run.uiVerifyMode === "headless" ? "Headless" : "Visible"}`);
    }
    if (run.uiChecks && run.uiChecks.length > 0) {
      for (const check of run.uiChecks) {
        lines.push(`- ${check}`);
      }
    }
  }

  if (run.findings.length > 0) {
    lines.push("", `### Findings (${run.findings.length})`, "");
    run.findings.forEach((finding, idx) => {
      const loc = finding.file
        ? ` (\`${finding.file}${finding.line ? `:${finding.line}` : ""}\`)`
        : "";
      lines.push(`${idx + 1}. **[${finding.severity.toUpperCase()}]**${loc} **${finding.title}**`);
      if (finding.detail.trim() && finding.detail.trim() !== finding.title.trim()) {
        const indented = finding.detail.trim()
          .split(/\r?\n/)
          .map((line) => (line.length > 0 ? `   ${line}` : ""))
          .join("\n");
        lines.push(indented);
      }
      if (finding.suggestedFix) lines.push(`   Suggested fix: ${finding.suggestedFix}`);
    });
  } else if (run.verdict === "approve") {
    lines.push("", "_No issues found._");
  }

  const note = run.changedDuring ? reviewChangedDuringSentence(run.changedDuring, run.commitSha) : run.dirtyWarning;
  if (note) lines.push("", `> Note: ${note}`);

  // The whole comment at once: text from one part can change how the next is read.
  return neutralizeGitHubText(lines.join("\n"));
}

function collectScreenshots(dir: string): TaskReviewScreenshot[] {
  const screenshots: TaskReviewScreenshot[] = [];
  let totalBytes = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return screenshots;
  }
  for (const name of entries) {
    if (screenshots.length >= MAX_SCREENSHOTS) break;
    const ext = extname(name).toLowerCase();
    const mediaType = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : null;
    if (!mediaType) continue;
    const full = join(dir, name);
    try {
      const info = statSync(full);
      if (!info.isFile() || info.size === 0) continue;
      if (totalBytes + info.size > MAX_SCREENSHOT_BYTES) continue;
      const bytes = readFileSync(full);
      totalBytes += bytes.length;
      screenshots.push({
        name,
        mediaType,
        base64: bytes.toString("base64"),
      });
    } catch {
      // Skip unreadable screenshot files cleanly.
    }
  }
  return screenshots;
}

export interface TaskReviewInfo {
  readonly root: string;
  readonly folder: string;
  readonly branch: string;
  readonly base?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly title: string;
  readonly model: string;
  readonly lastCommitModel?: string | undefined;
  readonly pr?: TaskPullRequest | null | undefined;
  readonly landed: boolean;
  readonly running: boolean;
  /** When the task's latest turn started or, once it is over, ended. */
  readonly lastTurnAt?: string | null | undefined;
  /** Explicit per-task review lane override, when set. */
  readonly reviewLane?: TaskReviewLane | undefined;
  /** What the user asked for in the task, oldest first. Nothing Meridian wrote is a request (`KeptRequests`). */
  readonly requests?: readonly string[] | undefined;
  readonly originalRequestLost?: boolean | undefined;
  readonly laterRequestsDropped?: number | undefined;
  /** The task author's latest assistant reply, for context on decisions, main-branch changes, or deferrals. */
  readonly latestAssistantReply?: string | undefined;
  /** Live while connected, otherwise the retained transcript. Never part of a review snapshot. */
  readonly reviewMessages?: readonly ProjectChatMessage[];
  /** How the task's last turn ended, as its row records it. */
  readonly lastTurn?: TaskLastTurn | undefined;
  /** A turn a Bridge restart cut off is marked to be started again by itself. */
  readonly resumePending?: boolean | undefined;
}

type CoderEvidence = Pick<TaskReviewRun, "coderReply" | "coderReplyStatus">;

/** The message that handed a round back to the task, or null when none can be tied to it. Older Bridges
 * could stamp the preceding user ID, so even a stored link needs independent evidence from the prompt. */
function handoffPrompt(task: TaskReviewInfo, run: TaskReviewRun, history: readonly TaskReviewRun[]): { message: ProjectChatMessage; index: number } | null {
  const messages = task.reviewMessages ?? [];
  const header = reviewSendBackHeader(run);
  const prompts = messages.flatMap((message, index) => {
    if (message.role !== "user") return [];
    const line = sentReviewHeader(message.text);
    return line ? [{ message, index, line }] : [];
  });
  const candidates = prompts.filter((p) => p.line === header);
  const linked = candidates.find((p) => p.message.id === run.sentBackMessageId && p.message.reviewId === run.id);
  const match = linked ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!match) return null;
  const { message: prompt, index } = match;
  if (prompt.reviewId && prompt.reviewId !== run.id) return null;
  if (!prompt.reviewId) {
    // A short SHA can repeat across re-reviews. Check the retained round order too:
    // an old prompt pasted after a newer handoff cannot establish a legacy link.
    const position = history.findIndex((r) => r.id === run.id);
    for (const [i, other] of history.entries()) {
      if (!other.sentBackAt || other.id === run.id) continue;
      const otherHeader = reviewSendBackHeader(other);
      if (otherHeader === header || prompts.some((p) => p.line === otherHeader &&
          (i > position ? p.index > index : p.index < index))) return null;
    }
  }
  return { message: prompt, index };
}

/** Match one sent round, never the latest assistant text. */
function replyToHandoff(task: TaskReviewInfo, run: TaskReviewRun | undefined, history: readonly TaskReviewRun[]): CoderEvidence {
  const unavailable = { coderReplyStatus: "unavailable" } as const;
  const unanswered = { coderReplyStatus: "unanswered" } as const;
  if (!run?.sentBackAt || run.status !== "completed" || !run.commitSha) return unavailable;
  const messages = task.reviewMessages ?? [];
  const match = handoffPrompt(task, run, history);
  if (!match) return unavailable;
  const { message: prompt, index } = match;
  if (prompt.status === "refused" || prompt.status === "steered") return unavailable;
  if (task.running || (prompt.status && prompt.status !== "completed") || (prompt.reviewId && !prompt.status)) return unanswered;
  let reply = "";
  for (const message of messages.slice(index + 1)) {
    if (message.role === "user") break;
    if (message.role === "notice" && message.status === "interrupted") return unanswered;
    if (message.role === "tool") {
      // A progress note before a tool call is not a final result.
      reply = "";
      if (["running", "pending", "interrupted"].includes(message.status ?? "")) return unanswered;
    }
    if (message.role === "assistant" && message.text.trim()) {
      reply = !message.status || message.status === "completed" ? message.text.trim() : "";
    }
  }
  return reply ? { coderReply: reply.slice(0, MAX_LATEST_ASSISTANT_REPLY_CHARS), coderReplyStatus: "answered" } : unanswered;
}

function oneLineCause(text: string | undefined): string | undefined {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  return line ? line.slice(0, 300) : undefined;
}

/**
 * How the hand-off of a sent round stands (`TaskSendBackStanding`). Recorded facts only: the message the
 * Bridge itself stamped on the round, the status that message's turn left on it, how the task's last turn
 * ended, and whether a turn is running or about to be resumed. So it reads the same after a Bridge
 * restart, and for a task that was saved in this state before the standing existed.
 */
export function sendBackStanding(task: TaskReviewInfo, run: TaskReviewRun | undefined, history: readonly TaskReviewRun[]): TaskSendBackStanding | undefined {
  if (!run?.sentBackAt || run.status !== "completed") return undefined;
  const at = run.sentBackAt;
  if (task.running || task.resumePending) return { state: "working", at };
  if (replyToHandoff(task, run, history).coderReply) return { state: "answered", at };
  const match = run.commitSha ? handoffPrompt(task, run, history) : null;
  // Only the message this round is linked to says how its own turn ended.
  const prompt = match && match.message.id === run.sentBackMessageId && match.message.reviewId === run.id ? match.message : null;
  const lastTurn = task.lastTurn;
  // `interrupted`: the turn ended failed, stopped or cut short. `pending`: the turn never reached its end
  // (the Bridge was killed under it) and nothing is resuming it.
  const cutOff = prompt?.status === "pending";
  if (!prompt || (prompt.status !== "interrupted" && !cutOff)) return { state: "idle", at };
  // A turn that finished since (the person wrote again, or a restart resumed the work) is the task's answer,
  // whatever it said: that is no longer a hand-off nobody worked on.
  const recordedSince = Boolean(lastTurn && Date.parse(lastTurn.at) >= Date.parse(at));
  if (lastTurn?.outcome === "finished" && (!cutOff || recordedSince)) return { state: "idle", at };
  const how = !cutOff && lastTurn?.outcome === "stopped" ? "stopped" as const : "failed" as const;
  if (how === "stopped") return { state: "stopped", at, how };
  let cause = cutOff && !recordedSince ? "Meridian restarted while the task was working" : oneLineCause(lastTurn?.usageLimit ?? lastTurn?.failure);
  if (!cause && !cutOff) {
    // A task saved before the reason was recorded: when all the turn produced is one reply, that reply is
    // what its tool answered instead of working. It is quoted, never interpreted.
    const after = (task.reviewMessages ?? []).slice(match!.index + 1);
    const said = after.filter((message) => message.role === "assistant" && message.text.trim());
    if (said.length === 1 && !after.some((message) => message.role === "tool" || message.role === "user")) {
      cause = oneLineCause(`its tool answered “${said[0]!.text.trim().replace(/[.!?\s]+$/, "")}”`);
    }
  }
  return { state: "stopped", at, how, ...(cause ? { cause } : {}) };
}

/** Only the immediately preceding completed review could have prompted these changes.
 * Freeze evidence on new runs. Reconstruct unverified old excerpts on read only. */
function withCoderEvidence(task: TaskReviewInfo, run: TaskReviewRun, history: readonly TaskReviewRun[]): TaskReviewRun {
  if (run.coderReplyStatus) return run;
  // At start the new run is not in history yet, so all retained entries are older.
  const older = history.slice(history.findIndex((r) => r.id === run.id) + 1);
  const previous = older.find((r) => r.status === "completed");
  const { coderReply: _unverified, ...rest } = run;
  if (!previous?.sentBackAt || previous.commitSha === run.commitSha ||
      (previous.round && run.round && previous.round >= run.round) ||
      Date.parse(previous.sentBackAt) > Date.parse(run.startedAt)) {
    return { ...rest, coderReplyStatus: "unavailable" };
  }
  return { ...rest, ...replyToHandoff(task, previous, history) };
}

function reviewLane(settings: ProjectSettings | undefined, task: TaskReviewInfo) {
  return task.reviewLane ?? (settings?.reviewLane === "auto" ? undefined : settings?.reviewLane);
}

function reviewInstructions(global: string, project: ProjectSettings | undefined) {
  const instructions = project?.reviewInstructions;
  if (!instructions) return global;
  return instructions.mode === "override" ? instructions.text : [global.trim(), instructions.text.trim()].filter(Boolean).join("\n\n");
}

/** How many reviews, answers to questions about one included, may run at one time. */
export const MAX_ACTIVE_REVIEWS = 8;

export interface TaskReviewRunnerDeps {
  /** How many reviews may run at once before another is refused (default `MAX_ACTIVE_REVIEWS`). */
  readonly maxActiveReviews?: number | undefined;
  /** Loads a local model before a reviewer's turn on it. Absent: no model is treated as local. */
  readonly localTurnGate?: LocalTurnGate | undefined;
  readonly projectSettings?: (key: string) => Promise<ProjectSettings>;
  readonly getTask: (projectKey: string, sessionId: string) => TaskReviewInfo | null;
  readonly getAvailableModels: () => Promise<ProjectChatModel[]>;
  /** False when the person wants this tool to ask first (Settings → Permissions). */
  readonly autoApproves?: ((provider: ChatProvider) => boolean) | undefined;
  /** `account` names the account a reviewer was just moved to; absent, the one selected for all of Meridian. */
  readonly resolveAccountEnv: (
    provider: ChatProvider,
    cwd: string,
    account?: AccountId,
  ) => Promise<{ env: NodeJS.ProcessEnv; accountId: AccountId | undefined }>;
  /** An account could not serve the reviewer: records it and names the next available account, if any.
   *  Null (or absent) when the provider's account is not Meridian's to change. */
  readonly accountRollover?: ((
    provider: ChatProvider, accountId: AccountId | undefined, failure: AccountFailure, tried: Set<AccountId>,
  ) => Promise<{ next: AccountId | null; notice: string } | null>) | undefined;
  /** A reviewer's request succeeded on this account, begun at `since`. */
  readonly accountServed?: ((accountId: AccountId | undefined, since: number) => Promise<void>) | undefined;
  readonly spawnCli?: ChatSpawnFn | undefined;
  readonly git?: GitRunner | undefined;
  readonly gh?: GitRunner | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onIdle?: (() => void) | undefined;
  /** Called before a review or follow-up touches the worktree (e.g. waits for any in-flight build-cache prune). */
  readonly beforeStart?: ((projectKey: string, sessionId: string) => Promise<void>) | undefined;
  /** The last look before a new review round (not a question to a reviewer): throws to refuse it. */
  readonly beforeReview?: ((projectKey: string, sessionId: string) => Promise<void>) | undefined;
  readonly onFollowUpMessages?: (project: string, session: string, messages: ProjectChatMessage[]) => Promise<void>;
  /** Called when a review or follow-up finishes so idle build-cache pruning can be scheduled. */
  readonly onReviewFinished?: ((projectKey: string, sessionId: string) => void) | undefined;
  /** Called whenever any task's review history is written or deleted so shared session-list reads refresh. */
  readonly onReviewChanged?: ((projectKey?: string) => void) | undefined;
  /** Optional hard timeout per review / follow-up run in ms (defaults to `DEFAULT_REVIEW_TIMEOUT_MS`). */
  readonly reviewTimeoutMs?: number | undefined;
  /** Counts each reviewer's CLI as Meridian's own, and holds a new one while that CLI updates. */
  readonly cliUse?: CliUseRegistry | undefined;
  /** The work Meridian itself has started in a task's copy. Asked before and after a review, so a change
   *  to the copy meanwhile is known to be the task's as a fact, not guessed from file names or times.
   *  Absent: nothing is known to have been at work. */
  readonly workInCopy?: ((projectKey: string, sessionId: string) => CopyWork | null) | undefined;
}

interface ActiveReview {
  readonly folder: string;
  queuedMs: number;
  readonly run: TaskReviewRun;
  readonly replies: Map<string, { id: string; raw: string; synthetic?: boolean | undefined }>;
  readonly tools: Map<string, ProjectChatMessage>;
  /** When each tool row was first seen, for the duration its row records. */
  readonly toolStarts: WeakMap<ProjectChatMessage, number>;
  readonly children: Set<ChildProcessWithoutNullStreams>;
  /** What the reviewer asked for and was refused, as its CLI titled each request. */
  readonly refused: string[];
  /** Something the reviewer wrote could not be kept. A decision read from the rest could be one it took back. */
  wordsDropped?: boolean;
  driver: ChatDriver | null;
  cancelEscalationTimer: ReturnType<typeof setTimeout> | null;
  canceling: boolean;
  timedOut: boolean;
  done: Promise<void>;
  /** Ends this review's wait for a CLI that is being updated. */
  holdAbort?: AbortController | undefined;
}

/** The newest finished review a re-review can build on. A conflict check that ended without a decision
 *  said nothing about the task, so the review before it still stands as the last word. */
function lastDecidedReview(history: readonly TaskReviewRun[]): TaskReviewRun | undefined {
  // Nor is a review whose copy changed under it something to build on: it may have read newer files than
  // the commit it names, so no conflict check or re-review of "what changed since" starts from it.
  return history.find((entry) => entry.status === "completed" && !entry.changedDuring &&
    !(entry.kind === "conflict_check" && (!entry.verdict || entry.verdict === "comment")));
}

/** Where a reviewing CLI keeps the long answers of the look-only tools, when it keeps them in a home of
 *  Meridian's: Antigravity only. */
function lookHomeOf(provider: ChatProvider, env: NodeJS.ProcessEnv): string | null {
  if (provider !== "antigravity") return null;
  try { return antigravityLookHome(env); } catch { return null; }
}

function taskKey(projectKey: string, sessionId: string): string {
  return `${projectKey}\u0000${sessionId}`;
}

/** Deterministic, filesystem-safe, collision-free filename for a task's review history JSON file. */
export function reviewFileName(key: string): string {
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
  const safePrefix = key
    .replace(/\u0000/g, "__")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 64) || "task";
  return `${safePrefix}-${hash}.json`;
}

function normalizeReviewRuns(raw: unknown): { runs: TaskReviewRun[]; recovered: boolean } {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { runs?: unknown }).runs))
      ? (raw as { runs: unknown[] }).runs
      : null;
  if (!list) return { runs: [], recovered: false };
  const runs: TaskReviewRun[] = [];
  let recovered = false;
  for (const item of list.slice(0, MAX_HISTORY_PER_TASK)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const run = item as TaskReviewRun;
    if (typeof run.id !== "string" || typeof run.commitSha !== "string" || typeof run.model !== "string") continue;
    const normalized: TaskReviewRun = {
      ...run,
      summary: typeof run.summary === "string" ? run.summary : "",
      ...(!Array.isArray(run.findings) ? { verdict: null, error: "Review findings unavailable." } : {}),
      findings: Array.isArray(run.findings) ? run.findings : [],
      screenshots: Array.isArray(run.screenshots) ? run.screenshots : [],
      messages: Array.isArray(run.messages) ? run.messages : [],
    };
    if (normalized.kind !== undefined && normalized.kind !== "conflict_check") delete normalized.kind;
    if (normalized.changedDuring !== undefined && normalized.changedDuring !== "task" && normalized.changedDuring !== "files") delete normalized.changedDuring;
    // Notes saved in the old words. Files that were loose before a review were called the reviewer's, and a
    // blame was written twice: the copy in the note goes, the one in `error` is what `recoverOldBlame` reads.
    const left = /^Reviewer left uncommitted changes in the worktree \((.*)\)\.$/s.exec(normalized.dirtyWarning ?? "");
    // Each was a line of `git status`: two letters of state, then the path.
    if (left) normalized.dirtyWarning = looseFilesSentence(left[1]!.split(", ").map((line) => (line === "…" ? line : line.slice(3))), normalized.commitSha);
    else if (normalized.dirtyWarning?.startsWith(OLD_REVIEWER_BLAME)) delete normalized.dirtyWarning;
    recoverReviewResult(normalized);
    if (normalized.followUpRunning) {
      recovered = true;
      delete normalized.followUpRunning;
      normalized.error = "Follow-up interrupted by Bridge restart.";
    }
    if (normalized.status === "running") {
      recovered = true;
      if (normalized.verdict !== null) {
        normalized.status = "completed";
        normalized.finishedAt = normalized.finishedAt ?? new Date().toISOString();
        normalized.error = normalized.error || "Follow-up interrupted by Bridge restart.";
      } else {
        normalized.status = "failed";
        normalized.finishedAt = normalized.finishedAt ?? new Date().toISOString();
        normalized.error = normalized.error || "Interrupted by Bridge restart.";
      }
    }
    runs.push(normalized);
  }
  return { runs, recovered };
}

interface CachedReviewSummary {
  readonly revision?: number;
  readonly id: string;
  readonly commitSha: string;
  readonly sameCommitRereview: boolean;
  readonly verifiedHeadSha?: string | undefined;
  readonly diffHash?: string | undefined;
  readonly model: string;
  readonly status: TaskReviewRun["status"];
  readonly verdict: TaskReviewVerdict | null;
  readonly blockerCount: number;
  readonly warningCount: number;
  readonly nitCount: number;
  readonly recommendation?: ReviewerRecommendation | undefined;
  readonly round: number;
  readonly kind?: TaskReviewKind | undefined;
  readonly changedDuring?: "task" | "files" | undefined;
  readonly finishedAt: string | null;
  readonly sentBackAt?: string | undefined;
  readonly sentBackCommit?: string | undefined;
}

interface SummarySidecarEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly summary: CachedReviewSummary | null;
}

const VALID_SETTLED_STATUSES = new Set<TaskReviewRun["status"]>(["completed", "failed", "canceled"]);

function canCacheInSidecar(runs: readonly TaskReviewRun[]): boolean {
  const latest = runs[0];
  return !latest || (latest.status !== "running" && !latest.followUpRunning);
}

function parseSidecarSummary(raw: unknown): CachedReviewSummary | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id || typeof r.commitSha !== "string" || typeof r.model !== "string") return undefined;
  if (typeof r.sameCommitRereview !== "boolean") return undefined;
  if (typeof r.status !== "string" || !VALID_SETTLED_STATUSES.has(r.status as TaskReviewRun["status"])) return undefined;
  const status = r.status as TaskReviewRun["status"];
  if (r.verdict !== null && (typeof r.verdict !== "string" || !VALID_VERDICTS.has(r.verdict as TaskReviewVerdict))) return undefined;
  const verdict = r.verdict as TaskReviewVerdict | null;
  if (typeof r.blockerCount !== "number" || !Number.isSafeInteger(r.blockerCount) || r.blockerCount < 0) return undefined;
  if (typeof r.warningCount !== "number" || !Number.isSafeInteger(r.warningCount) || r.warningCount < 0) return undefined;
  if (typeof r.nitCount !== "number" || !Number.isSafeInteger(r.nitCount) || r.nitCount < 0) return undefined;
  if (typeof r.round !== "number" || !Number.isSafeInteger(r.round) || r.round <= 0) return undefined;
  if (r.finishedAt !== null && typeof r.finishedAt !== "string") return undefined;
  if (r.revision !== undefined && (typeof r.revision !== "number" || !Number.isSafeInteger(r.revision))) return undefined;
  if (r.verifiedHeadSha !== undefined && typeof r.verifiedHeadSha !== "string") return undefined;
  if (r.diffHash !== undefined && typeof r.diffHash !== "string") return undefined;
  if (r.kind !== undefined && r.kind !== "conflict_check") return undefined;
  if (r.changedDuring !== undefined && r.changedDuring !== "task" && r.changedDuring !== "files") return undefined;
  if (r.sentBackAt !== undefined && typeof r.sentBackAt !== "string") return undefined;
  if (r.sentBackCommit !== undefined && typeof r.sentBackCommit !== "string") return undefined;
  const stored = status === "completed" ? normalizeReviewerRecommendation(r.recommendation) : null;
  const recommendation = stored && reviewerRecommendationAllowed(stored.action, {
    verdict, blockerCount: r.blockerCount, warningCount: r.warningCount,
  }) ? stored : null;
  return {
    id: r.id,
    ...(r.revision !== undefined ? { revision: r.revision } : {}),
    commitSha: r.commitSha,
    sameCommitRereview: r.sameCommitRereview,
    ...(r.verifiedHeadSha ? { verifiedHeadSha: r.verifiedHeadSha } : {}),
    ...(r.diffHash ? { diffHash: r.diffHash } : {}),
    model: r.model,
    status,
    verdict,
    blockerCount: r.blockerCount,
    warningCount: r.warningCount,
    nitCount: r.nitCount,
    ...(recommendation ? { recommendation } : {}),
    round: r.round,
    ...(r.kind ? { kind: r.kind } : {}),
    ...(r.changedDuring && status === "completed" ? { changedDuring: r.changedDuring } : {}),
    finishedAt: r.finishedAt,
    ...(r.sentBackAt ? { sentBackAt: r.sentBackAt } : {}),
    ...(r.sentBackCommit ? { sentBackCommit: r.sentBackCommit } : {}),
  };
}

function parseSidecarEntry(raw: unknown): SummarySidecarEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.mtimeMs !== "number" || !Number.isFinite(r.mtimeMs)) return undefined;
  if (typeof r.size !== "number" || !Number.isSafeInteger(r.size) || r.size < 0) return undefined;
  const summary = parseSidecarSummary(r.summary);
  if (summary === undefined) return undefined;
  return { mtimeMs: r.mtimeMs, size: r.size, summary };
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A task's runs, newest first, with this one in its place: where its earlier version was, or on top. */
function withRun(runs: TaskReviewRun[], run: TaskReviewRun): TaskReviewRun[] {
  return runs.some((entry) => entry.id === run.id)
    ? runs.map((entry) => (entry.id === run.id ? run : entry))
    : [run, ...runs].slice(0, MAX_HISTORY_PER_TASK);
}

function summarizeLatestRun(runs: readonly TaskReviewRun[]): CachedReviewSummary | null {
  const latest = runs[0] ?? null;
  if (!latest) return null;
  let blockerCount = 0;
  let warningCount = 0;
  let nitCount = 0;
  for (const finding of latest.findings) {
    if (finding.severity === "blocker") blockerCount += 1;
    else if (finding.severity === "warning") warningCount += 1;
    else nitCount += 1;
  }
  // A stored suggestion is checked again on every read: a file written by hand or by an older
  // build never puts an invalid or contradictory action on the task list.
  const prior = runs.slice(1).find((run) => run.status === "completed");
  const stored = latest.status === "completed" ? normalizeReviewerRecommendation(latest.recommendation) : null;
  const recommendation = stored && reviewerRecommendationAllowed(stored.action, {
    verdict: latest.verdict, blockerCount, warningCount,
  }) ? stored : null;
  return {
    id: latest.id,
    ...(latest.revision !== undefined ? { revision: latest.revision } : {}),
    commitSha: latest.commitSha,
    sameCommitRereview: Boolean(prior && (prior.commitSha === latest.commitSha || (prior.diffHash && prior.diffHash === latest.diffHash))),
    ...(latest.cleanMergeVerified && latest.verifiedHeadSha ? { verifiedHeadSha: latest.verifiedHeadSha } : {}),
    ...(latest.diffHash ? { diffHash: latest.diffHash } : {}),
    model: latest.model,
    status: latest.status,
    verdict: latest.verdict,
    blockerCount,
    warningCount,
    nitCount,
    ...(recommendation ? { recommendation } : {}),
    round: latest.round && latest.round > 0 ? latest.round : runs.length,
    ...(latest.kind ? { kind: latest.kind } : {}),
    ...(latest.changedDuring && latest.status === "completed" ? { changedDuring: latest.changedDuring } : {}),
    finishedAt: latest.finishedAt,
    ...(latest.sentBackAt ? { sentBackAt: latest.sentBackAt } : {}),
    ...(latest.sentBackCommit ? { sentBackCommit: latest.sentBackCommit } : {}),
  };
}

/** What a review reads from a task's copy before anything else: see `TaskReviewRunner.readGitState`. */
interface TaskGitState {
  headSha: string | null;
  base: ReviewBase | null;
  uiFilesTouched: boolean;
  commitCount: number;
  suggestedEffort: TaskReviewEffort;
  suggestedEffortReason: string | null;
  suggestedLane: TaskReviewLane;
  suggestedLaneReason: string | null;
}
const COMMIT_ID = /^[0-9a-f]{40,64}$/;
/** How long a kept read of a copy is used before git is asked again: the same limit, for the same reason, as
 *  the status read's (`KEPT_GIT_ANSWER_MAX_AGE_MS` in `project-chat.ts`). */
const KEPT_GIT_ANSWER_MAX_AGE_MS = 60_000;
/** How long a look at a task's reviews uses the unsaved ones as they are before it tries the file again. */
const UNSAVED_RETRY_MS = 5_000;

export class TaskReviewRunner {
  /** Bounded LRU cache of full per-task review histories (transcripts + screenshots). */
  private readonly historyCache = new Map<string, TaskReviewRun[]>();
  /** Runs, newest first, that are not in the task's file yet because it could not be read or written. Kept apart
   *  from `historyCache`, which stands for what is saved: the next read that works joins the two and saves them.
   *  `whole` says they are the task's whole history (only the write failed); `at` is the last attempt. */
  private readonly unsavedRuns = new Map<string, { runs: TaskReviewRun[]; whole: boolean; at: number }>();
  /** Lightweight LRU cache of latest-run summary metadata for session-list polling without keeping full transcripts/screenshots in RAM. */
  private readonly summaryCache = new Map<string, CachedReviewSummary | null>();
  /** Validated on-disk summary sidecar entries keyed by task key, matched against (mtimeMs, size) of each per-task file. */
  private readonly sidecarEntries = new Map<string, SummarySidecarEntry>();
  private sidecarLoaded = false;
  private sidecarLoadPromise: Promise<void> | null = null;
  private sidecarErrorLogged = false;
  private sidecarDirty = false;
  private sidecarSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private sidecarWriteQueue: Promise<void> = Promise.resolve();
  /** Monotonic per-key mutation counter so an in-flight async warm never overwrites a newer save or delete. */
  private readonly keyVersion = new Map<string, number>();
  /** In-flight per-key async warm promises, deduplicated across concurrent polls. */
  private readonly warmingKeys = new Map<string, Promise<void>>();
  /** Negative cache for unreadable/corrupt per-task files keyed by (mtimeMs, size) so polls do not re-read/re-parse on every tick. */
  private readonly readFailureCache = new Map<string, { mtimeMs: number; size: number; kind: "corrupt" | "io" }>();
  private readonly readErrorLogged = new Set<string>();
  private legacyMigrated = false;
  private readonly active = new Map<string, ActiveReview>();
  private readonly postingPr = new Set<string>();
  private readonly triedByCommit = new Map<string, Set<string>>();
  private readonly freshnessCache = new Map<string, { headSha: string; reviewId: string; stale: boolean; syncedWithBase: boolean; confirmed?: boolean }>();
  private readonly laneCache = new Map<string, { head: string; lane: TaskReviewLane }>();
  /** Whether what a review was shown is what its commit would merge, per task: see `comparisonHolds`. */
  private readonly comparisonCache = new Map<string, { reviewId: string; mergeBase: string; holds: boolean }>();
  /** The same for the commit a task is on, when clean merges of the base carried a review over to it. */
  private readonly headCache = new Map<string, { reviewId: string; headSha: string; mergeBase: string; holds: boolean }>();
  /** When the task list last held a review against `origin`. */
  private readonly comparedAt = new Map<string, { reviewId: string; at: number }>();
  private readonly bases = new ReviewBaseReader(() => this.deps.git ?? runGit);
  /** Per copy, what `readGitState` worked out for one HEAD commit against one base commit. It follows from
   *  those two commits alone, so it is worked out once for them and again the moment either changes; reads
   *  that arrive together share the one working-out. */
  private readonly gitStates = new Map<string, { stamp: string; at: number; state: Promise<TaskGitState> }>();
  private readonly streams = new Map<string, Set<ServerResponse>>();
  /** The open streams whose reader asked for snapshots in the short form. */
  private readonly lazyStreams = new WeakSet<ServerResponse>();
  private readonly spawnCli: ChatSpawnFn;
  private disposed = false;

  constructor(
    private readonly dataDir: string,
    private readonly settingsStore: ReviewSettingsStore,
    private readonly deps: TaskReviewRunnerDeps,
  ) {
    this.spawnCli = deps.spawnCli ?? defaultSpawnCli;
  }

  get activeRuns(): number {
    return this.active.size;
  }

  /** Refuses a review or a follow-up while as many run as may run at once. Automation never meets it: it
   *  starts no review of its own while `MAX_AUTOMATIC_REVIEWS` run. */
  private requireReviewSlot(): void {
    const limit = this.deps.maxActiveReviews ?? MAX_ACTIVE_REVIEWS;
    if (this.active.size >= limit) throw atCapacity(limit, "reviews");
  }

  private get reviewsDir(): string {
    return join(this.dataDir, REVIEWS_DIR_NAME);
  }

  private reviewPath(key: string): string {
    return join(this.reviewsDir, reviewFileName(key));
  }

  private get sidecarPath(): string {
    return join(this.dataDir, SUMMARY_SIDECAR_FILE);
  }

  private bumpKeyVersion(key: string): void {
    this.keyVersion.set(key, (this.keyVersion.get(key) ?? 0) + 1);
    this.deps.onReviewChanged?.(key.split("\u0000")[0]);
  }

  private setSidecarEntry(key: string, entry: SummarySidecarEntry): void {
    const prev = this.sidecarEntries.get(key);
    if (prev && prev.mtimeMs === entry.mtimeMs && prev.size === entry.size && isDeepStrictEqual(prev.summary, entry.summary)) {
      return;
    }
    this.sidecarEntries.delete(key);
    this.sidecarEntries.set(key, entry);
    while (this.sidecarEntries.size > MAX_PER_TASK_CACHE_ENTRIES) {
      const oldest = this.sidecarEntries.keys().next().value;
      if (oldest === undefined) break;
      this.sidecarEntries.delete(oldest);
    }
    this.sidecarDirty = true;
  }

  private deleteSidecarEntry(key: string): void {
    const removed = this.sidecarEntries.delete(key);
    if (removed || (!this.sidecarLoaded && existsSync(this.sidecarPath))) {
      this.sidecarDirty = true;
    }
  }

  private loadSidecarRaw(raw: string): void {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const obj = parsed as { version?: unknown; entries?: unknown };
    if (obj.version !== SUMMARY_SIDECAR_VERSION || !obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) return;
    for (const [key, value] of Object.entries(obj.entries as Record<string, unknown>)) {
      // Do not overwrite entries already written in memory during this process.
      if (this.sidecarEntries.has(key) || this.keyVersion.has(key)) continue;
      if (this.sidecarEntries.size >= MAX_PER_TASK_CACHE_ENTRIES) break;
      const entry = parseSidecarEntry(value);
      if (entry) this.sidecarEntries.set(key, entry);
    }
  }

  private ensureSidecarLoadedSync(): void {
    if (this.sidecarLoaded) return;
    this.sidecarLoaded = true;
    const filePath = this.sidecarPath;
    if (!existsSync(filePath)) return;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size > MAX_SUMMARY_SIDECAR_BYTES) return;
      this.loadSidecarRaw(readFileSync(filePath, "utf8"));
    } catch (error) {
      if (!this.sidecarErrorLogged) {
        this.sidecarErrorLogged = true;
        this.deps.log?.(`[review] ignoring unreadable summary sidecar ${SUMMARY_SIDECAR_FILE}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private ensureSidecarLoadedAsync(): Promise<void> {
    if (this.sidecarLoaded) return Promise.resolve();
    if (this.sidecarLoadPromise) return this.sidecarLoadPromise;
    const filePath = this.sidecarPath;
    this.sidecarLoadPromise = (async () => {
      try {
        const st = await stat(filePath);
        if (!st.isFile() || st.size > MAX_SUMMARY_SIDECAR_BYTES) return;
        const raw = await readFile(filePath, "utf8");
        this.loadSidecarRaw(raw);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        if (code !== "ENOENT" && !this.sidecarErrorLogged) {
          this.sidecarErrorLogged = true;
          this.deps.log?.(`[review] ignoring unreadable summary sidecar ${SUMMARY_SIDECAR_FILE}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        this.sidecarLoaded = true;
        this.sidecarLoadPromise = null;
      }
    })();
    return this.sidecarLoadPromise;
  }

  private scheduleSidecarSave(): void {
    if (this.disposed || !this.sidecarDirty || this.sidecarSaveTimer) return;
    this.sidecarSaveTimer = setTimeout(() => {
      this.sidecarSaveTimer = null;
      void this.flushSidecar();
    }, SUMMARY_SIDECAR_DEBOUNCE_MS);
    this.sidecarSaveTimer.unref();
  }

  private flushSidecar(): Promise<void> {
    if (this.sidecarSaveTimer) {
      clearTimeout(this.sidecarSaveTimer);
      this.sidecarSaveTimer = null;
    }
    this.sidecarWriteQueue = this.sidecarWriteQueue.then(async () => {
      if (!this.sidecarDirty || !existsSync(this.dataDir)) return;
      // Merge any existing on-disk sidecar entries first so an early single-task write or delete before
      // the first warmSummaries pass never drops the rest of the saved entries.
      if (!this.sidecarLoaded) await this.ensureSidecarLoadedAsync();
      if (!this.sidecarDirty || !existsSync(this.dataDir)) return;
      const snapshot = JSON.stringify({
        version: SUMMARY_SIDECAR_VERSION,
        entries: Object.fromEntries(this.sidecarEntries),
      });
      this.sidecarDirty = false;
      if (Buffer.byteLength(snapshot) > MAX_SUMMARY_SIDECAR_BYTES) return;
      const temp = join(this.dataDir, `.tmp-${SUMMARY_SIDECAR_FILE}-${randomUUID()}.tmp`);
      try {
        await replaceFileAtomic(this.sidecarPath, snapshot, { tmpPath: temp });
      } catch (error) {
        if (!this.disposed) {
          this.deps.log?.(`[review] failed to save summary sidecar ${SUMMARY_SIDECAR_FILE}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });
    return this.sidecarWriteQueue;
  }

  private getCachedHistory(key: string): TaskReviewRun[] | undefined {
    const cached = this.historyCache.get(key);
    if (!cached) return undefined;
    // Touch LRU order
    this.historyCache.delete(key);
    this.historyCache.set(key, cached);
    return cached;
  }

  private setCachedHistory(key: string, runs: TaskReviewRun[]): void {
    this.unsavedRuns.delete(key);
    this.historyCache.delete(key);
    this.historyCache.set(key, runs);
    while (this.historyCache.size > MAX_CACHED_TASK_HISTORIES) {
      const oldest = this.historyCache.keys().next().value;
      if (oldest === undefined) break;
      this.historyCache.delete(oldest);
    }
    this.setCachedSummary(key, summarizeLatestRun(runs));
  }

  private getCachedSummary(key: string): CachedReviewSummary | null | undefined {
    if (!this.summaryCache.has(key)) return undefined;
    const value = this.summaryCache.get(key) ?? null;
    this.summaryCache.delete(key);
    this.summaryCache.set(key, value);
    return value;
  }

  private setCachedSummary(key: string, summary: CachedReviewSummary | null): void {
    this.summaryCache.delete(key);
    this.summaryCache.set(key, summary);
    while (this.summaryCache.size > MAX_PER_TASK_CACHE_ENTRIES) {
      const oldest = this.summaryCache.keys().next().value;
      if (oldest === undefined) break;
      this.summaryCache.delete(oldest);
    }
  }

  private setReadFailure(key: string, entry: { mtimeMs: number; size: number; kind: "corrupt" | "io" }): void {
    this.readFailureCache.delete(key);
    this.readFailureCache.set(key, entry);
    while (this.readFailureCache.size > MAX_PER_TASK_CACHE_ENTRIES) {
      const oldest = this.readFailureCache.keys().next().value;
      if (oldest === undefined) break;
      this.readFailureCache.delete(oldest);
    }
  }

  private parseReviewFileRaw(key: string, raw: string): { runs: TaskReviewRun[]; recovered: boolean } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      const err = new Error(parseErr instanceof Error ? parseErr.message : String(parseErr));
      err.name = "CorruptReviewFileError";
      throw err;
    }
    if (!Array.isArray(parsed) && !(parsed && typeof parsed === "object" && Array.isArray((parsed as { runs?: unknown }).runs))) {
      const err = new Error("review file did not contain a run array");
      err.name = "CorruptReviewFileError";
      throw err;
    }
    const { runs, recovered } = normalizeReviewRuns(parsed);
    this.readFailureCache.delete(key);
    this.readErrorLogged.delete(key);
    // Saved once put right: what shows a turn ran during the review is gone after the task's next turn.
    let blameLifted = false;
    if (runs.some((run) => run.error?.startsWith(OLD_REVIEWER_BLAME))) {
      const sep = key.indexOf("\u0000");
      const task = sep > 0 ? this.deps.getTask(key.slice(0, sep), key.slice(sep + 1)) : null;
      for (const run of runs) blameLifted = recoverOldBlame(run, task) || blameLifted;
    }
    return { runs, recovered: recovered || blameLifted };
  }

  private recordReadError(key: string, mtimeMs: number, size: number, error: unknown): "corrupt" | "io" {
    const kind: "corrupt" | "io" =
      error instanceof Error && (error.name === "CorruptReviewFileError" || error instanceof SyntaxError)
        ? "corrupt"
        : "io";
    if (mtimeMs >= 0) {
      this.setReadFailure(key, { mtimeMs, size, kind });
    }
    this.deleteSidecarEntry(key);
    if (!this.readErrorLogged.has(key)) {
      this.readErrorLogged.add(key);
      this.deps.log?.(`[review] failed to read review history for ${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return kind;
  }

  private readTaskFile(
    key: string,
    opts: { bypassFailureCache?: boolean } = {},
  ): { runs: TaskReviewRun[]; recovered: boolean; exists: boolean; ok: boolean; kind?: "corrupt" | "io"; mtimeMs?: number; size?: number } {
    const filePath = this.reviewPath(key);
    let mtimeMs = -1;
    let size = -1;
    try {
      const st = statSync(filePath);
      if (!st.isFile()) {
        throw Object.assign(new Error("review history path is not a regular file"), { code: "EISDIR" });
      }
      mtimeMs = st.mtimeMs;
      size = st.size;
      if (!opts.bypassFailureCache) {
        const prevFail = this.readFailureCache.get(key);
        if (prevFail && prevFail.mtimeMs === mtimeMs && prevFail.size === size) {
          return { runs: [], recovered: false, exists: true, ok: false, kind: prevFail.kind };
        }
      }
      if (size > MAX_LEGACY_REVIEW_READ_BYTES) {
        const err = new Error(`review file exceeds ${MAX_LEGACY_REVIEW_READ_BYTES} bytes (${size})`);
        err.name = "CorruptReviewFileError";
        throw err;
      }
      const raw = readFileSync(filePath, "utf8");
      const { runs, recovered } = this.parseReviewFileRaw(key, raw);
      return { runs, recovered, exists: true, ok: true, mtimeMs, size };
    } catch (error) {
      // Only this says there is no history. Any other failure may hide one.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.readFailureCache.delete(key);
        this.readErrorLogged.delete(key);
        this.deleteSidecarEntry(key);
        return { runs: [], recovered: false, exists: false, ok: true };
      }
      const kind = this.recordReadError(key, mtimeMs, size, error);
      return { runs: [], recovered: false, exists: true, ok: false, kind };
    }
  }

  private ensureLegacyMigrated(): void {
    if (this.legacyMigrated) return;
    this.legacyMigrated = true;
    const legacyPath = join(this.dataDir, LEGACY_REVIEWS_FILE);
    if (!existsSync(legacyPath)) return;
    try {
      const size = statSync(legacyPath).size;
      if (size > MAX_LEGACY_REVIEW_READ_BYTES) {
        this.deps.log?.(`[review] skipping legacy ${LEGACY_REVIEWS_FILE} migration: file exceeds ${MAX_LEGACY_REVIEW_READ_BYTES} bytes`);
        return;
      }
      const parsed: unknown = JSON.parse(readFileSync(legacyPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.deps.log?.(`[review] skipping legacy ${LEGACY_REVIEWS_FILE} migration: root value is not a JSON object`);
        return;
      }
      let allMigrated = true;
      for (const [key, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
        const { runs: legacyRuns } = normalizeReviewRuns(rawValue);
        if (legacyRuns.length === 0) continue;
        const existing = this.readTaskFile(key);
        if (existing.exists && existing.ok && existing.runs.length > 0) {
          const seenIds = new Set(existing.runs.map((run) => run.id));
          const merged = [...existing.runs];
          for (const run of legacyRuns) {
            if (!seenIds.has(run.id) && merged.length < MAX_HISTORY_PER_TASK) {
              seenIds.add(run.id);
              merged.push(run);
            }
          }
          if (merged.length !== existing.runs.length) {
            if (!this.saveTaskHistory(key, merged)) allMigrated = false;
          } else {
            this.setCachedSummary(key, summarizeLatestRun(existing.runs));
          }
        } else if (existing.exists && !existing.ok) {
          allMigrated = false;
        } else if (!this.saveTaskHistory(key, legacyRuns)) {
          allMigrated = false;
        }
      }
      if (allMigrated) {
        try {
          rmSync(legacyPath, { force: true });
        } catch (error) {
          this.deps.log?.(`[review] migrated per-task reviews, but could not remove legacy ${LEGACY_REVIEWS_FILE}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        this.deps.log?.(`[review] partial legacy ${LEGACY_REVIEWS_FILE} migration: keeping legacy file until all tasks migrate`);
      }
    } catch (error) {
      this.deps.log?.(`[review] failed to migrate legacy ${LEGACY_REVIEWS_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private loadTaskHistory(key: string): TaskReviewRun[] {
    this.ensureLegacyMigrated();
    const cached = this.getCachedHistory(key);
    if (cached) return cached;
    const unsaved = this.unsavedRuns.get(key);
    if (unsaved && Date.now() - unsaved.at < UNSAVED_RETRY_MS) return unsaved.runs;
    // A damaged file stays damaged until it changes, but a file that was only locked can be read a moment later.
    const res = this.readTaskFile(key, { bypassFailureCache: this.readFailureCache.get(key)?.kind === "io" });
    if (!res.ok) {
      // Do not permanently cache empty on transient/corrupt read errors; other tasks remain unaffected.
      if (unsaved) unsaved.at = Date.now();
      return unsaved?.runs ?? [];
    }
    const runs = this.withUnsaved(key, res.runs);
    if ((res.recovered || unsaved) && runs.length > 0) this.saveTaskHistory(key, runs);
    else this.setCachedHistory(key, runs);
    return runs;
  }

  private withUnsaved(key: string, saved: TaskReviewRun[]): TaskReviewRun[] {
    const unsaved = this.unsavedRuns.get(key);
    if (!unsaved) return saved;
    return unsaved.runs.reduceRight((runs, run) => {
      // A review started while the earlier rounds could not be read was numbered as if there were none.
      const last = Math.max(0, ...runs.map((entry) => entry.round ?? 0));
      if (!unsaved.whole && run.kind !== "conflict_check" && run.round && run.round <= last && !runs.some((entry) => entry.id === run.id)) {
        run.round = last + 1;
      }
      return withRun(runs, run);
    }, saved);
  }

  private serializeTaskRuns(runs: TaskReviewRun[]): string {
    let json = JSON.stringify(runs);
    if (Buffer.byteLength(json) > MAX_TASK_REVIEW_BYTES) {
      // Tool transcripts of superseded rounds go first: they are the bulk of the file, and without
      // this the ceiling is reached by transcripts alone and every screenshot is dropped on save.
      const superseded = runs
        .slice(1)
        .filter((run) => run.messages.some((m) => m.role === "tool"))
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const run of superseded) {
        run.messages = run.messages.filter((m) => m.role !== "tool");
        json = JSON.stringify(runs);
        if (Buffer.byteLength(json) <= MAX_TASK_REVIEW_BYTES) break;
      }
    }
    if (Buffer.byteLength(json) > MAX_TASK_REVIEW_BYTES) {
      // Then the oldest screenshots for this task.
      const withShots = [...runs]
        .filter((run) => run.screenshots.length > 0)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const run of withShots) {
        run.screenshots = [];
        json = JSON.stringify(runs);
        if (Buffer.byteLength(json) <= MAX_TASK_REVIEW_BYTES) break;
      }
    }
    if (Buffer.byteLength(json) > MAX_TASK_REVIEW_BYTES) {
      // Last resort: drop tool transcripts on the latest run so verdict, findings, and send-back state still persist.
      const latest = runs[0];
      if (latest && latest.messages.some((m) => m.role === "tool")) {
        latest.messages = latest.messages.filter((m) => m.role !== "tool");
        json = JSON.stringify(runs);
      }
    }
    return json;
  }

  private saveTaskHistory(key: string, runs: TaskReviewRun[]): boolean {
    const bounded = runs.slice(0, MAX_HISTORY_PER_TASK);
    this.bumpKeyVersion(key);
    this.setCachedHistory(key, bounded);
    const json = this.serializeTaskRuns(bounded);
    const targetPath = this.reviewPath(key);
    const temp = join(this.reviewsDir, `.tmp-${randomUUID()}.tmp`);
    try {
      replaceFileAtomicSync(targetPath, json, { tmpPath: temp, ensureDir: true, write: { flag: "wx", mode: 0o600 } });
      this.readFailureCache.delete(key);
      this.readErrorLogged.delete(key);
      // Keep the summary sidecar in step with the settled per-task file. Runs still in progress are
      // omitted so a crash mid-review always reads the full file on next start for crash recovery.
      if (canCacheInSidecar(bounded)) {
        try {
          const st = statSync(targetPath);
          this.setSidecarEntry(key, { mtimeMs: st.mtimeMs, size: st.size, summary: summarizeLatestRun(bounded) });
          this.scheduleSidecarSave();
        } catch {
          this.deleteSidecarEntry(key);
          this.scheduleSidecarSave();
        }
      } else {
        this.deleteSidecarEntry(key);
        this.scheduleSidecarSave();
      }
      return true;
    } catch (error) {
      this.deps.log?.(`[review] failed to save review history for ${key}: ${error instanceof Error ? error.message : String(error)}`);
      // Not left to a cache that other tasks can push it out of.
      this.historyCache.delete(key);
      this.unsavedRuns.set(key, { runs: bounded, whole: true, at: Date.now() });
      return false;
    }
  }

  private saveRunToHistory(key: string, run: TaskReviewRun, trimMessages: boolean): void {
    if (trimMessages && run.messages.length > MAX_MESSAGES) {
      run.messages = run.messages.slice(-MAX_MESSAGES);
    }
    this.ensureLegacyMigrated();
    const cached = this.getCachedHistory(key);
    if (cached) {
      this.saveTaskHistory(key, withRun(cached, run));
    } else {
      this.holdUnsavedRun(key, run);
      const res = this.readTaskFile(key, { bypassFailureCache: true });
      if (res.exists && !res.ok) {
        if (res.kind === "corrupt") {
          const targetPath = this.reviewPath(key);
          const backupPath = `${targetPath}.corrupt-${Date.now()}`;
          try {
            renameSync(targetPath, backupPath);
            this.deps.log?.(`[review] moved corrupt review history for ${key} aside to ${backupPath}`);
          } catch (error) {
            this.deps.log?.(`[review] refusing to overwrite corrupt review history for ${key}: could not move aside (${error instanceof Error ? error.message : String(error)})`);
            return;
          }
        } else {
          // Transient I/O failure (e.g. Windows file lock): keep the run in memory without overwriting an intact file on disk.
          this.deps.log?.(`[review] refusing to overwrite unreadable review history for ${key} after I/O read failure`);
          return;
        }
      }
      this.saveTaskHistory(key, this.withUnsaved(key, res.runs));
    }
  }

  private holdUnsavedRun(key: string, run: TaskReviewRun): void {
    this.bumpKeyVersion(key);
    const unsaved = this.unsavedRuns.get(key);
    this.unsavedRuns.set(key, { runs: withRun(unsaved?.runs ?? [], run), whole: unsaved?.whole ?? false, at: Date.now() });
  }

  /** Removes a task's per-task review file and evicts all in-memory caches for that task. */
  deleteTaskReviews(projectKey: string, sessionId: string): void {
    const key = taskKey(projectKey, sessionId);
    this.bumpKeyVersion(key);
    this.historyCache.delete(key);
    this.unsavedRuns.delete(key);
    this.summaryCache.delete(key);
    this.deleteSidecarEntry(key);
    this.scheduleSidecarSave();
    this.readFailureCache.delete(key);
    this.readErrorLogged.delete(key);
    this.freshnessCache.delete(key);
    this.laneCache.delete(key);
    this.comparisonCache.delete(key);
    this.headCache.delete(key);
    this.comparedAt.delete(key);
    const prefix = `${key}\u0000`;
    for (const triedKey of [...this.triedByCommit.keys()]) {
      if (triedKey.startsWith(prefix)) this.triedByCommit.delete(triedKey);
    }
    try {
      rmSync(this.reviewPath(key), { force: true });
    } catch {
      // Best-effort cleanup of per-task review file.
    }
  }

  private persistRun(key: string, run: TaskReviewRun): void {
    this.saveRunToHistory(key, run, true);
  }

  private updatePersistedRun(key: string, run: TaskReviewRun): void {
    this.saveRunToHistory(key, run, false);
  }

  private historyFor(key: string): TaskReviewRun[] {
    const persisted = this.loadTaskHistory(key);
    const active = this.active.get(key);
    if (!active) return persisted;
    const idx = persisted.findIndex((entry) => entry.id === active.run.id);
    if (idx >= 0) {
      return persisted.map((entry, i) => (i === idx ? active.run : entry));
    }
    return [active.run, ...persisted].slice(0, MAX_HISTORY_PER_TASK);
  }

  private recordTriedModel(key: string, commitSha: string, model: string): void {
    const prefix = `${key}\u0000`;
    const triedKey = `${prefix}${commitSha}`;
    // Prune older commit entries for this task so triedByCommit stays bounded.
    for (const existingKey of this.triedByCommit.keys()) {
      if (existingKey.startsWith(prefix) && existingKey !== triedKey) {
        this.triedByCommit.delete(existingKey);
      }
    }
    let set = this.triedByCommit.get(triedKey);
    if (!set) {
      set = new Set();
      this.triedByCommit.set(triedKey, set);
    }
    set.add(model);
  }

  private computeNextFallbackModel(
    key: string,
    commitSha: string,
    authorModel: string | null,
    availableModels: readonly string[],
    extraTriedModel?: string,
  ): string | null {
    const settings = this.settingsStore.load();
    const history = this.historyFor(key);
    const triedSet = new Set<string>(this.triedByCommit.get(`${key}\u0000${commitSha}`) ?? []);
    for (const entry of history) {
      if (entry.commitSha === commitSha) triedSet.add(entry.model);
    }
    if (extraTriedModel) triedSet.add(extraTriedModel);
    return pickNextFallbackReviewerModel({
      rankedModels: settings.rankedModels,
      availableModels,
      authorModel,
      excludeAuthorProvider: settings.excludeAuthorProvider,
      triedModels: [...triedSet],
    });
  }

  private publish(key: string, event: TaskReviewStreamEvent): void {
    const set = this.streams.get(key);
    if (!set?.size) return;
    // A follow-up or PR status update can carry an old, unverified cached excerpt too.
    if (event.type === "status" && event.run && !event.run.coderReplyStatus) {
      const [project, session] = key.split("\u0000");
      const task = this.deps.getTask(project!, session!);
      if (task) event = { ...event, run: withCoderEvidence(task, event.run, this.historyFor(key)) };
    }
    const line = JSON.stringify(event) + "\n";
    // Made only when a stream asks for it: most tasks have one reader, and it wants one form.
    let lazyLine: string | undefined;
    for (const res of [...set]) {
      if (res.destroyed || res.writableEnded) {
        set.delete(res);
        continue;
      }
      try {
        if (event.type === "snapshot" && this.lazyStreams.has(res)) {
          lazyLine ??= JSON.stringify({ type: "snapshot", snapshot: lazyTranscriptSnapshot(event.snapshot) }) + "\n";
          res.write(lazyLine);
          continue;
        }
        res.write(line);
      } catch {
        set.delete(res);
      }
    }
  }

  private setFreshnessCache(
    key: string,
    entry: { headSha: string; reviewId: string; stale: boolean; syncedWithBase: boolean; confirmed?: boolean },
  ): void {
    this.freshnessCache.delete(key);
    this.freshnessCache.set(key, entry);
    if (this.freshnessCache.size > MAX_PER_TASK_CACHE_ENTRIES) {
      const oldest = this.freshnessCache.keys().next().value;
      if (oldest !== undefined) this.freshnessCache.delete(oldest);
    }
  }

  private persistVerifiedHeadSha(key: string, reviewId: string, headSha: string): void {
    const existing = this.loadTaskHistory(key);
    const target = existing.find((entry) => entry.id === reviewId);
    if (!target || target.status !== "completed" || target.changedDuring || (target.cleanMergeVerified && target.verifiedHeadSha === headSha)) return;
    target.cleanMergeVerified = true;
    target.verifiedHeadSha = headSha;
    this.updatePersistedRun(key, target);
  }

  private setComparisonCache(key: string, entry: { reviewId: string; mergeBase: string; holds: boolean }): void {
    this.comparisonCache.delete(key);
    this.comparisonCache.set(key, entry);
    if (this.comparisonCache.size > MAX_PER_TASK_CACHE_ENTRIES) this.comparisonCache.delete(this.comparisonCache.keys().next().value!);
  }

  private async mergeBase(task: TaskReviewInfo, base: ReviewBase, commit: string): Promise<string> {
    const found = await (this.deps.git ?? runGit)(["merge-base", base.ref, commit], task.folder).catch(() => null);
    return found?.code === 0 ? found.stdout.split(/\r?\n/)[0]!.trim() : "";
  }

  /**
   * Whether the changes a review was shown are the changes its commit would merge, judged by the base `origin`
   * has. A review of anything else says nothing about the merge: one made while a local `origin/main` was
   * wrong, or made for another branch before the pull request was pointed at this one. Undefined when it
   * cannot be told: the review kept no fingerprint, or `origin` did not confirm the base.
   */
  private async comparisonHolds(
    key: string, task: TaskReviewInfo, review: Pick<CachedReviewSummary, "id" | "commitSha" | "status"> & { readonly diffHash?: string | null | undefined }, base: ReviewBase | null,
    keep = true,
  ): Promise<boolean | undefined> {
    if (review.status !== "completed" || !review.diffHash || !base?.confirmed) return undefined;
    // Only where the two histories meet matters: the base moving on changes nothing for a reviewed commit.
    const mergeBase = await this.mergeBase(task, base, review.commitSha);
    if (!mergeBase) return undefined;
    const known = this.comparisonCache.get(key);
    if (known?.reviewId === review.id && known.mergeBase === mergeBase) return known.holds;
    const now = await computeFeatureDiffHash(task.folder, mergeBase, this.deps.git ?? runGit, review.commitSha);
    if (!now) return undefined;
    const holds = now === review.diffHash;
    if (keep && !this.disposed) this.setComparisonCache(key, { reviewId: review.id, mergeBase, holds });
    return holds;
  }

  /** Whether what the task would merge now is what its review was shown: `comparisonHolds` for the reviewed
   *  commit and, once clean merges of the base were added on top, for the commit the task is on as well. */
  private async coversHead(key: string, task: TaskReviewInfo, latest: CachedReviewSummary, head: string, base: ReviewBase | null): Promise<boolean> {
    if (latest.changedDuring || !base || !await this.comparisonHolds(key, task, latest, base)) return false;
    if (head === latest.commitSha) return true;
    const mergeBase = await this.mergeBase(task, base, head);
    if (!mergeBase) return false;
    const known = this.headCache.get(key);
    if (known?.reviewId === latest.id && known.headSha === head && known.mergeBase === mergeBase) return known.holds;
    const now = await computeFeatureDiffHash(task.folder, mergeBase, this.deps.git ?? runGit, head);
    if (!now) return false;
    this.setHeadCache(key, { reviewId: latest.id, headSha: head, mergeBase, holds: now === latest.diffHash });
    return now === latest.diffHash;
  }

  private setHeadCache(key: string, entry: { reviewId: string; headSha: string; mergeBase: string; holds: boolean }): void {
    this.headCache.delete(key);
    this.headCache.set(key, entry);
    if (this.headCache.size > MAX_PER_TASK_CACHE_ENTRIES) this.headCache.delete(this.headCache.keys().next().value!);
  }

  private freshness(key: string, latest: CachedReviewSummary, head: string | null | undefined) {
    // The copy changed while this review ran: it is out of date at every commit, the one it names included,
    // and no clean sync carries it anywhere.
    if (latest.changedDuring) return { stale: true, syncedWithBase: false };
    const carried = this.headCache.get(key);
    if (carried?.reviewId === latest.id && carried.headSha === head && !carried.holds) return { stale: true, syncedWithBase: false };
    const comparison = this.comparisonCache.get(key);
    if (comparison?.reviewId === latest.id && !comparison.holds) return { stale: true, syncedWithBase: false };
    if (!head || latest.commitSha === head) return { stale: false, syncedWithBase: false };
    if (latest.verifiedHeadSha === head) return { stale: false, syncedWithBase: true };
    const cached = this.freshnessCache.get(key);
    return cached?.reviewId === latest.id && cached.headSha === head ? cached : null;
  }

  /** A matching patch alone cannot prove that nobody resolved a conflict. Replay the two
   * parents without touching the index or worktree and compare the actual merge tree too. */
  private async verifyFreshness(key: string, task: TaskReviewInfo, latest: CachedReviewSummary, head: string, base: ReviewBase | null) {
    await this.comparisonHolds(key, task, latest, base);
    const known = this.freshness(key, latest, head);
    // Proof made with a base only this computer vouched for is made again as soon as `origin` answers.
    const cached = this.freshnessCache.get(key);
    const provisional = Boolean(base?.confirmed && known && known === cached && cached.confirmed === false);
    if (known && !provisional) return known;
    const git = this.deps.git ?? runGit;
    const cleanSync = async () => {
      // A review still running when the branch moves has not settled `changedDuring` yet, and only a
      // finished review has a decision that a clean merge can carry forward.
      if (latest.status !== "completed" || latest.changedDuring || !latest.diffHash) return false;
      // Several syncs can land between polls. Only a reconstruction verified for this
      // review can shorten the walk back to the reviewed commit.
      const ref = base?.ref;
      let tip = head;
      let merged = "";
      while (tip !== latest.commitSha && tip !== latest.verifiedHeadSha) {
        const info = await git(["show", "-s", "--format=%T %P", tip], task.folder);
        const [tree, first, second, extra] = info.stdout.trim().split(/ +/);
        if (info.code || !tree || !first || !second || extra) return false;
        if (!ref || (await git(["merge-base", "--is-ancestor", second, ref], task.folder)).code !== 0) return false;
        const merge = await git(["merge-tree", "--write-tree", first, second], task.folder);
        if (merge.code !== 0 || merge.stdout.trim() !== tree) return false;
        if (await computeFeatureDiffHash(task.folder, second, git, tip) !== latest.diffHash) return false;
        merged ||= second;
        tip = first;
      }
      if (merged && base?.confirmed) this.setHeadCache(key, { reviewId: latest.id, headSha: head, mergeBase: merged, holds: true });
      return true;
    };
    const matched = await cleanSync().catch(() => false);
    const result = { headSha: head, reviewId: latest.id, stale: !matched, syncedWithBase: matched, confirmed: Boolean(base?.confirmed) };
    // Not remembered as stale on a base that could not be confirmed: the next look may have a better one.
    // Nor remembered while the review is still running: its own end settles whether the copy changed under it.
    if (!this.disposed && latest.status !== "running" && (matched || base?.confirmed)) {
      this.setFreshnessCache(key, result);
      if (matched && base?.confirmed) this.persistVerifiedHeadSha(key, latest.id, head);
    }
    return result;
  }

  /** The poll waits for the same proof as Details. Never publish a provisional stale verdict. */
  async prepareSession(project: string, session: string, head: string): Promise<TaskReviewLane | null | undefined> {
    const key = taskKey(project, session);
    const latest = this.latestMetadata(project, session);
    if (!latest && this.readFailureCache.has(key)) return null;
    // A review is held against `origin` once before the task list shows its verdict as current.
    const tried = this.comparedAt.get(key);
    const compared = !latest?.diffHash || latest.status !== "completed" || this.comparisonCache.get(key)?.reviewId === latest.id ||
      (tried?.reviewId === latest.id && Date.now() - tried.at < BASE_MAX_AGE_MS);
    if (latest && compared && this.freshness(key, latest, head)) return;
    if (latest) this.comparedAt.set(key, { reviewId: latest.id, at: Date.now() });
    const saved = this.laneCache.get(key);
    if (!latest && saved?.head === head) return saved.lane;
    const task = this.deps.getTask(project, session);
    if (!task || task.landed) return;
    if (latest) {
      await this.verifyFreshness(key, task, latest, head, await this.bases.read(task));
      return;
    }
    const state = await this.readGitState(task);
    if (state.headSha !== head) return;
    if (this.laneCache.size >= MAX_PER_TASK_CACHE_ENTRIES) this.laneCache.delete(this.laneCache.keys().next().value!);
    this.laneCache.set(key, { head, lane: state.suggestedLane });
    return state.suggestedLane;
  }

  /**
   * Pre-populates `summaryCache` for a project's task list without blocking the event loop on a cold start.
   * On steady-state polls every key is already cached and this returns immediately with zero I/O.
   * On a cold start it reads the small summary sidecar once and validates each task's `(mtimeMs, size)`;
   * any missing or changed review file is read asynchronously on the libuv threadpool with yields before
   * parsing so other routes and streams never stall, then persisted back to the sidecar.
   */
  async warmSummaries(projectKey: string, sessionIds: readonly string[]): Promise<void> {
    if (this.disposed || sessionIds.length === 0) return;
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const sessionId of sessionIds) {
      const key = taskKey(projectKey, sessionId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (this.active.has(key) || this.unsavedRuns.has(key) || this.historyCache.has(key) || this.summaryCache.has(key) || this.readFailureCache.has(key)) continue;
      missing.push(key);
    }
    if (missing.length === 0) return;

    this.ensureLegacyMigrated();
    await this.ensureSidecarLoadedAsync();
    if (this.disposed) return;

    let existingFiles: Set<string> | null = null;
    try {
      existingFiles = new Set(await readdir(this.reviewsDir));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT") {
        existingFiles = new Set();
      }
    }
    if (this.disposed) return;

    const toWait: Promise<void>[] = [];
    const toWarm: Array<{ key: string; resolve: () => void }> = [];
    for (const key of missing) {
      if (this.active.has(key) || this.unsavedRuns.has(key) || this.historyCache.has(key) || this.summaryCache.has(key) || this.readFailureCache.has(key)) continue;
      const inFlight = this.warmingKeys.get(key);
      if (inFlight) {
        toWait.push(inFlight);
        continue;
      }
      if (existingFiles && !existingFiles.has(reviewFileName(key))) {
        this.setCachedSummary(key, null);
        this.deleteSidecarEntry(key);
        continue;
      }
      let resolveKey!: () => void;
      const promise = new Promise<void>((resolve) => { resolveKey = resolve; });
      this.warmingKeys.set(key, promise);
      toWait.push(promise);
      toWarm.push({ key, resolve: resolveKey });
    }

    if (toWarm.length > 0) {
      let nextIndex = 0;
      const warmOne = async (key: string): Promise<void> => {
        const startVersion = this.keyVersion.get(key) ?? 0;
        const stale = () => this.disposed || (this.keyVersion.get(key) ?? 0) !== startVersion || this.active.has(key);
        const filePath = this.reviewPath(key);
        let mtimeMs = -1;
        let size = -1;
        try {
          const st = await stat(filePath);
          if (stale()) return;
          if (!st.isFile()) {
            throw Object.assign(new Error("review history path is not a regular file"), { code: "EISDIR" });
          }
          mtimeMs = st.mtimeMs;
          size = st.size;
          const prevFail = this.readFailureCache.get(key);
          if (prevFail && prevFail.mtimeMs === mtimeMs && prevFail.size === size) return;
          const sidecar = this.sidecarEntries.get(key);
          if (sidecar && sidecar.mtimeMs === mtimeMs && sidecar.size === size && sidecar.summary?.status !== "running") {
            this.setCachedSummary(key, sidecar.summary);
            return;
          }
          if (size > MAX_LEGACY_REVIEW_READ_BYTES) {
            const err = new Error(`review file exceeds ${MAX_LEGACY_REVIEW_READ_BYTES} bytes (${size})`);
            err.name = "CorruptReviewFileError";
            throw err;
          }
          const raw = await readFile(filePath, "utf8");
          await yieldEventLoop();
          if (stale()) return;
          const { runs, recovered } = this.parseReviewFileRaw(key, raw);
          if (stale()) return;
          const summary = summarizeLatestRun(runs);
          this.setCachedSummary(key, summary);
          if (recovered && runs.length > 0) {
            this.saveTaskHistory(key, runs);
          } else if (canCacheInSidecar(runs)) {
            this.setSidecarEntry(key, { mtimeMs, size, summary });
          } else {
            this.deleteSidecarEntry(key);
          }
        } catch (error) {
          if (stale()) return;
          if ((error as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT") {
            this.readFailureCache.delete(key);
            this.readErrorLogged.delete(key);
            this.deleteSidecarEntry(key);
            this.setCachedSummary(key, null);
            return;
          }
          this.recordReadError(key, mtimeMs, size, error);
        }
      };

      const worker = async (): Promise<void> => {
        while (!this.disposed) {
          const item = toWarm[nextIndex++];
          if (!item) return;
          try {
            await warmOne(item.key);
          } finally {
            this.warmingKeys.delete(item.key);
            item.resolve();
          }
        }
        // Release any unstarted waiters if disposed mid-warm so callers never hang.
        while (nextIndex < toWarm.length) {
          const item = toWarm[nextIndex++];
          if (!item) break;
          this.warmingKeys.delete(item.key);
          item.resolve();
        }
      };

      await Promise.all(Array.from({ length: Math.min(WARM_SUMMARIES_CONCURRENCY, toWarm.length) }, worker));
    }

    if (toWait.length > 0) await Promise.all(toWait);
    if (this.sidecarDirty && !this.disposed) {
      void this.flushSidecar();
    }
  }

  private latestMetadata(projectKey: string, sessionId: string): CachedReviewSummary | null {
    const key = taskKey(projectKey, sessionId);
    this.ensureLegacyMigrated();
    let latest: CachedReviewSummary | null = null;
    if (this.active.has(key) || this.unsavedRuns.has(key)) {
      // A question can target an older round, even after its history was evicted. Runs that are not written yet
      // are not in the file, and asking for the whole history writes them once it can be read.
      latest = summarizeLatestRun(this.historyFor(key));
    } else {
      const cachedHist = this.getCachedHistory(key);
      if (cachedHist) {
        latest = summarizeLatestRun(cachedHist);
        this.setCachedSummary(key, latest);
      } else {
        const cachedSum = this.getCachedSummary(key);
        if (cachedSum !== undefined) {
          latest = cachedSum;
        } else {
          this.ensureSidecarLoadedSync();
          const sidecar = this.sidecarEntries.get(key);
          if (sidecar && sidecar.summary?.status !== "running") {
            try {
              const st = statSync(this.reviewPath(key));
              if (st.isFile() && st.mtimeMs === sidecar.mtimeMs && st.size === sidecar.size) {
                this.setCachedSummary(key, sidecar.summary);
                return sidecar.summary;
              }
            } catch {
              // Fall through to readTaskFile to handle missing or unreadable files cleanly.
            }
          }
          const res = this.readTaskFile(key);
          if (!res.ok) return null;
          latest = summarizeLatestRun(res.runs);
          this.setCachedSummary(key, latest);
          if (res.recovered && res.runs.length > 0) {
            this.saveTaskHistory(key, res.runs);
          } else if (res.exists && res.mtimeMs !== undefined && res.size !== undefined && canCacheInSidecar(res.runs)) {
            this.setSidecarEntry(key, { mtimeMs: res.mtimeMs, size: res.size, summary: latest });
            this.scheduleSidecarSave();
          }
        }
      }
    }
    return latest;
  }

  latestSummary(projectKey: string, sessionId: string, headSha?: string | null): TaskReviewSummary | null {
    const key = taskKey(projectKey, sessionId);
    const latest = this.latestMetadata(projectKey, sessionId);
    if (!latest) return null;
    const active = this.active.get(key);
    const { stale, syncedWithBase } = this.freshness(key, latest, headSha) ?? { stale: true, syncedWithBase: false };
    const history = latest.sentBackAt ? this.historyFor(key) : null;
    const task = history ? this.deps.getTask(projectKey, sessionId) : null;
    const standing = history && task ? sendBackStanding(task, history[0], history) : undefined;
    return {
      id: latest.id,
      ...(headSha !== undefined ? { headSha } : {}),
      ...(latest.sameCommitRereview ? { sameCommitRereview: true } : {}),
      ...(history && task ? { repliedAfterSendBack: Boolean(replyToHandoff(task, history[0], history).coderReply) } : {}),
      ...(standing ? { sendBack: standing } : {}),
      ...(latest.revision !== undefined ? { revision: latest.revision } : {}),
      commitSha: latest.commitSha,
      model: latest.model,
      status: latest.status,
      ...(active?.run.followUpRunning ? { followUpRunning: true } : {}),
      verdict: latest.verdict,
      findingCount: latest.blockerCount + latest.warningCount,
      blockerCount: latest.blockerCount,
      warningCount: latest.warningCount,
      nitCount: latest.nitCount,
      ...(!stale && !latest.sentBackAt && latest.recommendation ? { recommendation: latest.recommendation } : {}),
      round: latest.round,
      ...(latest.kind ? { kind: latest.kind } : {}),
      ...(latest.changedDuring ? { changedDuring: latest.changedDuring } : {}),
      stale,
      ...(syncedWithBase ? { syncedWithBase: true } : {}),
      finishedAt: latest.finishedAt,
      ...(latest.sentBackAt ? { sentBackAt: latest.sentBackAt } : {}),
      ...(latest.sentBackCommit ? { sentBackCommit: latest.sentBackCommit } : {}),
    };
  }

  /** Compact structured review context for task model-switch handoffs: latest completed round's
   *  verdict, summary, and open blockers (bounded so handoff prompts stay small). */
  handoffReviewContext(projectKey: string, sessionId: string): {
    round: number;
    verdict: TaskReviewVerdict | null;
    summary: string;
    blockers: Array<{ title: string; file?: string | undefined; line?: number | undefined; detail: string }>;
    warningCount: number;
    nitCount: number;
  } | null {
    const key = taskKey(projectKey, sessionId);
    this.ensureLegacyMigrated();
    const history = this.historyFor(key);
    const latest = history.find((run) => run.status === "completed");
    if (!latest) return null;
    const blockers = latest.findings
      .filter((f) => f.severity === "blocker")
      .slice(0, 8)
      .map((f) => ({
        title: f.title,
        ...(f.file ? { file: f.file } : {}),
        ...(typeof f.line === "number" ? { line: f.line } : {}),
        detail: findingDetail(f),
      }));
    const warningCount = latest.findings.filter((f) => f.severity === "warning").length;
    const nitCount = latest.findings.filter((f) => f.severity === "nit").length;
    return {
      round: latest.round ?? history.filter((r) => r.status === "completed").length,
      verdict: latest.verdict,
      summary: latest.summary,
      blockers,
      warningCount,
      nitCount,
    };
  }

  /** Checked after the asynchronous chat open and immediately before append. There
   * is no await between this check, the append and stamping its actual message ID. */
  prepareHandoff(project: string, session: string, reviewId: string, text: string, head: string) {
    const key = taskKey(project, session);
    // The turn that is asking is the one that will carry the findings: it is the task's only running turn
    // (a send to a busy task was refused before it got here), so it does not count as work on them.
    const task = this.deps.getTask(project, session);
    const target = this.sendableReview(key, reviewId, head, task ? { ...task, running: false, resumePending: false } : null);
    if (sentReviewHeader(text) !== reviewSendBackHeader(target)) {
      throw new ProjectChatError(409, "The message does not match this review.");
    }
    return (messageId: string) => this.recordHandoff(key, target, head, messageId);
  }

  /**
   * The round whose findings may be sent now. A round that was sent already is refused, with one exception:
   * the turn that carried its findings failed or was stopped and nothing came of it (`sendBackStanding`
   * answers `stopped`). `task` is given only by the path that appends the message itself, so that sending
   * again always stamps the new message on the round. While that message's turn runs the standing is
   * `working`, and once it is answered it is `answered`, so a second press, a second window and automation
   * are all refused here.
   */
  private sendableReview(key: string, reviewId: string | undefined, head: string | null, task?: TaskReviewInfo | null): TaskReviewRun {
    if (this.disposed) throw new ProjectChatError(503, "Review service is unavailable.");
    const history = this.historyFor(key);
    const target = history[0];
    if (!target) throw new ProjectChatError(404, "Review run not found.");
    if (target.sentBackAt && (!reviewId || target.id !== reviewId || !task || sendBackStanding(task, target, history)?.state !== "stopped")) {
      throw new ProjectChatError(409, "These findings were already sent to the task.");
    }
    if ((reviewId && target.id !== reviewId) || target.status !== "completed" || target.followUpRunning ||
        this.active.get(key)?.run.followUpRunning ||
        (target.verdict !== "changes_requested" && !target.findings.some((f) => f.severity === "blocker" || f.severity === "warning")) ||
        target.changedDuring || !head || (head !== target.commitSha && (!target.cleanMergeVerified || head !== target.verifiedHeadSha))) {
      throw new ProjectChatError(409, "The review is no longer available for send-back.");
    }
    return target;
  }

  /** Older clients send a separate notification. Never infer its ID from chat timing. */
  async markSentBack(projectKey: string, sessionId: string, reviewId?: string): Promise<TaskReviewRun> {
    const task = this.deps.getTask(projectKey, sessionId);
    if (!task) throw new ProjectChatError(404, "Unknown task session.");
    const key = taskKey(projectKey, sessionId);
    const initial = this.historyFor(key)[0];
    const { headSha } = await this.readGitState(task);
    const target = this.sendableReview(key, reviewId, headSha);
    if (target.id !== initial?.id || target.revision !== initial.revision) {
      throw new ProjectChatError(409, "Review changed during send-back.");
    }
    return this.recordHandoff(key, target, headSha ?? target.commitSha);
  }

  private recordHandoff(key: string, current: TaskReviewRun, head: string, messageId?: string): TaskReviewRun {
    const updated: TaskReviewRun = {
      ...current,
      revision: (current.revision ?? 0) + 1,
      ...(messageId ? { sentBackMessageId: messageId } : {}),
      sentBackAt: new Date().toISOString(),
      sentBackCommit: head,
    };
    this.updatePersistedRun(key, updated);
    this.publish(key, { type: "status", reviewId: updated.id, status: updated.status, run: updated });
    return updated;
  }

  private async readGitState(task: TaskReviewInfo, opts: { freshBase?: boolean; poll?: PollGit } = {}): Promise<TaskGitState> {
    if (task.landed) {
      return {
        headSha: null,
        base: null,
        uiFilesTouched: false,
        commitCount: 0,
        suggestedEffort: DEFAULT_REVIEW_EFFORT,
        suggestedEffortReason: null,
        suggestedLane: DEFAULT_REVIEW_LANE,
        suggestedLaneReason: null,
      };
    }
    const git = this.deps.git ?? runGit;
    const read = opts.poll && !opts.freshBase ? opts.poll.runner(task.root, git) : git;
    const headRes = await read(["rev-parse", "HEAD"], task.folder);
    const headSha = headRes.code === 0 ? headRes.stdout.trim() || null : null;
    const base = headSha ? await this.bases.read(task, { fresh: Boolean(opts.freshBase), head: headSha }) : null;
    if (!headSha || !base) {
      return {
        headSha,
        base,
        uiFilesTouched: false,
        commitCount: 0,
        suggestedEffort: DEFAULT_REVIEW_EFFORT,
        suggestedEffortReason: null,
        suggestedLane: DEFAULT_REVIEW_LANE,
        suggestedLaneReason: null,
      };
    }
    // A base that is a branch name can move under the same name: only a commit is kept against.
    const stamp = COMMIT_ID.test(base.ref) ? [headSha, base.ref, base.name, base.confirmed].join("\u0000") : "";
    // Not for a review that is starting, nor past the age at which git's own settings are taken again: see
    // `KEPT_GIT_ANSWER_MAX_AGE_MS`.
    const known = stamp && !opts.freshBase ? this.gitStates.get(task.folder) : undefined;
    if (known?.stamp === stamp && Date.now() - known.at < KEPT_GIT_ANSWER_MAX_AGE_MS) return known.state;
    // With a stamp the questions name the commit HEAD was read at, so the answers are that commit's.
    const work = this.workOutGitState(task, headSha, base, stamp ? headSha : "HEAD");
    if (!stamp) return (await work).state;
    const entry = { stamp, at: Date.now(), state: work.then((done) => done.state) };
    this.gitStates.delete(task.folder);
    if (this.gitStates.size >= 256) this.gitStates.delete(this.gitStates.keys().next().value!);
    this.gitStates.set(task.folder, entry);
    // An answer git did not give in full is this read's only: the next one asks again.
    const drop = () => { if (this.gitStates.get(task.folder) === entry) this.gitStates.delete(task.folder); };
    work.then((done) => { if (!done.settled) drop(); }, drop);
    return entry.state;
  }

  /** The part of `readGitState` that follows from the two commits. `settled` is false when git left any of
   *  its questions unanswered. */
  private async workOutGitState(task: TaskReviewInfo, headSha: string, base: ReviewBase, head: string): Promise<{ state: TaskGitState; settled: boolean }> {
    const git = this.deps.git ?? runGit;
    // Without -z git quotes and escapes a name with non-ASCII or control characters, and no path rule matches it.
    const [countRes, diffRes, numstatRes] = await Promise.all([
      git(["rev-list", "--count", `${base.ref}..${head}`], task.folder),
      // Both names of a renamed file: a rule for the old one still holds.
      git(["diff", "--name-only", "--no-renames", "-z", `${base.ref}...${head}`], task.folder),
      git(["diff", "--numstat", "--no-textconv", "-z", `${base.ref}...${head}`], task.folder),
    ]);
    const commitCount = countRes.code === 0 ? Number(countRes.stdout.trim()) || 0 : 0;
    const files = diffRes.code === 0 ? diffRes.stdout.split("\0").filter(Boolean) : [];
    const binaryFiles = numstatRes.code === 0 ? numstatBinaryFiles(numstatRes.stdout) : [];
    const changedSourceLines = numstatRes.code === 0 ? parseNumstatChangedLines(numstatRes.stdout) : 0;
    const rules = await readRepoReviewRulesAnswer(task.folder, base.ref, git);
    const repoLaneRules = parseRepoLaneRules(rules.rules);
    const { suggestedLane, suggestedLaneReason } = assessReviewLane(files, changedSourceLines, { repoLaneRules, binaryFiles });
    const baseEffort = assessSuggestedEffort(files, changedSourceLines);
    const suggestedEffort: TaskReviewEffort = suggestedLane === "deep" ? "deep" : baseEffort.suggestedEffort;
    const suggestedEffortReason = suggestedLane === "deep"
      ? (suggestedLaneReason ?? baseEffort.suggestedEffortReason)
      : baseEffort.suggestedEffortReason;
    return {
      state: {
        headSha,
        base,
        uiFilesTouched: hasUiFilesTouched(files),
        commitCount,
        suggestedEffort,
        suggestedEffortReason,
        suggestedLane,
        suggestedLaneReason,
      },
      settled: countRes.code === 0 && diffRes.code === 0 && numstatRes.code === 0 && rules.settled,
    };
  }

  /**
   * What a task's visual proof is read against: the commit its copy is on, whether it is merged and
   * whether it is working right now. Null when there is no such task.
   */
  async visualProofInputs(projectKey: string, sessionId: string): Promise<{
    headSha: string | null;
    landed: boolean;
    running: boolean;
  } | null> {
    const task = this.deps.getTask(projectKey, sessionId);
    if (!task) return null;
    const gitState = await this.readGitState(task);
    return { headSha: gitState.headSha, landed: task.landed, running: task.running };
  }

  /** The saved settings with each ranked model shown as the one a review would use today. */
  async currentSettings(): Promise<ReviewSettings> {
    const settings = this.settingsStore.load();
    const models = await this.deps.getAvailableModels().catch(() => []);
    return { ...settings, rankedModels: [...new Set(settings.rankedModels.map((id) => offeredModel(models, id) ?? id))] };
  }

  /** `freshBase` asks `origin` for the base again instead of using a recent answer. */
  async snapshot(projectKey: string, sessionId: string, opts: { freshBase?: boolean; poll?: PollGit } = {}): Promise<TaskReviewSnapshot> {
    if (this.disposed) throw new ProjectChatError(503, "Review service is unavailable.");
    const key = taskKey(projectKey, sessionId);
    const task = this.deps.getTask(projectKey, sessionId);
    if (!task) {
      this.freshnessCache.delete(key);
      throw new ProjectChatError(404, "Unknown task session.");
    }
    const [gitState, models, project] = await Promise.all([
      this.readGitState(task, opts),
      this.deps.getAvailableModels(),
      this.deps.projectSettings?.(projectKey),
    ]);
    const settings = this.settingsStore.load();
    const authorModel = task.lastCommitModel ?? task.model ?? null;
    const suggestedModel = pickReviewerModel({
      rankedModels: settings.rankedModels,
      availableModels: models.map((m) => m.id),
      authorModel,
      excludeAuthorProvider: settings.excludeAuthorProvider,
    });
    const history = this.historyFor(key).map((run, _index, runs) => withCoderEvidence(task, run, runs));
    const latest = history[0] ?? null;
    const metadata = summarizeLatestRun(history);
    if (metadata && gitState.headSha) await this.verifyFreshness(key, task, metadata, gitState.headSha, gitState.base);
    const comparisonConfirmed = Boolean(metadata && gitState.headSha &&
      await this.coversHead(key, task, metadata, gitState.headSha, gitState.base));
    // Read after both looks: either can find that the review does not cover the task.
    const { stale, syncedWithBase } = metadata && gitState.headSha
      ? this.freshness(key, metadata, gitState.headSha) ?? { stale: true, syncedWithBase: false }
      : { stale: false, syncedWithBase: false };
    const nextFallbackModel = latest && latest.status === "failed" && !stale && isFallbackEligibleReviewError(latest.error)
      ? this.computeNextFallbackModel(key, latest.commitSha, authorModel, models.map((m) => m.id), latest.model)
      : null;
    const laneOverride = task.reviewLane ?? null;
    const lane: TaskReviewLane = reviewLane(project, task) ?? gitState.suggestedLane;
    const standing = latest ? sendBackStanding(task, latest, history) : undefined;
    return {
      latest,
      history,
      ...(this.readFailureCache.has(key) || this.unsavedRuns.get(key)?.whole === false ? { historyUnavailable: true } : {}),
      ...(latest?.sentBackAt ? { repliedAfterSendBack: Boolean(replyToHandoff(task, latest, history).coderReply) } : {}),
      ...(standing ? { sendBack: standing } : {}),
      suggestedModel,
      authorModel,
      headSha: gitState.headSha,
      uiFilesTouched: gitState.uiFilesTouched,
      stale,
      comparisonConfirmed,
      ...(syncedWithBase ? { syncedWithBase: true } : {}),
      nextFallbackModel,
      suggestedEffort: gitState.suggestedEffort,
      ...(gitState.suggestedEffortReason ? { suggestedEffortReason: gitState.suggestedEffortReason } : {}),
      suggestedLane: gitState.suggestedLane,
      ...(gitState.suggestedLaneReason ? { suggestedLaneReason: gitState.suggestedLaneReason } : {}),
      laneOverride,
      lane,
    };
  }

  async publishSnapshot(projectKey: string, sessionId: string): Promise<TaskReviewSnapshot> {
    const snap = await this.snapshot(projectKey, sessionId);
    const key = taskKey(projectKey, sessionId);
    this.publish(key, { type: "snapshot", snapshot: snap });
    return snap;
  }

  /** Every message of one run of the task: what the short form of a snapshot leaves out, and the rest. */
  transcript(projectKey: string, sessionId: string, reviewId: string): TaskReviewTranscriptResponse {
    if (this.disposed) throw new ProjectChatError(503, "Review service is unavailable.");
    if (!this.deps.getTask(projectKey, sessionId)) throw new ProjectChatError(404, "Unknown task session.");
    const run = this.historyFor(taskKey(projectKey, sessionId)).find((entry) => entry.id === reviewId);
    if (!run) throw new ProjectChatError(404, "Unknown review.");
    return { reviewId: run.id, messages: run.messages };
  }

  /** `lazyTranscript`: this reader gets every snapshot in the short form (`lazyTranscriptSnapshot`). */
  async stream(projectKey: string, sessionId: string, res: ServerResponse, opts: { lazyTranscript?: boolean } = {}): Promise<void> {
    const snap = await this.snapshot(projectKey, sessionId);
    if (res.destroyed || this.disposed) return;
    const key = taskKey(projectKey, sessionId);
    let set = this.streams.get(key);
    if (!set) {
      set = new Set();
      this.streams.set(key, set);
    }
    if (set.size >= MAX_STREAMS_PER_TASK) {
      throw new ProjectChatError(429, "Too many review streams open for this task.");
    }
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.socket?.setNoDelay(true);
    res.flushHeaders?.();
    res.once("close", () => {
      set?.delete(res);
      if (set && set.size === 0) this.streams.delete(key);
    });
    set.add(res);
    if (opts.lazyTranscript) this.lazyStreams.add(res);
    keepStreamAlive(res);
    const initial: TaskReviewStreamEvent = { type: "snapshot", snapshot: opts.lazyTranscript ? lazyTranscriptSnapshot(snap) : snap };
    res.write(JSON.stringify(initial) + "\n");
  }

  async start(
    projectKey: string,
    sessionId: string,
    opts: {
      model?: string | undefined;
      verifyUi?: boolean | undefined;
      uiVerifyMode?: TaskReviewBrowserMode | undefined;
      effort?: TaskReviewEffort | undefined;
      lane?: TaskReviewLane | undefined;
    } = {},
  ): Promise<{ ok: true; reviewId: string; model: string }> {
    if (this.disposed) throw new ProjectChatError(503, "Review service is unavailable.");
    const task = this.deps.getTask(projectKey, sessionId);
    if (!task) throw new ProjectChatError(404, "Unknown task session.");
    if (isTaskMerged(task)) {
      throw new ProjectChatError(
        409,
        task.landed
          ? "Cannot review a merged task whose worktree has been removed."
          : "Cannot review a task whose pull request has already merged.",
      );
    }
    if (task.running) throw new ProjectChatError(409, "Cannot start a review while the task is actively running.", TASK_BUSY);
    const key = taskKey(projectKey, sessionId);
    if (this.active.has(key)) throw new ProjectChatError(409, "A review is already running for this task.", REVIEW_RUNNING);
    for (const postKey of this.postingPr) {
      if (postKey.startsWith(`${key}\u0000`)) {
        throw new ProjectChatError(409, "Cannot start a review while posting a review to a pull request.");
      }
    }
    this.requireReviewSlot();

    await this.deps.beforeStart?.(projectKey, sessionId);
    let started = false;
    try {
      await this.deps.beforeReview?.(projectKey, sessionId);
      // The review reads the copy's HEAD, and the commit count everywhere else is the task branch's. They
      // are the same commit only while the copy is on that branch; when it is not, that is the fault to name.
      const on = await copyBranch(task.folder, this.deps.git ?? runGit);
      if (on !== undefined && on !== task.branch) {
        throw new ProjectChatError(409, `${offBranchSentence(task.branch, on)} ${OFF_BRANCH_FIX}`);
      }
      const [gitState, models, project] = await Promise.all([
        this.readGitState(task, { freshBase: true }),
        this.deps.getAvailableModels(),
        this.deps.projectSettings?.(projectKey),
      ]);
      if (!gitState.base || !gitState.headSha || gitState.commitCount === 0) {
        throw new ProjectChatError(409, "This task has no commits to review yet.");
      }

      const git = this.deps.git ?? runGit;
      const base = gitState.base;
      const diffHash = await computeFeatureDiffHash(task.folder, base.ref, git);
      const mergeBase = base.confirmed && diffHash ? await this.mergeBase(task, base, gitState.headSha) : "";
      // What the branch has done since the newest review with a decision, read here because it settles
      // whether this run is a round at all, and nothing may be awaited after the re-check below.
      const reviewedBefore = lastDecidedReview(this.historyFor(key));
      const sinceReviewed = reviewedBefore && reviewedBefore.commitSha !== gitState.headSha
        ? await readChangesSinceReview(task.folder, base.ref, reviewedBefore.commitSha, gitState.headSha, git).catch(() => null)
        : null;
      // An earlier review that was shown something else covered nothing this one could build on.
      const earlierHolds = !reviewedBefore || await this.comparisonHolds(key, task, reviewedBefore, base, false) !== false;
      // Re-check after the final git await so a concurrent handoff cannot race the snapshot.
      const latestTask = this.deps.getTask(projectKey, sessionId);
      if (!latestTask || isTaskMerged(latestTask)) throw new ProjectChatError(409, "Task is no longer available for review.");
      if (latestTask.running) throw new ProjectChatError(409, "Cannot start a review while the task is actively running.", TASK_BUSY);
      if (this.active.has(key)) throw new ProjectChatError(409, "A review is already running for this task.", REVIEW_RUNNING);
      // Others may have started since it was asked above, and nothing is awaited before this one counts.
      this.requireReviewSlot();

      const settings = this.settingsStore.load();
      const authorModel = latestTask.lastCommitModel ?? latestTask.model ?? null;
      const availableIds = models.map((m) => m.id);
      let chosenModel: string | null;
      if (opts.model !== undefined) {
        const requested = opts.model.trim();
        if (!requested || !availableIds.includes(requested)) {
          throw new ProjectChatError(400, "Unknown reviewer model.");
        }
        chosenModel = requested;
      } else {
        chosenModel = pickReviewerModel({
          rankedModels: settings.rankedModels,
          availableModels: availableIds,
          authorModel,
          excludeAuthorProvider: settings.excludeAuthorProvider,
        });
      }
      const parsedModel = chosenModel ? parseProviderModel(chosenModel) : null;
      if (!chosenModel || !parsedModel) {
        throw new ProjectChatError(409, "No reviewer model is available.");
      }

      const existingHistory = this.historyFor(key);
      const previousMaxRound = existingHistory.reduce(
        (max, entry, idx) => Math.max(max, entry.round && entry.round > 0 ? entry.round : existingHistory.length - idx),
        0,
      );
      const wantsUi = (opts.verifyUi ?? settings.verifyUiByDefault) && gitState.uiFilesTouched;
      // The live check starts the project and runs commands, and a review has nobody to ask about them.
      const asksFirst = this.deps.autoApproves?.(parsedModel.provider) === false;
      if (wantsUi && asksFirst && opts.verifyUi) {
        throw new ProjectChatError(409, "The live UI check runs commands, and this reviewer's tool is set to ask you first. Untick the live check, or choose automatic approval for the tool in Settings → Permissions.");
      }
      const shouldVerifyUi = wantsUi && !asksFirst;
      const uiVerifyMode: TaskReviewBrowserMode = opts.uiVerifyMode ?? settings.uiVerifyMode ?? DEFAULT_UI_VERIFY_MODE;
      const requestedLane = opts.lane ?? reviewLane(project, latestTask);
      const effectiveLane: TaskReviewLane = requestedLane ?? gitState.suggestedLane;
      const effort: TaskReviewEffort = opts.effort !== undefined
        ? (opts.effort === "deep" ? "deep" : DEFAULT_REVIEW_EFFORT)
        : (requestedLane === "deep" ? "deep" : DEFAULT_REVIEW_EFFORT);
      // A re-review builds on the newest finished review of an earlier commit, when the same model ran it.
      // Another model reviews the whole task: what the earlier one passed has not had this one's look.
      const previousReview = lastDecidedReview(existingHistory);
      const previous =
        previousReview?.verdict && previousReview.verdict !== "comment" && earlierHolds &&
        previousReview.commitSha !== gitState.headSha && previousReview.model === chosenModel
          ? previousReview
          : undefined;
      // Merges of the base since that review. Only what is new is reviewed when the history could be
      // read; otherwise `since` stays null and the whole task is reviewed, as it was before.
      let since = previous && previous.id === reviewedBefore?.id ? sinceReviewed : null;
      const onlyResolutions = Boolean(since && since.commitRanges.length === 0 && since.resolutions.length > 0);
      // A conflict check is for work that was approved: the approval is what makes everything outside
      // the resolution already reviewed. With findings still open and no commit that answers them, the
      // task gets a normal review.
      const conflictCheck = onlyResolutions && previous?.verdict === "approve";
      // No merge at all is the ordinary re-review, and clean syncs alone leave nothing new to show.
      if (since && ((onlyResolutions && !conflictCheck) || since.resolutions.length + since.cleanSyncs === 0 ||
          since.resolutions.length + since.commitRanges.length === 0)) {
        since = null;
      }
      const run = withCoderEvidence(latestTask, {
        id: randomUUID(),
        revision: 1,
        // Not a round: it keeps the number of the approval it follows, so it cannot reach the round cap.
        round: conflictCheck ? Math.max(1, previousMaxRound) : previousMaxRound + 1,
        ...(conflictCheck ? { kind: "conflict_check" as const } : {}),
        commitSha: gitState.headSha,
        ...(diffHash ? { diffHash } : {}),
        model: chosenModel,
        authorModel,
        status: "running",
        verdict: null,
        summary: "",
        findings: [],
        ...(shouldVerifyUi ? { uiVerifyMode } : {}),
        effort,
        lane: effectiveLane,
        screenshots: [],
        messages: [],
        startedAt: new Date().toISOString(),
        finishedAt: null,
      }, existingHistory);
      this.setFreshnessCache(key, { headSha: run.commitSha, reviewId: run.id, stale: false, syncedWithBase: false });
      if (mergeBase) this.setComparisonCache(key, { reviewId: run.id, mergeBase, holds: true });

      const activeReview: ActiveReview = {
        folder: latestTask.folder,
        queuedMs: 0,
        run,
        replies: new Map(),
        tools: new Map(),
        toolStarts: new WeakMap(),
        children: new Set(),
        refused: [],
        driver: null,
        cancelEscalationTimer: null,
        canceling: false,
        timedOut: false,
        done: Promise.resolve(),
      };
      this.active.set(key, activeReview);
      started = true;
      this.recordTriedModel(key, run.commitSha, run.model);
      this.publish(key, { type: "status", reviewId: run.id, status: "running", run });

      activeReview.done = this.executeReview(key, activeReview, {
        projectKey,
        task: latestTask,
        baseRef: base.ref,
        baseName: base.name,
        provider: parsedModel.provider,
        modelId: parsedModel.modelId,
        shouldVerifyUi,
        uiVerifyMode,
        effort,
        instructions: reviewInstructions(settings.instructions, project),
        previous,
        since,
      });

      return { ok: true, reviewId: run.id, model: chosenModel };
    } finally {
      if (!started && !this.disposed && this.deps.onReviewFinished) {
        try {
          this.deps.onReviewFinished(projectKey, sessionId);
        } catch {
          /* Never mask start failure. */
        }
      }
    }
  }

  private spawnTracked(active: ActiveReview): ChatSpawnFn {
    return (req) => {
      const child = this.spawnCli(req);
      active.children.add(child);
      const cleanup = () => { active.children.delete(child); };
      child.once("close", cleanup);
      child.once("error", () => { if (child.pid === undefined) cleanup(); });
      return child;
    };
  }

  /** Starts a reviewer's CLI. While that CLI is waiting to update or updating, the start waits (the review's
   *  time limit has not begun) and the review says so; the CLI counts as Meridian's own until it is gone. */
  private async startReviewDriver(
    active: ActiveReview, key: string, run: TaskReviewRun, ctx: { provider: ChatProvider; modelId: string; task: TaskReviewInfo },
    req: Parameters<typeof createChatDriver>[0], readOnly: boolean,
  ): Promise<ChatDriver> {
    const abort = new AbortController();
    active.holdAbort = abort;
    // A cancel or a stop that came before this point had no wait to end: the review must not start one now,
    // nor say it is waiting for an update.
    if (active.canceling || this.disposed) throw new CliHoldAbortedError();
    const use = await this.deps.cliUse?.begin(ctx.provider, {
      kind: "review",
      signal: abort.signal,
      onHeld: (reason) => {
        const message: ProjectChatMessage = {
          id: randomUUID(), role: "notice",
          text: `${heldText(CLI_DISPLAY_NAMES[ctx.provider], reason)}. This review starts when the update is done.`,
        };
        run.messages.push(message);
        this.publish(key, { type: "message", reviewId: run.id, message: { ...message }, mode: "replace" });
      },
    });
    const spawn = this.spawnTracked(active);
    try {
      const driver = this.gated(await createChatDriver(
        req,
        (request) => {
          const child = spawn(request);
          use?.track(child);
          return child;
        },
        this.driverCallbacks(key, active, readOnly, readOnly ? lookHomeOf(ctx.provider, req.env) : null),
      ), key, run, ctx);
      if (use) void driver.exited.then(() => use.end(), () => use.end());
      return driver;
    } catch (error) {
      use?.end();
      throw error;
    }
  }

  private clearCancelEscalation(active: ActiveReview): void {
    if (!active.cancelEscalationTimer) return;
    clearTimeout(active.cancelEscalationTimer);
    active.cancelEscalationTimer = null;
  }

  private async closeActiveReviewDrivers(active: ActiveReview, bounded: boolean): Promise<void> {
    this.clearCancelEscalation(active);
    const current = active.driver;
    active.driver = null;
    const waits: Promise<void>[] = [];
    if (current) {
      current.close();
      waits.push(current.exited.catch(() => {}));
    }
    for (const child of [...active.children]) {
      waits.push(terminateChildProcess(child).catch(() => {}));
    }
    if (!waits.length) return;
    const allDone = Promise.allSettled(waits).then(() => {});
    if (bounded) {
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        allDone,
        new Promise<void>((resolve) => {
          closeTimer = setTimeout(resolve, TIMED_OUT_TEARDOWN_WAIT_MS);
          closeTimer.unref?.();
        }),
      ]);
      if (closeTimer) clearTimeout(closeTimer);
    } else {
      await allDone;
    }
  }

  cancel(projectKey: string, sessionId: string): void {
    const key = taskKey(projectKey, sessionId);
    const active = this.active.get(key);
    if (!active) throw new ProjectChatError(409, "No review is currently running for this task.");
    active.canceling = true;
    active.holdAbort?.abort();
    active.driver?.cancel();
    // If a wedged CLI ignores session/cancel or hangs during startup, escalate to process-tree kill.
    if (!active.cancelEscalationTimer) {
      active.cancelEscalationTimer = setTimeout(() => {
        active.cancelEscalationTimer = null;
        if (this.active.get(key) !== active) return;
        active.driver?.close();
        for (const child of [...active.children]) {
          void terminateChildProcess(child).catch(() => {});
        }
      }, CANCEL_ESCALATION_MS);
      active.cancelEscalationTimer.unref?.();
    }
  }

  async reply(
    projectKey: string,
    sessionId: string,
    opts: { reviewId: string; text: string },
  ): Promise<{ ok: true; reviewId: string }> {
    const key = taskKey(projectKey, sessionId);
    const text = opts.text.trim();
    if (!text) throw new ProjectChatError(400, "Follow-up text cannot be empty.");

    const checkAvailable = () => {
      if (this.disposed) throw new ProjectChatError(503, "Review service is unavailable.");
      const task = this.deps.getTask(projectKey, sessionId);
      if (!task) throw new ProjectChatError(404, "Unknown task session.");
      if (isTaskMerged(task)) {
        throw new ProjectChatError(
          409,
          task.landed
            ? "Cannot send follow-up to a merged task whose worktree has been removed."
            : "Cannot send follow-up to a task whose pull request has already merged.",
        );
      }
      if (task.running) throw new ProjectChatError(409, "Cannot send a review follow-up while the task is actively running.");
      if (this.active.has(key)) throw new ProjectChatError(409, "A review is already running for this task.", REVIEW_RUNNING);
      for (const postKey of this.postingPr) {
        if (postKey.startsWith(`${key}\u0000`)) {
          throw new ProjectChatError(409, "Cannot send a follow-up while posting a review to a pull request.");
        }
      }
      this.requireReviewSlot();

      const existing = this.historyFor(key).find((entry) => entry.id === opts.reviewId);
      if (!existing) throw new ProjectChatError(404, "Unknown review run.");
      if (existing.status !== "completed") {
        throw new ProjectChatError(409, "Follow-up steering is only available on completed reviews.");
      }
      const parsedModel = parseProviderModel(existing.model);
      if (!parsedModel) throw new ProjectChatError(409, "Reviewer model is no longer valid.");
      return { task, existing, parsedModel };
    };
    checkAvailable();
    await this.deps.beforeStart?.(projectKey, sessionId);
    // A coding turn, PR post or second question can win the race while pruning finishes.
    let available;
    try {
      available = checkAvailable();
    } catch (error) {
      if (!this.disposed) this.deps.onReviewFinished?.(projectKey, sessionId);
      throw error;
    }
    const { task, existing, parsedModel } = available;

    const userMessage: ProjectChatMessage = {
      id: randomUUID(),
      role: "user",
      text: text.slice(0, MAX_MESSAGE_CHARS),
    };
    const run: TaskReviewRun = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      followUpRunning: true,
      error: null,
      messages: [...existing.messages, userMessage].slice(-MAX_MESSAGES),
    };

    const activeReview: ActiveReview = {
      folder: task.folder,
      queuedMs: 0,
      run,
      replies: new Map(),
      tools: new Map(),
      toolStarts: new WeakMap(),
      children: new Set(),
      refused: [],
      driver: null,
      cancelEscalationTimer: null,
      canceling: false,
      timedOut: false,
      done: Promise.resolve(),
    };
    this.active.set(key, activeReview);
    this.persistRun(key, run);
    this.publish(key, { type: "status", reviewId: run.id, status: run.status, run });

    activeReview.done = this.executeFollowUp(key, activeReview, {
      task, projectKey, sessionId, userMessage,
      provider: parsedModel.provider,
      modelId: parsedModel.modelId,
      userText: text,
    });

    return { ok: true, reviewId: run.id };
  }

  async postToPr(
    projectKey: string,
    sessionId: string,
    reviewId: string,
  ): Promise<{ ok: true; reviewId: string; postedAt: string; postedUrl: string | null }> {
    if (this.disposed) throw new ProjectChatError(503, "Review service is unavailable.");
    const task = this.deps.getTask(projectKey, sessionId);
    if (!task) throw new ProjectChatError(404, "Unknown task session.");
    if (!task.pr || task.pr.state !== "open") {
      throw new ProjectChatError(409, "This task does not have an open GitHub pull request.");
    }
    const key = taskKey(projectKey, sessionId);
    if (this.active.has(key)) {
      throw new ProjectChatError(409, "Cannot post a review while a review or follow-up is running.");
    }
    const existing = this.historyFor(key).find((entry) => entry.id === reviewId);
    if (!existing) throw new ProjectChatError(404, "Unknown review run.");
    if (existing.status !== "completed") {
      throw new ProjectChatError(409, "Only completed reviews can be posted to a pull request.");
    }
    if (existing.postedAt) {
      throw new ProjectChatError(409, "This review has already been posted to the pull request.");
    }

    const postKey = `${key}\u0000${reviewId}`;
    if (this.postingPr.has(postKey)) {
      throw new ProjectChatError(409, "This review is already being posted to the pull request.");
    }
    this.postingPr.add(postKey);
    try {
      const body = formatReviewPrComment(existing);
      const result = await commentPullRequest(
        task.root,
        task.pr.number,
        body,
        this.deps.git ?? runGit,
        this.deps.gh ?? runGh,
      );
      if ("failed" in result) {
        throw new ProjectChatError(502, `Could not post review comment: ${result.failed}`);
      }
      const persistedRun = this.loadTaskHistory(key).find((entry) => entry.id === reviewId) ?? existing;
      const postedAt = new Date().toISOString();
      const postedUrl = result.url ?? task.pr.url ?? null;
      persistedRun.postedAt = postedAt;
      persistedRun.postedUrl = postedUrl;
      this.persistRun(key, persistedRun);
      if (!this.active.has(key)) {
        this.publish(key, { type: "status", reviewId: persistedRun.id, status: persistedRun.status, run: persistedRun });
      }
      return { ok: true, reviewId: persistedRun.id, postedAt, postedUrl };
    } finally {
      this.postingPr.delete(postKey);
    }
  }

  /** `lookHome`: the home of Meridian's a reviewing Antigravity runs in, where it keeps its long answers. */
  private driverCallbacks(key: string, active: ActiveReview, readOnly: boolean, lookHome: string | null = null): ChatDriverCallbacks {
    const { run } = active;
    return {
      onUsage: (counts) => recordTokenUsage(this.dataDir, key.split("\u0000")[0]!, run.model, counts, this.deps.log),
      onMessageDelta: (replyKey, chunk, mode, deltaOpts) => {
        if (this.active.get(key) !== active) return;
        const bounded = chunk.slice(0, MAX_MESSAGE_CHARS);
        let reply = active.replies.get(replyKey);
        if (!reply) {
          // The reviewer's words come before its tool calls: a full record gives up its oldest tool row for
          // a new message, so a verdict, or a withdrawal after it, is never the row left out. A review of a
          // large change can make hundreds of tool calls before its first word.
          if (run.messages.length >= MAX_MESSAGES && active.replies.size < MAX_MESSAGES) {
            const oldest = run.messages.findIndex((message) => message.role === "tool");
            if (oldest >= 0) {
              const [gone] = run.messages.splice(oldest, 1);
              for (const [toolId, row] of active.tools) if (row === gone) active.tools.delete(toolId);
            }
          }
          if (active.replies.size >= MAX_MESSAGES || run.messages.length >= MAX_MESSAGES) {
            active.wordsDropped = true;
            return;
          }
          reply = { id: randomUUID(), raw: "" };
          active.replies.set(replyKey, reply);
        }
        if (deltaOpts?.synthetic) reply.synthetic = true;
        const previous = run.messages.find((m) => m.id === reply.id);
        reply.raw = (mode === "replace" ? bounded : reply.raw + bounded).slice(0, MAX_MESSAGE_CHARS);
        const text = reply.raw;
        if (previous?.text === text || (!previous && !text)) return;
        const message: ProjectChatMessage = {
          id: reply.id,
          role: "assistant",
          text,
          model: run.model,
        };
        const appendFrom = mode === "append" && previous && text.startsWith(previous.text) ? previous.text.length : null;
        if (previous) previous.text = text;
        else run.messages.push(message);
        if (appendFrom !== null) {
          this.publish(key, {
            type: "message",
            reviewId: run.id,
            message: { ...message, text: text.slice(appendFrom) },
            mode: "append",
          });
        } else {
          this.publish(key, { type: "message", reviewId: run.id, message, mode: "replace" });
        }
      },
      onToolCall: (toolId, title, status, text, toolOpts) => {
        if (this.active.get(key) !== active) return;
        const existing = active.tools.get(toolId);
        if (existing) {
          if (title) existing.title = title;
          if (status) existing.status = status;
          settleToolDuration(existing, active.toolStarts.get(existing) ?? Date.now());
          if (text) {
            existing.text = toolOpts?.append
              ? (existing.text + text).slice(-MAX_TOOL_TEXT_CHARS)
              : text.slice(0, MAX_TOOL_TEXT_CHARS);
          }
          this.publish(key, { type: "message", reviewId: run.id, message: { ...existing }, mode: "replace" });
          return;
        }
        if (run.messages.length >= MAX_MESSAGES) return;
        const message: ProjectChatMessage = {
          id: randomUUID(),
          role: "tool",
          title: title || "Tool",
          status: status || "running",
          text: text.slice(0, MAX_TOOL_TEXT_CHARS),
        };
        active.tools.set(toolId, message);
        active.toolStarts.set(message, Date.now());
        settleToolDuration(message, Date.now());
        run.messages.push(message);
        this.publish(key, { type: "message", reviewId: run.id, message: { ...message }, mode: "replace" });
      },
      onPermission: (req) => {
        const pick = (...kinds: string[]) => kinds.flatMap((kind) => req.options.filter((option) => option.kind === kind))[0]?.id ?? null;
        // A review looks and does nothing else. A live UI check runs the project, which the person asked for.
        if (!readOnly) req.respond(pick("allow_always", "allow_once"));
        else if (isLookOnlyRequest(req, lookHome && run.cliSessionId ? { home: lookHome, sessionId: run.cliSessionId } : undefined)) {
          req.respond(pick("allow_once", "allow_always"));
        } else {
          // The CLI's own file reader may read what `read_file` may: a text file of this task's copy. Only this
          // one file was checked, so only this one read is allowed: a CLI that offers nothing but a lasting
          // permission is refused, or its later reads would never be asked about.
          const [projectKey = "", sessionId = ""] = key.split("\u0000");
          const once = pick("allow_once");
          void isCopyRead(req, this.deps.getTask(projectKey, sessionId)?.folder).catch(() => false).then((inCopy) => {
            if (inCopy && once) return req.respond(once);
            if (active.refused.length < MAX_MESSAGES) active.refused.push(req.title.replace(/\s+/g, " ").trim().slice(0, 300) || "a tool");
            req.respond(pick("reject_once", "reject_always"));
          });
        }
      },
      onSessionId: (sid) => {
        run.cliSessionId = sid;
      },
      onClose: () => {},
    };
  }

  /** A reviewer on a local model has the model made ready before each prompt, like any other turn. */
  private gated(driver: ChatDriver, key: string, run: TaskReviewRun, ctx: { modelId: string; task: TaskReviewInfo }): ChatDriver {
    return gateLocalTurns(driver, this.deps.localTurnGate, {
      modelId: ctx.modelId,
      label: () => `Review of ${ctx.task.title || "a task"}`,
      notice: ({ id, text, failed }) => {
        let message = run.messages.find((row) => row.id === id);
        if (message) message.text = text;
        else {
          message = { id, role: "notice", text };
          run.messages.push(message);
        }
        if (failed) message.status = "failed";
        this.publish(key, { type: "message", reviewId: run.id, message: { ...message }, mode: "replace" });
      },
    });
  }

  private async sendWithTimeout(
    active: ActiveReview,
    driver: ChatDriver,
    prompt: string,
    timeoutOverrideMs?: number,
  ): Promise<"finished" | "interrupted" | "cut-short"> {
    const timeoutMs = timeoutOverrideMs !== undefined
      ? Math.max(1, Math.floor(timeoutOverrideMs))
      : resolveReviewTimeoutMs(this.deps.reviewTimeoutMs);
    let stop: (() => number) | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        stop = taskTimeout(active.folder, timeoutMs, () => {
          active.timedOut = true;
          try { driver.cancel(); } catch { /* ignore */ }
          try { driver.close(); } catch { /* ignore */ }
          reject(new Error(`Review timed out after ${formatTimeoutDuration(timeoutMs)} and was stopped.`));
        });
      });
      return await Promise.race([driver.send(prompt, []), timeoutPromise]);
    } finally {
      active.queuedMs += stop?.() ?? 0;
    }
  }

  /**
   * A read-only reviewer that is refused a request can end its turn there without a word: the refusal reads
   * to it as the person stopping the review. It is asked once, on the same session and within the time the
   * review has left, to finish with what it has. Answers with how that turn ended, or null when nothing was
   * asked. Silence after it stays silence: it is never read as a verdict.
   */
  /**
   * Runs one reviewer request on the account in use and, when that account cannot serve it (its usage
   * limit, its payment, its login), again on the next available account with the same model. A reviewer
   * changes no files, so nothing of the failed attempt is kept: its rows are dropped, one notice says which
   * account stopped and which took over, and the request is asked afresh. Each account is asked at most
   * once. When none is left the error names each account and why, and only then is another model offered.
   */
  private async onAvailableAccount<T extends "finished" | "interrupted" | "cut-short">(
    active: ActiveReview, key: string, provider: ChatProvider, cwd: string,
    attempt: (account: { env: NodeJS.ProcessEnv; accountId: AccountId | undefined }) => Promise<T>,
  ): Promise<T> {
    const { run } = active;
    const tried = new Set<AccountId>();
    let moved: AccountId | undefined;
    for (;;) {
      const account = await this.deps.resolveAccountEnv(provider, cwd, moved);
      const kept = run.messages.length;
      const began = Date.now();
      let failure: AccountFailure | null = null;
      let thrown: unknown;
      let outcome: T | undefined;
      try {
        outcome = await attempt(account);
      } catch (error) {
        if (active.canceling || active.timedOut || this.disposed) throw error;
        failure = accountFailureOfError(error);
        if (!failure) throw error;
        thrown = error;
      }
      if (outcome === "finished") {
        // Some CLIs end the turn cleanly and say the account's failure as the reply.
        failure = classifyAccountReply(
          [...active.replies.values()]
            .filter(({ raw }) => raw.trim())
            .map(({ raw, synthetic }) => ({ text: raw, synthetic })),
          { requireSynthetic: provider === "claude" },
        );
      }
      if (!failure) {
        if (outcome !== "interrupted") await this.deps.accountServed?.(account.accountId, began).catch(() => {});
        return outcome as T;
      }
      const rolled = await this.deps.accountRollover?.(provider, account.accountId, failure, tried) ?? null;
      if (!rolled) throw thrown ?? new ChatBackendError(failure.said);
      if (!rolled.next) throw new ChatBackendError(rolled.notice);
      await this.closeActiveReviewDrivers(active, false);
      if (active.canceling || this.disposed) return "interrupted" as T;
      run.messages.length = kept;
      active.replies.clear();
      active.tools.clear();
      active.refused.length = 0;
      run.messages.push({ id: randomUUID(), role: "notice", text: rolled.notice });
      this.publish(key, { type: "status", reviewId: run.id, status: run.status, run });
      moved = rolled.next;
    }
  }

  private async askOnceAfterRefusal(
    active: ActiveReview,
    driver: ChatDriver,
    outcome: "finished" | "interrupted" | "cut-short",
    verifyUi: boolean,
    remainingMs: number,
  ): Promise<"finished" | "interrupted" | "cut-short" | null> {
    if (outcome !== "finished" || active.canceling || active.timedOut || this.disposed || remainingMs <= 0) return null;
    if (!active.refused.length || initialReplies(active.run.messages).length) return null;
    active.replies.clear();
    return this.sendWithTimeout(active, driver, buildReviewAfterRefusalPrompt({ refused: active.refused.length, verifyUi }), remainingMs);
  }

  private async executeReview(
    key: string,
    active: ActiveReview,
    ctx: {
      projectKey: string;
      task: TaskReviewInfo;
      baseRef: string;
      baseName: string;
      provider: ChatProvider;
      modelId: string;
      shouldVerifyUi: boolean;
      uiVerifyMode: TaskReviewBrowserMode;
      effort: TaskReviewEffort;
      instructions: string;
      previous?: TaskReviewRun | undefined;
      since?: ChangesSinceReview | null | undefined;
    },
  ): Promise<void> {
    const { run } = active;
    const git = this.deps.git ?? runGit;
    let screenshotDir: string | undefined;
    let driver: ChatDriver | null = null;
    let finalStatus: TaskReviewRun["status"] = "failed";
    let beforeDirty: Set<string> | null = null;
    let beforeRefs: GitRefsSnapshot | null = null;
    const [projectKey = "", sessionId = ""] = key.split("\u0000");
    // Read before the first look at the copy and again after the last one, so work that began anywhere
    // between the two looks is counted, also work that began and ended between them.
    const workBefore = this.deps.workInCopy?.(projectKey, sessionId) ?? null;
    try {
      if (ctx.shouldVerifyUi) {
        screenshotDir = await mkdtemp(join(tmpdir(), "meridian-review-"));
      }
      if (active.canceling || this.disposed) {
        finalStatus = "canceled";
        return;
      }
      // Read before the CLI starts, so a cancel that lands meanwhile is caught by the check below.
      const [diffContext, nameStatusRes, initialDirty, initialRefs] = await Promise.all([
        gatherReviewDiffContext(ctx.task.folder, ctx.baseRef, ctx.previous, git, ctx.since),
        git(["diff", "--name-status", "-z", `${ctx.baseRef}...HEAD`], ctx.task.folder, 30_000).catch(() => null),
        readPorcelainLines(ctx.task.folder, git),
        readGitRefsSnapshot(ctx.task.folder, ctx.task.branch, git),
      ]);
      if (initialDirty) beforeDirty = new Set(initialDirty);
      beforeRefs = initialRefs;
      if (diffContext.previous) run.incrementalFrom = diffContext.previous.commitSha;

      const tamperRead: TamperDiffReadResult = !diffContext.previous && diffContext.diff !== undefined
        ? { diff: diffContext.diff, truncated: false, failed: false }
        : await readFullDiffForTamperCheck(ctx.task.folder, ctx.baseRef, git);
      const nameStatusOk = Boolean(nameStatusRes && nameStatusRes.code === 0);
      const nameStatusText = nameStatusOk ? nameStatusRes!.stdout : "";
      const tamperWarnings = detectTestTampering(nameStatusText, tamperRead.diff);
      if (tamperRead.truncated) {
        tamperWarnings.push(
          "Integrity scan covered only part of the diff (diff too large); check skipped tests and suppressions by hand.",
        );
      } else if (tamperRead.failed || !nameStatusOk) {
        tamperWarnings.push(
          "Integrity scan could not read the full diff; check deleted tests, gates, skipped tests, and suppressions by hand.",
        );
      }
      if (tamperWarnings.length > 0) run.tamperWarnings = tamperWarnings;

      const readOnly = !ctx.shouldVerifyUi;
      const repoReviewRules = await readRepoReviewGuidance(ctx.task.folder, ctx.baseRef, git);

      const prompt = buildReviewPrompt({
        ...diffContext,
        uiHarnessCommand: ctx.shouldVerifyUi ? detectUiHarnessCommand(ctx.task.folder) : undefined,
        baseRef: ctx.baseRef,
        baseName: ctx.baseName,
        branch: ctx.task.branch,
        title: ctx.task.title,
        requests: ctx.task.requests,
        originalRequestLost: ctx.task.originalRequestLost,
        laterRequestsDropped: ctx.task.laterRequestsDropped,
        latestAssistantReply: ctx.task.latestAssistantReply,
        tamperWarnings,
        verifyUi: ctx.shouldVerifyUi,
        uiVerifyMode: ctx.uiVerifyMode,
        effort: ctx.effort,
        round: run.round,
        screenshotDir,
        instructions: ctx.instructions,
        repoReviewRules,
      });

      const reviewTimeoutMs = resolveReviewTimeoutMs(this.deps.reviewTimeoutMs);
      const deadline = performance.now() + reviewTimeoutMs;
      const remaining = () => deadline + active.queuedMs - performance.now();
      // The same model reviews on the next available account before another model is offered.
      const firstOutcome = await this.onAvailableAccount(active, key, ctx.provider, ctx.task.folder, async (account) => {
        run.cliAccountId = account.accountId ?? null;
        const started = await this.startReviewDriver(active, key, run, ctx, {
          provider: ctx.provider,
          cwd: ctx.task.folder,
          env: { ...account.env, ...TRUE_HISTORY_ENV },
          modelId: ctx.modelId,
          readOnly,
        }, readOnly);
        active.driver = started;
        if (active.canceling || this.disposed) return "interrupted";
        return this.sendWithTimeout(active, started, prompt, remaining());
      });
      driver = active.driver;
      if (!driver || firstOutcome === "interrupted") {
        finalStatus = "canceled";
        return;
      }
      const askedAgain = await this.askOnceAfterRefusal(active, driver, firstOutcome, ctx.shouldVerifyUi, remaining());
      const outcome = askedAgain ?? firstOutcome;
      if (active.canceling || this.disposed || outcome === "interrupted") {
        finalStatus = "canceled";
      } else if (!initialReplies(run.messages).length) {
        // Nothing to read is not a review with an unclear verdict: it failed, and another model may not.
        finalStatus = "failed";
        run.error = noAnswerError(active.refused);
      } else if (outcome === "cut-short") {
        finalStatus = "failed";
        run.error = "The reviewer stopped before finishing the review. Re-review for a complete decision.";
      } else {
        const initialMessages = initialReplies(run.messages);
        let parsed = parseReviewVerdictBlock(initialMessages);
        // Never a verdict from part of what the reviewer wrote.
        if (active.wordsDropped && parsed.resultIssue !== MESSAGE_LIMIT) {
          parsed = { verdict: null, resultIssue: MESSAGE_LIMIT, findings: [], summary: parsed.summary };
        }
        const hitMessageLimit =
          Boolean(active.wordsDropped) ||
          run.messages.length >= MAX_MESSAGES ||
          initialMessages.length >= MAX_MESSAGES ||
          initialMessages.some((reply) => reply.length >= MAX_MESSAGE_CHARS);
        const remainingMs = remaining();
        if (
          outcome === "finished" &&
          // At most one extra turn per review: a reviewer that was asked to finish is not asked for a repair.
          askedAgain === null &&
          !active.canceling &&
          !active.timedOut &&
          !this.disposed &&
          parsed.verdict === null &&
          parsed.resultIssue !== WITHDRAWN_APPROVAL &&
          parsed.resultIssue !== CONFLICTING_DECISIONS &&
          parsed.resultIssue !== UNCLEAR_FOLLOWUP &&
          initialMessages.length > 0 &&
          !hitMessageLimit &&
          remainingMs > 0
        ) {
          const messageCountBeforeRepair = run.messages.length;
          active.replies.clear();
          const repairPrompt = buildReviewVerdictRepairPrompt({
            resultIssue: parsed.resultIssue || "The verdict block was missing or invalid.",
            verifyUi: ctx.shouldVerifyUi,
          });
          try {
            const repairOutcome = await this.sendWithTimeout(active, driver, repairPrompt, remainingMs);
            if (active.canceling || this.disposed) {
              finalStatus = "canceled";
              return;
            }
            if (repairOutcome === "finished") {
              const repairReplies = initialReplies(run.messages.slice(messageCountBeforeRepair));
              if (repairReplies.length > 0) {
                const repaired = parseReviewVerdictBlock(repairReplies);
                if (repaired.verdict !== null) {
                  parsed = repaired;
                }
              }
            }
          } catch (repairErr) {
            if (active.canceling || this.disposed) {
              finalStatus = "canceled";
              return;
            }
            this.deps.log?.(
              `[review] verdict repair turn did not succeed for ${key}: ${repairErr instanceof Error ? repairErr.message : String(repairErr)}`,
            );
          }
        }
        Object.assign(run, parsed);
        finalStatus = "completed";
      }
    } catch (error) {
      if ((active.canceling || this.disposed) && !active.timedOut) {
        finalStatus = "canceled";
      } else {
        finalStatus = "failed";
        const msg = error instanceof ChatBackendError && error.said
          ? error.said
          : error instanceof Error
            ? error.message
            : String(error);
        run.error = msg || "Review failed.";
        this.publish(key, { type: "error", reviewId: run.id, message: run.error });
      }
    } finally {
      if (driver && !active.driver) active.driver = driver;
      await this.closeActiveReviewDrivers(active, active.timedOut);
      if (screenshotDir) {
        run.screenshots = collectScreenshots(screenshotDir);
        await rm(screenshotDir, { recursive: true, force: true }).catch(() => {});
      }
      const [afterDirty, afterRefs] = await Promise.all([
        readPorcelainLines(ctx.task.folder, git),
        readGitRefsSnapshot(ctx.task.folder, ctx.task.branch, git),
      ]);
      const changed = copyChanges(beforeDirty, afterDirty, beforeRefs, afterRefs);
      const workAfter = this.deps.workInCopy?.(projectKey, sessionId) ?? null;
      const taskWorked = Boolean(workAfter && (workAfter.active || workBefore?.active || workAfter.started !== workBefore?.started));
      if (finalStatus === "completed" && (changed.files.length || changed.refs.length)) {
        if (!taskWorked && ctx.shouldVerifyUi) {
          // Nobody else was at work and this reviewer could run commands: the change is its own, and a
          // review that changed what it was reviewing is not a review.
          finalStatus = "failed";
          run.verdict = null;
          delete run.recommendation;
          run.error = reviewerWroteSentence(changed);
        } else {
          // The result is kept: it is a finished review of the commit it started on. It is out of date
          // from here on, because the reviewer may have read files after they changed.
          run.changedDuring = taskWorked ? "task" : "files";
          delete run.cleanMergeVerified;
          delete run.verifiedHeadSha;
        }
      } else if (finalStatus === "completed" && beforeDirty?.size) {
        // Loose before the review started: the task's own files, and outside what was reviewed.
        run.dirtyWarning = looseFilesSentence([...beforeDirty].map((line) => line.slice(3)), run.commitSha);
      }
      if (finalStatus === "failed" && isFallbackEligibleReviewError(run.error)) {
        const availableModels = await this.deps.getAvailableModels()
          .then((list) => list.map((m) => m.id))
          .catch(() => [] as string[]);
        run.nextFallbackModel = this.computeNextFallbackModel(
          key,
          run.commitSha,
          run.authorModel,
          availableModels,
          run.model,
        );
      }
      run.status = finalStatus;
      run.revision = (run.revision ?? 0) + 1;
      run.finishedAt = new Date().toISOString();
      this.active.delete(key);
      this.persistRun(key, run);
      this.publish(key, { type: "status", reviewId: run.id, status: run.status, run });
      if (!this.disposed && this.deps.onReviewFinished) {
        const sep = key.indexOf("\u0000");
        if (sep > 0) {
          try {
            this.deps.onReviewFinished(key.slice(0, sep), key.slice(sep + 1));
          } catch {
            /* Never break review teardown. */
          }
        }
      }
      if (!this.disposed && this.active.size === 0 && this.deps.onIdle) {
        try {
          this.deps.onIdle();
        } catch {
          /* Never break review teardown. */
        }
      }
    }
  }

  private async executeFollowUp(
    key: string,
    active: ActiveReview,
    ctx: {
      task: TaskReviewInfo;
      projectKey: string;
      sessionId: string;
      userMessage: ProjectChatMessage;
      provider: ChatProvider;
      modelId: string;
      userText: string;
    },
  ): Promise<void> {
    const { run } = active;
    const pendingId = randomUUID();
    const record = async (messages: ProjectChatMessage[]) => {
      try {
        await this.deps.onFollowUpMessages?.(ctx.projectKey, ctx.sessionId, messages);
      } catch {
        this.deps.log?.("[review] could not copy reviewer messages to the task transcript");
      }
    };
    await record([
      { ...ctx.userMessage, role: "notice", status: "reviewer-question" },
      { id: pendingId, role: "notice", status: "reviewer-pending", model: run.model, text: "Answering…" },
    ]);
    const messageCountBeforeTurn = run.messages.length;
    const git = this.deps.git ?? runGit;
    const [base, headRes] = await Promise.all([
      this.bases.read(ctx.task),
      git(["rev-parse", "HEAD"], ctx.task.folder).catch(() => null),
    ]);
    const staleHeadSha = headRes && headRes.code === 0 ? headRes.stdout.trim() || null : null;
    let interrupted = false;

    const closeActiveDriver = async (bounded = false): Promise<void> => {
      await this.closeActiveReviewDrivers(active, bounded);
    };

    let attemptedResume = false;
    type ReviewAccount = { env: NodeJS.ProcessEnv; accountId: AccountId | undefined };
    const runAttempt = async (resumeId: string | undefined, account: ReviewAccount): Promise<"finished" | "interrupted" | "cut-short"> => {
      const { accountId } = account;
      const env = { ...account.env, ...TRUE_HISTORY_ENV };
      if (active.canceling || this.disposed) return "interrupted";
      // An absent field is a legacy run with unknown ownership. Only an explicit
      // null records an unbound launch. Fresh sessions get the stored review context.
      if (run.cliAccountId !== (accountId ?? null)) {
        resumeId = undefined;
        run.cliSessionId = null;
        run.cliAccountId = accountId ?? null;
      }
      attemptedResume = Boolean(resumeId);

      const driver = await this.startReviewDriver(active, key, run, ctx, {
        provider: ctx.provider,
        cwd: ctx.task.folder,
        env,
        modelId: ctx.modelId,
        resumeId,
        readOnly: true,
      }, true);
      active.driver = driver;
      if (active.canceling || this.disposed) return "interrupted";

      // Codex and ACP drivers silently start a fresh session when resume is refused, reporting the
      // new session id via onSessionId before createChatDriver resolves. Only treat the session as
      // resumed when the active session id still matches the requested resumeId.
      const actuallyResumed = Boolean(resumeId) && run.cliSessionId === resumeId;

      const prompt = buildReviewFollowUpPrompt({
        run,
        baseRef: base?.ref ?? "HEAD",
        branch: ctx.task.branch,
        title: ctx.task.title,
        userText: ctx.userText,
        resumedSession: actuallyResumed,
        staleHeadSha,
      });
      return this.sendWithTimeout(active, driver, prompt);
    };

    try {
      // The reviewer answers on the next available account, with the same model, when its own cannot serve
      // it: a session on another account is a new one and gets the stored review (see `runAttempt`).
      const outcome = await this.onAvailableAccount(active, key, ctx.provider, ctx.task.folder, async (account) => {
        try {
          return await runAttempt(run.cliSessionId ?? undefined, account);
        } catch (err) {
          const canRetryFresh = Boolean(
            attemptedResume &&
            !(err instanceof ClaudeReviewOptionsError) &&
            !active.canceling &&
            !active.timedOut &&
            !this.disposed &&
            active.replies.size === 0 &&
            // An account that cannot serve the request cannot serve a new session either.
            !accountFailureOfError(err),
          );
          if (!canRetryFresh) throw err;
          await closeActiveDriver();
          run.cliSessionId = null;
          return runAttempt(undefined, account);
        }
      });

      interrupted = outcome === "interrupted";
      if (outcome === "cut-short") run.error = "The reviewer stopped before finishing the answer.";
    } catch (error) {
      if ((!active.canceling && !this.disposed) || active.timedOut) {
        const msg = error instanceof ChatBackendError && error.said
          ? error.said
          : error instanceof Error
            ? error.message
            : String(error);
        run.error = msg || "Follow-up failed.";
        this.publish(key, { type: "error", reviewId: run.id, message: run.error });
      }
    } finally {
      await closeActiveDriver(active.timedOut);
      // A question changes no verdict, and the reviewer answering it has no tool that writes: whatever
      // the copy does meanwhile is the task's business, so the copy is not compared here.
      // Never apply a verdict block from a discussion, even if the reviewer emits one.
      const answers = run.messages.slice(messageCountBeforeTurn)
        .filter((message) => message.role === "assistant" && message.text.trim());
      if (!run.error && (interrupted || active.canceling || this.disposed)) run.error = "Question canceled.";
      if (!run.error && !answers.length) run.error = "The reviewer returned no answer.";
      // A canceled or failed attempt may contain only preliminary progress. The Review panel
      // retains its partial stream, but it must not look like a finished answer in the chat.
      if (run.error) {
        await record([{ id: pendingId, role: "notice", model: run.model, status: "reviewer-error", text: run.error }]);
      } else {
        await record(answers.map((answer, index) => ({
          ...answer, id: index === 0 ? pendingId : answer.id, role: "notice", status: "reviewer-answer",
        })));
      }
      delete run.followUpRunning;
      run.revision = (run.revision ?? 0) + 1;
      this.active.delete(key);
      this.persistRun(key, run);
      this.publish(key, { type: "status", reviewId: run.id, status: run.status, run });
      if (!this.disposed && this.deps.onReviewFinished) {
        const sep = key.indexOf("\u0000");
        if (sep > 0) {
          try {
            this.deps.onReviewFinished(key.slice(0, sep), key.slice(sep + 1));
          } catch {
            /* Never break review teardown. */
          }
        }
      }
      if (!this.disposed && this.active.size === 0 && this.deps.onIdle) {
        try {
          this.deps.onIdle();
        } catch {
          /* Never break review teardown. */
        }
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.sidecarSaveTimer) {
      clearTimeout(this.sidecarSaveTimer);
      this.sidecarSaveTimer = null;
    }
    if (this.sidecarDirty) {
      void this.flushSidecar();
    }
    this.disposed = true;
    const pending: Promise<void>[] = [...this.warmingKeys.values(), this.sidecarWriteQueue];
    for (const active of this.active.values()) {
      active.canceling = true;
      active.holdAbort?.abort();
      this.clearCancelEscalation(active);
      active.driver?.cancel();
      active.driver?.close();
      for (const child of [...active.children]) {
        void terminateChildProcess(child).catch(() => {});
      }
      pending.push(active.done);
    }
    for (const set of this.streams.values()) {
      for (const res of set) {
        try { res.end(); } catch { /* ignore */ }
      }
      set.clear();
    }
    this.streams.clear();
    await Promise.allSettled(pending);
    this.historyCache.clear();
    this.unsavedRuns.clear();
    this.summaryCache.clear();
    this.sidecarEntries.clear();
    this.warmingKeys.clear();
    this.keyVersion.clear();
    this.readFailureCache.clear();
    this.freshnessCache.clear();
    this.laneCache.clear();
    this.comparisonCache.clear();
    this.headCache.clear();
    this.comparedAt.clear();
  }
}
