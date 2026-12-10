import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CLAUDE_ACCOUNT_IDS, CODEX_ACCOUNT_IDS, type AccountId } from "../account-types.js";
import { canonicalizePath } from "./collectors/util.js";

/**
 * One configured home. sourceId is an account id or `<harness>:default`.
 * Paths stay inside the worker command; public collect responses never include them.
 */
export interface CollectorSource {
  readonly harness: string;
  readonly sourceId: string;
  readonly harnessHome?: string;
  readonly adoptLegacyCheckpoint: boolean;
  readonly unavailable: boolean;
}

export interface BindingLookup {
  resolve(accountId: string): string | undefined;
}

interface AccountSpec {
  readonly harness: "claude" | "codex";
  readonly ids: readonly AccountId[];
  readonly envKey: string;
  readonly fallbackDir: string;
}

const ACCOUNT_SPECS: readonly AccountSpec[] = [
  { harness: "claude", ids: CLAUDE_ACCOUNT_IDS, envKey: "CLAUDE_CONFIG_DIR", fallbackDir: ".claude" },
  { harness: "codex", ids: CODEX_ACCOUNT_IDS, envKey: "CODEX_HOME", fallbackDir: ".codex" },
];

const OTHER_HARNESSES: readonly { readonly harness: string; readonly home: (env: NodeJS.ProcessEnv) => string }[] = [
  { harness: "antigravity", home: () => path.join(os.homedir(), ".gemini", "antigravity-cli") },
  { harness: "grok", home: () => path.join(os.homedir(), ".grok") },
  { harness: "opencode", home: () => path.join(os.homedir(), ".config", "opencode") },
  { harness: "muse", home: () => path.join(os.homedir(), ".config", "muse") },
];

function comparable(value: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
}

/** A configured account home must already be a real directory. Symlinks are not roots. */
function validatedAccountHome(home: string): string | undefined {
  const resolved = path.resolve(home);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return undefined;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  try {
    return fs.realpathSync(resolved);
  } catch {
    return undefined;
  }
}

function defaultHome(spec: AccountSpec, env: NodeJS.ProcessEnv): string {
  const fromEnv = env[spec.envKey];
  const raw = typeof fromEnv === "string" && fromEnv.trim().length > 0
    ? fromEnv
    : path.join(os.homedir(), spec.fallbackDir);
  return canonicalizePath(raw);
}

function sourcesForAccounts(spec: AccountSpec, bindings: BindingLookup | undefined, env: NodeJS.ProcessEnv): CollectorSource[] {
  if (!bindings) {
    return [{
      harness: spec.harness,
      sourceId: `${spec.harness}:default`,
      harnessHome: defaultHome(spec, env),
      adoptLegacyCheckpoint: true,
      unavailable: false,
    }];
  }

  const resolved: { id: string; home: string }[] = [];
  const unavailableIds: string[] = [];
  let sawConfigured = false;
  for (const id of spec.ids) {
    let home: string | undefined;
    try {
      home = bindings.resolve(id);
    } catch {
      home = undefined;
    }
    // An unbound account is not a configured source; only a returned home
    // that fails validation is retained as unavailable.
    if (typeof home !== "string" || home.trim().length === 0) continue;
    sawConfigured = true;
    const canonical = validatedAccountHome(home);
    if (!canonical) {
      unavailableIds.push(id);
      continue;
    }
    resolved.push({ id, home: canonical });
  }

  // No configured home for this harness: keep the environment/default source.
  // Do not invent an all-account failure from accounts that were never bound.
  if (!sawConfigured) {
    return [{
      harness: spec.harness,
      sourceId: `${spec.harness}:default`,
      harnessHome: defaultHome(spec, env),
      adoptLegacyCheckpoint: true,
      unavailable: false,
    }];
  }

  const fallback = comparable(defaultHome(spec, env));
  const seen = new Set<string>();
  const sources: CollectorSource[] = [];
  for (const row of resolved) {
    const key = comparable(row.home);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({
      harness: spec.harness,
      sourceId: row.id,
      harnessHome: row.home,
      adoptLegacyCheckpoint: key === fallback,
      unavailable: false,
    });
  }
  for (const id of unavailableIds) {
    sources.push({
      harness: spec.harness,
      sourceId: id,
      adoptLegacyCheckpoint: false,
      unavailable: true,
    });
  }
  // A configured harness with no surviving home keeps its coverage gap: the
  // fallback default source coexists with the unavailable entries, which the
  // merged harness report surfaces instead of a healthy zero.
  if (resolved.length === 0) {
    sources.push({
      harness: spec.harness,
      sourceId: `${spec.harness}:default`,
      harnessHome: defaultHome(spec, env),
      adoptLegacyCheckpoint: true,
      unavailable: false,
    });
  }
  return sources;
}

/** Snapshot of known account homes plus the four single-home harnesses. Bounded by KNOWN_ACCOUNTS. */
export function snapshotCollectorSources(
  bindings: BindingLookup | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CollectorSource[] {
  const sources: CollectorSource[] = [];
  for (const spec of ACCOUNT_SPECS) {
    sources.push(...sourcesForAccounts(spec, bindings, env));
  }
  for (const entry of OTHER_HARNESSES) {
    sources.push({
      harness: entry.harness,
      sourceId: `${entry.harness}:default`,
      harnessHome: canonicalizePath(entry.home(env)),
      adoptLegacyCheckpoint: true,
      unavailable: false,
    });
  }
  return sources;
}
