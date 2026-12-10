import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  type AccountHealthRecord,
  type AccountId,
  type AccountManager,
  type AccountPolicyDocument,
  type AccountProvider,
  type AccountState,
  DEFAULT_ACCOUNT_POLICY,
  KNOWN_ACCOUNTS,
  type ProviderPolicy,
  type PublicAccount,
  getProviderForAccountId,
  isAccountId,
  isAccountProvider,
  isAccountState,
} from "./account-types.js";

export class RevisionConflictError extends Error {
  readonly currentPolicy: AccountPolicyDocument;
  readonly expectedRevision: number;

  constructor(currentPolicy: AccountPolicyDocument, expectedRevision: number) {
    super(
      `Revision conflict: expected revision ${expectedRevision}, but current revision is ${currentPolicy.revision}`,
    );
    this.name = "RevisionConflictError";
    this.currentPolicy = currentPolicy;
    this.expectedRevision = expectedRevision;
  }
}

export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyValidationError";
  }
}

export class MalformedPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedPolicyError";
  }
}

export class MalformedHealthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedHealthError";
  }
}

export type { AccountHealthRecord };

export interface AccountStoreIo {
  mkdir: typeof mkdir;
  readFile: typeof readFile;
  writeFile: typeof writeFile;
  rename: typeof rename;
  unlink: typeof unlink;
}

export interface AccountStoreOptions {
  now?: () => number;
  io?: Partial<AccountStoreIo>;
}

const POLICY_DOCUMENT_KEYS = new Set([
  "schemaVersion",
  "revision",
  "enabled",
  "policies",
]);
const PROVIDER_POLICY_KEYS = new Set([
  "provider",
  "primary",
  "fallbackOrder",
  "automaticFallback",
]);
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const FAIL_CLOSED_HEALTH: AccountHealthRecord = {
  state: "unknown",
  checkedAt: null,
  resetAt: null,
  identityVerified: false,
};

function hasOnlyKeys(value: object, allowed: Set<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isValidIsoTimestamp(value: string): boolean {
  if (!ISO_TIMESTAMP.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

function constructPolicyDocument(
  doc: AccountPolicyDocument,
  revision: number,
): AccountPolicyDocument {
  return {
    schemaVersion: 1,
    revision,
    enabled: doc.enabled,
    policies: doc.policies.map((p) => ({
      provider: p.provider,
      primary: p.primary,
      fallbackOrder: [...p.fallbackOrder],
      automaticFallback: p.automaticFallback,
    })),
  };
}

function validatePolicyDocument(doc: unknown): doc is AccountPolicyDocument {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (!hasOnlyKeys(doc, POLICY_DOCUMENT_KEYS)) return false;
  const record = doc as Record<string, unknown>;
  if (record.schemaVersion !== 1) return false;
  if (
    typeof record.revision !== "number" ||
    !Number.isInteger(record.revision) ||
    record.revision < 1
  ) {
    return false;
  }
  if (typeof record.enabled !== "boolean") return false;
  if (!Array.isArray(record.policies)) return false;

  const seenProviders = new Set<AccountProvider>();
  for (const p of record.policies) {
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    if (!hasOnlyKeys(p, PROVIDER_POLICY_KEYS)) return false;
    const policy = p as ProviderPolicy;
    if (!isAccountProvider(policy.provider)) return false;
    if (seenProviders.has(policy.provider)) return false;
    seenProviders.add(policy.provider);

    if (!isAccountId(policy.primary)) return false;
    try {
      if (getProviderForAccountId(policy.primary) !== policy.provider) {
        return false;
      }
    } catch {
      return false;
    }

    if (!Array.isArray(policy.fallbackOrder)) return false;
    const seenFallbacks = new Set<AccountId>();
    for (const fb of policy.fallbackOrder) {
      if (!isAccountId(fb)) return false;
      try {
        if (getProviderForAccountId(fb) !== policy.provider) return false;
      } catch {
        return false;
      }
      if (fb === policy.primary || seenFallbacks.has(fb)) return false;
      seenFallbacks.add(fb);
    }
    if (typeof policy.automaticFallback !== "boolean") return false;
    if (policy.provider === "claude" && policy.automaticFallback) {
      return false;
    }
  }

  return seenProviders.has("codex") && seenProviders.has("claude");
}

function parseTimestampField(value: unknown): string | null | "invalid" {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value !== "string") return "invalid";
  if (!isValidIsoTimestamp(value)) return "invalid";
  return value;
}

function parseHealthRecord(value: unknown): AccountHealthRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...FAIL_CLOSED_HEALTH };
  }
  const record = value as Record<string, unknown>;
  const stateRaw = record.state;
  const verifiedRaw = record.identityVerified;
  const checkedAt = parseTimestampField(record.checkedAt);
  const resetAt = parseTimestampField(record.resetAt);

  const stateOk =
    stateRaw === undefined ||
    (typeof stateRaw === "string" && isAccountState(stateRaw));
  const verifiedOk =
    verifiedRaw === undefined || typeof verifiedRaw === "boolean";
  const timestampsOk = checkedAt !== "invalid" && resetAt !== "invalid";

  if (!stateOk || !verifiedOk || !timestampsOk) {
    return { ...FAIL_CLOSED_HEALTH };
  }

  return {
    state: stateRaw === undefined ? "unknown" : (stateRaw as AccountState),
    identityVerified: verifiedRaw === true,
    checkedAt,
    resetAt,
  };
}

function constructHealthRecord(
  existing: AccountHealthRecord | undefined,
  update: Partial<AccountHealthRecord>,
): AccountHealthRecord {
  const base = existing ?? { ...FAIL_CLOSED_HEALTH };
  const nextState =
    update.state !== undefined
      ? update.state
      : base.state;
  const nextVerified =
    update.identityVerified !== undefined
      ? update.identityVerified
      : base.identityVerified;
  const nextChecked =
    update.checkedAt !== undefined ? update.checkedAt : base.checkedAt;
  const nextReset = update.resetAt !== undefined ? update.resetAt : base.resetAt;

  if (!isAccountState(nextState)) {
    throw new PolicyValidationError("Invalid account health state");
  }
  if (typeof nextVerified !== "boolean") {
    throw new PolicyValidationError("identityVerified must be a boolean");
  }
  if (nextChecked !== null && !isValidIsoTimestamp(nextChecked)) {
    throw new PolicyValidationError("checkedAt must be a valid ISO timestamp or null");
  }
  if (nextReset !== null && !isValidIsoTimestamp(nextReset)) {
    throw new PolicyValidationError("resetAt must be a valid ISO timestamp or null");
  }

  return {
    state: nextState,
    identityVerified: nextVerified,
    checkedAt: nextChecked,
    resetAt: nextReset,
  };
}

const DEFAULT_IO: AccountStoreIo = {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
};

export class AccountStore {
  readonly policyFilePath: string;
  readonly healthFilePath: string;

  private policyWriter: Promise<unknown> = Promise.resolve();
  private healthWriter: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;
  private readonly now: () => number;
  private readonly io: AccountStoreIo;

  constructor(
    private readonly appDataDir: string,
    options: AccountStoreOptions = {},
  ) {
    const base = join(this.appDataDir, "accounts");
    this.policyFilePath = join(base, "policy.json");
    this.healthFilePath = join(base, "health.json");
    this.now = options.now ?? Date.now;
    this.io = { ...DEFAULT_IO, ...options.io };
  }

  private async writeAtomic(targetPath: string, content: string): Promise<void> {
    await this.io.mkdir(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp.${this.now()}.${this.tmpSeq++}`;
    try {
      await this.io.writeFile(tmpPath, content, "utf8");
      await this.io.rename(tmpPath, targetPath);
    } catch (err) {
      try {
        await this.io.unlink(tmpPath);
      } catch {
        // tmp may not exist if writeFile failed first
      }
      throw err;
    }
  }

  private async readPolicyDirect(): Promise<AccountPolicyDocument> {
    let raw: string;
    try {
      raw = await this.io.readFile(this.policyFilePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const defaultDoc = constructPolicyDocument(DEFAULT_ACCOUNT_POLICY, 1);
        await this.writeAtomic(
          this.policyFilePath,
          `${JSON.stringify(defaultDoc, null, 2)}\n`,
        );
        return defaultDoc;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MalformedPolicyError("Policy file contains invalid JSON");
    }

    if (!validatePolicyDocument(parsed)) {
      throw new MalformedPolicyError(
        "Policy document fails schema validation or is malformed",
      );
    }

    return constructPolicyDocument(parsed, parsed.revision);
  }

  private async readHealthDirect(): Promise<
    Partial<Record<AccountId, AccountHealthRecord>>
  > {
    let raw: string;
    try {
      raw = await this.io.readFile(this.healthFilePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return {};
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MalformedHealthError("Health file contains invalid JSON");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new MalformedHealthError("Health file is not a valid JSON object");
    }

    const result: Partial<Record<AccountId, AccountHealthRecord>> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isAccountId(key)) {
        continue;
      }
      result[key] = parseHealthRecord(value);
    }
    return result;
  }

  private allowlistedHealthMap(
    healthMap: Partial<Record<AccountId, AccountHealthRecord>>,
  ): Partial<Record<AccountId, AccountHealthRecord>> {
    const next: Partial<Record<AccountId, AccountHealthRecord>> = {};
    for (const known of KNOWN_ACCOUNTS) {
      const record = healthMap[known.id];
      if (record) {
        next[known.id] = {
          state: record.state,
          checkedAt: record.checkedAt,
          resetAt: record.resetAt,
          identityVerified: record.identityVerified,
        };
      }
    }
    return next;
  }

  async getPolicy(): Promise<AccountPolicyDocument> {
    const run = () => this.readPolicyDirect();
    const next = this.policyWriter.then(run, run);
    this.policyWriter = next.catch(() => {});
    return next;
  }

  async savePolicy(
    proposed: AccountPolicyDocument,
    expectedRevision: number,
  ): Promise<AccountPolicyDocument> {
    const run = async (): Promise<AccountPolicyDocument> => {
      const current = await this.readPolicyDirect();

      if (
        typeof expectedRevision !== "number" ||
        !Number.isInteger(expectedRevision)
      ) {
        throw new PolicyValidationError(
          "expectedRevision is required and must be an integer",
        );
      }

      if (current.revision !== expectedRevision) {
        throw new RevisionConflictError(current, expectedRevision);
      }

      if (!validatePolicyDocument(proposed)) {
        throw new PolicyValidationError(
          "Proposed policy document fails schema validation",
        );
      }

      const savedDoc = constructPolicyDocument(proposed, current.revision + 1);

      await this.writeAtomic(
        this.policyFilePath,
        `${JSON.stringify(savedDoc, null, 2)}\n`,
      );

      return savedDoc;
    };

    const next = this.policyWriter.then(run, run);
    this.policyWriter = next.catch(() => {});
    return next;
  }

  async getAccounts(): Promise<PublicAccount[]> {
    const run = async (): Promise<PublicAccount[]> => {
      const healthMap = await this.readHealthDirect();

      return KNOWN_ACCOUNTS.map((known) => {
        const record = healthMap[known.id];
        return {
          id: known.id,
          provider: known.provider,
          label: known.label,
          state: record?.state ?? "unknown",
          checkedAt: record?.checkedAt ?? null,
          resetAt: record?.resetAt ?? null,
          identityVerified: record?.identityVerified ?? false,
        };
      });
    };

    const next = this.healthWriter.then(run, run);
    this.healthWriter = next.catch(() => {});
    return next;
  }

  async updateAccountHealth(
    accountId: AccountId,
    update: Partial<AccountHealthRecord>,
  ): Promise<PublicAccount> {
    const run = async (): Promise<PublicAccount> => {
      if (!isAccountId(accountId)) {
        throw new Error(`Invalid account ID: ${accountId}`);
      }

      const healthMap = this.allowlistedHealthMap(await this.readHealthDirect());
      healthMap[accountId] = constructHealthRecord(healthMap[accountId], update);

      await this.writeAtomic(
        this.healthFilePath,
        `${JSON.stringify(healthMap, null, 2)}\n`,
      );

      const known = KNOWN_ACCOUNTS.find((a) => a.id === accountId)!;
      const merged = healthMap[accountId]!;
      return {
        id: known.id,
        provider: known.provider,
        label: known.label,
        state: merged.state,
        checkedAt: merged.checkedAt,
        resetAt: merged.resetAt,
        identityVerified: merged.identityVerified,
      };
    };

    const next = this.healthWriter.then(run, run);
    this.healthWriter = next.catch(() => {});
    return next;
  }
}

export class DurableAccountManager implements AccountManager {
  constructor(private readonly store: AccountStore) {}

  getPolicy(): Promise<AccountPolicyDocument> {
    return this.store.getPolicy();
  }

  savePolicy(
    proposed: AccountPolicyDocument,
    expectedRevision: number,
  ): Promise<AccountPolicyDocument> {
    return this.store.savePolicy(proposed, expectedRevision);
  }

  getAccounts(): Promise<PublicAccount[]> {
    return this.store.getAccounts();
  }

  updateAccountHealth(
    accountId: AccountId,
    update: Partial<AccountHealthRecord>,
  ): Promise<PublicAccount> {
    return this.store.updateAccountHealth(accountId, update);
  }
}
