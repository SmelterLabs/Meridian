/**
 * Start and stop commands for models on servers that run one model per process
 * (a plain llama.cpp `llama-server`, vLLM): there, loading a model means
 * starting a process and unloading it means stopping one.
 *
 * Saved in `local-model-commands.json` in the Bridge's data folder, replaced
 * atomically, one entry per server row and model. Never in the repository or
 * a project folder. What may be saved is checked here; who may save it (only a
 * browser on this computer) is checked by the route.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import type { LocalModelCommand, LocalModelProgram } from "../../../../shared/contracts/local-models.js";
import { replaceFileAtomic } from "../atomic-file.js";

export const LOCAL_MODEL_COMMANDS_FILE = "local-model-commands.json";
export const MAX_LOCAL_MODEL_COMMANDS = 64;
const MAX_ARGS = 128;
const MAX_ARG_LENGTH = 8192;
const MAX_PATH_LENGTH = 1024;

/** The file is there and could not be read. The message is shown to the user. */
export class LocalModelCommandsUnreadableError extends Error {}

/** A command that cannot be saved. The message is shown to the user. */
export class LocalModelCommandInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalModelCommandInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasControl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * An executable and its arguments. The path must be absolute, so nothing is
 * looked up on `PATH`, and on Windows it must name an `.exe`, so a script is
 * never handed to a shell to run.
 */
export function parseProgram(value: unknown, what: string, platform: NodeJS.Platform = process.platform): LocalModelProgram | null {
  if (value === null || value === undefined) return null;
  const invalid = (): never => {
    throw new LocalModelCommandInputError(
      `The ${what} command needs the full path of a program${platform === "win32" ? " (an .exe)" : ""} and its arguments, one by one.`,
    );
  };
  if (!isRecord(value) || typeof value.executable !== "string" || !Array.isArray(value.args)) return invalid();
  const executable = value.executable.trim();
  const absolute = platform === "win32" ? /^(?:[a-z]:[\\/]|\\\\)/i.test(executable) : isAbsolute(executable);
  if (!absolute || executable.length > MAX_PATH_LENGTH || hasControl(executable)) return invalid();
  if (platform === "win32" && !/\.exe$/i.test(executable)) return invalid();
  if (value.args.length > MAX_ARGS) {
    throw new LocalModelCommandInputError(`The ${what} command can have at most ${MAX_ARGS} arguments.`);
  }
  const args = value.args.map((arg) => {
    if (typeof arg !== "string" || arg.length > MAX_ARG_LENGTH || arg.includes("\u0000")) return invalid();
    return arg;
  });
  return { executable, args };
}

export interface CommandFields {
  readonly start: LocalModelProgram | null;
  readonly stop: LocalModelProgram | null;
  readonly group: string;
  readonly conflictPort: number | null;
}

/** The editable part of one entry: the commands, the group and the conflict port. */
export function parseCommandFields(value: unknown, platform: NodeJS.Platform = process.platform): CommandFields {
  if (!isRecord(value)) throw new LocalModelCommandInputError("The command must be an object.");
  const unknown = Object.keys(value).find((key) => !["start", "stop", "group", "conflictPort"].includes(key));
  if (unknown !== undefined) throw new LocalModelCommandInputError(`The command has an unknown field "${unknown}".`);
  const start = parseProgram(value.start, "start", platform);
  const stop = parseProgram(value.stop, "stop", platform);
  if (start === null && stop === null) throw new LocalModelCommandInputError("Enter a start command, a stop command or both.");
  const group = typeof value.group === "string" ? value.group.trim() : "";
  if (group.length === 0 || group.length > 128 || hasControl(group)) {
    throw new LocalModelCommandInputError("Enter a group name of up to 128 characters. Models in one group share hardware: only one runs at a time.");
  }
  let conflictPort: number | null = null;
  if (value.conflictPort !== undefined && value.conflictPort !== null) {
    if (typeof value.conflictPort !== "number" || !Number.isInteger(value.conflictPort) || value.conflictPort < 1 || value.conflictPort > 65_535) {
      throw new LocalModelCommandInputError("The conflict port must be a whole number from 1 to 65535.");
    }
    conflictPort = value.conflictPort;
  }
  return { start, stop, group, conflictPort };
}

/** The key of an entry: one server row and one model. */
function key(endpointId: string, model: string): string {
  return JSON.stringify([endpointId, model]);
}

function parseEntry(raw: unknown, platform: NodeJS.Platform): LocalModelCommand | null {
  if (!isRecord(raw) || typeof raw.endpointId !== "string" || typeof raw.model !== "string") return null;
  if (raw.endpointId.length === 0 || raw.model.length === 0 || raw.model.length > 512 || hasControl(raw.model)) return null;
  try {
    const { start, stop, group, conflictPort } = raw;
    return { endpointId: raw.endpointId, model: raw.model, ...parseCommandFields({ start, stop, group, conflictPort }, platform) };
  } catch (error) {
    if (error instanceof LocalModelCommandInputError) return null;
    throw error;
  }
}

export interface LocalModelCommandStoreOptions {
  readonly log?: (message: string) => void;
  readonly platform?: NodeJS.Platform;
}

interface ParsedCommandsFile {
  readonly commands: LocalModelCommand[];
  readonly invalidCount: number;
  readonly duplicateCount: number;
  readonly overflowCount: number;
}

const DAMAGED_COMMANDS_RECOVERY =
  `Fix the file, or rename it to keep a copy and start fresh, then click Try again.`;

function describeSkippedEntries({ invalidCount, duplicateCount, overflowCount }: ParsedCommandsFile): string | null {
  const issues = (invalidCount > 0 ? 1 : 0) + (duplicateCount > 0 ? 1 : 0) + (overflowCount > 0 ? 1 : 0);
  if (issues === 0) return null;
  if (issues > 1) {
    return (
      `Some entries in ${LOCAL_MODEL_COMMANDS_FILE} are not valid or exceed the ${MAX_LOCAL_MODEL_COMMANDS}-entry limit, ` +
      `so Meridian will not save over the file. Fix or remove them, or rename ${LOCAL_MODEL_COMMANDS_FILE} in Meridian's data folder ` +
      "to keep a copy and start fresh, then click Try again."
    );
  }
  if (invalidCount > 0) {
    const noun = invalidCount === 1 ? "1 saved command" : `${invalidCount} saved commands`;
    const verb = invalidCount === 1 ? "is" : "are";
    const target = invalidCount === 1 ? "that entry" : "those entries";
    return (
      `${noun} in ${LOCAL_MODEL_COMMANDS_FILE} ${verb} not valid, so Meridian will not save over the file. ` +
      `Fix or remove ${target}, or rename ${LOCAL_MODEL_COMMANDS_FILE} in Meridian's data folder to keep a copy and start fresh, then click Try again.`
    );
  }
  if (duplicateCount > 0) {
    const noun = duplicateCount === 1 ? "1 saved command" : `${duplicateCount} saved commands`;
    const verb = duplicateCount === 1 ? "is" : "are";
    const target = duplicateCount === 1 ? "the duplicate" : "the duplicates";
    return (
      `${noun} in ${LOCAL_MODEL_COMMANDS_FILE} ${verb} repeated, so Meridian will not save over the file. ` +
      `Remove ${target}, or rename ${LOCAL_MODEL_COMMANDS_FILE} in Meridian's data folder to keep a copy and start fresh, then click Try again.`
    );
  }
  return (
    `${LOCAL_MODEL_COMMANDS_FILE} has more than ${MAX_LOCAL_MODEL_COMMANDS} entries, so Meridian will not save over the file. ` +
    `Remove the extra entries, or rename ${LOCAL_MODEL_COMMANDS_FILE} in Meridian's data folder to keep a copy and start fresh, then click Try again.`
  );
}

export class LocalModelCommandStore {
  readonly path: string;
  private readonly log: (message: string) => void;
  private readonly platform: NodeJS.Platform;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(appDataDir: string, options: LocalModelCommandStoreOptions = {}) {
    this.path = join(appDataDir, LOCAL_MODEL_COMMANDS_FILE);
    this.log = options.log ?? ((message) => console.warn(message));
    this.platform = options.platform ?? process.platform;
  }

  /**
   * Reads and parses the file once. Missing is an empty list. An unreadable, non-JSON or
   * non-list file throws `LocalModelCommandsUnreadableError`; valid JSON lists keep valid
   * entries and count any invalid, repeated or excess ones so callers can either skip them
   * (when running) or refuse to save over them (when editing or pruning).
   */
  private async readDocument(): Promise<ParsedCommandsFile> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { commands: [], invalidCount: 0, duplicateCount: 0, overflowCount: 0 };
      }
      throw new LocalModelCommandsUnreadableError(
        `Meridian could not read ${LOCAL_MODEL_COMMANDS_FILE} in its data folder. Try again in a moment.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LocalModelCommandsUnreadableError(
        `${LOCAL_MODEL_COMMANDS_FILE} in Meridian's data folder is damaged, so Meridian will not save over it. ${DAMAGED_COMMANDS_RECOVERY}`,
      );
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.commands)) {
      throw new LocalModelCommandsUnreadableError(
        `${LOCAL_MODEL_COMMANDS_FILE} in Meridian's data folder is damaged, so Meridian will not save over it. ${DAMAGED_COMMANDS_RECOVERY}`,
      );
    }
    const seen = new Set<string>();
    const commands: LocalModelCommand[] = [];
    let invalidCount = 0;
    let duplicateCount = 0;
    let overflowCount = 0;
    for (const raw of parsed.commands) {
      const entry = parseEntry(raw, this.platform);
      if (entry === null) {
        invalidCount += 1;
        continue;
      }
      const entryKey = key(entry.endpointId, entry.model);
      if (seen.has(entryKey)) {
        duplicateCount += 1;
        continue;
      }
      seen.add(entryKey);
      if (commands.length >= MAX_LOCAL_MODEL_COMMANDS) {
        overflowCount += 1;
        continue;
      }
      commands.push(entry);
    }
    return { commands, invalidCount, duplicateCount, overflowCount };
  }

  /** Every saved entry, for running them: a damaged or unreadable file runs nothing; a valid list skips bad rows. */
  async list(): Promise<LocalModelCommand[]> {
    try {
      const doc = await this.readDocument();
      if (doc.invalidCount > 0 || doc.duplicateCount > 0 || doc.overflowCount > 0) {
        this.log("[bridge] a saved local model command was skipped because it is not valid");
      }
      return doc.commands;
    } catch (error) {
      if (!(error instanceof LocalModelCommandsUnreadableError)) throw error;
      this.log("[bridge] the local model commands could not be read");
      return [];
    }
  }

  /**
   * Every saved entry, for showing and changing them. A missing file is none. A file that is there
   * and cannot be read, is damaged, or has an invalid, repeated or excess entry is an error, never
   * a shortened or empty list: saving over it would drop what is in the file without a word.
   */
  async saved(): Promise<LocalModelCommand[]> {
    const doc = await this.readDocument();
    const problem = describeSkippedEntries(doc);
    if (problem !== null) throw new LocalModelCommandsUnreadableError(problem);
    return doc.commands;
  }

  /** The entry for one model on one server, or null. */
  async find(endpointId: string, model: string): Promise<LocalModelCommand | null> {
    return (await this.list()).find((entry) => entry.endpointId === endpointId && entry.model === model) ?? null;
  }

  /** Saves one model's commands, or removes them with `fields: null`. Answers with the whole list. */
  set(endpointId: string, model: string, fields: CommandFields | null): Promise<LocalModelCommand[]> {
    const run = this.queue.then(async () => {
      const others = (await this.saved()).filter((entry) => key(entry.endpointId, entry.model) !== key(endpointId, model));
      const next = fields ? [...others, { endpointId, model, ...fields }] : others;
      if (next.length > MAX_LOCAL_MODEL_COMMANDS) {
        throw new LocalModelCommandInputError(`At most ${MAX_LOCAL_MODEL_COMMANDS} models can have commands.`);
      }
      await replaceFileAtomic(this.path, `${JSON.stringify({ version: 1, commands: next }, null, 2)}\n`, {
        ensureDir: true,
        description: "The local model commands file",
      });
      return next;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Drops the entries of server rows that no longer exist. Leaves a damaged or partial file untouched. */
  async prune(rowIds: ReadonlySet<string>): Promise<void> {
    // Read and written in the queue, like `set`: a save that lands meanwhile is never written over.
    const run = this.queue.then(async () => {
      let doc: ParsedCommandsFile;
      try {
        doc = await this.readDocument();
      } catch (error) {
        if (!(error instanceof LocalModelCommandsUnreadableError)) throw error;
        this.log("[bridge] the local model commands could not be read");
        return;
      }
      if (doc.invalidCount > 0 || doc.duplicateCount > 0 || doc.overflowCount > 0) {
        this.log("[bridge] the local model commands file has invalid entries; leaving it untouched");
        return;
      }
      const kept = doc.commands.filter((entry) => rowIds.has(entry.endpointId));
      if (kept.length === doc.commands.length) return;
      await replaceFileAtomic(this.path, `${JSON.stringify({ version: 1, commands: kept }, null, 2)}\n`, {
        ensureDir: true, description: "The local model commands file",
      });
    });
    this.queue = run.catch(() => undefined);
    await run;
  }
}
