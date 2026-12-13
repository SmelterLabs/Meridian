import { expectBridgeRetry } from "./auth.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DiagnosticsClientError,
  getDiagnostics,
  parseDiagnosticsResponse,
  type DiagnosticsResponse,
} from "./diagnostics";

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

const fixture: DiagnosticsResponse = {
  schema: "meridian-diagnostics/v1",
  build: {
    ui: { version: "0.2.7", sha: "a".repeat(40), date: "2026-10-03T10:00:00.000Z", dirty: false, source: "stamped" },
    bridge: { version: "0.2.7", sha: "a".repeat(40), date: "2026-10-03T10:00:00.000Z", dirty: false, source: "stamped" },
    runtime: { version: null, sha: null, date: null, dirty: null, source: "unstamped" },
  },
  health: {
    bridgeHttp: { state: "ok", checkedAt: "2026-10-03T12:00:00.000Z", detail: "200 in 3ms" },
    runtimeHttp: { state: "unknown", checkedAt: null, detail: null },
    runtimeWs: { state: "mismatch", checkedAt: "2026-10-03T12:00:00.000Z", detail: "peer reports 0.2.6" },
  },
  freshness: { lastActivityRefreshAt: "2026-10-03T11:59:00.000Z", state: "ok" },
  lifecycle: { replayResyncCount: 2, lastResyncAt: "2026-10-03T11:00:00.000Z", lastError: null },
  unsupported: [{ source: "build.runtime", reason: "missing version" }],
  generatedAt: "2026-10-03T12:00:01.000Z",
};

describe("diagnostics transport client", () => {
  const token = "test-token-123";
  const location = { hostname: "127.0.0.1", origin: "http://127.0.0.1:8730" };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GETs /diagnostics with the same loopback base and Bearer [REDACTED] as the other Bridge clients", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse(fixture));
    const response = await getDiagnostics({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token,
      location,
    });
    expect(response).toEqual(fixture);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8740/diagnostics");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);
  });

  it("validates local activity and refuses it in a support bundle", async () => {
    const operations = {
      terminals: [{ id: "t1", harness: "cmd" }], bridgeSource: null,
      previews: [{ project: "test", session: "s1", port: 5173, pid: null }],
      recentErrors: [{ at: fixture.generatedAt, kind: "CLI", message: "Launch failed." }],
    };
    const local = { ...fixture, operations };
    expect(parseDiagnosticsResponse(local)).toEqual(local);
    expect(() => parseDiagnosticsResponse({ ...fixture, operations: { ...operations, previews: [{}] } })).toThrow();
    expect(() => parseDiagnosticsResponse({ ...fixture, operations: { ...operations, terminals: false } })).toThrow();
    expect(() => parseDiagnosticsResponse({ ...fixture, operations: { ...operations, recentErrors: [null] } })).toThrow();
    const fetchImpl = vi.fn(async () => jsonResponse(local));
    await expect(getDiagnostics({ token, location, fetchImpl, sanitized: true })).rejects.toMatchObject({ code: "invalid_response" });
    expect(fetchImpl).toHaveBeenCalledWith(expect.stringMatching(/diagnostics\?export=1$/), expect.anything());
  });

  it("maps HTTP failures to request_failed with the Bridge's message", async () => {
    const fetchImpl: FetchMock = vi.fn(async () =>
      jsonResponse({ error: "diagnostics unavailable" }, false, 503),
    );
    const error = await getDiagnostics({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token,
      location,
    }).then(
      () => null,
      (caught: unknown) => caught as DiagnosticsClientError,
    );
    expect(error).toBeInstanceOf(DiagnosticsClientError);
    expect(error?.code).toBe("request_failed");
    expect(error?.status).toBe(503);
    expect(error?.message).toBe("diagnostics unavailable");
  });

  it("maps a dead Bridge to connection_failed", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(
      getDiagnostics({ fetchImpl: fetchImpl as unknown as typeof fetch, token, location }),
    ).rejects.toMatchObject({ code: "connection_failed" });
  });

  it("rejects malformed bodies instead of guessing", async () => {
    const fetchImpl: FetchMock = vi.fn(async () => jsonResponse({ schema: "nope" }));
    await expect(
      getDiagnostics({ fetchImpl: fetchImpl as unknown as typeof fetch, token, location }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("validates every section, including health states and the nested last error", () => {
    expect(parseDiagnosticsResponse(fixture)).toEqual(fixture);
    const badHealth = {
      ...fixture,
      health: { ...fixture.health, runtimeWs: { state: "fine-ish", checkedAt: null, detail: null } },
    };
    expect(() => parseDiagnosticsResponse(badHealth)).toThrowError(DiagnosticsClientError);
    const badBuild = {
      ...fixture,
      build: { ...fixture.build, ui: { ...fixture.build.ui, source: "maybe" } },
    };
    expect(() => parseDiagnosticsResponse(badBuild)).toThrowError(DiagnosticsClientError);
    const badCount = {
      ...fixture,
      lifecycle: { ...fixture.lifecycle, replayResyncCount: -1 },
    };
    expect(() => parseDiagnosticsResponse(badCount)).toThrowError(DiagnosticsClientError);
    const badError = {
      ...fixture,
      lifecycle: { ...fixture.lifecycle, lastError: { at: "t", kind: "k" } },
    };
    expect(() => parseDiagnosticsResponse(badError)).toThrowError(DiagnosticsClientError);
    const badUnsupported = { ...fixture, unsupported: [{ source: "x" }] };
    expect(() => parseDiagnosticsResponse(badUnsupported)).toThrowError(DiagnosticsClientError);
  });

  it("accepts the invalid build-source verdict from a sanitized export", () => {
    const redacted = {
      ...fixture,
      build: {
        ...fixture.build,
        ui: { ...fixture.build.ui, sha: "<redacted>", source: "invalid" },
      },
    };
    expect(parseDiagnosticsResponse(redacted).build.ui.source).toBe("invalid");
  });

  it("accepts the unknown last-error shape and rejects malformed variants", () => {
    const unknown = {
      ...fixture,
      lifecycle: {
        ...fixture.lifecycle,
        lastError: { state: "unknown", reason: "no last-error input supplied" },
      },
    };
    expect(parseDiagnosticsResponse(unknown).lifecycle.lastError).toEqual({
      state: "unknown",
      reason: "no last-error input supplied",
    });
    const badVariant = {
      ...fixture,
      lifecycle: { ...fixture.lifecycle, lastError: { state: "unknown" } },
    };
    expect(() => parseDiagnosticsResponse(badVariant)).toThrowError(DiagnosticsClientError);
    const wrongState = {
      ...fixture,
      lifecycle: { ...fixture.lifecycle, lastError: { state: "ok", reason: "x" } },
    };
    expect(() => parseDiagnosticsResponse(wrongState)).toThrowError(DiagnosticsClientError);
  });
});

it("retries diagnostics with the refreshed browser token", async () => {
  await expectBridgeRetry(fixture, getDiagnostics);
});
