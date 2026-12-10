import { describe, expect, it } from "vitest";
import { exportLines } from "./terminalExport";
import type { TerminalTextBuffer } from "./terminalSearch";

function bufferOf(lines: string[]): TerminalTextBuffer {
  return {
    length: lines.length,
    getLine: (index: number) => lines[index],
  };
}

describe("exportLines", () => {
  it("serializes the whole buffer with its exact range and label", () => {
    const payload = exportLines(bufferOf(["one", "two", "three"]));
    expect(payload.text).toBe("one\ntwo\nthree");
    expect(payload.lines).toEqual({ from: 0, to: 2 });
    expect(payload.truncated).toBe(false);
    expect(payload.capped).toBe(false);
    expect(payload.label).toBe("lines 0–2 of 3");
    expect(payload.note).toBeNull();
  });

  it("exports an explicit sub-range, clamped to the buffer", () => {
    const payload = exportLines(bufferOf(["a", "b", "c", "d"]), { from: 1, to: 99 });
    expect(payload.text).toBe("b\nc\nd");
    expect(payload.lines).toEqual({ from: 1, to: 3 });
    expect(payload.label).toBe("lines 1–3 of 4");
  });

  it("reports an empty buffer honestly", () => {
    const payload = exportLines(bufferOf([]));
    expect(payload.text).toBe("");
    expect(payload.lines).toEqual({ from: 0, to: -1 });
    expect(payload.truncated).toBe(false);
    expect(payload.capped).toBe(false);
    expect(payload.label).toBe("no lines in buffer");
    expect(payload.note).toBeNull();
  });

  it("strips ANSI sequences but keeps the text", () => {
    const payload = exportLines(
      bufferOf(["\u001B[31mred\u001B[0m plain", "\u001B[2K\u001B[1Gcursor", "\u001B]0;title\u0007osc"]),
    );
    expect(payload.text).toBe("red plain\ncursor\nosc");
  });

  it("cuts at the byte cap without splitting a code point", () => {
    // "ab中cd": 中 is 3 bytes (offsets 2-4). A 4-byte cap lands mid-character.
    const payload = exportLines(bufferOf(["ab中cd", "second"]), { maxBytes: 4 });
    expect(payload.text).toBe("ab");
    expect(payload.truncated).toBe(true);
    expect(payload.lines).toEqual({ from: 0, to: 0 });
    expect(payload.note).toContain("4 bytes");
  });

  it("keeps whole multi-byte characters under the cap", () => {
    const payload = exportLines(bufferOf(["ab中cd"]), { maxBytes: 5 });
    expect(payload.text).toBe("ab中");
    expect(payload.truncated).toBe(true);
  });

  it("leaves text alone when it fits the cap", () => {
    const payload = exportLines(bufferOf(["short"]), { maxBytes: 1024 });
    expect(payload.text).toBe("short");
    expect(payload.truncated).toBe(false);
    expect(payload.note).toBeNull();
  });

  it("flags a full scrollback as capped with an explicit note", () => {
    const lines = Array.from({ length: 24 + 2000 }, (_, index) => `line ${index}`);
    const payload = exportLines(bufferOf(lines), {
      scrollbackLimit: 2000,
      viewportRows: 24,
    });
    expect(payload.capped).toBe(true);
    expect(payload.note).toContain("2000");
    expect(payload.note).toContain("older history unavailable");
    expect(payload.lines).toEqual({ from: 0, to: 2023 });
  });

  it("leaves a non-full scrollback uncapped", () => {
    const payload = exportLines(bufferOf(["a", "b"]), {
      scrollbackLimit: 2000,
      viewportRows: 24,
    });
    expect(payload.capped).toBe(false);
    expect(payload.note).toBeNull();
  });

  it("labels the actual final range after a mid-line cut", () => {
    const payload = exportLines(bufferOf(["ab中cd", "second"]), { maxBytes: 4 });
    expect(payload.text).toBe("ab");
    expect(payload.lines).toEqual({ from: 0, to: 0 });
    expect(payload.label).toBe("lines 0–0 (partial) of 2");
    expect(payload.truncated).toBe(true);
  });

  it("omits the partial marker when the cut lands on a line boundary", () => {
    const payload = exportLines(bufferOf(["ab", "second"]), { maxBytes: 2 });
    expect(payload.text).toBe("ab");
    expect(payload.lines).toEqual({ from: 0, to: 0 });
    expect(payload.label).toBe("lines 0–0 of 2");
    expect(payload.truncated).toBe(true);
    expect(payload.note).toContain("2 bytes");
  });

  it("ends the range at the last line with text when cut after a newline", () => {
    const payload = exportLines(bufferOf(["ab", "cd"]), { maxBytes: 3 });
    expect(payload.text).toBe("ab\n");
    expect(payload.lines).toEqual({ from: 0, to: 0 });
    expect(payload.label).toBe("lines 0–0 of 2");
  });

  it("reports a fully cut transcript honestly", () => {
    const payload = exportLines(bufferOf(["ab", "cd"]), { maxBytes: 0 });
    expect(payload.text).toBe("");
    expect(payload.lines).toEqual({ from: 0, to: -1 });
    expect(payload.truncated).toBe(true);
    expect(payload.label).toBe("no lines exported");
  });

  it("combines the capped and truncated notes", () => {
    const lines = Array.from({ length: 24 + 2000 }, () => "x".repeat(100));
    const payload = exportLines(bufferOf(lines), {
      maxBytes: 10,
      scrollbackLimit: 2000,
      viewportRows: 24,
    });
    expect(payload.capped).toBe(true);
    expect(payload.truncated).toBe(true);
    expect(payload.note).toContain("older history unavailable");
    expect(payload.note).toContain("10 bytes");
  });
});
