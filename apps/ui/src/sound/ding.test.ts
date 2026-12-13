import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DING_ENABLED_KEY, dingForTests, getDingEnabled, installDingUnlock, playDing, setDingEnabled, subscribeDingEnabled,
} from "./ding";

class FakeParam {
  events: Array<[string, number, number]> = [];
  setValueAtTime(value: number, at: number) { this.events.push(["set", value, at]); }
  exponentialRampToValueAtTime(value: number, at: number) { this.events.push(["ramp", value, at]); }
}

class FakeContext {
  static made: FakeContext[] = [];
  state: "suspended" | "running" = "running";
  currentTime = 10;
  destination = {};
  gains: Array<{ gain: FakeParam }> = [];
  tones: Array<{ frequency: FakeParam; startedAt: number; stoppedAt: number }> = [];
  resume = vi.fn(async () => { this.state = "running"; });
  constructor() { FakeContext.made.push(this); }
  createGain() {
    const node = { gain: new FakeParam(), connect: () => undefined, disconnect: () => undefined };
    this.gains.push(node);
    return node;
  }
  createOscillator() {
    const node = {
      type: "", frequency: new FakeParam(), startedAt: -1, stoppedAt: -1, connect: () => undefined,
      start(at: number) { node.startedAt = at; },
      stop(at: number) { node.stoppedAt = at; },
    };
    this.tones.push(node);
    return node;
  }
}

function installBrowser(saved?: string, withAudio = true) {
  const values = new Map<string, string>();
  if (saved !== undefined) values.set(DING_ENABLED_KEY, saved);
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const browserWindow = {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => { listeners.get(type)?.delete(listener); },
    ...(withAudio ? { AudioContext: FakeContext } : {}),
  };
  vi.stubGlobal("window", browserWindow);
  return {
    values,
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    fire(type: string, event: unknown = {}) { for (const listener of [...(listeners.get(type) ?? [])]) listener(event); },
  };
}

beforeEach(() => {
  dingForTests.reset();
  FakeContext.made = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the ding preference", () => {
  it("is on by default and remembers being switched off", () => {
    const browser = installBrowser();
    expect(getDingEnabled()).toBe(true);
    const heard = vi.fn();
    subscribeDingEnabled(heard);
    setDingEnabled(false);
    expect(getDingEnabled()).toBe(false);
    expect(browser.values.get(DING_ENABLED_KEY)).toBe("0");
    expect(heard).toHaveBeenCalledTimes(1);
    setDingEnabled(false);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("reads a saved choice and follows a change made in another tab", () => {
    const browser = installBrowser("0");
    expect(getDingEnabled()).toBe(false);
    const heard = vi.fn();
    subscribeDingEnabled(heard);
    browser.fire("storage", { key: DING_ENABLED_KEY, newValue: "1" });
    expect(getDingEnabled()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    browser.fire("storage", { key: "meridian.theme", newValue: "0" });
    expect(getDingEnabled()).toBe(true);
  });
});

describe("playing the ding", () => {
  it("does nothing, and creates no audio context, before the user has interacted with the page", () => {
    installBrowser();
    installDingUnlock();
    expect(() => playDing()).not.toThrow();
    expect(FakeContext.made).toHaveLength(0);
  });

  it("plays after the first click or key press, briefly and quietly", () => {
    const browser = installBrowser();
    installDingUnlock();
    browser.fire("keydown");
    expect(FakeContext.made).toHaveLength(1);
    expect(browser.listenerCount("pointerdown") + browser.listenerCount("keydown")).toBe(0);
    const ctx = FakeContext.made[0]!;
    expect(ctx.tones).toHaveLength(0);
    playDing();
    expect(ctx.tones).toHaveLength(2);
    const [master] = ctx.gains;
    const peak = Math.max(...master!.gain.events.map(([, value]) => value));
    expect(peak).toBeLessThanOrEqual(0.1);
    for (const tone of ctx.tones) {
      expect(tone.startedAt).toBeGreaterThanOrEqual(ctx.currentTime);
      expect(tone.stoppedAt - tone.startedAt).toBeLessThan(0.5);
    }
  });

  it("leaves audio locked on a gesture while the sound is off, until it is switched on", () => {
    const browser = installBrowser("0");
    installDingUnlock();
    browser.fire("pointerdown");
    expect(FakeContext.made).toHaveLength(0);
    setDingEnabled(true);
    browser.fire("pointerdown");
    expect(FakeContext.made).toHaveLength(1);
  });

  it("lets the Settings button unlock audio and play by itself", () => {
    installBrowser();
    playDing({ fromGesture: true });
    expect(FakeContext.made).toHaveLength(1);
    expect(FakeContext.made[0]!.tones).toHaveLength(2);
  });

  it("wakes a context the browser paused, and drops the ding when waking takes too long", async () => {
    installBrowser();
    playDing({ fromGesture: true });
    const ctx = FakeContext.made[0]!;
    ctx.tones = [];
    ctx.state = "suspended";
    playDing();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.tones).toHaveLength(2);

    ctx.tones = [];
    ctx.state = "suspended";
    let wake: () => void = () => undefined;
    ctx.resume.mockImplementationOnce(() => new Promise<void>((resolve) => { wake = () => { ctx.state = "running"; resolve(); }; }));
    playDing();
    await vi.advanceTimersByTimeAsync(5000);
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.tones).toHaveLength(0);
  });

  it("is harmless where the browser has no Web Audio", () => {
    const browser = installBrowser(undefined, false);
    installDingUnlock();
    browser.fire("pointerdown");
    expect(() => playDing({ fromGesture: true })).not.toThrow();
    expect(FakeContext.made).toHaveLength(0);
  });
});
