/**
 * What a worker tile is doing right now, read from its own terminal.
 *
 * The status pill used to repeat the last thing a worker or the dispatch tool
 * reported, so a tile sat on "Working" hours after it finished and "Unknown"
 * whenever a report was missing. This reads each tile's rendered screen and
 * classifies it. A busy marker means a turn is running; a completion line means
 * it finished; anything else is idle. "Unknown" is reserved for a screen that
 * cannot be read at all.
 *
 * The markers come from screens captured on the live CLIs (2026-11-22): Claude
 * prints "esc to interrupt" while a turn runs and "· done" when it finishes,
 * Codex and Grok print "esc to interrupt" / "Waiting for response" and then
 * "Worked for 12s", Muse prints a "◈ Thinking" line. Antigravity and OpenCode
 * share the cancel markers; their busy frames were not all capturable.
 */

export type ObservedState = "working" | "done" | "needs-input" | "idle";

export interface Classification {
  state: ObservedState;
  /** The line that decided it, trimmed and capped. Null when idle. */
  detail: string | null;
}

export interface Observation {
  sessionId: string;
  state: ObservedState | "unknown";
  detail: string | null;
  at: string;
}

const BUSY = [
  /esc(?: to)? interrupt/i,
  /to cancel the turn/i,
  /waiting for response/i,
  /connection (failed|dropped|lost).{0,40}retry/i,
  /^\s*[◈◇◆]\s*thinking\b/i,
];
const DONE = [/worked for\s+(\d+\s*(ms|s|m|h))+\b/i, /[·•]\s*done\b/i];
const NEEDS_INPUT = [
  /\(y\/n\)|\[y\/n\]|\byes\/no\b/i,
  /allow (this|once|always)\b/i,
  /press enter to (continue|confirm)/i,
  /enter to select/i,
];
const DETAIL_CAP = 180;

function detail(line: string): string {
  return line.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, DETAIL_CAP);
}

function firstMatch(lines: readonly string[], patterns: readonly RegExp[]): string | null {
  for (const line of lines) {
    if (patterns.some((pattern) => pattern.test(line))) return line;
  }
  return null;
}

/** Rows from the bottom that count. The read returns scrollback too, and an old marker up there says nothing about now. */
const TAIL_ROWS = 15;

/** Classify one rendered screen. Empty input is idle; an unreadable screen never reaches here. */
export function classifyScreen(screen: readonly string[]): Classification {
  const lines = screen.slice(-TAIL_ROWS);
  const busy = firstMatch(lines, BUSY);
  if (busy) return { state: "working", detail: detail(busy) };
  const prompt = firstMatch(lines, NEEDS_INPUT);
  if (prompt) return { state: "needs-input", detail: detail(prompt) };
  const done = firstMatch(lines, DONE);
  if (done) return { state: "done", detail: detail(done) };
  return { state: "idle", detail: null };
}

export interface ScreenSession {
  id: string;
  alive: boolean;
}

export interface ObserverDeps {
  /** Live tiles. Null when the runtime could not be asked. */
  listSessions(): Promise<readonly ScreenSession[] | null>;
  /** The tile's rendered screen, one line per row. Null when it cannot be read. */
  readScreen(id: string): Promise<readonly string[] | null>;
  now?: () => number;
  /** How long a busy tile stays "working" after its marker vanishes, so a repaint gap does not flicker. A completion line ends it at once. */
  graceMs?: number;
  /** Reads in flight at once. */
  concurrency?: number;
}

const DEFAULT_GRACE_MS = 2500;

export interface Observer {
  /** Classify every live tile once. Safe to call on a timer; calls never overlap. */
  sweep(): Promise<void>;
  snapshot(): Observation[];
}

export function createObserver(deps: ObserverDeps): Observer {
  const now = deps.now ?? Date.now;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const concurrency = deps.concurrency ?? 8;
  const observations = new Map<string, Observation>();
  const lastBusyAt = new Map<string, number>();
  const lastScreen = new Map<string, string>();
  let sweeping = false;

  async function classifyOne(session: ScreenSession, at: number): Promise<void> {
    const lines = await deps.readScreen(session.id).catch(() => null);
    if (lines === null) {
      // A failed read proves nothing. Keep "working" only for the grace
      // window; otherwise say plainly that it cannot be read. A blank screen
      // is different: the tile has drawn nothing, so nothing is running.
      const busyAt = lastBusyAt.get(session.id);
      const state = busyAt !== undefined && at - busyAt < graceMs ? "working" : "unknown";
      observations.set(session.id, {
        sessionId: session.id, state, detail: state === "unknown" ? "Screen unreadable" : null,
        at: new Date(at).toISOString(),
      });
      return;
    }
    const classified = classifyScreen(lines);
    let state: Observation["state"] = classified.state;
    let note = classified.detail;
    const text = lines.join("\n");
    const changed = lastScreen.get(session.id) !== text;
    lastScreen.set(session.id, text);
    const heldSince = lastBusyAt.get(session.id);
    // Codex scrolls its busy line out of view while the answer streams. A tile
    // seen working whose screen is still changing is still working.
    const flowing = changed && heldSince !== undefined && at - heldSince < graceMs;
    // A completion line not seen before ends the turn at once. The same one
    // still on screen while a later answer streams is history.
    const freshDone = classified.state === "done" && lastScreen.get(session.id + "\ndone") !== classified.detail;
    if (classified.state === "done") lastScreen.set(session.id + "\ndone", classified.detail ?? "");
    if (classified.state === "working") lastBusyAt.set(session.id, at);
    else if (flowing && classified.state !== "needs-input" && !freshDone) {
      lastBusyAt.set(session.id, at);
      state = "working";
      note = null;
    } else if (classified.state === "idle") {
      // A tile seen working that has gone quiet finished its turn. Not every
      // CLI leaves a completion line on screen (Codex's render drops it), so
      // the busy-to-quiet change is what says Done, until the next turn starts.
      const busyAt = lastBusyAt.get(session.id);
      if (busyAt !== undefined) {
        state = at - busyAt < graceMs ? "working" : "done";
        note = state === "done" ? "Turn finished " + new Date(busyAt).toISOString() : null;
      }
    }
    observations.set(session.id, { sessionId: session.id, state, detail: note, at: new Date(at).toISOString() });
  }

  return {
    async sweep() {
      if (sweeping) return;
      sweeping = true;
      try {
        const sessions = await deps.listSessions();
        if (sessions === null) return; // runtime unreachable: leave what we have to age out
        const live = sessions.filter((session) => session.alive);
        const liveIds = new Set(live.map((session) => session.id));
        const at = now();
        for (let i = 0; i < live.length; i += concurrency) {
          await Promise.all(live.slice(i, i + concurrency).map((session) => classifyOne(session, at)));
        }
        for (const id of observations.keys()) {
          if (!liveIds.has(id)) {
            observations.delete(id);
            lastBusyAt.delete(id);
            lastScreen.delete(id);
            lastScreen.delete(id + "\ndone");
          }
        }
      } finally {
        sweeping = false;
      }
    },
    snapshot: () => [...observations.values()],
  };
}

export interface ObservedLoop {
  start(): void;
  stop(): void;
}

/** Run a sweep on a fixed cadence. The next sweep waits for the previous one, so a slow read never piles up. */
export function startObservedLoop(observer: Observer, intervalMs: number, schedule: (fn: () => void, ms: number) => () => void = defaultSchedule): ObservedLoop {
  let stopped = false;
  let cancel = (): void => {};
  const tick = (): void => {
    if (stopped) return;
    const started = Date.now();
    void observer.sweep().finally(() => {
      if (stopped) return;
      cancel = schedule(tick, Math.max(0, intervalMs - (Date.now() - started)));
    });
  };
  cancel = schedule(tick, 0);
  return {
    start() { /* already running */ },
    stop() { stopped = true; cancel(); },
  };
}

function defaultSchedule(fn: () => void, ms: number): () => void {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
}

/** Read one tile's rendered screen from the runtime. Null when it cannot be read; empty when the tile has drawn nothing. */
export async function readTileScreen(origin: string, token: string, id: string): Promise<readonly string[] | null> {
  try {
    const res = await fetch(`${origin}/tiles/read?id=${encodeURIComponent(id)}&render=screen`, {
      headers: { authorization: `Bearer ${token}`, "x-meridian-client": "cockpit" },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const body = await res.json() as { output?: unknown };
    if (!body || typeof body.output !== "string") return null;
    const lines = body.output.split("\n");
    while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
    return lines;
  } catch {
    return null;
  }
}
