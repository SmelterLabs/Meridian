import { afterEach, describe, expect, it, vi } from "vitest";

// Shell is called as a plain function (no React render), so its hooks
// must be tolerated — same stub pattern as McRail.test.tsx.
vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useEffect: () => undefined,
    useSyncExternalStore: (
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => getSnapshot(),
    useState: (initial: unknown) => {
      const value = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [value, () => undefined];
    },
  };
});

import { Shell, BUILDER_STAGE_SHOWN_EVENT } from "./Shell";
import { openInsights, closeInsights, insightsWorkspaceForTests } from "./Titlebar";
import { SettingsWindow } from "./settings/SettingsWindow";
import { closeSettings, openSettings, settingsStoreForTests } from "./settings/settingsStore";
import { MissionControl } from "./mc/MissionControl";
import { DeployBanner } from "./DeployBanner";
import { DiskWarningBanner } from "./DiskWarningBanner";
import { InsightsWorkspace } from "./InsightsWorkspace";
import { TermhostDegradeBanner } from "./TermhostDegradeBanner";

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((c) => findAll(c, pred, out)); return out; }
  if (pred(node)) out.push(node);
  findAll(node.props?.children, pred, out);
  return out;
}

describe("Shell — Stage only", () => {
  it("mounts MissionControl in the projects view, always active, with no view strip", () => {
    insightsWorkspaceForTests.reset();
    const tree = Shell() as any;
    const mc = findAll(tree, (n) => n.type === MissionControl);
    expect(mc).toHaveLength(1);
    expect(mc[0].props).toMatchObject({ active: false, surfaceView: "projects" });
    expect(findAll(tree, (n) => String(n.props?.className ?? "").includes("builder-strip"))).toHaveLength(0);
    expect(findAll(tree, (n) => n.props?.role === "tablist")).toHaveLength(0);
    expect(findAll(tree, (n) => n.type === DeployBanner)).toHaveLength(1);
    expect(findAll(tree, (n) => n.type === DiskWarningBanner)).toHaveLength(1);
    expect(findAll(tree, (n) => n.type === InsightsWorkspace)).toHaveLength(0);
  });

  it("preserves MissionControl mounted when switching to and from Insights", () => {
    // When Insights opens
    openInsights();
    const openTree = Shell() as any;
    const mcInOpen = findAll(openTree, (n) => n.type === MissionControl);
    expect(mcInOpen).toHaveLength(1);
    expect(mcInOpen[0].props).toMatchObject({ active: false, surfaceView: "projects" });
    const workspace = findAll(openTree, (n) => n.type === InsightsWorkspace);
    expect(workspace).toHaveLength(1);

    // When Insights closes
    closeInsights();
    const closedTree = Shell() as any;
    const mcInClosed = findAll(closedTree, (n) => n.type === MissionControl);
    expect(mcInClosed).toHaveLength(1);
    expect(findAll(closedTree, (n) => n.type === InsightsWorkspace)).toHaveLength(0);
  });

  it("leaves the Settings mount to MissionControl", () => {
    settingsStoreForTests.reset();
    expect(findAll(Shell() as any, (n) => n.type === SettingsWindow)).toHaveLength(0);
    openSettings("workers");
    expect(findAll(Shell() as any, (n) => n.type === SettingsWindow)).toHaveLength(0);
    expect(findAll(Shell() as any, (n) => n.type === MissionControl)).toHaveLength(1);
    closeSettings();
    expect(findAll(Shell() as any, (n) => n.type === SettingsWindow)).toHaveLength(0);
  });

  it("names the stage-shown event the stage listens for", () => {
    expect(BUILDER_STAGE_SHOWN_EVENT).toBe("meridian:builder-shown");
  });
});

describe("Shell: terminals on a phone or tablet", () => {
  afterEach(() => vi.unstubAllGlobals());

  const screen = (smallOrTouch: boolean, stored: Record<string, string> = {}) => {
    const queries: string[] = [];
    vi.stubGlobal("window", {
      matchMedia: (query: string) => {
        queries.push(query);
        return { matches: smallOrTouch };
      },
    });
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored[key] ?? null, setItem: () => undefined });
    return queries;
  };
  /** MissionControl's props, after checking the terminal-host banner (a socket listener) mounts only with the terminals. */
  const missionControl = () => {
    insightsWorkspaceForTests.reset();
    const tree = Shell() as any;
    const found = findAll(tree, (n) => n.type === MissionControl);
    expect(found).toHaveLength(1);
    expect(findAll(tree, (n) => n.type === TermhostDegradeBanner)).toHaveLength(found[0].props.terminals ? 1 : 0);
    return found[0].props;
  };

  it("does not mount the terminal stage behind Tasks & Chat on a small or touch-first screen", () => {
    const queries = screen(true);
    expect(missionControl()).toMatchObject({ active: false, terminals: false });
    expect(queries).toEqual(["(max-width: 900px), (pointer: coarse)"]);
  });

  it("mounts it there once the terminal cockpit is what is open", () => {
    screen(true, { "meridian.terminalsOpen": "1" });
    expect(missionControl()).toMatchObject({ active: true, terminals: true });
  });

  it("mounts it at once on a desktop, behind Tasks & Chat as before", () => {
    screen(false);
    expect(missionControl()).toMatchObject({ active: false, terminals: true });
  });

  it("mounts it where the screen cannot be asked", () => {
    expect(missionControl()).toMatchObject({ terminals: true });
  });
});
