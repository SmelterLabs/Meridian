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
    localZone: "Asia/Tokyo",
  };
});

// The computer's zone is whatever the test says, so no assertion depends on where the suite runs.
vi.mock("./clockZones", async (original) => ({
  ...await original<typeof import("./clockZones")>(),
  localTimeZone: () => mocks.localZone,
}));

vi.mock("./transport", () => ({
  detectEnvironment: () => mocks.environment,
}));

import { Titlebar, minuteClockForTests, resetBridgeShaForTests } from "./Titlebar";
import { initializeTheme } from "./theme/theme";
import { resetClockZonesForTests } from "./transport/clockSettings";

it("includes the Settings gear without opening it, and no Fleet, Diagnostics or theme buttons", () => {
  const tree = Titlebar();
  const gear = findAll(tree, (node) => node.props?.className?.includes("meridian-titlebar-settings"));
  expect(gear).toHaveLength(1);
  expect(gear[0].props["aria-expanded"]).toBe(false);
  expect(gear[0].props["aria-haspopup"]).toBe("dialog");
  expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Fleet")).toHaveLength(0);
  expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Diagnostics")).toHaveLength(0);
  expect(findAll(tree, (node) => node.props?.className === "meridian-theme-toggle")).toHaveLength(0);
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
    String(node.props?.className ?? "").split(" ").includes("meridian-brand-sha"),
  );
}

function clockNodes(tree: ReactNode) {
  return findAll(tree, (node) =>
    String(node.props?.className ?? "").split(" ").includes("meridian-brand-clock"),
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
    expect(findAll(tree, (node) => node.props?.className === "meridian-brand-mark")[0].props.children)
      .toBe("MERIDIAN");
    expect(findAll(tree, (node) => node.props?.className === "meridian-brand-tag")).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "meridian-titlebar-controls"))
      .toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "meridian-theme-toggle")).toHaveLength(0);
    const gear = findAll(tree, (node) => node.props?.className?.includes("meridian-titlebar-settings"));
    expect(gear).toHaveLength(1);
    expect(gear[0].props.title).toContain("Settings");
  });

  it("keeps the version, updated date and both build codes out of the title bar (they live in the settings foot)", () => {
    resetBridgeShaForTests("ff54d2b-dirty");
    const tree = Titlebar({ buildInfo: { version: "v1.0.0", sha: "8b4340c4", date: "2026-08-02" } });
    expect(findAll(tree, (node) => node.props?.className === "meridian-brand-version")).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "meridian-brand-updated")).toHaveLength(0);
    expect(shaNodes(tree)).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "meridian-brand-mark")[0].props.children).toBe("MERIDIAN");
  });
});

describe("Titlebar minute clock", () => {
  const times = (tree: ReactNode) => clockNodes(tree).map((node) => node.props.children);

  beforeEach(() => {
    mocks.localZone = "Asia/Tokyo";
    resetClockZonesForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the computer's own time and nothing else until zones are added", () => {
    vi.useFakeTimers();
    // Tokyo is UTC+9 all year: 00:09Z is 09:09 there.
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    const nodes = clockNodes(Titlebar());

    expect(nodes).toHaveLength(1);
    expect(nodes[0].props.className).toBe("meridian-brand-clock meridian-brand-clock-local");
    expect(nodes[0].props.children).toBe("09:09");
    expect(nodes[0].props.title).toBe("This computer's time (Asia/Tokyo)");
  });

  it("shows each saved zone after local time, 24-hour, minute-exact, from one instant", () => {
    vi.useFakeTimers();
    // 2026-09-19 is daylight time in Chicago (UTC-5): 00:09Z on the 19th is 19:09 on the 18th there.
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    resetClockZonesForTests(["UTC", "America/Chicago", "America/New_York"]);
    const nodes = clockNodes(Titlebar());

    expect(times(nodes)).toEqual(["09:09", "UTC 00:09", "Chicago 19:09", "New York 20:09"]);
    expect(nodes[2].props.title).toContain("America/Chicago");
  });

  it("does not show the computer's own zone twice, or a zone the browser does not know", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    mocks.localZone = "America/Chicago";
    resetClockZonesForTests(["UTC", "America/Chicago", "Nowhere/Land"]);

    expect(times(Titlebar())).toEqual(["19:09", "UTC 00:09"]);
  });

  it("sits on the far right of the titlebar, boxed, after the drag spacer", () => {
    // The drag spacer is flex:1, so anything after it is flush right. The clock
    // once sat in the left brand cluster, so pin the order.
    const tree = Titlebar();
    const order = findAll(tree, (node) => {
      const cls = String(node.props?.className ?? "").split(" ");
      return cls.includes("meridian-titlebar-drag") || cls.includes("meridian-titlebar-clock");
    }).map((node) => String(node.props.className));
    expect(order).toEqual(["meridian-titlebar-drag", "meridian-titlebar-clock"]);
  });

  /**
   * The time comes from the zone, never a fixed offset. Two fixed dates, one
   * per daylight-saving period, plus the spring-forward hour itself, so a
   * hardcoded -5 or -6 fails at least one assertion.
   */
  it("follows daylight saving in a saved zone, across the flip", () => {
    vi.useFakeTimers();
    resetClockZonesForTests(["America/Chicago"]);
    const chicago = () => times(Titlebar())[1];

    // Winter, UTC-6: 18:47Z -> 12:47.
    vi.setSystemTime(new Date("2026-01-15T18:47:00Z"));
    expect(chicago()).toBe("Chicago 12:47");

    // Summer, UTC-5: the same 18:47Z -> 13:47.
    vi.setSystemTime(new Date("2026-07-15T18:47:00Z"));
    expect(chicago()).toBe("Chicago 13:47");

    // The 2026 spring-forward itself (08:00Z on Mar 8): 01:45 then 03:45 one
    // wall-clock hour later. 02:xx does not exist that morning.
    vi.setSystemTime(new Date("2026-03-08T07:45:00Z"));
    expect(chicago()).toBe("Chicago 01:45");
    vi.setSystemTime(new Date("2026-03-08T08:45:00Z"));
    expect(chicago()).toBe("Chicago 03:45");
  });

  it("renders a new minute only across a boundary: sub-minute calls show the same time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T00:09:30Z"));
    resetClockZonesForTests(["UTC"]);
    const before = times(Titlebar());

    vi.advanceTimersByTime(29_999); // still 00:09
    expect(times(Titlebar())).toEqual(before);

    vi.advanceTimersByTime(1); // 00:10:00 sharp
    expect(times(Titlebar())).toEqual(["09:10", "UTC 00:10"]);
  });

  /**
   * The re-render contract: useSyncExternalStore re-renders only when a
   * subscriber listener fires, so the store's timer IS the titlebar's render
   * cadence. One chained timeout per minute boundary: 44 consecutive seconds
   * of one-second advances with zero fires is what a 1 s interval cannot
   * survive.
   */
  it("ticks on minute boundaries only: one chained timeout, no per-second timer", () => {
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
    expect(findAll(tree, (node) => node.props?.className === "meridian-brand-mark")[0].props.children).toBe("MERIDIAN");
    expect(shaNodes(tree)).toHaveLength(0);
    expect(times(tree)).toEqual(["09:09"]);
  });

  it("renders Settings without an Insights or Diagnostics button", () => {
    const tree = Titlebar({ buildInfo: { version: "v1.0.0", sha: "8b4340c4", date: "2026-08-02" } });
    const settingsBtn = findAll(tree, (node) => String(node.props?.className ?? "").includes("meridian-titlebar-settings"));
    expect(settingsBtn).toHaveLength(1);
    expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Insights")).toHaveLength(0);
    expect(findAll(tree, (node) => node.type === "button" && node.props.children === "Diagnostics")).toHaveLength(0);
  });
});
