import { describe, expect, it } from "vitest";
import { TERMINAL_PLACES_KEY, rememberTerminalPlace, terminalPlaceFor } from "./terminalPlaces";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

const PLACE = { projectFolder: "C:\\Projects\\Atlas", label: "Fix the login" };

describe("terminalPlaces", () => {
  it("remembers a folder's project and label, whatever the slashes or case", () => {
    const storage = memoryStorage();
    rememberTerminalPlace("C:\\Tasks\\atlas\\fix-the-login\\", PLACE, storage);
    expect(terminalPlaceFor("c:/tasks/atlas/fix-the-login", storage)).toEqual(PLACE);
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\other", storage)).toBeNull();
    expect(terminalPlaceFor(null, storage)).toBeNull();
  });

  it("replaces an older entry for the same folder", () => {
    const storage = memoryStorage();
    rememberTerminalPlace("C:\\Tasks\\atlas\\a", PLACE, storage);
    rememberTerminalPlace("C:\\Tasks\\atlas\\a", { ...PLACE, label: "Renamed" }, storage);
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\a", storage)?.label).toBe("Renamed");
  });

  it("keeps the newest 200 folders", () => {
    const storage = memoryStorage();
    for (let i = 0; i < 205; i++) rememberTerminalPlace(`C:\\Tasks\\atlas\\t${i}`, PLACE, storage);
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\t0", storage)).toBeNull();
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\t4", storage)).toBeNull();
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\t5", storage)).toEqual(PLACE);
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\t204", storage)).toEqual(PLACE);
  });

  it("ignores an empty label, unreadable stored text and blocked storage", () => {
    const storage = memoryStorage();
    rememberTerminalPlace("C:\\Tasks\\atlas\\a", { ...PLACE, label: "  " }, storage);
    expect(storage.values.size).toBe(0);
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\a", memoryStorage({ [TERMINAL_PLACES_KEY]: "not json" }))).toBeNull();
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\a", memoryStorage({ [TERMINAL_PLACES_KEY]: "[1]" }))).toBeNull();
    const blocked = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    };
    expect(() => rememberTerminalPlace("C:\\Tasks\\atlas\\a", PLACE, blocked)).not.toThrow();
    expect(terminalPlaceFor("C:\\Tasks\\atlas\\a", blocked)).toBeNull();
  });
});
