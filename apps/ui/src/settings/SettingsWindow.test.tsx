import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { ReviewSection } from "./ReviewSettings";
import { FleetSection } from "../fleet/FleetPanel";
import { DiagnosticsSection } from "../diagnostics/DiagnosticsSection";
import {
  closeSettings,
  getSettingsPhoneList,
  getSettingsState,
  openSettings,
  setSettingsLeaveGuard,
  settingsStoreForTests,
} from "./settingsStore";
import { PHONE_QUERY } from "../smallScreen";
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
    expect(navButton(tree, "github")).toBeUndefined();
    expect(findAll(tree, (node) => node.type === AccountSettingsBody)).toHaveLength(1);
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

  describe("on a phone", () => {
    const byTestId = (tree: any, id: string) => findAll(tree, (node) => node.props?.["data-testid"] === id)[0];
    const byClass = (tree: any, name: string) => findAll(tree, (node) => String(node.props?.className ?? "").split(" ").includes(name));
    const view = (tree: any) => byClass(tree, "settings-window")[0].props["data-phone-view"];
    const title = (tree: any) => textOf(byClass(tree, "settings-phone-title")[0]);

    beforeEach(() => {
      vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: query === PHONE_QUERY }) });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("opens as a full page on the list of sections, with Close in the bar and the build stamp after the last row", () => {
      openSettings();
      const tree = renderWindow({ projects: <div /> });
      expect(byClass(tree, "settings-window-phone")).toHaveLength(1);
      expect(view(tree)).toBe("list");
      expect(title(tree)).toBe("Settings");
      // One bar: Close is in it, and there is no Back on the list.
      const bar = byClass(tree, "settings-phone-bar")[0];
      expect(findAll(bar, (node) => node.props?.["data-testid"] === "settings-close")).toHaveLength(1);
      expect(byTestId(tree, "settings-back")).toBeUndefined();
      // All nine sections, in one list, and no section's content behind it.
      const list = byClass(tree, "settings-phone-list")[0];
      const rows = findAll(list, (node) => node.props?.["data-settings-section"]).map((node) => node.props["data-settings-section"]);
      expect(rows).toEqual(["projects", "accounts", "permissions", "local-models", "review", "automation", "appearance", "updates", "diagnostics"]);
      const children = [list.props.children].flat(2).filter(Boolean);
      expect(children[children.length - 1].props.className).toBe("settings-build");
      expect(byClass(tree, "settings-section")).toHaveLength(0);
      expect(byClass(tree, "settings-content-header")).toHaveLength(0);
    });

    it("opens a section from its row, names it in the bar, and goes back to the list with Back", () => {
      openSettings();
      let tree = renderWindow();
      navButton(tree, "review").props.onClick();
      tree = renderWindow();
      expect(view(tree)).toBe("section");
      expect(title(tree)).toBe("Review");
      expect(findAll(tree, (node) => node.type === ReviewSection)).toHaveLength(1);
      // The list is not drawn beside the section.
      expect(byClass(tree, "settings-phone-list")).toHaveLength(0);
      expect(byTestId(tree, "settings-back").props["aria-label"]).toBe("Back to all settings");

      byTestId(tree, "settings-back").props.onClick();
      tree = renderWindow();
      expect(view(tree)).toBe("list");
      expect(getSettingsState()).toEqual({ open: true, section: "review" });

      byTestId(tree, "settings-close").props.onClick();
      expect(getSettingsState().open).toBe(false);
    });

    it("opens straight on a section that was asked for by name, and on the list the next time", () => {
      openSettings("updates");
      let tree = renderWindow();
      expect(view(tree)).toBe("section");
      expect(title(tree)).toBe("Updates");
      expect(findAll(tree, (node) => node.type === FleetSection)).toHaveLength(1);
      closeSettings();
      openSettings();
      tree = renderWindow();
      expect(view(tree)).toBe("list");
    });

    it("asks a section with unsaved work before Back leaves it", () => {
      openSettings("review");
      let proceed: (() => void) | null = null;
      setSettingsLeaveGuard((next) => {
        proceed = next;
        return false;
      });
      byTestId(renderWindow(), "settings-back").props.onClick();
      expect(getSettingsPhoneList()).toBe(false);
      expect(view(renderWindow())).toBe("section");
      proceed!();
      expect(view(renderWindow())).toBe("list");
      setSettingsLeaveGuard(null);
    });
  });

  it("keeps the list beside the section on a wider screen, whatever a phone would show", () => {
    openSettings();
    const tree = renderWindow();
    expect(findAll(tree, (node) => String(node.props?.className ?? "").includes("settings-window-phone"))).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.["data-testid"] === "settings-back")).toHaveLength(0);
    expect(findAll(tree, (node) => node.props?.className === "settings-content-header")).toHaveLength(1);
    expect(findAll(tree, (node) => node.props?.className === "settings-nav")).toHaveLength(1);
    expect(findAll(tree, (node) => node.type === AccountSettingsBody)).toHaveLength(1);
  });

  it("has no switches of its own: the Fast switches are in the New terminal dialog", () => {
    openSettings("accounts");
    const tree = renderWindow();
    expect(findAll(tree, (node) => node.type === "input" && node.props?.role === "switch")).toHaveLength(0);
    closeSettings();
  });
});
