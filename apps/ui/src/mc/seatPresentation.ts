import { isOpenableChatHarness } from "../settings/harnessTypes";
import type { AccountOption } from "./accountChoice";
import { harnessDisplayName } from "../settings/harnessDisplayName";
import { modelDisplayName, profileDisplayLabel } from "./modelDisplayName";
import { normPath, normalizePersistedSeatModel } from "./projectModel";
import type { RailProfile } from "./railLabel";
import { type RegisteredSeatIdentity, type TerminalKind, parseSeatIntent } from "./registeredSeat";
import { harnessLaunchSpec } from "./launchDefaults";
import { seatChoiceStorageKey } from "./accountChoice";
import { FAST_CAPABLE_HARNESSES, fastModeStorageKey } from "./fastMode";
import { HttpTransportError, TransportUnavailableError } from "../transport/types";
import {
  firstRankedNonStandbyProfile as sharedFirstRankedNonStandbyProfile,
  hasAuthoritativeProjectPolicy as sharedHasAuthoritativeProjectPolicy,
  orderedProfilesForLaunch as sharedOrderedProfilesForLaunch,
  policyPrimaryFor as sharedPolicyPrimaryFor,
  normSeatFolder,
  resolveSeatOpen,
  resolveWorkerLaunch as sharedResolveWorkerLaunch,
  type ProfileLaunchPolicy as SharedProfileLaunchPolicy,
  type SeatLaunchPrefs,
  type SeatLaunchRules,
  type SeatLaunchWorker,
  type SeatOpenIdentity,
  type WorkerLaunchSpec as SharedWorkerLaunchSpec,
} from "../../../../shared/seat-launch.js";

const WAS_SUFFIX = / \(was .+\)$/;

export type SeatPresentation = {
  readonly label: string;
  readonly harness: string | null;
  readonly model: string | null;
  readonly badge: string;
  readonly title: string;
};

/** The identity a mounted tile reports for a registered seat. */
export type SeatTileSnapshot = {
  readonly profileId?: string | null;
  readonly harness?: string | null;
  readonly model?: string | null;
};

export type SeatIdentityFact = {
  readonly profileId: string | null;
  readonly harness: string | null;
  readonly model: string | null;
  readonly label: string;
};

export type SeatIdentity = {
  readonly profileId: string | null;
  readonly label: string;
  readonly harness: string;
  readonly model: string;
  readonly name: string;
  readonly configured: SeatIdentityFact;
  readonly lastRan: { readonly profileId: string | null };
  readonly shown: SeatIdentityFact;
};

export type SeatPresentationSeat = {
  number?: number | null;
  label?: string | null;
  id: string;
  lastProfileId?: string | null;
  folder?: string | null;
  /** Registry row: what this seat is configured as, not lastProfileId. */
  harness?: string | null;
  model?: string | null;
  /** Designated reviewer role from seat eligibility, when this seat holds one. */
  reviewer?: "primary" | "backup" | null;
  tile?: SeatTileSnapshot | null;
};

/** An open tile's harness/model — last-resort display only. */
export type SeatPresentationTile = SeatTileSnapshot;

export type SeatPresentationCtx = {
  profiles?: RailProfile[];
  /** Last-resort display when the registry row has no configured identity. */
  tile?: SeatPresentationTile | null;
};

/** One provider row of the GET /accounts policy, reduced to what launches need. */
export type AccountPolicyRow = {
  readonly provider: string;
  readonly primary: string;
  readonly fallbackOrder: readonly string[];
  readonly automaticFallback: boolean;
};

/** The rail Accounts dialog's policy, cached where the accounts list lives. */
export type AccountPolicyLite = {
  readonly enabled: boolean;
  readonly policies: readonly AccountPolicyRow[];
};

export type SeatRosterSnapshot = {
  workers: SeatPresentationSeat[];
  profiles: RailProfile[];
  /** GET /accounts rows the Account pickers and tile titles read. */
  accounts?: AccountOption[];
  /** GET /accounts policy: the per-provider primary launches resolve under. */
  accountPolicy?: AccountPolicyLite | null;
  railRows?: SeatRosterRailRow[];
  ptySessions?: PtySessionLite[];
};

/** Rail row fields the retirement guard needs. */
export type SeatRosterRailRow = {
  id?: string;
  folder?: string | null;
  status?: string | null;
};

/** A daemon PTY session. `pty_list_sessions` is process-global. */
export type PtySessionLite = {
  id?: string | null;
  folder?: string | null;
  alive?: boolean;
  generation?: string | null;
  registeredSeat?: RegisteredSeatIdentity | null;
  terminalKind?: TerminalKind | null;
  harness?: string | null;
  model?: string | null;
};

let cachedRoster: SeatRosterSnapshot = {
  workers: [],
  profiles: [],
  accounts: [],
  accountPolicy: null,
  railRows: [],
  ptySessions: [],
};
const rosterListeners = new Set<() => void>();

export function sameShallowRecords<T extends object>(
  left: readonly T[],
  right: readonly T[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((record, index) => {
    const other = right[index];
    const keys = new Set([...Object.keys(record), ...Object.keys(other)]);
    return [...keys].every((key) =>
      Object.is(
        (record as Record<string, unknown>)[key],
        (other as Record<string, unknown>)[key],
      ),
    );
  });
}

function samePtySessions(
  left: readonly PtySessionLite[],
  right: readonly PtySessionLite[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((l, index) => {
    const r = right[index];
    if (
      l.id !== r.id ||
      l.folder !== r.folder ||
      l.alive !== r.alive ||
      l.generation !== r.generation ||
      l.terminalKind !== r.terminalKind ||
      l.harness !== r.harness ||
      l.model !== r.model
    ) {
      return false;
    }
    const lReg = l.registeredSeat;
    const rReg = r.registeredSeat;
    if ((lReg == null) !== (rReg == null)) return false;
    if (lReg && rReg) {
      if (lReg.projectFolder !== rReg.projectFolder || lReg.seatId !== rReg.seatId) {
        return false;
      }
    }
    return true;
  });
}

function sameRosterSnapshot(
  left: SeatRosterSnapshot,
  right: SeatRosterSnapshot,
): boolean {
  const leftPolicy = left.accountPolicy;
  const rightPolicy = right.accountPolicy;
  return (
    sameShallowRecords(left.workers, right.workers) &&
    sameShallowRecords(left.profiles, right.profiles) &&
    sameShallowRecords(left.accounts ?? [], right.accounts ?? []) &&
    (leftPolicy?.enabled === rightPolicy?.enabled) &&
    sameShallowRecords(leftPolicy?.policies ?? [], rightPolicy?.policies ?? []) &&
    sameShallowRecords(left.railRows ?? [], right.railRows ?? []) &&
    samePtySessions(left.ptySessions ?? [], right.ptySessions ?? [])
  );
}

/**
 * 86aknm385 — normalize a roster seat's persisted model on ingress. A row
 * carrying the legacy Grok 4.6 id resolves to Grok 4.7 here, so the picker,
 * roster, tile and launch projections all read one identity and agree
 * across reload.
 */
function normalizeRosterSeat(
  seat: SeatPresentationSeat,
): SeatPresentationSeat {
  const model =
    seat.model === undefined || seat.model === null
      ? seat.model
      : normalizePersistedSeatModel(seat.harness, seat.model);
  return model === seat.model ? seat : { ...seat, model: model ?? null };
}

export function publishSeatRoster(next: SeatRosterSnapshot): void {
  // Empty arrays are authoritative data and clear the cache. An omitted
  // accounts field means the read failed or never ran, so the last known
  // list stands; the rail likewise never stores a profiles read it failed
  // to fetch, so a profiles array here is always a real answer.
  const profiles = next.profiles;
  const accounts = next.accounts === undefined ? cachedRoster.accounts ?? [] : next.accounts;
  const accountPolicy = next.accountPolicy ?? cachedRoster.accountPolicy ?? null;
  const nextRoster: SeatRosterSnapshot = {
    workers: next.workers.map(normalizeRosterSeat),
    profiles,
    accounts,
    accountPolicy,
    railRows: next.railRows ?? [],
    ptySessions: next.ptySessions ?? [],
  };
  if (sameRosterSnapshot(cachedRoster, nextRoster)) return;
  cachedRoster = nextRoster;
  for (const listener of [...rosterListeners]) listener();
}

export function getCachedSeatRoster(): SeatRosterSnapshot {
  return cachedRoster;
}

export function subscribeSeatRoster(listener: () => void): () => void {
  rosterListeners.add(listener);
  return () => {
    rosterListeners.delete(listener);
  };
}

export function resetSeatRosterForTesting(): void {
  cachedRoster = {
    workers: [],
    profiles: [],
    railRows: [],
    ptySessions: [],
    accountPolicy: null,
  };
  rosterListeners.clear();
}

/**
 * The provider's policy primary from the cached roster policy — null until the
 * policy has loaded (or the maintainer has switched routing off in the dialog).
 */
export function policyPrimaryFor(harness: string | null | undefined): string | null {
  return sharedPolicyPrimaryFor(getCachedSeatRoster().accountPolicy, harness);
}

export function stripWasSuffix(label: string): string {
  return label.replace(WAS_SUFFIX, "");
}

export function seatForFolder(
  folder: string,
  workers: readonly SeatPresentationSeat[] = getCachedSeatRoster().workers,
): SeatPresentationSeat | undefined {
  const target = normPath(folder);
  if (!target) return undefined;
  return workers.find(
    (worker) =>
      typeof worker.folder === "string" &&
      worker.folder.length > 0 &&
      normPath(worker.folder) === target,
  );
}

export type TerminalLivenessRow = {
  id?: string;
  sessionId?: string | null;
  folder?: string | null;
  status?: string | null;
};

function rowMatchesFolder(
  row: { folder?: string | null },
  target: string,
): boolean {
  return (
    typeof row.folder === "string" &&
    row.folder.length > 0 &&
    normPath(row.folder) === target
  );
}

function sessionIdentity(item: {
  id?: string | null;
  sessionId?: string | null;
}): string | null {
  const fromSession = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
  if (fromSession) return fromSession;
  const fromId = typeof item.id === "string" ? item.id.trim() : "";
  return fromId || null;
}

/**
 * Whether a seat has terminal output that should block destructive retirement.
 * Rows are the rail's view; daemon PTYs are process-global and cover terminals the rail does not show.
 * A missing stable session id fails safe for an otherwise unobserved PTY.
 */
export function seatHasActiveTerminalOutput(
  workerFolder: string | null | undefined,
  rows: ReadonlyArray<TerminalLivenessRow>,
  ptySessions: ReadonlyArray<PtySessionLite> = [],
): boolean {
  const folder = typeof workerFolder === "string" ? workerFolder.trim() : "";
  if (!folder) return false;
  const target = normPath(folder);
  const localActive = rows.some(
    (row) =>
      rowMatchesFolder(row, target) &&
      (row.status === "working" || row.status === "running"),
  );
  if (localActive) return true;

  const localIdle = rows.filter(
    (row) =>
      rowMatchesFolder(row, target) &&
      row.status !== "working" &&
      row.status !== "running",
  );
  const daemonOnFolder = ptySessions.filter((session) =>
    rowMatchesFolder(session, target),
  );
  if (daemonOnFolder.length === 0) return false;

  const idleIds = new Set(
    localIdle.map(sessionIdentity).filter((id): id is string => Boolean(id)),
  );
  const unobserved = daemonOnFolder.filter((session) => {
    const sid = sessionIdentity(session);
    if (!sid) return true;
    return !idleIds.has(sid);
  });
  if (unobserved.length === 0) return false;

  // One idle local row and one daemon PTY are the same terminal even when the
  // two projections use different stable ids. Multiple PTYs cannot be paired.
  if (daemonOnFolder.length === 1 && localIdle.length === 1) {
    const daemonId = sessionIdentity(daemonOnFolder[0]);
    const localId = sessionIdentity(localIdle[0]);
    if (!daemonId || !localId) return true;
    return false;
  }
  return true;
}

/** Combined live-work proof used by the rail and Workers dialog. */
export function seatRetirementBlocked(
  seat: { id?: string | null; folder?: string | null },
  ctx: {
    rows?: ReadonlyArray<TerminalLivenessRow>;
    ptySessions?: ReadonlyArray<PtySessionLite>;
  } = {},
): boolean {
  return seatHasActiveTerminalOutput(
    seat.folder,
    ctx.rows ?? [],
    ctx.ptySessions ?? [],
  );
}

export const RETIREMENT_PTY_UNAVAILABLE =
  "Could not confirm live terminals. Retry retirement.";

/** Confirm-time retirement proof. Rejected reads fail closed. */
export function proveFreshRetirement(args: {
  seat: { id?: string | null; folder?: string | null };
  ptySessions: PromiseSettledResult<unknown>;
  rows?: ReadonlyArray<TerminalLivenessRow>;
}): { ok: true; blocked: boolean } | { ok: false; message: string } {
  if (args.ptySessions.status === "rejected") {
    return { ok: false, message: RETIREMENT_PTY_UNAVAILABLE };
  }
  const sessions = mapDaemonPtySessions(args.ptySessions.value);
  if (!sessions || typeof args.seat.folder !== "string" || !args.seat.folder.trim()) {
    return { ok: false, message: RETIREMENT_PTY_UNAVAILABLE };
  }
  return {
    ok: true,
    blocked: seatRetirementBlocked(args.seat, {
      rows: args.rows ?? [],
      ptySessions: sessions,
    }),
  };
}

/** Validate the whole response before mapping; unavailable never means empty. */
export function mapDaemonPtySessions(raw: unknown): PtySessionLite[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const mapped: PtySessionLite[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
    const rec = row as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) return undefined;
    if (typeof rec.folder !== "string" || !rec.folder.trim()) return undefined;

    let alive: boolean | undefined = undefined;
    if ("alive" in rec && rec.alive !== undefined) {
      if (typeof rec.alive !== "boolean") return undefined;
      alive = rec.alive;
    }

    let generation: string | undefined = undefined;
    if ("generation" in rec && rec.generation !== undefined && rec.generation !== null) {
      if (typeof rec.generation !== "string" || !rec.generation.trim()) return undefined;
      generation = rec.generation.trim();
    }

    const intent = parseSeatIntent(rec);
    if (intent.invalid) return undefined;

    const harness = typeof rec.harness === "string" && rec.harness.trim() ? rec.harness.trim() : undefined;
    const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined;

    const session: PtySessionLite = {
      id: rec.id.trim(),
      folder: rec.folder,
      ...(alive !== undefined ? { alive } : {}),
      ...(generation !== undefined ? { generation } : {}),
      ...(intent.registeredSeat ? { registeredSeat: intent.registeredSeat } : {}),
      ...(intent.terminalKind ? { terminalKind: intent.terminalKind } : {}),
      ...(harness !== undefined ? { harness } : {}),
      ...(model !== undefined ? { model } : {}),
    };
    mapped.push(session);
  }
  return mapped;
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function profileForIdentity(
  profileId: string,
  harness: string,
  model: string,
  profiles: readonly RailProfile[],
): RailProfile | undefined {
  const byId = profiles.find((profile) => profile.id === profileId);
  if (byId) return byId;
  const wantedHarness = harness.toLowerCase();
  if (!wantedHarness) return undefined;
  const onHarness = profiles.filter(
    (profile) => profile.harness.trim().toLowerCase() === wantedHarness,
  );
  return model
    ? onHarness.find((profile) => profile.model.trim() === model)
    : onHarness.length === 1
      ? onHarness[0]
      : undefined;
}

type SourceIdentity = Pick<SeatIdentity, "profileId" | "label" | "harness" | "model">;

function identityFromSource(
  raw: { profileId?: string | null; harness?: string | null; model?: string | null },
  profiles: readonly RailProfile[],
): SourceIdentity | null {
  const requestedId = nonEmpty(raw.profileId) || null;
  const rawHarness = nonEmpty(raw.harness);
  const rawModel = nonEmpty(raw.model);
  const profile = profileForIdentity(requestedId ?? "", rawHarness, rawModel, profiles);
  const profileId = requestedId ?? profile?.id ?? null;
  const harness = rawHarness || profile?.harness.trim() || "";
  const model = rawModel || profile?.model.trim() || "";
  // The seed profile's human label must never title a row it does not
  // describe: when the resolved model differs from the seed's own model this
  // is a same-profile override, so the label resolves from an exact
  // harness+model profile, else from the harness word / model id.
  const seedModel = profile?.model.trim() ?? "";
  const seedOverridden =
    profile !== undefined &&
    model.length > 0 &&
    seedModel.length > 0 &&
    seedModel !== model;
  let rawLabel: string;
  if (!seedOverridden) {
    rawLabel = profile?.label?.trim() || (profileId && !profile ? profileId : "");
  } else {
    const exact = profiles.find(
      (candidate) =>
        candidate.harness.trim().toLowerCase() === harness.toLowerCase() &&
        candidate.model.trim() === model,
    );
    rawLabel =
      exact?.label?.trim() ||
      (harness ? harnessDisplayName(harness) : "") ||
      modelDisplayName(model) ||
      "";
  }
  const label = rawLabel
    ? profileDisplayLabel(rawLabel, harness, model, profiles)
    : "";
  if (!profileId && !harness && !model) return null;
  return { profileId, label, harness, model };
}

function sourceToFact(source: SourceIdentity | null): SeatIdentityFact {
  return {
    profileId: source?.profileId ?? null,
    harness: source?.harness || null,
    model: source?.model || null,
    label: source?.label || "",
  };
}

function seatName(seat: SeatPresentationSeat): string {
  if (typeof seat.number === "number" && Number.isInteger(seat.number)) {
    return `Worker ${seat.number}`;
  }
  if (typeof seat.label === "string" && seat.label.trim().length > 0) {
    const stripped = stripWasSuffix(seat.label.trim());
    return stripped.length > 0 ? stripped : seat.id;
  }
  return seat.id;
}

function configuredSourceForSeat(
  seat: SeatPresentationSeat,
  profiles: readonly RailProfile[],
): SourceIdentity | null {
  const harness = nonEmpty(seat.harness);
  const model = nonEmpty(normalizePersistedSeatModel(seat.harness, seat.model));
  if (!harness && !model) return null;
  const onHarness = profiles.filter(
    (profile) => profile.harness.trim().toLowerCase() === harness.toLowerCase(),
  );
  const exact = model
    ? onHarness.find((profile) => profile.model.trim() === model)
    : undefined;
  const profile = exact ?? onHarness[0];
  return identityFromSource(
    {
      profileId: profile?.id ?? null,
      harness: harness || null,
      model: model || null,
    },
    profiles,
  );
}

/**
 * The seat's identity for the run-state surfaces. Nothing reaches the rendered
 * identity here — no tile snapshot, no lastProfileId: an open tile is viewing,
 * not running, and an idle fleet must read as idle. The CONFIGURED registry
 * row is a display question owned by `seatDisplay`/`configuredRowIdentity`
 * (railLabel.ts).
 */
export function resolveSeatIdentity(
  seat: SeatPresentationSeat,
  ctx: SeatPresentationCtx = {},
): SeatIdentity {
  const profiles = ctx.profiles ?? [];
  const name = seatName(seat);
  const configured = configuredSourceForSeat(seat, profiles);
  const lastRanId = nonEmpty(seat.lastProfileId) || null;
  return {
    profileId: null,
    label: "",
    harness: "",
    model: "",
    name,
    configured: sourceToFact(configured),
    lastRan: { profileId: lastRanId },
    shown: { profileId: null, harness: null, model: null, label: "" },
  };
}

export function seatIdentityTitle(identity: SeatIdentity): string {
  const label = identity.shown.label.trim();
  if (!label) return identity.name;
  const nameLower = identity.name.trim().toLowerCase();
  const labelLower = label.toLowerCase();
  if (
    labelLower === nameLower ||
    labelLower.startsWith(`${nameLower} · `) ||
    labelLower.startsWith(`${nameLower} `)
  ) {
    return labelLower === nameLower ? identity.name : label;
  }
  return `${identity.name} · ${label}`;
}

export function rosterWorkerIdentityLabel(
  seat: SeatPresentationSeat,
  ctx: SeatPresentationCtx = {},
): string {
  return seatIdentityTitle(resolveSeatIdentity(seat, ctx));
}

export function seatPresentation(
  seat: SeatPresentationSeat,
  ctx: SeatPresentationCtx = {},
): SeatPresentation {
  const identity = resolveSeatIdentity(seat, ctx);
  const label = identity.name;
  return {
    label,
    harness: null,
    model: null,
    badge: "",
    title: label,
  };
}

/**
 * "May MissionControl open a seat on this harness?" — the canonical registry's
 * `openable` flag, which every harness row must state.
 */
export function isOpenableHarness(harness: string | null | undefined): boolean {
  return (
    typeof harness === "string" &&
    isOpenableChatHarness(harness.trim().toLowerCase())
  );
}

/**
 * The seat-launch rule lives in `shared/seat-launch.js`, which the Bridge's
 * `POST /seats/open` runs too, so what a tile shows before it is opened and
 * what the Bridge launches cannot differ. These are the cockpit's rules for
 * it: the canonical harness registry's `openable` flag, the shared legacy
 * model table and the shared harness default effort.
 */
export const UI_SEAT_LAUNCH_RULES: SeatLaunchRules = {
  isOpenableHarness: (harness) => isOpenableChatHarness(harness),
  normalizeModel: (harness, model) => normalizePersistedSeatModel(harness, model) ?? model,
  defaultEffort: (harness) => harnessLaunchSpec(harness).opts.effort,
};

export type ProfileLaunchPolicy = SharedProfileLaunchPolicy;
export type WorkerLaunchSpec = SharedWorkerLaunchSpec;

/**
 * A project row is authoritative only when it carries a usable policy field
 * (`[]` included); absent, null and non-array values are the legacy shape.
 */
export function hasAuthoritativeProjectPolicy(
  policy: ProfileLaunchPolicy | null | undefined,
): boolean {
  return sharedHasAuthoritativeProjectPolicy(policy);
}

/**
 * The effective project profile walk for Open / Reopen: a declared project
 * order is a prefix; omitted profiles follow in global rank order.
 */
export function orderedProfilesForLaunch(
  profiles: readonly RailProfile[],
  policy?: ProfileLaunchPolicy | null,
): RailProfile[] {
  return sharedOrderedProfilesForLaunch(profiles, policy);
}

export function firstRankedNonStandbyProfile(
  profiles: readonly RailProfile[],
  policy?: ProfileLaunchPolicy | null,
): RailProfile | undefined {
  return sharedFirstRankedNonStandbyProfile(profiles, policy, UI_SEAT_LAUNCH_RULES);
}

/**
 * What Open / Reopen / Default fleet launches for a seat: the seat's OWN
 * configured identity, or nothing (shared/seat-launch.js `resolveWorkerLaunch`).
 */
export function resolveWorkerLaunch(
  rawWorker: {
    harness?: string | null;
    model?: string | null;
    lastProfileId?: string | null;
  },
  profiles: readonly RailProfile[] = getCachedSeatRoster().profiles,
  policy?: ProfileLaunchPolicy | null,
): WorkerLaunchSpec | null {
  return sharedResolveWorkerLaunch(rawWorker, profiles, policy, UI_SEAT_LAUNCH_RULES);
}

/**
 * What the tile for this seat will open on, read from the cached roster: the
 * same `resolveSeatOpen` the Bridge's `POST /seats/open` runs, over the
 * cockpit's copy of the same inputs. A label or preview reads this; Open and
 * Restart ask the Bridge.
 */
export function previewSeatOpen(
  worker: SeatLaunchWorker,
  policy: ProfileLaunchPolicy | null | undefined,
  prefs: SeatLaunchPrefs | null,
  roster: SeatRosterSnapshot = getCachedSeatRoster(),
): SeatOpenIdentity | null {
  return resolveSeatOpen(
    {
      worker,
      policy: policy ?? null,
      profiles: roster.profiles,
      accounts: roster.accounts,
      accountPolicy: roster.accountPolicy ?? null,
      prefs,
    },
    UI_SEAT_LAUNCH_RULES,
  );
}

// ── POST /seats/open and seat-launch-prefs.json (UI-9) ───────────────────────

/** The Bridge's answer to `seats_open`. */
export type SeatOpenReply = {
  ok: true;
  dryRun: boolean;
  seat: { projectFolder: string; seatId: string; folder: string };
  launch: SeatOpenIdentity;
  resume: string;
  sessionId?: string;
  reused?: boolean;
};

/** GET/PUT /seats/launch-prefs. */
export type SeatLaunchPrefsDocument = {
  version: 1;
  revision: number;
  seats: Record<string, { accountId: string }>;
  fast: Record<string, boolean>;
};

export type SeatLaunchPrefsPatch = {
  seats?: Record<string, { accountId: string | null }>;
  fast?: Record<string, boolean | null>;
  fillOnly?: boolean;
};

export type TransportCall = (name: string, args?: Record<string, unknown>) => Promise<unknown>;

type LaunchPrefsStorage = Pick<Storage, "getItem" | "setItem" | "key" | "length">;

/** Set once this browser's localStorage choices have been copied to the Bridge. */
export const SEAT_LAUNCH_PREFS_MIGRATED_KEY = "meridian.seatLaunchPrefs.migrated";
/** Lazy: accountChoice imports this module too, so nothing of it runs at load. */
function seatChoicePrefix(): string {
  return seatChoiceStorageKey("");
}

function launchPrefsStorage(storage?: LaunchPrefsStorage): LaunchPrefsStorage | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readStorageKey(storage: LaunchPrefsStorage | null, key: string): string | null {
  try {
    const value = storage?.getItem(key);
    return value && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/** This tab's last-known copy of the Bridge's prefs (null until a write answered). */
let knownServerPrefs: SeatLaunchPrefsDocument | null = null;

export function resetSeatLaunchPrefsForTesting(): void {
  knownServerPrefs = null;
}

function rememberServerPrefs(value: unknown): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const doc = value as Partial<SeatLaunchPrefsDocument>;
    if (doc.seats && doc.fast) knownServerPrefs = doc as SeatLaunchPrefsDocument;
  }
}

async function putLaunchPrefs(call: TransportCall, patch: SeatLaunchPrefsPatch): Promise<void> {
  rememberServerPrefs(await call("seats_launch_prefs_put", patch));
}

/**
 * Every launch choice this browser holds in localStorage: the explicit seat
 * Account picks (`meridian.account.seatChoice.<folder>`) and the per-harness
 * paid fast lane (`meridian.fastMode.<harness>`). Absent keys stay absent.
 */
export function localLaunchPrefs(storage?: LaunchPrefsStorage): {
  seats: Record<string, { accountId: string }>;
  fast: Record<string, boolean>;
} {
  const store = launchPrefsStorage(storage);
  const seats: Record<string, { accountId: string }> = {};
  const fast: Record<string, boolean> = {};
  if (!store) return { seats, fast };
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      const prefix = seatChoicePrefix();
      if (!key?.startsWith(prefix) || key.length === prefix.length) continue;
      const accountId = readStorageKey(store, key);
      if (accountId) seats[key.slice(prefix.length)] = { accountId };
    }
  } catch {
    // storage blocked: nothing to copy
  }
  for (const harness of FAST_CAPABLE_HARNESSES) {
    const raw = readStorageKey(store, fastModeStorageKey(harness));
    if (raw === "true" || raw === "false") fast[harness] = raw === "true";
  }
  return { seats, fast };
}

/**
 * Copy this browser's localStorage launch choices to the Bridge once. Values
 * the Bridge already holds are kept (`fillOnly`), so a second browser never
 * clobbers the first. A failed write is retried on the next load.
 */
export async function migrateLocalLaunchPrefsOnce(
  call: TransportCall,
  storage?: LaunchPrefsStorage,
): Promise<void> {
  const store = launchPrefsStorage(storage);
  if (readStorageKey(store, SEAT_LAUNCH_PREFS_MIGRATED_KEY) === "1") return;
  await putLaunchPrefs(call, { ...localLaunchPrefs(store ?? undefined), fillOnly: true });
  try {
    store?.setItem(SEAT_LAUNCH_PREFS_MIGRATED_KEY, "1");
  } catch {
    // storage blocked: the fill-only copy simply runs again next load
  }
}

/**
 * The cockpit's own Account and Fast controls still write localStorage
 * (WorkerRosterDialog, Add worker, the rail's Fast toggle), so before an Open
 * or Restart this browser's values for that seat are written through to the
 * Bridge when they differ from what it last reported. The Bridge then
 * resolves exactly what this browser would have.
 */
export function launchPrefsWriteThrough(
  folder: string,
  storage?: LaunchPrefsStorage,
  server: SeatLaunchPrefsDocument | null = knownServerPrefs,
): SeatLaunchPrefsPatch | null {
  const store = launchPrefsStorage(storage);
  let seats: Record<string, { accountId: string }> | undefined;
  let fast: Record<string, boolean> | undefined;
  const accountId = folder.trim() ? readStorageKey(store, seatChoiceStorageKey(folder)) : null;
  if (accountId && server?.seats[normSeatFolder(folder)]?.accountId !== accountId) {
    seats = { [folder]: { accountId } };
  }
  for (const [harness, on] of Object.entries(localLaunchPrefs(store ?? undefined).fast)) {
    if (server?.fast[harness] !== on) fast = { ...(fast ?? {}), [harness]: on };
  }
  return seats || fast ? { ...(seats ? { seats } : {}), ...(fast ? { fast } : {}) } : null;
}

/** The roster's explicit Account pick, saved where every client's Open reads it. */
export async function saveSeatAccountChoice(call: TransportCall, folder: string, accountId: string | null): Promise<void> {
  await putLaunchPrefs(call, { seats: { [folder]: { accountId } } });
}

/** The rail's Fast toggle, saved where every client's Open reads it. */
export async function saveFastLane(call: TransportCall, harness: string, on: boolean): Promise<void> {
  await putLaunchPrefs(call, { fast: { [harness]: on } });
}

/**
 * Ask the Bridge what this seat opens on (`POST /seats/open`, dry run): the
 * same resolution a phone, another browser or `open_seat.py` gets. This
 * browser's localStorage choices for the seat are written through first.
 */
export async function requestSeatOpen(
  call: TransportCall,
  seat: { seatId: string; projectFolder?: string; folder: string },
  storage?: LaunchPrefsStorage,
): Promise<SeatOpenReply> {
  const patch = launchPrefsWriteThrough(seat.folder, storage);
  if (patch) await putLaunchPrefs(call, patch);
  return (await call("seats_open", {
    seatId: seat.seatId,
    ...(seat.projectFolder ? { projectFolder: seat.projectFolder } : {}),
    dryRun: true,
  })) as SeatOpenReply;
}

/**
 * True when the Bridge serving this cockpit predates `POST /seats/open` (the
 * Runtime's 404 through the /seats proxy, or no HTTP route at all). Only then
 * does the cockpit fall back to resolving locally with the same shared rule.
 */
export function seatOpenRouteMissing(error: unknown): boolean {
  if (error instanceof TransportUnavailableError) return true;
  if (!(error instanceof HttpTransportError)) return false;
  return (error.status === 404 || error.status === 405) && typeof error.body.code !== "string";
}
