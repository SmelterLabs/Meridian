import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  AccountClientError,
  AccountInUseError,
  checkAccount,
  editAccount,
  AccountRevisionConflictError,
  loadAccountServiceTruth,
  saveAccountPolicy,
} from "./accountClient";
import type {
  AccountPolicyDocument,
  PublicAccount,
} from "./harnessTypes";

function policy(revision = 1): AccountPolicyDocument {
  return {
    schemaVersion: 1,
    revision,
    policies: [
      {
        provider: "codex",
        primary: "codex_personal",
        fallbackOrder: ["codex_work_1"],
        automaticFallback: true,
      },
      {
        provider: "claude",
        primary: "claude_personal_2",
        fallbackOrder: [],
        automaticFallback: false,
      },
    ],
  };
}

const accounts: PublicAccount[] = [
  {
    id: "codex_personal",
    provider: "codex",
    label: "Personal",
    state: "ready",
    checkedAt: "2026-09-07T07:00:00.000Z",
    resetAt: null,
    identityVerified: true,
  },
  {
    id: "claude_personal_2",
    provider: "claude",
    label: "Personal 2",
    state: "unknown",
    checkedAt: null,
    resetAt: null,
    identityVerified: false,
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("accountClient", () => {
  const storageSet = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    storageSet.mockClear();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: vi.fn(() => null),
        setItem: storageSet,
        removeItem: vi.fn(),
        clear: vi.fn(),
      },
    });
  });

  it("loads account truth from the loopback engine with Bearer authentication", async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({ policy: policy(), accounts }),
    );

    await expect(
      loadAccountServiceTruth({
        fetchImpl: fetchSpy as unknown as typeof fetch,
        location: {
          hostname: "127.0.0.1",
          origin: "http://127.0.0.1:8730",
        },
        token: "daemon-token",
      }),
    ).resolves.toEqual({ policy: policy(), accounts });

    expect(fetchSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:8740/accounts",
      {
        method: "GET",
        headers: { Authorization: "Bearer daemon-token" },
        // The read's time limit: it is given up when the Bridge does not answer.
        signal: expect.any(AbortSignal),
      },
    );
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("uses the remote browser's same-origin /chat route without an absent token", async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({ policy: policy(), accounts }),
    );

    await loadAccountServiceTruth({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      location: {
        hostname: "cockpit.example.ts.net",
        origin: "https://cockpit.example.ts.net/",
      },
      token: null,
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://cockpit.example.ts.net/chat/accounts",
      { method: "GET", headers: {}, signal: expect.any(AbortSignal) },
    );
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("lets an explicit base URL win and normalizes its trailing slash", async () => {
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ policy: policy(), accounts }),
    );

    await loadAccountServiceTruth({
      baseUrl: "https://bridge.example/custom/",
      fetchImpl: fetchSpy as unknown as typeof fetch,
      location: {
        hostname: "cockpit.example.ts.net",
        origin: "https://cockpit.example.ts.net",
      },
      token: null,
    });

    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://bridge.example/custom/accounts",
    );
  });

  it("saves only the full supported policy payload and returns next-turn timing", async () => {
    const saved = policy(5);
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ ok: true, policy: saved, applies: "next_turn" }),
    );
    const proposed = policy(4) as AccountPolicyDocument & {
      unsupported?: string;
    };
    proposed.unsupported = "must-not-cross-the-wire";

    await expect(
      saveAccountPolicy({
        expectedRevision: 4,
        policy: proposed,
        baseUrl: "http://bridge.test",
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: "test-token",
      }),
    ).resolves.toEqual({ policy: saved, applies: "next_turn" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("http://bridge.test/accounts/policy");
    expect(init).toEqual({
      method: "PUT",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedRevision: 4, policy: policy(4) }),
    });
  });

  it("throws a distinct revision conflict carrying only a validated current policy", async () => {
    const currentPolicy = policy(8);
    const fetchSpy = vi.fn(async () =>
      jsonResponse(
        {
          error: "raw server detail must not become the client message",
          policy: currentPolicy,
        },
        409,
      ),
    );

    let thrown: unknown;
    try {
      await saveAccountPolicy({
        expectedRevision: 7,
        policy: policy(7),
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: null,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AccountRevisionConflictError);
    expect(thrown).toMatchObject({
      status: 409,
      currentPolicy,
      code: "revision_conflict",
    });
    expect((thrown as Error).message).not.toContain("raw server detail");
  });

  it("does not treat a non-revision 409 as a revision conflict", async () => {
    const fetchSpy = vi.fn(async () =>
      jsonResponse({ error: "Account bindings are not ready." }, 409),
    );

    await expect(
      saveAccountPolicy({
        expectedRevision: 1,
        policy: policy(),
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: null,
      }),
    ).rejects.toMatchObject({
      constructor: AccountClientError,
      status: 409,
      code: "request_failed",
    });
  });

  it("never echoes hostile non-success response bodies", async () => {
    const hostile =
      "Bearer secret-sentinel-123456 C:\\Users\\dev\\private-auth.json";
    const fetchSpy = vi.fn(async () => new Response(hostile, { status: 500 }));

    let thrown: unknown;
    try {
      await loadAccountServiceTruth({
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: null,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AccountClientError);
    expect(thrown).toMatchObject({ status: 500, code: "request_failed" });
    expect((thrown as Error).message).not.toContain(hostile);
    expect((thrown as Error).message).not.toContain("secret-sentinel");
    expect((thrown as Error).message.length).toBeLessThan(160);
  });

  it("uses a bounded error when the response is not JSON", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response("not-json C:\\private\\sentinel", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      loadAccountServiceTruth({
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: null,
      }),
    ).rejects.toMatchObject({
      constructor: AccountClientError,
      code: "invalid_response",
    });
  });

  it.each([
    ["missing accounts", { policy: policy() }],
    ["invalid policy", { policy: { ...policy(), schemaVersion: 2 }, accounts }],
    ["invalid account", { policy: policy(), accounts: [{ ...accounts[0], state: "healthy" }] }],
  ])("rejects a malformed account-truth shape: %s", async (_name, body) => {
    const fetchSpy = vi.fn(async () => jsonResponse(body));

    await expect(
      loadAccountServiceTruth({
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("rejects a malformed save response shape", async () => {
    const saveFetch = vi.fn(async () =>
      jsonResponse({ ok: true, policy: policy(2), applies: "immediately" }),
    );
    await expect(
      saveAccountPolicy({
        expectedRevision: 1,
        policy: policy(),
        fetchImpl: saveFetch as unknown as typeof fetch,
        token: null,
      }),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("turns non-abort fetch failures into a safe connection error", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("credential sentinel at C:\\private\\auth.json");
    });

    await expect(
      loadAccountServiceTruth({
        fetchImpl: fetchSpy as unknown as typeof fetch,
        token: null,
      }),
    ).rejects.toMatchObject({ code: "connection_failed" });
  });

  it("propagates aborts through the accepted signal", async () => {
    const controller = new AbortController();
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    const request = loadAccountServiceTruth({
      fetchImpl: fetchSpy as unknown as typeof fetch,
      token: null,
      signal: controller.signal,
    });
    const reason = new DOMException("test abort", "AbortError");

    controller.abort(reason);

    await expect(request).rejects.toBe(reason);
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
      signal: controller.signal,
    });
  });
});

describe("dynamic account actions", () => {
  const id = "codex_1234567890abcdef1234567890abcdef";
  const account = { ...accounts[0]!, id, label: "Additional" };
  const auth = { token: "fixture", baseUrl: "http://bridge.test" };
  it("keeps verified launch defaults separate from policy and never exposes single-login extras", async () => {
    const current = policy();
    current.policies[0]!.fallbackOrder = [id];
    const result = await loadAccountServiceTruth({
      ...auth, fetchImpl: async () => jsonResponse({
        policy: { ...current, enabled: false }, accounts: [...accounts, account],
        launchAccounts: { codex: id, claude: "claude_personal_2" },
        singleLoginProviders: [{ provider: "grok", installed: true, authentication: "configured", private: "drop" }],
      }),
    });
    expect(result.policy.policies[0]!.primary).toBe("codex_personal");
    expect(result.launchAccounts?.codex).toBe(id);
    expect(result.singleLoginProviders).toEqual([{ provider: "grok", installed: true, authentication: "configured" }]);
  });

  it("only exposes validated profile IDs for a refused removal", async () => {
    const remove = (profileIds: string[]) => editAccount({ action: "remove", id }, 7, {
      ...auth, fetchImpl: async () => jsonResponse({ code: "account_in_use", error: "private", profileIds }, 400),
    });
    await expect(remove(["terminal-1"])).rejects.toMatchObject({ profileIds: ["terminal-1"], status: 400 });
    await expect(remove(["private/path"])).rejects.not.toBeInstanceOf(AccountInUseError);
  });

  it("sends bounded authenticated requests to all five actions", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ ok: true, id, policy: policy(8), account }));
    const options = { ...auth, fetchImpl };
    await editAccount({ action: "add", provider: "codex", label: "Additional" }, 7, options);
    await editAccount({ action: "rename", id, label: "Renamed" }, 7, options);
    await checkAccount("sign-in", id, options);
    await checkAccount("verify", id, options);
    await editAccount({ action: "remove", id }, 7, options);
    expect(fetchImpl.mock.calls.map(([url, init]) => {
      expect(init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json" } });
      return [String(url).split("/").at(-1), JSON.parse(String(init?.body))];
    })).toEqual([
      ["add", { provider: "codex", label: "Additional", expectedRevision: 7 }],
      ["rename", { id, label: "Renamed", expectedRevision: 7 }],
      ["sign-in", { id }], ["verify", { id }], ["remove", { id, expectedRevision: 7 }],
    ]);
  });

  it("rejects an identity response for a different account", async () => {
    await expect(checkAccount("verify", id, { ...auth, fetchImpl: async () =>
      jsonResponse({ ok: true, account: accounts[0] }) })).rejects.toMatchObject({ code: "invalid_response" });
  });
});
