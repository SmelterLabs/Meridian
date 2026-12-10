/**
 * Open state for the one settings window, as a small external store (the
 * Insights store pattern in Titlebar.tsx): the title-bar gear opens it, the
 * cockpit mounts it, and section links can pick a section — none of
 * them share a React tree, so the state cannot live in a component.
 */
export type SettingsSectionId = "projects" | "accounts" | "github" | "workers" | "review" | "appearance" | "updates" | "diagnostics";

export interface SettingsState {
  readonly open: boolean;
  readonly section: SettingsSectionId;
}

const CLOSED_SETTINGS: SettingsState = { open: false, section: "projects" };

let settingsState: SettingsState = CLOSED_SETTINGS;
const settingsListeners = new Set<() => void>();

function setSettings(next: SettingsState): void {
  if (next.open === settingsState.open && next.section === settingsState.section) return;
  settingsState = next;
  for (const listener of settingsListeners) listener();
}

export function subscribeSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

export function getSettingsState(): SettingsState {
  return settingsState;
}

/** Open the window. No argument reopens on the last section shown. */
export function openSettings(section?: SettingsSectionId): void {
  setSettings({ open: true, section: section ?? settingsState.section });
}

export function closeSettings(): void {
  setSettings({ ...settingsState, open: false });
}

export function showSettingsSection(section: SettingsSectionId): void {
  setSettings({ open: true, section });
}

/** Test seam: back to the closed, Projects-first state. */
export const settingsStoreForTests = {
  reset(): void {
    settingsState = CLOSED_SETTINGS;
    for (const listener of settingsListeners) listener();
  },
};
