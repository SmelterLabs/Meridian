// One Dockview panel per pty session is a structural invariant: two panels on
// one sessionId means closing either kills the shared process. Every code path
// that might re-add a session (redock, window-gone sweep, fleet spawn) checks
// for an existing panel through this lookup first.

type PanelLike = { params?: unknown };

export function findPanelBySessionId<P extends PanelLike>(
  panels: readonly P[],
  sessionId: string,
): P | undefined {
  return panels.find(
    (p) => (p.params as { sessionId?: string } | undefined)?.sessionId === sessionId,
  );
}
