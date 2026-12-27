import { resolveDaemonToken } from "../transport/http";
import { PERIODIC_READ_TIMEOUT_MS, readDeadline } from "../transport/readDeadline";
import { resolveBridgeUrl, type BridgeLocation } from "./bridgeClient";
import type {
  AccountId,
  AccountPolicyDocument,
  AccountProvider,
  AccountState,
  ProviderPolicy,
  PublicAccount,
  SingleLoginStatus,
} from "./harnessTypes";

export type AccountClientErrorCode =
  | "connection_failed"
  | "invalid_response"
  | "request_failed"
  | "revision_conflict";

export class AccountClientError extends Error {
  readonly name: string = "AccountClientError";

  constructor(
    message: string,
    readonly code: AccountClientErrorCode,
    readonly status?: number,
  ) {
    super(message);
  }
}

export class AccountRevisionConflictError extends AccountClientError {
  readonly name = "AccountRevisionConflictError";

  constructor(readonly currentPolicy: AccountPolicyDocument) {
    super(
      "Account policy changed elsewhere. Refresh and try again.",
      "revision_conflict",
      409,
    );
  }
}

export class AccountInUseError extends AccountClientError {
  constructor(readonly profileIds: string[]) {
    super("Terminal profiles still use this account.", "request_failed", 400);
  }
}

export interface AccountClientOptions {
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly token?: string | null;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

export interface AccountServiceTruth {
  readonly policy: AccountPolicyDocument;
  readonly accounts: PublicAccount[];
  readonly singleLoginProviders?: SingleLoginStatus[];
  readonly launchAccounts?: Partial<Record<AccountProvider, AccountId>>;
}

export interface SavedAccountPolicy {
  readonly policy: AccountPolicyDocument;
  readonly applies: "next_turn";
}

export type AccountEdit =
  | { action: "add"; provider: AccountProvider; label: string }
  | { action: "rename"; id: AccountId; label: string }
  | { action: "remove"; id: AccountId };

export type IdentityAction = "verify" | "sign-in";

const ACCOUNT_STATES: readonly AccountState[] = [
  "ready",
  "exhausted",
  "payment_required",
  "login_required",
  "temporary_failure",
  "unknown",
  "disabled",
];

const INVALID_RESPONSE_MESSAGE =
  "The account service returned an invalid response. Try again.";
const CONNECTION_FAILED_MESSAGE =
  "Couldn't reach the account service. Try again.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is AccountProvider {
  return value === "codex" || value === "claude";
}

function isAccountId(value: unknown): value is AccountId {
  return typeof value === "string" && /^(claude|codex)_[a-z0-9_]{1,64}$/.test(value);
}

function isAccountState(value: unknown): value is AccountState {
  return ACCOUNT_STATES.some((state) => state === value);
}

function accountMatchesProvider(
  accountId: AccountId,
  provider: AccountProvider,
): boolean {
  return accountId.startsWith(`${provider}_`);
}

function boundedString(value: unknown, maxLength = 256): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength
    ? value
    : null;
}

function nullableBoundedString(value: unknown): string | null | undefined {
  if (value === null) return null;
  const text = boundedString(value, 128);
  return text ?? undefined;
}

function normalizeProviderPolicy(value: unknown): ProviderPolicy | null {
  if (!isRecord(value) || !isProvider(value.provider)) return null;
  if (!isAccountId(value.primary)) return null;
  if (!accountMatchesProvider(value.primary, value.provider)) return null;
  if (!Array.isArray(value.fallbackOrder)) return null;
  if (typeof value.automaticFallback !== "boolean") return null;

  const fallbackOrder: AccountId[] = [];
  for (const candidate of value.fallbackOrder) {
    if (!isAccountId(candidate)) return null;
    if (!accountMatchesProvider(candidate, value.provider)) return null;
    if (candidate === value.primary || fallbackOrder.includes(candidate)) return null;
    fallbackOrder.push(candidate);
  }

  return {
    provider: value.provider,
    primary: value.primary,
    fallbackOrder,
    automaticFallback: value.automaticFallback,
  };
}

function normalizePolicy(value: unknown): AccountPolicyDocument | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== 1) return null;
  if (!Number.isInteger(value.revision) || Number(value.revision) < 1) return null;
  if (!Array.isArray(value.policies)) {
    return null;
  }
  if (value.policies.length !== 2) return null;

  const policies: ProviderPolicy[] = [];
  for (const candidate of value.policies) {
    const normalized = normalizeProviderPolicy(candidate);
    if (!normalized) return null;
    if (policies.some((entry) => entry.provider === normalized.provider)) return null;
    policies.push(normalized);
  }
  if (!policies.some((entry) => entry.provider === "codex")) return null;
  if (!policies.some((entry) => entry.provider === "claude")) return null;

  return {
    schemaVersion: 1,
    revision: Number(value.revision),
    policies,
  };
}

function normalizePublicAccount(value: unknown): PublicAccount | null {
  if (!isRecord(value)) return null;
  if (!isAccountId(value.id) || !isProvider(value.provider)) return null;
  if (!accountMatchesProvider(value.id, value.provider)) return null;
  const label = boundedString(value.label);
  const checkedAt = nullableBoundedString(value.checkedAt);
  const resetAt = nullableBoundedString(value.resetAt);
  const heldUntil = value.heldUntil === undefined ? undefined : nullableBoundedString(value.heldUntil);
  if (!label || checkedAt === undefined || resetAt === undefined) return null;
  if (value.heldUntil !== undefined && heldUntil === undefined) return null;
  if (!isAccountState(value.state) || typeof value.identityVerified !== "boolean") {
    return null;
  }

  return {
    id: value.id,
    provider: value.provider,
    label,
    state: value.state,
    checkedAt,
    resetAt,
    identityVerified: value.identityVerified,
    ...(heldUntil !== undefined ? { heldUntil } : {}),
  };
}

function invalidResponse(): AccountClientError {
  return new AccountClientError(INVALID_RESPONSE_MESSAGE, "invalid_response");
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function requestUrl(options: AccountClientOptions, path: string): string {
  const resolved = resolveBridgeUrl(options.baseUrl, options.location);
  const baseUrl = resolved.replace(/\/+$/, "") || resolved;
  return `${baseUrl}${path}`;
}

function requestHeaders(
  options: AccountClientOptions,
  hasJsonBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = resolveDaemonToken(options.token);
  if (token) headers.Authorization = `Bearer ${token}`;
  if (hasJsonBody) headers["Content-Type"] = "application/json";
  return headers;
}

async function fetchAccountResponse(
  options: AccountClientOptions,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (options.signal?.aborted) throw abortReason(options.signal);
  const fetchImpl =
    options.fetchImpl ??
    (typeof globalThis.fetch === "function"
      ? globalThis.fetch.bind(globalThis)
      : undefined);
  if (!fetchImpl) {
    throw new AccountClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }

  try {
    return await fetchImpl(url, init);
  } catch (error) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (isAbortError(error)) throw error;
    throw new AccountClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
  }
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw invalidResponse();
  }
}

function requestFailure(status: number): AccountClientError {
  return new AccountClientError(
    `Account request failed (${status}). Try again.`,
    "request_failed",
    status,
  );
}

function requestInit(
  options: AccountClientOptions,
  method: "GET" | "PUT" | "POST",
  body?: string,
): RequestInit {
  return {
    method,
    headers: requestHeaders(options, body !== undefined),
    ...(body === undefined ? {} : { body }),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

export async function loadAccountServiceTruth(
  options: AccountClientOptions = {},
): Promise<AccountServiceTruth> {
  // Read on a timer by the account strip: given up when the Bridge does not answer.
  const deadline = readDeadline(PERIODIC_READ_TIMEOUT_MS, options.signal);
  let value: unknown;
  try {
    const timed = { ...options, signal: deadline.signal };
    const response = await fetchAccountResponse(timed, requestUrl(timed, "/accounts"), requestInit(timed, "GET"));
    if (!response.ok) throw requestFailure(response.status);
    value = await responseJson(response);
  } catch (error) {
    // The time limit is a Bridge that could not be reached, not the caller changing its mind.
    if (deadline.signal.aborted && !options.signal?.aborted) {
      throw new AccountClientError(CONNECTION_FAILED_MESSAGE, "connection_failed");
    }
    throw error;
  } finally {
    deadline.done();
  }
  if (!isRecord(value) || !Array.isArray(value.accounts)) throw invalidResponse();
  const policy = normalizePolicy(value.policy);
  if (!policy) throw invalidResponse();

  const accounts: PublicAccount[] = [];
  const seen = new Set<AccountId>();
  for (const candidate of value.accounts) {
    const account = normalizePublicAccount(candidate);
    if (!account || seen.has(account.id)) throw invalidResponse();
    seen.add(account.id);
    accounts.push(account);
  }
  const result: AccountServiceTruth = { policy, accounts };
  const launchAccounts: Partial<Record<AccountProvider, AccountId>> = {};
  if (value.launchAccounts !== undefined) {
    if (!isRecord(value.launchAccounts)) throw invalidResponse();
    for (const row of policy.policies) {
      const id = value.launchAccounts[row.provider];
      if (!isAccountId(id) || !seen.has(id) ||
          !(id === row.primary || (row.automaticFallback && row.fallbackOrder.includes(id)))) throw invalidResponse();
      launchAccounts[row.provider] = id;
    }
  }
  const singleLoginProviders: SingleLoginStatus[] = [];
  if (value.singleLoginProviders !== undefined) {
    if (!Array.isArray(value.singleLoginProviders)) throw invalidResponse();
    for (const entry of value.singleLoginProviders) {
      if (!isRecord(entry)) throw invalidResponse();
      const { provider, installed, authentication } = entry;
      if ((provider !== "opencode" && provider !== "grok" && provider !== "antigravity" && provider !== "muse") ||
          typeof installed !== "boolean" || singleLoginProviders.some((row) => row.provider === provider) ||
          (authentication !== "configured" && authentication !== "unknown" && authentication !== "missing")) {
        throw invalidResponse();
      }
      singleLoginProviders.push({ provider, installed, authentication });
    }
  }
  return {
    ...result,
    ...(value.launchAccounts ? { launchAccounts } : {}),
    ...(value.singleLoginProviders ? { singleLoginProviders } : {}),
  };
}

export async function saveAccountPolicy(
  options: AccountClientOptions & {
    readonly expectedRevision: number;
    readonly policy: AccountPolicyDocument;
  },
): Promise<SavedAccountPolicy> {
  const proposedPolicy = normalizePolicy(options.policy);
  if (!Number.isInteger(options.expectedRevision) || options.expectedRevision < 1) {
    throw invalidResponse();
  }
  if (!proposedPolicy) throw invalidResponse();

  const body = JSON.stringify({
    expectedRevision: options.expectedRevision,
    policy: proposedPolicy,
  });
  const response = await fetchAccountResponse(
    options,
    requestUrl(options, "/accounts/policy"),
    requestInit(options, "PUT", body),
  );

  await checkWrite(response);
  const value = await responseJson(response);
  if (!isRecord(value) || value.ok !== true || value.applies !== "next_turn") {
    throw invalidResponse();
  }
  const policy = normalizePolicy(value.policy);
  if (!policy) throw invalidResponse();
  return { policy, applies: "next_turn" };
}

async function checkWrite(response: Response): Promise<void> {
  if (!response.ok) {
    if (response.status === 409) {
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        value = undefined;
      }
      const currentPolicy = isRecord(value) ? normalizePolicy(value.policy) : null;
      if (currentPolicy) throw new AccountRevisionConflictError(currentPolicy);
    }
    throw requestFailure(response.status);
  }
}

async function postAction(action: AccountEdit["action"] | IdentityAction, body: object, options: AccountClientOptions) {
  const response = await fetchAccountResponse(
    options, requestUrl(options, "/accounts/" + action), requestInit(options, "POST", JSON.stringify(body)),
  );
  if (action === "remove" && response.status === 400) {
    const value = await responseJson(response);
    if (isRecord(value) && value.code === "account_in_use" && Array.isArray(value.profileIds) &&
        value.profileIds.every((id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))) {
      throw new AccountInUseError(value.profileIds);
    }
  }
  await checkWrite(response);
  const value = await responseJson(response);
  if (!isRecord(value) || value.ok !== true) throw invalidResponse();
  return value;
}

export async function editAccount(edit: AccountEdit, expectedRevision: number, options: AccountClientOptions = {}) {
  const fields = edit.action === "add" ? { provider: edit.provider, label: edit.label }
    : edit.action === "rename" ? { id: edit.id, label: edit.label } : { id: edit.id };
  const result = await postAction(edit.action, { ...fields, expectedRevision }, options);
  const policy = normalizePolicy(result.policy);
  if (!policy || policy.revision !== expectedRevision + 1 || !isAccountId(result.id) ||
      (edit.action === "add" ? !accountMatchesProvider(result.id, edit.provider) : result.id !== edit.id)) {
    throw invalidResponse();
  }
  return { policy, id: result.id };
}

export async function checkAccount(action: IdentityAction, id: AccountId, options: AccountClientOptions = {}) {
  const result = await postAction(action, { id }, options);
  const account = normalizePublicAccount(result.account);
  if (!account || account.id !== id) throw invalidResponse();
  return account;
}
