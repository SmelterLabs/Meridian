import { getTransport } from "../transport";

export type ClosePanel = {
  params?: { sessionId?: string; persistent?: boolean };
  api: { close(): void };
};

const terminating = new Map<string, Promise<void>>();
const closing = new WeakMap<ClosePanel, Promise<boolean>>();

/** Share termination with restart and concurrent close entry points. */
export function terminateTerminal(sessionId: string): Promise<void> {
  const pending = terminating.get(sessionId);
  if (pending) return pending;
  const run = getTransport().call("pty_close", { id: sessionId }).then(() => {}, (error: unknown) => {
    // Only the daemon's explicit absence sentence proves an already-absent PTY.
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (message.trim().toLowerCase() !== "pty not found") throw error;
  });
  terminating.set(sessionId, run);
  void run.then(() => terminating.delete(sessionId), () => terminating.delete(sessionId));
  return run;
}

export function terminalCloseError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return `Could not close this terminal${message ? `: ${message}` : "."} Retry Close when the connection is available.`;
}

/** Return false for an obsolete request; failures reject and leave the tile visible. */
export function closeTerminal(
  panel: ClosePanel,
  current: () => ClosePanel | undefined,
  termination?: Promise<void>,
): Promise<boolean> {
  const pending = closing.get(panel);
  if (pending) return pending;
  const sessionId = panel.params?.sessionId;
  const persistent = panel.params?.persistent;
  const run = (async () => {
    if (current() !== panel) return false;
    if (sessionId && !persistent) await (termination ?? terminateTerminal(sessionId));
    if (current() !== panel || panel.params?.sessionId !== sessionId || panel.params?.persistent !== persistent) return false;
    panel.api.close();
    return true;
  })();
  closing.set(panel, run);
  void run.then(() => closing.delete(panel), () => closing.delete(panel));
  return run;
}
