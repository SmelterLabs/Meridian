/**
 * Pure bounded transcript export (slice F-B).
 *
 * Serializes a line range from the same buffer abstraction the searcher
 * uses, strips ANSI, and caps bytes without ever splitting a code point.
 * The payload carries its exact line range plus an explicit note whenever
 * the text was cut short or the scrollback itself is full (older history
 * unavailable). The tile hands the payload to its `onExport` prop — it
 * never touches the clipboard or the filesystem itself.
 */
import type { TerminalTextBuffer } from "./terminalSearch";

export interface TerminalExportRange {
  /** First buffer line exported (inclusive). */
  readonly from: number;
  /** Last buffer line with exported text (inclusive; `from - 1` when empty). */
  readonly to: number;
}

export interface TerminalExportOptions {
  /** First buffer line to export (inclusive). Defaults to 0. */
  readonly from?: number;
  /** Last buffer line to export (inclusive). Defaults to the buffer end. */
  readonly to?: number;
  /** Hard cap on UTF-8 bytes of `text`. Defaults to 262144. */
  readonly maxBytes?: number;
  /**
   * Scrollback lines the terminal keeps. When set and the buffer holds
   * `viewportRows + scrollbackLimit` lines, older history has scrolled
   * off and `capped` reports it.
   */
  readonly scrollbackLimit?: number;
  /** Viewport rows for the fullness check. Defaults to 24. */
  readonly viewportRows?: number;
}

export interface TerminalExportPayload {
  readonly text: string;
  readonly lines: TerminalExportRange;
  /** True when the byte cap cut the text short. */
  readonly truncated: boolean;
  /** True when the scrollback is full and older history is unavailable. */
  readonly capped: boolean;
  /** Human label of the exact range, e.g. "lines 0–199 of 200". */
  readonly label: string;
  /** Explicit note when truncated and/or capped, else null. */
  readonly note: string | null;
}

export const TERMINAL_EXPORT_DEFAULTS = {
  maxBytes: 262144,
  viewportRows: 24,
} as const;

/** CSI/OSC/charset sequences. Lines from `translateToString` rarely carry any; pasted or replayed text can. */
const ANSI_SEQUENCE = new RegExp(
  "\\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)" + // OSC ... BEL|ST
    "|\\u001B\\([0-9A-Z]" + // charset selection
    "|\\u001B\\[[0-?]*[ -/]*[@-~]" + // CSI
    "|\\u001B[@-Z\\\\-_]", // Fe escape + single shifts
  "g",
);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Longest leading slice of `bytes` that decodes to whole characters. */
function wholeCharacterPrefix(bytes: Uint8Array, cap: number): Uint8Array {
  let end = Math.min(cap, bytes.length);
  // Walk back to the start of the character the cut lands inside, if any.
  let start = end;
  while (start > 0 && isContinuationByte(bytes[start - 1] as number)) start -= 1;
  if (start > 0 && start < end) {
    // The last character starts at start - 1: fewer bytes than its lead
    // promises means the cut split the character.
    const lead = bytes[start - 1] as number;
    const expected =
      lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 1;
    if (end - (start - 1) < expected) end = start - 1;
  }
  return bytes.slice(0, end);
}

/** Cut `text` to `cap` UTF-8 bytes on a character boundary. */
function truncateToBytes(text: string, cap: number): { text: string; cut: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.length <= cap) return { text, cut: false };
  return { text: decoder.decode(wholeCharacterPrefix(bytes, Math.max(0, cap))), cut: true };
}

export function exportLines(
  buffer: TerminalTextBuffer,
  options: TerminalExportOptions = {},
): TerminalExportPayload {
  const length = Math.max(0, buffer.length);
  const maxBytes = Math.max(0, options.maxBytes ?? TERMINAL_EXPORT_DEFAULTS.maxBytes);
  const from = Math.min(Math.max(0, options.from ?? 0), length);
  const to = Math.min(Math.max(options.to ?? length - 1, from - 1), length - 1);

  const lines: string[] = [];
  for (let index = from; index <= to; index += 1) {
    const line = buffer.getLine(index);
    lines.push(line === undefined ? "" : line.replace(ANSI_SEQUENCE, ""));
  }
  const joined = lines.join("\n");
  const { text, cut } = truncateToBytes(joined, maxBytes);

  // Last line with exported text: each newline closes a line, but a cut
  // right after a newline leaves the next line empty.
  let lastLine = from - 1;
  if (text.length > 0) {
    lastLine = from;
    for (const char of text) {
      if (char === "\n") lastLine += 1;
    }
    if (text.endsWith("\n")) lastLine -= 1;
  }
  // A cut is only partial when the last line is cut mid-line: a cut on a
  // line boundary (or right after a newline) keeps whole lines.
  const partial =
    cut && text.length > 0 && !text.endsWith("\n") && joined[text.length] !== "\n";

  const scrollbackLimit = options.scrollbackLimit;
  const viewportRows = options.viewportRows ?? TERMINAL_EXPORT_DEFAULTS.viewportRows;
  const capped =
    scrollbackLimit !== undefined && scrollbackLimit >= 0 && length >= viewportRows + scrollbackLimit;

  const notes: string[] = [];
  if (capped && scrollbackLimit !== undefined) {
    notes.push(`scrollback capped at ${scrollbackLimit} lines — older history unavailable`);
  }
  if (cut) notes.push(`transcript cut at ${maxBytes} bytes`);

  const label =
    to < from
      ? "no lines in buffer"
      : lastLine < from
        ? "no lines exported"
        : `lines ${from}–${lastLine}${partial ? " (partial)" : ""} of ${length}`;
  return {
    text,
    lines: { from, to: lastLine },
    truncated: cut,
    capped,
    label,
    note: notes.length === 0 ? null : notes.join("; "),
  };
}
