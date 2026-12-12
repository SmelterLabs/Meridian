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
};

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

/** The Home Base desk and router keep their own model on restart. */
function isHomeBaseSeat(folder: string, seatRole?: string): boolean {
  if (seatRole === "desk" || seatRole === "router") return true;
  return norm(folder) === norm(HOME_BASE_FOLDER);
}

/**
 * What Restart starts in a tile's place: the same folder, CLI, account and
 * resume. A terminal keeps the model and effort it was opened with when it has
 * one of its own (New terminal, OpenCode); otherwise it restarts on the CLI's
 * current default rather than a stale model from the process that died.
 */
export function restartSpecForSession<P extends PanelLike>(
  panels: readonly P[],
  sessionId: string,
): RestartSpawnSpec<P> | null {
  const panel = findPanelBySessionId(panels, sessionId);
  if (!panel || !isRestartableParams(panel.params, sessionId)) return null;
  const { harness, folder, model, effort, permissionMode, resume, profileId, accountId, seatRole, registeredSeat, terminalKind } = panel.params;
  const intentFields = {
    ...(registeredSeat ? { registeredSeat } : {}),
    ...(terminalKind ? { terminalKind } : {}),
  };

  if (isHomeBaseSeat(folder, seatRole)) {
    return {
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
    };
  }

  const keepsOwnModel =
    typeof model === "string" && model.length > 0 &&
    (harness === "opencode" || terminalKind === "freeform");
  if (!keepsOwnModel) {
    const policy = harnessLaunchSpec(harness);
    return {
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
    };
  }

  return {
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
