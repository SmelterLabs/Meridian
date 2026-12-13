/**
 * A task's visual proof: screenshots the task's own session took of the change
 * it made.
 *
 * Each task has a drop folder under the Bridge's data folder, outside its copy
 * of the project. The session saves a few PNG files there; when its turn is
 * over the Bridge checks them, moves them into the kept folder beside it with a
 * small manifest naming the commit they belong to, and empties the drop folder.
 * Screenshots are files on disk; the chat store holds nothing of them.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskVisualProofShot } from "../../../../shared/contracts/visual-proof.js";

export const VISUAL_PROOF_DIR_NAME = "task-visual-proof";
/** The variable a task's CLI process finds its drop folder in. */
export const VISUAL_PROOF_DIR_ENV = "MERIDIAN_VISUAL_PROOF_DIR";
const INBOX_DIR = "inbox";
const KEPT_DIR = "kept";
const MANIFEST_FILE = "manifest.json";
export const MAX_PROOF_SHOTS = 8;
export const MAX_PROOF_SHOT_BYTES = 4 * 1024 * 1024;
export const MAX_PROOF_TOTAL_BYTES = 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A screenshot's file name is used in a URL and a path: plain names only. */
const SHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.png$/;

/** What the manifest file holds: the latest screenshots kept for one task. */
export interface StoredVisualProof {
  /** The commit the task's copy was on when the screenshots were taken in. */
  readonly commitSha: string;
  readonly capturedAt: string;
  readonly shots: readonly TaskVisualProofShot[];
}

/** `01-sidebar-hover.png` reads as `Sidebar hover`. */
export function shotCaption(name: string): string {
  const words = name.replace(/\.png$/i, "").replace(/^\d+[-_.\s]*/, "").replace(/[-_.]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

/** Everything kept for one task: its drop folder and its kept screenshots. Removed when the task is closed. */
export function visualProofTaskDir(dataDir: string, projectKey: string, sessionId: string): string {
  const name = createHash("sha256").update(`${projectKey}\u0000${sessionId}`, "utf8").digest("hex").slice(0, 32);
  return join(dataDir, VISUAL_PROOF_DIR_NAME, name);
}

/** The task's drop folder: where its session saves screenshots. Not inside the task's copy of the project. */
export function visualProofDropDir(dataDir: string, projectKey: string, sessionId: string): string {
  return join(visualProofTaskDir(dataDir, projectKey, sessionId), INBOX_DIR);
}

/** Creates the task's drop folder when it is missing and returns its path, or null when it cannot be made. */
export function ensureVisualProofDropDir(dataDir: string, projectKey: string, sessionId: string): string | null {
  const dir = visualProofDropDir(dataDir, projectKey, sessionId);
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

/** Keeps the latest screenshots of each task on disk and takes in what a task's session dropped. */
export class VisualProofStore {
  constructor(
    private readonly dataDir: string,
    private readonly deps: { readonly now?: () => Date; readonly log?: (message: string) => void } = {},
  ) {}

  dropDir(projectKey: string, sessionId: string): string {
    return visualProofDropDir(this.dataDir, projectKey, sessionId);
  }

  private keptDir(projectKey: string, sessionId: string): string {
    return join(visualProofTaskDir(this.dataDir, projectKey, sessionId), KEPT_DIR);
  }

  /** The kept screenshots, or null when there are none or the manifest cannot be read. */
  read(projectKey: string, sessionId: string): StoredVisualProof | null {
    try {
      const raw: unknown = JSON.parse(readFileSync(join(this.keptDir(projectKey, sessionId), MANIFEST_FILE), "utf8"));
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.commitSha !== "string" || typeof obj.capturedAt !== "string") return null;
      const shots: TaskVisualProofShot[] = [];
      for (const item of Array.isArray(obj.shots) ? obj.shots : []) {
        const shot = item as Record<string, unknown> | null;
        if (!shot || typeof shot.name !== "string" || !SHOT_NAME.test(shot.name)) continue;
        shots.push({ name: shot.name, caption: shotCaption(shot.name), bytes: typeof shot.bytes === "number" ? shot.bytes : 0 });
      }
      return shots.length > 0 ? { commitSha: obj.commitSha, capturedAt: obj.capturedAt, shots } : null;
    } catch {
      return null;
    }
  }

  /** The file of one kept screenshot, or null when the task has no screenshot of that name. */
  imagePath(projectKey: string, sessionId: string, name: string): string | null {
    if (!SHOT_NAME.test(name)) return null;
    if (!this.read(projectKey, sessionId)?.shots.some((shot) => shot.name === name)) return null;
    const path = join(this.keptDir(projectKey, sessionId), name);
    return existsSync(path) ? path : null;
  }

  /** True when the drop folder holds a file that is named like a screenshot. */
  hasDropped(projectKey: string, sessionId: string): boolean {
    try {
      return readdirSync(this.dropDir(projectKey, sessionId)).some((name) => SHOT_NAME.test(name));
    } catch {
      return false;
    }
  }

  /**
   * Takes in what the task's session dropped: the PNG files that pass the checks replace the kept
   * screenshots, stamped with `commitSha`, and the drop folder is emptied. With nothing usable dropped
   * the kept screenshots stay as they are. Returns how many were kept. Runs start to finish without a
   * pause, so two calls never work on the same files.
   */
  ingest(projectKey: string, sessionId: string, commitSha: string): number {
    const inbox = this.dropDir(projectKey, sessionId);
    let names: string[];
    try { names = readdirSync(inbox).sort(); } catch { return 0; }
    if (names.length === 0) return 0;

    const picked: { name: string; data: Buffer }[] = [];
    let total = 0;
    for (const name of names) {
      if (picked.length >= MAX_PROOF_SHOTS) break;
      if (!SHOT_NAME.test(name)) continue;
      try {
        // lstat, not stat: a link is not followed, so nothing outside the drop folder is ever read.
        const info = lstatSync(join(inbox, name));
        if (!info.isFile() || info.size === 0 || info.size > MAX_PROOF_SHOT_BYTES || total + info.size > MAX_PROOF_TOTAL_BYTES) continue;
        const data = readFileSync(join(inbox, name));
        if (data.length > MAX_PROOF_SHOT_BYTES || total + data.length > MAX_PROOF_TOTAL_BYTES) continue;
        if (!data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) continue;
        total += data.length;
        picked.push({ name, data });
      } catch {
        // An unreadable file is not proof of anything.
      }
    }

    let kept = 0;
    if (picked.length > 0) {
      const stored: StoredVisualProof = {
        commitSha,
        capturedAt: (this.deps.now ?? (() => new Date()))().toISOString(),
        shots: picked.map(({ name, data }) => ({ name, caption: shotCaption(name), bytes: data.length })),
      };
      // Built beside the kept folder and swapped in, so a reader never sees a manifest without its files.
      const folder = this.keptDir(projectKey, sessionId);
      const next = `${folder}.next`;
      try {
        rmSync(next, { recursive: true, force: true });
        mkdirSync(next, { recursive: true });
        for (const file of picked) writeFileSync(join(next, file.name), file.data);
        writeFileSync(join(next, MANIFEST_FILE), JSON.stringify(stored, null, 2));
        rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        renameSync(next, folder);
        kept = picked.length;
        this.deps.log?.(`[visual-proof] kept ${kept} screenshot${kept === 1 ? "" : "s"} for commit ${commitSha.slice(0, 7)}`);
      } catch (error) {
        try { rmSync(next, { recursive: true, force: true }); } catch { /* left for the next take-in */ }
        this.deps.log?.(`[visual-proof] could not keep the screenshots: ${error instanceof Error ? error.message : String(error)}`);
        // The dropped files stay where they are, for the next attempt.
        return 0;
      }
    } else {
      this.deps.log?.("[visual-proof] nothing in the drop folder was a usable PNG screenshot");
    }
    // The folder itself stays: the session was told its path once and may save there again.
    for (const name of names) {
      try { rmSync(join(inbox, name), { recursive: true, force: true }); } catch { /* taken in again next time */ }
    }
    return kept;
  }

  /** Deletes everything kept for a task, its drop folder included. */
  remove(projectKey: string, sessionId: string): void {
    try {
      rmSync(visualProofTaskDir(this.dataDir, projectKey, sessionId), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch { /* nothing kept */ }
  }
}
