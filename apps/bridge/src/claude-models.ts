import { spawn } from "node:child_process";
import { join } from "node:path";

import { probeChildEnvironment, type AccountBindingRegistry } from "./account-auth.js";
import type { AccountId, AccountManager } from "./account-types.js";
import {
  killProcessTree,
  scrubChildEnv,
  type ProcessRunResult,
  type ProcessRunner,
} from "./bounded-spawn.js";
import { defaultFileSystem, type FileSystemDeps } from "./cli-update-providers.js";
import type { InventoryModel } from "./model-fleet-types.js";

export const CLAUDE_MODELS_TIMEOUT_MS = 30_000;
export const CLAUDE_MODELS_MAX_OUTPUT_BYTES = 512 * 1024;

export const CLAUDE_MODELS_PROBE_ARGS: readonly string[] = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--setting-sources",
  "",
  "--strict-mcp-config",
];

export const CLAUDE_MODELS_INIT_STDIN =
  JSON.stringify({
    type: "control_request",
    request_id: "meridian-models-init",
    request: { subtype: "initialize" },
  }) + "\n";

const ANSI_ESCAPE_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

const HARNESS_NESTING_ENV_NAMES: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK",
  "CODEX_SHELL",
  "ANTIGRAVITY_AGENT",
]);

export type ClaudeModelsLoadResult =
  | { readonly ok: true; readonly models: readonly InventoryModel[] }
  | { readonly ok: false; readonly error: string };

export interface ClaudeModelsProbeTarget {
  readonly accountId?: AccountId;
  readonly home?: string;
}

export type ClaudeModelsProbe = (
  target: ClaudeModelsProbeTarget,
) => Promise<ClaudeModelsLoadResult>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripNestingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(next)) {
    const upper = key.toUpperCase();
    if (HARNESS_NESTING_ENV_NAMES.has(upper) || upper.startsWith("MERIDIAN_")) {
      delete next[key];
    }
  }
  return next;
}

function parseEffortLevels(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : null;
}

function extractModelId(entry: Record<string, unknown>, allowDefaultValue: boolean): string | null {
  const resolved = typeof entry.resolvedModel === "string" ? entry.resolvedModel.trim() : "";
  if (resolved && !/\s/.test(resolved)) return resolved;
  const value = typeof entry.value === "string" ? entry.value.trim() : "";
  if (!value || /\s/.test(value)) return null;
  if (!allowDefaultValue && value === "default") return null;
  return value;
}

function extractModelLabel(id: string, entry: Record<string, unknown>, isDefaultRow: boolean): string {
  if (isDefaultRow) return id;
  const display = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
  if (!display) return id;
  // Unsigned probes report bare family names like "Opus" for versioned ids such as
  // "claude-opus-5-6"; fall back to the id so the display formatter preserves the version.
  if (/\d/.test(id) && !/\d/.test(display)) return id;
  return display;
}

/**
 * Parse Claude Code's `stream-json` `initialize` control_response into inventory models.
 * Keeps non-overflow models in CLI order, resolving aliases like `opus`/`sonnet` through
 * `resolvedModel`, and deduplicating the `default` pointer against concrete entries.
 */
export function parseClaudeInitializeModels(stdout: string): InventoryModel[] {
  const clean = stdout.replace(ANSI_ESCAPE_RE, "");
  const lines = clean.split(/\r?\n/);

  let rawModels: unknown[] | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed) || parsed.type !== "control_response") continue;
    const outer = parsed.response;
    if (!isPlainObject(outer) || outer.subtype === "error") continue;
    const inner = outer.response;
    if (isPlainObject(inner) && Array.isArray(inner.models)) {
      rawModels = inner.models;
      break;
    }
  }
  if (!rawModels) return [];

  const models: InventoryModel[] = [];
  const seen = new Set<string>();
  const deferredDefaults: Record<string, unknown>[] = [];

  for (const item of rawModels) {
    if (!isPlainObject(item) || item.overflow === true) continue;
    const value = typeof item.value === "string" ? item.value.trim() : "";
    if (value === "default") {
      deferredDefaults.push(item);
      continue;
    }
    const id = extractModelId(item, false);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: extractModelLabel(id, item, false),
      efforts: parseEffortLevels(item.supportedEffortLevels),
    });
  }

  for (const item of deferredDefaults) {
    const id = extractModelId(item, false);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: extractModelLabel(id, item, true),
      efforts: parseEffortLevels(item.supportedEffortLevels),
    });
  }

  return models;
}

/** Merge live Claude model lists across accounts in account order without mutating inputs. */
export function mergeClaudeModelLists(
  lists: readonly (readonly InventoryModel[])[],
): InventoryModel[] {
  const out: Array<{ id: string; label: string; efforts: string[] | null }> = [];
  const byId = new Map<string, { id: string; label: string; efforts: string[] | null }>();
  for (const list of lists) {
    for (const model of list) {
      const existing = byId.get(model.id);
      if (!existing) {
        const copy = {
          id: model.id,
          label: model.label,
          efforts: model.efforts ? [...model.efforts] : null,
        };
        byId.set(model.id, copy);
        out.push(copy);
        continue;
      }
      if (existing.label === existing.id && model.label !== model.id) {
        existing.label = model.label;
      }
      if (existing.efforts === null && model.efforts !== null) {
        existing.efforts = [...model.efforts];
      }
    }
  }
  return out;
}

export function resolveClaudeProbeExecutable(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): string | null {
  if (platform === "win32") {
    const appdata = env.APPDATA?.trim();
    if (!appdata) return null;
    return join(appdata, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  }
  return "claude";
}

/**
 * Run a bounded process with an already-prepared environment (preserving an account's
 * `CLAUDE_CONFIG_DIR` and optional setup token from `probeChildEnvironment`).
 */
function runPreparedProcess(
  executable: string,
  args: readonly string[],
  options: {
    readonly stdin: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
  },
): Promise<ProcessRunResult> {
  return new Promise((resolve) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    let settled = false;

    let child;
    try {
      child = spawn(executable, [...args], {
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve({
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
      });
      return;
    }

    const pid = child.pid;
    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (pid) killProcessTree(pid);
      }, options.timeoutMs);
      timer.unref();
    }

    child.stdin.on("error", () => {});
    child.stdin.end(options.stdin);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= options.maxOutputBytes) return;
      const remaining = options.maxOutputBytes - stdoutBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= options.maxOutputBytes) return;
      const remaining = options.maxOutputBytes - stderrBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted: false,
      });
    };

    child.once("error", () => finish(1, null));
    child.once("close", (code, signal) => finish(code, signal));
  });
}

export interface ClaudeProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Record<string, string | undefined>;
  readonly fs?: Pick<FileSystemDeps, "fileExists">;
  readonly runner?: ProcessRunner;
  readonly timeoutMs?: number;
}

export async function probeClaudeModels(
  target: ClaudeModelsProbeTarget = {},
  options: ClaudeProbeOptions = {},
): Promise<ClaudeModelsLoadResult> {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  const fs = options.fs ?? defaultFileSystem;
  const timeoutMs = options.timeoutMs ?? CLAUDE_MODELS_TIMEOUT_MS;

  const executable = resolveClaudeProbeExecutable(platform, baseEnv);
  if (!executable) {
    return { ok: false, error: "Claude CLI executable not found" };
  }
  if (platform === "win32") {
    let exists = false;
    try {
      exists = await fs.fileExists(executable);
    } catch {
      exists = false;
    }
    if (!exists) {
      return { ok: false, error: "Claude CLI executable not found" };
    }
  }

  const childEnv =
    target.home !== undefined
      ? stripNestingEnv(
          probeChildEnvironment(
            "claude",
            target.home,
            baseEnv,
            target.accountId ?? "claude_personal",
          ),
        )
      : scrubChildEnv(baseEnv, { stripHarnessNesting: true });

  try {
    const result = options.runner
      ? await options.runner(executable, CLAUDE_MODELS_PROBE_ARGS, {
          stdin: CLAUDE_MODELS_INIT_STDIN,
          env: childEnv,
          timeoutMs,
          maxOutputBytes: CLAUDE_MODELS_MAX_OUTPUT_BYTES,
        })
      : await runPreparedProcess(executable, CLAUDE_MODELS_PROBE_ARGS, {
          stdin: CLAUDE_MODELS_INIT_STDIN,
          env: childEnv,
          timeoutMs,
          maxOutputBytes: CLAUDE_MODELS_MAX_OUTPUT_BYTES,
        });
    if (result.timedOut) {
      return { ok: false, error: "Claude CLI timed out" };
    }
    if (result.aborted) {
      return { ok: false, error: "Claude CLI aborted" };
    }
    if (result.exitCode !== 0) {
      return { ok: false, error: "Claude CLI failed" };
    }
    const models = parseClaudeInitializeModels(result.stdout);
    if (models.length === 0) {
      return { ok: false, error: "Claude CLI returned no models" };
    }
    return { ok: true, models };
  } catch {
    return { ok: false, error: "Claude CLI failed" };
  }
}

export interface ClaudeModelsLoaderOptions {
  readonly accountManager: AccountManager;
  readonly accountBindings?: AccountBindingRegistry;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly fs?: Pick<FileSystemDeps, "fileExists">;
  readonly runner?: ProcessRunner;
  readonly log?: (message: string) => void;
  readonly probe?: ClaudeModelsProbe;
}

/**
 * Reads the installed Claude CLI's supported models across bound Claude accounts
 * (or the ambient environment when no Claude account is bound yet).
 */
export class ClaudeModelsLoader {
  private readonly log: (message: string) => void;
  private readonly probe: ClaudeModelsProbe;

  constructor(private readonly options: ClaudeModelsLoaderOptions) {
    this.log = options.log ?? ((message: string) => console.warn(message));
    this.probe =
      options.probe ??
      ((target) =>
        probeClaudeModels(target, {
          ...(options.platform !== undefined ? { platform: options.platform } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.fs !== undefined ? { fs: options.fs } : {}),
          ...(options.runner !== undefined ? { runner: options.runner } : {}),
        }));
  }

  async load(): Promise<ClaudeModelsLoadResult> {
    let targets: ClaudeModelsProbeTarget[] = [];
    try {
      const accounts = await this.options.accountManager.getAccounts();
      for (const account of accounts) {
        if (account.provider !== "claude") continue;
        const home = this.options.accountBindings?.resolve(account.id);
        if (home) targets.push({ accountId: account.id, home });
      }
    } catch {
      // Fall back to a single ambient probe if the account roster cannot be read.
    }

    if (targets.length === 0) {
      return this.probe({});
    }

    const results = await Promise.all(
      targets.map(async (target) => {
        try {
          return await this.probe(target);
        } catch {
          this.log(`Claude CLI model probe failed for account ${target.accountId ?? "default"}.`);
          return { ok: false as const, error: "Claude CLI failed" };
        }
      }),
    );

    const lists: (readonly InventoryModel[])[] = [];
    let firstError: string | null = null;
    for (const result of results) {
      if (result.ok) {
        if (result.models.length > 0) lists.push(result.models);
      } else if (firstError === null) {
        firstError = result.error;
      }
    }

    if (lists.length === 0) {
      return { ok: false, error: firstError ?? "Claude CLI returned no models" };
    }
    return { ok: true, models: mergeClaudeModelLists(lists) };
  }
}
