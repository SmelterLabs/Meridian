import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import type { AccountManager, PublicAccount } from "./account-types.js";
import { CodexModelsLoader, mergeCodexModelCaches } from "./codex-models.js";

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
