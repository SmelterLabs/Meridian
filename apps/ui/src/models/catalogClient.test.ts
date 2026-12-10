import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CatalogClientError,
  fetchCatalog,
  parseCatalog,
  peekCatalogCache,
  resetCatalogForTesting,
  subscribeCatalog,
  type Catalog,
} from "./catalogClient";

function catalogFixture(): Catalog {
  return {
    fetchedAt: "2026-09-16T10:00:00Z",
    providers: [
      {
        id: "opencode",
        label: "OpenCode Zen",
        status: "live",
        fetchedAt: "2026-09-16T10:00:00Z",
        free: [{ id: "opencode/a-free", label: "A Free" }],
        paid: [{ id: "opencode/b", label: "B" }],
      },
      {
        id: "openrouter",
        label: "OpenRouter",
        status: "stale",
        fetchedAt: "2026-09-16T09:00:00Z",
        free: [{ id: "openrouter/v/c:free", label: "C" }],
        paid: [],
      },
      {
        id: "nous",
        label: "Nous Portal",
        status: "unavailable",
        fetchedAt: null,
        free: [],
        paid: [],
      },
    ],
  };
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

describe("catalogClient", () => {
  afterEach(() => {
    resetCatalogForTesting();
    vi.restoreAllMocks();
  });

  it("fetches from /models/catalog, validates, and caches", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(catalogFixture()));
    const catalog = await fetchCatalog({ fetchImpl, token: "tok-1" });
    expect(catalog.providers.map((p) => p.id)).toEqual([
      "opencode",
      "openrouter",
      "nous",
    ]);
    expect(peekCatalogCache()).toBe(catalog);

    // Second call without refresh: served from cache, no second request.
    const again = await fetchCatalog({ fetchImpl, token: "tok-1" });
    expect(again).toBe(catalog);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8740/models/catalog");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer tok-1",
    );
  });

  it("refresh always refetches and appends ?refresh=1", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(catalogFixture()))
      .mockResolvedValueOnce(
        jsonResponse({ ...catalogFixture(), fetchedAt: "2026-09-16T11:00:00Z" }),
      );
    await fetchCatalog({ fetchImpl, token: null });
    const refreshed = await fetchCatalog({ fetchImpl, token: null, refresh: true });
    expect(refreshed.fetchedAt).toBe("2026-09-16T11:00:00Z");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((fetchImpl.mock.calls[1] as [string])[0]).toBe(
      "http://127.0.0.1:8740/models/catalog?refresh=1",
    );
  });

  it("shares one in-flight fetch across concurrent callers", async () => {
    let settle: (response: Response) => void = () => {};
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          settle = resolve;
        }),
    );
    const first = fetchCatalog({ fetchImpl, token: null });
    const second = fetchCatalog({ fetchImpl, token: null });
    settle(jsonResponse(catalogFixture()));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(peekCatalogCache()).toBe(a);
  });

  it("notifies subscribers only on successful fetch, and honors unsubscribe", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ bad: true }))
      .mockResolvedValueOnce(jsonResponse(catalogFixture()))
      .mockResolvedValueOnce(
        jsonResponse({ ...catalogFixture(), fetchedAt: "2026-09-16T11:00:00Z" }),
      );
    const listener = vi.fn();
    const unsubscribe = subscribeCatalog(listener);
    await expect(fetchCatalog({ fetchImpl, token: null })).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(listener).not.toHaveBeenCalled();
    await fetchCatalog({ fetchImpl, token: null, refresh: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].fetchedAt).toBe("2026-09-16T10:00:00Z");
    unsubscribe();
    await fetchCatalog({ fetchImpl, token: null, refresh: true });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("treats every malformed shape as an error, never a partial catalog", async () => {
    const good = catalogFixture();
    const malformed: unknown[] = [
      null,
      "catalog",
      { fetchedAt: 12, providers: [] },
      { fetchedAt: "2026-09-16T10:00:00Z" },
      { fetchedAt: "2026-09-16T10:00:00Z", providers: "nope" },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [{ ...good.providers[0], id: "anthropic" }],
      },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [{ ...good.providers[0], status: "maybe" }],
      },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [{ ...good.providers[0], fetchedAt: 42 }],
      },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [{ ...good.providers[0], free: "nope" }],
      },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [
          {
            ...good.providers[0],
            free: [{ id: "x", label: 7 }],
          },
        ],
      },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [
          {
            ...good.providers[0],
            paid: [{ id: "y", label: "Y", pricing: { prompt: "0", completion: 0 } }],
          },
        ],
      },
      {
        fetchedAt: "2026-09-16T10:00:00Z",
        providers: [
          {
            ...good.providers[0],
            free: [{ id: "z", label: "Z", aliases: ["ok", 3] }],
          },
        ],
      },
    ];
    for (const body of malformed) {
      const fetchImpl = vi.fn(async () => jsonResponse(body));
      const error = await fetchCatalog({ fetchImpl, token: null }).catch(
        (e) => e,
      );
      expect(error, JSON.stringify(body)).toBeInstanceOf(CatalogClientError);
      expect(error.code).toBe("invalid_response");
      expect(peekCatalogCache()).toBeNull();
    }
  });

  it("preserves earlier choices but marks them stale when a refresh fails", async () => {
    const good = catalogFixture();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(good))
      .mockResolvedValueOnce(jsonResponse({ fetchedAt: "nope" }));
    const first = await fetchCatalog({ fetchImpl, token: null });
    const listener = vi.fn();
    subscribeCatalog(listener);
    await expect(
      fetchCatalog({ fetchImpl, token: null, refresh: true }),
    ).rejects.toMatchObject({ code: "invalid_response" });
    const stale = peekCatalogCache();
    expect(stale?.providers.map(({ status }) => status)).toEqual(["stale", "stale", "unavailable"]);
    expect(stale?.providers.map(({ free, paid }) => ({ free, paid }))).toEqual(
      first.providers.map(({ free, paid }) => ({ free, paid })),
    );
    expect(listener).toHaveBeenCalledOnce();
  });

  it("maps HTTP and network failures to typed errors", async () => {
    const notFound = vi.fn(async () => jsonResponse({}, false, 404));
    const error = await fetchCatalog({ fetchImpl: notFound, token: null }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(CatalogClientError);
    expect(error.code).toBe("request_failed");
    expect(error.status).toBe(404);

    const network = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const networkError = await fetchCatalog({
      fetchImpl: network,
      token: null,
    }).catch((e) => e);
    expect(networkError.code).toBe("connection_failed");
  });

  it("never logs the response body (success or failure path)", async () => {
    const body = { ...catalogFixture(), fetchedAt: "LOG-MARKER-9f3c" };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(body))
      .mockResolvedValueOnce(jsonResponse({ fetchedAt: "LOG-MARKER-9f3c" }));
    const logs = ["log", "warn", "error", "info"].map((m) =>
      vi.spyOn(console, m as keyof Console).mockImplementation(() => {}),
    );
    try {
      await expect(fetchCatalog({ fetchImpl, token: null })).resolves.toHaveProperty(
        "fetchedAt",
        "LOG-MARKER-9f3c",
      );
      await expect(
        fetchCatalog({ fetchImpl, token: null, refresh: true }),
      ).rejects.toBeInstanceOf(CatalogClientError);
    } finally {
      logs.forEach((spy) => spy.mockRestore());
    }
    const everyLog = logs.flatMap((spy) => spy.mock.calls.flat());
    for (const argument of everyLog) {
      expect(JSON.stringify(argument)).not.toContain("LOG-MARKER-9f3c");
    }
  });
});

describe("parseCatalog", () => {
  it("accepts a full fixture including ~ alias ids and optional fields", () => {
    const parsed = parseCatalog({
      fetchedAt: "2026-09-16T10:00:00Z",
      providers: [
        {
          id: "nous",
          label: "Nous Portal",
          status: "live",
          fetchedAt: "2026-09-16T10:00:00Z",
          free: [
            {
              id: "nous/~openai/gpt-sol-latest",
              label: "Gpt Sol Latest",
              contextLength: 131072,
              pricing: { prompt: 0, completion: 0 },
              aliases: ["gpt-sol"],
            },
          ],
          paid: [],
        },
      ],
    });
    expect(parsed?.providers[0].free[0].id).toBe(
      "nous/~openai/gpt-sol-latest",
    );
    expect(parsed?.providers[0].free[0].contextLength).toBe(131072);
  });
});
