import { describe, expect, it } from "vitest";
import { migrateMeridianStorage } from "./storageMigration";

function storage(values: Record<string, string>): Storage {
  const rows = new Map(Object.entries(values));
  return {
    get length() { return rows.size; },
    key: (i) => [...rows.keys()][i] ?? null,
    getItem: (key) => rows.get(key) ?? null,
    setItem: (key, value) => { rows.set(key, value); },
    removeItem: (key) => { rows.delete(key); },
    clear: () => { rows.clear(); },
  };
}

describe("Meridian browser-state migration", () => {
  it("preserves saved layouts without importing the shared service credential", () => {
    const state = storage({ "atlas.layout": "saved-layout", "atlas.daemon.token": "old-token" });
    migrateMeridianStorage(state);
    expect(state.getItem("meridian.layout")).toBe("saved-layout");
    expect(state.getItem("meridian.daemon.token")).toBeNull();
    expect(state.getItem("atlas.layout")).toBe("saved-layout");
  });
  it("never overwrites newer Meridian state and does not replay on later loads", () => {
    const state = storage({ "atlas.layout": "old", "meridian.layout": "current" });
    migrateMeridianStorage(state);
    expect(state.getItem("meridian.layout")).toBe("current");
    state.setItem("atlas.extra", "stale");
    migrateMeridianStorage(state);
    expect(state.getItem("meridian.extra")).toBeNull();
  });
});
