import { describe, expect, it } from "vitest";

import {
  fleetEligibilityDetails,
  fleetEligibilityPrimary,
  fleetEligibilitySecondary,
  fleetEligibilityTitle,
  fleetEligibilityToggleLabel,
} from "./fleetEligibilityLabels";
import { seatDisplay, type RailProfile } from "./railLabel";

/**
 * These strings previously claimed a standby seat "still spawns with Fleet",
 * which was the opposite of what the fleet fill did. the maintainer unchecked
 * Codex believing the label and stopped the seat existing. Pin the corrected
 * wording so the claim cannot come back. The visible hint paragraph is gone
 * from the rail, so these tooltips / accessible names are now the ONLY place
 * the meaning is stated.
 */
describe("fleet eligibility wording", () => {
  it("never claims a standby seat still spawns", () => {
    const strings = [
      fleetEligibilityTitle(true),
      fleetEligibilityTitle(false),
      fleetEligibilityToggleLabel("Codex", true),
      fleetEligibilityToggleLabel("Codex", false),
    ];

    for (const text of strings) {
      expect(text).not.toMatch(/still spawn/i);
    }
  });

  it("says standby seats are not spawned, in every disabled state", () => {
    expect(fleetEligibilityTitle(false)).toContain("Not spawned by ⚡ Fleet");
    expect(fleetEligibilityTitle(false)).toContain("no dispatched work");
    expect(fleetEligibilityToggleLabel("Codex", false)).toBe(
      "Codex: standby; not spawned by Fleet",
    );
  });

  it("states both halves of the enabled meaning: spawn and dispatch", () => {
    expect(fleetEligibilityTitle(true)).toContain("Spawns with ⚡ Fleet");
    expect(fleetEligibilityTitle(true)).toContain("dispatched work");
    expect(fleetEligibilityToggleLabel("Claude", true)).toBe(
      "Claude: eligible for dispatch",
    );
  });

  it("reads identity from seatDisplay, the same rule as the tab and rail — configured idle identity", () => {
    const profiles: RailProfile[] = [
      {
        id: "muse",
        label: "Muse Spark",
        harness: "opencode",
        model: "opencode/muse-spark-1.3-contributor-free",
      },
    ];
    const display = seatDisplay(
      {
        id: "atlas-w5",
        number: 5,
        lastProfileId: "muse",
        harness: "opencode",
        model: "opencode/muse-spark-1.3-contributor-free",
      },
      { profiles },
    );
    expect(fleetEligibilityPrimary(display)).toBe("Worker 5 · Muse Spark");
    expect(fleetEligibilityDetails(display)).toContain(
      "opencode/muse-spark-1.3-contributor-free",
    );
    expect(fleetEligibilityToggleLabel(fleetEligibilityPrimary(display), true)).toBe(
      "Worker 5 · Muse Spark: eligible for dispatch",
    );
    // A configured seat keeps its profile identity; the run state is idle.
    const idle = seatDisplay(
      {
        id: "atlas-w5",
        number: 5,
        lastProfileId: "muse",
        harness: "opencode",
        model: "opencode/muse-spark-1.3-contributor-free",
      },
      { profiles },
    );
    expect(fleetEligibilityPrimary(idle)).toBe("Worker 5 · Muse Spark");
    expect(fleetEligibilitySecondary(idle)).toBe("Muse Spark 1.3 · Idle");
  });
});
