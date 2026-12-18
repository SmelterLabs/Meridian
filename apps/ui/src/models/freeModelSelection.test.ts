import { describe, expect, it } from "vitest";
import { staticOptionsForCatalog } from "./ProviderModelPicker";
import type { Catalog } from "./catalogClient";

const catalog: Catalog = {
  fetchedAt: "2026-09-25T12:00:00Z",
  providers: [
    {
      id: "opencode", label: "OpenCode Zen", status: "live", fetchedAt: "2026-09-25T12:00:00Z",
      free: [{ id: "opencode/zen-free", label: "Zen Free" }], paid: [],
    },
    {
      id: "openrouter", label: "OpenRouter", status: "live", fetchedAt: "2026-09-25T12:00:00Z",
      free: [], paid: [{ id: "openrouter/vendor/now-paid", label: "Now Paid" }],
    },
    {
      id: "nous", label: "Nous Portal", status: "stale", fetchedAt: "2026-09-24T12:00:00Z",
      free: [{ id: "nous/old", label: "Old" }], paid: [],
    },
  ],
};

const staticOptions = [
  { id: "example-local/qwen9.9-11b", label: "Local Qwen" },
  { id: "opencode/zen-free", label: "Duplicate" },
  { id: "opencode/rotated", label: "Retired free" },
  { id: "openrouter/vendor/now-paid", label: "Duplicate paid" },
  { id: "nous/old", label: "Duplicate stale" },
  { id: "nous/saved", label: "Saved while stale" },
];

describe("rotating provider choices", () => {
  it("shows live provider IDs only in their provider group and hides retired static IDs", () => {
    expect(staticOptionsForCatalog(staticOptions, catalog).map(({ id }) => id)).toEqual([
      "example-local/qwen9.9-11b", "nous/saved",
    ]);
  });

  it("retains saved choices when the catalog is missing", () => {
    expect(staticOptionsForCatalog(staticOptions, null)).toEqual(staticOptions);
  });
});
