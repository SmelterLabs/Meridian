import { describe, expect, it, vi } from "vitest";
import { AppUpdateController } from "./controller";
import { formatCurrentVersionLabel, formatTargetLabel } from "./AppUpdatePanel";
import type { AppUpdateStatus } from "../transport/appUpdate";

function makeStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    channel: "stable",
    currentVersion: "0.2.0",
    currentSha: "6f07f06a",
    currentTag: "v0.2.0",
    targetVersion: "0.2.1",
    targetRef: "v0.2.1",
    targetSha: "99999999",
    commitsBehind: 0,
    releaseUrl: "https://github.com/SmelterLabs/Meridian/releases/tag/v0.2.1",
    releaseNotes: "Bug fixes",
    updateAvailable: true,
    checking: false,
    updating: false,
    checkedAt: "2026-12-09T22:00:00.000Z",
    lastError: null,
    dirtyWorkingTree: false,
    activeWork: 0,
    willRestart: { ui: true, bridge: false, runtime: false },
    ...overrides,
  };
}

describe("AppUpdatePanel helpers & controller", () => {
  it("formats version labels distinctly for stable vs main channels", () => {
    expect(formatCurrentVersionLabel(makeStatus({ channel: "stable" }))).toBe("v0.2.0");
    expect(formatCurrentVersionLabel(makeStatus({ channel: "main", currentSha: "6f07f06a" }))).toBe("v0.2.0-main (6f07f06a)");
    expect(formatTargetLabel(makeStatus({ channel: "stable", targetVersion: "0.2.1" }))).toBe("v0.2.1");
    expect(formatTargetLabel(makeStatus({ channel: "main", targetSha: "abcdef12", commitsBehind: 4 }))).toBe("main (abcdef12) · 4 commits");
  });

  it("loads status, switches channel, and applies updates through the controller", async () => {
    const initial = makeStatus({ updateAvailable: false });
    const mainUpdate = makeStatus({ channel: "main", updateAvailable: true, commitsBehind: 2, targetSha: "abcdef12" });
    const afterApply = makeStatus({ channel: "main", updateAvailable: false, currentSha: "abcdef12", targetSha: "abcdef12", commitsBehind: 0 });

    const client = {
      getStatus: vi.fn(async () => initial),
      check: vi.fn(async () => initial),
      setChannel: vi.fn(async () => mainUpdate),
      apply: vi.fn(async () => ({
        ok: true as const,
        beforeSha: "6f07f06a",
        afterSha: "abcdef12",
        layers: ["ui" as const],
        status: afterApply,
      })),
    };

    const controller = new AppUpdateController(client);
    await controller.loadInitial();
    expect(controller.getSnapshot().status?.channel).toBe("stable");

    await controller.setChannel("main");
    expect(controller.getSnapshot().status?.channel).toBe("main");
    expect(controller.getSnapshot().status?.updateAvailable).toBe(true);

    controller.openDialog();
    expect(controller.getSnapshot().dialogOpen).toBe(true);

    await controller.apply();
    expect(controller.getSnapshot().dialogOpen).toBe(false);
    expect(controller.getSnapshot().status?.updateAvailable).toBe(false);
    expect(controller.getSnapshot().appliedMessage).toContain("Rebuilding ui");
  });
});
