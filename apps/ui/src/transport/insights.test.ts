import { expectBridgeRetry } from "./auth.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getInsights,
  InsightsClientError,
  insightsSearchParams,
  parseInsightsResponse,
  type InsightsOverviewResponse,
  type InsightsResponse,
} from "./insights";

type FetchMock = ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const overview: InsightsOverviewResponse = {
  schema: "meridian-insights/v1",
  route: "overview",
  generatedAt: "2026-10-03T15:00:00.000Z",
  query: {
    project: "meridian",
    scope: "project",
    seat: null,
    harness: null,
    model: null,
    role: null,
    category: null,
    difficulty: null,
    confidence: null,
    range: "30d",
    since: null,
    until: null,
    limit: 50,
    offset: 0,
    filterApplicability: { scores: "applied", facts: "applied" },
  },
  acceptedSlices: 1,
  reviewedAttempts: 2,
  firstPassAccepted: 1,
  firstPassKnown: 2,
  firstPassRate: 0.5,
  observedTokens: null,
  observedEvents: null,
  requestedTokens: null,
  unknownTokens: null,
  elapsedWorkMs: null,
  elapsedSampleCount: 0,
  uniqueNonMergeCommits: null,
  comparableRated: 1,
  smallSample: true,
  coverage: [{ source: "tokens", state: "unsupported", sampleCount: null, reason: "not reported" }],
  unsupported: [],
  attribution: { observed: [], requestedOnly: [], launchOnly: [], unknown: [], mixed: [] },
  modelContribution: [],
  contributionTotal: 0,
  recentWork: [],
  total: 0,
  partial: false,
  stale: false,
};

const modelsBody: InsightsResponse = {
  schema: "meridian-insights/v1",
  route: "models",
  generatedAt: overview.generatedAt,
  query: overview.query,
  items: [],
  total: 0,
  attribution: overview.attribution,
  coverage: [],
  unsupported: [],
  partial: false,
  stale: false,
};

describe("insights transport client", () => {
  const token = "test-token-123";
  const location = { hostname: "127.0.0.1", origin: "http://127.0.0.1:8730" };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GETs the named route with the loopback base and Bearer [REDACTED]", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(overview));
    const response = await getInsights("overview", { project: "meridian", range: "30d", seat: "" }, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token,
      location,
    });
    expect(response).toEqual(overview);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8740/insights/overview?project=meridian&range=30d");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
    expect(insightsSearchParams({ project: "meridian", seat: "" }).toString()).toBe("project=meridian");
  });

  it("maps HTTP failures to a fixed message and never copies the response body", async () => {
    const fetchImpl: FetchMock = vi.fn(async () =>
      jsonResponse({ error: "PROMPT-LEAK-MARKER /opt/agent/private.env" }, false, 500),
    );
    const error = await getInsights("overview", {}, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token,
      location,
    }).then(
      () => null,
      (caught: unknown) => caught as InsightsClientError,
    );
    expect(error).toBeInstanceOf(InsightsClientError);
    expect(error?.code).toBe("request_failed");
    expect(error?.status).toBe(500);
    expect(error?.message).toBe("The insights request failed. Try again.");
    expect(error?.message).not.toContain("PROMPT-LEAK-MARKER");
    expect(error?.message).not.toContain("private.env");
  });

  it("maps a dead Bridge to connection_failed", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      getInsights("usage", {}, { fetchImpl: fetchImpl as unknown as typeof fetch, token, location }),
    ).rejects.toMatchObject({ code: "connection_failed" });
  });

  it("rejects a ranking field, a broken literal, and a route that does not match the request", async () => {
    expect(parseInsightsResponse(overview)).toEqual(overview);
    expect(() => parseInsightsResponse({ ...overview, bestModel: "grok" })).toThrowError(InsightsClientError);
    expect(() => parseInsightsResponse({ ...overview, uniqueNonMergeCommits: 0 })).toThrowError(
      InsightsClientError,
    );
    expect(() => parseInsightsResponse({ ...overview, attribution: {} })).toThrowError(InsightsClientError);
    expect(() =>
      parseInsightsResponse({
        ...overview,
        recentWork: [{ summary: "PROMPT-LEAK-MARKER", evidence: [{ kind: "diff", ref: "abc1234" }] }],
      }),
    ).toThrowError(InsightsClientError);
    const quality = {
      schema: "meridian-insights/v1" as const,
      route: "quality" as const,
      generatedAt: overview.generatedAt,
      query: overview.query,
      items: [
        {
          recordId: "q1",
          projectKey: "meridian",
          sliceId: "S-1",
          attempt: 1,
          role: "implementer" as const,
          category: "feature",
          difficulty: "medium",
          observedModel: "grok-4",
          requestedModel: "grok-4",
          modelConfidence: "observed" as const,
          scores: {
            correctness: 5,
            validation: null,
            maintainability: null,
            scope: null,
            reporting: null,
          },
          rubricVersion: 1 as const,
          judgment: "pm" as const,
          overall: null,
          firstPass: null,
          sendBacks: 0,
          pmTakeover: false,
          failureAttribution: "none" as const,
          countsTowardModelQuality: true,
          reviewer: { agent: null, harness: null, model: null },
          evidence: [{ kind: "diff" as const, ref: "abc1234" }],
          recordedAt: overview.generatedAt,
          smallSample: false,
        },
      ],
      total: 1,
      summary: {
        comparableRated: 5,
        smallSample: false,
        dimensionMeans: null,
        firstPassRate: null,
        firstPassKnown: 0,
        sendBacks: 0,
        takeovers: 0,
        separatedFailureCount: 0,
      },
      coverage: [],
      unsupported: [],
      partial: false,
      stale: false,
    };
    expect(parseInsightsResponse(quality)).toEqual(quality);
    expect(() =>
      parseInsightsResponse({
        ...quality,
        items: [{ ...quality.items[0], summary: "PROMPT-LEAK-MARKER", transcript: "hidden" }],
      }),
    ).toThrowError(InsightsClientError);
    expect(() =>
      parseInsightsResponse({
        ...quality,
        items: [{
          recordId: "q1",
          judgment: "pm",
          rubricVersion: 1,
          scores: { correctness: 5 },
          evidence: [{ kind: "diff", ref: "abc1234" }],
        }],
        summary: { comparableRated: 5, smallSample: false },
      }),
    ).toThrowError(InsightsClientError);
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(modelsBody));
    await expect(
      getInsights("overview", {}, { fetchImpl: fetchImpl as unknown as typeof fetch, token, location }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("requires review roles and day buckets, and drops an unknown prompt field", () => {
    const modelItem = {
      observedModel: "grok-4",
      harness: "grok",
      role: "implementer" as const,
      configuration: null,
      acceptedSlices: 1,
      attemptedSlices: 1,
      reviewRoles: ["implementer" as const],
      firstPassRate: null,
      firstPassKnown: 0,
      quality: null,
      sendBacks: 0,
      takeovers: 0,
      tokensPerAcceptedSlice: null,
      elapsedMedianMs: null,
      sampleCount: 1,
      comparableRated: 1,
      smallSample: true,
    };
    const models = { ...modelsBody, items: [modelItem], total: 1 };
    expect(parseInsightsResponse(models)).toEqual(models);
    expect(() =>
      parseInsightsResponse({
        ...modelsBody,
        items: [{ configuration: null, smallSample: false, acceptedSlices: 0, comparableRated: 0 }],
      }),
    ).toThrowError(InsightsClientError);

    const tokens = {
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      total: null,
    };
    const usage = {
      schema: "meridian-insights/v1" as const,
      route: "usage" as const,
      generatedAt: overview.generatedAt,
      query: overview.query,
      tokens,
      observedEvents: 0,
      sessions: null,
      turns: null,
      byDay: [],
      dayTotal: 0,
      byModel: [],
      modelTotal: 0,
      byProject: [],
      projectTotal: 0,
      unassigned: { events: null, tokens },
      harnessCoverage: [],
      requestedSeparate: tokens,
      unknownSeparate: tokens,
      cost: {
        kind: "unavailable" as const,
        amount: null,
        currency: null,
        priceSourceDate: null,
        reason: "unavailable",
      },
      subscriptionNote: "Subscription usage percentages are quota metrics, not slice tokens or dollars." as const,
      coverage: [],
      unsupported: [],
      total: 0,
      partial: false,
      stale: false,
    };
    expect(parseInsightsResponse(usage)).toEqual(usage);
    const withoutDays = { ...usage } as Record<string, unknown>;
    delete withoutDays.byDay;
    expect(() => parseInsightsResponse(withoutDays)).toThrowError(InsightsClientError);
    expect(() =>
      parseInsightsResponse({
        ...usage,
        byDay: [{ key: "2026-10-03", label: "2026-10-03" }],
      }),
    ).toThrowError(InsightsClientError);

    const parsed = parseInsightsResponse({ ...overview, promptText: "PROMPT-LEAK-MARKER" });
    expect(parsed).toEqual(overview);
    expect(JSON.stringify(parsed)).not.toContain("promptText");
    expect(JSON.stringify(parsed)).not.toContain("PROMPT-LEAK-MARKER");
  });
});

it("retries insights with the refreshed browser token", async () => {
  await expectBridgeRetry(overview, (options) => getInsights("overview", {}, options));
});
