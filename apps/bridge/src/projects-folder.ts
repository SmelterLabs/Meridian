/**
 * The folder new projects are created in, and where a clone goes unless another parent is given.
 * It is a setting because it differs from one computer to the next: saved in
 * `projects-folder.json` in the Bridge's data folder, and `Projects` under the user's home until
 * one is saved. The interface reads it from `GET /projects/folder`, so the folder it shows and
 * the folder the Bridge creates in cannot differ.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ProjectsFolderSetting } from "../../../shared/contracts/projects-folder.js";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { mayExist } from "./earlier-install.js";

export type { ProjectsFolderSetting };

/** Where every install created projects before the folder became a setting. */
export const LEGACY_PROJECTS_FOLDER = String.raw`C:\Projects`;

const FILE_NAME = "projects-folder.json";
const MAX_LENGTH = 1024;

export class ProjectsFolderError extends Error {}

/** The projects folder settings file is there and could not be read or parsed. The message is shown to the user. */
export class ProjectsFolderUnreadableError extends Error {}

/** `Projects` under the user's home, or null when neither USERPROFILE nor HOME is set. */
export function defaultProjectsFolder(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = env.USERPROFILE?.trim() || env.HOME?.trim();
  return home ? join(home, "Projects") : null;
}

/** A folder a person typed, checked and made canonical. Throws `ProjectsFolderError` with a sentence. */
export function checkProjectsFolder(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new ProjectsFolderError("Enter a folder.");
  const folder = value.trim();
  if (folder.length > MAX_LENGTH || /[\r\n\0]/.test(folder)) throw new ProjectsFolderError("That folder path is not valid.");
  if (!isAbsolute(folder)) throw new ProjectsFolderError("Enter the full path of the folder, starting from the drive.");
  return resolve(folder);
}

export class ProjectsFolderStore {
  private readonly path: string;

  constructor(appDataDir: string, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.path = join(appDataDir, FILE_NAME);
  }

  /** The saved folder, or null when none is saved or the file cannot be understood. */
  private saved(): string | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      const folder = (parsed as { projectsFolder?: unknown } | null)?.projectsFolder;
      return typeof folder === "string" && folder.trim() && isAbsolute(folder.trim()) ? folder.trim() : null;
    } catch {
      return null;
    }
  }

  private assertWritable(): void {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new ProjectsFolderUnreadableError(
        `Meridian could not read ${FILE_NAME} in its data folder. Try again in a moment.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProjectsFolderUnreadableError(
        `${FILE_NAME} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ProjectsFolderUnreadableError(
        `${FILE_NAME} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
  }

  get(): ProjectsFolderSetting {
    const saved = this.saved();
    const defaultFolder = defaultProjectsFolder(this.env);
    const folder = saved ?? defaultFolder;
    if (!folder) throw new ProjectsFolderError("No projects folder is set and no home folder was found. Choose one in Settings → Projects.");
    return { folder, defaultFolder, saved: saved !== null };
  }

  /** Save a folder; null goes back to the default. */
  set(value: unknown): ProjectsFolderSetting {
    const body = value === null ? {} : { projectsFolder: checkProjectsFolder(value) };
    this.assertWritable();
    replaceFileAtomicSync(this.path, JSON.stringify(body, null, 2), { ensureDir: true });
    return this.get();
  }

  /**
   * Run once when the Bridge starts. An install that already had projects created them under
   * `LEGACY_PROJECTS_FOLDER`, so that folder is saved as its setting and nothing moves for it.
   * An install with no projects and one that has a settings file (even one saying "default") are
   * left alone. Returns true when the earlier folder was saved.
   */
  keepEarlierFolder(hadProjects: boolean): boolean {
    if (!hadProjects || mayExist(this.path)) return false;
    replaceFileAtomicSync(this.path, JSON.stringify({ projectsFolder: LEGACY_PROJECTS_FOLDER }, null, 2), { ensureDir: true });
    return true;
  }
}
