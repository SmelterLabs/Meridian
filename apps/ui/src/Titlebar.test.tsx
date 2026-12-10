import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: (
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => getSnapshot(),
  };
});

const mocks = vi.hoisted(() => {
  return {
    environment: "browser" as "browser" | "tauri",
  };
});

vi.mock("./transport", () => ({
  detectEnvironment: () => mocks.environment,
}));

import { Titlebar, minuteClockForTests, resetBridgeShaForTests, insightsWorkspaceForTests, getInsightsState } from "./Titlebar";
import { initializeTheme } from "./theme/theme";

it("includes the Settings gear without opening it, and no Fleet, Diagnostics or theme buttons", () => {
  const tree = Titlebar();
  const gear = findAll(tree, (node) => node.props?.className?.includes("atlas-titlebar-settings"));
  expect(gear).toHaveLength(1);
  expect(gear[0].props["aria-expanded"]).toBe(false);
  expect(gear[0].props["aria-haspopup"]).toBe("dialog");
  expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Fleet")).toHaveLength(0);
  expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Diagnostics")).toHaveLength(0);
  expect(findAll(tree, (node) => node.props?.className === "atlas-theme-toggle")).toHaveLength(0);
});

const themeValues = new Map<string, string>();
const themeStorage: Storage = {
  get length() {
    return themeValues.size;
  },
  clear: () => themeValues.clear(),
  getItem: (key) => themeValues.get(key) ?? null,
  key: (index) => [...themeValues.keys()][index] ?? null,
  removeItem: (key) => themeValues.delete(key),
  setItem: (key, value) => themeValues.set(key, value),
};
const themeRoot = {
  dataset: {} as DOMStringMap,
  style: { colorScheme: "" },
} as unknown as HTMLElement;

vi.stubGlobal("window", {
  localStorage: themeStorage,
  addEventListener: vi.fn(),
});
vi.stubGlobal("document", { documentElement: themeRoot });

function walk(node: ReactNode, visit: (node: any) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  visit(node);
  if (typeof (node as any).type === "function") {
    walk((node as any).type((node as any).props), visit);
    return;
  }
  walk((node as any).props?.children, visit);
}

function findAll(tree: ReactNode, predicate: (node: any) => boolean) {
  const found: any[] = [];
  walk(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

beforeEach(() => {
  mocks.environment = "browser";
  vi.clearAllMocks();
  themeValues.clear();
  resetBridgeShaForTests(null);
  initializeTheme();
});

function shaNodes(tree: ReactNode) {
  return findAll(tree, (node) =>
    String(node.props?.className ?? "").split(" ").includes("atlas-brand-sha"),
  );
}

function clockNodes(tree: ReactNode) {
  return findAll(tree, (node) =>
    String(node.props?.className ?? "").split(" ").includes("atlas-brand-clock"),
  );
}

describe("Titlebar", () => {
  const mismatchNotices = (tree: unknown) =>
    findAll(tree as never, (node) => node.props?.role === "status" && node.props?.children === "Build mismatch");
  const buildInfo = { version: "v1", sha: "9ec97b9", date: "2026-10-03" };

  it("flags a Bridge that is not the Bridge code this UI was built with", () => {
    resetBridgeShaForTests("abcdef1", { ui: "aaaaaaa1", bridge: "bbbbbbb3" });
    const tree = Titlebar({ buildInfo, sourceShas: { ui: "cccccccc", bridge: "bbbbbbb4" } });
    expect(mismatchNotices(tree)).toHaveLength(1);
  });
  it("stays quiet after a UI-only release, when only the build commits differ", () => {
    resetBridgeShaForTests("abcdef1", { ui: "aaaaaaa1", bridge: "bbbbbbb3" });
    const tree = Titlebar({ buildInfo, sourceShas: { ui: "cccccccc", bridge: "bbbbbbb3" } });
    expect(mismatchNotices(tree)).toHaveLength(0);
  });
  it("renders the Meridian brand and the Settings gear with no native window controls in a browser", () => {
    const tree = Titlebar();
    expect(findAll(tree, (node) => node.props?.className === "atlas-brand-mark")[0].props.children)
      .toBe("MERIDIAN");
    expect(findAll(tree, (node) => node.props?.className === "atlas-brand-tag")).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "atlas-titlebar-controls"))
      .toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "atlas-theme-toggle")).toHaveLength(0);
    const gear = findAll(tree, (node) => node.props?.className?.includes("atlas-titlebar-settings"));
    expect(gear).toHaveLength(1);
    expect(gear[0].props.title).toContain("Settings");
  });

  it("keeps the version, updated date and both build codes out of the title bar (they live in the settings foot)", () => {
    resetBridgeShaForTests("ff54d2b-dirty");
    const tree = Titlebar({ buildInfo: { version: "v1.0.0", sha: "8b4340c4", date: "2026-08-02" } });
    expect(findAll(tree, (node) => node.props?.className === "atlas-brand-version")).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "atlas-brand-updated")).toHaveLength(0);
    expect(shaNodes(tree)).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "atlas-brand-mark")[0].props.children).toBe("MERIDIAN");
  });
});

describe("Titlebar minute clock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows both zones side by side, 24-hour, minute-exact, from one instant", () => {
    vi.useFakeTimers();
    // 2026-09-19 is CDT (UTC-5): 00:09Z on the 19th is 19:09 on the 18th in Chicago.
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    const tree = Titlebar();
    const nodes = clockNodes(tree);

    expect(nodes).toHaveLength(2);
    expect(nodes[0].props.className).toBe("atlas-brand-clock atlas-brand-clock-utc");
    expect(nodes[1].props.className).toBe("atlas-brand-clock atlas-brand-clock-ct");
    expect(nodes[0].props.children).toEqual(["UTC ", "00:09"]);
    expect(nodes[1].props.children).toEqual(["CT ", "19:09"]);
  });

  it("sits on the far right of the titlebar, boxed, after the drag spacer", () => {
    // the maintainer, 2026-09-19: "Move it over to the far right... Maybe a box around it."
    // The drag spacer is flex:1, so anything after it is flush right. Before this
    // change the clocks sat in the left brand cluster, so pin the order.
    const tree = Titlebar();
    const order = findAll(tree, (node) => {
      const cls = String(node.props?.className ?? "").split(" ");
      return cls.includes("atlas-titlebar-drag") || cls.includes("atlas-titlebar-clock");
    }).map((node) => String(node.props.className));
    expect(order).toEqual(["atlas-titlebar-drag", "atlas-titlebar-clock"]);
  });

  /**
   * The label stays "CT" year-round (never CDT/CST), so correctness rests on
   * the zone, not the label. Two fixed dates — one per DST period — plus the
   * spring-forward hour itself, so a hardcoded -5 or -6 offset fails at least
   * one assertion.
   */
  it("derives CT from America/Chicago: correct in CST and in CDT, across the DST flip", () => {
    vi.useFakeTimers();

    // Winter, CST = UTC-6: 18:47Z -> 12:47 CT.
    vi.setSystemTime(new Date("2026-01-15T18:47:00Z"));
    expect(clockNodes(Titlebar())[1].props.children).toEqual(["CT ", "12:47"]);

    // Summer, CDT = UTC-5: the same 18:47Z -> 13:47 CT.
    vi.setSystemTime(new Date("2026-07-15T18:47:00Z"));
    expect(clockNodes(Titlebar())[1].props.children).toEqual(["CT ", "13:47"]);

    // The 2026 spring-forward itself (08:00Z on Mar 8): 01:45 CST then 03:45
    // CDT one wall-clock hour later — 02:xx does not exist that morning.
    vi.setSystemTime(new Date("2026-03-08T07:45:00Z"));
    expect(clockNodes(Titlebar())[1].props.children).toEqual(["CT ", "01:45"]);
    vi.setSystemTime(new Date("2026-03-08T08:45:00Z"));
    expect(clockNodes(Titlebar())[1].props.children).toEqual(["CT ", "03:45"]);
  });

  it("renders a new minute only across a boundary — sub-minute calls show the same time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    const before = clockNodes(Titlebar());

    vi.advanceTimersByTime(29_999); // still 00:09
    expect(clockNodes(Titlebar())[0].props.children).toEqual(before[0].props.children);

    vi.advanceTimersByTime(1); // 00:10:00 sharp
    expect(clockNodes(Titlebar())[0].props.children).toEqual(["UTC ", "00:10"]);
    expect(clockNodes(Titlebar())[1].props.children).toEqual(["CT ", "19:10"]);
  });

  /**
   * The re-render contract: useSyncExternalStore re-renders only when a
   * subscriber listener fires, so the store's timer IS the titlebar's render
   * cadence. One chained timeout per minute boundary — 44 consecutive seconds
   * of one-second advances with zero fires is what a 1 s interval cannot
   * survive.
   */
  it("ticks on minute boundaries only — one chained timeout, no per-second timer", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T00:09:15Z")); // :15 into the minute
    const listener = vi.fn();
    const unsubscribe = minuteClockForTests.subscribeMinuteClock(listener);

    expect(vi.getTimerCount()).toBe(1);
    for (let second = 0; second < 44; second++) {
      vi.advanceTimersByTime(1_000);
      expect(listener).not.toHaveBeenCalled();
    }
    // 00:10:00 exactly: the boundary fires once and re-arms for the next one.
    vi.advanceTimersByTime(1_000);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(60_000); // 00:11:00
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps the brand readable beside the clock, with no build codes in the bar", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    resetBridgeShaForTests("ff54d2b-dirty");
    const tree = Titlebar({ buildInfo: { version: "v1.0.0", sha: "8b4340c4", date: "2026-08-02" } });
    expect(findAll(tree, (node) => node.props?.className === "atlas-brand-mark")[0].props.children).toBe("MERIDIAN");
    expect(shaNodes(tree)).toHaveLength(0);
    expect(clockNodes(tree).map((node) => node.props.children)).toEqual([
      ["UTC ", "00:09"],
      ["CT ", "19:09"],
    ]);
  });

  it("renders the Insights button beside Settings with build mismatch preserved", () => {
    insightsWorkspaceForTests.reset();
    const tree = Titlebar({ buildInfo: { version: "v1.0.0", sha: "8b4340c4", date: "2026-08-02" } });
    const insightsBtn = findAll(tree, (node) => String(node.props?.className ?? "").includes("atlas-titlebar-insights"));
    expect(insightsBtn).toHaveLength(1);
    expect(insightsBtn[0].props.children).toBe("Insights");
    expect(insightsBtn[0].props["aria-haspopup"]).toBe("dialog");
    expect(insightsBtn[0].props["aria-expanded"]).toBe(false);

    const settingsBtn = findAll(tree, (node) => String(node.props?.className ?? "").includes("atlas-titlebar-settings"));
    expect(settingsBtn).toHaveLength(1);
    expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Diagnostics")).toHaveLength(0);

    // Clicking Insights triggers openInsights
    insightsBtn[0].props.onClick();
    expect(getInsightsState().open).toBe(true);

    // Check re-rendered state reflects open
    const openTree = Titlebar({ buildInfo: { version: "v1.0.0", sha: "8b4340c4", date: "2026-08-02" } });
    const openInsightsBtn = findAll(openTree, (node) => String(node.props?.className ?? "").includes("atlas-titlebar-insights"));
    expect(openInsightsBtn[0].props["aria-expanded"]).toBe(true);
  });
});
