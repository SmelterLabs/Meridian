import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import type { AccountManager, PublicAccount } from "./account-types.js";
import { CodexModelsLoader, mergeCodexModelCaches, probeCodexModels } from "./codex-models.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function cache(fetchedAt: string, models: unknown[]): unknown {
  return { fetched_at: fetchedAt, models };
}

function model(
  slug: string,
  label: string,
  visibility: "list" | "hide" = "list",
  efforts = ["low", "medium", "high"],
): unknown {
  return {
    slug,
    display_name: label,
    default_reasoning_level: "low",
    supported_reasoning_levels: efforts.map((effort) => ({ effort, description: `${effort} description` })),
    visibility,
    context_window: 272000,
    base_instructions: "long prompt text must not affect the response",
  };
}

function accountManager(accounts: PublicAccount[]): AccountManager {
  return {
    getAccounts: async () => accounts,
    getPolicy: vi.fn(),
    savePolicy: vi.fn(),
    updateAccountHealth: vi.fn(),
  };
}

function publicAccount(id: "codex_personal" | "codex_work_1"): PublicAccount {
  return {
    id,
    provider: "codex",
    label: id,
    state: "ready",
    checkedAt: null,
    resetAt: null,
    identityVerified: true,
  };
}

async function makeHomes(): Promise<{
  root: string;
  personal: string;
  work: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "meridian-codex-models-"));
  dirs.push(root);
  const personal = join(root, ".codex");
  const work = join(root, ".codex-work1");
  await mkdir(personal);
  await mkdir(work);
  return { root, personal, work };
}

describe("mergeCodexModelCaches", () => {
  it("prefers the tier list and only offers Fast across compatible accounts", () => {
    const base = model("demo", "Demo") as object;
    const source = (accountId: string, tiers: object) => ({ accountId,
      json: cache("2026-09-24T06:30:00Z", [{ ...base, ...tiers }]) });
    const fast = source("first", { service_tiers: [{ id: "priority" }] });
    const legacy = source("second", { additional_speed_tiers: ["fast"] });
    const off = source("third", { service_tiers: [], additional_speed_tiers: ["fast"] });
    expect(mergeCodexModelCaches([fast, legacy]).models[0]?.fast).toBe(true);
    expect(mergeCodexModelCaches([fast, off]).models[0]?.fast).toBeFalsy();
    expect(mergeCodexModelCaches([off, fast]).models[0]?.fast).toBeFalsy();
  });
  it("merges overlapping models in first-home order with account availability", () => {
    const result = mergeCodexModelCaches([
      {
        accountId: "codex_personal",
        json: cache("2026-09-24T06:30:00Z", [
          model("gpt-5.6-sol", "GPT-5.6-Sol", "list", ["low", "medium", "high", "xhigh", "max", "ultra"]),
          model("gpt-5.6-terra", "GPT-5.6-Terra", "hide"),
        ]),
      },
      {
        accountId: "codex_work_1",
        json: cache("2026-09-24T06:32:39Z", [
          model("gpt-5.6-sol", "Different label is ignored", "hide"),
          model("gpt-5.5", "GPT-5.5"),
        ]),
      },
    ]);

    expect(result.fetchedAt).toBe("2026-09-24T06:32:39Z");
    expect(result.models.map((entry) => entry.id)).toEqual([
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.5",
    ]);
    expect(result.models[0]).toEqual({
      id: "gpt-5.6-sol",
      label: "GPT-5.6-Sol",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultEffort: "low",
      visible: true,
      accounts: ["codex_personal", "codex_work_1"],
    });
    expect(result.models[1]).toMatchObject({ visible: false, accounts: ["codex_personal"] });
  });
});

describe("CodexModelsLoader", () => {
  it("skips a corrupt cache, reads the valid cache, and warns only once", async () => {
    const homes = await makeHomes();
    await writeFile(join(homes.personal, "models_cache.json"), "{ corrupt", "utf8");
    await writeFile(
      join(homes.work, "models_cache.json"),
      JSON.stringify(cache("2026-09-24T06:32:39Z", [model("gpt-5.6-sol", "GPT-5.6-Sol")])),
      "utf8",
    );
    const bindings = createAccountBindingRegistry(
      [
        { accountId: "codex_personal", home: homes.personal },
        { accountId: "codex_work_1", home: homes.work },
      ],
      { allowlistedRoots: [homes.root] },
    );
    const log = vi.fn();
    const loader = new CodexModelsLoader({
      accountManager: accountManager([publicAccount("codex_personal"), publicAccount("codex_work_1")]),
      accountBindings: bindings,
      log,
    });

    const first = await loader.load();
    const second = await loader.load();

    expect(first).toEqual({
      status: 200,
      body: {
        fetchedAt: "2026-09-24T06:32:39Z",
        models: [
          {
            id: "gpt-5.6-sol",
            label: "GPT-5.6-Sol",
            efforts: ["low", "medium", "high"],
            defaultEffort: "low",
            visible: true,
            accounts: ["codex_work_1"],
          },
        ],
      },
    });
    expect(second).toEqual(first);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("Codex models cache unavailable for account codex_personal.");
  });

  it("returns the exact 503 response when no account has a readable cache", async () => {
    const homes = await makeHomes();
    const bindings = createAccountBindingRegistry(
      [
        { accountId: "codex_personal", home: homes.personal },
        { accountId: "codex_work_1", home: homes.work },
      ],
      { allowlistedRoots: [homes.root] },
    );
    const loader = new CodexModelsLoader({
      accountManager: accountManager([publicAccount("codex_personal"), publicAccount("codex_work_1")]),
      accountBindings: bindings,
      log: () => {},
    });

    expect(await loader.load()).toEqual({
      status: 503,
      body: { error: "no Codex models cache found" },
    });
  });
});

/** A stand-in for `codex app-server --stdio`: answers `initialize`, then `model/list` in two pages. */
const FAKE_APP_SERVER = `
const silent = process.argv[2] === "silent";
const efforts = (list) => list.map((reasoningEffort) => ({ reasoningEffort, description: "" }));
const pages = {
  "": { data: [
    { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", hidden: false,
      serviceTiers: [{ id: "priority" }],
      supportedReasoningEfforts: efforts(["low", "medium", "high", "xhigh", "max", "ultra"]), defaultReasoningEffort: "medium" },
    { id: "not-a-model" },
  ], nextCursor: "page-2" },
  "page-2": { data: [
    { id: "gpt-reserve", model: "gpt-reserve", displayName: "GPT-Reserve", hidden: true,
      supportedReasoningEfforts: efforts(["low"]), defaultReasoningEffort: "low" },
    { id: process.env.CODEX_HOME, model: "home:" + process.env.CODEX_HOME, displayName: "Home", hidden: true,
      supportedReasoningEfforts: [], defaultReasoningEffort: "low" },
  ], nextCursor: null },
};
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (frame.id === undefined) continue;
    if (frame.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: frame.id, result: { userAgent: "fake" } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "remoteControl/status/changed", params: {} }) + "\\n");
    } else if (frame.method === "model/list" && !silent) {
      if (frame.params.includeHidden !== true) throw new Error("includeHidden missing");
      process.stdout.write(JSON.stringify({ id: frame.id, result: pages[frame.params.cursor ?? ""] }) + "\\n");
    }
  }
});
setInterval(() => {}, 1000);
`;

async function fakeAppServer(mode: "answer" | "silent"): Promise<{
  home: string;
  children: ChildProcessWithoutNullStreams[];
  spawnAppServer: (home: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;
}> {
  const home = await mkdtemp(join(tmpdir(), "meridian-codex-probe-"));
  dirs.push(home);
  const script = join(home, "fake-app-server.cjs");
  await writeFile(script, FAKE_APP_SERVER, "utf8");
  const children: ChildProcessWithoutNullStreams[] = [];
  return {
    home,
    children,
    spawnAppServer: (_home, env) => {
      const child = spawn(process.execPath, [script, mode], { env, stdio: "pipe", windowsHide: true });
      children.push(child);
      return child;
    },
  };
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

describe("probeCodexModels", () => {
  it("asks the app-server for every page under the account's CODEX_HOME and ends the child", async () => {
    const fake = await fakeAppServer("answer");

    const json = await probeCodexModels(fake.home, {
      spawnAppServer: fake.spawnAppServer,
      env: { ...process.env, MERIDIAN_TEST: "fixture" },
      now: () => new Date("2026-12-11T22:00:00.000Z"),
    });

    expect(json).toEqual({
      fetched_at: "2026-12-11T22:00:00.000Z",
      models: [
        {
          slug: "gpt-6.3-astra",
          service_tiers: [{ id: "priority" }],
          display_name: "GPT-6.3-Astra",
          default_reasoning_level: "medium",
          supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({ effort })),
          visibility: "list",
        },
        {
          slug: "gpt-reserve",
          display_name: "GPT-Reserve",
          default_reasoning_level: "low",
          supported_reasoning_levels: [{ effort: "low" }],
          visibility: "hide",
        },
        {
          slug: `home:${fake.home}`,
          display_name: "Home",
          default_reasoning_level: "low",
          supported_reasoning_levels: [],
          visibility: "hide",
        },
      ],
    });
    expect(mergeCodexModelCaches([{ accountId: "codex_personal", json }]).models[0]).toMatchObject({
      id: "gpt-6.3-astra",
      visible: true,
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    });
    expect(fake.children).toHaveLength(1);
    expect(hasExited(fake.children[0]!)).toBe(true);
  });

  it("gives up at the time limit and ends a CLI that never answers", async () => {
    const fake = await fakeAppServer("silent");
    const started = Date.now();

    await expect(
      probeCodexModels(fake.home, { spawnAppServer: fake.spawnAppServer, timeoutMs: 400 }),
    ).rejects.toThrow("Codex model probe timed out.");

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(hasExited(fake.children[0]!)).toBe(true);
  });

  it("rejects when the CLI cannot be started", async () => {
    const home = await mkdtemp(join(tmpdir(), "meridian-codex-probe-"));
    dirs.push(home);
    await expect(
      probeCodexModels(home, {
        spawnAppServer: (_home, env) =>
          spawn(join(home, "no-such-codex.exe"), [], { env, stdio: "pipe", windowsHide: true }),
      }),
    ).rejects.toThrow();
  });
});

describe("CodexModelsLoader live", () => {
  async function staleHomes() {
    const homes = await makeHomes();
    // What an older Codex on the same PC leaves behind: no gpt-6.3-astra.
    for (const home of [homes.personal, homes.work]) {
      await writeFile(
        join(home, "models_cache.json"),
        JSON.stringify({
          ...(cache("2026-12-01T00:00:00Z", [model("gpt-6.2-sol", "GPT-6.2-Sol")]) as object),
          client_version: "0.174.0",
        }),
        "utf8",
      );
    }
    const bindings = createAccountBindingRegistry(
      [
        { accountId: "codex_personal", home: homes.personal },
        { accountId: "codex_work_1", home: homes.work },
      ],
      { allowlistedRoots: [homes.root] },
    );
    return { homes, bindings };
  }

  it("takes each account's models from the CLI, not from a stale models_cache.json", async () => {
    const { homes, bindings } = await staleHomes();
    const probe = vi.fn(async (home: string) =>
      cache("2026-12-11T22:00:00Z", [
        model("gpt-6.3-astra", "GPT-6.3-Astra"),
        ...(home === homes.work ? [model("gpt-6.2-sol", "GPT-6.2-Sol")] : []),
      ]),
    );
    const loader = new CodexModelsLoader({
      accountManager: accountManager([publicAccount("codex_personal"), publicAccount("codex_work_1")]),
      accountBindings: bindings,
      log: () => {},
      probe,
    });

    const live = await loader.load({ live: true });

    expect(probe.mock.calls.map(([home]) => home)).toEqual([homes.personal, homes.work]);
    expect(live.status).toBe(200);
    if (live.status !== 200) return;
    expect(live.body.fetchedAt).toBe("2026-12-11T22:00:00Z");
    expect(live.body.models.map((entry) => [entry.id, entry.accounts])).toEqual([
      ["gpt-6.3-astra", ["codex_personal", "codex_work_1"]],
      ["gpt-6.2-sol", ["codex_work_1"]],
    ]);

    // A plain read stays a file read: it never starts the CLI.
    probe.mockClear();
    const cached = await loader.load();
    expect(probe).not.toHaveBeenCalled();
    expect(cached.status === 200 && cached.body.models.map((entry) => entry.id)).toEqual(["gpt-6.2-sol"]);
  });

  it("falls back to an account's models_cache.json when its probe times out or answers nonsense", async () => {
    const { homes, bindings } = await staleHomes();
    const log = vi.fn();
    const loader = new CodexModelsLoader({
      accountManager: accountManager([publicAccount("codex_personal"), publicAccount("codex_work_1")]),
      accountBindings: bindings,
      log,
      probe: async (home) => {
        if (home === homes.personal) throw new Error("Codex model probe timed out.");
        return { models: "nonsense" };
      },
    });

    const result = await loader.load({ live: true });

    expect(result).toEqual({
      status: 200,
      body: {
        fetchedAt: "2026-12-01T00:00:00Z",
        models: [
          {
            id: "gpt-6.2-sol",
            label: "GPT-6.2-Sol",
            efforts: ["low", "medium", "high"],
            defaultEffort: "low",
            visible: true,
            accounts: ["codex_personal", "codex_work_1"],
          },
        ],
      },
    });
    expect(log.mock.calls.map(([message]) => message)).toEqual([
      "Codex CLI model probe failed for account codex_personal (Codex model probe timed out.); using its models cache.",
      "Codex CLI gave no model list for account codex_work_1; using its models cache.",
    ]);
  });

  it("answers 503 when neither the CLI nor a cache has a list", async () => {
    const homes = await makeHomes();
    const bindings = createAccountBindingRegistry(
      [{ accountId: "codex_personal", home: homes.personal }],
      { allowlistedRoots: [homes.root] },
    );
    const loader = new CodexModelsLoader({
      accountManager: accountManager([publicAccount("codex_personal")]),
      accountBindings: bindings,
      log: () => {},
      probe: async () => {
        throw new Error("spawn ENOENT");
      },
    });

    expect(await loader.load({ live: true })).toEqual({
      status: 503,
      body: { error: "no Codex models cache found" },
    });
  });
});
