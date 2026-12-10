import { describe, expect, it } from "vitest";
import { mapDaemonPtySessions, type SeatPresentationSeat, type SeatRosterSnapshot } from "../mc/seatPresentation";
import { olderModelTileLines, olderModelTilesFromRoster, type OpenTileSession } from "./openTiles";

const seat: SeatPresentationSeat = {
  id: "meridian-w8",
  number: 8,
  label: "w8",
  folder: "C:\\dev\\Meridian\\w8",
  harness: "codex",
  model: "gpt-6.2-sol",
};

function session(patch: Partial<OpenTileSession> = {}): OpenTileSession {
  return {
    folder: "C:\\dev\\Meridian\\w8",
    harness: "codex",
    model: "gpt-6.1-sol",
    projectFolder: "C:\\dev\\Meridian",
    ...patch,
  };
}

describe("older model tiles", () => {
  it("names the project and worker when the open tile is on another model", () => {
    expect(olderModelTileLines([seat], [session()])).toEqual([
      "Meridian Worker 8: running GPT-6.1 Sol, will start on GPT-6.2 Sol",
    ]);
  });

  it("uses the worktree parent when the session has no project folder", () => {
    expect(olderModelTileLines([seat], [session({ projectFolder: null })])).toEqual([
      "Meridian Worker 8: running GPT-6.1 Sol, will start on GPT-6.2 Sol",
    ]);
  });

  it("says nothing when the models match, the harness differs, or normalization folds them together", () => {
    expect(olderModelTileLines([seat], [session({ model: "gpt-6.2-sol" })])).toEqual([]);
    expect(olderModelTileLines([seat], [session({ harness: "grok" })])).toEqual([]);
    const grok: SeatPresentationSeat = { ...seat, harness: "grok", model: "grok-4.7" };
    expect(olderModelTileLines([grok], [session({ harness: "grok", model: "grok-4.6" })])).toEqual([]);
  });

  it("reads a session model off the roster and ignores a PTY row that has none", () => {
    const withModel: SeatRosterSnapshot = {
      workers: [seat],
      profiles: [],
      ptySessions: [{
        id: "pty-1",
        folder: "C:\\dev\\Meridian\\w8",
        alive: true,
        registeredSeat: { projectFolder: "C:\\dev\\Meridian", seatId: "meridian-w8" },
        harness: "codex",
        model: "gpt-6.1-sol",
      }],
    };
    expect(olderModelTilesFromRoster(withModel)).toEqual([
      "Meridian Worker 8: running GPT-6.1 Sol, will start on GPT-6.2 Sol",
    ]);
    const stripped: SeatRosterSnapshot = {
      workers: [seat],
      profiles: [],
      ptySessions: [{ id: "pty-1", folder: "C:\\dev\\Meridian\\w8", alive: true }],
    };
    expect(olderModelTilesFromRoster(stripped)).toEqual([]);
    expect(olderModelTilesFromRoster({
      ...withModel,
      ptySessions: [{ ...withModel.ptySessions![0], alive: false }],
    })).toEqual([]);
  });

  it("turns a daemon session list into the open-tile line", () => {
    const mapped = mapDaemonPtySessions([{
      id: "pty-1",
      folder: "C:\\dev\\Meridian\\w8",
      harness: "codex",
      model: "gpt-6.1-sol",
      alive: true,
      registered_seat: {
        project_folder: "C:\\dev\\Meridian",
        seat_id: "meridian-w8",
      },
    }]);
    expect(olderModelTilesFromRoster({
      workers: [seat],
      profiles: [],
      ptySessions: mapped,
    })).toEqual([
      "Meridian Worker 8: running GPT-6.1 Sol, will start on GPT-6.2 Sol",
    ]);
  });
});
