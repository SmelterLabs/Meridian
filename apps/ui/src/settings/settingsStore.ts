/**
 * Open state for the one settings window, as a small external store:
 * the title-bar gear opens it, the cockpit mounts it, and section links can
 * pick a section — none of them share a React tree, so the state cannot live
 * in a component.
 */
export type SettingsSectionId = "projects" | "accounts" | "permissions" | "local-models" | "review" | "automation" | "appearance" | "updates" | "diagnostics";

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

/**
 * A section holding something unsaved can ask to be consulted before the window closes or shows
 * another section. The guard answers `true` to let the move happen now. To hold it, it answers
 * `false`, puts its question to the user, and calls `proceed` if they choose to leave.
 * One guard at a time; the section clears it when nothing is unsaved.
 */
export type SettingsLeaveGuard = (proceed: () => void) => boolean;

let leaveGuard: SettingsLeaveGuard | null = null;

export function setSettingsLeaveGuard(guard: SettingsLeaveGuard | null): void {
  leaveGuard = guard;
}

function leaveTo(next: SettingsState): void {
  const leaving = settingsState.open && (!next.open || next.section !== settingsState.section);
  if (leaving && leaveGuard && !leaveGuard(() => setSettings(next))) return;
  setSettings(next);
}

/** Open the window. No argument reopens on the last section shown. */
export function openSettings(section?: SettingsSectionId): void {
  leaveTo({ open: true, section: section ?? settingsState.section });
}

export function closeSettings(): void {
  leaveTo({ ...settingsState, open: false });
}

export function showSettingsSection(section: SettingsSectionId): void {
  leaveTo({ open: true, section });
}

/** Test seam: back to the closed, Projects-first state. */
export const settingsStoreForTests = {
  reset(): void {
    leaveGuard = null;
    settingsState = CLOSED_SETTINGS;
    for (const listener of settingsListeners) listener();
  },
};
