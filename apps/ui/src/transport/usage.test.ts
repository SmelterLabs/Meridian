import { expectBridgeRetry } from "./auth.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getUsageRoster, refreshUsageRoster, UsageClientError } from "./usage";
import type { UsageRoster } from "./usage";

type FetchMock = ReturnType<
  typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>
>;

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const fixture: UsageRoster = {
  at: "2026-09-09T19:00:00.000Z",
  refreshedAt: "2026-09-09T19:00:00.000Z",
  accounts: [
    {
      accountId: "claude_personal",
      provider: "claude",
      label: "Claude Personal",
      status: "ok",
      weekly: { pct: 12, resetAt: "2026-09-09T21:10:00.000Z" },
      fiveHour: { pct: 4, resetAt: "2026-09-09T20:00:00.000Z" },
      credits: null,
      note: null,
      source: "fetched",
      capped: null,
    },
  ],
  profiles: [
    { profileId: "claude", accountId: "claude_personal", nearCap: false, reason: null },
    { profileId: "opencode-local", accountId: null, nearCap: false, reason: null },
  ],
};

describe("usage transport client", () => {
  const token = "test-token-123";
  const location = { hostname: "127.0.0.1", origin: "http://127.0.0.1:8730" };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GETs /usage with the same loopback base and Bearer auth as the other Bridge clients", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(fixture));

    await expect(
      getUsageRoster({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        token,
        location,
      }),
    ).resolves.toEqual(fixture);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8740/usage");
    expect(init?.method).toBe("GET");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-token-123",
    );
    expect(init?.body).toBeUndefined();
  });

  it("POSTs /usage/refresh with auth to force a fetch", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(fixture));

    await expect(
      refreshUsageRoster({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        token,
        location,
      }),
    ).resolves.toEqual(fixture);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:8740/usage/refresh");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer test-token-123",
    );
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
    expect(init?.body).toBe("{}");
  });

  it("surfaces 404 as UsageClientError carrying the status", async () => {
    const fetchImpl: FetchMock = vi.fn(async () =>
      jsonResponse({ error: "Not found" }, false, 404),
    );

    await expect(
      getUsageRoster({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        token,
        location,
      }),
    ).rejects.toMatchObject({
      name: "UsageClientError",
      status: 404,
      message: "Not found",
    });
    expect(UsageClientError).toBeDefined();
  });

  it("surfaces 400 as UsageClientError carrying the status", async () => {
    const fetchImpl: FetchMock = vi.fn(async () =>
      jsonResponse({ error: "Bad request" }, false, 400),
    );

    await expect(
      refreshUsageRoster({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        token,
        location,
      }),
    ).rejects.toMatchObject({ status: 400, message: "Bad request" });
  });
});

it("retries usage with the refreshed browser token", async () => {
  await expectBridgeRetry(fixture, getUsageRoster);
});
