import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeSettings,
  getSettingsPhoneList,
  getSettingsState,
  openProjectAutomation,
  openSettings,
  setSettingsLeaveGuard,
  settingsStoreForTests,
  showSettingsList,
  showSettingsSection,
  subscribeSettings,
} from "./settingsStore";

describe("settings store", () => {
  beforeEach(() => settingsStoreForTests.reset());

  it("starts closed on Projects", () => {
    expect(getSettingsState()).toEqual({ open: false, section: "projects" });
  });

  it("opens, closes, and notifies subscribers until they unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSettings(listener);
    openSettings();
    expect(getSettingsState().open).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    closeSettings();
    expect(getSettingsState().open).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    openSettings();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("remembers the last section across a close and reopen with no argument", () => {
    openSettings("review");
    closeSettings();
    openSettings();
    expect(getSettingsState()).toEqual({ open: true, section: "review" });
  });

  it("showSettingsSection opens on the named section and switches while open", () => {
    showSettingsSection("diagnostics");
    expect(getSettingsState()).toEqual({ open: true, section: "diagnostics" });
    showSettingsSection("appearance");
    expect(getSettingsState()).toEqual({ open: true, section: "appearance" });
  });

  it("keeps whether a phone shows the list or a section, beside the state a wider screen reads", () => {
    // Opened with no section named: the list. The state object itself is as it always was.
    openSettings();
    expect(getSettingsPhoneList()).toBe(true);
    expect(getSettingsState()).toEqual({ open: true, section: "projects" });

    const listener = vi.fn();
    const unsubscribe = subscribeSettings(listener);
    showSettingsSection("projects");
    expect(getSettingsPhoneList()).toBe(false);
    // Same section, so the same state object; the listener still hears that the view changed.
    expect(listener).toHaveBeenCalledTimes(1);
    const state = getSettingsState();
    showSettingsList();
    expect(getSettingsPhoneList()).toBe(true);
    expect(getSettingsState()).toBe(state);
    expect(listener).toHaveBeenCalledTimes(2);
    showSettingsList();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();

    // A section asked for by name opens on it, also while Settings is already open on the list.
    openSettings("updates");
    expect(getSettingsPhoneList()).toBe(false);
    closeSettings();
    // Back does nothing while Settings is closed, and the next plain open starts from the list.
    showSettingsList();
    expect(getSettingsState().open).toBe(false);
    openSettings();
    expect(getSettingsPhoneList()).toBe(true);
    expect(getSettingsState().section).toBe("updates");
  });

  it("opens on the project a link names, once: the next open names none", () => {
    openProjectAutomation("orchard");
    expect(getSettingsState()).toEqual({ open: true, section: "projects", project: "orchard" });
    expect(getSettingsPhoneList()).toBe(false);
    closeSettings();
    expect(getSettingsState()).toEqual({ open: false, section: "projects" });
    openSettings();
    expect(getSettingsState()).toEqual({ open: true, section: "projects" });
  });

  it("consults a leave guard before closing or changing section, and lets it carry on later", () => {
    openSettings("review");
    let proceed: (() => void) | null = null;
    const guard = vi.fn((next: () => void) => {
      proceed = next;
      return false;
    });
    setSettingsLeaveGuard(guard);

    openSettings("review");
    showSettingsSection("review");
    expect(guard).not.toHaveBeenCalled();

    closeSettings();
    expect(getSettingsState()).toEqual({ open: true, section: "review" });
    showSettingsSection("updates");
    expect(getSettingsState()).toEqual({ open: true, section: "review" });
    expect(guard).toHaveBeenCalledTimes(2);

    proceed!();
    expect(getSettingsState()).toEqual({ open: true, section: "updates" });

    setSettingsLeaveGuard(() => true);
    closeSettings();
    expect(getSettingsState().open).toBe(false);
    setSettingsLeaveGuard(null);
  });
});
