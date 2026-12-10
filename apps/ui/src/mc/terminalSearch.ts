/**
 * Pure in-tile terminal search (slice F-B).
 *
 * The tile has no search addon, so matching runs here over a minimal view
 * of the xterm buffer. Match columns are terminal cell columns, so the
 * tile can hand them straight to `term.select`.
 *
 * Two paths produce those columns. When the buffer exposes per-cell text
 * (`getCells`), matching runs over real cells: combining clusters map to
 * their base cell, wide continuations are covered, and casefold expansion
 * maps back to the source cell — no width tables at all. That is the
 * production path. The pure string fallback (fixtures, buffers without
 * cell access) groups base characters with their combining marks using the
 * engine's own Mark data (`\p{M}` — every combining range, nothing
 * hand-maintained) and counts East Asian wide blocks double-cell. Emoji
 * width in the fallback is approximate; production never uses it.
 *
 * Scanning is chunked: each `next()` pumps at most `linesPerChunk` lines
 * so the render loop never blocks on a full scrollback.
 */

/** Minimal text view over `term.buffer.active` (or a test double). */
export interface TerminalTextBuffer {
  readonly length: number;
  getLine(index: number): string | undefined;
  /**
   * Per-cell visible text for a line: multi-char entries for combining
   * clusters, "" for wide continuations. Optional; lines without it match
   * over the plain string instead.
   */
  getCells?(index: number): readonly string[] | undefined;
}

export interface TerminalSearchMatch {
  /** 0-based buffer line index. */
  readonly line: number;
  /** Cell column where the match starts (inclusive). */
  readonly start: number;
  /** Cell column where the match ends (exclusive). */
  readonly end: number;
}

export interface TerminalSearchOptions {
  /** Case-sensitive matching. Defaults to false. */
  readonly caseSensitive?: boolean;
  /** Stop after this many matches. Defaults to 1000. */
  readonly maxMatches?: number;
  /** Lines scanned per `next()` pump. Defaults to 500. */
  readonly linesPerChunk?: number;
}

export interface TerminalSearchResult {
  readonly matches: readonly TerminalSearchMatch[];
  /** True when the match bound cut the search short. */
  readonly truncated: boolean;
}

export const TERMINAL_SEARCH_DEFAULTS = {
  maxMatches: 1000,
  linesPerChunk: 500,
} as const;

/** Combining mark of any range, from the engine's Unicode data. */
const COMBINING_MARK = /\p{M}/u;

/** East Asian wide/fullwidth blocks xterm renders double-cell. */
function isWideCodePoint(codePoint: number): boolean {
  if (codePoint < 0x1100) return false;
  if (codePoint <= 0x115f) return true;
  if (codePoint === 0x2329 || codePoint === 0x232a) return true;
  if (codePoint >= 0x2e80 && codePoint <= 0xa4cf) return true;
  if (codePoint >= 0xac00 && codePoint <= 0xd7a3) return true;
  if (codePoint >= 0xf900 && codePoint <= 0xfaff) return true;
  if (codePoint >= 0xfe10 && codePoint <= 0xfe19) return true;
  if (codePoint >= 0xfe30 && codePoint <= 0xfe4f) return true;
  if (codePoint >= 0xff00 && codePoint <= 0xff60) return true;
  if (codePoint >= 0xffe0 && codePoint <= 0xffe6) return true;
  if (codePoint >= 0x20000 && codePoint <= 0x3fffd) return true;
  return false;
}

interface GraphemeCell {
  /** UTF-16 offset where the grapheme starts. */
  start: number;
  /** UTF-16 offset where the grapheme ends. */
  end: number;
  /** Cell the grapheme starts at. */
  cell: number;
  /** Cells the grapheme occupies. */
  width: number;
}

/** Group a line into base-plus-marks graphemes with their cells. */
function graphemeCells(line: string): { cells: GraphemeCell[]; total: number } {
  const cells: GraphemeCell[] = [];
  const chars = Array.from(line);
  let cell = 0;
  let offset = 0;
  let index = 0;
  while (index < chars.length) {
    const first = chars[index];
    const start = offset;
    offset += first.length;
    index += 1;
    while (index < chars.length && COMBINING_MARK.test(chars[index])) {
      offset += chars[index].length;
      index += 1;
    }
    const width = isWideCodePoint(first.codePointAt(0) ?? 0) ? 2 : 1;
    cells.push({ start, end: offset, cell, width });
    cell += width;
  }
  return { cells, total: cell };
}

/**
 * Locates the grapheme holding an offset. Matches arrive in ascending
 * order, so a cursor walks the line once across all matches.
 */
function makeCellLocator(layout: { cells: GraphemeCell[]; total: number }): {
  startCell: (offset: number) => number;
  endCell: (offset: number) => number;
} {
  let cursor = 0;
  const containing = (offset: number): GraphemeCell => {
    const cells = layout.cells;
    while (cursor + 1 < cells.length && cells[cursor + 1].start <= offset) cursor += 1;
    return cells[cursor];
  };
  return {
    startCell: (offset: number) => containing(offset).cell,
    endCell: (offset: number) => {
      const grapheme = containing(offset);
      return grapheme.cell + grapheme.width;
    },
  };
}

/**
 * Lowercase one code point at a time — no context-sensitive rules, so no
 * final-sigma ς. Lines fold per cell / per code point (context the
 * searcher never has), so the query folds through this same function:
 * folding it whole-string would apply the final-sigma rule and miss.
 */
function foldLower(text: string): string {
  let folded = "";
  for (let index = 0; index < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
    folded += char.toLowerCase();
    index += char.length;
  }
  return folded;
}

/**
 * Fold a line for case-insensitive search, mapping every folded UTF-16
 * unit back to its original offset. Casefolding can expand (U+0130 folds
 * to i + U+0307), so folded offsets are meaningless without the map.
 */
function foldWithMap(
  text: string,
  caseSensitive: boolean,
): { folded: string; origOf: number[] } {
  if (caseSensitive) {
    return { folded: text, origOf: text.split("").map((_, index) => index) };
  }
  let folded = "";
  const origOf: number[] = [];
  for (let index = 0; index < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
    const lowered = foldLower(char);
    folded += lowered;
    for (let seen = 0; seen < lowered.length; seen += 1) origOf.push(index);
    index += char.length;
  }
  return { folded, origOf };
}

function matchesInCellLine(
  cells: readonly string[],
  lineIndex: number,
  needle: string,
  caseSensitive: boolean,
): TerminalSearchMatch[] {
  let folded = "";
  const cellOf: number[] = [];
  cells.forEach((chars, cell) => {
    const lowered = caseSensitive ? chars : foldLower(chars);
    folded += lowered;
    for (let seen = 0; seen < lowered.length; seen += 1) cellOf.push(cell);
  });
  const probe = caseSensitive ? needle : foldLower(needle);
  const found: TerminalSearchMatch[] = [];
  let from = 0;
  for (;;) {
    const at = folded.indexOf(probe, from);
    if (at < 0) return found;
    const end = at + probe.length;
    // The exclusive end is the next content cell — or one past the last
    // matched cell when the match ends inside a multi-char cell, so a
    // highlight always covers whole cells.
    const stop =
      end < folded.length ? Math.max(cellOf[end], cellOf[end - 1] + 1) : cells.length;
    found.push({ line: lineIndex, start: cellOf[at], end: stop });
    from = end;
  }
}

function matchesInStringLine(
  line: string,
  lineIndex: number,
  needle: string,
  caseSensitive: boolean,
): TerminalSearchMatch[] {
  const { folded, origOf } = foldWithMap(line, caseSensitive);
  const probe = caseSensitive ? needle : foldLower(needle);
  const locator = makeCellLocator(graphemeCells(line));
  const found: TerminalSearchMatch[] = [];
  let from = 0;
  for (;;) {
    const at = folded.indexOf(probe, from);
    if (at < 0) return found;
    const end = at + probe.length;
    found.push({
      line: lineIndex,
      start: locator.startCell(origOf[at]),
      end: locator.endCell(origOf[end - 1]),
    });
    from = end;
  }
}

export interface TerminalMatchScanner {
  /** Scan up to `linesPerChunk` more lines. No-op once done. */
  next(): void;
  /** True when the buffer is exhausted or the match bound was hit. */
  readonly done: boolean;
  /** Partial result: empty until done, then the full outcome. */
  result(): TerminalSearchResult;
}

/**
 * Chunked search driver. The tile pumps `next()` between frames and reads
 * `result()` when `done` flips; cancelling is dropping the scanner.
 */
export function createMatchScanner(
  buffer: TerminalTextBuffer,
  query: string,
  options: TerminalSearchOptions = {},
): TerminalMatchScanner {
  const maxMatches = Math.max(0, options.maxMatches ?? TERMINAL_SEARCH_DEFAULTS.maxMatches);
  const linesPerChunk = Math.max(
    1,
    options.linesPerChunk ?? TERMINAL_SEARCH_DEFAULTS.linesPerChunk,
  );
  const caseSensitive = options.caseSensitive === true;
  const matches: TerminalSearchMatch[] = [];
  let cursor = 0;
  let truncated = false;
  let done = query.length === 0 || maxMatches === 0;
  return {
    next(): void {
      if (done) return;
      const stop = Math.min(cursor + linesPerChunk, buffer.length);
      while (cursor < stop && !truncated) {
        const cells = buffer.getCells?.(cursor);
        const lineMatches =
          cells !== undefined && cells !== null
            ? matchesInCellLine(cells, cursor, query, caseSensitive)
            : matchesInStringLine(buffer.getLine(cursor) ?? "", cursor, query, caseSensitive);
        for (const match of lineMatches) {
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
          matches.push(match);
        }
        cursor += 1;
      }
      // A bound hit exactly at the buffer end is still a bound hit: more
      // matches may hide past it, so truncation wins over exhaustion.
      if (truncated || cursor >= buffer.length) done = true;
    },
    get done(): boolean {
      return done;
    },
    result(): TerminalSearchResult {
      if (!done) return { matches: [], truncated: false };
      return { matches: [...matches], truncated };
    },
  };
}

/** Single-shot search over the whole buffer. */
export function findMatches(
  buffer: TerminalTextBuffer,
  query: string,
  options: TerminalSearchOptions = {},
): TerminalSearchResult {
  const scanner = createMatchScanner(buffer, query, options);
  while (!scanner.done) scanner.next();
  return scanner.result();
}

/**
 * Step through matches with wraparound. `current` is -1 when nothing is
 * selected; an empty list stays at -1.
 */
export function stepMatchIndex(current: number, total: number, direction: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return direction === 1 ? 0 : total - 1;
  return (current + direction + total) % total;
}
