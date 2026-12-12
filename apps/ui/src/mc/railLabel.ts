import { harnessDisplayName } from "../settings/harnessDisplayName";
import { modelDisplayName, profileDisplayLabel } from "./modelDisplayName";
import { normPath } from "./projectModel";
import { terminalPlaceFor } from "./terminalPlaces";
import { getCachedSeatRoster } from "./seatPresentation";
import { accountLabel, accountShortLabel, tileTitleWithAccount, type AccountOption } from "./accountChoice";
import type { WorkerSeatLite } from "./builderFolders";
import {
  seatPresentation,
  type SeatPresentationSeat,
  type SeatTileSnapshot,
} from "./seatPresentation";

export type RailProfile = {
  id: string;
  label: string;
  harness: string;
  model: string;
  standby?: boolean;
  rank?: number;
  /** Saved effort. Absent means the launch falls back to the harness default. */
  effort?: string;
};

export type RailLabelContext = {
  workers?: WorkerSeatLite[];
  profiles?: RailProfile[];
  accounts?: AccountOption[];
};

/** Session liveness for the rail / project-dot pipeline. */
export type McSessionStatus = "live" | "dead" | "working" | "running" | "attention" | "bell";

export type McSession = {
  id: string;
  harness: string;
  folder: string;
  model?: string;
  profileId?: string | null;
  accountId?: string | null;
  seatRole?: string;
  status?: McSessionStatus;
};

/**
 * Derive McSession.status from panel-level flags.
 * Terminal tiles pulse via live PTY output (recordOutputBytes → outputActive).
 * Dead comes from TerminalStage.
 */
export function deriveSessionStatus(flags: {
  dead?: boolean;
  outputActive?: boolean;
}): McSessionStatus {
  if (flags.dead) return "dead";
  if (flags.outputActive) return "working";
  return "live";
}

/** Map a Dockview panel (+ dead set) to an McSession for sessionsByWorkspace. */
export function mcSessionFromPanel(
  panel: {
    id: string;
    component?: string;
    params?: Record<string, unknown> | null;
  },
  deadIds: Set<string>,
  opts?: { outputActiveSessionIds?: Set<string> },
): McSession {
  const prm = (panel.params ?? {}) as {
    harness?: string;
    folder?: string;
    model?: string;
    profileId?: string | null;
    accountId?: string | null;
    seatRole?: string;
    sessionId?: string;
  };
  const sessionId = prm.sessionId;
  const outputActive =
    !!sessionId && !!opts?.outputActiveSessionIds?.has(sessionId);
  return {
    id: panel.id,
    harness: prm.harness ?? "",
    folder: prm.folder ?? "",
    model: prm.model,
    profileId: prm.profileId,
    accountId: prm.accountId,
    seatRole: prm.seatRole,
    status: deriveSessionStatus({
      dead: deadIds.has(panel.id),
      outputActive,
    }),
  };
}

function folderName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : folder;
}

/** The place word of a tile title: a task's title when the terminal was opened
 *  in that task's copy (terminalPlaces), else the folder's own name. */
function placeName(folder: string): string {
  return terminalPlaceFor(folder)?.label ?? folderName(folder);
}

/** Display name for a session's folder: agent worktrees show the PROJECT name.
 *  Nested (`…\Proj\codex`, leaf === harness) → parent segment ("Proj").
 *  Sibling (`…\Proj-codex`, leaf ends with `-{harness}`) → leaf minus the suffix ("Proj").
 *  Anything else (Home Base, plain folders) → the leaf, unchanged. */
function displayFolder(harness: string, folder: string): string {
  const parts = folder.split(/[\\/]/).filter(Boolean);
  const leaf = folderName(folder);
  const h = harness.toLowerCase();
  const leafLower = leaf.toLowerCase();
  if (leafLower === h && parts.length >= 2) return parts[parts.length - 2];
  const suffix = `-${h}`;
  if (leafLower.endsWith(suffix) && leaf.length > suffix.length) {
    return leaf.slice(0, leaf.length - suffix.length);
  }
  return leaf;
}

/**
 * The three parts of a seat tile's title, for a header that can shorten the
 * worktree word first and keep the account visible ("claude · w… · Personal 2").
 * Null for the router form, which stays one string.
 */
export function terminalTabTitleParts(
  session: Pick<McSession, "harness" | "folder" | "seatRole" | "accountId" | "model">,
  accounts: readonly AccountOption[] | undefined = undefined,
): { harness: string; worktree: string; account: string } | null {
  if (session.seatRole === "router") return null;
  const account = session.accountId
    ? accountShortLabel(accountLabel(accounts, session.accountId), session.harness)
    : "";
  return { harness: runWord(session.harness, session.model), worktree: placeName(session.folder), account };
}

/**
 * The words a tile leads with: the harness and the model it is running, read
 * the same way as the worker list (`profileDisplayLabel`): "Claude · Opus",
 * "Codex GPT-6.2 Sol", "Grok 4.7", Muse's real model, and for OpenCode just
 * the model ("Qwen3.8 27B"), because the model IS the choice there (the maintainer,
 * 2026-12-02: the tile had lost the model name for every other harness).
 * Falls back to the bare harness word when the model is unknown.
 */
export function runWord(harness: string, model?: string | null): string {
  // The plain shell has no model and no brand name of its own.
  if (harness === "cmd") return "Shell";
  const given = typeof model === "string" ? model.trim() : "";
  // Muse launches with no model (its subscription picks it); that is the
  // subscription-default sentinel the live model lookup reads.
  const id = given || (harness === "muse" ? "subscription-default" : "");
  if (!id) return harness;
  if (harness === "opencode") return modelDisplayName(id) ?? id;
  const label = profileDisplayLabel(harnessLabel(harness), harness, id);
  return labelsEqual(label, harness) ? harness : label;
}

/**
 * A tile's title (the maintainer, 2026-09-23): "<harness> · <worktree>", plus
 * " · <account>" for a tile on a Bridge-managed account — the same on first
 * open, reattach, resurrect and restart. `TerminalTab` renders it live so the
 * account can arrive late (reattach) or change (restart).
 */
export function terminalTabTitle(
  session: Pick<McSession, "harness" | "folder" | "seatRole" | "accountId" | "model">,
  accounts: readonly AccountOption[] | undefined = undefined,
): string {
  if (session.seatRole === "router") return `Router - ${displayFolder(session.harness, session.folder)}`;
  const account = session.accountId
    ? accountShortLabel(accountLabel(accounts, session.accountId), session.harness)
    : "";
  return tileTitleWithAccount(runWord(session.harness, session.model), placeName(session.folder), account);
}

function workerForSession(
  session: McSession,
  workers: WorkerSeatLite[] | undefined,
): WorkerSeatLite | undefined {
  if (!workers || workers.length === 0) return undefined;
  return workers.find(
    (worker) =>
      typeof worker.folder === "string" &&
      worker.folder.length > 0 &&
      normPath(worker.folder) === normPath(session.folder),
  );
}

export function railSeatLabel(
  session: McSession,
  workers?: WorkerSeatLite[],
): string {
  const worker = workerForSession(session, workers);
  if (typeof worker?.label === "string" && worker.label.length > 0) {
    return worker.label;
  }
  return displayFolder(session.harness, session.folder);
}

/** The profile id a session's seat row resolves to (the tile's own profile
 *  first, then the configured registry row's exact match). */
export function runningProfileId(
  session: McSession,
  ctx: RailLabelContext = {},
): string | null {
  if (session.profileId) return session.profileId;
  const worker = workerForSession(session, ctx.workers);
  if (!worker?.id) return null;
  return seatDisplay(
    {
      id: worker.id,
      number: worker.number,
      label: worker.label,
      lastProfileId: worker.lastProfileId,
      harness: worker.harness ?? null,
      model: worker.model ?? null,
    },
    ctx,
    {
      profileId: session.profileId ?? null,
      harness: session.harness,
      model: session.model,
    },
  ).profileId;
}

/** "opencode" → "Opencode". An unknown harness keeps its own name and an empty
 *  harness stays empty. */
function harnessLabel(harness: string): string {
  return harnessDisplayName(harness);
}

function labelOfProfile(profile: RailProfile | undefined): string {
  if (!profile) return "";
  const label = profile.label?.trim();
  return label && label.length > 0 ? label : profile.id;
}

function labelsEqual(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function runStateLabel(state: string): string {
  const raw = state.trim();
  if (!raw) return "Idle";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * A harness+model resolved to the PROFILE label a human picked: exact
 * harness+model match first, then any profile on that harness, then the plain
 * harness name. Never a raw model id.
 */
function profileLabelForRun(
  harness: string | null | undefined,
  model: string | null | undefined,
  profiles: readonly RailProfile[],
): string {
  const profile = profileForRun(harness, model, profiles);
  if (profile) return labelOfProfile(profile);
  return harnessLabel(harness ?? "");
}

function profileForRun(
  harness: string | null | undefined,
  model: string | null | undefined,
  profiles: readonly RailProfile[],
): RailProfile | undefined {
  const wanted = (harness ?? "").trim().toLowerCase();
  if (!wanted) return undefined;
  const onHarness = profiles.filter(
    (profile) => (profile.harness ?? "").trim().toLowerCase() === wanted,
  );
  const runModel = (model ?? "").trim();
  const exact = runModel
    ? onHarness.find((profile) => (profile.model ?? "").trim() === runModel)
    : undefined;
  return exact ?? onHarness[0];
}

export type SeatDisplay = {
  /** `Worker N` — the seat's identity, never a harness. */
  readonly name: string;
  /** What the seat is CONFIGURED to run; `""` when nothing knows. */
  readonly profileLabel: string;
  /** The RUN state; always `"idle"` — a tile that is open is viewing, not running. */
  readonly state: string;
  /** `Worker N · <profile>` — the shared primary, empty profile omitted. */
  readonly primary: string;
  /** Harness and run state; the harness word is dropped when it equals the profile. */
  readonly secondary: string;
  /** Raw harness id the identity resolved to; `""` when nothing knows. */
  readonly harness: string;
  /** Exact model id; never a humanised stand-in. `""` when unknown. */
  readonly modelId: string;
  /** The same canonical source used to derive the label and mark. */
  readonly profileId: string | null;
  /** Accessible details: primary, secondary, exact model id. */
  readonly detailsTitle: string;
};

export type SeatDisplaySeat = SeatPresentationSeat;

/** What a seat's open tile is actually running, as the stage or rail knows it. */
export type SeatDisplayTile = SeatTileSnapshot;

function identityFrom(
  name: string,
  profileLabel: string,
  state: string,
  profileHarness: string,
  profileModel: string,
  /** The label exactly as `profiles.json` carries it. */
  rawProfileLabel: string = profileLabel,
): Pick<
  SeatDisplay,
  "primary" | "secondary" | "harness" | "modelId" | "detailsTitle"
> {
  const primary = profileLabel
    ? labelsEqual(name, profileLabel)
      ? name
      : profileLabel.toLowerCase().startsWith(`${name.trim().toLowerCase()} · `) ||
          profileLabel.toLowerCase().startsWith(`${name.trim().toLowerCase()} `)
        ? profileLabel
        : `${name} · ${profileLabel}`
    : name;
  const harnessWord = harnessLabel(profileHarness);
  const run = runStateLabel(state);
  // The second line always says what the seat runs (the maintainer, 2026-09-23
  // evening): the harness word, or for OpenCode the model name, then the run
  // state. The primary can be truncated in the narrow rail, so nothing here
  // is suppressed for already appearing above.
  const runsWord =
    profileHarness.trim().toLowerCase() === "opencode" && profileModel.trim()
      ? runWord("opencode", profileModel)
      : harnessWord;
  const secondary = runsWord ? `${runsWord} · ${run}` : run;
  const modelId = profileModel.trim();
  const detailsParts = [primary, secondary];
  if (modelId) detailsParts.push(modelId);
  const raw = rawProfileLabel.trim();
  if (raw && !detailsParts.some((part) => part.includes(raw))) {
    detailsParts.push(raw);
  }
  return {
    primary,
    secondary,
    harness: profileHarness.trim(),
    modelId,
    detailsTitle: detailsParts.join(" · "),
  };
}

/**
 * What a seat's CONFIGURED registry row reads as (86akm8td9).
 *
 * Source is the row itself — `seat.harness` + `seat.model` — and NOTHING else:
 * never `lastProfileId`, never an open tile. A profile label is used only when
 * a profile matches the row on BOTH harness and model (an exact pick);
 * otherwise the label is derived from the row's own harness word and model id
 * through the same `profileDisplayLabel` path — no second naming scheme.
 *
 * Returns `null` when the row carries no model: absence stays visible rather
 * than being invented from history ("Worker N · idle").
 */
export function configuredRowIdentity(
  seat: SeatDisplaySeat,
  profiles: readonly RailProfile[],
): {
  displayLabel: string;
  harness: string;
  model: string;
  profileId: string | null;
  rawLabel: string;
} | null {
  const harness = typeof seat.harness === "string" ? seat.harness.trim() : "";
  const model = typeof seat.model === "string" ? seat.model.trim() : "";
  if (!model) return null;
  const onHarness = harness
    ? profiles.filter(
        (profile) =>
          (profile.harness ?? "").trim().toLowerCase() === harness.toLowerCase(),
      )
    : [];
  // Exact harness+model match only: a first-profile-on-harness fallback would
  // name a seed profile's model on a seat configured for a different one.
  const exact = model
    ? onHarness.find((profile) => (profile.model ?? "").trim() === model)
    : undefined;
  const rawLabel = exact ? labelOfProfile(exact) : "";
  let displayLabel = profileDisplayLabel(
    rawLabel || harnessLabel(harness),
    harness,
    model,
    profiles,
  );
  if (!displayLabel && !harness) {
    // Model-only row: derive from the id alone.
    displayLabel = modelDisplayName(model) ?? model;
  }
  // Hard guard: a raw `provider/model-id` never reaches the rendered string;
  // the exact id survives in modelId/detailsTitle.
  if (displayLabel.includes("/")) {
    const fallback = profileLabelForRun(harness, model, profiles);
    displayLabel = fallback.includes("/") ? harnessLabel(harness) : fallback;
  }
  if (!displayLabel) return null;
  return {
    displayLabel,
    harness,
    model,
    profileId: exact?.id ?? null,
    rawLabel,
  };
}

/**
 * The single rule for what a seat is called, shared by the rail row, the
 * Dockview tab and the eligibility roster so the three cannot disagree.
 *
 * A seat whose registry row carries a model shows that CONFIGURED identity —
 * `Worker N · <configured label>` with `idle` as the run state — so every
 * harness/model is visible at all times. `lastProfileId` stays internal to
 * Reopen, and a row with no model reads the literal `Worker N · idle`.
 */
export function seatDisplay(
  seat: SeatDisplaySeat,
  ctx: RailLabelContext = {},
  tile?: SeatDisplayTile | null,
): SeatDisplay {
  const profiles = ctx.profiles ?? [];
  const name = seatPresentation(
    {
      ...seat,
      id: seat.id,
      number: typeof seat.number === "number" ? seat.number : null,
      label: typeof seat.label === "string" ? seat.label : null,
      lastProfileId:
        typeof seat.lastProfileId === "string" ? seat.lastProfileId : null,
      tile: tile ?? seat.tile,
    },
    { profiles },
  ).label;
  const configured = configuredRowIdentity(seat, profiles);
  if (!configured) {
    return {
      name,
      profileLabel: "",
      state: "idle",
      primary: name,
      secondary: "Idle",
      harness: "",
      modelId: "",
      profileId: null,
      detailsTitle: `${name} · Idle`,
    };
  }
  return {
    name,
    profileLabel: configured.displayLabel,
    state: "idle",
    profileId: configured.profileId,
    ...identityFrom(
      name,
      configured.displayLabel,
      "idle",
      configured.harness,
      configured.model,
      configured.rawLabel,
    ),
  };
}

/**
 * A worker tile's header: the shared primary, plus ` · idle`. Both the rail
 * row and the roster call this, so the two can never disagree.
 */
export function seatTileTitle(
  seat: SeatDisplaySeat,
  ctx: RailLabelContext,
  tile: SeatDisplayTile | null,
): string {
  const display = seatDisplay(seat, ctx, tile);
  const parts = [display.primary];
  if (display.state === "idle") parts.push("idle");
  return parts.join(" · ");
}

/** Rail label: the shared seat identity. Without workers, keep the legacy
 *  "harness · folder" form. Worker rows use `seatTileTitle`. */
export function railLabel(
  session: McSession,
  all: McSession[],
  ctx?: RailLabelContext,
): string {
  const accounts = ctx?.accounts ?? getCachedSeatRoster().accounts;
  // The rail row reads exactly like the tile title (the maintainer, 2026-09-23).
  const workers = ctx?.workers;
  const base = terminalTabTitle(session, accounts);
  const group = all.filter((x) =>
    workers && workers.length > 0
      ? x.folder === session.folder
      : x.harness === session.harness && x.folder === session.folder,
  );
  if (group.length <= 1) return base;
  const ordinal = group.findIndex((x) => x.id === session.id) + 1;
  return `${base} #${ordinal}`;
}
