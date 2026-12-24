/**
 * Provider settings for an OpenCode terminal whose folder has none.
 *
 * OpenCode learns its providers (the local model server and the other
 * endpoints Meridian knows) from an `opencode.json`. A terminal opened in a
 * project folder or a task's copy has no such file, so the model picked in the
 * New terminal dialog names a provider OpenCode has never heard of and it
 * falls back to its own default model.
 *
 * Before such a start is forwarded, Meridian's own provider settings are
 * written as the global config of the private OpenCode home the Runtime gives
 * that folder: the providers and nothing else, and with automatic approval the
 * rule that says so. Nothing is written into the folder itself, so a project's
 * working tree stays clean, and a folder that carries its own `opencode.json`
 * is left to speak for itself. The Runtime still adds the picked model on top.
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
import { meridianOpencodeSeedPath, OPENCODE_CONFIG_FILE } from "./sessions/prepare-task.js";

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
  /** Whether the person chose automatic approval for OpenCode. */
  readonly autoApproves?: () => boolean;
  readonly log?: (message: string) => void;
}

/** The providers Meridian ships settings for, and nothing else of that file. */
export function meridianProviders(path: string = meridianOpencodeSeedPath()): Record<string, unknown> | null {
  try {
    const provider = (JSON.parse(readFileSync(path, "utf8")) as { provider?: unknown } | null)?.provider;
    return provider && typeof provider === "object" && !Array.isArray(provider) ? provider as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Whether a folder has OpenCode settings of its own. */
export async function hasOpencodeSettings(cwd: string): Promise<boolean> {
  for (const name of [OPENCODE_CONFIG_FILE, "opencode.jsonc"]) if (await exists(pathResolve(cwd, name))) return true;
  return false;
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

/** What a terminal's settings may hold. An earlier build copied a project's whole settings file here, with
 *  whatever servers, plugins and rules it named. */
function onlyProviders(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "{}\n";
    const kept = Object.entries(parsed).filter(([key, value]) => key === "$schema" || key === "provider" || (key === "permission" && value === "allow"));
    return kept.length === Object.keys(parsed).length ? text : `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`;
  } catch {
    return "{}\n";
  }
}

/**
 * Applies today's rules to the settings already in the folder's private home:
 * the one for a server's model ids and names, and `onlyProviders`. A terminal
 * may have written them under a build without those, and every OpenCode start
 * in the folder reads them, a chat's included. Throws when a file that has to
 * be changed cannot be replaced.
 */
export function cleanOpencodeTerminalConfig(
  cwd: string,
  deps: Pick<OpencodeTerminalConfigDeps, "env" | "meridianSettingsPath"> = {},
): void {
  const target = opencodeTerminalConfigPath(cwd, deps.env);
  const current = readText(target);
  if (current === null) return;
  const cleaned = cleanGeneratedModels(onlyProviders(current), [readText(deps.meridianSettingsPath ?? meridianOpencodeSeedPath())]);
  if (cleaned === current) return;
  replaceFileAtomicSync(target, cleaned, { description: "OpenCode's settings file", tmpPath: `${target}.${randomUUID()}.tmp` });
}

/**
 * Puts the providers Meridian knows into the private home for a chat or a task in a folder without OpenCode
 * settings of its own. What a terminal there added stays. They are too many to pass in the environment.
 */
export async function ensureOpencodeProviders(
  cwd: string,
  deps: Pick<OpencodeTerminalConfigDeps, "env" | "meridianSettingsPath"> = {},
): Promise<void> {
  const known = meridianProviders(deps.meridianSettingsPath);
  if (!known || await hasOpencodeSettings(cwd)) return;
  const target = opencodeTerminalConfigPath(cwd, deps.env);
  const current = readText(target);
  const held = JSON.parse(onlyProviders(current ?? "{}")) as { permission?: unknown; provider?: Record<string, unknown> };
  const next = `${JSON.stringify({
    $schema: "https://opencode.ai/config.json", ...(held.permission ? { permission: held.permission } : {}), provider: { ...known, ...held.provider },
  }, null, 2)}\n`;
  if (next === current) return;
  await mkdir(join(target, ".."), { recursive: true });
  replaceFileAtomicSync(target, next, { description: "OpenCode's settings file", tmpPath: `${target}.${randomUUID()}.tmp` });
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
    const hasFolderConfig = await hasOpencodeSettings(cwd);
    let providers: Record<string, OpencodeProviderConfig> = {};
    try {
      providers = (await deps.localProviders?.(hasFolderConfig ? await readFirst(folderConfigs) : null)) ?? {};
    } catch (error) {
      // The terminal still opens; only the local models are missing from it.
      log(`[bridge] pty/start: local model providers not read (${error instanceof Error ? error.message : String(error)})`);
    }
    const hasProviders = Object.keys(providers).length > 0;
    if (hasFolderConfig && !hasProviders) return "folder-config";
    const known = hasFolderConfig ? null : meridianProviders(deps.meridianSettingsPath);
    const auto = !hasFolderConfig && deps.autoApproves?.() === true;
    if (!known && !hasProviders && !auto) return "no-settings";
    const own = `${JSON.stringify({
      $schema: "https://opencode.ai/config.json", ...(auto ? { permission: "allow" } : {}), ...(known ? { provider: known } : {}),
    }, null, 2)}\n`;
    const settings = mergeLocalProviders(own, providers) ?? own;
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
