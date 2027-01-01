import { NO_ACCOUNT_LEFT } from "../../../../shared/review-recommendation.js";
import { ChatBackendError } from "./acp.js";

/**
 * Whether a failed request belongs to the ACCOUNT it ran on, and which kind. This is the one place that
 * decides it, for chats, tasks, plan steps, reviewers, the quick planner and automation: an account failure
 * moves the same piece of work to the next account, so a wrong "yes" burns through accounts and a wrong
 * "no" leaves work stopped on an account that cannot serve it.
 *
 * - `usage_limit`: the plan's allowance is used up until it resets.
 * - `payment`: the subscription ended, or a payment was refused.
 * - `signed_out`: signed out, or the login expired and the CLI could not renew it.
 *
 * Not an account failure, whatever the words: an overloaded or failing server, a network error, a CLI that
 * is missing, a passing rate limit (HTTP 429 with nothing said about the plan), a context window that is
 * full, or a model that declines a request. Another account would meet the same thing.
 */
export type AccountFailureKind = "usage_limit" | "payment" | "signed_out";

export interface AccountFailure {
  kind: AccountFailureKind;
  /** When the provider said the account can be used again, as an ISO time; null when it did not say. */
  resetAt: string | null;
  /** What the CLI said, as shown to the person. */
  said: string;
}

/** What a CLI says about a failed request beside its sentence: Claude's `api_error_*` result fields, and
 *  Codex's `codexErrorInfo` (as `code`). */
export interface CliErrorDetail {
  status?: number | undefined;
  code?: string | undefined;
  type?: string | undefined;
}

/** How long an account is left alone after a failure whose end the provider did not state. After it the
 *  account is tried again by the next real request; no request is ever made only to find out. */
export const ACCOUNT_RETRY_AFTER_MS: Record<AccountFailureKind, number> = {
  usage_limit: 60 * 60_000,
  payment: 6 * 60 * 60_000,
  signed_out: 60 * 60_000,
};

/** How each kind is said in a notice, after the account's name. */
export const ACCOUNT_FAILURE_WORDS: Record<AccountFailureKind, string> = {
  usage_limit: "reached its usage limit",
  payment: "was refused: its subscription has ended or a payment did not go through",
  signed_out: "is signed out or its login has expired",
};

/** The start of the one message said when no account is left. Automation and the reviewer fallback read it. */
export { NO_ACCOUNT_LEFT };

const SERVER_SIDE = /\boverloaded|\b(?:500|502|503|504|529)\b|internal server error|bad gateway|service unavailable|gateway time-?out/i;

const USAGE_LIMIT =
  /you(?:'ve| have) (?:hit|reached) your\b[^.\n]{0,80}\blimit\b|\b(?:usage|credit|spending|weekly|daily|session|5[\s-]?hour)[\s-]+limit(?:\s+reached|\s+exceeded)?\b|\bout of credits\b|\binsufficient[\s-]+credits\b|\bout of (?:extra )?usage\b/i;
const PAYMENT =
  /can't use your claude subscription|\bplan has ended\b|\bpayment is past due\b|\bsubscription (?:has |is |was )?(?:expired|ended|lapsed|inactive|cancell?ed|not active)\b|\bcredit balance is too low\b|\bpayment required\b|\binsufficient_quota\b|check your plan and billing details|\b(?:account|workspace|organization) (?:has been |is |was )?(?:deactivated|suspended)\b/i;
const SIGNED_OUT =
  /\bplease run \/login\b|\binvalid api key\b|\boauth token (?:has )?(?:expired|been revoked|revoked)\b|\bnot logged in\b|\brefresh token (?:has |was |is )?(?:expired|revoked|invalid|already used|been used)\b|\brefresh_token_reused\b|\btoken_expired\b|\blog out and sign in again\b|\bsign in again\b|\b401 unauthorized\b|\binvalid authentication credentials\b|\bauthentication_error\b/i;

/** A whole reply that is nothing but the CLI's own account sentence. Anchored at the start, so a model
 *  that talks about limits or billing further in is never read as one. Bare "Please run /login" is left out
 *  because a model answering a login question can start with those words; for CLIs that mark synthetic
 *  frames (Claude), callers pass `{ requireSynthetic: true }` so only CLI-emitted error frames match. */
const SOLE_REPLY =
  /^(?:you(?:'ve| have) (?:hit|reached) your\b[^.\n]{0,80}\blimit\b|claude code can't use your claude subscription\b|(?:claude )?usage limit reached\b|credit balance is too low\b|(?:invalid api key|oauth token (?:has )?(?:expired|been revoked|revoked)|not logged in)\b[^\n]{0,80}\/login\b)/i;
const MAX_SOLE_REPLY_CHARS = 600;

export type ReplyCandidate = string | { text: string; synthetic?: boolean | undefined };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function plain(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

/** The reset time a provider's sentence states, when it states one in a form read here: "resets Dec 19,
 *  1pm (UTC)", "resets 3:30pm", "try again in 2 hours 5 minutes", or a trailing "|<unix seconds>". A time
 *  without a zone is the computer's own. Anything else is no time at all, never a guess. */
export function parseAccountResetTime(said: string, now: Date = new Date()): string | null {
  const text = plain(said);
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) return laterThan(new Date(Number(epoch[1]) * 1000), now);
  const span = /\b(?:try again|resets?|available again) in((?:\s*\d+\s*(?:days?|hours?|hrs?|minutes?|mins?))+)/i.exec(text);
  if (span) {
    let ms = 0;
    for (const [, count, unit] of span[1]!.matchAll(/(\d+)\s*(d|h|m)/gi)) {
      ms += Number(count) * (unit!.toLowerCase() === "d" ? 86_400_000 : unit!.toLowerCase() === "h" ? 3_600_000 : 60_000);
    }
    return ms > 0 ? new Date(now.getTime() + ms).toISOString() : null;
  }
  const clock = /\b(?:resets?|try again)(?: at| on)?\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(?(utc|gmt)\)?)?/i.exec(text);
  if (!clock) return null;
  const [, monthName, dayText, hourText, minuteText, half, zone] = clock;
  const hour = (Number(hourText) % 12) + (half!.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  if (Number(hourText) < 1 || Number(hourText) > 12 || minute > 59) return null;
  const utc = Boolean(zone);
  const at = (year: number, month: number, day: number) =>
    utc ? new Date(Date.UTC(year, month, day, hour, minute)) : new Date(year, month, day, hour, minute);
  const year = utc ? now.getUTCFullYear() : now.getFullYear();
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase());
    if (month < 0) return null;
    let when = at(year, month, Number(dayText));
    // A date that has passed this year is next year's: a limit said in December to reset in January.
    if (when.getTime() <= now.getTime()) when = at(year + 1, month, Number(dayText));
    return laterThan(when, now);
  }
  const month = utc ? now.getUTCMonth() : now.getMonth();
  const day = utc ? now.getUTCDate() : now.getDate();
  let when = at(year, month, day);
  if (when.getTime() <= now.getTime()) when = at(year, month, day + 1);
  return laterThan(when, now);
}

function laterThan(when: Date, now: Date): string | null {
  return Number.isFinite(when.getTime()) && when.getTime() > now.getTime() ? when.toISOString() : null;
}

function kindOf(said: string, detail: CliErrorDetail | undefined): AccountFailureKind | null {
  const text = plain(said);
  const code = detail?.code ?? "";
  const type = detail?.type ?? "";
  const status = detail?.status;
  // The CLI's own classification comes first: it is what the provider answered, not a sentence to guess from.
  if (/^usageLimitExceeded$/i.test(code)) return "usage_limit";
  if (/^unauthorized$/i.test(code)) return "signed_out";
  if (/oauth_(?:org_)?not_allowed/i.test(code) || type === "billing_error" || status === 402) return "payment";
  if (type === "authentication_error" || status === 401) return "signed_out";
  // A server that is failing or overloaded says nothing about the account, whatever else its message holds.
  if ((status !== undefined && status >= 500) || type === "overloaded_error" || type === "api_error" ||
      /^(?:serverOverloaded|internalServerError|httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|sandboxError|contextWindowExceeded)$/i.test(code)) return null;
  if (SERVER_SIDE.test(text)) return null;
  if (PAYMENT.test(text)) return "payment";
  if (SIGNED_OUT.test(text)) return "signed_out";
  if (USAGE_LIMIT.test(text)) return "usage_limit";
  return null;
}

/** Classifies what a CLI said when a request failed (its error sentence, never a model's reply). */
export function classifyAccountFailure(
  said: string | null | undefined, detail?: CliErrorDetail, now: Date = new Date(),
): AccountFailure | null {
  const text = (said ?? "").trim();
  if (!text && !detail) return null;
  const kind = kindOf(text, detail);
  if (!kind) return null;
  return { kind, resetAt: kind === "usage_limit" ? parseAccountResetTime(text, now) : null, said: text };
}

/** A CLI that answers an account failure as an ordinary reply: the turn "finished" and its only reply is
 *  the account sentence. `replies` are the turn's replies, whole. When `requireSynthetic` is true (for CLIs
 *  like Claude that mark their own error frames as synthetic / API-error messages), an ordinary model reply
 *  is never classified on wording alone. */
export function classifyAccountReply(
  replies: readonly ReplyCandidate[],
  optsOrNow: Date | { requireSynthetic?: boolean | undefined; now?: Date | undefined } = new Date(),
): AccountFailure | null {
  if (replies.length !== 1) return null;
  const now = optsOrNow instanceof Date ? optsOrNow : (optsOrNow.now ?? new Date());
  const requireSynthetic = optsOrNow instanceof Date ? false : Boolean(optsOrNow.requireSynthetic);
  const entry = replies[0]!;
  const raw = typeof entry === "string" ? entry : entry.text;
  const synthetic = typeof entry === "string" ? false : Boolean(entry.synthetic);
  if (requireSynthetic && !synthetic) return null;
  const reply = plain(raw.trim());
  if (!reply || reply.length > MAX_SOLE_REPLY_CHARS) return null;
  if (!synthetic && !SOLE_REPLY.test(reply)) return null;
  return classifyAccountFailure(reply, undefined, now);
}

/** The account failure an error from a CLI driver carries, if it is one. */
export function accountFailureOfError(error: unknown, now: Date = new Date()): AccountFailure | null {
  if (error instanceof ChatBackendError) return classifyAccountFailure(error.said, error.detail, now);
  return null;
}

/** Whether a saved failure sentence (a review's error, a turn's reason) is an account's: either what a CLI
 *  said, or Meridian's own message that no account was left. */
export function isAccountFailureText(said: string | null | undefined): boolean {
  if (!said || !said.trim()) return false;
  return said.includes(NO_ACCOUNT_LEFT) || classifyAccountFailure(said) !== null;
}
