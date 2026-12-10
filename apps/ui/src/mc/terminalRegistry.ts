// Per-window registry of live terminal handles, keyed by pty session id.
// Lets an orchestrator (MissionControl, or TerminalPopoutRoot) pull a tile's
// serialized buffer before handing off to another window.
// Module-level + per-window by nature (each webview has its own JS context).
export type TerminalHandle = {
  /** Current xterm screen+scrollback, for restore in another window. */
  serialize: () => string;
  layoutTile: (widthPx: number, heightPx: number) => void; // push from the stage
  flushLayout: () => void; // shown-again: apply the parked pty resize + re-apply last pushed size
  /** Local xterm write only — never a pty_write, so the CLI does not see it as input. */
  write?: (data: string) => void;
};

/**
 * Quiet window after the last live PTY byte before a terminal session returns
 * from "working" → "live" for the Projects-list activity dot. Fresh output
 * resets the window. Chat tiles do NOT use this — ChatTile's isRunning param
 * is authoritative for chat.
 */
export const TERMINAL_OUTPUT_QUIET_MS = 1500;

const registry = new Map<string, TerminalHandle>();
const listeners = new Set<(sessionId: string) => void>();
const outputListeners = new Set<(sessionId: string) => void>();
/** Monotonic bytes-received counter per session (kickoff-verify watermark). */
const outputBytes = new Map<string, number>();

export function registerTerminal(sessionId: string, handle: TerminalHandle): void {
  registry.set(sessionId, handle);
  if (!outputBytes.has(sessionId)) {
    outputBytes.set(sessionId, 0);
  }
  listeners.forEach(listener => {
    try {
      listener(sessionId);
    } catch (e) {
      console.error(e);
    }
  });
}

export function getTerminal(sessionId: string): TerminalHandle | undefined {
  return registry.get(sessionId);
}

export function unregisterTerminal(sessionId: string, handle?: TerminalHandle): void {
  if (handle && registry.get(sessionId) !== handle) {
    return;
  }
  registry.delete(sessionId);
  outputBytes.delete(sessionId);
}

export function onTerminalRegistered(listener: (sessionId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Subscribe to live PTY output (same path TerminalTile → recordOutputBytes).
 * Bounded, in-process only — no network polling, no xterm serialize.
 */
export function onTerminalOutput(listener: (sessionId: string) => void): () => void {
  outputListeners.add(listener);
  return () => {
    outputListeners.delete(listener);
  };
}

/** Test-only reset. */
export function _clearRegistry(): void {
  registry.clear();
  listeners.clear();
  outputListeners.clear();
  outputBytes.clear();
}

/**
 * Record bytes written into a session's terminal (live pty path).
 * Cheap counter — do not call serialize. Also notifies onTerminalOutput listeners
 * so TerminalStage can pulse the project-dot activity indicator.
 */
export function recordOutputBytes(sessionId: string, n: number): void {
  if (!Number.isFinite(n) || n <= 0) return;
  outputBytes.set(sessionId, (outputBytes.get(sessionId) ?? 0) + n);
  outputListeners.forEach(listener => {
    try {
      listener(sessionId);
    } catch (e) {
      console.error(e);
    }
  });
}

/**
 * Minimal watermark for kickoff-verify: monotonic bytes received for the session.
 * Semantic callers rely on: "the number changed ⇒ new output arrived".
 * Used by kanban run loop to detect whether a kickoff write produced visible output.
 */
export function getOutputWatermark(sessionId: string): number {
  return outputBytes.get(sessionId) ?? 0;
}

