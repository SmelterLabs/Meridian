import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";

import type { AccountBindingRegistry } from "./account-auth.js";
import {
  AccountApi,
  auditSecretFree,
  validatePolicySavePayload,
} from "./account-api.js";
import {
  RevisionConflictError,
  PolicyValidationError,
} from "./account-store.js";
import type {
  AccountId,
  AccountManager,
  AccountPolicyDocument,
  PublicAccount,
} from "./account-types.js";

function makeValidPolicyDoc(overrides: Partial<AccountPolicyDocument> = {}): AccountPolicyDocument {
  return {
    schemaVersion: 1,
    revision: 1,
    enabled: true,
    policies: [
      {
        provider: "codex",
        primary: "codex_personal",
        fallbackOrder: ["codex_work_1"],
        automaticFallback: true,
      },
      {
        provider: "claude",
        primary: "claude_personal",
        fallbackOrder: [],
        automaticFallback: false,
      },
    ],
    ...overrides,
  };
}

function makeMockReq(options: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = options.method ?? "GET";
  req.headers = options.headers ?? {};

  process.nextTick(() => {
    if (options.body !== undefined) {
      req.emit("data", Buffer.from(options.body, "utf8"));
    }
    req.emit("end");
  });

  return req;
}

function makeMockRes(): {
  res: ServerResponse;
  getStatus: () => number;
  getBody: () => unknown;
  getHeaders: () => Record<string, string | number | readonly string[]>;
} {
  let statusCode = 200;
  let responseBody = "";
  const headers: Record<string, string | number | readonly string[]> = {};

  let headersSent = false;
  let writableEnded = false;

  const res = {
    get headersSent() {
      return headersSent;
    },
    get writableEnded() {
      return writableEnded;
    },
    writeHead(status: number, h?: Record<string, string | number>) {
      statusCode = status;
      if (h) Object.assign(headers, h);
      headersSent = true;
      return this;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = value;
      return this;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end(chunk?: unknown) {
      if (chunk) {
        responseBody += typeof chunk === "string" ? chunk : String(chunk);
      }
      writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => {
      try {
        return JSON.parse(responseBody);
      } catch {
        return responseBody;
      }
    },
    getHeaders: () => headers,
  };
}

describe("account-api", () => {
  describe("validatePolicySavePayload", () => {
    it("accepts a well-formed policy save payload", () => {
      const policy = makeValidPolicyDoc();
      const body = {
        expectedRevision: 1,
        policy,
      };

      const result = validatePolicySavePayload(body);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.expectedRevision).toBe(1);
        expect(result.policy).toEqual(policy);
      }
    });

    it("rejects non-object or array bodies", () => {
      expect(validatePolicySavePayload(null).ok).toBe(false);
      expect(validatePolicySavePayload("string").ok).toBe(false);
      expect(validatePolicySavePayload([]).ok).toBe(false);
    });

    it("rejects extra keys on the top-level payload", () => {
      const result = validatePolicySavePayload({
        expectedRevision: 1,
        policy: makeValidPolicyDoc(),
        extraField: "not-allowed",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/extra/i);
      }
    });

    it("rejects non-integer, negative, or zero expectedRevision", () => {
      expect(
        validatePolicySavePayload({
          expectedRevision: 1.5,
          policy: makeValidPolicyDoc(),
        }).ok,
      ).toBe(false);

      expect(
        validatePolicySavePayload({
          expectedRevision: -1,
          policy: makeValidPolicyDoc(),
        }).ok,
      ).toBe(false);

      expect(
        validatePolicySavePayload({
          expectedRevision: 0,
          policy: makeValidPolicyDoc(),
        }).ok,
      ).toBe(false);
    });

    it("rejects when policy revision does not match expectedRevision", () => {
      const result = validatePolicySavePayload({
        expectedRevision: 1,
        policy: makeValidPolicyDoc({ revision: 2 }),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/revision/i);
      }
    });

    it("rejects unsupported Claude automatic fallback", () => {
      const policy = makeValidPolicyDoc({
        policies: [
          {
            provider: "codex",
            primary: "codex_personal",
            fallbackOrder: ["codex_work_1"],
            automaticFallback: true,
          },
          {
            provider: "claude",
            primary: "claude_personal",
            fallbackOrder: [],
            automaticFallback: true, // Unsupported!
          },
        ],
      });

      const result = validatePolicySavePayload({
        expectedRevision: 1,
        policy,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/automatic fallback/i);
      }
    });

    it("rejects provider and account mismatch", () => {
      const policy = makeValidPolicyDoc({
        policies: [
          {
            provider: "codex",
            primary: "claude_personal" as AccountId, // Mismatch!
            fallbackOrder: [],
            automaticFallback: false,
          },
          {
            provider: "claude",
            primary: "claude_personal",
            fallbackOrder: [],
            automaticFallback: false,
          },
        ],
      });

      const result = validatePolicySavePayload({
        expectedRevision: 1,
        policy,
      });
      expect(result.ok).toBe(false);
    });

    it("rejects duplicate fallback IDs or primary in fallbackOrder", () => {
      const dupFallback = makeValidPolicyDoc({
        policies: [
          {
            provider: "codex",
            primary: "codex_personal",
            fallbackOrder: ["codex_work_1", "codex_work_1"],
            automaticFallback: true,
          },
          {
            provider: "claude",
            primary: "claude_personal",
            fallbackOrder: [],
            automaticFallback: false,
          },
        ],
      });
      expect(
        validatePolicySavePayload({ expectedRevision: 1, policy: dupFallback }).ok,
      ).toBe(false);

      const primaryInFallback = makeValidPolicyDoc({
        policies: [
          {
            provider: "codex",
            primary: "codex_personal",
            fallbackOrder: ["codex_personal"],
            automaticFallback: true,
          },
          {
            provider: "claude",
            primary: "claude_personal",
            fallbackOrder: [],
            automaticFallback: false,
          },
        ],
      });
      expect(
        validatePolicySavePayload({ expectedRevision: 1, policy: primaryInFallback }).ok,
      ).toBe(false);
    });

    it("rejects path-bearing or secret-bearing payloads", () => {
      const pathPayload = {
        expectedRevision: 1,
        policy: makeValidPolicyDoc(),
        path: "C:\\Windows\\System32",
      };
      expect(validatePolicySavePayload(pathPayload).ok).toBe(false);

      const tokenPayload = {
        expectedRevision: 1,
        policy: makeValidPolicyDoc(),
        token: "bearer secret-1234",
      };
      expect(validatePolicySavePayload(tokenPayload).ok).toBe(false);
    });
  });

  describe("auditSecretFree", () => {
    it("passes cleanly on non-secret data", () => {
      expect(() =>
        auditSecretFree({
          id: "codex_personal",
          label: "Personal",
          state: "ready",
        }),
      ).not.toThrow();
    });

    it("throws on secret-shaped strings or file paths", () => {
      expect(() => auditSecretFree({ token: "sk-proj-12345678" })).toThrow();
      expect(() => auditSecretFree({ auth: "Bearer my-secret-token" })).toThrow();
      expect(() => auditSecretFree({ home: "C:\\Users\\dev\\.codex" })).toThrow();
    });
  });

  describe("AccountApi handlers", () => {
    function completeBindings(): AccountBindingRegistry {
      return {
        resolve: vi.fn((accountId: AccountId) => `bound-${accountId}`),
        allowlistedRoots: vi.fn(() => {
          throw new Error("policy readiness must not inspect binding paths");
        }),
      };
    }

    function createMocks(options: {
      readonly accountBindings?: AccountBindingRegistry;
      readonly omitAccountBindings?: boolean;
      readonly refreshIdentities?: () => Promise<void>;
    } = {}) {
      const policyDoc = makeValidPolicyDoc();
      const accountsList: PublicAccount[] = [
        {
          id: "codex_personal",
          provider: "codex",
          label: "Personal",
          state: "ready",
          checkedAt: null,
          resetAt: null,
          identityVerified: true,
        },
        {
          id: "codex_work_1",
          provider: "codex",
          label: "Codex Work 1",
          state: "ready",
          checkedAt: null,
          resetAt: null,
          identityVerified: true,
        },
        {
          id: "claude_personal",
          provider: "claude",
          label: "Personal",
          state: "ready",
          checkedAt: null,
          resetAt: null,
          identityVerified: true,
        },
      ];

      const accountManager: AccountManager = {
        getPolicy: vi.fn().mockResolvedValue(policyDoc),
        savePolicy: vi.fn().mockImplementation(async (proposed, expectedRevision) => {
          if (expectedRevision !== policyDoc.revision) {
            throw new RevisionConflictError(policyDoc, expectedRevision);
          }
          return { ...proposed, revision: expectedRevision + 1 };
        }),
        getAccounts: vi.fn().mockResolvedValue(accountsList),
        updateAccountHealth: vi.fn(),
      };

      const accountBindings = options.omitAccountBindings
        ? undefined
        : (options.accountBindings ?? completeBindings());
      const api = new AccountApi({
        accountManager,
        maxBodyBytes: 64 * 1024,
        ...(options.refreshIdentities ? { refreshIdentities: options.refreshIdentities } : {}),
        ...(accountBindings ? { accountBindings } : {}),
      });

      return {
        api,
        accountManager,
        accountBindings,
        policyDoc,
        accountsList,
      };
    }

    describe("GET /accounts", () => {
      it("returns policy and accounts with secret-free payload", async () => {
        const { api, policyDoc, accountsList } = createMocks();
        const req = makeMockReq({ method: "GET" });
        const { res, getStatus, getBody } = makeMockRes();

        await api.handleGetAccounts(req, res);

        expect(getStatus()).toBe(200);
        const body = getBody() as any;
        expect(body.policy).toEqual(policyDoc);
        expect(body.accounts).toEqual(accountsList);
        expect(() => auditSecretFree(body)).not.toThrow();
      });
    });

    describe("PUT /accounts/policy", () => {
      it("accepts an enabled policy only when every distinct selected account has a binding", async () => {
        const bindings = completeBindings();
        const { api, accountManager } = createMocks({ accountBindings: bindings });
        const proposed = makeValidPolicyDoc({ revision: 1 });
        const payload = JSON.stringify({
          expectedRevision: 1,
          policy: proposed,
        });

        const req = makeMockReq({
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: payload,
        });
        const { res, getStatus, getBody } = makeMockRes();

        await api.handlePutPolicy(req, res);

        expect(getStatus()).toBe(200);
        const body = getBody() as any;
        expect(body.ok).toBe(true);
        expect(body.applies).toBe("next_turn");
        expect(body.policy.revision).toBe(2);
        expect(accountManager.savePolicy).toHaveBeenCalledOnce();
        expect(bindings.resolve).toHaveBeenCalledTimes(3);
        expect(bindings.resolve).toHaveBeenNthCalledWith(1, "codex_personal");
        expect(bindings.resolve).toHaveBeenNthCalledWith(2, "codex_work_1");
        expect(bindings.resolve).toHaveBeenNthCalledWith(3, "claude_personal");
        expect(bindings.allowlistedRoots).not.toHaveBeenCalled();
      });

      it("refreshes identities before returning current account state when wired", async () => {
        const refreshIdentities = vi.fn().mockResolvedValue(undefined);
        const { api } = createMocks({ refreshIdentities });
        const req = makeMockReq({ method: "GET" });
        const { res, getStatus } = makeMockRes();

        await api.handleGetAccounts(req, res);

        expect(refreshIdentities).toHaveBeenCalledOnce();
        expect(getStatus()).toBe(200);
      });

      it("rejects enabled policy with an empty registry and does not save", async () => {
        const bindings: AccountBindingRegistry = {
          resolve: vi.fn(() => undefined),
          allowlistedRoots: vi.fn(() => {
            throw new Error("must not inspect binding paths");
          }),
        };
        const { api, accountManager } = createMocks({ accountBindings: bindings });
        const req = makeMockReq({
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: 1,
            policy: makeValidPolicyDoc(),
          }),
        });
        const { res, getStatus, getBody } = makeMockRes();

        await api.handlePutPolicy(req, res);

        expect(getStatus()).toBe(409);
        expect(getBody()).toEqual({
          error: "Account bindings are not ready for policy enablement.",
        });
        expect(accountManager.savePolicy).not.toHaveBeenCalled();
        expect(bindings.allowlistedRoots).not.toHaveBeenCalled();
      });

      it("rejects enabled policy when even one selected account binding is missing", async () => {
        const bindings: AccountBindingRegistry = {
          resolve: vi.fn((accountId) =>
            accountId === "claude_personal" ? undefined : `bound-${accountId}`,
          ),
          allowlistedRoots: vi.fn(() => {
            throw new Error("must not inspect binding paths");
          }),
        };
        const { api, accountManager } = createMocks({ accountBindings: bindings });
        const req = makeMockReq({
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: 1,
            policy: makeValidPolicyDoc(),
          }),
        });
        const { res, getStatus, getBody } = makeMockRes();

        await api.handlePutPolicy(req, res);

        expect(getStatus()).toBe(409);
        expect(getBody()).toEqual({
          error: "Account bindings are not ready for policy enablement.",
        });
        expect(accountManager.savePolicy).not.toHaveBeenCalled();
        expect(bindings.allowlistedRoots).not.toHaveBeenCalled();
      });

      it("redacts binding resolution failures behind the same readiness error", async () => {
        const sentinel = "C:\\private\\account-home\\TOKEN-deadbeef";
        const bindings: AccountBindingRegistry = {
          resolve: vi.fn(() => {
            throw new Error(`native binding failure at ${sentinel}`);
          }),
          allowlistedRoots: vi.fn(() => {
            throw new Error("must not inspect binding paths");
          }),
        };
        const { api, accountManager } = createMocks({ accountBindings: bindings });
        const req = makeMockReq({
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision: 1,
            policy: makeValidPolicyDoc(),
          }),
        });
        const { res, getStatus, getBody } = makeMockRes();

        await api.handlePutPolicy(req, res);

        const response = JSON.stringify(getBody());
        expect(getStatus()).toBe(409);
        expect(getBody()).toEqual({
          error: "Account bindings are not ready for policy enablement.",
        });
        expect(response).not.toContain(sentinel);
        expect(response).not.toContain("deadbeef");
        expect(accountManager.savePolicy).not.toHaveBeenCalled();
        expect(bindings.allowlistedRoots).not.toHaveBeenCalled();
      });

      it.each([
        ["empty", { resolve: vi.fn(() => undefined), allowlistedRoots: vi.fn(() => []) }],
        ["absent", undefined],
      ] as const)(
        "allows disabled policy recovery with an %s binding registry",
        async (_label, accountBindings) => {
          const { api, accountManager } = createMocks(
            accountBindings
              ? { accountBindings }
              : { omitAccountBindings: true },
          );
          const req = makeMockReq({
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              expectedRevision: 1,
              policy: makeValidPolicyDoc({ enabled: false }),
            }),
          });
          const { res, getStatus } = makeMockRes();

          await api.handlePutPolicy(req, res);

          expect(getStatus()).toBe(200);
          expect(accountManager.savePolicy).toHaveBeenCalledOnce();
          if (accountBindings) {
            expect(accountBindings.resolve).not.toHaveBeenCalled();
            expect(accountBindings.allowlistedRoots).not.toHaveBeenCalled();
          }
        },
      );

      it("rejects non-application/json content-type with 415", async () => {
        const { api } = createMocks();
        const req = makeMockReq({
          method: "PUT",
          headers: { "content-type": "text/plain" },
          body: "{}",
        });
        const { res, getStatus } = makeMockRes();

        await api.handlePutPolicy(req, res);
        expect(getStatus()).toBe(415);
      });

      it("rejects payload exceeding maxBodyBytes with 413", async () => {
        const { api } = createMocks();
        const huge = "x".repeat(70 * 1024);
        const req = makeMockReq({
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "content-length": String(huge.length),
          },
          body: huge,
        });
        const { res, getStatus } = makeMockRes();

        await api.handlePutPolicy(req, res);
        expect(getStatus()).toBe(413);
      });

      it("returns 409 on revision conflict with current policy", async () => {
        const { api, policyDoc } = createMocks();
        const payload = JSON.stringify({
          expectedRevision: 999, // Stale!
          policy: makeValidPolicyDoc({ revision: 999 }),
        });

        const req = makeMockReq({
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: payload,
        });
        const { res, getStatus, getBody } = makeMockRes();

        await api.handlePutPolicy(req, res);

        expect(getStatus()).toBe(409);
        const body = getBody() as any;
        expect(body.error).toMatch(/conflict/i);
        expect(body.policy).toEqual(policyDoc);
      });
    });
  });

  describe("errors are secret-safe and do not echo attacker-controlled bytes", () => {
    it("does not interpolate a hostile provider or account ID into the returned error", () => {
      const providerSentinel = "codex-EVILPROVIDER-9f8e7d6c";
      const badProvider = validatePolicySavePayload({
        expectedRevision: 1,
        policy: {
          schemaVersion: 1,
          revision: 1,
          enabled: true,
          policies: [
            {
              provider: providerSentinel,
              primary: "codex_personal",
              fallbackOrder: [],
              automaticFallback: false,
            },
            {
              provider: "claude",
              primary: "claude_personal",
              fallbackOrder: [],
              automaticFallback: false,
            },
          ],
        },
      });
      expect(badProvider.ok).toBe(false);
      if (!badProvider.ok) {
        expect(badProvider.error).not.toContain(providerSentinel);
      }

      const accountSentinel = "codex_EVILACCOUNT_deadbeef";
      const badAccount = validatePolicySavePayload({
        expectedRevision: 1,
        policy: {
          schemaVersion: 1,
          revision: 1,
          enabled: true,
          policies: [
            {
              provider: "codex",
              primary: accountSentinel,
              fallbackOrder: [],
              automaticFallback: false,
            },
            {
              provider: "claude",
              primary: "claude_personal",
              fallbackOrder: [],
              automaticFallback: false,
            },
          ],
        },
      });
      expect(badAccount.ok).toBe(false);
      if (!badAccount.ok) {
        expect(badAccount.error).not.toContain(accountSentinel);
      }
    });

    it("does not echo a secret value or path when the audit fails", () => {
      const secretSentinel = "sk-live-aaaabbbbccccddddeeeeffff";
      const pathSentinel = "C:\\Users\\dev\\.codex\\auth.json";
      const result = validatePolicySavePayload({
        expectedRevision: 1,
        policy: makeValidPolicyDoc(),
        token: secretSentinel,
        home: pathSentinel,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).not.toContain(secretSentinel);
        expect(result.error).not.toContain(pathSentinel);
        expect(result.error).not.toContain("dev");
      }
    });

    it("auditSecretFree throws a constant message that omits the offending value", () => {
      const secretSentinel = "sk-live-1111222233334444abcd";
      let message = "";
      try {
        auditSecretFree({ nested: { token: secretSentinel } });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain(secretSentinel);
      expect(message).not.toContain("token");
    });
  });
});
