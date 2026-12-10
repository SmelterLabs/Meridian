import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { WorkerActivityFrame } from "../WorkerActivityBadge";
import { createMatchScanner, stepMatchIndex, type TerminalSearchMatch, type TerminalTextBuffer } from "../terminalSearch";
import type { OwnershipRole } from "../viewerOwnership";
import type { WorkerActivitySnapshot } from "../workerActivity";
import { useDisplayedPhase } from "../observedActivity";

/** A terminal plus the geometry its current scan results belong to. */
export interface TerminalScanTarget {
  readonly term: Terminal;
  readonly cols: number;
  readonly rows: number;
  readonly buffer: TerminalTextBuffer;
}

/** Narrow view of the xterm buffer line/cell API the adapter needs. */
interface XtermCellBuffer {
  getLine(index: number): {
    getCell?(x: number, cell?: unknown): { getChars(): string; getWidth(): number } | undefined;
  } | undefined | null;
  getNullCell?: () => unknown;
}

/**
 * Real per-cell text for a buffer line: combining clusters come back
 * multi-char from their base cell, wide continuations as "". Trailing
 * padding (empty, width 1) is trimmed. A line without cell access yields
 * undefined and the searcher falls back to the plain string.
 */
export function readBufferCells(
  active: XtermCellBuffer,
  cols: number,
  index: number,
): readonly string[] | undefined {
  const line = active.getLine(index);
  if (!line || typeof line.getCell !== "function" || typeof active.getNullCell !== "function") {
    return undefined;
  }
  const probe = active.getNullCell();
  const cells: string[] = [];
  for (let x = 0; x < cols; x += 1) {
    cells.push(line.getCell(x, probe)?.getChars() ?? "");
  }
  let end = cells.length;
  while (end > 0) {
    const cell = line.getCell(end - 1, probe);
    if (!cell || cell.getChars() !== "" || cell.getWidth() !== 1) break;
    end -= 1;
  }
  return cells.slice(0, end);
}

/**
 * Tiles with a programmatic match selection in flight. Module state
 * instead of a ref: entries only ever exist inside the synchronous
 * select() call in revealSearchMatch, keyed by tile so concurrent
 * tiles never suppress each other.
 */
export const searchSelectingTiles = new Set<string>();

/** Compact in-tile search bar (slice F-B). Mounted only while search is open. */
function TerminalSearchBar({
  getScanTarget,
  scanEpoch,
  onReveal,
  onExport,
  onClose,
}: {
  readonly getScanTarget: () => TerminalScanTarget | null;
  readonly scanEpoch: number;
  readonly onReveal: (match: TerminalSearchMatch) => void;
  readonly onExport: () => void;
  readonly onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  // Latest callbacks without useCallback (see above): tile re-renders
  // must not rescan and yank the match position.
  const liveRef = useRef({ getScanTarget, onReveal });
  liveRef.current = { getScanTarget, onReveal };
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matches, setMatches] = useState<readonly TerminalSearchMatch[]>([]);
  const [index, setIndex] = useState(-1);
  const [truncated, setTruncated] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [localEpoch, setLocalEpoch] = useState(0);
  // Monotonic buffer generation: every parsed write bumps it
  // synchronously, so a reveal can tell rows shifted even before the
  // rescan it schedules has run.
  const writeGen = useRef(0);
  const [resultStamp, setResultStamp] = useState<{
    term: Terminal;
    cols: number;
    rows: number;
    length: number;
    gen: number;
    head: string | undefined;
  } | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Resize/reflow restarts the scan: old row indexes never apply to
  // new geometry. Parsed output restarts it too: at the scrollback cap
  // an append evicts a line, shifting every row at fixed length and
  // dimensions. Resubscribed per terminal instance via scanEpoch.
  useEffect(() => {
    const target = liveRef.current.getScanTarget();
    const term = target?.term;
    if (!term) return;
    const subs: Array<{ dispose: () => void }> = [];
    if (typeof term.onResize === "function") {
      subs.push(term.onResize(() => setLocalEpoch((epoch) => epoch + 1)));
    }
    const onBufferWrite = () => {
      writeGen.current += 1;
      setLocalEpoch((epoch) => epoch + 1);
    };
    if (typeof term.onWriteParsed === "function") subs.push(term.onWriteParsed(onBufferWrite));
    if (typeof term.onLineFeed === "function") subs.push(term.onLineFeed(onBufferWrite));
    if (subs.length === 0) return;
    return () => {
      for (const sub of subs) sub.dispose();
    };
  }, [scanEpoch]);

  // Scan on user action (typing, toggle, reopen) plus terminal-driven
  // restarts (new instance, resize): chunked between frames so a full
  // scrollback never blocks the render loop, and guarded per chunk so
  // stale rows never publish or reveal.
  useEffect(() => {
    const start = liveRef.current.getScanTarget();
    if (!start || query.length === 0) {
      setMatches([]);
      setIndex(-1);
      setTruncated(false);
      setScanning(false);
      setResultStamp(null);
      return;
    }
    const startLength = start.buffer.length;
    const startGen = writeGen.current;
    // Top-line anchor: at the scrollback cap an evicting append keeps
    // length and dimensions fixed, so identity alone cannot see the
    // shift. One line read per chunk keeps the work bounded.
    const startHead = start.buffer.getLine(0);
    const sameTarget = (): boolean => {
      const now = liveRef.current.getScanTarget();
      return (
        now !== null &&
        now.term === start.term &&
        now.cols === start.cols &&
        now.rows === start.rows &&
        now.buffer.length >= startLength &&
        writeGen.current === startGen &&
        now.buffer.getLine(0) === startHead
      );
    };
    const scanner = createMatchScanner(start.buffer, query, { caseSensitive });
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setScanning(true);
    const abort = () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      setMatches([]);
      setIndex(-1);
      setTruncated(false);
      setScanning(false);
      setResultStamp(null);
    };
    const pump = () => {
      if (cancelled || !sameTarget()) {
        if (!cancelled) abort();
        return;
      }
      scanner.next();
      if (!scanner.done) {
        timer = setTimeout(pump, 0);
        return;
      }
      if (!sameTarget()) {
        abort();
        return;
      }
      const found = scanner.result();
      setMatches(found.matches);
      setTruncated(found.truncated);
      setScanning(false);
      setResultStamp({ term: start.term, cols: start.cols, rows: start.rows, length: start.buffer.length, gen: writeGen.current, head: start.buffer.getLine(0) });
      if (found.matches.length > 0) {
        setIndex(0);
        liveRef.current.onReveal(found.matches[0]);
      } else {
        setIndex(-1);
      }
    };
    timer = setTimeout(pump, 0);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [query, caseSensitive, scanEpoch, localEpoch]);

  const step = (direction: 1 | -1) => {
    if (matches.length === 0) return;
    const target = liveRef.current.getScanTarget();
    const stamp = resultStamp;
    if (
      !target ||
      !stamp ||
      target.term !== stamp.term ||
      target.cols !== stamp.cols ||
      target.rows !== stamp.rows ||
      target.buffer.length < stamp.length ||
      writeGen.current !== stamp.gen ||
      target.buffer.getLine(0) !== stamp.head
    ) {
      // Rows went stale under us: drop them and rescan rather than
      // revealing dead indexes.
      setMatches([]);
      setIndex(-1);
      setTruncated(false);
      setResultStamp(null);
      setLocalEpoch((epoch) => epoch + 1);
      return;
    }
    const next = stepMatchIndex(index, matches.length, direction);
    if (next < 0) return;
    setIndex(next);
    const match = matches[next];
    if (match) onReveal(match);
  };

  const onBarKeyDown = (event: KeyboardEvent) => {
    // The bar owns every key pressed inside it: nothing here may reach the
    // tile handler or the CLI underneath.
    event.stopPropagation();
    if (event.key === "Escape") {
      onClose();
      return;
    }
    const target = event.target as unknown as { tagName?: string } | null;
    if (event.key === "Enter" && target?.tagName === "INPUT") {
      if (event.shiftKey) step(-1);
      else step(1);
    }
  };

  const count =
    scanning || query.length === 0
      ? scanning
        ? "\u2026"
        : "0/0"
      : matches.length === 0
        ? "0/0"
        : `${index + 1}/${matches.length}${truncated ? "+" : ""}`;

  return (
    <div className="mc-search-bar" role="search" aria-label="Terminal search" onKeyDown={onBarKeyDown}>
      {/* No type="text": bare <input> already defaults to text, and an
          explicit text type engages React's legacy input-event polyfill,
          which the fake-DOM harness cannot serve (keydown on the box
          crashes resolving a null tracked fiber). */}
      <input
        ref={inputRef}
        className="mc-search-input"
        aria-label="Search terminal"
        placeholder="Search scrollback"
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      <span className="mc-search-count" aria-live="polite">{count}</span>
      <button type="button" className="mc-search-btn" aria-label="Previous match" title="Previous (Shift+Enter)" onClick={() => step(-1)} disabled={matches.length === 0}>{"\u2191"}</button>
      <button type="button" className="mc-search-btn" aria-label="Next match" title="Next (Enter)" onClick={() => step(1)} disabled={matches.length === 0}>{"\u2193"}</button>
      <button type="button" className="mc-search-btn" aria-label="Match case" aria-pressed={caseSensitive} title="Match case" onClick={() => setCaseSensitive((value) => !value)}>Aa</button>
      <button type="button" className="mc-search-btn" aria-label="Export transcript" title="Export scrollback as text" onClick={onExport}>Export</button>
      <button type="button" className="mc-search-btn" aria-label="Close search" title="Close (Esc)" onClick={onClose}>{"\u00d7"}</button>
    </div>
  );
}

export function TerminalChrome({
  id, activity, ownership, hostRef, searchOpen, getScanTarget, scanEpoch, revealSearchMatch,
  exportTranscript, closeSearch, onTileKeyDown, takeOver, retryOwnership, dead, deadLabel, onRespawn,
}: {
  id: string;
  activity: WorkerActivitySnapshot;
  ownership: { role: OwnershipRole; holder: string | null; reason: string | null };
  hostRef: RefObject<HTMLDivElement | null>;
  searchOpen: boolean;
  getScanTarget: () => TerminalScanTarget | null;
  scanEpoch: number;
  revealSearchMatch: (match: TerminalSearchMatch) => void;
  exportTranscript: () => void;
  closeSearch: () => void;
  onTileKeyDown: (event: KeyboardEvent) => void;
  takeOver: () => void;
  retryOwnership: () => void;
  dead: boolean;
  deadLabel: string;
  onRespawn?: () => void;
}) {
  const phase = useDisplayedPhase(id, activity.phase);
  return (
    <div
      className="mc-terminal-tile"
      data-worker-activity={phase}
      data-ownership={ownership.role}
      aria-description={[activity.reason, activity.taskId && `Task ${activity.taskId}`, activity.executionId && `Execution ${activity.executionId}`, activity.readyEvidence, activity.confidence && `Confidence ${activity.confidence}`].filter(Boolean).join(" · ") || undefined}
      style={{ position: "relative", width: "100%", height: "100%" }}
      onKeyDown={onTileKeyDown}
    >
      <div ref={hostRef} style={{ width: "100%", height: "100%" }} />
      {searchOpen && (
        <TerminalSearchBar
          getScanTarget={getScanTarget}
          scanEpoch={scanEpoch}
          onReveal={revealSearchMatch}
          onExport={exportTranscript}
          onClose={closeSearch}
        />
      )}
      {ownership.role === "observer" && (
        <div className="mc-observer-banner" role="status">
          <span>
            {ownership.holder ? `Read-only — owned by ${ownership.holder}` : "Read-only — seat is free"}
          </span>
          <button type="button" className="mc-observer-takeover" onClick={takeOver}>
            Take over
          </button>
        </div>
      )}
      {ownership.role === "blocked" && (
        <div className="mc-blocked-banner" role="alert">
          <span>{ownership.reason ?? "Ownership unconfirmed — read-only"}</span>
          <button type="button" className="mc-ownership-retry" onClick={retryOwnership}>
            Retry
          </button>
        </div>
      )}
      <WorkerActivityFrame phase={phase} />
      {dead && (
        <div className="mc-tile-dead">
          <span>{deadLabel}</span>
          <button onClick={() => onRespawn?.()}>Respawn</button>
        </div>
      )}
    </div>
  );
}
