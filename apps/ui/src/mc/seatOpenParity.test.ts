/**
 * UI-9 decision 6: a seat opens on the same profile, model, effort, account
 * and fast lane after Open moved to the Bridge. Each row runs
 *  - the OLD resolution: the cockpit's own `workerTerminalLaunch` (cached
 *    roster + this browser's localStorage: seatLaunch.ts, accountChoice.ts,
 *    fastMode.ts, all unchanged by the move), and
 *  - the NEW one: the Bridge's real `openSeat` (POST /seats/open, dry run)
 *    over the same registry row, profiles and accounts, with
 *    seat-launch-prefs.json filled by the cockpit's one-time localStorage
 *    migration, turned into a tile launch by `workerTerminalLaunchFromIdentity`
 * and requires them to be identical.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transport", () => ({
  getTransport: () => ({ call: vi.fn(), subscribe: vi.fn() }),
}));

import { openSeat, parseSeatOpenRequest } from "../../../bridge/src/seat-open";
import {
  applySeatLaunchPrefsPatch,
  emptySeatLaunchPrefs,
  validateSeatLaunchPrefsPatch,
} from "../../../bridge/src/seat-launch-prefs";
import { seatChoiceStorageKey, type AccountOption } from "./accountChoice";
import { fastModeStorageKey } from "./fastMode";
import { workerTerminalLaunch, workerTerminalLaunchFromIdentity } from "./MissionControl";
import type { Project } from "./projectModel";
import type { RailProfile } from "./railLabel";
import {
  localLaunchPrefs,
  publishSeatRoster,
  resetSeatRosterForTesting,
  type AccountPolicyLite,
} from "./seatPresentation";

const PROJECT_FOLDER = "C:\\Projects\\Parity";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

const PROFILES: RailProfile[] = [
  { id: "claude", label: "Claude", harness: "claude", model: "claude-opus-5-5", rank: 1, effort: "high" },
  { id: "claude-sonnet", label: "Claude Sonnet", harness: "claude", model: "claude-sonnet-5-5", rank: 2, effort: "medium" },
  { id: "codex", label: "Codex", harness: "codex", model: "gpt-6.2-sol", rank: 3 },
  { id: "codex-900k", label: "Codex 900K", harness: "codex", model: "gpt-6-sol-900k", rank: 4, effort: "xhigh" },
  { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7", rank: 5 },
  { id: "grok-b", label: "Grok B", harness: "grok", model: "grok-4.7", rank: 6, standby: true, effort: "n/a" },
  { id: "antigravity", label: "Antigravity", harness: "antigravity", model: "gemini-4-hydrogen-high", rank: 7 },
  { id: "opencode", label: "OpenCode", harness: "opencode", model: "llama.cpp/qwen3.8-27b", rank: 8, effort: "n/a" },
  { id: "muse", label: "Muse", harness: "muse", model: "subscription-default", rank: 9, effort: "n/a" },
];

const ACCOUNTS: AccountOption[] = [
  { id: "claude_personal", label: "Claude Personal", provider: "claude" },
  { id: "claude_work", label: "Claude Work", provider: "claude" },
  { id: "codex_personal", label: "Codex Personal", provider: "codex" },
  { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
];

const POLICY_ON: AccountPolicyLite = {
  enabled: true,
  policies: [
    { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
    { provider: "claude", primary: "claude_personal", fallbackOrder: [], automaticFallback: false },
  ],
};

type ParityRow = {
  name: string;
  worker: Record<string, unknown>;
  policy?: Record<string, unknown>;
  profiles?: RailProfile[];
  accounts?: AccountOption[];
  accountPolicy?: AccountPolicyLite | null;
  /** This browser's localStorage before the move. */
  storage?: Record<string, string>;
};

const seat = (n: number, fields: Record<string, unknown>) => ({
  id: `parity-w${n}`,
  number: n,
  folder: `${PROJECT_FOLDER}\\w${n}`,
  label: `Worker ${n}`,
  ...fields,
});

const ROWS: ParityRow[] = [
  { name: "recorded profile matching the row", worker: seat(1, { harness: "claude", model: "claude-opus-5-5", lastProfileId: "claude" }) },
  { name: "recorded profile on the harness, row model differs (row wins)", worker: seat(2, { harness: "codex", model: "gpt-6-sol-900k", lastProfileId: "codex" }) },
  { name: "recorded profile gone: the harness default profile", worker: seat(3, { harness: "grok", model: "grok-4.7", lastProfileId: "deleted" }) },
  { name: "recorded profile on another harness", worker: seat(4, { harness: "grok", model: "grok-4.7", lastProfileId: "claude" }) },
  { name: "generic seat with only a recorded profile", worker: seat(5, { lastProfileId: "grok" }) },
  { name: "no policy, direct harness and model", worker: seat(6, { harness: "antigravity", model: "legacy-gemini-model" }) },
  { name: "no policy, harness only", worker: seat(7, { harness: "codex" }) },
  { name: "unassigned seat", worker: seat(8, {}) },
  { name: "retired model on the row (shared legacy table)", worker: seat(9, { harness: "grok", model: "grok-4.6", lastProfileId: "grok" }) },
  { name: "retired Spark id", worker: seat(10, { harness: "codex", model: "gpt-5.3-codex-spark" }) },
  {
    name: "project policy, direct legacy harness matching a profile",
    worker: seat(11, { harness: "claude", model: "claude-sonnet-5-5" }),
    policy: { profileOrder: ["claude-sonnet", "claude"], profileStandby: [] },
  },
  {
    name: "project policy, direct harness with no matching model",
    worker: seat(12, { harness: "claude", model: "claude-haiku-5" }),
    policy: { profile_order: ["claude"], profile_standby: ["claude-sonnet"] },
  },
  {
    name: "project policy, recorded standby profile still opens",
    worker: seat(13, { harness: "grok", model: "grok-4.7", lastProfileId: "grok-b" }),
    policy: { profileOrder: [], profileStandby: ["grok-b"] },
  },
  { name: "profile effort n/a falls back to the harness default", worker: seat(14, { harness: "grok", model: "grok-4.7", lastProfileId: "grok-b" }) },
  { name: "profile with its own effort", worker: seat(15, { harness: "codex", model: "gpt-6-sol-900k", lastProfileId: "codex-900k" }) },
  { name: "OpenCode catalog model on the row", worker: seat(16, { harness: "opencode", model: "openrouter/nvidia/nemotron-ultra" }) },
  { name: "Muse seat", worker: seat(17, { harness: "muse", model: "subscription-default", lastProfileId: "muse" }) },
  {
    name: "explicit seat account pick",
    worker: seat(18, { harness: "claude", model: "claude-opus-5-5", lastProfileId: "claude" }),
    storage: { [seatChoiceStorageKey(`${PROJECT_FOLDER}\\w18`)]: "claude_work" },
  },
  { name: "codex under the policy primary", worker: seat(19, { harness: "codex", model: "gpt-6.2-sol", lastProfileId: "codex" }) },
  {
    name: "stale seat pick falls through to the policy",
    worker: seat(20, { harness: "codex", model: "gpt-6.2-sol", lastProfileId: "codex" }),
    storage: { [seatChoiceStorageKey(`${PROJECT_FOLDER}\\w20`)]: "codex_retired" },
  },
  {
    name: "routing switched off: the harness default account",
    worker: seat(21, { harness: "codex", model: "gpt-6.2-sol", lastProfileId: "codex" }),
    accountPolicy: { ...POLICY_ON, enabled: false },
  },
  {
    name: "fast lane on for claude",
    worker: seat(22, { harness: "claude", model: "claude-opus-5-5", lastProfileId: "claude" }),
    storage: { [fastModeStorageKey("claude")]: "true", [fastModeStorageKey("codex")]: "false" },
  },
  {
    name: "fast flag never reaches a harness without a lane",
    worker: seat(23, { harness: "grok", model: "grok-4.7", lastProfileId: "grok" }),
    storage: { [fastModeStorageKey("claude")]: "true", [fastModeStorageKey("codex")]: "true" },
  },
  {
    name: "accounts not loaded yet: the remembered pick",
    worker: seat(24, { harness: "claude", model: "claude-opus-5-5", lastProfileId: "claude" }),
    accounts: [],
    storage: { [seatChoiceStorageKey(`${PROJECT_FOLDER}\\w24`)]: "claude_work" },
  },
  {
    name: "forward-slash folder on the row",
    worker: { ...seat(25, { harness: "codex", model: "gpt-6.2-sol", lastProfileId: "codex" }), folder: "C:/Projects/Parity/w25" },
    storage: { [seatChoiceStorageKey("C:/Projects/Parity/w25")]: "codex_personal" },
  },
];

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  resetSeatRosterForTesting();
});

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
  resetSeatRosterForTesting();
});

async function both(row: ParityRow) {
  const profiles = row.profiles ?? PROFILES;
  const accounts = row.accounts ?? ACCOUNTS;
  const accountPolicy = row.accountPolicy === undefined ? POLICY_ON : row.accountPolicy;
  for (const [key, value] of Object.entries(row.storage ?? {})) storage.setItem(key, value);
  const project = { name: "Parity", folder: PROJECT_FOLDER, workers: [row.worker], ...(row.policy ?? {}) } as unknown as Project;

  // OLD: what the cockpit resolved on its own before /seats/open.
  publishSeatRoster({ workers: [row.worker] as never, profiles, accounts, accountPolicy });
  const old = workerTerminalLaunch(row.worker, project);

  // NEW: the cockpit's migration fills seat-launch-prefs.json, the Bridge resolves.
  const migrated = validateSeatLaunchPrefsPatch({ ...localLaunchPrefs(storage), fillOnly: true });
  if (!migrated.ok) throw new Error(migrated.error);
  const prefs = applySeatLaunchPrefsPatch(emptySeatLaunchPrefs(), migrated.patch);
  let fresh: ReturnType<typeof workerTerminalLaunch> = null;
  try {
    const reply = await openSeat(
      parseSeatOpenRequest({ seatId: row.worker.id, projectFolder: PROJECT_FOLDER, dryRun: true }),
      {
        readRegistry: async () => [project as unknown as Record<string, unknown>],
        loadProfiles: async () => profiles,
        loadAccounts: async () => accounts,
        loadAccountPolicy: async () => accountPolicy,
        loadPrefs: async () => prefs,
        startPty: async () => {
          throw new Error("dry run");
        },
      },
    );
    fresh = workerTerminalLaunchFromIdentity(reply.launch, String(row.worker.folder).trim(), {
      projectFolder: PROJECT_FOLDER,
      seatId: String(row.worker.id),
    });
  } catch (error) {
    if ((error as { code?: string }).code !== "seat_not_openable") throw error;
  }
  return { old, fresh };
}

describe("Open: the cockpit's old resolution and the Bridge's /seats/open agree", () => {
  it.each(ROWS.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    const { old, fresh } = await both(row);
    expect(fresh).toEqual(old);
  });

  it("the table exercises every outcome that matters", async () => {
    const results = await Promise.all(ROWS.map(async (row) => ({ row, ...(await both(row)) })));
    const byName = new Map(results.map((result) => [result.row.name, result.fresh]));
    // Not opening at all is one of the outcomes both sides must agree on.
    expect(byName.get("unassigned seat")).toBeNull();
    // No profile carries the row's model under a policy: both open the harness default profile.
    expect(byName.get("project policy, direct harness with no matching model")?.opts.profileId).toBe("claude");
    expect(byName.get("explicit seat account pick")?.opts.accountId).toBe("claude_work");
    expect(byName.get("codex under the policy primary")?.opts.accountId).toBe("codex_work_1");
    expect(byName.get("routing switched off: the harness default account")?.opts.accountId).toBe("codex_personal");
    expect(byName.get("fast lane on for claude")?.opts.fast).toBe(true);
    expect(byName.get("fast flag never reaches a harness without a lane")?.opts.fast).toBe(false);
    expect(byName.get("retired model on the row (shared legacy table)")?.model).toBe("grok-4.7");
    expect(byName.get("profile effort n/a falls back to the harness default")?.opts.effort).toBe("high");
    expect(byName.get("forward-slash folder on the row")?.opts.accountId).toBe("codex_personal");
  });
});
