import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodexModelsClientError,
  fetchCodexModels,
  getLiveCodexModels,
  parseCodexModels,
  primeCodexModels,
  setLiveCodexModelsForTesting,
} from "./codexModelsClient";

const BODY = {
  fetchedAt: "2026-09-24T08:00:00Z",
  models: [
    {
      id: "gpt-5.6-sol",
      label: "GPT-5.6-Sol",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      defaultEffort: "low",
      visible: true,
      accounts: ["codex_personal", "codex_work_1"],
    },
    {
      id: "gpt-5.5",
      label: "GPT-5.5",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      visible: false,
      accounts: ["codex_personal"],
    },
  ],
};

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

function failingFetch() {
  return vi.fn(async (): Promise<Response> => {
    throw new TypeError("network down");
  });
}

describe("codexModelsClient", () => {
  afterEach(() => {
    setLiveCodexModelsForTesting(null);
    vi.restoreAllMocks();
  });

  it("fetches GET /models/codex with the daemon token and returns the parsed list", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(BODY));
    const result = await fetchCodexModels({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token: "tok-1",
      baseUrl: "http://127.0.0.1:8740/",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8740/models/codex");
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({ Authorization: "Bearer tok-1" });
    expect(result).toEqual(BODY);
  });

  it("treats 503 (no cache readable) as an empty list", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: "no models_cache.json readable" }, false, 503),
    );
    await expect(fetchCodexModels({ fetchImpl, token: "t" })).resolves.toEqual({
      fetchedAt: null,
      models: [],
    });
  });

  it("rejects other failures and malformed bodies with typed errors", async () => {
    await expect(
      fetchCodexModels({
        fetchImpl: vi.fn(async () => jsonResponse({}, false, 500)),
        token: "t",
      }),
    ).rejects.toMatchObject({ code: "request_failed", status: 500 });
    await expect(
      fetchCodexModels({
        fetchImpl: vi.fn(async () =>
          jsonResponse({ fetchedAt: "x", models: [{ id: "a" }] }),
        ),
        token: "t",
      }),
    ).rejects.toMatchObject({ code: "invalid_response" });
    await expect(
      fetchCodexModels({ fetchImpl: failingFetch(), token: "t" }),
    ).rejects.toBeInstanceOf(CodexModelsClientError);
  });

  it("tolerates a missing accounts/defaultEffort but nothing else", () => {
    expect(
      parseCodexModels({
        fetchedAt: "t",
        models: [{ id: "gpt-7", label: "GPT-7", efforts: [], visible: true }],
      }),
    ).toEqual({
      fetchedAt: "t",
      models: [
        { id: "gpt-7", label: "GPT-7", efforts: [], visible: true, accounts: [] },
      ],
    });
    expect(
      parseCodexModels({
        fetchedAt: "t",
        models: [{ id: "x", label: "X", efforts: [] }],
      }),
    ).toBeNull();
    expect(parseCodexModels({ models: [] })).toBeNull();
  });

  it("primes the module cache once and exposes it synchronously", async () => {
    expect(getLiveCodexModels()).toBeNull();
    const fetchImpl = vi.fn(async () => jsonResponse(BODY));
    await Promise.all([
      primeCodexModels({ fetchImpl, token: "t" }),
      primeCodexModels({ fetchImpl, token: "t" }),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getLiveCodexModels()?.map((m) => m.id)).toEqual([
      "gpt-5.6-sol",
      "gpt-5.5",
    ]);
  });

  it("fails open: a 503 or a failed fetch leaves no live list and never rejects", async () => {
    await expect(
      primeCodexModels({
        fetchImpl: vi.fn(async () => jsonResponse({}, false, 503)),
        token: "t",
      }),
    ).resolves.toBeUndefined();
    expect(getLiveCodexModels()).toBeNull();
    await expect(
      primeCodexModels({ fetchImpl: failingFetch(), token: "t" }),
    ).resolves.toBeUndefined();
    expect(getLiveCodexModels()).toBeNull();
  });
});
