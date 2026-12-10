import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { colorSchemeReport, watchColorSchemeMode } from "./colorSchemeReport";

const write = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, resolve));

describe("colorSchemeReport", () => {
  it("reports light for Celestial and dark for Night Circuit and Dusk Glass", () => {
    expect(colorSchemeReport("celestial")).toBe("\x1b[?997;2n");
    expect(colorSchemeReport("night-circuit")).toBe("\x1b[?997;1n");
    expect(colorSchemeReport("dusk")).toBe("\x1b[?997;1n");
  });
});

describe("watchColorSchemeMode", () => {
  it("sees mode 2031 turned on and off, alone or among other modes", async () => {
    const term = new Terminal({ allowProposedApi: true });
    const seen: boolean[] = [];
    const watcher = watchColorSchemeMode(term, (enabled) => seen.push(enabled));
    await write(term, "\x1b[?1004h\x1b[?2004;2031h");
    await write(term, "\x1b[?2031l");
    await write(term, "\x1b[?25h");
    expect(seen).toEqual([true, false]);
    watcher.dispose();
    await write(term, "\x1b[?2031h");
    expect(seen).toEqual([true, false]);
    term.dispose();
  });

  it("is a no-op on a terminal stand-in without a parser", () => {
    expect(() => watchColorSchemeMode({} as Terminal, () => {}).dispose()).not.toThrow();
  });
});
