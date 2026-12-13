/**
 * A task's visual proof: screenshots written by the project's own `review:ui`
 * script, run in the task's copy against a preview of that copy.
 *
 * The Bridge serves the copy with the preview runner, runs the script with the
 * address to open and a folder to write PNG files into, keeps the files under
 * the Bridge's data folder, and tears both process trees down. Screenshots are
 * files on disk with a small manifest beside them; the chat store holds
 * nothing of them.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskPreviewCommandSource, TaskPreviewStatus } from "../../../../shared/contracts/preview.js";
import type { TaskVisualProofShot } from "../../../../shared/contracts/visual-proof.js";
import { killProcessTreeAndWait, killTreeCommand, scrubChildEnv } from "../bounded-spawn.js";
import { previewSupervisorInvocation, type PreviewChild, type PreviewSpawn, type PreviewStopReason } from "./preview.js";

export const VISUAL_PROOF_DIR_NAME = "task-visual-proof";
const MANIFEST_FILE = "manifest.json";
export const MAX_PROOF_SHOTS = 8;
export const MAX_PROOF_SHOT_BYTES = 4 * 1024 * 1024;
export const MAX_PROOF_TOTAL_BYTES = 16 * 1024 * 1024;
const LOG_TAIL_CHARS = 8 * 1024;
const DEFAULT_HARNESS_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PREVIEW_WAIT_MS = 150_000;
const DEFAULT_POLL_MS = 250;
const EXIT_WAIT_MS = 5_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A screenshot's file name is used in a URL and a path: plain names only. */
const SHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.png$/;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-_]/g;

/** Environment the harness is given. Part of the `review:ui` contract; see TECHNICAL-GUIDE.md. */
export const PROOF_ENV = {
  screenshotDir: "MERIDIAN_REVIEW_SCREENSHOT_DIR",
  url: "MERIDIAN_REVIEW_URL",
  headless: "MERIDIAN_REVIEW_HEADLESS",
  killTree: "MERIDIAN_REVIEW_KILL_TREE",
} as const;

/** What the manifest file holds: the latest finished capture of one task. */
export interface StoredVisualProof {
  readonly commitSha: string;
  readonly capturedAt: string;
  readonly ok: boolean;
  readonly detail: string | null;
  readonly log: string;
  readonly shots: readonly TaskVisualProofShot[];
}

export interface VisualProofRequest {
  /** The task's copy. */
  readonly folder: string;
  readonly commitSha: string;
  /** The command that runs the project's `review:ui` script. */
  readonly harnessCommand: string;
  /** The project's preview command, when it has one. Without it the harness serves the copy itself. */
  readonly preview: { command: string; source: TaskPreviewCommandSource } | null;
}

/** The part of the preview runner a capture uses. */
export interface ProofPreview {
  status(key: string): TaskPreviewStatus;
  start(key: string, request: { cwd: string; command: string; source: TaskPreviewCommandSource }): Promise<TaskPreviewStatus>;
  stop(key: string, reason: PreviewStopReason): Promise<TaskPreviewStatus>;
}

export interface VisualProofDeps {
  readonly preview: ProofPreview;
  readonly spawn?: PreviewSpawn;
  readonly killTree?: (pid: number) => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly harnessTimeoutMs?: number;
  readonly previewWaitMs?: number;
  readonly pollMs?: number;
  readonly log?: (message: string) => void;
}

/** `01-task-review.png` reads as `Task review`. */
export function shotCaption(name: string): string {
  const words = name.replace(/\.png$/i, "").replace(/^\d+[-_.\s]*/, "").replace(/[-_.]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

function proofFolderName(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);
}

const spawnHarness: PreviewSpawn = ({ command, cwd, env }) => {
  // The same supervisor a preview runs under: a Bridge that is killed takes the harness, and the
  // browser it started, with it.
  const { file, args } = previewSupervisorInvocation(command);
  return nodeSpawn(file, args, { cwd, env, shell: false, windowsHide: true, detached: true, stdio: ["pipe", "pipe", "pipe"] });
};

interface Active {
  readonly commitSha: string;
  readonly abort: AbortController;
  readonly done: Promise<void>;
}

/** Runs one capture at a time and keeps the latest finished capture of each task on disk. */
export class VisualProofRunner {
  private readonly pending = new Map<string, VisualProofRequest>();
  private readonly active = new Map<string, Active>();
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly dataDir: string, private readonly deps: VisualProofDeps) {}

  private folder(key: string): string {
    return join(this.dataDir, VISUAL_PROOF_DIR_NAME, proofFolderName(key));
  }

  /** The key a capture's own preview runs under, apart from the preview a person started for the task. */
  private static captureKey(key: string): string {
    return `visual-proof\u0000${key}`;
  }

  isCapturing(key: string): boolean {
    return this.pending.has(key) || this.active.has(key);
  }

  /** True when a capture of exactly this commit is running or waiting for the task. */
  isCapturingCommit(key: string, commitSha: string): boolean {
    return this.pending.get(key)?.commitSha === commitSha || this.active.get(key)?.commitSha === commitSha;
  }

  /** The latest finished capture, or null when there is none or its manifest cannot be read. */
  read(key: string): StoredVisualProof | null {
    try {
      const raw: unknown = JSON.parse(readFileSync(join(this.folder(key), MANIFEST_FILE), "utf8"));
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.commitSha !== "string" || typeof obj.capturedAt !== "string") return null;
      const shots: TaskVisualProofShot[] = [];
      for (const item of Array.isArray(obj.shots) ? obj.shots : []) {
        const shot = item as Record<string, unknown> | null;
        if (!shot || typeof shot.name !== "string" || !SHOT_NAME.test(shot.name)) continue;
        shots.push({ name: shot.name, caption: shotCaption(shot.name), bytes: typeof shot.bytes === "number" ? shot.bytes : 0 });
      }
      return {
        commitSha: obj.commitSha,
        capturedAt: obj.capturedAt,
        ok: obj.ok === true,
        detail: typeof obj.detail === "string" ? obj.detail : null,
        log: typeof obj.log === "string" ? obj.log : "",
        shots,
      };
    } catch {
      return null;
    }
  }

  /** The file of one kept screenshot, or null when the task has no screenshot of that name. */
  imagePath(key: string, name: string): string | null {
    if (!SHOT_NAME.test(name)) return null;
    if (!this.read(key)?.shots.some((shot) => shot.name === name)) return null;
    const path = join(this.folder(key), name);
    return existsSync(path) ? path : null;
  }

  /** Queues a capture. A request for a task already waiting replaces the one waiting. */
  request(key: string, request: VisualProofRequest): void {
    if (this.disposed) return;
    const queued = this.pending.has(key);
    this.pending.set(key, request);
    if (queued) return;
    this.tail = this.tail.then(() => this.runNext(key)).catch((error: unknown) => {
      this.deps.log?.(`[visual-proof] capture failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Ends the task's capture, running or waiting, and resolves once its process trees are gone. */
  async cancel(key: string): Promise<void> {
    this.pending.delete(key);
    const active = this.active.get(key);
    if (!active) return;
    active.abort.abort();
    await active.done;
  }

  /** Deletes what is kept for a task. */
  async remove(key: string): Promise<void> {
    await this.cancel(key);
    try { rmSync(this.folder(key), { recursive: true, force: true }); } catch { /* nothing kept */ }
  }

  /** Resolves when nothing is running or waiting. */
  async idle(): Promise<void> {
    await this.tail;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.pending.clear();
    for (const active of this.active.values()) active.abort.abort();
    await Promise.allSettled([...this.active.values()].map((active) => active.done));
  }

  private async runNext(key: string): Promise<void> {
    const request = this.pending.get(key);
    if (!request || this.disposed) return;
    const abort = new AbortController();
    let finish: () => void = () => {};
    this.active.set(key, { commitSha: request.commitSha, abort, done: new Promise<void>((resolve) => { finish = resolve; }) });
    // Waiting ends once the capture is the running one, so a request made from here on queues another.
    this.pending.delete(key);
    try {
      await this.capture(key, request, abort.signal);
    } finally {
      this.active.delete(key);
      finish();
    }
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      timer.unref();
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** The address to capture: the preview a person already has up, else one started for the capture. */
  private async serve(
    key: string,
    request: VisualProofRequest,
    signal: AbortSignal,
  ): Promise<{ url: string | null; owned: boolean; failure: string | null; log: string }> {
    const mine = this.deps.preview.status(key);
    if (mine.state === "ready" && mine.url) return { url: mine.url, owned: false, failure: null, log: "" };
    if (!request.preview) return { url: null, owned: false, failure: null, log: "" };
    const captureKey = VisualProofRunner.captureKey(key);
    let status = await this.deps.preview.start(captureKey, { cwd: request.folder, ...request.preview });
    const deadline = Date.now() + (this.deps.previewWaitMs ?? DEFAULT_PREVIEW_WAIT_MS);
    while (status.state === "starting" && !signal.aborted && Date.now() < deadline) {
      await this.wait(this.deps.pollMs ?? DEFAULT_POLL_MS, signal);
      status = this.deps.preview.status(captureKey);
    }
    if (status.state === "ready" && status.url) return { url: status.url, owned: true, failure: null, log: "" };
    return {
      url: null,
      owned: true,
      failure: status.detail ?? "The preview server for the capture did not come up.",
      log: status.log,
    };
  }

  private async capture(key: string, request: VisualProofRequest, signal: AbortSignal): Promise<void> {
    const now = this.deps.now ?? (() => new Date());
    const captureKey = VisualProofRunner.captureKey(key);
    const staging = await mkdtemp(join(tmpdir(), "meridian-proof-"));
    let served: Awaited<ReturnType<VisualProofRunner["serve"]>> | undefined;
    try {
      served = await this.serve(key, request, signal);
      if (signal.aborted) return;
      if (served.failure) {
        this.save(key, staging, request, now(), `The task's copy could not be served for the capture: ${served.failure}`, served.log);
        return;
      }
      const ran = await this.runHarness(request, served.url, staging, signal);
      if (signal.aborted) return;
      this.save(key, staging, request, now(), ran.failure, ran.log);
    } finally {
      if (served?.owned) await this.deps.preview.stop(captureKey, "capture").catch(() => {});
      await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
  }

  private runHarness(
    request: VisualProofRequest,
    url: string | null,
    staging: string,
    signal: AbortSignal,
  ): Promise<{ failure: string | null; log: string }> {
    const timeoutMs = this.deps.harnessTimeoutMs ?? DEFAULT_HARNESS_TIMEOUT_MS;
    const killTree = this.deps.killTree ?? killProcessTreeAndWait;
    return new Promise((resolve) => {
      let log = "";
      let settled = false;
      let stopped: string | null = null;
      let timer: NodeJS.Timeout | undefined;
      const settle = (failure: string | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve({ failure, log: log.replace(ANSI, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "") });
      };
      let child: PreviewChild;
      try {
        child = (this.deps.spawn ?? spawnHarness)({
          command: request.harnessCommand,
          cwd: request.folder,
          env: {
            ...scrubChildEnv(this.deps.env ?? process.env, { stripHarnessNesting: true }),
            [PROOF_ENV.screenshotDir]: staging,
            [PROOF_ENV.headless]: "1",
            [PROOF_ENV.killTree]: killTreeCommand(),
            ...(url ? { [PROOF_ENV.url]: url } : {}),
          },
        });
      } catch (error) {
        settle(`The review:ui script could not be started: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const pid = child.pid;
      this.deps.log?.(`[visual-proof] review:ui started pid ${pid ?? "?"} in ${request.folder}`);
      /** Kills the harness and everything it started, then gives up waiting for its exit after a bound. */
      const stop = (why: string): void => {
        if (stopped !== null || settled) return;
        stopped = why;
        void (async () => {
          if (pid) await killTree(pid);
          const giveUp = setTimeout(() => settle(why), EXIT_WAIT_MS);
          giveUp.unref();
        })();
      };
      const onAbort = (): void => stop("The capture was stopped.");
      const onData = (chunk: Buffer | string): void => {
        log = (log + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-LOG_TAIL_CHARS);
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (error) => settle(`The review:ui script could not be started: ${error.message}`));
      child.on("exit", (code) => {
        if (stopped !== null) return settle(stopped);
        settle(code === 0 ? null : `The review:ui script ended with ${typeof code === "number" ? `exit code ${code}` : "no exit code"}.`);
      });
      timer = setTimeout(
        () => stop(`The review:ui script did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped.`),
        timeoutMs,
      );
      timer.unref();
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Moves the PNG files the harness wrote into the task's folder and writes the manifest beside them. */
  private save(
    key: string,
    staging: string,
    request: VisualProofRequest,
    at: Date,
    failure: string | null,
    log: string,
  ): void {
    const shots: TaskVisualProofShot[] = [];
    const picked: { name: string; data: Buffer }[] = [];
    let total = 0;
    let names: string[] = [];
    try { names = readdirSync(staging).sort(); } catch { /* the harness removed its folder */ }
    for (const name of names) {
      if (picked.length >= MAX_PROOF_SHOTS) break;
      if (!SHOT_NAME.test(name)) continue;
      try {
        const info = statSync(join(staging, name));
        if (!info.isFile() || info.size === 0 || info.size > MAX_PROOF_SHOT_BYTES || total + info.size > MAX_PROOF_TOTAL_BYTES) continue;
        const data = readFileSync(join(staging, name));
        if (!data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) continue;
        total += data.length;
        picked.push({ name, data });
        shots.push({ name, caption: shotCaption(name), bytes: data.length });
      } catch {
        // An unreadable file is not proof of anything.
      }
    }
    const detail = failure ?? (shots.length === 0 ? "The review:ui script finished without writing a PNG screenshot." : null);
    const stored: StoredVisualProof = {
      commitSha: request.commitSha,
      capturedAt: at.toISOString(),
      ok: failure === null && shots.length > 0,
      detail,
      log: detail ? log : "",
      shots,
    };
    // Built beside the kept folder and swapped in, so a reader never sees a manifest without its files.
    const folder = this.folder(key);
    const next = `${folder}.next`;
    try {
      rmSync(next, { recursive: true, force: true });
      mkdirSync(next, { recursive: true });
      for (const file of picked) writeFileSync(join(next, file.name), file.data);
      writeFileSync(join(next, MANIFEST_FILE), JSON.stringify(stored, null, 2));
      rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      renameSync(next, folder);
      this.deps.log?.(`[visual-proof] kept ${shots.length} screenshot${shots.length === 1 ? "" : "s"}${detail ? ` (${detail})` : ""}`);
    } catch (error) {
      rmSync(next, { recursive: true, force: true });
      this.deps.log?.(`[visual-proof] could not keep the capture: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
