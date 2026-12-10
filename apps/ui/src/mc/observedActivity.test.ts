import { describe, expect, it } from "vitest";
import { parseObserved, phaseFromObservation, type ObservedRow } from "./observedActivity";

const NOW = Date.parse("2026-11-22T21:00:00.000Z");
const row = (state: ObservedRow["state"], ageMs: number): ObservedRow => ({
  sessionId: "s", state, detail: null, at: new Date(NOW - ageMs).toISOString(),
});

describe("phaseFromObservation", () => {
  it("a fresh reading replaces a stale reported Working", () => {
    // The pill's whole bug: the report said Working hours ago, the terminal is idle now.
    expect(phaseFromObservation(row("idle", 500), "working", NOW)).toBe("idle");
    expect(phaseFromObservation(row("done", 500), "working", NOW)).toBe("done");
    expect(phaseFromObservation(row("working", 500), "idle", NOW)).toBe("working");
  });

  it("a missing or stale reading leaves the reported phase alone", () => {
    expect(phaseFromObservation(undefined, "working", NOW)).toBe("working");
    expect(phaseFromObservation(row("idle", 7000), "needs-input", NOW)).toBe("needs-input");
  });

  it("unknown is shown only when the screen could not be read", () => {
    expect(phaseFromObservation(row("unknown", 500), "working", NOW)).toBe("unknown");
  });
});

describe("parseObserved", () => {
  it("keeps well-formed rows and drops the rest", () => {
    const rows = parseObserved({ observed: [
      { sessionId: "s", state: "done", detail: "Worked for 12s", at: "2026-11-22T21:00:00.000Z" },
      { sessionId: "bad", state: "flying", at: "2026-11-22T21:00:00.000Z" },
      { sessionId: "", state: "idle", at: "2026-11-22T21:00:00.000Z" },
    ] });
    expect(rows).toEqual([{ sessionId: "s", state: "done", detail: "Worked for 12s", at: "2026-11-22T21:00:00.000Z" }]);
  });

  it("is empty when the bridge sent no observation", () => {
    expect(parseObserved({ activities: [] })).toEqual([]);
  });
});
