import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

let hookStates: unknown[] = [];
let stateCursor = 0;
let modalOptions: any = null;

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: () => undefined,
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => getSnapshot(),
    useState: (initial: unknown) => {
      const idx = stateCursor++;
      if (hookStates.length <= idx) {
        hookStates[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      return [hookStates[idx], () => undefined];
    },
  };
});

vi.mock("../components/useModalFocus", () => ({
  useModalFocus: (options: unknown) => {
    modalOptions = options;
    return { current: null };
  },
}));

vi.mock("../theme/theme", async (importOriginal) => ({
  ...await importOriginal<typeof import("../theme/theme")>(),
  getTheme: vi.fn(() => "dusk"),
  setTheme: vi.fn(),
}));

import { AppearanceSection, SettingsWindow, WorkersSection } from "./SettingsWindow";
import { AccountSettingsBody } from "./AccountSettings";
import { GitHubSection } from "./GitHubSettings";
import { ReviewSection } from "./ReviewSettings";
import { FleetSection } from "../fleet/FleetPanel";
import { DiagnosticsSection } from "../diagnostics/DiagnosticsSection";
import {
  closeSettings,
  getSettingsState,
  openSettings,
  settingsStoreForTests,
} from "./settingsStore";
import { subscribeFastMode } from "../mc/fastMode";
import { setTheme } from "../theme/theme";

function walk(node: ReactNode, visit: (node: any) => void) {
  if (node == null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  visit(node);
  walk((node as any).props?.children, visit);
}

function findAll(tree: ReactNode, predicate: (node: any) => boolean) {
  const found: any[] = [];
  walk(tree, (node) => {
    if (predicate(node)) found.push(node);
  });
  return found;
}

function textOf(node: any): string {
  const children = node?.props?.children;
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map((c) => (typeof c === "string" ? c : "")).join("");
  return "";
}

function renderWindow(props: Parameters<typeof SettingsWindow>[0] = {}) {
  stateCursor = 0;
  return SettingsWindow(props) as any;
}

function navButton(tree: any, section: string) {
  return findAll(tree, (node) => node.props?.["data-settings-section"] === section)[0];
}

describe("SettingsWindow", () => {
  beforeEach(() => {
    settingsStoreForTests.reset();
    hookStates = [];
    stateCursor = 0;
    modalOptions = null;
  });

  it("renders nothing while closed", () => {
    expect(renderWindow()).toBeNull();
  });

  it("opens on Accounts without projects, with no Projects item", () => {
    openSettings();
    const tree = renderWindow();
    expect(tree).toBeTruthy();
    expect(findAll(tree, (node) => node.props?.["data-settings-section"] === "projects")).toHaveLength(0);
    expect(findAll(tree, (node) => node.type === AccountSettingsBody)).toHaveLength(1);
    expect(navButton(tree, "accounts").props.className).toContain("is-selected");
  });

  it("shows the Projects item and its content when projects is passed", () => {
    openSettings();
    const projects = <div data-testid="projects-stub">Projects body</div>;
    let tree = renderWindow({ projects });
    expect(navButton(tree, "projects")).toBeTruthy();
    expect(navButton(tree, "projects").props["aria-current"]).toBe("true");
    expect(findAll(tree, (node) => node.props?.["data-testid"] === "projects-stub")).toHaveLength(1);
    navButton(tree, "projects").props.onClick();
    expect(getSettingsState().section).toBe("projects");
    tree = renderWindow({ projects });
    expect(findAll(tree, (node) => node.props?.["data-testid"] === "projects-stub")).toHaveLength(1);
    expect(textOf(findAll(tree, (node) => node.props?.["data-testid"] === "projects-stub")[0])).toBe("Projects body");
  });

  it("switches sections from the list", () => {
    openSettings("accounts");
    let tree = renderWindow();
    navButton(tree, "github").props.onClick();
    tree = renderWindow();
    expect(findAll(tree, (node) => node.type === GitHubSection)).toHaveLength(1);
    navButton(tree, "workers").props.onClick();
    tree = renderWindow();
    expect(findAll(tree, (node) => node.type === WorkersSection)).toHaveLength(1);
    navButton(tree, "review").props.onClick();
    tree = renderWindow();
    expect(findAll(tree, (node) => node.type === ReviewSection)).toHaveLength(1);
    navButton(tree, "appearance").props.onClick();
    tree = renderWindow();
    expect(findAll(tree, (node) => node.type === AppearanceSection)).toHaveLength(1);
    navButton(tree, "updates").props.onClick();
    tree = renderWindow();
    expect(findAll(tree, (node) => node.type === FleetSection)).toHaveLength(1);
    navButton(tree, "diagnostics").props.onClick();
    tree = renderWindow();
    expect(findAll(tree, (node) => node.type === DiagnosticsSection)).toHaveLength(1);
  });

  it("offers all themes, marks the current one, and applies the choice on click", () => {
    const choices = findAll(AppearanceSection(), (node) => node.props?.role === "radio");
    expect(choices.map((node) => [textOf(node), node.props["aria-checked"]])).toEqual([
      ["Celestial Light", false],
      ["Night Circuit", false],
      ["Dusk to Morning Glass", true],
    ]);
    choices.find((node) => node.props["data-theme-choice"] === "night-circuit").props.onClick();
    expect(setTheme).toHaveBeenCalledExactlyOnceWith("night-circuit");
  });

  it("closes through the modal hook (Escape) and the close button", () => {
    openSettings();
    renderWindow();
    expect(modalOptions?.active).toBe(true);
    // useModalFocus owns Escape and calls this onClose.
    modalOptions.onClose();
    expect(getSettingsState().open).toBe(false);
    openSettings();
    const reopened = renderWindow();
    findAll(reopened, (node) => node.props?.["data-testid"] === "settings-close")[0].props.onClick();
    expect(getSettingsState().open).toBe(false);
    closeSettings();
  });

  it("toggling Fast in the Workers section notifies a subscribeFastMode listener and flips the switch", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() { return values.size; },
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      removeItem: (key: string) => { values.delete(key); },
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
    const listener = vi.fn();
    const unsubscribe = subscribeFastMode(listener);
    try {
      let tree = WorkersSection() as any;
      const switches = findAll(tree, (node) => node.type === "input" && node.props?.role === "switch");
      expect(switches.map((node) => node.props["aria-label"])).toEqual(["Claude Fast 2×", "Codex Fast 2.5×"]);
      const claudeSwitch = switches[0];
      expect(claudeSwitch.props.checked).toBe(false);
      claudeSwitch.props.onChange({ currentTarget: { checked: true } });
      expect(listener).toHaveBeenCalled();
      tree = WorkersSection() as any;
      const updated = findAll(tree, (node) => node.type === "input" && node.props?.["aria-label"] === "Claude Fast 2×")[0];
      expect(updated.props.checked).toBe(true);
      updated.props.onChange({ currentTarget: { checked: false } });
    } finally {
      unsubscribe();
      vi.unstubAllGlobals();
    }
  });
});
