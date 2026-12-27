import type {
  AccountCapped,
  AccountMeter,
  ProfileQuota,
  UsageRoster,
  UsageWindow,
} from "../transport/usage";

export const PROVIDER_ORDER = [
  "claude",
  "codex",
  "grok",
  "antigravity",
  "opencode",
] as const;

/**
 * One account state, resolved once. The tile indicator and the expandable
 * strip both render from the model this module builds, so they cannot report
 * different providers, accounts, windows or states for the same account.
 *
 * `stale`, `error` and `login` are deliberately NOT collapsed together: the
 * three mean different things to a human deciding what to do next.
 */
export type AccountState =
  | "ok"
  | "near"
  | "capped"
  | "stale"
  | "error"
  | "login"
  | "unknown";

/** Back-compat alias — the class suffix on `.mc-usage-chip--<tone>`. */
export type ChipTone = AccountState;

/**
 * Every state carries a mark AND a word. The strip renders the WORD only
 * (a ✓ or ? glyph in front of an account name means nothing by itself);
 * the mark stays on the model for tooltips and tests.
 * Colour is decoration only: a chip read in greyscale, or by a screen reader,
 * still says which state it is in.
 */
const STATE_TEXT: Record<AccountState, { readonly mark: string; readonly label: string }> = {
  ok: { mark: "✓", label: "ok" },
  near: { mark: "▲", label: "near cap" },
  capped: { mark: "⊘", label: "capped" },
  stale: { mark: "◌", label: "stale" },
  error: { mark: "!", label: "error" },
  login: { mark: "⚿", label: "login required" },
  unknown: { mark: "?", label: "unknown" },
};

export function stateMark(state: AccountState): string {
  return STATE_TEXT[state].mark;
}

export function stateLabel(state: AccountState): string {
  return STATE_TEXT[state].label;
}

export type UsageWindowKey = "weekly" | "fiveHour";

/** What the roster actually said about one window — including "it said nothing". */
export interface AccountWindowModel {
  readonly key: UsageWindowKey;
  readonly label: string;
  /** False when the roster supplied no window. Absent is never 0%. */
  readonly present: boolean;
  readonly pctText: string;
  /** Human-readable time remaining, e.g. "6d 9h". Null when absent. */
  readonly resetText: string | null;
  /** Exact remaining time, e.g. "153h 54m". Null when absent. */
  readonly exactText: string | null;
  /** Exact reset timestamp as the roster gave it. Null when absent. */
  readonly resetAt: string | null;
  /** One full line for the expanded strip and for accessible details. */
  readonly detail: string;
}

export interface AccountChipModel {
  readonly accountId: string;
  readonly provider: string;
  readonly accountName: string;
  readonly state: AccountState;
  /** Back-compat alias of `state` (drives the chip class suffix). */
  readonly tone: ChipTone;
  readonly mark: string;
  readonly stateLabel: string;
  /** The compact one-line indicator. Tile and strip chip render this string. */
  readonly summary: string;
  readonly windows: readonly AccountWindowModel[];
  readonly weekly: AccountWindowModel;
  readonly fiveHour: AccountWindowModel;
  /** Windows the roster never supplied. Non-empty is why an ok account reads unknown. */
  readonly missingWindows: readonly UsageWindowKey[];
  /** Roster's own note / capped reason, if it gave one. */
  readonly reason: string | null;
  /** Set when the roster supplied no usage for this account at all. */
  readonly blindNote: string | null;
  /** Set on a stale account whose figures carry their own time: how long ago the provider last answered. */
  readonly ageNote: string | null;
  /**
   * The cap line, when the account is capped: what the PROVIDER said about the
   * reset, and the roster's own horizon labelled apart whenever the two are not
   * the same instant. Null when the account is not capped.
   */
  readonly cappedDetail: string | null;
  readonly detailLines: readonly string[];
  readonly title: string;
  readonly ariaLabel: string;
}

function providerRank(provider: string): number {
  const index = (PROVIDER_ORDER as readonly string[]).indexOf(provider);
  return index === -1 ? PROVIDER_ORDER.length : index;
}

export function sortAccounts(
  accounts: readonly AccountMeter[],
): AccountMeter[] {
  return accounts
    .map((account, index) => ({ account, index }))
    .sort((a, b) => {
      const byProvider = providerRank(a.account.provider) - providerRank(b.account.provider);
      if (byProvider !== 0) return byProvider;
      return a.index - b.index;
    })
    .map((row) => row.account);
}

/** How long ago, in the largest unit that fits: "12 min", "3 h", "2 d". */
export function formatAge(ageMs: number): string {
  const min = Math.max(0, Math.floor(ageMs / 60_000));
  if (min < 60) return `${min} min`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

/**
 * How old the roster's figures were when the Bridge answered, by the Bridge's
 * own clock on both ends, so a wrong clock on this device cannot hide it. Null
 * when the roster does not say.
 */
export function rosterAgeMs(roster: Pick<UsageRoster, "at" | "refreshedAt">): number | null {
  const age = Date.parse(roster.at) - Date.parse(roster.refreshedAt);
  return Number.isFinite(age) ? Math.max(0, age) : null;
}

/** Exact remaining time — hours never roll up into days. Used in details. */
export function formatResetIn(resetAt: string, nowMs: number): string {
  const end = Date.parse(resetAt);
  if (!Number.isFinite(end)) return "—";
  const min = Math.max(0, Math.floor((end - nowMs) / 60_000));
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  return `${hours}h ${min % 60}m`;
}

/**
 * Routine display. A real captured value was `153h 54m`, which nobody reads as
 * "a bit over six days" — this renders it `6d 9h`. The exact value stays in
 * `formatResetIn` and is carried in the window detail.
 */
export function formatResetShort(resetAt: string, nowMs: number): string {
  const end = Date.parse(resetAt);
  if (!Number.isFinite(end)) return "—";
  const min = Math.max(0, Math.floor((end - nowMs) / 60_000));
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ${min % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function formatPct(pct: number): string {
  if (!Number.isFinite(pct)) return "—";
  return `${Math.round(pct * 10) / 10}%`;
}

function profileNearCap(
  accountId: string,
  profiles: readonly ProfileQuota[],
): boolean {
  return profiles.some((profile) => profile.accountId === accountId && profile.nearCap);
}

/**
 * The windows the roster never supplied for this account. The reason this
 * matters, seen live: `GET /usage` reported `status: ok, weekly 30,
 * fiveHour null` while the provider refused every turn with
 * `usage_limit_exceeded`. A window nobody reported is not evidence of
 * headroom, so it cannot be summarised away as healthy.
 */
export function missingWindows(account: AccountMeter): readonly UsageWindowKey[] {
  const missing: UsageWindowKey[] = [];
  if (!account.weekly) missing.push("weekly");
  if (!account.fiveHour) missing.push("fiveHour");
  return missing;
}

export function accountState(
  account: AccountMeter,
  profiles: readonly ProfileQuota[] = [],
): AccountState {
  if (account.status === "unknown") return "unknown";
  if (account.capped) return "capped";
  if (account.status === "needs_login") return "login";
  if (account.status === "error") return "error";
  if (account.status === "stale") return "stale";
  const weekly = account.weekly?.pct;
  if (typeof weekly === "number" && Number.isFinite(weekly) && weekly >= 90) return "near";
  if (profileNearCap(account.accountId, profiles)) return "near";
  // Last, so every stronger state above still wins: only an account that would
  // otherwise read healthy is pulled to unknown by a window it never reported.
  if (missingWindows(account).length > 0) return "unknown";
  return "ok";
}

/** Back-compat name for {@link accountState}. */
export const accountChipTone = accountState;

/**
 * Chip name: the provider word in front of the account label, so "Personal"
 * on the Claude account and "Personal" on the Codex account (the Bridge's
 * KNOWN_ACCOUNTS labels) read as two different meters. A label that already
 * names its provider ("Codex Work 1") is left alone.
 */
export function accountDisplayName(account: Pick<AccountMeter, "provider" | "label">): string {
  const provider = account.provider.trim();
  const label = account.label.trim();
  if (!provider) return label;
  const providerName = provider.charAt(0).toUpperCase() + provider.slice(1);
  if (label.toLowerCase().includes(provider.toLowerCase())) return label;
  return label ? `${providerName} ${label}` : providerName;
}

const WINDOW_LABEL: Record<UsageWindowKey, string> = {
  weekly: "weekly",
  fiveHour: "5h",
};

/**
 * Absent is absent. A window the roster did not supply reads "not reported" —
 * never 0%, and never a number this UI invented. The reason, seen live:
 * `GET /usage` has reported `status: ok` with an empty `fiveHour`
 * while the provider was refusing every turn, so a missing short window is
 * not evidence of headroom.
 */
function windowModel(
  key: UsageWindowKey,
  window: UsageWindow | null,
  nowMs: number,
): AccountWindowModel {
  const label = WINDOW_LABEL[key];
  if (!window) {
    return {
      key,
      label,
      present: false,
      pctText: "not reported",
      resetText: null,
      exactText: null,
      resetAt: null,
      detail: `${label} · not reported`,
    };
  }
  const pctText = formatPct(window.pct);
  const resetText = formatResetShort(window.resetAt, nowMs);
  const exactText = formatResetIn(window.resetAt, nowMs);
  return {
    key,
    label,
    present: true,
    pctText,
    resetText,
    exactText,
    resetAt: window.resetAt,
    detail: `${label} · ${pctText} · resets in ${resetText} (exact ${exactText}, ${window.resetAt})`,
  };
}

/**
 * The compact indicator. The state word sits right after the account name so
 * that a narrow tile which has to ellipsis the chip still shows which state it
 * is in; the percentage trails it.
 */
function summaryText(
  displayName: string,
  state: AccountState,
  weekly: AccountWindowModel,
  blind: boolean,
): string {
  const parts = [displayName];
  if (state !== "ok") parts.push(STATE_TEXT[state].label);
  if (!blind) {
    // A blind account is one the roster cannot see at all: never quote a
    // number beside it, even if some stale window survived on the record.
    // An account that reported *some* window is not blind — the number it did
    // give is real and gets shown, next to the honest state word.
    parts.push(weekly.present ? `${weekly.label} ${weekly.pctText}` : `${weekly.label} not reported`);
  }
  return parts.join(" · ");
}

/**
 * The cap line. `capped.until` is the ROSTER's horizon and is
 * only sometimes the provider's word, so this reads the provenance the Bridge
 * carried onto the meter and renders one of three shapes. It derives NOTHING
 * itself — no text parsing, no comparing timestamps against the clock to guess
 * where a value came from. Same meanings as the Bridge's `cappedProfileReason`,
 * shortened for a chip:
 *
 * - provider instant, and the hold ends on it → `capped until <iso> (provider reset)`
 * - provider instant that DIVERGES from the hold (a lapsed `resetAt` beside the
 *   standing default) → the instant is named as the provider's reset, never as
 *   the live expiry, and the horizon is shown beside it
 * - wording only → quote it, horizon beside it
 * - nothing from the provider → say so, horizon beside it
 *
 * An invented `until` is therefore never presented as the provider's reset.
 */
export function cappedDetailLine(capped: AccountCapped): string {
  const providerInstant =
    capped.resetAt ?? (capped.untilFromProvider === true ? capped.until : null);
  if (providerInstant !== null && providerInstant === capped.until) {
    return `capped until ${capped.until} (provider reset)`;
  }
  const head =
    providerInstant !== null
      ? `provider reset ${providerInstant}`
      : capped.statedReset
        ? `provider said "${capped.statedReset}"`
        : "provider gave no reset time";
  return `capped · ${head} · held until ${capped.until}`;
}

function accountReason(account: AccountMeter): string | null {
  return account.capped?.reason ?? account.note ?? null;
}

const BLIND_NOTE = "the roster has no usage data for this account";

/** True when the roster saw nothing at all — no window on the record is trustworthy. */
function isBlind(account: AccountMeter): boolean {
  return account.status === "unknown" || account.source === "none";
}

/**
 * Why this account cannot be read as healthy — the whole account was invisible,
 * or a named window was never supplied. Only ever says what is true: an account
 * that reported one window does not have "no usage data".
 */
function blindNoteFor(state: AccountState, account: AccountMeter): string | null {
  if (isBlind(account)) return BLIND_NOTE;
  if (state !== "unknown") return null;
  const missing = missingWindows(account).map((key) => WINDOW_LABEL[key]);
  if (!missing.length) return null;
  const list = missing.join(" or ");
  return `the roster did not report the ${list} window${missing.length > 1 ? "s" : ""}`;
}

/**
 * A stale account shows the figures of its last good answer, which can be days
 * old after a restart with no network. Say how old, when the Bridge said when.
 * `answeredAtMs` is the Bridge's own time of the answer, so the age is measured
 * on one clock.
 */
export function staleAgeMs(account: AccountMeter, answeredAtMs: number): number | null {
  if (account.status !== "stale" || !account.readAt) return null;
  const readMs = Date.parse(account.readAt);
  if (!Number.isFinite(readMs) || !Number.isFinite(answeredAtMs)) return null;
  return Math.max(0, answeredAtMs - readMs);
}

function buildDetailLines(
  displayName: string,
  state: AccountState,
  account: AccountMeter,
  windows: readonly AccountWindowModel[],
  ageNote: string | null,
): string[] {
  const lines = [`${displayName} · ${STATE_TEXT[state].label}`];
  for (const window of windows) lines.push(window.detail);
  const reason = accountReason(account);
  if (reason) lines.push(reason);
  if (ageNote) lines.push(ageNote);
  if (account.capped) lines.push(cappedDetailLine(account.capped));
  const blind = blindNoteFor(state, account);
  if (blind) lines.push(blind);
  return lines;
}

export function accountChipModel(
  account: AccountMeter,
  profiles: readonly ProfileQuota[],
  nowMs: number,
  /** The roster's `at`. Defaults to `nowMs` for a caller that has only a meter. */
  answeredAtMs: number = nowMs,
): AccountChipModel {
  const state = accountState(account, profiles);
  const displayName = accountDisplayName(account);
  const weekly = windowModel("weekly", account.weekly, nowMs);
  const fiveHour = windowModel("fiveHour", account.fiveHour, nowMs);
  const windows: readonly AccountWindowModel[] = [weekly, fiveHour];
  const reason = accountReason(account);
  const age = staleAgeMs(account, answeredAtMs);
  const ageNote = age === null ? null : `figures last read ${formatAge(age)} ago`;
  const lines = buildDetailLines(displayName, state, account, windows, ageNote);
  return {
    accountId: account.accountId,
    provider: account.provider,
    accountName: displayName,
    state,
    tone: state,
    mark: STATE_TEXT[state].mark,
    stateLabel: STATE_TEXT[state].label,
    summary: summaryText(displayName, state, weekly, isBlind(account)),
    windows,
    weekly,
    fiveHour,
    missingWindows: missingWindows(account),
    reason,
    blindNote: blindNoteFor(state, account),
    ageNote,
    cappedDetail: account.capped ? cappedDetailLine(account.capped) : null,
    detailLines: lines,
    title: reason
      ? `${displayName} · ${STATE_TEXT[state].label} · ${reason}`
      : `${displayName} · ${STATE_TEXT[state].label}`,
    ariaLabel: lines.join(". "),
  };
}

export function tileAccountForProfile(
  roster: UsageRoster,
  profileId: string | null | undefined,
  nowMs: number,
): AccountChipModel | null {
  if (!profileId) return null;
  const quota = roster.profiles.find((profile) => profile.profileId === profileId);
  if (!quota?.accountId) return null;
  const account = roster.accounts.find((row) => row.accountId === quota.accountId);
  if (!account) return null;
  return accountChipModel(account, roster.profiles, nowMs, Date.parse(roster.at));
}
