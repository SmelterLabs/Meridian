import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFTS_KEY, DraftStore, NEW_TASK_PROJECT_KEY, readNewTaskProject, writeNewTaskProject } from "./draftStore";

describe("unsent drafts that outlive the page", () => {
  let saved: Map<string, string>;
  let full: boolean;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    saved = new Map();
    full = false;
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full && value.length > 40) throw new Error("QuotaExceededError");
        saved.set(key, value);
      },
      removeItem: (key: string) => { saved.delete(key); },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives a new page the text an earlier page was writing", () => {
    const before = new DraftStore();
    before.set("project-a\u0000task-1", "half-written");
    before.set("project-a\u0000main", "another");
    expect(before.get("project-a\u0000task-1")).toBe("half-written");
    // Typing is batched: nothing is written until it pauses.
    expect(saved.has(DRAFTS_KEY)).toBe(false);
    vi.advanceTimersByTime(300);

    const after = new DraftStore();
    expect(after.get("project-a\u0000task-1")).toBe("half-written");
    expect(after.get("project-a\u0000main")).toBe("another");
    expect(after.get("project-a\u0000other")).toBeUndefined();
  });

  it("forgets a draft once it is sent or cleared", () => {
    const before = new DraftStore();
    before.set("a", "text");
    before.flush();
    before.delete("a");
    before.flush();
    expect(new DraftStore().get("a")).toBeUndefined();
    expect(saved.has(DRAFTS_KEY)).toBe(false);
  });

  it("writes at once when the page is hidden, the last moment a discarded page is sure to run", () => {
    const hidden = { visibilityState: "visible" };
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("window", { addEventListener: (type: string, cb: () => void) => listeners.set(type, cb) });
    vi.stubGlobal("document", {
      get visibilityState() { return hidden.visibilityState; },
      addEventListener: (type: string, cb: () => void) => listeners.set(type, cb),
    });
    const store = new DraftStore();
    store.set("a", "typed a moment ago");
    expect(saved.has(DRAFTS_KEY)).toBe(false);
    hidden.visibilityState = "hidden";
    listeners.get("visibilitychange")!();
    expect(new DraftStore().get("a")).toBe("typed a moment ago");

    store.set("a", "and a little more");
    listeners.get("pagehide")!();
    expect(new DraftStore().get("a")).toBe("and a little more");
  });

  it("keeps only the newest drafts, and fewer when storage is full", () => {
    const store = new DraftStore();
    for (let i = 0; i < 45; i++) store.set(`task-${i}`, `draft ${i}`);
    store.set("task-0", "draft 0, edited");
    store.flush();
    const kept = new DraftStore();
    expect(kept.get("task-0")).toBe("draft 0, edited");
    expect(kept.get("task-44")).toBe("draft 44");
    expect(kept.get("task-1")).toBeUndefined();

    full = true;
    store.set("newest", "x");
    expect(() => store.flush()).not.toThrow();
    expect(new DraftStore().get("newest")).toBe("x");
  });

  it("starts empty on corrupt storage and works with storage switched off", () => {
    saved.set(DRAFTS_KEY, "{not json");
    expect(new DraftStore().get("a")).toBeUndefined();
    saved.set(DRAFTS_KEY, JSON.stringify([["a", 5], "junk", ["b", "kept"]]));
    const store = new DraftStore();
    expect(store.get("a")).toBeUndefined();
    expect(store.get("b")).toBe("kept");

    vi.stubGlobal("localStorage", undefined);
    const off = new DraftStore();
    off.set("a", "still held in memory");
    off.flush();
    expect(off.get("a")).toBe("still held in memory");
  });

  it("remembers which project the New task composer was open on", () => {
    expect(readNewTaskProject()).toBeNull();
    writeNewTaskProject("project-b");
    expect(saved.get(NEW_TASK_PROJECT_KEY)).toBe("project-b");
    expect(readNewTaskProject()).toBe("project-b");
    writeNewTaskProject(null);
    expect(readNewTaskProject()).toBeNull();
  });
});
