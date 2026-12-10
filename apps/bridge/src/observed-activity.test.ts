import { describe, expect, it } from "vitest";
import { classifyScreen, createObserver, type ScreenSession } from "./observed-activity.js";

// Lines captured from live tiles on 2026-11-22, trimmed to the rows that decide.
const claudeBusy = ["✻ Zigzagging… (24s)", "❯", "⏵⏵ auto mode on · esc to interrupt"];
const claudeDone = ["✻ Churned for 1m 37s · done 3:28 PM", "❯", "⏵⏵ auto mode on (shift+tab to cycle)"];
const codexBusy = ["• Working (1s • esc to interrupt)", "› Ask Codex to do anything"];
const codexDone = ["Worked for 12s • 3:34 PM", "› Ask Codex to do anything"];
const codexIdleFind = ["› Ask Codex to do anything", "Find:", "Type to find · esc cancel"];
const grokBusy = ["- Waiting for response…                 0.3s ↓2.01k", ">"];
const grokRetrying = ["| Connection failed | Retrying (attempt 2)   1m9s ↓2.01k", ">"];
const grokDone = ["Worked for 2m12s", ">", "Grok 4.7 (high) · always-approve · 2.0k / 256k"];
const museBusy = ["◈ Thinking", "❯"];
const museBusyTimed = ["◇ Thinking (26s · esc to interrupt)", "❯"];
const opencodeBusy = ["┃  Build · MiMo-V2.6-Flash Free", "esc interrupt            $0.00"];
const museIdle = ["⚠ Usage nearly exhausted · week: 1% left · resets 6:00 PM · /usage", "❯"];
const antigravityIdle = ["> Auto mode: edits & safe commands auto-approve", "agy 0% of 1,048,576"];

describe("classifyScreen", () => {
  it("reads a running turn as working for each CLI", () => {
    for (const lines of [claudeBusy, codexBusy, grokBusy, grokRetrying, museBusy, museBusyTimed, opencodeBusy]) {
      expect(classifyScreen(lines).state).toBe("working");
    }
  });

  it("reads a finished turn as done", () => {
    expect(classifyScreen(claudeDone).state).toBe("done");
    expect(classifyScreen(codexDone).state).toBe("done");
    expect(classifyScreen(grokDone).state).toBe("done");
  });

  it("does not call an idle tile working", () => {
    // Codex's Find dialog says "esc cancel", which is not a running turn.
    expect(classifyScreen(codexIdleFind).state).toBe("idle");
    expect(classifyScreen(museIdle).state).toBe("idle");
    expect(classifyScreen(antigravityIdle).state).toBe("idle");
    expect(classifyScreen(["the worker wrote: we worked for 3 hours on this"]).state).toBe("idle");
  });

  it("a busy marker wins over a stale completion line still on screen", () => {
    expect(classifyScreen([...codexDone, ...codexBusy]).state).toBe("working");
  });

  it("reads a prompt waiting on the user as needs-input", () => {
    expect(classifyScreen(["Allow this command?", "Press enter to confirm"]).state).toBe("needs-input");
    expect(classifyScreen(["Run tests? (y/n)"]).state).toBe("needs-input");
  });
});

describe("observer", () => {
  const session = (id: string): ScreenSession => ({ id, alive: true });

  it("keeps a tile working through a brief repaint gap, but a completion line ends it at once", async () => {
    const screens: Record<string, string[] | null> = { a: codexBusy };
    let now = 1_000_000;
    const observer = createObserver({
      listSessions: async () => [session("a")],
      readScreen: async () => screens.a ?? null,
      now: () => now,
      graceMs: 2500,
    });
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("working");
    screens.a = ["› Ask Codex to do anything"];
    now += 1000;
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("working"); // within the grace window
    screens.a = codexDone;
    now += 1000;
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("done"); // a completion line is definitive
  });

  it("calls a turn done when a working tile goes quiet with no completion line, until the next turn", async () => {
    let screen: string[] = codexBusy;
    let now = 1_000_000;
    const observer = createObserver({ listSessions: async () => [session("a")], readScreen: async () => screen, now: () => now });
    await observer.sweep();
    screen = ["› Ask Codex to do anything"];
    now += 3000;
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("done");
    now += 600_000;
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("done");
    screen = codexBusy;
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("working");
  });

  it("stays working while the answer streams after the busy line has scrolled out of view", async () => {
    // Codex, captured 2026-11-22: the busy line leaves the bottom rows about a second in; the screen keeps changing until the turn ends.
    let screen: string[] = codexBusy;
    let now = 1_000_000;
    const observer = createObserver({ listSessions: async () => [session("a")], readScreen: async () => screen, now: () => now });
    await observer.sweep();
    for (let i = 0; i < 8; i += 1) {
      screen = ["answer line " + i, "› Ask Codex to do anything"];
      now += 1000;
      await observer.sweep();
      expect(observer.snapshot()[0]!.state).toBe("working");
    }
    screen = ["answer line 7", "Worked for 9s • 3:34 PM", "› Ask Codex to do anything"];
    now += 1000;
    await observer.sweep(); // the completion line landing is itself a change
    now += 1000;
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("done");
  });

  it("ignores markers far up in scrollback and reads a blank tile as idle", async () => {
    const filler = Array.from({ length: 30 }, (_, i) => "line " + i);
    expect(classifyScreen([...codexBusy, ...claudeDone, ...filler]).state).toBe("idle");
    const observer = createObserver({ listSessions: async () => [session("a")], readScreen: async () => [] });
    await observer.sweep();
    expect(observer.snapshot()[0]!.state).toBe("idle");
  });

  it("says unknown only when the screen cannot be read", async () => {
    const observer = createObserver({
      listSessions: async () => [session("a")],
      readScreen: async () => null,
      now: () => 1_000_000,
    });
    await observer.sweep();
    expect(observer.snapshot()[0]).toMatchObject({ state: "unknown", detail: "Screen unreadable" });
  });

  it("drops a tile that is gone and holds still when the runtime cannot be asked", async () => {
    let listed: readonly ScreenSession[] | null = [session("a")];
    const observer = createObserver({
      listSessions: async () => listed,
      readScreen: async () => codexDone,
      now: () => 1_000_000,
    });
    await observer.sweep();
    expect(observer.snapshot()).toHaveLength(1);
    listed = [];
    await observer.sweep();
    expect(observer.snapshot()).toHaveLength(0);
    listed = null;
    await observer.sweep();
    expect(observer.snapshot()).toHaveLength(0);
  });

  it("does not let an overlapping sweep double-read", async () => {
    let reads = 0;
    let release: () => void = () => {};
    const observer = createObserver({
      listSessions: async () => [session("a")],
      readScreen: () => new Promise((resolve) => { reads += 1; release = () => resolve(codexBusy); }),
    });
    const first = observer.sweep();
    await Promise.resolve();
    await observer.sweep();
    release();
    await first;
    expect(reads).toBe(1);
  });
});
