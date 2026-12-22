import type { TermParams, TerminalKind } from "./TerminalPanel";
import { findPanelBySessionId } from "./panelLookup";
export type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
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
  terminalRole?: string;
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

/** A terminal with a role of its own keeps its own model on restart. */
function keepsRoleModel(terminalRole?: string): boolean {
  return terminalRole === "desk" || terminalRole === "router";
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
  const { harness, folder, model, effort, permissionMode, resume, profileId, accountId, terminalRole, terminalKind } = panel.params;
  const intentFields = {
    ...(terminalKind ? { terminalKind } : {}),
  };

  if (keepsRoleModel(terminalRole)) {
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
      terminalRole,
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
      terminalRole,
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
    terminalRole,
    ...intentFields,
  };
}

export async function resolveRestartResume<P extends PanelLike>(
  spec: RestartSpawnSpec<P>,
  _invokeFn?: InvokeFn,
): Promise<string | undefined> {
  return spec.resume;
}
