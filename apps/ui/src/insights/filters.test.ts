import { describe, expect, it } from "vitest";
import { defaultInsightsFilters, toInsightsQuery } from "./filters";

describe("insights filters", () => {
  it("opens on the current project and the last 30 days", () => {
    const filters = defaultInsightsFilters("meridian");
    expect(filters.project).toBe("meridian");
    expect(filters.range).toBe("30d");
    expect(toInsightsQuery(filters)).toEqual({ project: "meridian", range: "30d", limit: 50, offset: 0 });
  });

  it("omits empty controls and keeps custom dates off a preset range", () => {
    const filters = {
      ...defaultInsightsFilters("meridian"),
      seat: "",
      harness: "grok",
      model: "",
      role: "worker" as const,
      since: "2026-10-01T00:00:00.000Z",
      until: "2026-10-03T00:00:00.000Z",
    };
    expect(toInsightsQuery(filters)).toEqual({
      project: "meridian",
      range: "30d",
      harness: "grok",
      role: "worker",
      limit: 50,
      offset: 0,
    });
  });

  it("sends since and until only for a custom range, and sort only after a column is chosen", () => {
    const custom = {
      ...defaultInsightsFilters("meridian"),
      range: "custom" as const,
      since: "2026-10-01T00:00:00.000Z",
      until: "",
      sort: "acceptedSlices",
      dir: "asc" as const,
    };
    expect(toInsightsQuery(custom)).toEqual({
      project: "meridian",
      range: "custom",
      since: "2026-10-01T00:00:00.000Z",
      sort: "acceptedSlices",
      dir: "asc",
      limit: 50,
      offset: 0,
    });
  });
});
