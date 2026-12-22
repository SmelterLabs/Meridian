import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProcessRunner } from "./bounded-spawn.js";
import type { CodexModelsLoadResult } from "./codex-models.js";
import { ModelChangeApplyError } from "./model-defaults-apply.js";
import { createModelFleet, validateModelDefaultsBody, type ModelFleet } from "./model-fleet.js";
import { createModelInventoryService } from "./model-inventory.js";
import { ProfilesStore } from "./profiles.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "meridian-model-fleet-"));
  tempDirs.push(dir);
  return dir;
}

function makeCodexResult(
  models: Array<{ id: string; label?: string; efforts?: string[]; visible?: boolean }>,
): CodexModelsLoadResult {
  return {
    status: 200,
    body: {
      fetchedAt: "2026-11-18T12:00:00Z",
      models: models.map((m) => ({
        id: m.id,
        label: m.label ?? m.id,
        efforts: m.efforts ?? ["low", "medium", "high"],
        defaultEffort: "medium",
        visible: m.visible ?? true,
        accounts: ["codex_personal"],
      })),
    },
  };
}

describe("validateModelDefaultsBody", () => {
  it("accepts exact { harness, model, effort } strings and rejects everything else", () => {
    expect(
      validateModelDefaultsBody({ harness: "codex", model: "gpt-6.2-sol", effort: "medium" }),
    ).toEqual({
      ok: true,
      input: { harness: "codex", model: "gpt-6.2-sol", effort: "medium" },
    });

    expect(validateModelDefaultsBody(null).ok).toBe(false);
    expect(validateModelDefaultsBody([]).ok).toBe(false);
    expect(validateModelDefaultsBody("str").ok).toBe(false);
    expect(validateModelDefaultsBody({ harness: "codex", model: "gpt-6.2-sol" }).ok).toBe(false);
    expect(
      validateModelDefaultsBody({ harness: "codex", model: "gpt-6.2-sol", effort: "medium", extra: 1 }).ok,
    ).toBe(false);
    expect(
      validateModelDefaultsBody({ harness: "unknown", model: "x", effort: "high" }).ok,
    ).toBe(false);
    expect(
      validateModelDefaultsBody({ harness: "codex", model: 123, effort: "medium" }).ok,
    ).toBe(false);
    expect(
      validateModelDefaultsBody({ harness: "codex", model: "gpt-6.2-sol", effort: null }).ok,
    ).toBe(false);
  });
});

describe("createModelFleet", () => {
  it("reports snapshot shape, tracks validationInventory, filters retired ids, and retains dropped-known ids", async () => {
    const dir = await makeTempDir();

    let codexList = [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-custom-beta", label: "GPT Custom Beta", efforts: ["high"] },
    ];
    let grokStdout = [
      "Available models:",
      "  * grok-4.7 (default)",
      "  - grok-4.6",
    ].join("\n");
    let agyStdout = [
      "Fetching available models...",
      "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
      "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
    ].join("\n");

    let fleetRef: ModelFleet | null = null;
    const profilesStore = new ProfilesStore(dir, {
      inventory: () => fleetRef?.validationInventory() ?? null,
    });
    const inventory = createModelInventoryService({
      appDataDir: dir,
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      fs: { fileExists: async () => true },
      codexModels: { load: async () => makeCodexResult(codexList) },
      runner: async (exe) => ({
        exitCode: 0,
        signal: null,
        stdout: exe.endsWith("grok.exe") ? grokStdout : agyStdout,
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    });
    const fleet = createModelFleet({
      appDataDir: dir,
      inventory,
      profilesStore,
    });
    fleetRef = fleet;

    expect(fleet.validationInventory()).toBeNull();

    const initial = await fleet.snapshot();
    expect(initial.schema).toBe("meridian-model-fleet/v1");
    expect(initial.refreshedAt).toBeNull();
    expect(initial.harnesses.codex.source).toBe("static");
    expect(initial.defaults.codex).toEqual({ model: "gpt-6.2-sol", effort: "medium" });
    expect(initial.lastChanges).toEqual([]);
    expect(fleet.validationInventory()).not.toBeNull();

    // Refresh 1: loads live inventory; retired grok-4.6 and gemini-3.8-flash-high must be filtered.
    const r1 = await fleet.refresh();
    expect(r1.refreshedAt).not.toBeNull();
    expect(r1.harnesses.grok.models.map((m) => m.id)).toEqual(["grok-4.7"]);
    expect(r1.harnesses.antigravity.models.map((m) => m.id)).toEqual(["gemini-4-hydrogen-high"]);
    expect(r1.harnesses.codex.models.map((m) => m.id)).toContain("gpt-custom-beta");
    expect(fleet.validationInventory()!.grok.models.map((m) => m.id)).not.toContain("grok-4.6");
    expect(fleet.validationInventory()!.antigravity.models.map((m) => m.id)).not.toContain("gemini-3.8-flash-high");

    // Save a profile using gpt-custom-beta while it is live.
    const docBeforeDrop = await profilesStore.getDocument();
    const updatedProfiles = docBeforeDrop.profiles.map((p) =>
      p.id === "codex" ? { ...p, model: "gpt-custom-beta", effort: "high" } : p,
    );
    await profilesStore.save(updatedProfiles, docBeforeDrop.revision);

    // Refresh 2: CLI drops gpt-custom-beta, but known set keeps it valid in validationInventory().
    codexList = [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high"] }];
    const r2 = await fleet.refresh();
    expect(r2.harnesses.codex.models.map((m) => m.id)).not.toContain("gpt-custom-beta");
    expect(fleet.validationInventory()!.codex.models).toContainEqual({
      id: "gpt-custom-beta",
      label: "gpt-custom-beta",
      efforts: null,
    });

    // ProfilesStore.save still accepts the dropped-but-known gpt-custom-beta!
    const docAfterDrop = await profilesStore.getDocument();
    const savedAgain = await profilesStore.save(
      docAfterDrop.profiles,
      docAfterDrop.revision,
    );
    expect(savedAgain.profiles.find((p) => p.id === "codex")?.model).toBe("gpt-custom-beta");
  });

  it("offers only the newest model of each family, whichever CLI lists it", async () => {
    const dir = await makeTempDir();
    const claude = ["claude-opus-5-7", "claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-6"];
    const fleet = createModelFleet({
      appDataDir: dir,
      profilesStore: new ProfilesStore(dir),
      inventory: createModelInventoryService({
        appDataDir: dir,
        platform: "linux",
        env: {},
        codexModels: { load: async () => makeCodexResult(
          ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-5.6-luna"].map((id) => ({ id, label: id, efforts: ["low"] })),
        ) },
        claudeModels: { load: async () => ({ ok: true, models: claude.map((id) => ({ id, label: id, efforts: null })) }) },
      }),
    });
    const { harnesses } = await fleet.refresh();
    expect(harnesses.claude.source).toBe("live");
    expect(harnesses.codex.models.map((m) => m.id)).toEqual([
      "gpt-6.3-astra", "gpt-6.3-astra-900k", "gpt-6.2-sol", "gpt-6.2-sol-900k", "gpt-5.6-luna", "gpt-5.6-luna-900k",
    ]);
    expect(harnesses.claude.models.map((m) => m.id)).toEqual(["claude-opus-5-7", "claude-fable-5-2", "claude-sonnet-5-6"]);
  });

  it("refresh applies supersessions to profiles, and repeat refresh is a no-op", async () => {
    const dir = await makeTempDir();

    let codexList = [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"] },
    ];
    let tick = 0;

    let fleetRef: ModelFleet | null = null;
    const profilesStore = new ProfilesStore(dir, {
      inventory: () => fleetRef?.validationInventory() ?? null,
    });
    const inventory = createModelInventoryService({
      appDataDir: dir,
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      fs: { fileExists: async () => true },
      codexModels: { load: async () => makeCodexResult(codexList) },
      runner: async (exe) => ({
        exitCode: 0,
        signal: null,
        stdout: exe.endsWith("grok.exe")
          ? "Available models:\n  * grok-4.7 (default)\n"
          : "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
      now: () => new Date(Date.parse("2026-11-18T21:00:00.000Z") + tick++ * 1000),
    });

    const commitSpy = vi.fn(
      (await import("./model-defaults-apply.js")).commitModelChanges,
    );
    const fleet = createModelFleet({
      appDataDir: dir,
      inventory,
      profilesStore,
      commitChanges: commitSpy,
    });
    fleetRef = fleet;

    // First refresh: no supersessions -> commitModelChanges is skipped.
    const r1 = await fleet.refresh();
    expect(commitSpy).not.toHaveBeenCalled();
    expect(r1.lastChanges).toEqual([]);

    // Second refresh: gpt-6.3-sol arrives -> supersedes gpt-6.2-sol and gpt-6.2-sol-900k.
    codexList = [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-6.3-sol", label: "GPT-6.3-Sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"] },
    ];
    const r2 = await fleet.refresh();
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(r2.defaults.codex).toEqual({ model: "gpt-6.3-sol", effort: "medium" });
    expect(r2.lastChanges.map((c) => `${c.from}->${c.to}`)).toEqual([
      "gpt-6.2-sol->gpt-6.3-sol",
    ]);

    // Repeat refresh: no new supersessions -> commitModelChanges skipped, lastChanges unchanged.
    const r3 = await fleet.refresh();
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(r3.lastChanges).toEqual(r2.lastChanges);
  });

  it("setDefault changes the profile and surfaces ModelChangeApplyError", async () => {
    const dir = await makeTempDir();

    let fleetRef: ModelFleet | null = null;
    const profilesStore = new ProfilesStore(dir, {
      inventory: () => fleetRef?.validationInventory() ?? null,
    });
    const inventory = createModelInventoryService({
      appDataDir: dir,
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      fs: { fileExists: async () => true },
      codexModels: {
        load: async () =>
          makeCodexResult([
            { id: "gpt-6.2-sol", efforts: ["low", "medium", "high"] },
            { id: "gpt-6.3-sol", efforts: ["low", "medium", "high"] },
          ]),
      },
      runner: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "Available models:\n  * grok-4.7 (default)\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    });
    const fleet = createModelFleet({
      appDataDir: dir,
      inventory,
      profilesStore,
    });
    fleetRef = fleet;

    await expect(
      fleet.setDefault({ harness: "codex", model: "not-a-model", effort: "high" }),
    ).rejects.toMatchObject({ code: "model_not_selectable" });

    try {
      await fleet.setDefault({ harness: "codex", model: "gpt-6.2-sol", effort: "bogus" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ModelChangeApplyError);
      expect((err as ModelChangeApplyError).code).toBe("effort_not_supported");
    }

    const updated = await fleet.setDefault({
      harness: "codex",
      model: "gpt-6.2-astra",
      effort: "high",
    });
    expect(updated.defaults.codex).toEqual({ model: "gpt-6.2-astra", effort: "high" });

  });

  it("accepts a local model as an OpenCode default, keeps it while its server is off, and never supersedes with it", async () => {
    const dir = await makeTempDir();
    let fleetRef: ModelFleet | null = null;
    const profilesStore = new ProfilesStore(dir, { inventory: () => fleetRef?.validationInventory() ?? null });
    const inventory = createModelInventoryService({
      appDataDir: dir,
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      fs: { fileExists: async () => true },
      codexModels: { load: async () => makeCodexResult([{ id: "gpt-6.2-sol" }]) },
      runner: async () => ({
        exitCode: 0, signal: null, stdout: "Available models:\n  * grok-4.7 (default)\n", stderr: "", timedOut: false, aborted: false,
      }),
    });
    // What the catalogue reports: the servers' models, including a newer version of one family.
    let local = [
      { id: "ollama/sparrow:7b", label: "sparrow:7b", efforts: null },
      { id: "ollama/sparrow:8b", label: "sparrow:8b", efforts: null },
    ];
    const fleet = createModelFleet({ appDataDir: dir, inventory, profilesStore, localModels: async () => local });
    fleetRef = fleet;

    const listed = await fleet.snapshot();
    expect(listed.harnesses.opencode.models.map((model) => model.id)).toEqual([
      "default", "zai/glm-5.3", "zai/glm-5.3-flash", "ollama/sparrow:7b", "ollama/sparrow:8b",
    ]);
    // Only OpenCode's list gains them.
    expect(listed.harnesses.codex.models.map((model) => model.id)).not.toContain("ollama/sparrow:7b");

    const set = await fleet.setDefault({ harness: "opencode", model: "ollama/sparrow:7b", effort: "n/a" });
    expect(set.defaults.opencode).toEqual({ model: "ollama/sparrow:7b", effort: "n/a" });
    await expect(fleet.setDefault({ harness: "opencode", model: "ollama/never-seen", effort: "n/a" }))
      .rejects.toMatchObject({ code: "model_not_selectable" });
    await expect(fleet.setDefault({ harness: "codex", model: "ollama/sparrow:7b", effort: "medium" }))
      .rejects.toMatchObject({ code: "model_not_selectable" });

    // A refresh sees a newer local model of the same family and moves nothing.
    const refreshed = await fleet.refresh();
    expect(refreshed.defaults.opencode.model).toBe("ollama/sparrow:7b");
    expect(refreshed.lastChanges.filter((change) => change.reason === "superseded" && change.harness === "opencode")).toEqual([]);
    expect((await inventory.snapshot()).known.opencode ?? []).not.toContain("ollama/sparrow:8b");

    // The servers cannot be asked at all (the catalogue throws): the saved default is not rewritten.
    local = [];
    const failing = createModelFleet({
      appDataDir: dir, inventory, profilesStore, localModels: async () => { throw new Error("no answer"); },
    });
    fleetRef = failing;
    expect((await failing.snapshot()).defaults.opencode.model).toBe("ollama/sparrow:7b");
    expect((await failing.refresh()).defaults.opencode.model).toBe("ollama/sparrow:7b");
    // A fresh store, as after a Bridge restart with the server off: still the saved model.
    const reread = new ProfilesStore(dir, { inventory: () => null });
    expect((await reread.getDocument()).profiles.find((profile) => profile.id === "opencode")?.model).toBe("ollama/sparrow:7b");
  });

  it("coalesces concurrent refresh() calls and serializes refresh() against setDefault()", async () => {
    const dir = await makeTempDir();

    const order: string[] = [];
    let releaseGrok!: () => void;
    const grokGate = new Promise<void>((resolve) => {
      releaseGrok = resolve;
    });

    const runner: ProcessRunner = vi.fn(async (exe) => {
      if (exe.endsWith("grok.exe")) {
        order.push("refresh:start");
        await grokGate;
        order.push("refresh:end");
        return {
          exitCode: 0,
          signal: null,
          stdout: "Available models:\n  * grok-4.7 (default)\n",
          stderr: "",
          timedOut: false,
          aborted: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      };
    });

    const profilesStore = new ProfilesStore(dir, {
    });
    const inventory = createModelInventoryService({
      appDataDir: dir,
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      fs: { fileExists: async () => true },
      codexModels: { load: async () => makeCodexResult([{ id: "gpt-6.2-sol" }]) },
      runner,
    });

    const origCommit = (await import("./model-defaults-apply.js")).commitModelChanges;
    const fleet = createModelFleet({
      appDataDir: dir,
      inventory,
      profilesStore,
      commitChanges: async (d, req) => {
        order.push("setDefault");
        return origCommit(d, req);
      },
    });

    const pRefresh1 = fleet.refresh();
    const pRefresh2 = fleet.refresh();
    const pSetDefault = fleet.setDefault({ harness: "codex", model: "gpt-6.2-astra", effort: "high" });

    releaseGrok();
    const [r1, r2, sd] = await Promise.all([pRefresh1, pRefresh2, pSetDefault]);

    expect(r1.refreshedAt).toBe(r2.refreshedAt);
    expect(sd.defaults.codex).toEqual({ model: "gpt-6.2-astra", effort: "high" });
    expect(runner).toHaveBeenCalledTimes(2); // coalesced into a single refresh run
    expect(order).toEqual(["refresh:start", "refresh:end", "setDefault"]);
  });

  it("retains pending supersessions when commit throws on first refresh, applies on retry, and yields nothing on third", async () => {
    const dir = await makeTempDir();

    let codexList = [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high"] }];
    let tick = 0;

    let fleetRef: ModelFleet | null = null;
    const profilesStore = new ProfilesStore(dir, {
      inventory: () => fleetRef?.validationInventory() ?? null,
    });
    const inventory = createModelInventoryService({
      appDataDir: dir,
      platform: "win32",
      env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
      fs: { fileExists: async () => true },
      codexModels: { load: async () => makeCodexResult(codexList) },
      runner: async (exe) => ({
        exitCode: 0,
        signal: null,
        stdout: exe.endsWith("grok.exe")
          ? "Available models:\n  * grok-4.7 (default)\n"
          : "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
      now: () => new Date(Date.parse("2026-11-18T21:00:00.000Z") + tick++ * 1000),
    });

    const realCommit = (await import("./model-defaults-apply.js")).commitModelChanges;
    let shouldFailCommit = true;
    const commitMock = vi.fn(async (d, req) => {
      if (shouldFailCommit) {
        throw new Error("simulated commit failure");
      }
      return realCommit(d, req);
    });

    const fleet = createModelFleet({
      appDataDir: dir,
      inventory,
      profilesStore,
      commitChanges: commitMock,
    });
    fleetRef = fleet;

    // Baseline refresh.
    await fleet.refresh();

    // Refresh 1 with new model: commit throws -> error surfaces, supersession stays pending.
    codexList = [
      { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high"] },
      { id: "gpt-6.3-sol", label: "GPT-6.3-Sol", efforts: ["low", "medium", "high"] },
    ];
    await expect(fleet.refresh()).rejects.toThrow("simulated commit failure");
    expect((await fleet.snapshot()).defaults.codex.model).toBe("gpt-6.2-sol");

    // Refresh 2: commit succeeds -> applies the pending supersession and acknowledges it.
    shouldFailCommit = false;
    const r2 = await fleet.refresh();
    expect(commitMock).toHaveBeenCalledTimes(2);
    expect(r2.defaults.codex.model).toBe("gpt-6.3-sol");
    expect(r2.lastChanges.map((c) => `${c.from}->${c.to}`)).toEqual(["gpt-6.2-sol->gpt-6.3-sol"]);

    // Refresh 3: nothing pending -> commit is skipped, lastChanges unchanged.
    const r3 = await fleet.refresh();
    expect(commitMock).toHaveBeenCalledTimes(2);
    expect(r3.lastChanges).toEqual(r2.lastChanges);
  });
});
