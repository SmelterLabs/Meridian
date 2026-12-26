import { readBodyText, sendJson } from "./http-util.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  type AccountId,
  type AccountManager,
  type AccountPolicyDocument,
  type AccountChange,
  type PublicAccount,
  isAccountLabel,
  isAccountId,
  isAccountProvider,
} from "./account-types.js";
import {
  PolicyValidationError,
  RevisionConflictError,
  validatePolicyDocument,
} from "./account-store.js";
import { launchAccountId, type AccountBindingRegistry } from "./account-auth.js";
import { singleLoginStatuses } from "./single-login.js";
import type { ACCOUNT_ACTION_PATHS } from "./routes-table.js";
import type { ProfilesStore } from "./profiles.js";

type ActionPath = typeof ACCOUNT_ACTION_PATHS[number];

const TOP_LEVEL_POLICY_SAVE_KEYS = new Set(["expectedRevision", "policy"]);
const ACCOUNT_BINDINGS_NOT_READY =
  "Verify the selected accounts before changing routing.";

const SECRET_KEY_PATTERNS = [
  /\b(?:token|secret|password|api[_-]?key|auth[_-]?token|credential)\b/i,
];

const SECRET_VALUE_PATTERNS = [
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]/i,
  /\bsk-[A-Za-z0-9_-]{8,}\b/i,
  /[A-Za-z]:[\\/]/,
  /(?:^|\s)\/(?:users|home|etc|var|tmp|private)\//i,
  /\b(?:CODEX_HOME|CLAUDE_CONFIG_DIR)\b/i,
];

function hasOnlyKeys(value: object, allowed: Set<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function containsSecretOrPath(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * Fail-closed guard against secret/path leakage. Messages are stable constants
 * with NO interpolation, so the offending value/key is never echoed back into a
 * thrown error, a returned error body, or a log line.
 */
const SECRET_AUDIT_MESSAGE = "Response failed the secret/path safety audit.";

export function auditSecretFree(value: unknown): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (containsSecretOrPath(value)) {
      throw new Error(SECRET_AUDIT_MESSAGE);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      auditSecretFree(item);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (isSecretKey(k) || containsSecretOrPath(k)) {
        throw new Error(SECRET_AUDIT_MESSAGE);
      }
      auditSecretFree(v);
    }
  }
}

export function validatePolicySavePayload(body: unknown):
  | { ok: true; expectedRevision: number; policy: AccountPolicyDocument }
  | { ok: false; status: number; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Body must be a JSON object." };
  }

  const record = body as Record<string, unknown>;

  if (!hasOnlyKeys(record, TOP_LEVEL_POLICY_SAVE_KEYS)) {
    return {
      ok: false,
      status: 400,
      error: "Payload contains unsupported or extra fields.",
    };
  }

  const expectedRevision = record.expectedRevision;
  if (
    typeof expectedRevision !== "number" ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    return {
      ok: false,
      status: 400,
      error: "expectedRevision is required and must be an integer >= 1.",
    };
  }

  const policy = record.policy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    return {
      ok: false,
      status: 400,
      error: "policy is required and must be an object.",
    };
  }

  if (!validatePolicyDocument(policy)) {
    return { ok: false, status: 400, error: "Invalid account policy." };
  }
  if (policy.revision !== expectedRevision) {
    return { ok: false, status: 400, error: "Policy revision must match expectedRevision." };
  }
  return { ok: true, expectedRevision, policy: { ...policy, enabled: true } };
}

function parseChange(path: ActionPath, body: Record<string, unknown>): AccountChange | undefined {
  const { provider, label, id } = body;
  const only = (...keys: string[]) => hasOnlyKeys(body, new Set(["expectedRevision", ...keys]));
  if (path === "/accounts/add" && only("provider", "label") && typeof provider === "string" &&
      isAccountProvider(provider) && isAccountLabel(label)) return { action: "add", provider, label };
  if (!isAccountId(id)) return;
  if (path === "/accounts/remove" && only("id")) return { action: "remove", id };
  if (path === "/accounts/rename" && only("id", "label") && isAccountLabel(label)) {
    return { action: "rename", id, label };
  }
}

function hasAllSelectedAccountBindings(
  previous: AccountPolicyDocument,
  policy: AccountPolicyDocument,
  registry: AccountBindingRegistry | undefined,
  accounts: readonly PublicAccount[],
): boolean {
  const accountIds = new Set<AccountId>();
  for (const providerPolicy of policy.policies) {
    const before = previous.policies.find((row) => row.provider === providerPolicy.provider);
    // A missing CLI for the other provider must not block this provider's settings.
    if (before && before.primary === providerPolicy.primary &&
        before.automaticFallback === providerPolicy.automaticFallback &&
        JSON.stringify(before.fallbackOrder) === JSON.stringify(providerPolicy.fallbackOrder)) continue;
    accountIds.add(providerPolicy.primary);
    if (providerPolicy.automaticFallback) {
      for (const accountId of providerPolicy.fallbackOrder) {
        accountIds.add(accountId);
      }
    }
  }

  try {
    for (const accountId of accountIds) {
      const binding = registry?.resolve(accountId);
      if (typeof binding !== "string" || binding.length === 0) return false;
      const account = accounts.find((candidate) => candidate.id === accountId);
      if (!account?.identityVerified) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface AccountApiServices {
  readonly accountManager: AccountManager;
  readonly profilesStore: Pick<ProfilesStore, "withSnapshot">;
  readonly accountBindings?: AccountBindingRegistry;
  readonly maxBodyBytes: number;
  readonly refreshIdentities?: () => Promise<void>;
  readonly checkIdentity?: (account: PublicAccount, signIn: boolean) => Promise<PublicAccount>;
  readonly singleLogins?: typeof singleLoginStatuses;
  readonly onPolicySaved?: (previous: AccountPolicyDocument, next: AccountPolicyDocument) => void;
}

export class AccountApi {
  constructor(private readonly services: AccountApiServices) {}

  async handleGetAccounts(
    _req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    await this.services.refreshIdentities?.();
    const [policy, accounts, singleLoginProviders] = await Promise.all([
      this.services.accountManager.getPolicy(),
      this.services.accountManager.getAccounts(),
      (this.services.singleLogins ?? singleLoginStatuses)(),
    ]);

    const launchAccounts = Object.fromEntries(policy.policies.map((row) => [
      row.provider, launchAccountId(row, accounts, this.services.accountBindings),
    ]));
    const body = { policy, accounts, singleLoginProviders, launchAccounts };
    auditSecretFree(body);
    sendJson(res, 200, body);
  }

  private async readJson(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const contentType = req.headers["content-type"] ?? "";
    const mime = contentType.split(";")[0]?.trim().toLowerCase();
    if (mime !== "application/json") {
      sendJson(res, 415, { error: 'Content-Type must be "application/json".' });
      return;
    }

    const bodyResult = await readBodyText(req, this.services.maxBodyBytes);
    if (!bodyResult.ok) {
      sendJson(res, bodyResult.status, { error: bodyResult.message });
      return;
    }

    try {
      return JSON.parse(bodyResult.text);
    } catch {
      sendJson(res, 400, { error: "Invalid JSON body." });
      return;
    }
  }

  private handleError(res: ServerResponse, err: unknown): void {
    if (err instanceof RevisionConflictError) {
      sendJson(res, 409, { error: err.message, policy: err.currentPolicy });
    } else if (err instanceof PolicyValidationError) {
      sendJson(res, 400, { error: err.message });
    } else {
      sendJson(res, 500, { error: "Account operation failed." });
    }
  }

  async handleAction(req: IncomingMessage, res: ServerResponse, path: ActionPath): Promise<void> {
    const parsed = await this.readJson(req, res);
    if (parsed === undefined) return;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendJson(res, 400, { error: "Expected an account request." });
      return;
    }
    const body = parsed as Record<string, unknown>;
    const manager = this.services.accountManager;
    try {
      if (path === "/accounts/sign-in" || path === "/accounts/verify") {
        if (!isAccountId(body.id) || !hasOnlyKeys(body, new Set(["id"]))) {
          throw new PolicyValidationError("Invalid account request.");
        }
        const entry = (await manager.getAccounts()).find((row) => row.id === body.id);
        if (!entry) throw new PolicyValidationError("Unknown account.");
        if (!this.services.checkIdentity) {
          sendJson(res, 503, { error: "Account verification is unavailable." });
          return;
        }
        const account = await this.services.checkIdentity(entry, path === "/accounts/sign-in");
        auditSecretFree(account);
        sendJson(res, 200, { ok: true, account });
        return;
      }
      const change = parseChange(path, body);
      if (!change || typeof body.expectedRevision !== "number" || !manager.changeAccount) {
        throw new PolicyValidationError("Invalid account change. Use a name of 1–64 characters without paths or secrets.");
      }
      const expectedRevision = body.expectedRevision;
      const apply = manager.changeAccount.bind(manager, change, expectedRevision);
      const result = change.action !== "remove" ? await apply() :
        await this.services.profilesStore.withSnapshot(async (doc) => {
          // Match the trimmed accountRef used by terminal launch. Keep profile writes
          // queued through the roster commit so a new reference cannot slip in.
          const users = doc?.profiles.filter((p) => p.accountRef?.trim() === change.id) ?? [];
          if (!users.length) return apply();
          const current = await manager.getPolicy();
          if (current.revision !== expectedRevision) throw new RevisionConflictError(current, expectedRevision);
          // Labels are free text. Only return safe profile IDs from the validated document.
          const ids = users.map((p) => p.id);
          sendJson(res, 400, {
            code: "account_in_use",
            error: "Update the terminal profiles using this account before removing it.",
            profileIds: ids.some(containsSecretOrPath) ? [] : ids,
          });
          return null;
        });
      if (!result) return;
      auditSecretFree(result);
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      this.handleError(res, error);
    }
  }

  async handlePutPolicy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await this.readJson(req, res);
    if (parsed === undefined) return;
    const validated = validatePolicySavePayload(parsed);
    if (!validated.ok) {
      sendJson(res, validated.status, { error: validated.error });
      return;
    }

    try {
      const previous = await this.services.accountManager.getPolicy();
      if (previous.revision !== validated.expectedRevision) {
        throw new RevisionConflictError(previous, validated.expectedRevision);
      }
      const accounts = await this.services.accountManager.getAccounts();
      if (!hasAllSelectedAccountBindings(previous, validated.policy, this.services.accountBindings, accounts)) {
        sendJson(res, 409, { error: ACCOUNT_BINDINGS_NOT_READY });
        return;
      }
      const saved = await this.services.accountManager.savePolicy(
        validated.policy,
        validated.expectedRevision,
      );
      // Choosing an account as primary is the person saying "use this one": it is tried once, whatever a
      // failed request left on it. Its next real request marks it again if the provider still refuses.
      for (const row of saved.policies) {
        const before = previous.policies.find((p) => p.provider === row.provider);
        const chosen = accounts.find((account) => account.id === row.primary);
        if (before?.primary === row.primary || !chosen?.heldUntil) continue;
        await this.services.accountManager.updateAccountHealth(row.primary, { state: "ready", resetAt: null, heldUntil: null })
          .catch(() => { /* The saved policy stands; the hold ends by its own time. */ });
      }
      try {
        this.services.onPolicySaved?.(previous, saved);
      } catch {
        // Best-effort notification. A saved policy is still authoritative.
      }

      sendJson(res, 200, {
        ok: true,
        policy: saved,
        applies: "next_turn",
      });
    } catch (err) {
      this.handleError(res, err);
    }
  }
}
