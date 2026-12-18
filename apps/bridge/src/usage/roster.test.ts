import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createAccountBindingRegistry } from "../account-auth.js";
import {
  DEFAULT_ACCOUNT_POLICY,
  LEGACY_ACCOUNTS,
  type AccountId,
  type AccountPolicyDocument,
} from "../account-types.js";
import type { Profile } from "../profiles.js";
import {
  CLAUDE_STAGGER_MS,
  CLAUDE_UA,
  CLAUDE_USAGE_URL,
  CODEX_USAGE_URL,
  USAGE_CACHE_MS,
  UsageRosterService,
  parseClaudeUsage,
  parseCodexUsage,
  unknownWindowsFor,
} from "./roster.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const CLAUDE_FIXTURE = JSON.parse(
  readFileSync(join(FIXTURES, "claude-oauth-usage.json"), "utf8"),
) as unknown;
const CODEX_FIXTURE = JSON.parse(
  readFileSync(join(FIXTURES, "codex-wham-usage.json"), "utf8"),
) as unknown;

/** The live shape once seen: weekly present, five-hour absent. */
const CODEX_WEEKLY_ONLY = {
  plan_type: "pro",
  rate_limit: {
    primary_window: {
      used_percent: 30,
      limit_window_seconds: 604800,
      reset_at: 1789000000,
    },
    secondary_window: null,
  },
};
const SECRET = "sk-ant-secret-should-never-leak-9f3a";
const CODEX_SECRET = "codex-access-token-should-never-leak";
const CODEX_ACCT = "acct_redacted_codex";

const T0 = Date.parse("2026-09-09T12:00:00.000Z");

function profile(partial: Partial<Profile> & Pick<Profile, "id" | "harness">): Profile {
  return {
    label: partial.id,
    model: "gpt-x",
    effort: "high",
    accountRef: null,
    fallbackProfileId: null,
    rank: 1,
    capabilities: [],
    limits: {},
    ...partial,
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "meridian-usage-"));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseClaudeUsage / parseCodexUsage (captured, redacted)", () => {
  it("reads Claude seven_day + five_hour utilization as percentages (not 0–1)", () => {
    const parsed = parseClaudeUsage(CLAUDE_FIXTURE);
    expect(parsed.weekly).toEqual({
      pct: 9,
      resetAt: "2026-06-27T18:59:59.8+00:00",
    });
    expect(parsed.fiveHour).toEqual({
      pct: 17,
      resetAt: "2026-06-21T04:49:59.8+00:00",
    });
  });

  it("treats an idle Claude window reported as null as absent, not a failure", () => {
    const parsed = parseClaudeUsage({
      five_hour: null,
      seven_day: { utilization: 3.0, resets_at: "2026-11-14T19:00:00.498065+00:00" },
      seven_day_opus: null,
    });
    expect(parsed.weekly).toEqual({ pct: 3, resetAt: "2026-11-14T19:00:00.498065+00:00" });
    expect(parsed.fiveHour).toBeNull();
    expect(() => parseClaudeUsage({ five_hour: null, seven_day: null })).toThrow();
  });

  it("classifies Codex windows by limit_window_seconds and ISO-normalizes reset_at", () => {
    const parsed = parseCodexUsage(CODEX_FIXTURE);
    expect(parsed.weekly?.pct).toBe(7);
    expect(parsed.fiveHour?.pct).toBe(1);
    expect(parsed.weekly?.windowSecs).toBe(604800);
    expect(parsed.fiveHour?.windowSecs).toBe(18000);
    expect(Date.parse(parsed.weekly!.resetAt!)).toBe(1782404719 * 1000);
    expect(Date.parse(parsed.fiveHour!.resetAt!)).toBe(1782010030 * 1000);
    expect(parsed.plan).toBe("prolite");
  });

  it("treats a missing Codex window as null, never an error", () => {
    const parsed = parseCodexUsage({
      plan_type: "pro",
      rate_limit: {
        primary_window: {
          used_percent: 42,
          limit_window_seconds: 604800,
          reset_at: 1782404719,
        },
        secondary_window: null,
      },
    });
    expect(parsed.weekly?.pct).toBe(42);
    expect(parsed.fiveHour).toBeNull();
  });
});


describe("UsageRosterService", () => {
  async function setup(options: {
    readonly fetch?: typeof fetch;
    readonly now?: { value: number };
    readonly profiles?: Profile[];
    readonly policy?: AccountPolicyDocument;
  } = {}) {
    const root = await tempDir();
    const homesDir = join(root, "homes");
    const homes: { accountId: AccountId; home: string }[] = [];
    for (const id of [
      "claude_personal",
      "claude_personal_2",
      "claude_work",
      "claude_work_2",
      "codex_personal",
      "codex_work_1",
    ] as const) {
      const home = join(homesDir, id);
      await mkdir(home, { recursive: true });
      homes.push({ accountId: id, home });
    }
    const clock = options.now ?? { value: T0 };
    const fetchImpl: typeof fetch =
      options.fetch ??
      (async (url) => {
        if (String(url).includes("anthropic")) return jsonResponse(CLAUDE_FIXTURE);
        if (String(url).includes("chatgpt.com")) return jsonResponse(CODEX_FIXTURE);
        return jsonResponse({}, 404);
      });
    const sleeps: number[] = [];
    const service = new UsageRosterService({
      now: () => clock.value,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetch: fetchImpl,
      bindings: createAccountBindingRegistry(homes, { allowlistedRoots: [homesDir] }),
      loadAccounts: () => LEGACY_ACCOUNTS,
      loadPolicy: async () => options.policy ?? DEFAULT_ACCOUNT_POLICY,
      loadProfiles: async () => options.profiles ?? [],
    });
    return { service, homes, clock, sleeps, root };
  }

  async function writeClaudeCreds(home: string): Promise<void> {
    await writeFile(
      join(home, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }),
      "utf8",
    );
  }

  async function writeCodexCreds(home: string): Promise<void> {
    await writeFile(
      join(home, "auth.json"),
      JSON.stringify({ tokens: { access_token: CODEX_SECRET, account_id: CODEX_ACCT } }),
      "utf8",
    );
  }

  it("fetches Claude/Codex per bound home, staggers Claude by 2s, and caches 5 min", async () => {
    const { service, homes, clock, sleeps, root } = await setup();
    try {
      for (const row of homes) {
        if (row.accountId.startsWith("claude")) await writeClaudeCreds(row.home);
        else await writeCodexCreds(row.home);
      }
      const first = await service.get();
      expect(first.accounts).toHaveLength(6);
      const claude = first.accounts.find((row) => row.accountId === "claude_personal");
      expect(claude).toMatchObject({
        status: "ok",
        source: "fetched",
        weekly: { pct: 9 },
        fiveHour: { pct: 17 },
        capped: null,
      });
      const codex = first.accounts.find((row) => row.accountId === "codex_personal");
      expect(codex).toMatchObject({ status: "ok", source: "fetched", weekly: { pct: 7 } });
      expect(sleeps.filter((ms) => ms === CLAUDE_STAGGER_MS)).toHaveLength(3);
      const dumped = JSON.stringify(first);
      expect(dumped).not.toContain(SECRET);
      expect(dumped).not.toContain(CODEX_SECRET);
      expect(dumped).not.toContain(CODEX_ACCT);

      clock.value = T0 + USAGE_CACHE_MS - 1;
      const cached = await service.get();
      expect(cached.refreshedAt).toBe(first.refreshedAt);

      clock.value = T0 + USAGE_CACHE_MS + 1;
      const refreshed = await service.refresh();
      expect(refreshed.refreshedAt).not.toBe(first.refreshedAt);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps last good as stale on fetch failure; unknown when never fetched", async () => {
    let failClaude = false;
    const { service, homes, clock, root } = await setup({
      fetch: async (url) => {
        if (String(url).includes("anthropic")) {
          if (failClaude) return jsonResponse({ error: "nope" }, 500);
          return jsonResponse(CLAUDE_FIXTURE);
        }
        return jsonResponse(CODEX_FIXTURE);
      },
    });
    try {
      await writeClaudeCreds(homes.find((row) => row.accountId === "claude_personal")!.home);
      const ok = await service.refresh();
      expect(ok.accounts.find((row) => row.accountId === "claude_personal")?.status).toBe("ok");
      failClaude = true;
      clock.value = T0 + USAGE_CACHE_MS + 1;
      const stale = await service.refresh();
      const meter = stale.accounts.find((row) => row.accountId === "claude_personal");
      expect(meter?.status).toBe("stale");
      expect(meter?.weekly?.pct).toBe(9);
      expect(meter?.note).toMatch(/HTTP 500/);
      expect(JSON.stringify(stale)).not.toContain(SECRET);
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    const fresh = await setup();
    try {
      const never = await fresh.service.get();
      expect(
        never.accounts.every((row) => row.status === "unknown" || row.status === "needs_login"),
      ).toBe(true);
    } finally {
      await rm(fresh.root, { recursive: true, force: true });
    }
  });

  it("marks needs_login when the home has no credentials, never fetching", async () => {
    const urls: string[] = [];
    const { service, root } = await setup({
      fetch: async (url) => {
        urls.push(String(url));
        return jsonResponse({});
      },
    });
    try {
      const roster = await service.get();
      expect(urls).toEqual([]);
      expect(
        roster.accounts.find((row) => row.accountId === "claude_personal")?.status,
      ).toBe("needs_login");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not demand a login when the home has a year token the meter cannot read", async () => {
    const urls: string[] = [];
    const { service, homes, root } = await setup({
      fetch: async (url) => {
        urls.push(String(url));
        return jsonResponse({});
      },
    });
    try {
      const home = homes.find((row) => row.accountId === "claude_work")!.home;
      await writeFile(join(home, "oauth-token.txt"), "sk-ant-oat-synthetic-year-token\n", "utf8");
      const roster = await service.get();
      const meter = roster.accounts.find((row) => row.accountId === "claude_work");
      expect(meter?.status).toBe("unknown");
      expect(meter?.note).toBe("year token cannot read usage");
      expect(urls).toEqual([]);
      expect(JSON.stringify(roster)).not.toContain("sk-ant-oat");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("derives profile accountId from accountRef else policy primary, whatever the model is called", async () => {
    const { service, homes, root } = await setup({
      profiles: [
        profile({ id: "claude-profile", harness: "claude", accountRef: "claude_work" }),
        profile({ id: "codex-profile", harness: "codex", accountRef: null }),
        profile({
          id: "opencode-own",
          harness: "opencode",
          model: "example-local/qwen9.9-11b",
          accountRef: null,
        }),
      ],
    });
    try {
      await writeClaudeCreds(homes.find((row) => row.accountId === "claude_work")!.home);
      const roster = await service.get();
      expect(roster.profiles).toEqual(
        expect.arrayContaining([
          {
            profileId: "claude-profile",
            accountId: "claude_work",
            nearCap: false,
            reason: null,
            unknownWindows: [],
          },
          {
            profileId: "codex-profile",
            accountId: "codex_personal",
            nearCap: false,
            reason: null,
            // This home has no credentials, so the account reported nothing.
            unknownWindows: ["weekly", "fiveHour"],
          },
          {
            // OpenCode has no account policy and this profile names no account: nothing was read for it.
            profileId: "opencode-own",
            accountId: null,
            nearCap: false,
            reason: null,
            unknownWindows: ["weekly", "fiveHour"],
          },
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("gives a profile on a local model no account and no usage window", async () => {
    const { service, root } = await setup({
      profiles: [
        // Even bound to an account that is near its cap, a local model is never measured against it.
        profile({ id: "local-coder", harness: "opencode", model: "ollama/sparrow:7b", accountRef: "claude_personal" }),
        profile({ id: "local-row", harness: "opencode", model: "local-ep-0a1b2c3d/nest/osprey-9b:Q4", accountRef: null }),
        profile({ id: "cloud", harness: "opencode", model: "zai/glm-5.3", accountRef: null }),
      ],
    });
    try {
      const roster = await service.get();
      const byId = new Map(roster.profiles.map((row) => [row.profileId, row]));
      const none = { accountId: null, nearCap: false, reason: null, unknownWindows: [] };
      expect(byId.get("local-coder")).toEqual({ profileId: "local-coder", ...none });
      expect(byId.get("local-row")).toEqual({ profileId: "local-row", ...none });
      // Another OpenCode model is not local: what was not read is still unknown.
      expect(byId.get("cloud")).toMatchObject({ accountId: null, unknownWindows: ["weekly", "fiveHour"] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sets nearCap from weekly/five-hour thresholds", async () => {
    const { service, homes, root } = await setup({
      profiles: [profile({ id: "claude-profile", harness: "claude", accountRef: "claude_personal" })],
      fetch: async (url) => {
        if (String(url).includes("anthropic")) {
          return jsonResponse({
            seven_day: { utilization: 91, resets_at: "2026-09-16T00:00:00Z" },
            five_hour: { utilization: 10, resets_at: "2026-09-09T17:00:00Z" },
          });
        }
        return jsonResponse(CODEX_FIXTURE);
      },
    });
    try {
      await writeClaudeCreds(homes.find((row) => row.accountId === "claude_personal")!.home);
      const roster = await service.get();
      const row = roster.profiles.find((item) => item.profileId === "claude-profile");
      expect(row?.nearCap).toBe(true);
      expect(row?.reason).toBe("weekly 91% >= 90% (resets 2026-09-16T00:00:00Z)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports an absent five-hour window as unknown, never as 0% and never as headroom", async () => {
    const { service, homes, root } = await setup({
      profiles: [profile({ id: "codex-profile", harness: "codex", accountRef: "codex_personal" })],
      fetch: async (url) => {
        if (String(url).includes("chatgpt.com")) return jsonResponse(CODEX_WEEKLY_ONLY);
        return jsonResponse(CLAUDE_FIXTURE);
      },
    });
    try {
      await writeCodexCreds(homes.find((row) => row.accountId === "codex_personal")!.home);
      const roster = await service.get();
      const meter = roster.accounts.find((row) => row.accountId === "codex_personal")!;
      expect(meter.status).toBe("ok");
      expect(meter.weekly?.pct).toBe(30);
      expect(meter.fiveHour).toBeNull();
      expect(meter.unknownWindows).toEqual(["fiveHour"]);
      expect(unknownWindowsFor(meter)).toEqual(["fiveHour"]);
      const row = roster.profiles.find((item) => item.profileId === "codex-profile")!;
      expect(row.nearCap).toBe(false);
      expect(row.unknownWindows).toEqual(["fiveHour"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sends the claude-cli User-Agent on Claude fetches", async () => {
    const headersSeen: string[] = [];
    const { service, homes, root } = await setup({
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (String(url) === CLAUDE_USAGE_URL) {
          headersSeen.push(headers.get("user-agent") ?? "");
          return jsonResponse(CLAUDE_FIXTURE);
        }
        expect(String(url)).toBe(CODEX_USAGE_URL);
        return jsonResponse(CODEX_FIXTURE);
      },
    });
    try {
      await writeClaudeCreds(homes.find((row) => row.accountId === "claude_personal")!.home);
      await service.refresh();
      expect(headersSeen[0]).toBe(CLAUDE_UA);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("credential hygiene", () => {
  it("never writes credential bytes into notes or serialized roster", async () => {
    const root = await mkdtemp(join(tmpdir(), "meridian-usage-hygiene-"));
    try {
      const home = join(root, "homes", "claude_personal");
      await mkdir(home, { recursive: true });
      await writeFile(
        join(home, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }),
        "utf8",
      );
      const service = new UsageRosterService({
        now: () => T0,
        sleep: async () => {},
        fetch: async () => jsonResponse(CLAUDE_FIXTURE),
        bindings: createAccountBindingRegistry(
          [{ accountId: "claude_personal", home }],
          { allowlistedRoots: [join(root, "homes")] },
        ),
      });
      const roster = await service.get();
      const blob = JSON.stringify(roster);
      expect(blob).not.toContain(SECRET);
      expect(blob).not.toContain("sk-ant");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
