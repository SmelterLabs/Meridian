import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AccountStore,
  MalformedHealthError,
  MalformedPolicyError,
  PolicyValidationError,
  RevisionConflictError,
} from "./account-store.js";
import {
  type AccountPolicyDocument,
  DEFAULT_ACCOUNT_POLICY,
} from "./account-types.js";

describe("AccountStore", () => {
  let testDir: string;
  let fakeNowMs: number;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), "meridian-account-store-test-"));
    fakeNowMs = 1_700_000_000_000;
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  const getFakeNow = () => fakeNowMs;

  function copyPolicy(
    base: AccountPolicyDocument,
  ): AccountPolicyDocument {
    return {
      schemaVersion: 1,
      revision: base.revision,
      enabled: true,
      policies: base.policies.map((p) => ({
        provider: p.provider,
        primary: p.primary,
        fallbackOrder: [...p.fallbackOrder],
        automaticFallback: p.automaticFallback,
      })),
    };
  }

  async function seedLegacy() {
    const store = new AccountStore(testDir, { now: getFakeNow });
    await mkdir(dirname(store.policyFilePath), { recursive: true });
    await writeFile(store.policyFilePath, JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, enabled: false }));
    return store;
  }

  describe("initial policy and migration", () => {
    it.each([false, true])("imports legacy enabled=%s once with original ids, order, health and revision", async (enabled) => {
      const store = await seedLegacy();
      const policies = [
        { provider: "codex", primary: "codex_work_1", fallbackOrder: ["codex_personal"], automaticFallback: true },
        { provider: "claude", primary: "claude_work_2", fallbackOrder: ["claude_work", "claude_personal"], automaticFallback: false },
      ];
      await writeFile(store.policyFilePath, JSON.stringify({ schemaVersion: 1, revision: 14, enabled, policies }));
      await writeFile(store.healthFilePath, JSON.stringify({ claude_work: { state: "ready", identityVerified: true } }));
      expect(await store.getPolicy()).toEqual({ schemaVersion: 1, revision: 14, enabled: true, policies });
      expect(await store.getAccounts()).toHaveLength(6);
      expect(await store.getAccounts()).toContainEqual(expect.objectContaining({ id: "claude_work", identityVerified: true }));
      const disk = JSON.parse(await readFile(store.policyFilePath, "utf8"));
      expect(disk.schemaVersion).toBe(2);
      expect(disk).not.toHaveProperty("enabled");
      await store.changeAccount({ action: "remove", id: "claude_work" }, 14);
      const restarted = new AccountStore(testDir);
      expect(await restarted.getAccounts()).toHaveLength(5);
      expect((await restarted.getPolicy()).policies[1]?.fallbackOrder).toEqual(["claude_personal"]);
    });

    it("does not accept a deleted id through policy, late probe or a stale rename", async () => {
      const store = new AccountStore(testDir);
      const { id, policy } = await store.changeAccount({ action: "add", provider: "codex", label: "Other" }, 1);
      await store.changeAccount({ action: "remove", id }, 2);
      await expect(store.changeAccount({ action: "rename", id, label: "Old" }, 2)).rejects.toThrow(RevisionConflictError);
      await expect(store.updateAccountHealth(id, { identityVerified: true })).rejects.toThrow(PolicyValidationError);
      policy.policies[0]!.fallbackOrder.push(id);
      await expect(store.savePolicy(policy, 3)).rejects.toThrow(PolicyValidationError);
      expect((await store.getPolicy()).revision).toBe(3);
    });

    it("turns automatic rollover off with the last fallback, and not with an account outside the order", async () => {
      const store = new AccountStore(testDir);
      const fallback = await store.changeAccount({ action: "add", provider: "codex", label: "Fallback" }, 1);
      const manual = await store.changeAccount({ action: "add", provider: "codex", label: "Manual" }, 2);
      const codex = async () => (await store.getPolicy()).policies.find((row) => row.provider === "codex")!;
      // On with no fallback: what is left when the only fallback was made primary over a signed-out account.
      const policy = await store.getPolicy();
      Object.assign(policy.policies.find((row) => row.provider === "codex")!, { fallbackOrder: [], automaticFallback: true });
      await store.savePolicy(policy, 3);
      await store.changeAccount({ action: "remove", id: manual.id }, 4);
      expect(await codex()).toMatchObject({ fallbackOrder: [], automaticFallback: true });
      const next = await store.getPolicy();
      next.policies.find((row) => row.provider === "codex")!.fallbackOrder = [fallback.id];
      await store.savePolicy(next, 5);
      await store.changeAccount({ action: "remove", id: fallback.id }, 6);
      expect(await codex()).toMatchObject({ fallbackOrder: [], automaticFallback: false });
    });

    it("starts with one default per provider on an empty directory", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const policy = await store.getPolicy();

      expect(policy).toEqual({
        schemaVersion: 1,
        revision: 1,
        enabled: true,
        policies: [
          {
            provider: "codex",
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
      });

      const accounts = await store.getAccounts();
      expect(accounts).toHaveLength(2);
      for (const account of accounts) {
        expect(account.state).toBe("unknown");
        expect(account.identityVerified).toBe(false);
        expect(account.checkedAt).toBeNull();
        expect(account.resetAt).toBeNull();
      }
    });
  });

  describe("revision conflict / mandatory CAS", () => {
    it("increments revision on valid expectedRevision and rejects stale expectedRevision", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      expect(initial.revision).toBe(1);

      const saved = await store.savePolicy(copyPolicy(initial), 1);
      expect(saved.revision).toBe(2);
      expect(saved.enabled).toBe(true);

      await expect(
        store.savePolicy(copyPolicy(initial), 1),
      ).rejects.toThrow(RevisionConflictError);

      try {
        await store.savePolicy(copyPolicy(initial), 1);
      } catch (err) {
        expect(err).toBeInstanceOf(RevisionConflictError);
        const conflict = err as RevisionConflictError;
        expect(conflict.expectedRevision).toBe(1);
        expect(conflict.currentPolicy.revision).toBe(2);
      }

      const current = await store.getPolicy();
      expect(current.revision).toBe(2);
    });

    it("rejects omitted, undefined, and non-integer expectedRevision without writing", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      const original = await readFile(store.policyFilePath, "utf8");
      const proposed = copyPolicy(initial);

      await expect(
        store.savePolicy(proposed, undefined as unknown as number),
      ).rejects.toThrow(PolicyValidationError);
      await expect(
        store.savePolicy(proposed, 1.5),
      ).rejects.toThrow(PolicyValidationError);
      await expect(
        store.savePolicy(proposed, Number.NaN),
      ).rejects.toThrow(PolicyValidationError);
      await expect(
        (store as unknown as { savePolicy: (doc: AccountPolicyDocument) => Promise<unknown> }).savePolicy(
          proposed,
        ),
      ).rejects.toThrow(PolicyValidationError);

      const current = await store.getPolicy();
      expect(current.revision).toBe(1);
      expect(current.enabled).toBe(true);
      expect(await readFile(store.policyFilePath, "utf8")).toBe(original);
    });

    it("prevents an older leased turn from clobbering N+1 policy", async () => {
      const store = await seedLegacy();
      const rev1 = await store.getPolicy();

      const rev2Proposed: AccountPolicyDocument = {
        schemaVersion: 1,
        revision: 1,
        enabled: true,
        policies: [
          {
            provider: "codex",
            primary: "codex_work_1",
            fallbackOrder: ["codex_personal"],
            automaticFallback: false,
          },
          rev1.policies[1]!,
        ],
      };
      const rev2 = await store.savePolicy(rev2Proposed, 1);
      expect(rev2.revision).toBe(2);

      await expect(store.savePolicy(rev1, 1)).rejects.toThrow(
        RevisionConflictError,
      );

      const current = await store.getPolicy();
      expect(current.revision).toBe(2);
      expect(current.policies[0]?.primary).toBe("codex_work_1");
      expect(current.enabled).toBe(true);
    });
  });

  describe("atomic-write failure", () => {
    it("leaves prior bytes and revision authoritative when writeFile fails after an existing document", async () => {
      const store = new AccountStore(testDir, {
        now: getFakeNow,
      });
      const initial = await store.getPolicy();
      const original = await readFile(store.policyFilePath, "utf8");

      const failing = new AccountStore(testDir, {
        now: getFakeNow,
        io: {
          writeFile: async () => {
            throw new Error("ENOSPC: disk full");
          },
        },
      });

      await expect(
        failing.savePolicy(copyPolicy(initial), 1),
      ).rejects.toThrow("ENOSPC");

      expect(await readFile(store.policyFilePath, "utf8")).toBe(original);
      const current = await store.getPolicy();
      expect(current.revision).toBe(1);
      expect(current.enabled).toBe(true);
    });

    it("leaves prior bytes authoritative when rename fails, and cleans up the temp file", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      const original = await readFile(store.policyFilePath, "utf8");
      const policyDir = dirname(store.policyFilePath);

      const failing = new AccountStore(testDir, {
        now: getFakeNow,
        io: {
          rename: async () => {
            throw new Error("EXDEV: rename failed");
          },
        },
      });

      await expect(
        failing.savePolicy(copyPolicy(initial), 1),
      ).rejects.toThrow("EXDEV");

      expect(await readFile(store.policyFilePath, "utf8")).toBe(original);
      const leftovers = (await readdir(policyDir)).filter((name) =>
        name.includes(".tmp."),
      );
      expect(leftovers).toEqual([]);
    });

    it("retries successfully after a previous atomic failure", async () => {
      const seed = new AccountStore(testDir, { now: getFakeNow });
      const initial = await seed.getPolicy();

      let failOnce = true;
      const store = new AccountStore(testDir, {
        now: getFakeNow,
        io: {
          writeFile: async (path, content, encoding) => {
            if (failOnce) {
              failOnce = false;
              throw new Error("ENOSPC: disk full");
            }
            return writeFile(path, content, encoding);
          },
        },
      });
      await expect(
        store.savePolicy(copyPolicy(initial), 1),
      ).rejects.toThrow("ENOSPC");

      const saved = await store.savePolicy(copyPolicy(initial), 1);
      expect(saved.revision).toBe(2);
      expect(saved.enabled).toBe(true);
    });

    it("serializes concurrent policy writes so only one CAS winner lands", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      const proposed = copyPolicy(initial);

      const results = await Promise.allSettled([
        store.savePolicy(proposed, 1),
        store.savePolicy(proposed, 1),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        RevisionConflictError,
      );

      const current = await store.getPolicy();
      expect(current.revision).toBe(2);
      expect(current.enabled).toBe(true);
    });
  });

  describe("concurrent preference + health writes & stale-revision regression", () => {
    it("handles concurrent preference and health writes without lost updates", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      const [savedPolicy, updatedAccount] = await Promise.all([
        store.savePolicy(copyPolicy(initial), 1),
        store.updateAccountHealth("codex_personal", {
          state: "ready",
          identityVerified: true,
          checkedAt: new Date(fakeNowMs).toISOString(),
        }),
      ]);

      expect(savedPolicy.revision).toBe(2);
      expect(savedPolicy.enabled).toBe(true);
      expect(updatedAccount.id).toBe("codex_personal");
      expect(updatedAccount.state).toBe("ready");

      const persistedPolicy = await store.getPolicy();
      expect(persistedPolicy.revision).toBe(2);
      expect(persistedPolicy.enabled).toBe(true);

      const persistedAccounts = await store.getAccounts();
      const codexPersonal = persistedAccounts.find(
        (a) => a.id === "codex_personal",
      );
      expect(codexPersonal?.state).toBe("ready");
      expect(codexPersonal?.identityVerified).toBe(true);
    });

    it("prevents the stale-revision regression: a revision N health write does not overwrite revision N+1 policy", async () => {
      const store = await seedLegacy();
      const rev1 = await store.getPolicy();
      expect(rev1.revision).toBe(1);

      const rev2Proposed: AccountPolicyDocument = {
        schemaVersion: 1,
        revision: 1,
        enabled: true,
        policies: [
          {
            provider: "codex",
            primary: "codex_work_1",
            fallbackOrder: ["codex_personal"],
            automaticFallback: false,
          },
          rev1.policies[1]!,
        ],
      };
      const rev2 = await store.savePolicy(rev2Proposed, 1);
      expect(rev2.revision).toBe(2);
      expect(rev2.policies[0]?.primary).toBe("codex_work_1");

      await store.updateAccountHealth("codex_personal", {
        state: "exhausted",
        checkedAt: "2026-09-06T12:00:00.000Z",
        resetAt: "2026-09-06T14:00:00.000Z",
      });

      const currentPolicy = await store.getPolicy();
      expect(currentPolicy.revision).toBe(2);
      expect(currentPolicy.policies[0]?.primary).toBe("codex_work_1");

      const accounts = await store.getAccounts();
      const personal = accounts.find((a) => a.id === "codex_personal");
      expect(personal?.state).toBe("exhausted");
      expect(personal?.resetAt).toBe("2026-09-06T14:00:00.000Z");
    });
  });

  describe("restart persistence", () => {
    it("persists policy and health updates across store restarts", async () => {
      const store1 = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store1.getPolicy();

      await store1.savePolicy(copyPolicy(initial), 1);
      await store1.updateAccountHealth("claude_personal", {
        state: "ready",
        identityVerified: true,
        checkedAt: "2026-09-06T10:00:00.000Z",
      });

      const store2 = new AccountStore(testDir, { now: getFakeNow });
      const reloadedPolicy = await store2.getPolicy();
      expect(reloadedPolicy.revision).toBe(2);
      expect(reloadedPolicy.enabled).toBe(true);

      const reloadedAccounts = await store2.getAccounts();
      const claudePersonal = reloadedAccounts.find(
        (a) => a.id === "claude_personal",
      );
      expect(claudePersonal?.state).toBe("ready");
      expect(claudePersonal?.identityVerified).toBe(true);
      expect(claudePersonal?.checkedAt).toBe("2026-09-06T10:00:00.000Z");
    });
  });

  describe("malformed file fail-closed", () => {
    it("fails closed when policy file contains malformed JSON", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      await store.getPolicy();

      await writeFile(store.policyFilePath, "{ not valid json ...", "utf8");

      await expect(store.getPolicy()).rejects.toThrow(MalformedPolicyError);
    });

    it("fails closed when health file contains malformed JSON", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      await store.updateAccountHealth("codex_personal", { state: "ready" });

      await writeFile(store.healthFilePath, "corrupt content! [[", "utf8");

      await expect(store.getAccounts()).rejects.toThrow(MalformedHealthError);
    });
  });

  describe("overdue reset not equaling recovery", () => {
    it("does not automatically recover an exhausted account when resetAt is in the past", async () => {
      const store = new AccountStore(testDir, {
        now: () => 1_800_000_000_000,
      });

      await store.updateAccountHealth("codex_personal", {
        state: "exhausted",
        resetAt: "2020-01-01T00:00:00.000Z",
      });

      const accounts = await store.getAccounts();
      const personal = accounts.find((a) => a.id === "codex_personal");
      expect(personal?.state).toBe("exhausted");
    });
  });

  describe("strict durable policy", () => {
    it("rejects an unregistered Claude fallback on save", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      const invalidClaudeFallback: AccountPolicyDocument = {
        ...initial,
        policies: [
          initial.policies[0]!,
          {
            provider: "claude",
            primary: "claude_personal",
            fallbackOrder: ["claude_personal_2"],
            automaticFallback: true,
          },
        ],
      };

      await expect(
        store.savePolicy(invalidClaudeFallback, 1),
      ).rejects.toThrow(PolicyValidationError);
    });

    it("rejects malformed automaticFallback on load", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      await store.getPolicy();
      const loaded = JSON.parse(
        await readFile(store.policyFilePath, "utf8"),
      ) as AccountPolicyDocument;
      Object.assign(loaded.policies[1]!, { automaticFallback: "false" });
      await writeFile(
        store.policyFilePath,
        `${JSON.stringify(loaded, null, 2)}\n`,
        "utf8",
      );

      await expect(store.getPolicy()).rejects.toThrow(MalformedPolicyError);
    });

    it("rejects provider mismatch", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      await expect(
        store.savePolicy(
          {
            ...initial,
            policies: [
              {
                provider: "codex",
                primary: "claude_personal" as never,
                fallbackOrder: [],
                automaticFallback: false,
              },
              initial.policies[1]!,
            ],
          },
          1,
        ),
      ).rejects.toThrow(PolicyValidationError);
    });

    it("rejects duplicate fallback IDs", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      await expect(
        store.savePolicy(
          {
            ...initial,
            policies: [
              {
                provider: "codex",
                primary: "codex_personal",
                fallbackOrder: ["codex_work_1", "codex_work_1"],
                automaticFallback: false,
              },
              initial.policies[1]!,
            ],
          },
          1,
        ),
      ).rejects.toThrow(PolicyValidationError);
    });

    it("rejects primary repeated in fallback", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      await expect(
        store.savePolicy(
          {
            ...initial,
            policies: [
              {
                provider: "codex",
                primary: "codex_personal",
                fallbackOrder: ["codex_personal"],
                automaticFallback: false,
              },
              initial.policies[1]!,
            ],
          },
          1,
        ),
      ).rejects.toThrow(PolicyValidationError);
    });

    it("rejects duplicate providers", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      await expect(
        store.savePolicy(
          {
            ...initial,
            policies: [initial.policies[0]!, initial.policies[0]!],
          },
          1,
        ),
      ).rejects.toThrow(PolicyValidationError);
    });

    it("rejects missing providers", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();

      await expect(
        store.savePolicy(
          {
            ...initial,
            policies: [initial.policies[0]!],
          },
          1,
        ),
      ).rejects.toThrow(PolicyValidationError);
    });

    it("rejects unknown top-level fields on save and load", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      const extra = {
        ...copyPolicy(initial),
        unexpected: true,
      } as AccountPolicyDocument;

      await expect(store.savePolicy(extra, 1)).rejects.toThrow(
        PolicyValidationError,
      );

      await mkdir(dirname(store.policyFilePath), { recursive: true });
      await writeFile(
        store.policyFilePath,
        `${JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, extraKey: 1 }, null, 2)}\n`,
        "utf8",
      );
      await expect(store.getPolicy()).rejects.toThrow(MalformedPolicyError);
    });

    it("rejects unknown provider-policy fields", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      const extraPolicy = {
        ...copyPolicy(initial),
        policies: [
          { ...initial.policies[0]!, tokenPath: "/nope" },
          initial.policies[1]!,
        ],
      } as AccountPolicyDocument;

      await expect(store.savePolicy(extraPolicy, 1)).rejects.toThrow(
        PolicyValidationError,
      );
    });

    it("persists an exact-schema object rather than spreading caller extras", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const initial = await store.getPolicy();
      const saved = await store.savePolicy(copyPolicy(initial), 1);
      expect(Object.keys(saved).sort()).toEqual(
        ["enabled", "policies", "revision", "schemaVersion"].sort(),
      );
      expect(Object.keys(saved.policies[0]!).sort()).toEqual(
        ["automaticFallback", "fallbackOrder", "primary", "provider"].sort(),
      );

      const onDisk = JSON.parse(
        await readFile(store.policyFilePath, "utf8"),
      ) as Record<string, unknown>;
      expect(Object.keys(onDisk).sort()).toEqual(
        ["accounts", "policies", "revision", "schemaVersion"].sort(),
      );
    });
  });

  describe("health record fail-closed", () => {
    async function seedHealth(payload: unknown): Promise<AccountStore> {
      const store = new AccountStore(testDir, { now: getFakeNow });
      await store.getPolicy();
      await mkdir(dirname(store.healthFilePath), { recursive: true });
      await writeFile(
        store.healthFilePath,
        `${JSON.stringify(payload)}\n`,
        "utf8",
      );
      return store;
    }

    it("omitted fields default to unknown / unverified / null timestamps", async () => {
      const store = await seedHealth({
        codex_personal: {},
      });
      const accounts = await store.getAccounts();
      const personal = accounts.find((a) => a.id === "codex_personal");
      expect(personal).toMatchObject({
        state: "unknown",
        identityVerified: false,
        checkedAt: null,
        resetAt: null,
      });
    });

    it("treats truthy identityVerified strings as unverified", async () => {
      const store = await seedHealth({
        codex_personal: {
          state: "ready",
          identityVerified: "true",
        },
      });
      const accounts = await store.getAccounts();
      const personal = accounts.find((a) => a.id === "codex_personal")!;
      expect(personal.identityVerified).toBe(false);
      expect(personal.state).toBe("unknown");
    });

    it("rejects invalid dates as non-selectable rather than recoverable timestamps", async () => {
      const store = await seedHealth({
        codex_personal: {
          state: "ready",
          identityVerified: true,
          checkedAt: "not-a-date",
          resetAt: "yesterday",
        },
      });
      const accounts = await store.getAccounts();
      const personal = accounts.find((a) => a.id === "codex_personal")!;
      expect(personal.state).toBe("unknown");
      expect(personal.identityVerified).toBe(false);
      expect(personal.checkedAt).toBeNull();
      expect(personal.resetAt).toBeNull();
    });

    it("throws on array or null health documents", async () => {
      const arrayStore = await seedHealth([]);
      await expect(arrayStore.getAccounts()).rejects.toThrow(
        MalformedHealthError,
      );

      const nullStore = new AccountStore(testDir, { now: getFakeNow });
      await writeFile(nullStore.healthFilePath, "null\n", "utf8");
      await expect(nullStore.getAccounts()).rejects.toThrow(
        MalformedHealthError,
      );
    });

    it("drops unknown accounts and unknown keys so they cannot become selectable or persist", async () => {
      await seedLegacy();
      const store = await seedHealth({
        codex_personal: {
          state: "ready",
          identityVerified: true,
          token: "nope",
          secretPath: "/home/dev/.codex",
        },
        not_an_account: {
          state: "ready",
          identityVerified: true,
        },
      });
      const accounts = await store.getAccounts();
      expect(accounts.map((a) => a.id)).toEqual([
        "codex_personal",
        "codex_work_1",
        "claude_personal",
        "claude_personal_2",
        "claude_work",
        "claude_work_2",
      ]);
      const personal = accounts.find((a) => a.id === "codex_personal")!;
      expect(personal.state).toBe("ready");
      expect(personal).not.toHaveProperty("token");
      expect(personal).not.toHaveProperty("secretPath");

      await store.updateAccountHealth("codex_work_1", {
        state: "ready",
        identityVerified: true,
      });
      const persisted = JSON.parse(
        await readFile(store.healthFilePath, "utf8"),
      ) as Record<string, Record<string, unknown>>;
      expect(persisted).not.toHaveProperty("not_an_account");
      expect(persisted.codex_personal).toEqual({
        state: "ready",
        checkedAt: null,
        resetAt: null,
        heldUntil: null,
        identityVerified: true,
      });
      expect(persisted.codex_personal).not.toHaveProperty("token");
    });

    it("updateAccountHealth constructs an allowlisted record and never persists caller extras", async () => {
      const store = new AccountStore(testDir, { now: getFakeNow });
      const updated = await store.updateAccountHealth("codex_personal", {
        state: "ready",
        identityVerified: true,
        checkedAt: "2026-09-06T12:00:00.000Z",
        ...( { token: "secret", oauth: "nope" } as object),
      } as never);

      expect(updated).toMatchObject({
        id: "codex_personal",
        state: "ready",
        identityVerified: true,
        checkedAt: "2026-09-06T12:00:00.000Z",
        resetAt: null,
      });
      expect(updated).not.toHaveProperty("token");

      const persisted = JSON.parse(
        await readFile(store.healthFilePath, "utf8"),
      ) as Record<string, Record<string, unknown>>;
      expect(Object.keys(persisted.codex_personal!).sort()).toEqual(
        ["checkedAt", "heldUntil", "identityVerified", "resetAt", "state"].sort(),
      );
    });
  });
});
