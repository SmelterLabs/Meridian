import { readBodyText, sendJson } from "./http-util.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  type AccountId,
  type AccountManager,
  type AccountPolicyDocument,
  type AccountProvider,
  type ProviderPolicy,
  type PublicAccount,
  getProviderForAccountId,
  isAccountId,
  isAccountProvider,
} from "./account-types.js";
import {
  PolicyValidationError,
  RevisionConflictError,
} from "./account-store.js";
import type { AccountBindingRegistry } from "./account-auth.js";

const TOP_LEVEL_POLICY_SAVE_KEYS = new Set(["expectedRevision", "policy"]);
const POLICY_DOC_KEYS = new Set([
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

const ACCOUNT_BINDINGS_NOT_READY =
  "Account bindings are not ready for policy enablement.";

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

  const policyRecord = policy as Record<string, unknown>;
  if (!hasOnlyKeys(policyRecord, POLICY_DOC_KEYS)) {
    return {
      ok: false,
      status: 400,
      error: "Policy document contains unsupported or extra fields.",
    };
  }

  if (policyRecord.schemaVersion !== 1) {
    return {
      ok: false,
      status: 400,
      error: "Policy schemaVersion must be 1.",
    };
  }

  if (
    typeof policyRecord.revision !== "number" ||
    !Number.isInteger(policyRecord.revision) ||
    policyRecord.revision < 1
  ) {
    return {
      ok: false,
      status: 400,
      error: "Policy revision must be an integer >= 1.",
    };
  }

  if (policyRecord.revision !== expectedRevision) {
    return {
      ok: false,
      status: 400,
      error: "Policy revision must match expectedRevision.",
    };
  }

  if (typeof policyRecord.enabled !== "boolean") {
    return {
      ok: false,
      status: 400,
      error: "Policy enabled must be a boolean.",
    };
  }

  if (!Array.isArray(policyRecord.policies)) {
    return {
      ok: false,
      status: 400,
      error: "Policy policies must be an array.",
    };
  }

  if (policyRecord.policies.length !== 2) {
    return {
      ok: false,
      status: 400,
      error: "Policy policies must contain exactly 2 provider policies (codex and claude).",
    };
  }

  const seenProviders = new Set<AccountProvider>();
  for (const item of policyRecord.policies) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        status: 400,
        error: "Provider policy must be an object.",
      };
    }
    if (!hasOnlyKeys(item, PROVIDER_POLICY_KEYS)) {
      return {
        ok: false,
        status: 400,
        error: "Provider policy contains unsupported or extra fields.",
      };
    }

    const providerPolicy = item as ProviderPolicy;
    if (!isAccountProvider(providerPolicy.provider)) {
      return {
        ok: false,
        status: 400,
        error: "Provider must be codex or claude.",
      };
    }
    if (seenProviders.has(providerPolicy.provider)) {
      return {
        ok: false,
        status: 400,
        error: "Duplicate provider policy.",
      };
    }
    seenProviders.add(providerPolicy.provider);

    if (
      typeof providerPolicy.primary !== "string" ||
      !isAccountId(providerPolicy.primary)
    ) {
      return {
        ok: false,
        status: 400,
        error: "Invalid primary account ID.",
      };
    }

    if (getProviderForAccountId(providerPolicy.primary) !== providerPolicy.provider) {
      return {
        ok: false,
        status: 400,
        error: "Primary account ID does not belong to its provider.",
      };
    }

    if (!Array.isArray(providerPolicy.fallbackOrder)) {
      return {
        ok: false,
        status: 400,
        error: "fallbackOrder must be an array of account IDs.",
      };
    }

    const seenFallbacks = new Set<AccountId>();
    for (const fb of providerPolicy.fallbackOrder) {
      if (typeof fb !== "string" || !isAccountId(fb)) {
        return {
          ok: false,
          status: 400,
          error: "Invalid fallback account ID.",
        };
      }
      if (getProviderForAccountId(fb) !== providerPolicy.provider) {
        return {
          ok: false,
          status: 400,
          error: "Fallback account ID does not belong to its provider.",
        };
      }
      if (fb === providerPolicy.primary) {
        return {
          ok: false,
          status: 400,
          error: "fallbackOrder cannot contain the primary account ID.",
        };
      }
      if (seenFallbacks.has(fb)) {
        return {
          ok: false,
          status: 400,
          error: "Duplicate account ID in fallbackOrder.",
        };
      }
      seenFallbacks.add(fb);
    }

    if (typeof providerPolicy.automaticFallback !== "boolean") {
      return {
        ok: false,
        status: 400,
        error: "automaticFallback must be a boolean.",
      };
    }

    if (
      providerPolicy.provider === "claude" &&
      providerPolicy.automaticFallback === true
    ) {
      return {
        ok: false,
        status: 400,
        error: "Automatic fallback is not supported for Claude.",
      };
    }
  }

  if (!seenProviders.has("codex") || !seenProviders.has("claude")) {
    return {
      ok: false,
      status: 400,
      error: "Policies must include both codex and claude.",
    };
  }

  try {
    auditSecretFree(body);
  } catch {
    // Constant category message; never echo the offending value/key.
    return {
      ok: false,
      status: 400,
      error: "Payload contains unsupported or unsafe content.",
    };
  }

  const typedDoc: AccountPolicyDocument = {
    schemaVersion: 1,
    revision: expectedRevision,
    enabled: policyRecord.enabled as boolean,
    policies: policyRecord.policies as ProviderPolicy[],
  };

  return { ok: true, expectedRevision, policy: typedDoc };
}

function hasAllSelectedAccountBindings(
  policy: AccountPolicyDocument,
  registry: AccountBindingRegistry | undefined,
  accounts: readonly PublicAccount[],
): boolean {
  if (!registry) return false;

  const accountIds = new Set<AccountId>();
  for (const providerPolicy of policy.policies) {
    accountIds.add(providerPolicy.primary);
    if (providerPolicy.automaticFallback) {
      for (const accountId of providerPolicy.fallbackOrder) {
        accountIds.add(accountId);
      }
    }
  }

  try {
    for (const accountId of accountIds) {
      const binding = registry.resolve(accountId);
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
  readonly accountBindings?: AccountBindingRegistry;
  readonly maxBodyBytes: number;
  readonly refreshIdentities?: () => Promise<void>;
  readonly onPolicySaved?: (previous: AccountPolicyDocument, next: AccountPolicyDocument) => void;
}

export class AccountApi {
  constructor(private readonly services: AccountApiServices) {}

  async handleGetAccounts(
    _req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    await this.services.refreshIdentities?.();
    const [policy, accounts] = await Promise.all([
      this.services.accountManager.getPolicy(),
      this.services.accountManager.getAccounts(),
    ]);

    const body = { policy, accounts };
    auditSecretFree(body);
    sendJson(res, 200, body);
  }

  async handlePutPolicy(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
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

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyResult.text);
    } catch {
      sendJson(res, 400, { error: "Invalid JSON body." });
      return;
    }

    const validated = validatePolicySavePayload(parsed);
    if (!validated.ok) {
      sendJson(res, validated.status, { error: validated.error });
      return;
    }

    if (
      validated.policy.enabled &&
      !hasAllSelectedAccountBindings(
        validated.policy,
        this.services.accountBindings,
        await this.services.accountManager.getAccounts(),
      )
    ) {
      sendJson(res, 409, { error: ACCOUNT_BINDINGS_NOT_READY });
      return;
    }

    try {
      const previous = this.services.onPolicySaved
        ? await this.services.accountManager.getPolicy()
        : undefined;
      const saved = await this.services.accountManager.savePolicy(
        validated.policy,
        validated.expectedRevision,
      );
      if (previous) {
        try {
          this.services.onPolicySaved?.(previous, saved);
        } catch {
          // Best-effort notification; never fail a saved policy response.
        }
      }

      sendJson(res, 200, {
        ok: true,
        policy: saved,
        applies: "next_turn",
      });
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        sendJson(res, 409, {
          error: err.message,
          policy: err.currentPolicy,
        });
        return;
      }
      if (err instanceof PolicyValidationError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      throw err;
    }
  }
}
