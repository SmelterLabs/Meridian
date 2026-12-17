import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AppUpdateController, type AppUpdateClient } from "./controller";
import {
  AppSwitchBackDialog,
  AppUpdateDialog,
  AppUpdateSection,
  AppUpdateTitlebarButton,
  describeActiveWork,
  describeMainPosition,
  describeStablePosition,
  describeUpdateStep,
  formatTargetLabel,
  runningVersionLabel,
  switchBackLabel,
  updateIndicatorTooltip,
} from "./AppUpdatePanel";
import { normalizeAppUpdateStatus, type AppUpdateStatus } from "../transport/appUpdate";

/** On the v0.2.0 release, main at the same commit, nothing to update. */
function makeStatus(overrides: Partial<AppUpdateStatus> = {}): AppUpdateStatus {
  return {
    channel: "stable",
    currentVersion: "0.2.0",
    currentSha: "6f07f06a",
    currentTag: "v0.2.0",
    lastStableTag: "v0.2.0",
    commitsAheadOfStable: 0,
    latestStableTag: "v0.2.0",
    behindLatestStable: false,
    mainSha: "6f07f06a",
    commitsBehindMain: 0,
    commitsAheadOfMain: 0,
    commitsAwaitingRebuild: 0,
    targetVersion: "0.2.0",
    targetRef: "v0.2.0",
    targetSha: "6f07f06a",
    releaseUrl: null,
    releaseNotes: null,
    updateAvailable: false,
    commitsLostByUpdate: 0,
    switchBack: null,
    checking: false,
    updating: false,
    checkedAt: "2026-01-01T00:00:00.000Z",
    lastError: null,
    dirtyWorkingTree: false,
    activeWork: 0,
    activeChatTurns: 0,
    activeReviews: 0,
    willRestart: { ui: false, bridge: false, runtime: false },
    ...overrides,
  };
}

/** On main, 9 commits past the latest release, up to date with main. */
const AHEAD = makeStatus({
  currentSha: "53ad2b14", currentTag: null, commitsAheadOfStable: 9, mainSha: "53ad2b14",
  switchBack: { tag: "v0.2.0", commitsRemoved: 9 },
});
/** One commit past v0.2.0, with v0.2.1 released and main further on. */
const NEWER_RELEASE = makeStatus({
  currentTag: null, commitsAheadOfStable: 1, latestStableTag: "v0.2.1", behindLatestStable: true,
  mainSha: "abcdef12", commitsBehindMain: 4, targetVersion: "0.2.1", targetRef: "v0.2.1", targetSha: "99999999",
  updateAvailable: true, releaseNotes: "Bug fixes", willRestart: { ui: true, bridge: true, runtime: false },
});
const BEHIND_MAIN = makeStatus({
  channel: "main", currentTag: null, commitsAheadOfStable: 2, mainSha: "abcdef12", commitsBehindMain: 4,
  targetVersion: null, targetRef: "origin/main", targetSha: "abcdef12", updateAvailable: true,
  switchBack: { tag: "v0.2.0", commitsRemoved: 2 }, willRestart: { ui: true, bridge: false, runtime: true },
});

function makeClient(status: AppUpdateStatus, overrides: Partial<AppUpdateClient> = {}): AppUpdateClient {
  const moved = async () => ({ ok: true as const, beforeSha: "a", afterSha: "b", layers: ["ui" as const], status });
  return {
    getStatus: vi.fn(async () => status),
    check: vi.fn(async () => status),
    setChannel: vi.fn(async () => status),
    apply: vi.fn(moved),
    switchBack: vi.fn(moved),
    ...overrides,
  };
}

async function controllerWith(status: AppUpdateStatus, overrides: Partial<AppUpdateClient> = {}) {
  const client = makeClient(status, overrides);
  const controller = new AppUpdateController(client);
  await controller.loadInitial();
  return { controller, client };
}

/** Rendered markup as the words a person reads. */
function text(markup: string): string {
  return markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}

describe("running version label", () => {
  it("is the bare release on a release tag and adds +N · sha ahead of one", () => {
    expect(runningVersionLabel(makeStatus())).toBe("Meridian v0.2.0");
    expect(runningVersionLabel(AHEAD)).toBe("Meridian v0.2.0+9 · 53ad2b14");
  });

  it("does not depend on the selected channel", () => {
    expect(runningVersionLabel({ ...AHEAD, channel: "main" })).toBe(runningVersionLabel(AHEAD));
  });

  it("falls back to the manifest version and commit when no release is under the build", () => {
    expect(runningVersionLabel(makeStatus({ lastStableTag: null, currentTag: null }))).toBe("Meridian v0.2.0 · 6f07f06a");
    expect(runningVersionLabel(null)).toMatch(/^Meridian/);
  });
});

describe("the two position rows", () => {
  it("Stable: on the release, ahead of it, or a newer release available", () => {
    expect(describeStablePosition(makeStatus())).toMatchObject({ label: "Stable: v0.2.0", detail: "you are on this release" });
    expect(describeStablePosition(AHEAD)).toMatchObject({ label: "Stable: v0.2.0", detail: "you are 9 commits ahead of it", behind: false });
    expect(describeStablePosition(makeStatus({ commitsAheadOfStable: 1 })).detail).toBe("you are 1 commit ahead of it");
    expect(describeStablePosition(NEWER_RELEASE)).toMatchObject({ label: "Stable: v0.2.0", detail: "newer release v0.2.1 available", behind: true });
  });

  it("Main: up to date, behind, ahead, or both", () => {
    expect(describeMainPosition(AHEAD)).toMatchObject({ label: "Main: 53ad2b14", detail: "up to date" });
    expect(describeMainPosition(BEHIND_MAIN)).toMatchObject({ label: "Main: abcdef12", detail: "4 commits behind", behind: true });
    expect(describeMainPosition(makeStatus({ commitsAheadOfMain: 1 })).detail).toBe("1 commit ahead (unpushed)");
    expect(describeMainPosition(makeStatus({ commitsAheadOfMain: 2, commitsBehindMain: 1 })).detail)
      .toBe("1 commit behind, 2 commits ahead (unpushed)");
    expect(describeMainPosition(makeStatus({ mainSha: null })).label).toBe("Main: unknown");
  });

  it("renders both rows in Settings whichever channel is selected", async () => {
    for (const channel of ["stable", "main"] as const) {
      const { controller } = await controllerWith({ ...AHEAD, channel });
      const shown = text(renderToStaticMarkup(<AppUpdateSection controller={controller} />));
      expect(shown).toContain("Stable: v0.2.0 you are 9 commits ahead of it");
      expect(shown).toContain("Main: 53ad2b14 up to date");
      expect(shown).toContain("Meridian v0.2.0+9 · 53ad2b14");
      expect(shown).toContain("Stable (Recommended)");
      expect(shown).toContain("Main (Latest commits)");
    }
  });

  it("says a build ahead of the latest release has no update, and offers going back only as its own action", async () => {
    const { controller } = await controllerWith(AHEAD);
    const markup = renderToStaticMarkup(<AppUpdateSection controller={controller} />);
    const shown = text(markup);
    expect(shown).toContain("No update: this build is already ahead of the latest release, v0.2.0.");
    expect(shown).not.toContain("Update available");
    expect(shown).not.toContain("Update Meridian");
    expect(shown).toContain("Switch back to v0.2.0 (removes 9 newer commits from the running app)");
    expect(markup).toContain('data-testid="app-switch-back"');
  });

  it("shows no switch-back action on a release or behind one", async () => {
    for (const status of [makeStatus(), NEWER_RELEASE]) {
      const { controller } = await controllerWith(status);
      expect(renderToStaticMarkup(<AppUpdateSection controller={controller} />)).not.toContain("Switch back");
    }
    expect(switchBackLabel(makeStatus({ switchBack: { tag: "v0.2.0", commitsRemoved: 1 } })))
      .toBe("Switch back to v0.2.0 (removes 1 newer commit from the running app)");
  });
});

describe("update indicator", () => {
  it("is absent when the selected channel has no update, including when ahead of the latest release", async () => {
    for (const status of [makeStatus(), AHEAD, { ...AHEAD, channel: "main" as const }]) {
      const { controller } = await controllerWith(status);
      expect(renderToStaticMarkup(<AppUpdateTitlebarButton controller={controller} />)).toBe("");
    }
  });

  it("appears for a newer release on Stable, naming the release in its tooltip", async () => {
    const { controller } = await controllerWith(NEWER_RELEASE);
    const markup = renderToStaticMarkup(<AppUpdateTitlebarButton controller={controller} />);
    expect(text(markup)).toBe("Update available");
    expect(markup).toContain('title="Newer release v0.2.1 is available"');
  });

  it("appears on Main when behind main, saying how many commits in its tooltip", async () => {
    const { controller } = await controllerWith(BEHIND_MAIN);
    const markup = renderToStaticMarkup(<AppUpdateTitlebarButton controller={controller} />);
    expect(text(markup)).toBe("Update available");
    expect(markup).toContain('title="4 commits behind main"');
    expect(updateIndicatorTooltip({ ...BEHIND_MAIN, commitsBehindMain: 1 })).toBe("1 commit behind main");
  });
});

describe("pre-update dialog", () => {
  it("Stable: current -> target, what happens next, the layers that restart and the work in flight", async () => {
    const { controller, client } = await controllerWith({ ...NEWER_RELEASE, activeWork: 3, activeChatTurns: 2, activeReviews: 1 });
    controller.openDialog();
    // Opening refreshes against the remote.
    expect(client.check).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(controller.getSnapshot().checking).toBe(false));

    const shown = text(renderToStaticMarkup(<AppUpdateDialog controller={controller} />));
    expect(shown).toContain("Stable channel");
    expect(shown).toContain("Running Meridian v0.2.0+1 · 6f07f06a → Target Meridian v0.2.1");
    expect(shown).toContain("Pulls release v0.2.1, rebuilds what changed and relaunches it");
    expect(shown).toContain("UI: rebuilds");
    expect(shown).toContain("Bridge: rebuilds and restarts once Project Chat, reviews and pull request steps finish; running tasks resume afterwards");
    expect(shown).not.toContain("Runtime:");
    expect(shown).toContain("2 chat or task turns and 1 review running.");
    expect(shown).toContain("Release notes Bug fixes");
    expect(shown).toContain("Update now");
  });

  it("Main: the target carries the commit count, and a Runtime change is called out", async () => {
    const { controller } = await controllerWith(BEHIND_MAIN);
    controller.openDialog();
    await vi.waitFor(() => expect(controller.getSnapshot().checking).toBe(false));
    const shown = text(renderToStaticMarkup(<AppUpdateDialog controller={controller} />));
    expect(shown).toContain("Main channel");
    expect(shown).toContain("Running Meridian v0.2.0+2 · 6f07f06a → Target main · abcdef12 (4 commits)");
    expect(shown).toContain("Pulls 4 commits from main, rebuilds what changed and relaunches it");
    expect(shown).toContain("Runtime: changed; it needs a manual restart, which closes open terminal tiles");
    expect(shown).not.toContain("Bridge: rebuilds");
    expect(shown).toContain("No chats, tasks or reviews are running.");
    expect(formatTargetLabel(BEHIND_MAIN)).toBe("main · abcdef12 (4 commits)");
  });

  it("Main: says when the installation already holds commits the running build was not made from", () => {
    // All four are already in the checkout: nothing is pulled, they are only rebuilt.
    expect(describeUpdateStep({ ...BEHIND_MAIN, commitsAwaitingRebuild: 4 }))
      .toBe("Rebuilds 4 commits this installation already holds but is not running, and relaunches it");
    // One of the four is in the checkout, three are still to pull.
    expect(describeUpdateStep({ ...BEHIND_MAIN, commitsAwaitingRebuild: 1 }))
      .toBe("Pulls 4 commits from main (1 already in this installation), rebuilds what changed and relaunches it");
  });

  it("cannot be confirmed once the refresh finds the update gone", async () => {
    const { controller } = await controllerWith(NEWER_RELEASE, { check: vi.fn(async () => AHEAD) });
    controller.openDialog();
    await vi.waitFor(() => expect(controller.getSnapshot().checking).toBe(false));
    const markup = renderToStaticMarkup(<AppUpdateDialog controller={controller} />);
    expect(text(markup)).toContain("There is no longer an update on this channel.");
    expect(markup).toMatch(/<button[^>]*is-primary[^>]*disabled=""[^>]*>Update now/);
  });

  it("describes work in flight in words", () => {
    expect(describeActiveWork(makeStatus())).toBeNull();
    expect(describeActiveWork(makeStatus({ activeChatTurns: 1 }))).toBe("1 chat or task turn running");
    expect(describeActiveWork(makeStatus({ activeReviews: 2 }))).toBe("2 reviews running");
  });
});

describe("switch back", () => {
  it("has its own confirmation that says it moves the app backwards and is not an update", async () => {
    const { controller, client } = await controllerWith(AHEAD);
    controller.openSwitchBack();
    await vi.waitFor(() => expect(controller.getSnapshot().checking).toBe(false));
    expect(controller.getSnapshot()).toMatchObject({ switchBackOpen: true, dialogOpen: false });

    const shown = text(renderToStaticMarkup(<AppSwitchBackDialog controller={controller} />));
    expect(shown).toContain("Not an update");
    expect(shown).toContain("Running Meridian v0.2.0+9 · 53ad2b14 → Going back to Meridian v0.2.0");
    expect(shown).toContain("This moves the running app backwards.");
    expect(shown).toContain("9 newer commits will no longer be running");
    expect(shown).not.toContain("Update now");
    expect(renderToStaticMarkup(<AppUpdateDialog controller={controller} />)).toBe("");

    await controller.switchBack();
    expect(client.switchBack).toHaveBeenCalledWith("v0.2.0");
    expect(client.apply).not.toHaveBeenCalled();
    expect(controller.getSnapshot().switchBackOpen).toBe(false);
  });

  it("sends nothing when the running build is not ahead of the latest release", async () => {
    const { controller, client } = await controllerWith(makeStatus());
    await controller.switchBack();
    expect(client.switchBack).not.toHaveBeenCalled();
  });
});

describe("controller and transport", () => {
  it("loads status, switches channel and applies an update", async () => {
    const afterApply = makeStatus({ channel: "main", currentSha: "abcdef12", mainSha: "abcdef12" });
    const { controller } = await controllerWith(makeStatus(), {
      setChannel: vi.fn(async () => BEHIND_MAIN),
      check: vi.fn(async () => BEHIND_MAIN),
      apply: vi.fn(async () => ({ ok: true as const, beforeSha: "6f07f06a", afterSha: "abcdef12", layers: ["ui" as const], status: afterApply })),
    });
    expect(controller.getSnapshot().status?.channel).toBe("stable");

    await controller.setChannel("main");
    expect(controller.getSnapshot().status).toMatchObject({ channel: "main", updateAvailable: true });

    controller.openDialog();
    expect(controller.getSnapshot().dialogOpen).toBe(true);
    await vi.waitFor(() => expect(controller.getSnapshot().checking).toBe(false));

    await controller.apply();
    expect(controller.getSnapshot()).toMatchObject({ dialogOpen: false, appliedMessage: expect.stringContaining("Rebuilding ui") });
    expect(controller.getSnapshot().status?.updateAvailable).toBe(false);
  });

  it("keeps the dialog open with the Bridge's refusal when a move is refused", async () => {
    const { controller } = await controllerWith(NEWER_RELEASE, {
      apply: vi.fn(async () => { throw new Error("This update would move the running app backwards, so it was not applied."); }),
    });
    controller.openDialog();
    await vi.waitFor(() => expect(controller.getSnapshot().checking).toBe(false));
    await controller.apply();
    expect(controller.getSnapshot()).toMatchObject({ dialogOpen: true, error: expect.stringContaining("backwards") });
  });

  it("reads a status from an older Bridge as unknown position, never as an update", () => {
    const old = {
      channel: "stable", currentVersion: "0.2.0", currentSha: "6f07f06a", currentTag: null, updateAvailable: false,
      activeWork: 2, willRestart: { ui: false, bridge: false, runtime: false },
    } as unknown as AppUpdateStatus;
    const status = normalizeAppUpdateStatus(old);
    expect(status).toMatchObject({
      lastStableTag: null, commitsAheadOfStable: 0, mainSha: null, commitsBehindMain: 0, switchBack: null,
      activeWork: 2, activeChatTurns: 2, activeReviews: 0,
    });
    expect(describeMainPosition(status).label).toBe("Main: unknown");
    expect(runningVersionLabel(status)).toBe("Meridian v0.2.0 · 6f07f06a");
  });
});
