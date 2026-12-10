import { describe, expect, it } from "vitest";
import {
  createMatchScanner,
  findMatches,
  stepMatchIndex,
  type TerminalTextBuffer,
} from "./terminalSearch";

function bufferOf(lines: string[]): TerminalTextBuffer {
  return {
    length: lines.length,
    getLine: (index: number) => lines[index],
  };
}

describe("findMatches", () => {
  it("finds case-insensitive matches with cell columns by default", () => {
    const found = findMatches(bufferOf(["Error one", "ok line", "ERROR two"]), "error");
    expect(found.truncated).toBe(false);
    expect(found.matches).toEqual([
      { line: 0, start: 0, end: 5 },
      { line: 2, start: 0, end: 5 },
    ]);
  });

  it("honours the case toggle", () => {
    const buffer = bufferOf(["Error one", "ERROR two"]);
    expect(findMatches(buffer, "error", { caseSensitive: true }).matches).toEqual([]);
    expect(findMatches(buffer, "Error", { caseSensitive: true }).matches).toEqual([
      { line: 0, start: 0, end: 5 },
    ]);
  });

  it("finds several non-overlapping matches on one line", () => {
    const found = findMatches(bufferOf(["aa aa aa"]), "aa");
    expect(found.matches).toEqual([
      { line: 0, start: 0, end: 2 },
      { line: 0, start: 3, end: 5 },
      { line: 0, start: 6, end: 8 },
    ]);
  });

  it("consumes plain buffer lines as-is", () => {
    // The buffer abstraction hands over translateToString output, which is
    // already ANSI-free: the searcher must not strip or reinterpret it.
    const found = findMatches(bufferOf(["[31mred[0m plain"]), "[31m");
    expect(found.matches).toEqual([{ line: 0, start: 0, end: 4 }]);
  });

  it("counts wide characters as two cells", () => {
    // "a中b": 中 occupies cells 1-2, b sits at cell 3.
    const found = findMatches(bufferOf(["a中b"]), "b");
    expect(found.matches).toEqual([{ line: 0, start: 3, end: 4 }]);
    const wide = findMatches(bufferOf(["a中b"]), "中");
    expect(wide.matches).toEqual([{ line: 0, start: 1, end: 3 }]);
  });

  it("counts combining marks as zero width", () => {
    // "éx" spelled e + combining acute: x sits at cell 1.
    const found = findMatches(bufferOf(["éx"]), "x");
    expect(found.matches).toEqual([{ line: 0, start: 1, end: 2 }]);
  });

  it("matches Unicode case-insensitively", () => {
    const found = findMatches(bufferOf(["STRASSE", "Straße here"]), "straße");
    expect(found.matches).toHaveLength(1);
    expect(found.matches[0]).toEqual({ line: 1, start: 0, end: 6 });
  });

  it("returns no matches for zero hits or an empty query", () => {
    const buffer = bufferOf(["one", "two"]);
    expect(findMatches(buffer, "zzz")).toEqual({ matches: [], truncated: false });
    expect(findMatches(buffer, "")).toEqual({ matches: [], truncated: false });
    expect(findMatches(bufferOf([]), "x")).toEqual({ matches: [], truncated: false });
  });

  it("skips lines the buffer cannot provide", () => {
    const buffer: TerminalTextBuffer = {
      length: 3,
      getLine: (index: number) => (index === 1 ? undefined : "hit"),
    };
    const found = findMatches(buffer, "hit");
    expect(found.matches).toEqual([
      { line: 0, start: 0, end: 3 },
      { line: 2, start: 0, end: 3 },
    ]);
  });

  it("caps matches at maxMatches and flags truncation", () => {
    const buffer = bufferOf(Array.from({ length: 10 }, () => "hit hit"));
    const found = findMatches(buffer, "hit", { maxMatches: 5 });
    expect(found.matches).toHaveLength(5);
    expect(found.truncated).toBe(true);
    expect(found.matches[4]).toEqual({ line: 2, start: 0, end: 3 });
  });
});

describe("createMatchScanner", () => {
  it("scans at most linesPerChunk lines per pump and matches single-shot", () => {
    const lines = ["alpha", "beta alpha", "gamma", "alpha beta", "delta"];
    const buffer = bufferOf(lines);
    const scanner = createMatchScanner(buffer, "alpha", { linesPerChunk: 2 });
    expect(scanner.done).toBe(false);
    scanner.next();
    expect(scanner.done).toBe(false);
    scanner.next();
    expect(scanner.done).toBe(false);
    scanner.next();
    expect(scanner.done).toBe(true);
    expect(scanner.result()).toEqual(findMatches(buffer, "alpha"));
  });

  it("stops early once the match bound is hit", () => {
    const buffer = bufferOf(Array.from({ length: 20 }, () => "hit"));
    const scanner = createMatchScanner(buffer, "hit", { maxMatches: 3, linesPerChunk: 2 });
    scanner.next();
    expect(scanner.done).toBe(false);
    scanner.next();
    expect(scanner.done).toBe(true);
    const found = scanner.result();
    expect(found.matches).toHaveLength(3);
    expect(found.truncated).toBe(true);
  });

  it("an unfinished scanner reports nothing yet", () => {
    const scanner = createMatchScanner(bufferOf(["a", "b"]), "a", { linesPerChunk: 1 });
    expect(scanner.result()).toEqual({ matches: [], truncated: false });
    scanner.next();
    expect(scanner.result()).toEqual({ matches: [], truncated: false });
    scanner.next();
    expect(scanner.result()).toEqual({
      matches: [{ line: 0, start: 0, end: 1 }],
      truncated: false,
    });
  });
});

describe("cell-exact matches via the optional cell adapter", () => {
  const cellsOf = (rows: string[][]): TerminalTextBuffer => ({
    length: rows.length,
    getLine: (index: number) => rows[index]?.join(""),
    getCells: (index: number) => rows[index],
  });

  it("maps a combining-only match to its base cell", () => {
    // xterm stores e + U+0301 in ONE cell; the mark alone must highlight it.
    const buffer = cellsOf([["é", "x"]]);
    expect(findMatches(buffer, "x").matches).toEqual([{ line: 0, start: 1, end: 2 }]);
    expect(findMatches(buffer, "́").matches).toEqual([{ line: 0, start: 0, end: 1 }]);
  });

  it("covers wide cells through their continuations", () => {
    const buffer = cellsOf([["a", "中", "", "b"]]);
    expect(findMatches(buffer, "中").matches).toEqual([{ line: 0, start: 1, end: 3 }]);
    expect(findMatches(buffer, "b").matches).toEqual([{ line: 0, start: 3, end: 4 }]);
  });

  it("maps casefold expansion back to the source cell", () => {
    // U+0130 lowercases to TWO chars (i + U+0307): both belong to cell 0.
    const buffer = cellsOf([["İ", "x"]]);
    expect(findMatches(buffer, "i").matches).toEqual([{ line: 0, start: 0, end: 1 }]);
    expect(findMatches(buffer, "i̇").matches).toEqual([{ line: 0, start: 0, end: 1 }]);
    expect(findMatches(buffer, "̇").matches).toEqual([{ line: 0, start: 0, end: 1 }]);
  });

  it("falls back to the string path per line without cells", () => {
    const buffer: TerminalTextBuffer = {
      length: 2,
      getLine: (index: number) => ["cell hit", "plain hit"][index],
      getCells: (index: number) => (index === 0 ? [..."cell hit"] : undefined),
    };
    expect(findMatches(buffer, "hit").matches).toEqual([
      { line: 0, start: 5, end: 8 },
      { line: 1, start: 6, end: 9 },
    ]);
  });
});

describe("grapheme-correct string fallback", () => {
  it("attaches combining marks beyond U+0300-036F to their base", () => {
    // U+1DC0 (combining dotted grave) and U+20D7 (combining vector above).
    expect(findMatches(bufferOf(["a᷀b"]), "b").matches).toEqual([
      { line: 0, start: 1, end: 2 },
    ]);
    expect(findMatches(bufferOf(["a⃗b"]), "b").matches).toEqual([
      { line: 0, start: 1, end: 2 },
    ]);
  });

  it("highlights the base glyph for a combining-only query", () => {
    expect(findMatches(bufferOf(["éx"]), "́").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
  });

  it("maps casefold expansion back to the original glyph", () => {
    expect(findMatches(bufferOf(["İx"]), "i").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
    expect(findMatches(bufferOf(["İx"]), "i̇").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
    expect(findMatches(bufferOf(["İx"]), "̇").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
  });
});

describe("context-sensitive casefold parity", () => {
  it("matches Greek sigma without the final-sigma rule (string path)", () => {
    // Whole-string "ΟΣ".toLowerCase() is "ος" (final ς); the line folds
    // per code point to "οσ". The query must fold the same way as the line.
    expect(findMatches(bufferOf(["ΟΣ"]), "ΟΣ").matches).toEqual([
      { line: 0, start: 0, end: 2 },
    ]);
    expect(findMatches(bufferOf(["ΟΣ"]), "οσ").matches).toEqual([
      { line: 0, start: 0, end: 2 },
    ]);
    expect(findMatches(bufferOf(["οσ"]), "ΟΣ").matches).toEqual([
      { line: 0, start: 0, end: 2 },
    ]);
  });

  it("matches Greek sigma without the final-sigma rule (cell path)", () => {
    const buffer: TerminalTextBuffer = {
      length: 1,
      getLine: () => "ΟΣ",
      getCells: () => ["Ο", "Σ"],
    };
    expect(findMatches(buffer, "ΟΣ").matches).toEqual([
      { line: 0, start: 0, end: 2 },
    ]);
    expect(findMatches(buffer, "οσ").matches).toEqual([
      { line: 0, start: 0, end: 2 },
    ]);
  });

  it("matches İ against its i + dot expansion both ways", () => {
    // U+0130 folds (per code point AND whole-string) to i + U+0307; pin
    // that the shared fold keeps query and line identical either way round.
    expect(findMatches(bufferOf(["İ"]), "i̇").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
    expect(findMatches(bufferOf(["i̇"]), "İ").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
    const cells: TerminalTextBuffer = {
      length: 1,
      getLine: () => "İ",
      getCells: () => ["İ"],
    };
    expect(findMatches(cells, "i̇").matches).toEqual([
      { line: 0, start: 0, end: 1 },
    ]);
  });
});

describe("stepMatchIndex", () => {
  it("wraps in both directions", () => {
    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(1, 3, -1)).toBe(0);
  });

  it("starts before the first match and reports an empty list", () => {
    expect(stepMatchIndex(-1, 3, 1)).toBe(0);
    expect(stepMatchIndex(-1, 3, -1)).toBe(2);
    expect(stepMatchIndex(-1, 0, 1)).toBe(-1);
    expect(stepMatchIndex(0, 0, -1)).toBe(-1);
  });
});
