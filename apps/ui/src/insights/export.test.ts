import { describe, expect, it } from "vitest";
import type { InsightsOverviewResponse } from "../transport/insights";
import { neutralizeSpreadsheetCell, redactExportValue, toInsightsCsv, toInsightsJson } from "./export";

function keysOf(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) keysOf(entry, found);
    return found;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      found.push(key);
      keysOf(child, found);
    }
  }
  return found;
}

const overview = {
  route: "overview",
  modelContribution: [
    {
      observedModel: "=1+1",
      harness: "grok",
      role: "implementer",
      acceptedSlices: 1,
      attemptedSlices: 2,
      shareOfObservedAccepted: null,
      comparableRated: 1,
      smallSample: true,
    },
  ],
  recentWork: [],
  contributionTotal: 2,
  total: 1,
  query: { limit: 50, offset: 0 },
} as unknown as InsightsOverviewResponse;

describe("insights export", () => {
  it("neutralizes formula cells, including a negative that a spreadsheet would treat as a formula", () => {
    expect(neutralizeSpreadsheetCell("=1+1")).toBe("'=1+1");
    expect(neutralizeSpreadsheetCell("+1")).toBe("'+1");
    expect(neutralizeSpreadsheetCell("-1")).toBe("'-1");
    expect(neutralizeSpreadsheetCell("@cmd")).toBe("'@cmd");
    expect(neutralizeSpreadsheetCell("\t1")).toBe("'\t1");
    expect(neutralizeSpreadsheetCell("\r1")).toBe("'\r1");
    expect(neutralizeSpreadsheetCell(" =1+1")).toBe("' =1+1");
    expect(neutralizeSpreadsheetCell("safe")).toBe("safe");
    expect(toInsightsCsv(overview)).toContain("'=1+1");
    expect(toInsightsCsv(overview)).toContain("unknown");
    expect(toInsightsCsv(overview)).toContain("current-page");
  });

  it("exports an allowlist and does not copy injected prompt text", () => {
    expect(redactExportValue("mail dev@example.com")).toBe("mail [redacted-email]");
    expect(redactExportValue("docs/plans/x.md")).toBeNull();
    expect(redactExportValue("PROMPT-LEAK-MARKER")).toBeNull();
    expect(redactExportValue("private.env")).toBeNull();
    expect(redactExportValue("grok-4")).toBe("grok-4");
    const json = toInsightsJson({
      ...overview,
      promptText: "PROMPT-LEAK-MARKER",
      bestModel: "hidden-rank",
      coverage: [{ source: "scores", state: "ok", sampleCount: 1, reason: "mail dev@example.com" }],
      modelContribution: [{
        ...overview.modelContribution[0],
        promptText: "PROMPT-LEAK-MARKER",
        transcript: "hidden",
        harness: "docs/plans/x.md",
      }],
    } as unknown as InsightsOverviewResponse);
    const exportedKeys = keysOf(JSON.parse(json));
    expect(exportedKeys.some((key) => /^(best|bestmodel|podium|winner|rank|prompttext|transcript|summary)$/i.test(key))).toBe(false);
    expect(json).toContain("implementer");
    expect(json).toContain("current-page");
    expect(json).toContain("[redacted-email]");
    expect(json).not.toContain("dev@example.com");
    expect(json).not.toContain("promptText");
    expect(json).not.toContain("PROMPT-LEAK-MARKER");
    expect(json).not.toContain("hidden");
    expect(json).not.toContain("docs/plans");
    const quality = {
      route: "quality",
      query: { limit: 50, offset: 0 },
      total: 1,
      promptText: "PROMPT-LEAK-MARKER",
      items: [{
        recordId: "q1",
        sliceId: "S-1",
        observedModel: "grok",
        failureAttribution: "none",
        countsTowardModelQuality: true,
        scores: { correctness: 5, validation: 1, maintainability: 1, scope: 1, reporting: 1 },
        overall: 2.6,
        firstPass: true,
        sendBacks: 0,
        pmTakeover: false,
        rubricVersion: 1,
        judgment: "pm",
        summary: "PROMPT-LEAK-MARKER",
        transcript: "hidden",
        promptText: "PROMPT-LEAK-MARKER",
      }],
      summary: { comparableRated: 5, smallSample: false },
    };
    const qualityJson = toInsightsJson(quality as unknown as InsightsOverviewResponse);
    expect(qualityJson).toContain("comparableRated");
    expect(qualityJson).not.toContain("PROMPT-LEAK-MARKER");
    expect(qualityJson).not.toContain("promptText");
    expect(qualityJson).not.toContain("hidden");
    expect(qualityJson).toContain("current-page");
  });
});
