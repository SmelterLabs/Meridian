/**
 * Types for `seat-launch.js` (hand-written; the module is plain JavaScript so
 * the Bridge's tsc and Vite import it with no build step). Keep every export
 * here in step with the `.js` file: `shared/seat-launch.test.ts` checks that
 * the two list the same exports.
 */

export declare const ACCOUNT_HARNESSES: readonly string[];
export declare const FAST_CAPABLE_HARNESSES: readonly string[];

/** What each side supplies from its own copy of the shared tables. */
export interface SeatLaunchRules {
  /** May a seat open on this (trimmed, lower-cased) harness? */
  isOpenableHarness(harness: string): boolean;
  /** The legacy-model upgrade (`shared/models.json`); returns the model unchanged when current. */
  normalizeModel(harness: string | null | undefined, model: string): string;
  /** The harness's default effort (`shared/coding-model-policy.json`), if any. */
  defaultEffort(harness: string): string | undefined;
}

export interface SeatLaunchProfile {
  id: string;
  label?: string;
  harness: string;
  model: string;
  standby?: boolean;
  rank?: number;
  effort?: string | null;
}

export interface SeatLaunchWorker {
  id?: string;
  folder?: string | null;
  harness?: string | null;
  model?: string | null;
  lastProfileId?: string | null;
  [extra: string]: unknown;
}

export interface ProfileLaunchPolicy {
  profileOrder?: readonly string[] | null;
  profile_order?: readonly string[] | null;
  profileStandby?: readonly string[] | null;
  profile_standby?: readonly string[] | null;
}

export interface WorkerLaunchSpec {
  harness: string;
  model?: string;
  profileId?: string;
}

export interface SeatLaunchSpec {
  harness: string;
  model?: string;
  effort?: string;
  profileId?: string;
}

export interface SeatLaunchAccount {
  id: string;
  label?: string;
  provider: string;
}

export interface SeatLaunchAccountPolicy {
  readonly enabled: boolean;
  readonly policies: readonly { readonly provider: string; readonly primary: string }[];
}

export type AccountChoiceSource =
  | "seat-choice"
  | "account-policy"
  | "harness-default"
  | "first-account"
  | "remembered-unloaded"
  | "default-unloaded";

/** `seat-launch-prefs.json`: per-seat picks keyed by normSeatFolder, the fast lane per harness. */
export interface SeatLaunchPrefs {
  seats?: Readonly<Record<string, { readonly accountId?: string | null } | undefined>>;
  fast?: Readonly<Record<string, boolean | undefined>>;
}

export interface SeatOpenOverrides {
  profileId?: string | null;
  model?: string | null;
  effort?: string | null;
  accountId?: string | null;
  fast?: boolean | null;
}

export interface SeatOpenInput {
  worker: SeatLaunchWorker;
  policy?: ProfileLaunchPolicy | null;
  profiles: readonly SeatLaunchProfile[];
  accounts: readonly SeatLaunchAccount[] | undefined;
  accountPolicy?: SeatLaunchAccountPolicy | null;
  prefs?: SeatLaunchPrefs | null;
  overrides?: SeatOpenOverrides;
}

export interface SeatOpenIdentity {
  harness: string;
  model?: string;
  effort?: string;
  profileId?: string;
  accountId: string | null;
  accountSource: AccountChoiceSource | "override" | null;
  fast: boolean;
}

export declare function normSeatFolder(path: string | null | undefined): string;
export declare function hasAuthoritativeProjectPolicy(policy: ProfileLaunchPolicy | null | undefined): boolean;
export declare function orderedProfilesForLaunch<P extends SeatLaunchProfile>(
  profiles: readonly P[],
  policy?: ProfileLaunchPolicy | null,
): P[];
export declare function firstRankedNonStandbyProfile<P extends SeatLaunchProfile>(
  profiles: readonly P[],
  policy: ProfileLaunchPolicy | null | undefined,
  rules: SeatLaunchRules,
): P | undefined;
export declare function resolveWorkerLaunch(
  worker: SeatLaunchWorker,
  profiles: readonly SeatLaunchProfile[],
  policy: ProfileLaunchPolicy | null | undefined,
  rules: SeatLaunchRules,
): WorkerLaunchSpec | null;
export declare function defaultWorkerProfile<P extends SeatLaunchProfile>(
  profiles: readonly P[],
  harness: string | null | undefined,
): P | null;
export declare function resolveSeatLaunch(
  worker: SeatLaunchWorker,
  policy: ProfileLaunchPolicy | null | undefined,
  profiles: readonly SeatLaunchProfile[],
  rules: SeatLaunchRules,
): SeatLaunchSpec | null;
export declare function harnessHasAccounts(harness: string | null | undefined): boolean;
export declare function accountsForHarness<A extends SeatLaunchAccount>(
  accounts: readonly A[] | undefined,
  harness: string | null | undefined,
): A[];
export declare function defaultAccountId(harness: string): string;
export declare function policyPrimaryFor(
  accountPolicy: SeatLaunchAccountPolicy | null | undefined,
  harness: string | null | undefined,
): string | null;
export declare function resolveAccountIdWithSource(
  accounts: readonly SeatLaunchAccount[] | undefined,
  harness: string | null | undefined,
  storedId: string | null | undefined,
  policyPrimary: string | null | undefined,
): { id: string | null; source: AccountChoiceSource | null };
export declare function isFastCapableHarness(harness: string): boolean;
export declare function seatAccountChoice(prefs: SeatLaunchPrefs | null | undefined, folder: string): string | null;
export declare function fastLaneFor(prefs: SeatLaunchPrefs | null | undefined, harness: string): boolean;
export declare function resolveSeatOpen(input: SeatOpenInput, rules: SeatLaunchRules): SeatOpenIdentity | null;
