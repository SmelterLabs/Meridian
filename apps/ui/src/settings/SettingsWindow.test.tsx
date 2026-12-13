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

vi.mock("../sound/ding", () => ({
  getDingEnabled: vi.fn(() => true),
  setDingEnabled: vi.fn(),
  subscribeDingEnabled: vi.fn(() => () => undefined),
  playDing: vi.fn(),
}));

import { AppearanceSection, NeedsYouSoundSetting, SettingsWindow } from "./SettingsWindow";
import { AppearanceControls } from "./AppearanceControls";
import { getAppearance, restoreAppearance } from "../theme/appearance";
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
import { setTheme } from "../theme/theme";
import { getDingEnabled, playDing, setDingEnabled } from "../sound/ding";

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

  it("offers six named accents, density and a custom family without surface pickers", () => {
    const section = findAll(AppearanceSection(), (node) => node.type === AppearanceControls)[0];
    const controls = () => AppearanceControls(section.props);
    const swatches = findAll(controls(), (node) => node.props.className === "settings-swatch");
    expect(swatches.map((node) => node.props["aria-label"])).toEqual(["Amber", "Rose", "Violet", "Blue", "Teal", "Green"]);
    expect(findAll(controls(), (node) => node.props.type === "color")).toHaveLength(0);
    swatches[2].props.onClick();
    const sizes = findAll(controls(), (node) => node.props.name === "density");
    expect(sizes.map((node) => node.props.checked)).toEqual([false, true, false]);
    sizes[2].props.onChange();
    findAll(controls(), (node) => node.type === "select")[0].props.onChange({ currentTarget: { value: "Custom" } });
    expect(getAppearance()).toMatchObject({ accent: "Violet", density: "Comfortable", font: "Custom" });
    expect(findAll(controls(), (node) => node.props["aria-label"] === "Violet")[0].props["aria-pressed"]).toBe(true);
    findAll(controls(), (node) => textOf(node) === "Theme default")[0].props.onClick();
    expect(getAppearance().accent).toBeNull();
    restoreAppearance(null);
  });

  it("offers one switch for the Needs you ding, on by default, with a button to hear it", () => {
    expect(findAll(AppearanceSection(), (node) => node.type === NeedsYouSoundSetting)).toHaveLength(1);
    let tree = NeedsYouSoundSetting();
    const switches = () => findAll(tree, (node) => node.type === "input" && node.props?.role === "switch");
    expect(switches()).toHaveLength(1);
    expect(switches()[0].props.checked).toBe(true);
    switches()[0].props.onChange({ currentTarget: { checked: false } });
    expect(setDingEnabled).toHaveBeenCalledExactlyOnceWith(false);
    vi.mocked(getDingEnabled).mockReturnValue(false);
    tree = NeedsYouSoundSetting();
    expect(switches()[0].props.checked).toBe(false);
    // The button plays it whether the switch is on or off, from the click that unlocks audio.
    findAll(tree, (node) => node.props?.["data-testid"] === "settings-needs-you-sound-test")[0].props.onClick();
    expect(playDing).toHaveBeenCalledExactlyOnceWith({ fromGesture: true });
    expect(findAll(tree, (node) => node.type === "input" && node.props?.type === "range")).toHaveLength(0);
    expect(findAll(tree, (node) => node.type === "select")).toHaveLength(0);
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

  it("has no switches of its own: the Fast switches are in the New terminal dialog", () => {
    openSettings("accounts");
    const tree = renderWindow();
    expect(findAll(tree, (node) => node.type === "input" && node.props?.role === "switch")).toHaveLength(0);
    closeSettings();
  });
});
