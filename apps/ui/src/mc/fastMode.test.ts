import { describe, expect, it, vi } from "vitest";

import {
  FAST_CAPABLE_HARNESSES,
  FAST_MODE_LEGACY_KEY,
  fastModeStorageKey,
  readFastMode,
  subscribeFastMode,
  writeFastMode,
} from "./fastMode";

function fakeStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe("per-harness Fast toggle storage", () => {
  it("offers a fast lane for Codex only", () => {
    expect([...FAST_CAPABLE_HARNESSES]).toEqual(["codex"]);
  });

  it("defaults off for each capable harness and only treats stored true as on", () => {
    const storage = fakeStorage();
    expect(readFastMode("codex", storage)).toBe(false);

    storage.setItem(fastModeStorageKey("codex"), "false");
    expect(readFastMode("codex", storage)).toBe(false);

    storage.setItem(fastModeStorageKey("codex"), "true");
    expect(readFastMode("codex", storage)).toBe(true);
  });

  it("persists the switch, and ignores a Claude switch saved by an earlier version", () => {
    const storage = fakeStorage();
    writeFastMode("codex", true, storage);
    expect(storage.getItem("meridian.fastMode.codex")).toBe("true");
    expect(readFastMode("codex", storage)).toBe(true);
    writeFastMode("codex", false, storage);
    expect(readFastMode("codex", storage)).toBe(false);

    storage.setItem("meridian.fastMode.claude", "true");
    expect(readFastMode("claude", storage)).toBe(false);
  });

  it("returns false for non-capable harnesses without touching storage", () => {
    const storage = fakeStorage();
    let reads = 0;
    const counting: Storage = {
      ...storage,
      getItem: (key) => {
        reads += 1;
        return storage.getItem(key);
      },
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    };

    expect(readFastMode("grok", counting)).toBe(false);
    expect(readFastMode("antigravity", counting)).toBe(false);
    expect(readFastMode("cursor", counting)).toBe(false);
    expect(reads).toBe(0);

    // write is a no-op for non-capable
    writeFastMode("grok", true, counting);
    expect(counting.getItem("meridian.fastMode.grok")).toBeNull();
  });

  it("deletes the legacy global key on first read without migrating its value", () => {
    const storage = fakeStorage();
    storage.setItem(FAST_MODE_LEGACY_KEY, "true");

    expect(readFastMode("codex", storage)).toBe(false);
    expect(storage.getItem(FAST_MODE_LEGACY_KEY)).toBeNull();
  });

  it("fail-closes when storage throws", () => {
    const broken: Storage = {
      get length() {
        return 0;
      },
      clear: () => {
        throw new Error("nope");
      },
      getItem: () => {
        throw new Error("nope");
      },
      key: () => {
        throw new Error("nope");
      },
      removeItem: () => {
        throw new Error("nope");
      },
      setItem: () => {
        throw new Error("nope");
      },
    };

    expect(readFastMode("codex", broken)).toBe(false);
    expect(() => writeFastMode("codex", true, broken)).not.toThrow();
  });
});

describe("subscribeFastMode", () => {
  it("notifies a listener when writeFastMode toggles a lane in this window", () => {
    const storage = fakeStorage();
    const listener = vi.fn();
    const unsubscribe = subscribeFastMode(listener);
    writeFastMode("codex", true, storage);
    expect(listener).toHaveBeenCalledTimes(1);
    writeFastMode("codex", false, storage);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    writeFastMode("codex", true, storage);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("notifies once per local write or cross-window Fast event and preserves the keyed local event", () => {
    class TestStorageEvent extends Event {
      readonly key: string;
      constructor(type: string, { key }: { key: string }) {
        super(type);
        this.key = key;
      }
    }
    const windowEvents = new EventTarget();
    const storageEvents = vi.fn();
    windowEvents.addEventListener("storage", storageEvents);
    vi.stubGlobal("addEventListener", windowEvents.addEventListener.bind(windowEvents));
    vi.stubGlobal("dispatchEvent", windowEvents.dispatchEvent.bind(windowEvents));
    vi.stubGlobal("StorageEvent", TestStorageEvent);
    const listener = vi.fn();
    const unsubscribe = subscribeFastMode(listener);
    const key = fastModeStorageKey("codex");
    try {
      writeFastMode("codex", true, fakeStorage());
      expect(listener).toHaveBeenCalledTimes(1);
      expect(storageEvents).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key }));

      windowEvents.dispatchEvent(new TestStorageEvent("storage", { key: fastModeStorageKey("codex") }));
      expect(listener).toHaveBeenCalledTimes(2);

      windowEvents.dispatchEvent(new TestStorageEvent("storage", { key: "meridian.theme" }));
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      vi.unstubAllGlobals();
    }
  });

  it("ignores writes for harnesses with no fast lane", () => {
    const storage = fakeStorage();
    const listener = vi.fn();
    const unsubscribe = subscribeFastMode(listener);
    writeFastMode("grok", true, storage);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});
