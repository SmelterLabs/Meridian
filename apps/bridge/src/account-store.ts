import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomic } from "./atomic-file.js";

import {
  type AccountHealthRecord,
  type AccountId,
  type AccountManager,
  type AccountPolicyDocument,
  type AccountProvider,
  type AccountState,
  DEFAULT_ACCOUNT_POLICY,
  DEFAULT_ACCOUNTS,
  LEGACY_ACCOUNTS,
  type AccountChange,
  type AccountEntry,
  isAccountLabel,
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
  heldUntil: null,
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
    enabled: true,
    policies: doc.policies.map((p) => ({
      provider: p.provider,
      primary: p.primary,
      fallbackOrder: [...p.fallbackOrder],
      automaticFallback: p.automaticFallback,
    })),
  };
}

export function validatePolicyDocument(doc: unknown): doc is AccountPolicyDocument {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  if (!hasOnlyKeys(doc, POLICY_DOCUMENT_KEYS)) return false;
  const record = doc as Record<string, unknown>;
  if (record.schemaVersion !== 1) return false;
  if (
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1
  ) {
    return false;
  }
  if (record.enabled !== undefined && typeof record.enabled !== "boolean") return false;
  if (!Array.isArray(record.policies)) return false;

  const seenProviders = new Set<AccountProvider>();
  for (const p of record.policies) {
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    if (!hasOnlyKeys(p, PROVIDER_POLICY_KEYS)) return false;
    const policy = p as ProviderPolicy;
    if (!isAccountProvider(policy.provider)) return false;
    if (seenProviders.has(policy.provider)) return false;
    seenProviders.add(policy.provider);

    if (!Array.isArray(policy.fallbackOrder)) return false;
    const ids = [policy.primary, ...policy.fallbackOrder];
    if (new Set(ids).size !== ids.length ||
        ids.some((id) => !isAccountId(id) || getProviderForAccountId(id) !== policy.provider)) return false;
    if (typeof policy.automaticFallback !== "boolean") return false;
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
  const heldUntil = parseTimestampField(record.heldUntil);

  const stateOk =
    stateRaw === undefined ||
    (typeof stateRaw === "string" && isAccountState(stateRaw));
  const verifiedOk =
    verifiedRaw === undefined || typeof verifiedRaw === "boolean";
  const timestampsOk = checkedAt !== "invalid" && resetAt !== "invalid" && heldUntil !== "invalid";

  if (!stateOk || !verifiedOk || !timestampsOk) {
    return { ...FAIL_CLOSED_HEALTH };
  }

  return {
    state: stateRaw === undefined ? "unknown" : (stateRaw as AccountState),
    identityVerified: verifiedRaw === true,
    checkedAt,
    resetAt,
    heldUntil,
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
  const nextHeld = update.heldUntil !== undefined ? update.heldUntil : base.heldUntil ?? null;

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
  if (nextHeld !== null && !isValidIsoTimestamp(nextHeld)) {
    throw new PolicyValidationError("heldUntil must be a valid ISO timestamp or null");
  }

  return {
    state: nextState,
    identityVerified: nextVerified,
    checkedAt: nextChecked,
    resetAt: nextReset,
    heldUntil: nextHeld,
  };
}

const DEFAULT_IO: AccountStoreIo = {
  mkdir,
  readFile,
  writeFile,
  rename,
  unlink,
};

interface AccountConfig {
  policy: AccountPolicyDocument;
  accounts: AccountEntry[];
}

const ENTRY_KEYS = new Set(["provider", "id", "label"]);

function validRoster(accounts: unknown, policy: AccountPolicyDocument): accounts is AccountEntry[] {
  if (!Array.isArray(accounts)) return false;
  const ids = new Set<AccountId>();
  for (const row of accounts) {
    if (!row || typeof row !== "object" || !hasOnlyKeys(row, ENTRY_KEYS) ||
        !isAccountId(row.id) || getProviderForAccountId(row.id) !== row.provider ||
        !isAccountLabel(row.label) || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  return policy.policies.every((p) => ids.has(p.primary) && p.fallbackOrder.every((id) => ids.has(id)));
}

export class AccountStore {
  readonly policyFilePath: string;
  readonly healthFilePath: string;

  private writer: Promise<unknown> = Promise.resolve();
  private roster: readonly AccountEntry[] = [];
  private tmpSeq = 0;
  private readonly now: () => number;
  private readonly io: AccountStoreIo;

  /** Synchronous binding lookups use only the last successfully loaded or written roster. */
  get registeredAccounts(): readonly AccountEntry[] {
    return this.roster;
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writer.then(run, run);
    this.writer = next.catch(() => {});
    return next;
  }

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

  private writeAtomic(targetPath: string, content: string): Promise<void> {
    const tmpPath = `${targetPath}.tmp.${this.now()}.${this.tmpSeq++}`;
    return replaceFileAtomic(targetPath, content, { tmpPath, io: this.io, ensureDir: true });
  }

  private async persist({ policy, accounts }: AccountConfig): Promise<void> {
    const document = { schemaVersion: 2, revision: policy.revision, policies: policy.policies, accounts };
    await this.writeAtomic(this.policyFilePath, JSON.stringify(document, null, 2) + "\n");
    this.roster = accounts;
  }

  private async readConfig(): Promise<AccountConfig> {
    let raw: string;
    try {
      raw = await this.io.readFile(this.policyFilePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const initial = { policy: constructPolicyDocument(DEFAULT_ACCOUNT_POLICY, 1), accounts: [...DEFAULT_ACCOUNTS] };
      await this.persist(initial);
      return initial;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MalformedPolicyError("Policy file contains invalid JSON");
    }

    if (validatePolicyDocument(parsed) && validRoster(LEGACY_ACCOUNTS, parsed)) {
      // Preserve every implicit id, including homes used only by profiles or old conversations.
      const migrated = { policy: constructPolicyDocument(parsed, parsed.revision), accounts: [...LEGACY_ACCOUNTS] };
      await this.persist(migrated);
      return migrated;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const { schemaVersion, accounts, ...fields } = parsed as Record<string, unknown>;
      const policy = { ...fields, schemaVersion: 1 };
      if (schemaVersion === 2 && !("enabled" in fields) && validatePolicyDocument(policy) &&
          validRoster(accounts, policy)) {
        this.roster = accounts;
        return { policy: constructPolicyDocument(policy, policy.revision), accounts };
      }
    }
    throw new MalformedPolicyError("Policy document fails schema validation or is malformed");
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

  getPolicy(): Promise<AccountPolicyDocument> {
    return this.serialize(async () => (await this.readConfig()).policy);
  }

  private async forRevision(expected: number): Promise<AccountConfig> {
    if (!Number.isSafeInteger(expected) || expected < 1) {
      throw new PolicyValidationError("expectedRevision is required and must be a positive integer");
    }
    const config = await this.readConfig();
    if (config.policy.revision !== expected) throw new RevisionConflictError(config.policy, expected);
    return config;
  }

  savePolicy(proposed: AccountPolicyDocument, expectedRevision: number): Promise<AccountPolicyDocument> {
    return this.serialize(async () => {
      const { accounts } = await this.forRevision(expectedRevision);
      if (!validatePolicyDocument(proposed) || !validRoster(accounts, proposed)) {
        throw new PolicyValidationError("Proposed policy document fails schema validation");
      }
      const policy = constructPolicyDocument(proposed, expectedRevision + 1);
      await this.persist({ policy, accounts });
      return policy;
    });
  }

  changeAccount(change: AccountChange, expectedRevision: number) {
    return this.serialize(async () => {
      const { policy, accounts } = await this.forRevision(expectedRevision);
      const next = accounts.slice();
      if (change.action !== "remove" && !isAccountLabel(change.label)) {
        throw new PolicyValidationError("Choose a short account name without paths or secrets.");
      }
      let id: AccountId;
      if (change.action === "add") {
        const provider = policy.policies.find((p) => p.provider === change.provider);
        if (!provider) throw new PolicyValidationError("Unknown provider.");
        id = `${change.provider}_${randomUUID().replaceAll("-", "")}`;
        next.push({ id, provider: change.provider, label: change.label });
      } else {
        id = change.id;
        const index = next.findIndex((a) => a.id === id);
        const entry = next[index];
        if (!entry) throw new PolicyValidationError("Unknown account.");
        if (change.action === "rename") {
          next[index] = { ...entry, label: change.label };
        } else {
          const provider = policy.policies.find((p) => p.provider === entry.provider)!;
          if (provider.primary === id) throw new PolicyValidationError("Choose another primary before removing this account.");
          // Removing the last fallback leaves nothing to switch to. Removing any other account changes no choice.
          if (provider.fallbackOrder.includes(id)) {
            provider.fallbackOrder = provider.fallbackOrder.filter((other) => other !== id);
            if (!provider.fallbackOrder.length) provider.automaticFallback = false;
          }
          next.splice(index, 1);
        }
      }
      policy.revision++;
      await this.persist({ policy, accounts: next });
      return { id, policy };
    });
  }

  getAccounts(): Promise<PublicAccount[]> {
    return this.serialize(async () => {
      const { accounts } = await this.readConfig();
      const health = await this.readHealthDirect();
      return accounts.map((entry) => ({ ...entry, ...(health[entry.id] ?? FAIL_CLOSED_HEALTH) }));
    });
  }

  async updateAccountHealth(
    accountId: AccountId,
    update: Partial<AccountHealthRecord>,
  ): Promise<PublicAccount> {
    return this.serialize(async () => {
      const { accounts } = await this.readConfig();
      const entry = accounts.find((row) => row.id === accountId);
      if (!entry) throw new PolicyValidationError("Unknown account.");
      const health = await this.readHealthDirect();
      const active = new Set(accounts.map((row) => row.id));
      for (const id of Object.keys(health)) {
        if (isAccountId(id) && !active.has(id)) delete health[id];
      }
      const record = constructHealthRecord(health[accountId], update);
      health[accountId] = record;
      await this.writeAtomic(this.healthFilePath, JSON.stringify(health, null, 2) + "\n");
      return { ...entry, ...record };
    });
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

  changeAccount(change: AccountChange, expectedRevision: number) {
    return this.store.changeAccount(change, expectedRevision);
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
