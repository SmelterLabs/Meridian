import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEW_SETTINGS,
  pickNextFallbackReviewerModel,
  pickReviewerModel,
  ReviewSettingsStore,
  validateReviewSettingsInput,
} from "./review-settings.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-review-settings-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pickReviewerModel", () => {
  const fleet = [
    "claude:claude-opus-4-6",
    "claude:claude-sonnet-4-6",
    "codex:gpt-5.4",
    "antigravity:gemini-2.5-pro",
  ];

  it("picks the highest-ranked model from a different provider when excludeAuthorProvider is true", () => {
    const picked = pickReviewerModel({
      rankedModels: ["claude:claude-opus-4-6", "codex:gpt-5.4", "antigravity:gemini-2.5-pro"],
      availableModels: fleet,
      authorModel: "claude:claude-sonnet-4-6",
      excludeAuthorProvider: true,
    });
    expect(picked).toBe("codex:gpt-5.4");
  });

  it("falls back to exact model exclusion when all ranked models share the author's provider", () => {
    const picked = pickReviewerModel({
      rankedModels: ["claude:claude-opus-4-6", "claude:claude-sonnet-4-6"],
      availableModels: fleet,
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: true,
    });
    expect(picked).toBe("claude:claude-sonnet-4-6");
  });

  it("skips only the exact author model when excludeAuthorProvider is false", () => {
    const picked = pickReviewerModel({
      rankedModels: ["claude:claude-opus-4-6", "claude:claude-sonnet-4-6", "codex:gpt-5.4"],
      availableModels: fleet,
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: false,
    });
    expect(picked).toBe("claude:claude-sonnet-4-6");
  });

  it("filters out ranked models that are not currently available in the fleet", () => {
    const picked = pickReviewerModel({
      rankedModels: ["grok:grok-4", "codex:retired-model", "antigravity:gemini-2.5-pro"],
      availableModels: fleet,
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: true,
    });
    expect(picked).toBe("antigravity:gemini-2.5-pro");
  });

  it("falls back to available fleet models in order when rankedModels is empty", () => {
    const picked = pickReviewerModel({
      rankedModels: [],
      availableModels: fleet,
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: true,
    });
    expect(picked).toBe("codex:gpt-5.4");
  });

  it("falls back to available fleet models when no ranked models are available", () => {
    const picked = pickReviewerModel({
      rankedModels: ["grok:missing-1", "muse:missing-2"],
      availableModels: fleet,
      authorModel: "codex:gpt-5.4",
      excludeAuthorProvider: true,
    });
    expect(picked).toBe("claude:claude-opus-4-6");
  });

  it("returns the top available model if all candidates are eliminated", () => {
    const picked = pickReviewerModel({
      rankedModels: ["claude:claude-opus-4-6"],
      availableModels: ["claude:claude-opus-4-6"],
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: true,
    });
    expect(picked).toBe("claude:claude-opus-4-6");
  });

  it("returns null when no models are available", () => {
    expect(
      pickReviewerModel({
        rankedModels: ["claude:claude-opus-4-6"],
        availableModels: [],
        authorModel: "codex:gpt-5.4",
        excludeAuthorProvider: true,
      }),
    ).toBeNull();
  });
});

describe("a model on a local server", () => {
  const local = "opencode:ollama/sparrow:7b";
  const fleetWithLocal = [local, "opencode:local-ep-0a1b2c3d/finch-7b", "claude:claude-opus-4-6", "codex:gpt-5.4"];

  it("is never picked as a reviewer, even ranked first", () => {
    expect(pickReviewerModel({
      rankedModels: [local, "codex:gpt-5.4"], availableModels: fleetWithLocal,
      authorModel: "claude:claude-opus-4-6", excludeAuthorProvider: true,
    })).toBe("codex:gpt-5.4");
    expect(pickReviewerModel({
      rankedModels: [], availableModels: fleetWithLocal, authorModel: null, excludeAuthorProvider: false,
    })).toBe("claude:claude-opus-4-6");
    // Nothing else to choose from: no reviewer, not a local one.
    expect(pickReviewerModel({
      rankedModels: [local], availableModels: [local], authorModel: null, excludeAuthorProvider: false,
    })).toBeNull();
  });

  it("is never the next fallback reviewer", () => {
    expect(pickNextFallbackReviewerModel({
      rankedModels: [local, "codex:gpt-5.4"], availableModels: fleetWithLocal,
      authorModel: "claude:claude-opus-4-6", excludeAuthorProvider: true, triedModels: ["codex:gpt-5.4"],
    })).not.toBe(local);
    expect(pickNextFallbackReviewerModel({
      rankedModels: [local], availableModels: [local, "codex:gpt-5.4"],
      authorModel: null, excludeAuthorProvider: false, triedModels: ["codex:gpt-5.4"],
    })).toBeNull();
  });
});

describe("pickNextFallbackReviewerModel", () => {
  const fleet = [
    "claude:claude-opus-4-6",
    "claude:claude-sonnet-4-6",
    "codex:gpt-5.4",
    "antigravity:gemini-2.5-pro",
  ];

  it("skips already-tried models and picks the next ranked model from a non-author provider", () => {
    const next = pickNextFallbackReviewerModel({
      rankedModels: ["codex:gpt-5.4", "claude:claude-opus-4-6", "antigravity:gemini-2.5-pro"],
      availableModels: fleet,
      authorModel: "claude:claude-sonnet-4-6",
      excludeAuthorProvider: true,
      triedModels: ["codex:gpt-5.4"],
    });
    expect(next).toBe("antigravity:gemini-2.5-pro");
  });

  it("falls back to a different model on the author's provider when no other provider remains untried", () => {
    const next = pickNextFallbackReviewerModel({
      rankedModels: ["codex:gpt-5.4", "claude:claude-opus-4-6", "antigravity:gemini-2.5-pro"],
      availableModels: fleet,
      authorModel: "claude:claude-sonnet-4-6",
      excludeAuthorProvider: true,
      triedModels: ["codex:gpt-5.4", "antigravity:gemini-2.5-pro"],
    });
    expect(next).toBe("claude:claude-opus-4-6");
  });

  it("returns null once all ranked models have been tried", () => {
    const next = pickNextFallbackReviewerModel({
      rankedModels: ["codex:gpt-5.4", "antigravity:gemini-2.5-pro"],
      availableModels: fleet,
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: true,
      triedModels: ["codex:gpt-5.4", "antigravity:gemini-2.5-pro"],
    });
    expect(next).toBeNull();
  });

  it("falls back to untried available models when rankedModels is empty", () => {
    const next = pickNextFallbackReviewerModel({
      rankedModels: [],
      availableModels: fleet,
      authorModel: "claude:claude-opus-4-6",
      excludeAuthorProvider: true,
      triedModels: ["codex:gpt-5.4"],
    });
    expect(next).toBe("antigravity:gemini-2.5-pro");
  });
});

describe("a model's Fast version, which uses its allowance faster", () => {
  const author = "claude:claude-opus-4-6";
  const fleet = ["codex:gpt-5.4@fast", "codex:gpt-5.4", "claude:claude-opus-4-6"];

  it("is never chosen when nobody ranked it", () => {
    const pick = (availableModels: string[], rankedModels: string[] = [], authorModel: string | null = author) =>
      pickReviewerModel({ rankedModels, availableModels, authorModel, excludeAuthorProvider: true });
    expect(pick(fleet)).toBe("codex:gpt-5.4");
    // A ranking with nothing on offer leaves the same open choice.
    expect(pick(fleet, ["antigravity:gemini-2.5-pro"])).toBe("codex:gpt-5.4");
    // Another provider's Fast version does not go before the author's own provider, and alone it is no choice.
    expect(pick(["codex:gpt-5.4@fast", "claude:claude-sonnet-4-6"])).toBe("claude:claude-sonnet-4-6");
    expect(pick(["codex:gpt-5.4@fast"])).toBeNull();
    expect(pick(["codex:gpt-5.4@fast"], [], null)).toBeNull();
  });

  it("is never the fallback after a failed review when nobody ranked it", () => {
    const next = (triedModels: string[], rankedModels: string[] = []) => pickNextFallbackReviewerModel({
      rankedModels, availableModels: ["codex:gpt-5.4", "codex:gpt-5.4@fast"], authorModel: author, excludeAuthorProvider: true, triedModels,
    });
    expect(next([])).toBe("codex:gpt-5.4");
    expect(next(["codex:gpt-5.4"])).toBeNull();
    // Ranked, it is the person's choice, as a first pick and as a fallback.
    expect(next(["codex:gpt-5.4"], ["codex:gpt-5.4", "codex:gpt-5.4@fast"])).toBe("codex:gpt-5.4@fast");
    expect(pickReviewerModel({
      rankedModels: ["codex:gpt-5.4@fast"], availableModels: fleet, authorModel: author, excludeAuthorProvider: true,
    })).toBe("codex:gpt-5.4@fast");
  });

  it.each([true, false])("is the same model as its normal speed when avoiding the author (other provider first: %s)", (excludeAuthorProvider) => {
    const availableModels = ["codex:gpt-5.4", "codex:gpt-5.4@fast", "codex:gpt-5.5"];
    for (const [authorModel, same] of [["codex:gpt-5.4@fast", "codex:gpt-5.4"], ["codex:gpt-5.4", "codex:gpt-5.4@fast"]] as const) {
      const input = { rankedModels: [same, "codex:gpt-5.5"], availableModels, authorModel, excludeAuthorProvider };
      expect(pickReviewerModel(input)).toBe("codex:gpt-5.5");
      expect(pickNextFallbackReviewerModel({ ...input, triedModels: [] })).toBe("codex:gpt-5.5");
    }
    expect(pickReviewerModel({ rankedModels: [], availableModels, authorModel: "codex:gpt-5.4@fast", excludeAuthorProvider })).toBe("codex:gpt-5.5");
  });
});

describe("ReviewSettingsStore & validation", () => {
  it("returns defaults when no settings file exists", () => {
    const dir = makeTempDir();
    const store = new ReviewSettingsStore(dir);
    expect(store.load()).toEqual(DEFAULT_REVIEW_SETTINGS);
  });

  it("persists and reloads settings across store instances", () => {
    const dir = makeTempDir();
    const store1 = new ReviewSettingsStore(dir);
    const saved = store1.save({
      rankedModels: ["codex:gpt-5.4", "claude:claude-opus-4-6", "codex:gpt-5.4"],
      excludeAuthorProvider: false,
      verifyUiByDefault: false,
      uiVerifyMode: "headless",
      instructions: "Check accessibility and error handling.",
    });
    expect(saved).toEqual({
      rankedModels: ["codex:gpt-5.4", "claude:claude-opus-4-6"],
      excludeAuthorProvider: false,
      verifyUiByDefault: false,
      uiVerifyMode: "headless",
      instructions: "Check accessibility and error handling.",
      automation: DEFAULT_REVIEW_SETTINGS.automation,
    });

    const store2 = new ReviewSettingsStore(dir);
    expect(store2.load()).toEqual(saved);
  });

  it("defaults uiVerifyMode to visible when absent in legacy review-settings.json", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "review-settings.json"),
      JSON.stringify({
        rankedModels: ["codex:gpt-5.4"],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        instructions: "",
      }),
      "utf8",
    );
    const store = new ReviewSettingsStore(dir);
    expect(store.load().uiVerifyMode).toBe("visible");
  });

  it("recovers cleanly from a corrupted settings file without saving over it", () => {
    const dir = makeTempDir();
    const path = join(dir, "review-settings.json");
    writeFileSync(path, "{not-valid-json", "utf8");
    const store = new ReviewSettingsStore(dir);
    expect(store.load()).toEqual(DEFAULT_REVIEW_SETTINGS);
    expect(() => store.save({ ...DEFAULT_REVIEW_SETTINGS, instructions: "Should not overwrite." })).toThrow(/review-settings\.json/);
    expect(readFileSync(path, "utf8")).toBe("{not-valid-json");

    // Once the file is fixed on disk, load() sees it without a restart.
    writeFileSync(path, JSON.stringify({ ...DEFAULT_REVIEW_SETTINGS, instructions: "Recovered." }), "utf8");
    expect(store.load().instructions).toBe("Recovered.");
  });

  it("validates settings payloads strictly", () => {
    expect(validateReviewSettingsInput(null).ok).toBe(false);
    expect(validateReviewSettingsInput({ rankedModels: "not-an-array" }).ok).toBe(false);
    expect(validateReviewSettingsInput({ excludeAuthorProvider: "yes" }).ok).toBe(false);
    expect(validateReviewSettingsInput({ verifyUiByDefault: 1 }).ok).toBe(false);
    expect(validateReviewSettingsInput({ uiVerifyMode: "headed" }).ok).toBe(false);
    expect(validateReviewSettingsInput({ uiVerifyMode: 123 }).ok).toBe(false);
    expect(validateReviewSettingsInput({ uiVerifyMode: "" }).ok).toBe(false);
    expect(validateReviewSettingsInput({ instructions: 42 }).ok).toBe(false);

    const validDefault = validateReviewSettingsInput({
      rankedModels: ["codex:gpt-5.4"],
      excludeAuthorProvider: true,
      verifyUiByDefault: false,
      instructions: "Focus on security.",
    });
    expect(validDefault).toEqual({
      ok: true,
      settings: {
        rankedModels: ["codex:gpt-5.4"],
        excludeAuthorProvider: true,
        verifyUiByDefault: false,
        uiVerifyMode: "visible",
        instructions: "Focus on security.",
        automation: DEFAULT_REVIEW_SETTINGS.automation,
      },
    });

    const validHeadless = validateReviewSettingsInput({
      rankedModels: ["codex:gpt-5.4"],
      excludeAuthorProvider: true,
      verifyUiByDefault: true,
      uiVerifyMode: "headless",
      instructions: "",
    });
    expect(validHeadless).toEqual({
      ok: true,
      settings: {
        rankedModels: ["codex:gpt-5.4"],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        uiVerifyMode: "headless",
        instructions: "",
        automation: DEFAULT_REVIEW_SETTINGS.automation,
      },
    });
  });
});

describe("install-wide automation settings", () => {
  const base = { rankedModels: [], excludeAuthorProvider: true, verifyUiByDefault: false, instructions: "" };
  const allOff = { autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off" };
  const write = (dir: string, automation: unknown) =>
    writeFileSync(join(dir, "review-settings.json"), JSON.stringify({ ...base, automation }), "utf8");

  it("is all off, with both holds on, when the file is missing or from before the settings", () => {
    expect(new ReviewSettingsStore(makeTempDir()).load().automation).toEqual(allOff);
    const dir = makeTempDir();
    writeFileSync(join(dir, "review-settings.json"), JSON.stringify(base), "utf8");
    expect(new ReviewSettingsStore(dir).load().automation).toEqual(allOff);
  });

  it("reads a damaged value as off, and a damaged hold as on", () => {
    const dir = makeTempDir();
    write(dir, { autoReview: true, autoSendFindings: "everything", autoMerge: "ON", autoResolveConflicts: "on", holdUiChanges: 0, holdDeepLane: "off", mergeWithoutChecks: "on" });
    expect(new ReviewSettingsStore(dir).load().automation).toEqual({ ...allOff, autoResolveConflicts: "on", holdDeepLane: "off" });
    for (const damaged of ["on", ["on"], 1]) {
      const other = makeTempDir();
      write(other, damaged);
      expect(new ReviewSettingsStore(other).load().automation).toEqual(allOff);
    }
  });

  it("saves the keys a write names and keeps the rest", () => {
    const dir = makeTempDir();
    const store = new ReviewSettingsStore(dir);
    const first = validateReviewSettingsInput({ ...base, automation: { autoReview: "on", autoSendFindings: "blockers" } }, store.load());
    expect(first.ok && store.save(first.settings).automation).toEqual({ ...allOff, autoReview: "on", autoSendFindings: "blockers" });
    const second = validateReviewSettingsInput({ ...base, automation: { holdUiChanges: "off" } }, store.load());
    expect(second.ok && store.save(second.settings).automation)
      .toEqual({ ...allOff, autoReview: "on", autoSendFindings: "blockers", holdUiChanges: "off" });
    expect(new ReviewSettingsStore(dir).load().automation.autoReview).toBe("on");
  });

  it("keeps what is saved when a page from before the settings sends the whole object without them", () => {
    const dir = makeTempDir();
    const store = new ReviewSettingsStore(dir);
    store.save({ ...base, automation: { ...DEFAULT_REVIEW_SETTINGS.automation, autoMerge: "on" } });
    const older = validateReviewSettingsInput({ ...base, instructions: "New text." }, store.load());
    expect(older.ok && store.save(older.settings)).toMatchObject({ instructions: "New text.", automation: { autoMerge: "on" } });
    // A caller that saves without the field at all changes nothing either.
    expect(store.save({ ...base }).automation.autoMerge).toBe("on");
  });

  it("refuses an unknown setting or value", () => {
    for (const automation of [{ autoReview: true }, { autoSendFindings: "nits" }, { autoDeploy: "on" }, { autoMerge: null }, { mergeWithoutChecks: "on" }, "on", []]) {
      expect(validateReviewSettingsInput({ ...base, automation })).toMatchObject({ ok: false });
    }
  });
});
