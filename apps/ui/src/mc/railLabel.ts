import { harnessDisplayName } from "../settings/harnessDisplayName";
import { modelDisplayName, profileDisplayLabel } from "./modelDisplayName";
import { terminalPlaceFor } from "./terminalPlaces";
import { getCachedLaunchRoster } from "./launchRoster";
import { accountLabel, accountShortLabel, tileTitleWithAccount, type AccountOption } from "./accountChoice";

export type RailProfile = {
  id: string;
  label: string;
  harness: string;
  model: string;
  /** Saved effort. Absent means the launch falls back to the harness default. */
  effort?: string;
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
  terminalRole?: string;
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
    terminalRole?: string;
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
    terminalRole: prm.terminalRole,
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
 * The three parts of a tile's title, for a header that can shorten the
 * folder word first and keep the account visible ("claude · mer… · Personal 2").
 * Null for the router form, which stays one string.
 */
export function terminalTabTitleParts(
  session: Pick<McSession, "harness" | "folder" | "terminalRole" | "accountId" | "model">,
  accounts: readonly AccountOption[] | undefined = undefined,
): { harness: string; worktree: string; account: string } | null {
  if (session.terminalRole === "router") return null;
  const account = session.accountId
    ? accountShortLabel(accountLabel(accounts, session.accountId), session.harness)
    : "";
  return { harness: runWord(session.harness, session.model), worktree: placeName(session.folder), account };
}

/**
 * The words a tile leads with: the harness and the model it is running, read
 * through `profileDisplayLabel`: "Claude · Opus",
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
 * A tile's title: "<harness> · <folder>", plus " · <account>" for a tile on a
 * Bridge-managed account — the same on first open, reattach and restart. `TerminalTab` renders it live so the
 * account can arrive late (reattach) or change (restart).
 */
export function terminalTabTitle(
  session: Pick<McSession, "harness" | "folder" | "terminalRole" | "accountId" | "model">,
  accounts: readonly AccountOption[] | undefined = undefined,
): string {
  if (session.terminalRole === "router") return `Router - ${displayFolder(session.harness, session.folder)}`;
  const account = session.accountId
    ? accountShortLabel(accountLabel(accounts, session.accountId), session.harness)
    : "";
  return tileTitleWithAccount(runWord(session.harness, session.model), placeName(session.folder), account);
}

/** "opencode" → "Opencode". An unknown harness keeps its own name and an empty
 *  harness stays empty. */
function harnessLabel(harness: string): string {
  return harnessDisplayName(harness);
}

function labelsEqual(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** Rail label: the tile's own title, numbered when several terminals on one
 *  CLI share a folder. */
export function railLabel(
  session: McSession,
  all: McSession[],
  accounts: readonly AccountOption[] | undefined = getCachedLaunchRoster().accounts,
): string {
  const base = terminalTabTitle(session, accounts);
  const group = all.filter((x) => x.harness === session.harness && x.folder === session.folder);
  if (group.length <= 1) return base;
  const ordinal = group.findIndex((x) => x.id === session.id) + 1;
  return `${base} #${ordinal}`;
}
