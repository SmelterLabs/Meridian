/**
 * Terminal replies held while a tile's ownership claim is still in flight.
 *
 * A program can ask the terminal a question the moment it starts and wait for
 * the answer. xterm answers through the same `onData` path as typing, and a
 * tile sends nothing until its claim on the session is confirmed. On a fresh
 * session that claim is only made after `pty_start` returns, so an answer
 * produced in that gap would be dropped.
 *
 * The cursor-position request (`ESC[6n`) that opens every session on Windows
 * comes from the console host, not from a particular CLI, and the Runtime
 * answers that one itself (`apps/runtime/src/pty/queries.rs`). It reaches a
 * tile only when the Runtime could not answer it; this store then carries the
 * tile's answer, as it carries the answers to a program's own questions.
 *
 * Only replies the terminal itself generates are held. Anything typed or
 * pasted is not, so a keystroke can never be replayed into a session later.
 */

const ESC = "\\x1b";

/** One terminal-generated report. Kept narrow: these are the startup probes. */
const REPORT_PATTERNS: readonly string[] = [
  `${ESC}\\[\\??\\d+;\\d+(?:;\\d+)?R`, // cursor position (CPR / DECXCPR)
  `${ESC}\\[\\??\\d+n`, // device status
  `${ESC}\\[[?>=][\\d;]*c`, // device attributes (primary, secondary, tertiary)
  `${ESC}\\[\\?[\\d;]+\\$y`, // mode report (DECRPM)
  `${ESC}\\[\\d+(?:;\\d+)*t`, // window size report
  `${ESC}\\[\\?[\\d;]*u`, // keyboard protocol flags
  `${ESC}\\][\\d;]+[^\\x07\\x1b]*(?:\\x07|${ESC}\\\\)`, // colour query answer (OSC)
  `${ESC}P[^\\x1b]*${ESC}\\\\`, // version / setting report (DCS)
];
const ONLY_REPORTS = new RegExp(`^(?:${REPORT_PATTERNS.join("|")})+$`);

/** True when `data` is nothing but replies the terminal produced on its own. */
export function isTerminalReply(data: string): boolean {
  return data.length > 0 && ONLY_REPORTS.test(data);
}

/** A reply older than this answers a question nobody is still waiting on. */
export const HELD_REPLY_MAX_AGE_MS = 15_000;
const MAX_HELD = 16;

export class HeldTerminalReplies {
  private held: Array<{ data: string; at: number }> = [];

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Keeps `data` only when it is a terminal reply. Returns whether it was kept. */
  hold(data: string): boolean {
    if (!isTerminalReply(data)) return false;
    this.held.push({ data, at: this.now() });
    if (this.held.length > MAX_HELD) this.held.shift();
    return true;
  }

  /** The replies still worth sending, oldest first. Empties the store. */
  take(): string[] {
    const cutoff = this.now() - HELD_REPLY_MAX_AGE_MS;
    const fresh = this.held.filter((entry) => entry.at >= cutoff).map((entry) => entry.data);
    this.held = [];
    return fresh;
  }

  clear(): void {
    this.held = [];
  }
}
