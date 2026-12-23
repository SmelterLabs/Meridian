/**
 * Provider settings for an OpenCode terminal whose folder has none.
 *
 * OpenCode learns its providers (the local model server and the other
 * endpoints Meridian knows) from an `opencode.json`. A terminal opened in a
 * project folder or a task's copy has no such file, so the model picked in the
 * New terminal dialog names a provider OpenCode has never heard of and it
 * falls back to its own default model.
 *
 * Before such a start is forwarded, the provider settings (the folder's own
 * `shared/opencode.seed.json`, else Meridian's) are written as the global
 * config of the private OpenCode home the Runtime gives that folder. Nothing
 * is written into the folder itself, so a project's working tree stays clean,
 * and a folder that carries its own `opencode.json` is left to speak for
 * itself. The Runtime still adds the picked model and permissions on top.
 *
 * The model servers running on this computer are added as providers of the
 * same file, generated from what detection finds at this start. That holds for
 * a folder with its own `opencode.json` too: its file is never touched, its
 * private home then carries the local providers alone, and OpenCode gives the
 * folder's file the last word on anything both define.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve as pathResolve } from "node:path";

import { replaceFileAtomicSync } from "./atomic-file.js";
import { opencodeHome } from "./child-env.js";
import { cleanGeneratedModels, mergeLocalProviders, type OpencodeProviderConfig } from "./local-models/provider.js";
import { meridianOpencodeSeedPath, OPENCODE_CONFIG_FILE, OPENCODE_SEED_PATH } from "./sessions/prepare-task.js";

export type OpencodeTerminalConfigResult =
  /** Not an OpenCode start, or the body names no folder. */
  | "not-opencode"
  /** The folder has its own `opencode.json` and no local model server is running; nothing written. */
  | "folder-config"
  /** No provider settings file exists anywhere; nothing written. */
  | "no-settings"
  /** The home already holds these settings. */
  | "current"
  | "written"
  | "failed";

export interface OpencodeTerminalConfigDeps {
  readonly env?: NodeJS.ProcessEnv;
  /** Where Meridian's own provider settings are read from (tests). */
  readonly meridianSettingsPath?: string;
  /**
   * The OpenCode providers of the local model servers running now, given the
   * folder's own configuration text (null when it has none).
   */
  readonly localProviders?: (folderConfig: string | null) => Promise<Record<string, OpencodeProviderConfig>>;
  readonly log?: (message: string) => void;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readFirst(paths: readonly string[]): Promise<string | null> {
  for (const path of paths) {
    try {
      return await readFile(path, "utf8");
    } catch {
      // missing or unreadable: try the next one
    }
  }
  return null;
}

/** The global config file of the private OpenCode home the Runtime derives from `cwd`. */
export function opencodeTerminalConfigPath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(opencodeHome(cwd, env), "config", "opencode", OPENCODE_CONFIG_FILE);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Applies the placeholder rule for a server's model ids and names to the
 * settings already in the folder's private home. A terminal may have written
 * them under a build without that rule, and every OpenCode start in the folder
 * reads them, a chat's included. Throws when a file that has to be changed
 * cannot be replaced.
 */
export function cleanOpencodeTerminalConfig(
  cwd: string,
  deps: Pick<OpencodeTerminalConfigDeps, "env" | "meridianSettingsPath"> = {},
): void {
  const target = opencodeTerminalConfigPath(cwd, deps.env);
  const current = readText(target);
  if (current === null) return;
  const seeds = [pathResolve(cwd, OPENCODE_SEED_PATH), deps.meridianSettingsPath ?? meridianOpencodeSeedPath()];
  const cleaned = cleanGeneratedModels(current, seeds.map(readText));
  if (cleaned === current) return;
  replaceFileAtomicSync(target, cleaned, { description: "OpenCode's settings file", tmpPath: `${target}.${randomUUID()}.tmp` });
}

/**
 * Reads a `/pty/start` body and, for an OpenCode start in a folder without its
 * own `opencode.json`, makes sure that folder's private OpenCode home holds
 * the provider settings. Never throws: a terminal that cannot be given the
 * settings still opens, on OpenCode's own default model.
 */
export async function ensureOpencodeTerminalConfig(
  body: Buffer,
  deps: OpencodeTerminalConfigDeps = {},
): Promise<OpencodeTerminalConfigResult> {
  const log = deps.log ?? ((message: string) => console.log(message));
  let cwd = "";
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "not-opencode";
    const fields = parsed as Record<string, unknown>;
    const program = typeof fields.program === "string" ? fields.program.trim().toLowerCase() : "";
    if (program !== "opencode") return "not-opencode";
    cwd = typeof fields.cwd === "string" ? fields.cwd : "";
  } catch {
    return "not-opencode";
  }
  if (cwd.trim().length === 0) return "not-opencode";

  try {
    // First, because not every start below writes the file anew.
    cleanOpencodeTerminalConfig(cwd, deps);
    const folderConfigs = [OPENCODE_CONFIG_FILE, "opencode.jsonc"].map((name) => pathResolve(cwd, name));
    let hasFolderConfig = false;
    for (const path of folderConfigs) hasFolderConfig ||= await exists(path);
    let providers: Record<string, OpencodeProviderConfig> = {};
    try {
      providers = (await deps.localProviders?.(hasFolderConfig ? await readFirst(folderConfigs) : null)) ?? {};
    } catch (error) {
      // The terminal still opens; only the local models are missing from it.
      log(`[bridge] pty/start: local model providers not read (${error instanceof Error ? error.message : String(error)})`);
    }
    const hasProviders = Object.keys(providers).length > 0;
    if (hasFolderConfig && !hasProviders) return "folder-config";
    const seed = hasFolderConfig ? null : await readFirst([
      pathResolve(cwd, OPENCODE_SEED_PATH),
      deps.meridianSettingsPath ?? meridianOpencodeSeedPath(),
    ]);
    if (seed === null && !hasProviders) return "no-settings";
    // Settings that are not a JSON object are written as they are, without the local providers.
    const settings = mergeLocalProviders(seed, providers) ?? seed;
    if (settings === null) return "no-settings";
    const target = opencodeTerminalConfigPath(cwd, deps.env);
    if ((await readFirst([target])) === settings) return "current";
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, settings, "utf8");
    log("[bridge] pty/start: wrote OpenCode provider settings to the terminal's private home");
    return "written";
  } catch (error) {
    log(
      `[bridge] pty/start: OpenCode provider settings not written (${error instanceof Error ? error.message : String(error)})`,
    );
    return "failed";
  }
}
