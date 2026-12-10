import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeSettings,
  getSettingsState,
  openSettings,
  settingsStoreForTests,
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
    openSettings("workers");
    closeSettings();
    openSettings();
    expect(getSettingsState()).toEqual({ open: true, section: "workers" });
  });

  it("showSettingsSection opens on the named section and switches while open", () => {
    showSettingsSection("diagnostics");
    expect(getSettingsState()).toEqual({ open: true, section: "diagnostics" });
    showSettingsSection("appearance");
    expect(getSettingsState()).toEqual({ open: true, section: "appearance" });
  });
});
