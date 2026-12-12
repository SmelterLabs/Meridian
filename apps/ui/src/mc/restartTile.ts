import type { TermParams } from "./TerminalPanel";
import type { RegisteredSeatIdentity, TerminalKind } from "./registeredSeat";
import { findPanelBySessionId } from "./panelLookup";
import {
  HOME_BASE_FOLDER,
  resolveHomeBaseDeskResume,
  resolveHomeBaseRouterResume,
  type InvokeFn,
} from "./homeBase";
import { harnessLaunchSpec } from "./launchDefaults";
import { normPath, projectForCwd, type Project } from "./projectModel";
import { readSeatAccountChoice, resolveAccountId } from "./accountChoice";
import { getCachedSeatRoster, seatForFolder, type SeatOpenReply } from "./seatPresentation";
import { resolveSeatLaunch } from "./seatLaunch";

type PanelLike = { params?: unknown };

export type RestartSpawnSpec<P extends PanelLike = PanelLike> = {
  panel: P;
  sessionId: string;
  harness: string;
  folder: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  resume?: string;
  profileId?: string | null;
  accountId?: string | null;
  seatRole?: string;
  registeredSeat?: RegisteredSeatIdentity;
  terminalKind?: TerminalKind;
  /** The paid fast lane the Bridge resolved; absent → the stage reads the harness's flag. */
  fast?: boolean;
};

/** A registered seat Restart can ask the Bridge about (POST /seats/open). */
export type RestartSeatRef = { seatId: string; projectFolder?: string; folder: string };

type RestartPlan<P extends PanelLike> = { spec: RestartSpawnSpec<P>; seat: RestartSeatRef | null };

function isRestartableParams(params: unknown, sessionId: string): params is TermParams {
  const p = params as Partial<TermParams> | undefined;
  return (
    p?.sessionId === sessionId &&
    typeof p.harness === "string" &&
    typeof p.folder === "string"
  );
}

function norm(p: string): string {
  return p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/** Seats that keep their own model policy on restart — not the worker launch
 *  defaults: the Home Base desk/router. */
function isHomeBaseSeat(folder: string, seatRole?: string): boolean {
  if (seatRole === "desk" || seatRole === "router") return true;
  return norm(folder) === norm(HOME_BASE_FOLDER);
}

export function restartSpecForSession<P extends PanelLike>(
  panels: readonly P[],
  sessionId: string,
  projects?: readonly Project[],
): RestartSpawnSpec<P> | null {
  return restartPlan(panels, sessionId, projects)?.spec ?? null;
}

function restartPlan<P extends PanelLike>(
  panels: readonly P[],
  sessionId: string,
  projects?: readonly Project[],
): RestartPlan<P> | null {
  const panel = findPanelBySessionId(panels, sessionId);
  if (!panel || !isRestartableParams(panel.params, sessionId)) return null;
  const { harness, folder, model, effort, permissionMode, resume, profileId, accountId, seatRole, registeredSeat, terminalKind } = panel.params;
  const intentFields = {
    ...(registeredSeat ? { registeredSeat } : {}),
    ...(terminalKind ? { terminalKind } : {}),
  };

  if (isHomeBaseSeat(folder, seatRole)) {
    return { seat: null, spec: {
      panel,
      sessionId,
      harness,
      folder,
      model,
      effort,
      permissionMode,
      resume,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      seatRole,
      ...intentFields,
    } };
  }

  const targetProject = projects ? projectForCwd(folder, projects as Project[]) : null;
  const matchingWorker =
    targetProject?.workers?.find(
      (w) => typeof w.folder === "string" && normPath(w.folder) === normPath(folder),
    ) ?? seatForFolder(folder);

  // The same call Open makes (MissionControl `workerTerminalLaunch`): the seat
  // row, its project as the profile-launch policy, the cached roster profiles.
  // Without the project there is no policy and a seat with only a harness
  // would restart with no model (UI-10), so callers pass the projects list.
  const seatLaunch = matchingWorker
    ? resolveSeatLaunch(matchingWorker, targetProject, getCachedSeatRoster().profiles)
    : null;

  if (seatLaunch) {
    const effectiveProfileId = profileId ?? seatLaunch.profileId;
    // A restart re-resolves the account exactly like Open: the seat's explicit
    // pick, then the rail policy's primary, then the house default — never
    // the account the dead process happened to run under.
    const resolvedAccountId = resolveAccountId(
      getCachedSeatRoster().accounts,
      seatLaunch.harness,
      readSeatAccountChoice(folder),
    );
    const seatId = typeof matchingWorker?.id === "string" ? matchingWorker.id : "";
    const projectFolder = targetProject?.folder ?? registeredSeat?.projectFolder;
    return { seat: seatId ? { seatId, folder, ...(projectFolder ? { projectFolder } : {}) } : null, spec: {
      panel,
      sessionId,
      harness: seatLaunch.harness,
      folder,
      model: seatLaunch.model,
      effort: seatLaunch.effort,
      permissionMode,
      resume,
      ...(effectiveProfileId !== undefined ? { profileId: effectiveProfileId } : {}),
      accountId: resolvedAccountId ?? accountId,
      seatRole,
      ...intentFields,
    } };
  }

  // Fresh replacement process: resolve current coding policy. Preserve
  // identity (folder/harness/resume/permission) but do not re-apply a dead
  // Terra/medium (or other stale) model from the previous process. An
  // OpenCode seat is the exception: its model is the pick the maintainer made in the
  // Add worker form (local, OpenRouter, Nous, OpenCode Zen), so a restart
  // keeps it rather than falling back to the default profile's model.
  // A terminal opened from New terminal is the same case for every CLI: its
  // model and effort are what was picked in that dialog, so Restart keeps them.
  const keepsOwnModel =
    typeof model === "string" && model.length > 0 &&
    (harness === "opencode" || terminalKind === "freeform");
  if (!keepsOwnModel) {
    const policy = harnessLaunchSpec(harness);
    return { seat: null, spec: {
      panel,
      sessionId,
      harness,
      folder,
      model: policy.model,
      effort: policy.opts.effort,
      permissionMode,
      resume,
      ...(profileId !== undefined ? { profileId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      seatRole,
      ...intentFields,
    } };
  }

  return { seat: null, spec: {
    panel,
    sessionId,
    harness,
    folder,
    model,
    effort,
    permissionMode,
    resume,
    ...(profileId !== undefined ? { profileId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    seatRole,
    ...intentFields,
  } };
}

/**
 * Restart's entry point: read the current project registry, then resolve the
 * seat exactly as Open does. A registered worker seat asks the Bridge
 * (`askBridge`, POST /seats/open dry run) for its profile, model, effort,
 * account and fast lane; the panel's own profile still wins, as before. A
 * registry read that fails falls back to the cached seat roster, and a Bridge
 * that cannot answer falls back to the cockpit's own resolution (the same
 * shared rule), which is what Restart did before.
 */
export async function restartSpecWithProjects<P extends PanelLike>(
  panels: readonly P[],
  sessionId: string,
  loadProjects: () => Promise<readonly Project[] | null | undefined>,
  askBridge?: (seat: RestartSeatRef) => Promise<SeatOpenReply>,
): Promise<RestartSpawnSpec<P> | null> {
  let projects: readonly Project[] | undefined;
  try {
    const loaded: unknown = await loadProjects();
    projects = Array.isArray(loaded) ? (loaded as Project[]) : undefined;
  } catch (error) {
    console.warn("[restart] project registry unavailable; resolving from the cached roster", error);
  }
  const plan = restartPlan(panels, sessionId, projects);
  if (!plan?.seat || !askBridge) return plan?.spec ?? null;
  let launch: SeatOpenReply["launch"];
  try {
    const reply = await askBridge(plan.seat);
    if (!reply || typeof reply.launch?.harness !== "string") throw new Error("no launch in the Bridge's reply");
    launch = reply.launch;
  } catch (error) {
    console.warn("[restart] the Bridge did not resolve the seat; using the cockpit's resolution", error);
    return plan.spec;
  }
  const panelProfileId = (plan.spec.panel.params as Partial<TermParams>).profileId;
  const panelAccountId = (plan.spec.panel.params as Partial<TermParams>).accountId;
  const profileId = panelProfileId ?? launch.profileId;
  const accountId = launch.accountId ?? panelAccountId;
  const { profileId: _localProfile, accountId: _localAccount, model: _localModel, effort: _localEffort, ...rest } = plan.spec;
  return {
    ...rest,
    harness: launch.harness,
    ...(launch.model !== undefined ? { model: launch.model } : {}),
    ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    fast: launch.fast,
  };
}

export async function resolveHomeBaseSeatResume(
  spec: { harness: string; folder: string; resume?: string; seatRole?: string },
  invokeFn?: InvokeFn,
): Promise<string | undefined> {
  if (spec.harness !== "claude" || norm(spec.folder) !== norm(HOME_BASE_FOLDER)) {
    return spec.resume;
  }

  if (spec.seatRole === "router") {
    return (await resolveHomeBaseRouterResume(invokeFn)) ?? "";
  }

  if (spec.seatRole === "desk" || !spec.seatRole) {
    return resolveHomeBaseDeskResume(invokeFn);
  }

  return spec.resume;
}

export async function resolveRestartResume<P extends PanelLike>(
  spec: RestartSpawnSpec<P>,
  invokeFn?: InvokeFn,
): Promise<string | undefined> {
  return resolveHomeBaseSeatResume(spec, invokeFn);
}
