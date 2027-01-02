/**
 * Starter documents: the few files Meridian can write into a project when it is added.
 *
 * Writing them is the person's choice, made in the Add project dialog each time. The choice is on for
 * a brand-new project, which has nothing yet, and off for a folder that already exists (opened or
 * cloned): that folder is someone's repository, and what goes into it is theirs to say. Whichever
 * way the person last answered for an existing folder is remembered as the starting answer for the
 * next one, in `starter-docs.json` in the Bridge's data folder.
 *
 * What is written is short and names no one's way of working: `AGENTS.md`, the file AI coding tools
 * read, as headings to fill in, and a `.gitignore` of common build output. A person who wants their
 * own set puts those files in `starter-documents` in the Bridge's data folder: when that folder
 * holds any file, its files are the set, written under their own names.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StarterDocsSetting } from "../../../shared/contracts/starter-docs.js";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { mayExist } from "./earlier-install.js";

export type { StarterDocsSetting };

const FILE_NAME = "starter-docs.json";
const CUSTOM_FOLDER = "starter-documents";
const MAX_CUSTOM_FILES = 20;
const MAX_CUSTOM_BYTES = 256 * 1024;

/** One file to write: where it goes in the project, and its text before the project's name is filled in. */
export interface StarterDocument {
  readonly file: string;
  readonly text: string;
}

/** The built-in set: file in the project, and its template in `docs/templates/`. */
const BUILT_IN: readonly (readonly [string, string])[] = [
  ["AGENTS.md", "AGENTS-TEMPLATE.md"],
  [".gitignore", "GITIGNORE-TEMPLATE.md"],
];

export class StarterDocsError extends Error {}

/** The starter documents settings file is there and could not be read or parsed. The message is shown to the user. */
export class StarterDocsUnreadableError extends Error {}

/** The built-in starter documents, read from the repository's `docs/templates/`. */
export function builtInStarterDocuments(): StarterDocument[] {
  return BUILT_IN.map(([file, template]) => ({
    file,
    // A Windows checkout that converts line endings holds these templates with CRLF. What a new project is
    // given has plain line feeds whichever way Meridian itself was checked out.
    text: readFileSync(new URL("../../../docs/templates/" + template, import.meta.url), "utf8").replace(/\r\n/g, "\n"),
  }));
}

/** A name a starter document may be written under: one plain file name in the project's root. */
function isPlainFileName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && name !== "." && name !== ".." &&
    !/[\\/:*?"<>|\0]/.test(name) && !name.toLowerCase().startsWith(".git" + "/") && name.toLowerCase() !== ".git";
}

export class StarterDocsStore {
  private readonly path: string;
  private readonly customDir: string;

  constructor(appDataDir: string) {
    this.path = join(appDataDir, FILE_NAME);
    this.customDir = join(appDataDir, CUSTOM_FOLDER);
  }

  /** Whether an existing folder starts with the choice ticked. False until a person or the migration says otherwise. */
  existingFolders(): boolean {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return (parsed as { existingFolders?: unknown } | null)?.existingFolders === true;
    } catch {
      return false;
    }
  }

  /**
   * The person's own set, when their `starter-documents` folder holds any file: every plain file in
   * it, by name. Files that are too large, and anything that is not a plain file, are left out.
   */
  private customDocuments(): StarterDocument[] {
    let names: string[];
    try { names = readdirSync(this.customDir).sort(); } catch { return []; }
    const documents: StarterDocument[] = [];
    for (const name of names) {
      if (documents.length >= MAX_CUSTOM_FILES || !isPlainFileName(name)) continue;
      const full = join(this.customDir, name);
      try {
        const info = statSync(full);
        if (!info.isFile() || info.size > MAX_CUSTOM_BYTES) continue;
        documents.push({ file: name, text: readFileSync(full, "utf8") });
      } catch { /* unreadable: left out */ }
    }
    return documents;
  }

  /** The documents an add would write: the person's own set when they have one, otherwise the built-in one. */
  documents(): StarterDocument[] {
    const custom = this.customDocuments();
    return custom.length ? custom : builtInStarterDocuments();
  }

  get(): StarterDocsSetting {
    const custom = this.customDocuments();
    return {
      existingFolders: this.existingFolders(),
      files: (custom.length ? custom : builtInStarterDocuments()).map((document) => document.file),
      custom: custom.length > 0,
    };
  }

  private assertWritable(): void {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new StarterDocsUnreadableError(
        `Meridian could not read ${FILE_NAME} in its data folder. Try again in a moment.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StarterDocsUnreadableError(
        `${FILE_NAME} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new StarterDocsUnreadableError(
        `${FILE_NAME} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
  }

  /** Remember the starting answer for existing folders. */
  set(value: unknown): StarterDocsSetting {
    const existingFolders = (value as { existingFolders?: unknown } | null)?.existingFolders;
    if (typeof existingFolders !== "boolean") {
      throw new StarterDocsError("Send { existingFolders } as true or false.");
    }
    this.assertWritable();
    replaceFileAtomicSync(this.path, JSON.stringify({ existingFolders }, null, 2), { ensureDir: true });
    return this.get();
  }

  /**
   * Run once when the Bridge starts. An install from before the choice existed wrote starter
   * documents into every folder it added, so its starting answer for existing folders is saved as
   * ticked and adding a project there behaves as it did. A new install, and any install that
   * already has the settings file, is left alone. Returns true when the earlier behaviour was saved.
   */
  keepEarlierBehaviour(existingInstall: boolean): boolean {
    if (!existingInstall || mayExist(this.path)) return false;
    replaceFileAtomicSync(this.path, JSON.stringify({ existingFolders: true }, null, 2), { ensureDir: true });
    return true;
  }
}

/** What an add does when the request does not say: write them for a new project, ask the setting for an existing folder. */
export function starterDocsChoice(
  requested: unknown,
  newProject: boolean,
  store: Pick<StarterDocsStore, "existingFolders"> | undefined,
): boolean {
  if (typeof requested === "boolean") return requested;
  return newProject ? true : store?.existingFolders() ?? false;
}
