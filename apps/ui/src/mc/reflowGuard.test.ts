import { describe, it, expect, vi } from "vitest";
import {
  MIN_TILE_LAYOUT_WIDTH,
  clearAlternateFrame,
  createRepaintNudge,
  evaluateReflow,
  evaluateTileLayout,
} from "./reflowGuard";

describe("evaluateReflow", () => {
  const MIN_WIDTH = 480;

  it("tiny width arms reset (returns false, nextReflowWidth = 0)", () => {
    const res = evaluateReflow(100, 800, MIN_WIDTH);
    expect(res.shouldReflow).toBe(false);
    expect(res.nextReflowWidth).toBe(0);
  });

  it("same-width-after-arm reflows (returns true, nextReflowWidth = 800)", () => {
    // When lastReflowWidth was reset to 0, restoring to the previous size (800) should reflow
    const res = evaluateReflow(800, 0, MIN_WIDTH);
    expect(res.shouldReflow).toBe(true);
    expect(res.nextReflowWidth).toBe(800);
  });

  it("jitter of less than threshold does not reflow", () => {
    const res1 = evaluateReflow(808, 800, MIN_WIDTH);
    expect(res1.shouldReflow).toBe(false);
    expect(res1.nextReflowWidth).toBe(800);

    const res2 = evaluateReflow(792, 800, MIN_WIDTH);
    expect(res2.shouldReflow).toBe(false);
    expect(res2.nextReflowWidth).toBe(800);
  });

  it("resize larger than threshold does reflow", () => {
    const res = evaluateReflow(830, 800, MIN_WIDTH);
    expect(res.shouldReflow).toBe(true);
    expect(res.nextReflowWidth).toBe(830);
  });
});

describe("evaluateTileLayout", () => {
  it("skips the dockview placeholder width and arms so the exact restore lays out again", () => {
    const armed = evaluateTileLayout(100, 600, { width: 800, height: 600 });
    expect(armed).toEqual({ shouldLayout: false, next: null });
    expect(evaluateTileLayout(800, 600, armed.next)).toEqual({
      shouldLayout: true,
      next: { width: 800, height: 600 },
    });
    expect(evaluateTileLayout(MIN_TILE_LAYOUT_WIDTH, 600, null).shouldLayout).toBe(false);
    expect(evaluateTileLayout(MIN_TILE_LAYOUT_WIDTH + 1, 600, null).shouldLayout).toBe(true);
  });

  it("ignores sub-cell jitter but lets drift accumulate against the last laid-out size", () => {
    const last = { width: 800, height: 600 };
    expect(evaluateTileLayout(804, 603, last)).toEqual({ shouldLayout: false, next: last });
    expect(evaluateTileLayout(806, 600, last).shouldLayout).toBe(true);
    expect(evaluateTileLayout(800, 606, last).shouldLayout).toBe(true);
  });

  it("rejects non-finite and zero-height pushes", () => {
    expect(evaluateTileLayout(Number.NaN, 600, null).shouldLayout).toBe(false);
    expect(evaluateTileLayout(800, 0, null).shouldLayout).toBe(false);
  });
});

describe("clearAlternateFrame", () => {
  function fake(type?: "normal" | "alternate") {
    const term = {
      buffer: type ? { active: { type } } : undefined,
      clear: vi.fn(),
      write: vi.fn(),
    };
    return term;
  }

  it("blanks an alternate-buffer frame and leaves a normal buffer alone", () => {
    const alt = fake("alternate");
    clearAlternateFrame(alt);
    expect(alt.clear).toHaveBeenCalledTimes(1);
    expect(alt.write).toHaveBeenCalledWith("\x1b[2J\x1b[H");

    const normal = fake("normal");
    clearAlternateFrame(normal);
    expect(normal.clear).not.toHaveBeenCalled();
    expect(normal.write).not.toHaveBeenCalled();

    const missing = fake();
    clearAlternateFrame(missing);
    expect(missing.clear).not.toHaveBeenCalled();
  });
});

describe("createRepaintNudge", () => {
  function harness(extra?: { needsFullRepaint?: () => boolean; beforePair?: () => void }) {
    const sent: Array<[number, number]> = [];
    const timers: Array<{ fn: () => void; ms: number; id: number }> = [];
    let nextId = 1;
    const nudge = createRepaintNudge((c, r) => sent.push([c, r]), {
      needsFullRepaint: extra?.needsFullRepaint,
      beforePair: extra?.beforePair,
      setTimeoutFn: (fn, ms) => {
        const id = nextId++;
        timers.push({ fn, ms, id });
        return id;
      },
      clearTimeoutFn: (id) => {
        const i = timers.findIndex((t) => t.id === id);
        if (i >= 0) timers.splice(i, 1);
      },
    });
    const fire = () => {
      const t = timers.shift();
      t?.fn();
    };
    return { nudge, sent, timers, fire };
  }

  it("nudges cols-1 then cols when the layout passed through an intermediate grid and ended where the pty is", () => {
    const h = harness();
    h.nudge.ptySized({ cols: 85, rows: 82 });
    h.nudge.layoutPushed({ cols: 13, rows: 82 });
    h.nudge.layoutPushed({ cols: 85, rows: 82 });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(150);
    h.fire();
    expect(h.sent).toEqual([[84, 82]]);
    expect(h.timers[0].ms).toBe(50);
    h.fire();
    expect(h.sent).toEqual([[84, 82], [85, 82]]);
  });

  it("stays quiet when a real pty_resize went out, and when nothing intermediate happened", () => {
    const h = harness();
    h.nudge.ptySized({ cols: 85, rows: 82 });
    h.nudge.layoutPushed({ cols: 90, rows: 82 });
    h.nudge.ptySized({ cols: 90, rows: 82 });
    h.fire();
    expect(h.sent).toEqual([]);
    h.nudge.layoutPushed({ cols: 90, rows: 82 });
    h.fire();
    expect(h.sent).toEqual([]);
  });

  it("emits the nudge pair when a resize lands on a new size and a full repaint is required", () => {
    const events: string[] = [];
    const h = harness({
      needsFullRepaint: () => true,
      beforePair: () => events.push("clear"),
    });
    h.nudge.ptySized({ cols: 85, rows: 82 });
    h.nudge.layoutPushed({ cols: 90, rows: 82 });
    // The runtime already accepted the new size. One pty_resize is not enough
    // for an alternate-buffer TUI, so the pair still goes out as two events.
    h.nudge.ptySized({ cols: 90, rows: 82 });
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(150);
    h.fire();
    expect(events).toEqual(["clear"]);
    expect(h.sent).toEqual([[89, 82]]);
    expect(h.timers[0].ms).toBe(50);
    h.fire();
    expect(h.sent).toEqual([[89, 82], [90, 82]]);
    expect(events).toEqual(["clear"]);
  });

  it("does not clear or nudge a new size when no full repaint is required", () => {
    const events: string[] = [];
    const h = harness({ beforePair: () => events.push("clear") });
    h.nudge.ptySized({ cols: 85, rows: 82 });
    h.nudge.layoutPushed({ cols: 90, rows: 82 });
    h.nudge.ptySized({ cols: 90, rows: 82 });
    h.fire();
    expect(h.sent).toEqual([]);
    expect(events).toEqual([]);
  });

  it("never nudges before the pty grid is known (spawn path) and not after dispose", () => {
    const h = harness();
    h.nudge.layoutPushed({ cols: 13, rows: 24 });
    h.nudge.layoutPushed({ cols: 80, rows: 24 });
    expect(h.timers).toHaveLength(0);
    h.nudge.ptySized({ cols: 80, rows: 24 });
    h.nudge.layoutPushed({ cols: 13, rows: 24 });
    h.nudge.layoutPushed({ cols: 80, rows: 24 });
    h.nudge.dispose();
    expect(h.timers).toHaveLength(0);
    expect(h.sent).toEqual([]);
  });

  it("only the last push arms the settle timer", () => {
    const h = harness();
    h.nudge.ptySized({ cols: 85, rows: 82 });
    h.nudge.layoutPushed({ cols: 13, rows: 82 });
    h.nudge.layoutPushed({ cols: 40, rows: 82 });
    h.nudge.layoutPushed({ cols: 85, rows: 82 });
    expect(h.timers).toHaveLength(1);
  });
});
