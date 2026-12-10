import { describe, expect, it, vi } from "vitest";
import { flushPendingSeeds, type PendingSeedEntry } from "./MissionControl";
import type { TerminalStageHandle } from "./TerminalStage";

type Stage = Pick<TerminalStageHandle, "getApi" | "addTerminal">;
const stageWith = (addTerminal: Stage["addTerminal"]): Stage =>
  ({ getApi: () => ({}), addTerminal }) as unknown as Stage;

/**
 * Behavioural replacement for the old source-text hygiene guards (S0-J):
 * the pending-seed flush is exercised as a function — a seed is delivered
 * exactly once and dropped even when delivery throws, so a stage remount
 * can never re-add it forever. (The companion `useMemo` source guard had
 * no behaviour to assert: sessionsByWorkspace correctness is covered by
 * MissionControl.test.ts and MissionControl.attention.test.tsx.)
 */
describe("MissionControl pending-seed flush", () => {
  const seed = (folderNorm: string): PendingSeedEntry => ({
    folderNorm,
    launch: { harness: "claude", folder: "C:\\dev\\Atlas-w1", model: "sonnet" },
  });

  it("delivers each seed for the folder once and drops it; other folders wait", () => {
    const pending = new Map<string, PendingSeedEntry>([
      ["s1", seed("c:\\dev\\atlas")],
      ["s2", seed("c:\\dev\\other")],
    ]);
    const addTerminal = vi.fn();
    const stage = stageWith(addTerminal);

    flushPendingSeeds(pending, "c:\\dev\\atlas", stage);
    expect(addTerminal).toHaveBeenCalledTimes(1);
    expect(addTerminal).toHaveBeenCalledWith("claude", "C:\\dev\\Atlas-w1", "sonnet", undefined);
    expect([...pending.keys()]).toEqual(["s2"]);

    // A remount flush finds nothing left to deliver.
    flushPendingSeeds(pending, "c:\\dev\\atlas", stage);
    expect(addTerminal).toHaveBeenCalledTimes(1);
  });

  it("drops the entry even when addTerminal throws, and propagates the failure once", () => {
    const pending = new Map<string, PendingSeedEntry>([["s1", seed("c:\\dev\\atlas")]]);
    const stage = stageWith(
      vi.fn(() => {
        throw new Error("stage gone");
      }),
    );

    expect(() => flushPendingSeeds(pending, "c:\\dev\\atlas", stage)).toThrow("stage gone");
    expect(pending.size).toBe(0);

    // No retry storm on the next remount.
    expect(() => flushPendingSeeds(pending, "c:\\dev\\atlas", stage)).not.toThrow();
    expect(stage.addTerminal).toHaveBeenCalledTimes(1);
  });

  it("does nothing while the stage has no api yet, keeping the seeds pending", () => {
    const pending = new Map<string, PendingSeedEntry>([["s1", seed("c:\\dev\\atlas")]]);
    const addTerminal = vi.fn();
    flushPendingSeeds(pending, "c:\\dev\\atlas", {
      getApi: () => null,
      addTerminal,
    } as unknown as Stage);
    expect(addTerminal).not.toHaveBeenCalled();
    expect(pending.size).toBe(1);
  });
});
