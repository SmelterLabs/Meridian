import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";

import {
  scrubChildEnv,
  spawnBoundedProcess,
  type ProcessRunner,
} from "./bounded-spawn.js";
import {
  defaultFileSystem,
  type FileSystemDeps,
} from "./cli-update-providers.js";
import {
  parseClaudeInitializeModels,
  probeClaudeModels,
  type ClaudeModelsLoader,
} from "./claude-models.js";
import type { CodexModelsLoader } from "./codex-models.js";
import {
  MODEL_DEFAULTS_HARNESSES,
  SELECTABLE_MODELS,
  type ModelDefaultsHarness,
} from "./model-defaults-policy.js";
import { detectSupersessions, parseModelFamily } from "./model-family.js";
import type {
  FleetInventory,
  HarnessInventory,
  InventoryModel,
  ModelInventoryRefresh,
  ModelSupersession,
} from "./model-fleet-types.js";

export const MODEL_INVENTORY_FILENAME = "model-inventory.json";
export const CLI_MODELS_TIMEOUT_MS = 30_000;

export interface ModelInventoryStoreIo {
  readonly mkdir: typeof mkdir;
  readonly readFile: typeof readFile;
  readonly writeFile: typeof writeFile;
  readonly rename: typeof rename;
  readonly unlink: typeof unlink;
}

export interface ModelInventoryServiceDeps {
  readonly appDataDir: string;
  readonly claudeModels?: Pick<ClaudeModelsLoader, "load">;
  readonly codexModels: Pick<CodexModelsLoader, "load">;
  readonly runner?: ProcessRunner;
  readonly fs?: Pick<FileSystemDeps, "fileExists">;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly storeIo?: Partial<ModelInventoryStoreIo>;
  readonly now?: () => Date;
  readonly staticModels?: Record<ModelDefaultsHarness, readonly string[]>;
}

export interface ModelInventorySnapshot {
  readonly refreshedAt: string | null;
  readonly harnesses: FleetInventory;
  readonly known: Partial<Record<ModelDefaultsHarness, readonly string[]>>;
}

export interface ModelInventoryService {
  snapshot(): Promise<ModelInventorySnapshot>;
  refresh(): Promise<ModelInventoryRefresh>;
  acknowledge(supersessions: readonly ModelSupersession[]): Promise<void>;
}

interface StoredModelInventoryDocument {
  readonly schemaVersion: 1;
  readonly refreshedAt: string;
  readonly known: Partial<Record<ModelDefaultsHarness, readonly string[]>>;
  readonly harnesses: FleetInventory;
  readonly pending: readonly ModelSupersession[];
}

const DEFAULT_STORE_IO: ModelInventoryStoreIo = {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
};

const ANSI_ESCAPE_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const GROK_MODEL_LINE_RE = /^\s*[*-]\s+(\S+)(?:\s+\(default\))?\s*$/;

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, "");
}

export { parseClaudeInitializeModels as parseClaudeModels };

/**
 * Parse `grok models` stdout into inventory entries.
 * Reads `  * <id> (default)` and `  - <id>` lines under `Available models:`.
 */
export function parseGrokModels(stdout: string): InventoryModel[] {
  const clean = stripAnsi(stdout);
  const lines = clean.split(/\r?\n/);
  const models: InventoryModel[] = [];
  const seen = new Set<string>();
  let inAvailableSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!inAvailableSection) {
      if (trimmed === "Available models:") {
        inAvailableSection = true;
      }
      continue;
    }

    if (!trimmed) continue;

    const match = rawLine.match(GROK_MODEL_LINE_RE);
    if (!match) {
      // Stop if another non-bullet section header starts after the list.
      if (!rawLine.startsWith(" ") && !rawLine.startsWith("\t") && trimmed.endsWith(":")) {
        break;
      }
      continue;
    }

    const id = match[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: id, efforts: null });
  }

  return models;
}

/**
 * Parse `agy models` stdout into inventory entries.
 * Reads `<id><TAB><label>` lines, ignoring banner lines and blank lines.
 */
export function parseAntigravityModels(stdout: string): InventoryModel[] {
  const clean = stripAnsi(stdout);
  const lines = clean.split(/\r?\n/);
  const models: InventoryModel[] = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const tabIdx = line.indexOf("\t");
    if (tabIdx <= 0) continue;

    const id = line.slice(0, tabIdx).trim();
    const label = line.slice(tabIdx + 1).trim();
    if (!id || /\s/.test(id) || !label) continue;
    if (seen.has(id)) continue;

    seen.add(id);
    models.push({ id, label, efforts: null });
  }

  return models;
}

function toStaticInventory(
  ids: readonly string[],
  error: string | null = null,
): HarnessInventory {
  return {
    source: "static",
    models: ids.map((id) => ({ id, label: id, efforts: null })),
    error,
  };
}

function buildAllStaticHarnesses(
  staticModels: Record<ModelDefaultsHarness, readonly string[]>,
): FleetInventory {
  return {
    claude: toStaticInventory(staticModels.claude),
    codex: toStaticInventory(staticModels.codex),
    grok: toStaticInventory(staticModels.grok),
    antigravity: toStaticInventory(staticModels.antigravity),
    opencode: toStaticInventory(staticModels.opencode),
    muse: toStaticInventory(staticModels.muse),
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseInventoryModel(value: unknown): InventoryModel | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== "string" || typeof value.label !== "string") return null;
  if (value.efforts !== null && !isStringArray(value.efforts)) return null;
  return {
    id: value.id,
    label: value.label,
    efforts: value.efforts === null ? null : [...value.efforts],
    ...(typeof value.fast === "boolean" ? { fast: value.fast } : {}),
  };
}

function parseHarnessInventory(value: unknown): HarnessInventory | null {
  if (!isPlainObject(value)) return null;
  if (value.source !== "live" && value.source !== "static") return null;
  if (value.error !== null && typeof value.error !== "string") return null;
  if (!Array.isArray(value.models)) return null;

  const models: InventoryModel[] = [];
  for (const item of value.models) {
    const parsed = parseInventoryModel(item);
    if (!parsed) return null;
    models.push(parsed);
  }
  return {
    source: value.source,
    models,
    error: value.error,
  };
}

const VALID_HARNESSES: ReadonlySet<string> = new Set(MODEL_DEFAULTS_HARNESSES);

function supersessionKey(s: ModelSupersession): string {
  return `${s.harness}\0${s.from}\0${s.to}`;
}

function dedupeSupersessions(list: readonly ModelSupersession[]): ModelSupersession[] {
  const seen = new Set<string>();
  const out: ModelSupersession[] = [];
  for (const item of list) {
    const key = supersessionKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parsePendingSupersessions(value: unknown): ModelSupersession[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: ModelSupersession[] = [];
  for (const item of value) {
    if (!isPlainObject(item)) return null;
    if (
      typeof item.harness !== "string" ||
      !VALID_HARNESSES.has(item.harness) ||
      typeof item.from !== "string" ||
      typeof item.to !== "string"
    ) {
      return null;
    }
    out.push({
      harness: item.harness as ModelDefaultsHarness,
      from: item.from,
      to: item.to,
    });
  }
  return dedupeSupersessions(out);
}

function parseStoredDocument(raw: string): StoredModelInventoryDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1) return null;
  if (
    typeof parsed.refreshedAt !== "string" ||
    !Number.isFinite(Date.parse(parsed.refreshedAt))
  ) {
    return null;
  }
  if (!isPlainObject(parsed.known) || !isPlainObject(parsed.harnesses)) return null;

  const known: Partial<Record<ModelDefaultsHarness, string[]>> = {};
  for (const harness of MODEL_DEFAULTS_HARNESSES) {
    const entry = parsed.known[harness];
    if (entry === undefined) continue;
    if (!isStringArray(entry)) return null;
    known[harness] = uniqueStrings(entry);
  }

  const harnesses = {} as Record<ModelDefaultsHarness, HarnessInventory>;
  for (const harness of MODEL_DEFAULTS_HARNESSES) {
    const entry = parseHarnessInventory(parsed.harnesses[harness]);
    if (!entry) return null;
    harnesses[harness] = entry;
  }

  const pending = parsePendingSupersessions(parsed.pending);
  if (pending === null) return null;

  return {
    schemaVersion: 1,
    refreshedAt: parsed.refreshedAt,
    known,
    harnesses,
    pending,
  };
}

interface CliExecutableSpec {
  readonly executable: string;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
}

function resolveGrokSpec(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): CliExecutableSpec | string {
  if (platform !== "win32") return "Grok CLI unavailable on this platform";
  const userprofile = env.USERPROFILE?.trim();
  if (!userprofile) return "Grok CLI executable not found";
  const grokDir = join(userprofile, ".grok");
  return {
    executable: join(grokDir, "bin", "grok.exe"),
    cwd: grokDir,
    env: {
      ...scrubChildEnv(env, { stripHarnessNesting: true }),
      GROK_DISABLE_AUTOUPDATER: "1",
    },
  };
}

function resolveAntigravitySpec(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): CliExecutableSpec | string {
  if (platform !== "win32") return "Antigravity CLI unavailable on this platform";
  const localappdata = env.LOCALAPPDATA?.trim();
  if (!localappdata) return "Antigravity CLI executable not found";
  const agyDir = join(localappdata, "agy");
  return {
    executable: join(agyDir, "bin", "agy.exe"),
    cwd: agyDir,
    env: scrubChildEnv(env, { stripHarnessNesting: true }),
  };
}

export function createModelInventoryService(
  deps: ModelInventoryServiceDeps,
): ModelInventoryService {
  const storePath = join(deps.appDataDir, MODEL_INVENTORY_FILENAME);
  const runner = deps.runner ?? spawnBoundedProcess;
  const fs = deps.fs ?? defaultFileSystem;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const io: ModelInventoryStoreIo = { ...DEFAULT_STORE_IO, ...deps.storeIo };
  const now = deps.now ?? (() => new Date());
  const staticModels = deps.staticModels ?? SELECTABLE_MODELS;

  let tmpSeq = 0;
  let inFlightRefresh: Promise<ModelInventoryRefresh> | null = null;

  async function readStored(): Promise<StoredModelInventoryDocument | null> {
    let raw: string;
    try {
      raw = await io.readFile(storePath, "utf8");
    } catch {
      return null;
    }
    return parseStoredDocument(raw);
  }

  async function writeStoredAtomic(doc: StoredModelInventoryDocument): Promise<void> {
    const tmpPath = `${storePath}.tmp.${process.pid}.${now().getTime()}.${tmpSeq++}`;
    await replaceFileAtomic(storePath, JSON.stringify(doc, null, 2), { tmpPath, io, ensureDir: true });
  }

  const codexFamiliesWith900k = new Set<string>();
  for (const id of staticModels.codex) {
    if (!id.endsWith("-900k")) continue;
    const baseParsed = parseModelFamily(id.slice(0, -"-900k".length));
    if (baseParsed) {
      codexFamiliesWith900k.add(baseParsed.family);
    }
  }

  async function readCodexLive(): Promise<HarnessInventory> {
    try {
      // A refresh asks the installed CLI, not the cache file: another Codex on the PC (an older desktop
      // build) writes that file with its own, older model list.
      const result = await deps.codexModels.load({ live: true });
      if (result.status !== 200) {
        return toStaticInventory(staticModels.codex, "Codex models cache unavailable");
      }
      const baseModels: InventoryModel[] = [];
      const seen = new Set<string>();
      for (const model of result.body.models) {
        if (!model.visible || seen.has(model.id)) continue;
        seen.add(model.id);
        baseModels.push({
          id: model.id,
          label: model.label || model.id,
          efforts: model.efforts.length > 0 ? [...model.efforts] : null,
          ...(model.fast !== undefined ? { fast: model.fast } : {}),
        });
      }
      if (baseModels.length === 0) {
        return toStaticInventory(
          staticModels.codex,
          "Codex models cache returned no visible models",
        );
      }

      const models: InventoryModel[] = [];
      const addedIds = new Set<string>(baseModels.map((m) => m.id));
      for (const entry of baseModels) {
        models.push(entry);
        if (entry.id.endsWith("-900k")) continue;
        const parsed = parseModelFamily(entry.id);
        if (!parsed || !codexFamiliesWith900k.has(parsed.family)) continue;
        const variantId = `${entry.id}-900k`;
        if (addedIds.has(variantId)) continue;
        addedIds.add(variantId);
        models.push({
          id: variantId,
          label: `${entry.label} 900K`,
          efforts: entry.efforts ? [...entry.efforts] : null,
          ...(typeof entry.fast === "boolean" ? { fast: entry.fast } : {}),
        });
      }
      return { source: "live", models, error: null };
    } catch {
      return toStaticInventory(staticModels.codex, "Codex models cache unavailable");
    }
  }

  async function readCliLive(
    harness: "grok" | "antigravity",
    displayName: string,
    specOrError: CliExecutableSpec | string,
    parseOutput: (stdout: string) => InventoryModel[],
  ): Promise<HarnessInventory> {
    const fallbackIds = staticModels[harness];
    if (typeof specOrError === "string") {
      return toStaticInventory(fallbackIds, specOrError);
    }

    let exists = false;
    try {
      exists = await fs.fileExists(specOrError.executable);
    } catch {
      exists = false;
    }
    if (!exists) {
      return toStaticInventory(fallbackIds, `${displayName} CLI executable not found`);
    }

    try {
      const result = await runner(specOrError.executable, ["models"], {
        cwd: specOrError.cwd,
        env: specOrError.env,
        timeoutMs: CLI_MODELS_TIMEOUT_MS,
      });
      if (result.timedOut) {
        return toStaticInventory(fallbackIds, `${displayName} CLI timed out`);
      }
      if (result.aborted) {
        return toStaticInventory(fallbackIds, `${displayName} CLI aborted`);
      }
      if (result.exitCode !== 0) {
        return toStaticInventory(fallbackIds, `${displayName} CLI failed`);
      }
      const models = parseOutput(result.stdout);
      if (models.length === 0) {
        return toStaticInventory(fallbackIds, `${displayName} CLI returned no models`);
      }
      return { source: "live", models, error: null };
    } catch {
      return toStaticInventory(fallbackIds, `${displayName} CLI failed`);
    }
  }

  async function readClaudeLive(): Promise<HarnessInventory> {
    try {
      const result = deps.claudeModels
        ? await deps.claudeModels.load()
        : await probeClaudeModels({}, { platform, env, fs, runner, timeoutMs: CLI_MODELS_TIMEOUT_MS });
      if (!result.ok) {
        return toStaticInventory(staticModels.claude, result.error);
      }
      if (result.models.length === 0) {
        return toStaticInventory(staticModels.claude, "Claude CLI returned no models");
      }
      return { source: "live", models: [...result.models], error: null };
    } catch {
      return toStaticInventory(staticModels.claude, "Claude CLI failed");
    }
  }

  async function runRefresh(): Promise<ModelInventoryRefresh> {
    const stored = await readStored();

    const [claude, codex, grok, antigravity] = await Promise.all([
      readClaudeLive(),
      readCodexLive(),
      readCliLive("grok", "Grok", resolveGrokSpec(platform, env), parseGrokModels),
      readCliLive(
        "antigravity",
        "Antigravity",
        resolveAntigravitySpec(platform, env),
        parseAntigravityModels,
      ),
    ]);

    const harnesses: FleetInventory = {
      claude,
      codex,
      grok,
      antigravity,
      opencode: toStaticInventory(staticModels.opencode),
      muse: toStaticInventory(staticModels.muse),
    };

    const nextKnown: Partial<Record<ModelDefaultsHarness, string[]>> = {};
    if (stored) {
      for (const harness of MODEL_DEFAULTS_HARNESSES) {
        const prev = stored.known[harness];
        if (prev !== undefined) {
          nextKnown[harness] = [...prev];
        }
      }
    }

    const supersessions: ModelSupersession[] = [];
    const liveHarnesses: readonly ("claude" | "codex" | "grok" | "antigravity")[] = [
      "claude",
      "codex",
      "grok",
      "antigravity",
    ];

    for (const harness of liveHarnesses) {
      const inventory = harnesses[harness];
      if (inventory.source !== "live") {
        continue;
      }
      const currentIds = inventory.models.map((m) => m.id);
      const prevKnown = stored?.known[harness];
      if (prevKnown === undefined) {
        nextKnown[harness] = uniqueStrings(currentIds);
        continue;
      }
      const detected = detectSupersessions(harness, prevKnown, currentIds);
      supersessions.push(...detected);
      nextKnown[harness] = uniqueStrings([...prevKnown, ...currentIds]);
    }

    const prevPending = stored?.pending ?? [];
    const pending = dedupeSupersessions([...prevPending, ...supersessions]);

    const refreshedAt = now().toISOString();
    await writeStoredAtomic({
      schemaVersion: 1,
      refreshedAt,
      known: nextKnown,
      harnesses,
      pending,
    });

    return {
      refreshedAt,
      harnesses,
      supersessions: pending,
    };
  }

  return {
    async snapshot(): Promise<ModelInventorySnapshot> {
      const stored = await readStored();
      if (!stored) {
        return {
          refreshedAt: null,
          harnesses: buildAllStaticHarnesses(staticModels),
          known: {},
        };
      }
      const knownCopy: Partial<Record<ModelDefaultsHarness, readonly string[]>> = {};
      for (const harness of MODEL_DEFAULTS_HARNESSES) {
        const entry = stored.known[harness];
        if (entry !== undefined) {
          knownCopy[harness] = [...entry];
        }
      }
      return {
        refreshedAt: stored.refreshedAt,
        harnesses: stored.harnesses,
        known: knownCopy,
      };
    },

    refresh(): Promise<ModelInventoryRefresh> {
      if (inFlightRefresh) return inFlightRefresh;
      inFlightRefresh = runRefresh().finally(() => {
        inFlightRefresh = null;
      });
      return inFlightRefresh;
    },

    async acknowledge(acknowledged: readonly ModelSupersession[]): Promise<void> {
      if (acknowledged.length === 0) return;
      const stored = await readStored();
      if (!stored || stored.pending.length === 0) return;
      const acknowledgedKeys = new Set(acknowledged.map(supersessionKey));
      const remaining = stored.pending.filter(
        (item) => !acknowledgedKeys.has(supersessionKey(item)),
      );
      if (remaining.length === stored.pending.length) return;
      await writeStoredAtomic({
        ...stored,
        pending: remaining,
      });
    },
  };
}
