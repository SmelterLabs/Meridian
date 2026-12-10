import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { AccountBindingRegistry } from "./account-auth.js";
import type { AccountManager } from "./account-types.js";

export interface CodexModel {
  readonly id: string;
  readonly label: string;
  readonly efforts: string[];
  readonly defaultEffort: string;
  readonly visible: boolean;
  readonly accounts: string[];
}

export interface CodexModelsResponse {
  readonly fetchedAt: string;
  readonly models: CodexModel[];
}

export interface CodexModelCacheInput {
  readonly accountId: string;
  readonly json: unknown;
}

interface CacheModel {
  readonly slug: string;
  readonly display_name: string;
  readonly default_reasoning_level: string;
  readonly supported_reasoning_levels: ReadonlyArray<{ readonly effort: string }>;
  readonly visibility: "list" | "hide";
}

interface CodexModelCache {
  readonly fetched_at: string;
  readonly models: readonly CacheModel[];
}

export type CodexModelsLoadResult =
  | { readonly status: 200; readonly body: CodexModelsResponse }
  | { readonly status: 503; readonly body: { readonly error: "no Codex models cache found" } };

type ReadTextFile = (path: string, encoding: "utf8") => Promise<string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCacheModel(value: unknown): CacheModel | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.slug !== "string" ||
    typeof value.display_name !== "string" ||
    typeof value.default_reasoning_level !== "string" ||
    !Array.isArray(value.supported_reasoning_levels) ||
    (value.visibility !== "list" && value.visibility !== "hide")
  ) {
    return null;
  }

  const supportedReasoningLevels: Array<{ effort: string }> = [];
  for (const level of value.supported_reasoning_levels) {
    if (!isRecord(level) || typeof level.effort !== "string") return null;
    supportedReasoningLevels.push({ effort: level.effort });
  }

  return {
    slug: value.slug,
    display_name: value.display_name,
    default_reasoning_level: value.default_reasoning_level,
    supported_reasoning_levels: supportedReasoningLevels,
    visibility: value.visibility,
  };
}

function parseCodexModelCache(value: unknown): CodexModelCache | null {
  if (!isRecord(value) || typeof value.fetched_at !== "string" || !Array.isArray(value.models)) {
    return null;
  }
  if (!Number.isFinite(Date.parse(value.fetched_at))) return null;

  const models: CacheModel[] = [];
  for (const model of value.models) {
    const parsed = parseCacheModel(model);
    if (parsed) models.push(parsed);
  }
  return { fetched_at: value.fetched_at, models };
}

/** Merge already-parsed Codex cache documents without reading files or mutating inputs. */
export function mergeCodexModelCaches(
  inputs: readonly CodexModelCacheInput[],
): CodexModelsResponse {
  const models: CodexModel[] = [];
  const byId = new Map<string, CodexModel>();
  let fetchedAt = "";
  let fetchedAtMs = Number.NEGATIVE_INFINITY;

  for (const input of inputs) {
    const cache = parseCodexModelCache(input.json);
    if (!cache) continue;

    const cacheFetchedAtMs = Date.parse(cache.fetched_at);
    if (cacheFetchedAtMs > fetchedAtMs) {
      fetchedAt = cache.fetched_at;
      fetchedAtMs = cacheFetchedAtMs;
    }

    for (const model of cache.models) {
      const existing = byId.get(model.slug);
      if (existing) {
        if (!existing.accounts.includes(input.accountId)) {
          existing.accounts.push(input.accountId);
        }
        continue;
      }

      const efforts = Array.from(
        new Set(model.supported_reasoning_levels.map((level) => level.effort)),
      );
      const merged: CodexModel = {
        id: model.slug,
        label: model.display_name,
        efforts,
        defaultEffort: model.default_reasoning_level,
        visible: model.visibility === "list",
        accounts: [input.accountId],
      };
      byId.set(model.slug, merged);
      models.push(merged);
    }
  }

  return { fetchedAt, models };
}

export interface CodexModelsLoaderOptions {
  readonly accountManager: AccountManager;
  readonly accountBindings?: AccountBindingRegistry;
  readonly log?: (message: string) => void;
  readonly readTextFile?: ReadTextFile;
}

/** Reads every currently bound Codex account cache afresh for each request. */
export class CodexModelsLoader {
  private readonly warnedAccounts = new Set<string>();
  private readonly log: (message: string) => void;
  private readonly readTextFile: ReadTextFile;

  constructor(private readonly options: CodexModelsLoaderOptions) {
    this.log = options.log ?? ((message: string) => console.warn(message));
    this.readTextFile = options.readTextFile ?? readFile;
  }

  async load(): Promise<CodexModelsLoadResult> {
    const accounts = await this.options.accountManager.getAccounts();
    const inputs: CodexModelCacheInput[] = [];

    for (const account of accounts) {
      if (account.provider !== "codex") continue;
      const home = this.options.accountBindings?.resolve(account.id);
      if (!home) continue;

      try {
        const text = await this.readTextFile(join(home, "models_cache.json"), "utf8");
        const json: unknown = JSON.parse(text);
        if (!parseCodexModelCache(json)) throw new Error("invalid cache shape");
        inputs.push({ accountId: account.id, json });
      } catch {
        if (!this.warnedAccounts.has(account.id)) {
          this.warnedAccounts.add(account.id);
          this.log(`Codex models cache unavailable for account ${account.id}.`);
        }
      }
    }

    if (inputs.length === 0) {
      return { status: 503, body: { error: "no Codex models cache found" } };
    }
    return { status: 200, body: mergeCodexModelCaches(inputs) };
  }
}
