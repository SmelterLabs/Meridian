import { describe, expect, it } from "vitest";

import { newestPerFamily, withoutOutdated } from "./model-family.js";
import { offeredModel } from "./offered-model.js";
import { pickReviewerModel } from "./review-settings.js";

const models = (...ids: string[]) => ids.map((id) => ({ id }));

describe("newestPerFamily", () => {
  it("keeps the highest version of each family in the given order", () => {
    expect(newestPerFamily(models(
      "claude-opus-5-6", "claude-opus-5-10", "claude-fable-5-2", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-haiku-5-5", "opus",
    )).map(({ id }) => id)).toEqual(["claude-opus-5-10", "claude-fable-5-2", "claude-sonnet-5-6", "claude-haiku-5-5", "opus"]);
  });
});

describe("withoutOutdated", () => {
  it("drops another CLI's overtaken models at every thinking level and keeps the rest", () => {
    const listed = models("gemini-4-neon-high", "gemini-pro-orchestrator", "claude-opus-5-5-low", "claude-opus-5-5-high", "claude-sonnet-5-6-medium");
    expect(withoutOutdated(listed, models("claude-opus-5-6", "claude-sonnet-5-6")).map(({ id }) => id))
      .toEqual(["gemini-4-neon-high", "gemini-pro-orchestrator", "claude-sonnet-5-6-medium"]);
    expect(withoutOutdated(listed, [])).toHaveLength(5);
  });
});

describe("offeredModel", () => {
  const offered = models("claude:claude-opus-5-6", "claude:claude-sonnet-5-6", "codex:gpt-6.2-sol", "antigravity:claude-sonnet-9-0");

  it("keeps an offered model and moves a retired one to its own family's current model", () => {
    expect(offeredModel(offered, "claude:claude-sonnet-5-6")).toBe("claude:claude-sonnet-5-6");
    expect(offeredModel(offered, "claude:claude-opus-5-5")).toBe("claude:claude-opus-5-6");
    expect(offeredModel(offered, "claude:claude-sonnet-5-5")).toBe("claude:claude-sonnet-5-6");
  });

  it("follows a newer version on the same CLI, never an older one or another family", () => {
    const later = models("claude:claude-opus-5-8", "claude:claude-opus-5-7", "claude:claude-sonnet-5-6");
    expect(offeredModel(later, "claude:claude-opus-5-6")).toBe("claude:claude-opus-5-8");
    expect(offeredModel(offered, "claude:claude-opus-6-0")).toBeUndefined();
    expect(offeredModel(offered, "claude:claude-fable-5-2")).toBeUndefined();
    expect(offeredModel(offered, undefined)).toBeUndefined();
  });

  it("keeps a reviewer's place in the ranking when a newer version replaces it", () => {
    expect(pickReviewerModel({
      rankedModels: ["claude:claude-opus-5-5", "codex:gpt-6.2-sol"],
      availableModels: ["codex:gpt-6.2-sol", "claude:claude-sonnet-5-6", "claude:claude-opus-5-6"],
      authorModel: null, excludeAuthorProvider: false,
    })).toBe("claude:claude-opus-5-6");
  });
});
