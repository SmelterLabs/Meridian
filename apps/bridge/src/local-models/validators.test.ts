/** A local model through the places that decide whether a model may be saved, replaced or picked. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { LocalModelServer } from "../../../../shared/contracts/local-models.js";
import { ModelChangeApplyError, planModelChanges } from "../model-defaults-apply.js";
import { legacyModelUpgrade, MODEL_DEFAULTS_HARNESSES } from "../model-defaults-policy.js";
import { detectSupersessions } from "../model-family.js";
import { createModelFleet } from "../model-fleet.js";
import type { FleetInventory } from "../model-fleet-types.js";
import { createModelInventoryService } from "../model-inventory.js";
import { isProfileModelAllowed, ProfilesStore, type Profile, type ProfilesDocument } from "../profiles.js";
import { pickNextFallbackReviewerModel, pickReviewerModel } from "../review-settings.js";

const AT = "2026-11-20T10:00:00.000Z";
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function profile(id: string, harness: Profile["harness"], model: string, effort: string | null): Profile {
  return { id, label: id, harness, model, effort, accountRef: null, fallbackProfileId: null, rank: 1, capabilities: ["code"], limits: {} };
}

/** An inventory in which no CLI lists any model: a local model is in none of them. */
const EMPTY_INVENTORY = Object.fromEntries(
  MODEL_DEFAULTS_HARNESSES.map((harness) => [harness, { source: "static", models: [], error: null }]),
) as unknown as FleetInventory;

const OLLAMA_OFF: LocalModelServer = {
  providerId: "ollama",
  runtimeId: "default:11434",
  name: "Ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  apiKeyEnv: null,
  // Switched off: these are the models it listed the last time it answered.
  status: "not_running",
  available: false,
  models: [{ id: "sparrow:7b", name: "sparrow:7b", contextWindow: 8192, state: "unknown" }],
};

describe("a local model as a saved default", () => {
  const profiles: ProfilesDocument = { revision: 3, profiles: [profile("opencode", "opencode", "zai/glm-5.3", "n/a")] };
  const inventory = EMPTY_INVENTORY;

  it("is refused by the plan unless its server is known", () => {
    const setDefault = { harness: "opencode" as const, model: "ollama/sparrow:7b", effort: "n/a" };
    expect(planModelChanges({ profiles, supersessions: [], setDefault, inventory, at: AT }))
      .toEqual({ code: "model_not_selectable" });
    const planned = planModelChanges({ profiles, supersessions: [], setDefault, knownLocalModel: true, inventory, at: AT });
    expect("code" in planned).toBe(false);
    if (!("code" in planned)) expect(planned.profiles.profiles[0]).toMatchObject({ model: "ollama/sparrow:7b", effort: "n/a" });
  });

  it("does not let the flag pass a model that is not local", () => {
    expect(planModelChanges({
      profiles, supersessions: [], knownLocalModel: true, inventory, at: AT,
      setDefault: { harness: "opencode", model: "nowhere/owl-3b", effort: "n/a" },
    })).toEqual({ code: "model_not_selectable" });
  });

  it("is saved through the fleet while its server is switched off, and stays saved when read again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-local-default-"));
    tempDirs.push(dir);
    const logs: string[] = [];
    const makeStore = () => new ProfilesStore(dir, { log: (line) => logs.push(line) });
    const fleet = createModelFleet({
      appDataDir: dir,
      profilesStore: makeStore(),
      inventory: createModelInventoryService({
        appDataDir: dir,
        platform: "win32",
        env: { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
        fs: { fileExists: async () => false },
        codexModels: { load: async () => ({ status: 503, body: { error: "off" } }) as never },
        runner: async () => ({ exitCode: 1, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false }),
      }),
      localModels: { servers: async () => [OLLAMA_OFF] },
    });

    const saved = await fleet.setDefault({ harness: "opencode", model: "ollama/sparrow:7b", effort: "n/a" });
    expect(saved.defaults.opencode).toEqual({ model: "ollama/sparrow:7b", effort: "n/a" });

    // A model its server never listed, and a server Meridian does not know, are still refused.
    await expect(fleet.setDefault({ harness: "opencode", model: "ollama/owl:3b", effort: "n/a" }))
      .rejects.toBeInstanceOf(ModelChangeApplyError);
    await expect(fleet.setDefault({ harness: "opencode", model: "vllm/sparrow:7b", effort: "n/a" }))
      .rejects.toMatchObject({ code: "model_not_selectable" });

    // The Bridge starts again with the server off: the saved default is read back as it was written.
    const reread = await makeStore().getDocument();
    expect(reread.profiles.find((row) => row.id === "opencode")?.model).toBe("ollama/sparrow:7b");
    expect(logs.some((line) => line.includes("no longer available"))).toBe(false);
  });

  it("is a model a profile may name, and is not upgraded away at launch", () => {
    expect(isProfileModelAllowed("opencode", "ollama/sparrow:7b")).toBe(true);
    expect(isProfileModelAllowed("opencode", "local-ep-1a2b3c4d/nest/falcon-20b", EMPTY_INVENTORY)).toBe(true);
    expect(legacyModelUpgrade("opencode", "llamacpp/osprey-9b-q4")).toBe("llamacpp/osprey-9b-q4");
    expect(legacyModelUpgrade("opencode", "lmstudio/aviary/kestrel-12b")).toBe("lmstudio/aviary/kestrel-12b");
  });
});

describe("supersession leaves local models alone", () => {
  it("does not retire an older model on a local server when a newer one appears there", () => {
    expect(detectSupersessions("opencode", ["ollama/sparrow-3"], ["ollama/sparrow-3", "ollama/sparrow-4"])).toEqual([]);
    expect(detectSupersessions("opencode", ["local-shed/owl-1.5"], ["local-shed/owl-2"])).toEqual([]);
    // The same shape under a provider that is not local is still detected.
    expect(detectSupersessions("opencode", ["zai/glm-5.3"], ["zai/glm-5.3", "zai/glm-5.4"]))
      .toEqual([{ harness: "opencode", from: "zai/glm-5.3", to: "zai/glm-5.4" }]);
  });

  it("does not move a profile off a local model, even when a supersession names one", () => {
    const doc: ProfilesDocument = { revision: 1, profiles: [profile("opencode", "opencode", "ollama/sparrow-3", "n/a")] };
    const planned = planModelChanges({
      profiles: doc, setDefault: null, inventory: EMPTY_INVENTORY, at: AT,
      supersessions: [{ harness: "opencode", from: "ollama/sparrow-3", to: "ollama/sparrow-4" }],
    });
    expect("code" in planned).toBe(false);
    if (!("code" in planned)) {
      expect(planned.profiles.profiles[0]!.model).toBe("ollama/sparrow-3");
      expect(planned.report).toEqual([]);
    }
  });
});

describe("the reviewer is never picked from a local server", () => {
  const local = "opencode:ollama/sparrow:7b";
  const fleet = [local, "claude:claude-opus-5-5", "codex:gpt-6.2-sol"];

  it("skips a local model, even at the top of the ranking", () => {
    expect(pickReviewerModel({ rankedModels: [local, "codex:gpt-6.2-sol"], availableModels: fleet, authorModel: "claude:claude-opus-5-5", excludeAuthorProvider: true }))
      .toBe("codex:gpt-6.2-sol");
    expect(pickReviewerModel({ rankedModels: [], availableModels: fleet, authorModel: null, excludeAuthorProvider: false }))
      .toBe("claude:claude-opus-5-5");
  });

  it("picks nothing when only local models are there", () => {
    const input = { rankedModels: [local], availableModels: [local, "opencode:local-shed/owl-2"], authorModel: "claude:claude-opus-5-5", excludeAuthorProvider: true };
    expect(pickReviewerModel(input)).toBeNull();
    expect(pickNextFallbackReviewerModel({ ...input, triedModels: [] })).toBeNull();
  });

  it("skips a local model when a review falls back to the next one", () => {
    expect(pickNextFallbackReviewerModel({
      rankedModels: [], availableModels: fleet, authorModel: "claude:claude-opus-5-5", excludeAuthorProvider: true,
      triedModels: ["codex:gpt-6.2-sol"],
    })).toBe("claude:claude-opus-5-5");
    expect(pickNextFallbackReviewerModel({
      rankedModels: [local, "codex:gpt-6.2-sol"], availableModels: fleet, authorModel: null, excludeAuthorProvider: false,
      triedModels: ["codex:gpt-6.2-sol"],
    })).toBeNull();
  });
});
