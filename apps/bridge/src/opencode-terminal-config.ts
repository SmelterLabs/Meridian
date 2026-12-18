/**
 * Provider settings for an OpenCode session: a terminal, or a chat or task.
 *
 * OpenCode learns its providers (the endpoints Meridian knows, and the model
 * servers found on this computer) from an `opencode.json`. A session whose
 * model names a provider OpenCode has never heard of falls back to OpenCode's
 * own default model, or is refused.
 *
 * Before a session starts, the settings are written as the global config of
 * the private OpenCode home Meridian gives that folder. Nothing is ever
 * written into the folder itself, so a working tree stays clean. OpenCode
 * merges that global config with a folder's own `opencode.json`, and the
 * folder's file wins where they overlap, so a folder that carries one still
 * speaks for itself.
 *
 * - A terminal in a folder with no `opencode.json` gets the provider settings
 *   file (the folder's own `shared/opencode.seed.json`, else Meridian's) plus
 *   one provider per local model server.
 * - Every other start (a folder with its own `opencode.json`, and any chat or
 *   task) keeps whatever the home already holds and has only its local
 *   providers brought up to date.
 *
 * The local providers come from detection at that moment and are never
 * committed. The Runtime still adds the picked model and permissions on top.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve as pathResolve } from "node:path";

import { opencodeHome } from "./child-env.js";
import { opencodeProvidersFor, withLocalProviders, type LocalModelServers } from "./local-models/opencode-providers.js";
import { meridianOpencodeSeedPath, OPENCODE_CONFIG_FILE, OPENCODE_SEED_PATH } from "./sessions/prepare-task.js";

export type OpencodeTerminalConfigResult =
  /** Not an OpenCode start, or the body names no folder. */
  | "not-opencode"
  /** The folder has its own `opencode.json` and there is no local provider to add; nothing written. */
  | "folder-config"
  /** No provider settings file exists anywhere and there is no local provider to add; nothing written. */
  | "no-settings"
  /** The home already holds these settings. */
  | "current"
  | "written"
  | "failed";

export interface OpencodeTerminalConfigDeps {
  readonly env?: NodeJS.ProcessEnv;
  /** Where Meridian's own provider settings are read from (tests). */
  readonly meridianSettingsPath?: string;
  /** Local model detection. Without it no local provider is written. */
  readonly localModels?: LocalModelServers | undefined;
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
  return ensureOpencodeHomeConfig(cwd, { ...deps, seed: true, label: "pty/start" });
}

export interface OpencodeHomeConfigOptions extends OpencodeTerminalConfigDeps {
  /** Start from the provider settings file when the folder has no `opencode.json` (terminals). */
  readonly seed: boolean;
  /** Names the caller in the log. */
  readonly label: string;
}

/**
 * Makes sure the private OpenCode home of `cwd` holds the provider settings a session there needs.
 * Never throws: a session that cannot be given the settings still opens.
 */
export async function ensureOpencodeHomeConfig(
  cwd: string,
  options: OpencodeHomeConfigOptions,
): Promise<OpencodeTerminalConfigResult> {
  const log = options.log ?? ((message: string) => console.log(message));
  try {
    let folderConfig = false;
    for (const name of [OPENCODE_CONFIG_FILE, "opencode.jsonc"]) {
      if (await exists(pathResolve(cwd, name))) folderConfig = true;
    }
    // Detection never throws for a server that is down; anything else must not stop the session.
    const providers = opencodeProvidersFor(await options.localModels?.servers().catch(() => []) ?? []);
    const target = opencodeTerminalConfigPath(cwd, options.env);
    const current = await readFirst([target]);
    const settings = options.seed && !folderConfig
      ? await readFirst([pathResolve(cwd, OPENCODE_SEED_PATH), options.meridianSettingsPath ?? meridianOpencodeSeedPath()])
      : null;
    const wanted = settings !== null
      ? withLocalProviders(settings, providers, "authored")
      : withLocalProviders(current, providers, "generated");
    if (wanted === null) return folderConfig ? "folder-config" : "no-settings";
    if (wanted === current) return folderConfig && Object.keys(providers).length === 0 ? "folder-config" : "current";
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, wanted, "utf8");
    log(`[bridge] ${options.label}: wrote OpenCode provider settings to the session's private home`);
    return "written";
  } catch (error) {
    log(
      `[bridge] ${options.label}: OpenCode provider settings not written (${error instanceof Error ? error.message : String(error)})`,
    );
    return "failed";
  }
}
