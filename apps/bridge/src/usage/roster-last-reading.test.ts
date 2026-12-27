import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createAccountBindingRegistry } from "../account-auth.js";
import {
  DEFAULT_ACCOUNT_POLICY,
  LEGACY_ACCOUNTS,
  type AccountEntry,
  type AccountId,
  type AccountPolicyDocument,
} from "../account-types.js";
import type { Profile } from "../profiles.js";
import {
  CLAUDE_STAGGER_MS,
  USAGE_CACHE_MS,
  USAGE_READING_FILE,
  UsageRosterService,
  parseStoredReading,
} from "./roster.js";

const SECRET = "sk-ant-secret-should-never-leak-9f3a";
const CODEX_SECRET = "codex-access-token-should-never-leak";
const CODEX_ACCT = "acct_redacted_codex";
const T0 = Date.parse("2026-09-09T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60_000;

const CLAUDE_IDS = ["claude_personal", "claude_personal_2", "claude_work", "claude_work_2"] as const;
const CODEX_IDS = ["codex_personal", "codex_work_1"] as const;

function claudeBody(pct: number): unknown {
  return {
    five_hour: { utilization: 5, resets_at: "2026-09-09T15:00:00.000Z" },
    seven_day: { utilization: pct, resets_at: "2026-09-14T12:00:00.000Z" },
  };
}

function codexBody(pct: number): unknown {
  return {
    rate_limit: {
      primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 1789000000 },
      secondary_window: { used_percent: pct, limit_window_seconds: 604800, reset_at: 1789400000 },
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A promise a test settles by hand, to hold a provider call open. */
function gate(): { readonly open: () => void; readonly opened: Promise<void> } {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const roots: string[] = [];
const started: UsageRosterService[] = [];
afterEach(async () => {
  // Let a refresh still running behind an answer, and the file it writes, finish before the folder goes.
  for (const service of started.splice(0)) {
    await service.refresh().catch(() => undefined);
    await service.storeSettled();
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface World {
  readonly root: string;
  readonly storePath: string;
  readonly clock: { value: number };
  readonly net: { pct: number; fail: boolean | "claude"; hold: Promise<void> | null; calls: string[] };
  readonly sleeps: number[];
  policy: AccountPolicyDocument;
  profiles: Profile[];
  accounts: readonly AccountEntry[];
  /** A new service over the same homes and data folder: what a Bridge restart is. */
  start(): UsageRosterService;
}

async function world(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "meridian-usage-reading-"));
  roots.push(root);
  const homesDir = join(root, "homes");
  const homes: { accountId: AccountId; home: string }[] = [];
  for (const id of [...CLAUDE_IDS, ...CODEX_IDS]) {
    const home = join(homesDir, id);
    await mkdir(home, { recursive: true });
    homes.push({ accountId: id, home });
    if (id.startsWith("claude")) {
      await writeFile(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }));
    } else {
      await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: CODEX_SECRET, account_id: CODEX_ACCT } }));
    }
  }
  const self: World = {
    root,
    storePath: join(root, "data", USAGE_READING_FILE),
    clock: { value: T0 },
    net: { pct: 20, fail: false, hold: null, calls: [] },
    sleeps: [],
    policy: DEFAULT_ACCOUNT_POLICY,
    profiles: [],
    accounts: LEGACY_ACCOUNTS,
    start: () => {
      const service = new UsageRosterService({
        now: () => self.clock.value,
        sleep: async (ms) => {
          self.sleeps.push(ms);
        },
        fetch: (async (url: unknown) => {
          self.net.calls.push(String(url));
          if (self.net.hold) await self.net.hold;
          const claude = String(url).includes("anthropic");
          if (self.net.fail === true || (self.net.fail === "claude" && claude)) throw new TypeError("fetch failed");
          return jsonResponse(claude ? claudeBody(self.net.pct) : codexBody(self.net.pct));
        }) as typeof fetch,
        bindings: createAccountBindingRegistry(homes, { allowlistedRoots: [homesDir] }),
        loadAccounts: () => self.accounts,
        loadPolicy: async () => self.policy,
        loadProfiles: async () => self.profiles,
        storePath: self.storePath,
      });
      started.push(service);
      return service;
    },
  };
  return self;
}

/** Wait for the refresh running behind an answer, and for the reading it keeps. */
async function settle(service: UsageRosterService): Promise<void> {
  await service.refresh();
  await service.storeSettled();
}

function weekly(roster: { accounts: readonly { accountId: string; weekly: { pct: number } | null }[] }, id: string): number | undefined {
  return roster.accounts.find((row) => row.accountId === id)?.weekly?.pct;
}

describe("the usage reading is answered at once and refreshed behind the answer", () => {
  it("answers an old reading without waiting for a provider, dated when it was taken, then replaces it", async () => {
    const w = await world();
    const service = w.start();
    const first = await service.get();
    expect(w.net.calls).toHaveLength(6);
    expect(weekly(first, "claude_personal")).toBe(20);

    w.clock.value = T0 + USAGE_CACHE_MS + 1;
    w.net.pct = 55;
    const held = gate();
    w.net.hold = held.opened;
    const old = await service.get();
    // Answered while the refresh has at most opened its first provider call, which is still held.
    expect(w.net.calls.length).toBeLessThanOrEqual(7);
    expect(weekly(old, "claude_personal")).toBe(20);
    expect(old.refreshedAt).toBe(new Date(T0).toISOString());
    expect(old.at).toBe(new Date(T0 + USAGE_CACHE_MS + 1).toISOString());

    held.open();
    w.net.hold = null;
    await settle(service);
    const fresh = await service.get();
    expect(weekly(fresh, "claude_personal")).toBe(55);
    expect(fresh.refreshedAt).toBe(new Date(T0 + USAGE_CACHE_MS + 1).toISOString());
    // One refresh for the old reading: six accounts, six calls, no more.
    expect(w.net.calls).toHaveLength(12);
  });

  it("three tabs asking at once, and a Refresh click, share one refresh: one call per account", async () => {
    const w = await world();
    const service = w.start();
    await service.get();
    w.clock.value = T0 + USAGE_CACHE_MS + 1;
    const held = gate();
    w.net.hold = held.opened;
    const tabs = await Promise.all([service.get(), service.get(), service.get()]);
    expect(tabs.map((roster) => roster.refreshedAt)).toEqual(Array(3).fill(new Date(T0).toISOString()));
    const clicked = service.refresh();
    const later = await Promise.all([service.get(), service.get(), service.get()]);
    expect(later.every((roster) => roster.refreshedAt === new Date(T0).toISOString())).toBe(true);
    held.open();
    w.net.hold = null;
    // The Refresh button still waits for the fresh figures.
    expect((await clicked).refreshedAt).toBe(new Date(T0 + USAGE_CACHE_MS + 1).toISOString());
    await Promise.all([service.get(), service.get(), service.get()]);
    expect(w.net.calls).toHaveLength(12);
  });

  it("keeps the 2-second stagger between Claude calls in a refresh behind an answer", async () => {
    const w = await world();
    const service = w.start();
    await service.get();
    expect(w.sleeps).toEqual(Array(3).fill(CLAUDE_STAGGER_MS));
    w.clock.value = T0 + USAGE_CACHE_MS + 1;
    await service.get();
    await settle(service);
    expect(w.sleeps).toEqual(Array(6).fill(CLAUDE_STAGGER_MS));
  });

  it("a reading inside the refresh period is answered from memory with no provider call, as before", async () => {
    const w = await world();
    const service = w.start();
    await service.get();
    w.clock.value = T0 + USAGE_CACHE_MS - 1;
    const cached = await service.get();
    expect(cached.refreshedAt).toBe(new Date(T0).toISOString());
    expect(w.net.calls).toHaveLength(6);
  });

  it("with nothing kept, the first request waits for the providers, as before", async () => {
    const w = await world();
    const first = await w.start().get();
    expect(w.net.calls).toHaveLength(6);
    expect(first.refreshedAt).toBe(new Date(T0).toISOString());
    expect(first.accounts.every((row) => row.status === "ok")).toBe(true);
  });

  it("waits for a fresh reading when the account policy changed, as before", async () => {
    const w = await world();
    const service = w.start();
    await service.get();
    w.policy = { ...w.policy, revision: w.policy.revision + 1 };
    w.net.pct = 77;
    w.clock.value = T0 + 1_000;
    const after = await service.get();
    expect(weekly(after, "claude_personal")).toBe(77);
    expect(after.refreshedAt).toBe(new Date(T0 + 1_000).toISOString());

    // The same after a restart: a reading kept under another policy is not shown.
    await service.storeSettled();
    w.policy = { ...w.policy, revision: w.policy.revision + 1 };
    w.net.pct = 88;
    w.clock.value = T0 + 2_000;
    const restarted = await w.start().get();
    expect(weekly(restarted, "claude_personal")).toBe(88);
  });

  it("a refresh that cannot run leaves the old reading in place, still dated when it was taken", async () => {
    const w = await world();
    const service = w.start();
    await service.get();
    w.clock.value = T0 + USAGE_CACHE_MS + 1;
    w.profiles = undefined as unknown as Profile[]; // makes the refresh itself throw
    const old = await service.get();
    await service.refresh().catch(() => undefined);
    const again = await service.get();
    expect(old.refreshedAt).toBe(new Date(T0).toISOString());
    expect(again.refreshedAt).toBe(new Date(T0).toISOString());
    expect(weekly(again, "claude_personal")).toBe(20);
  });
});

describe("the last usage reading is kept across a restart", () => {
  it("a Bridge just started answers from the kept reading with no provider call, then refreshes once", async () => {
    const w = await world();
    const before = w.start();
    await before.get();
    await before.storeSettled();
    expect(w.net.calls).toHaveLength(6);

    w.clock.value = T0 + 10 * 60_000;
    w.net.pct = 61;
    const held = gate();
    w.net.hold = held.opened;
    const service = w.start();
    const answers = await Promise.all([service.get(), service.get(), service.get()]);
    expect(w.net.calls.length).toBeLessThanOrEqual(7);
    for (const roster of answers) {
      expect(roster.refreshedAt).toBe(new Date(T0).toISOString());
      expect(roster.accounts).toHaveLength(6);
      expect(weekly(roster, "codex_personal")).toBe(20);
    }
    held.open();
    w.net.hold = null;
    await settle(service);
    expect(weekly(await service.get(), "codex_personal")).toBe(61);
    expect(w.net.calls).toHaveLength(12);
  });

  it("a kept reading younger than the refresh period costs no provider call after a restart", async () => {
    const w = await world();
    const before = w.start();
    await before.get();
    await before.storeSettled();
    w.clock.value = T0 + 60_000;
    const roster = await w.start().get();
    expect(roster.refreshedAt).toBe(new Date(T0).toISOString());
    expect(w.net.calls).toHaveLength(6);
  });

  it("a reading days old is still answered, dated days ago", async () => {
    const w = await world();
    const before = w.start();
    await before.get();
    await before.storeSettled();
    w.clock.value = T0 + 3 * DAY_MS;
    const held = gate();
    w.net.hold = held.opened;
    const roster = await w.start().get();
    expect(Date.parse(roster.at) - Date.parse(roster.refreshedAt ?? "")).toBe(3 * DAY_MS);
    held.open();
  });

  it("with no network after a restart the kept figures stay, marked stale and dated when last read", async () => {
    const w = await world();
    const before = w.start();
    await before.get();
    await before.storeSettled();

    w.clock.value = T0 + 2 * DAY_MS;
    w.net.fail = true;
    const service = w.start();
    const shown = await service.get();
    expect(shown.refreshedAt).toBe(new Date(T0).toISOString());
    await settle(service);
    const after = await service.get();
    for (const meter of after.accounts) {
      expect(meter.status).toBe("stale");
      expect(meter.weekly?.pct).toBe(20);
      expect(meter.note).toBe("fetch failed");
      // Never the time of the failed attempt: the time the provider last answered.
      expect(meter.readAt).toBe(new Date(T0).toISOString());
    }

    // And a second restart, still offline, keeps saying so.
    w.clock.value = T0 + 2 * DAY_MS + 10 * 60_000;
    const third = w.start();
    const again = await third.get();
    expect(again.accounts.every((meter) => meter.status === "stale" && meter.readAt === new Date(T0).toISOString())).toBe(true);
    await settle(third);
  });

  it("a provider that fails keeps its accounts' last figures as stale, dated, beside the other provider's fresh ones", async () => {
    const w = await world();
    const service = w.start();
    await service.get();
    const later = T0 + USAGE_CACHE_MS + 1;
    w.clock.value = later;
    w.net.pct = 44;
    w.net.fail = "claude";
    await service.get();
    await settle(service);
    const fresh = await service.get();
    for (const meter of fresh.accounts) {
      if (meter.provider === "claude") {
        expect(meter).toMatchObject({ status: "stale", weekly: { pct: 20 }, readAt: new Date(T0).toISOString() });
      } else {
        expect(meter).toMatchObject({ status: "ok", weekly: { pct: 44 }, readAt: new Date(later).toISOString() });
      }
    }
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["cut short", '{"schema":"meridian-usage-reading/v1","roster":{"refreshedAt":"2026-09-09T11:0'],
    ["not JSON", "{ this is not a reading"],
    ["another shape", JSON.stringify({ roster: { accounts: "all of them" } })],
    ["another version", JSON.stringify({ schema: "meridian-usage-reading/v0", roster: { at: "x", refreshedAt: "2026-09-09T11:00:00.000Z", accounts: [], profiles: [] } })],
    ["dated in the future", JSON.stringify({ schema: "meridian-usage-reading/v1", roster: { at: "x", refreshedAt: "2026-09-10T11:00:00.000Z", accounts: [], profiles: [] } })],
    ["a meter with a percentage that is not a number", JSON.stringify({ schema: "meridian-usage-reading/v1", roster: { refreshedAt: "2026-09-09T11:00:00.000Z", profiles: [], accounts: [{ accountId: "claude_personal", provider: "claude", label: "x", status: "ok", weekly: { pct: "12", resetAt: null }, fiveHour: null, note: null, source: "fetched" }] } })],
  ])("a kept file that is %s is ignored: the request waits for the providers and the file is rewritten", async (_name, content) => {
    const w = await world();
    if (content !== null) {
      await mkdir(join(w.root, "data"), { recursive: true });
      await writeFile(w.storePath, content);
    }
    const service = w.start();
    const roster = await service.get();
    expect(w.net.calls).toHaveLength(6);
    expect(roster.refreshedAt).toBe(new Date(T0).toISOString());
    expect(roster.accounts.every((row) => row.status === "ok")).toBe(true);
    await service.storeSettled();
    expect(parseStoredReading(await readFile(w.storePath, "utf8"), T0)).not.toBeNull();
  });

  it("the kept file holds meters and nothing from a credential file", async () => {
    const w = await world();
    w.profiles = [{
      id: "claude", label: "claude", harness: "claude", model: "m", effort: "high", accountRef: "claude_personal",
      fallbackProfileId: null, rank: 1, capabilities: [], limits: {},
    }];
    const service = w.start();
    await service.get();
    await service.storeSettled();
    const text = await readFile(w.storePath, "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("sk-ant");
    expect(text).not.toContain(CODEX_SECRET);
    expect(text).not.toContain(CODEX_ACCT);
    expect(text.toLowerCase()).not.toMatch(/token|authorization|bearer|credential/);
    const stored = JSON.parse(text) as { roster: { accounts: Record<string, unknown>[] } };
    expect(Object.keys(stored.roster.accounts[0]!).sort()).toEqual([
      "accountId", "capped", "credits", "fiveHour", "label", "note", "provider", "readAt", "source", "status", "unknownWindows", "weekly",
    ]);
  });

  it("a kept reading drops an account removed since, and shows a renamed one by its current label", async () => {
    const w = await world();
    const before = w.start();
    await before.get();
    await before.storeSettled();
    w.accounts = LEGACY_ACCOUNTS.filter((account) => account.id !== "claude_work_2").map((account) =>
      account.id === "codex_personal" ? { ...account, label: "Renamed" } : account,
    );
    w.clock.value = T0 + 10 * 60_000;
    const held = gate();
    w.net.hold = held.opened;
    const roster = await w.start().get();
    expect(roster.accounts.map((row) => row.accountId)).not.toContain("claude_work_2");
    expect(roster.accounts.find((row) => row.accountId === "codex_personal")?.label).toBe("Renamed");
    held.open();
  });

  it("a kept file that cannot be written leaves the answer unchanged", async () => {
    const w = await world();
    const service = new UsageRosterService({
      now: () => T0,
      sleep: async () => {},
      fetch: (async () => jsonResponse(claudeBody(9))) as typeof fetch,
      loadAccounts: () => [],
      storePath: w.storePath,
      writeStore: async () => {
        throw new Error("disk full");
      },
    });
    const roster = await service.get();
    await service.storeSettled();
    expect(roster.accounts).toEqual([]);
  });

  it("near-cap marks in a kept reading are the ones that reading had, under its own date", async () => {
    const w = await world();
    w.profiles = [{
      id: "claude", label: "claude", harness: "claude", model: "m", effort: "high", accountRef: "claude_personal",
      fallbackProfileId: null, rank: 1, capabilities: [], limits: {},
    }];
    w.net.pct = 95;
    const before = w.start();
    expect((await before.get()).profiles[0]).toMatchObject({ profileId: "claude", nearCap: true });
    await before.storeSettled();

    w.clock.value = T0 + 10 * 60_000;
    w.net.pct = 10;
    const service = w.start();
    const old = await service.get();
    expect(old.profiles[0]).toMatchObject({ profileId: "claude", nearCap: true });
    expect(old.refreshedAt).toBe(new Date(T0).toISOString());
    await settle(service);
    expect((await service.get()).profiles[0]).toMatchObject({ profileId: "claude", nearCap: false });
  });
});
