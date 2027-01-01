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

  /** Every saved entry, for running them: a file that cannot be read runs nothing. */
  async list(): Promise<LocalModelCommand[]> {
    return this.saved().catch((error: unknown) => {
      if (!(error instanceof LocalModelCommandsUnreadableError)) throw error;
      this.log("[bridge] the local model commands could not be read");
      return [];
    });
  }

  /**
   * Every saved entry, for showing and changing them. A missing file is none; an entry that no longer passes
   * the checks is skipped. A file that is there and cannot be read is an error, never an empty list: an empty
   * list would be shown as no commands, and the next save would write that over the ones in the file.
   */
  async saved(): Promise<LocalModelCommand[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new LocalModelCommandsUnreadableError("Meridian could not read the file they are kept in. Try again in a moment.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.commands)) {
      this.log("[bridge] the local model commands file is not a list; no command runs until it is saved again");
      return [];
    }
    const seen = new Set<string>();
    const out: LocalModelCommand[] = [];
    for (const raw of parsed.commands.slice(0, MAX_LOCAL_MODEL_COMMANDS)) {
      const entry = parseEntry(raw, this.platform);
      if (entry === null || seen.has(key(entry.endpointId, entry.model))) {
        this.log("[bridge] a saved local model command was skipped because it is not valid");
        continue;
      }
      seen.add(key(entry.endpointId, entry.model));
      out.push(entry);
    }
    return out;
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

  /** Drops the entries of server rows that no longer exist. */
  async prune(rowIds: ReadonlySet<string>): Promise<void> {
    // Read and written in the queue, like `set`: a save that lands meanwhile is never written over.
    const run = this.queue.then(async () => {
      const entries = await this.list();
      const kept = entries.filter((entry) => rowIds.has(entry.endpointId));
      if (kept.length === entries.length) return;
      await replaceFileAtomic(this.path, `${JSON.stringify({ version: 1, commands: kept }, null, 2)}\n`, {
        ensureDir: true, description: "The local model commands file",
      });
    });
    this.queue = run.catch(() => undefined);
    await run;
  }
}
