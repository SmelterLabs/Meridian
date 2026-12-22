import { describe, expect, it } from "vitest";
import { formatSessionAge, readableSessionPreview, recentSessionRows, type RecentSession } from "./sessionHistory";

describe("sessionHistory", () => {
  it("formats compact minute, hour, and day ages", () => {
    const now = 1_000_000_000;

    expect(formatSessionAge(now - 5 * 60_000, now)).toBe("5m");
    expect(formatSessionAge(now - 3 * 60 * 60_000, now)).toBe("3h");
    expect(formatSessionAge(now - 2 * 24 * 60 * 60_000, now)).toBe("2d");
  });

  it("filters out sessions already live and caps to five rows", () => {
    const sessions: RecentSession[] = Array.from({ length: 7 }, (_, index) => ({
      id: `session-${index}`,
      mtime_ms: 1_000_000 - index * 60_000,
      preview: `Preview ${index}`,
    }));

    const rows = recentSessionRows(sessions, ["session-1"], 1_000_000);

    expect(rows.map((row) => row.id)).toEqual([
      "session-0",
      "session-2",
      "session-3",
      "session-4",
      "session-5",
    ]);
    expect(rows[0].age).toBe("0m");
  });

  it("turns harness wrappers and pasted paths into readable titles", () => {
    // Real previews from the Runtime: the first 80 characters of the first message.
    // Any wrapper tag is named from the tag itself: no tool's markup is known by name.
    expect(readableSessionPreview('<system-note source="scheduler" id="n1">Nightly build finished</system-note>'))
      .toBe("System note: Nightly build finished");
    expect(readableSessionPreview('<system-note source="scheduler" id="a-long-identifier-that-is-cut-off-mid-attr'))
      .toBe("System note");
    expect(readableSessionPreview("<local-command-caveat>The command below was run directly in Claude Code, not sen"))
      .toBe("Local command");
    expect(readableSessionPreview("<command-name>/clear</command-name>")).toBe("Command name: /clear");
    expect(readableSessionPreview('@"C:\\Users\\dev\\Pictures\\shot.png" what is this'))
      .toBe("Attached shot.png: what is this");
    expect(readableSessionPreview('@"C:\\Users\\dev\\AppData\\Local\\Packages\\Microsoft.ScreenSketch_8wekyb3d8bbwe\\Tem'))
      .toBe("Attached file");
    expect(readableSessionPreview("I hate all the stuff we did")).toBe("I hate all the stuff we did");
    expect(readableSessionPreview("")).toBe("");
  });

  it("shows the readable title in rail rows", () => {
    const rows = recentSessionRows([
      { id: "a", mtime_ms: 1_000_000, preview: "<command-name>/clear</command-name>" },
    ], [], 1_000_000);
    expect(rows[0].preview).toBe("Command name: /clear");
  });
});
