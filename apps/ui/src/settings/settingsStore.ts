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
  /** The project, by its registry key, whose Automation settings a link asked for. */
  readonly project?: string;
}

const CLOSED_SETTINGS: SettingsState = { open: false, section: "projects" };

let settingsState: SettingsState = CLOSED_SETTINGS;
/**
 * A phone shows either the list of sections or one section, never both. True while it shows the list:
 * Settings was opened without naming a section, or Back was pressed in one. A wider window shows the
 * list beside the section and never reads this, which is why it is kept beside the state, not in it.
 */
let phoneList = true;
const settingsListeners = new Set<() => void>();

function setSettings(next: SettingsState, list: boolean = phoneList): void {
  if (next.open === settingsState.open && next.section === settingsState.section && next.project === settingsState.project && list === phoneList) return;
  // The same object while nothing in it changed, so a reader of the state alone is not woken for the list.
  if (next.open !== settingsState.open || next.section !== settingsState.section || next.project !== settingsState.project) settingsState = next;
  phoneList = list;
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

/** Whether a phone shows the list of sections (true) or the section itself. */
export function getSettingsPhoneList(): boolean {
  return phoneList;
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

function leaveTo(next: SettingsState, list: boolean = phoneList): void {
  // Going back to a phone's list leaves the section as much as choosing another one does.
  const leaving = settingsState.open && (!next.open || next.section !== settingsState.section || (list && !phoneList));
  if (leaving && leaveGuard && !leaveGuard(() => setSettings(next, list))) return;
  setSettings(next, list);
}

/** Open the window. No argument reopens on the last section shown; a phone then shows the list of sections. */
export function openSettings(section?: SettingsSectionId): void {
  leaveTo({ open: true, section: section ?? settingsState.section }, section === undefined && (settingsState.open ? phoneList : true));
}

/** Open Settings → Projects on one project's Automation, where a word about its automation leads. */
export function openProjectAutomation(project: string): void {
  leaveTo({ open: true, section: "projects", project }, false);
}

export function closeSettings(): void {
  leaveTo({ open: false, section: settingsState.section });
}

export function showSettingsSection(section: SettingsSectionId): void {
  leaveTo({ open: true, section }, false);
}

/** A phone's Back: from a section to the list of sections. The section stays the remembered one. */
export function showSettingsList(): void {
  if (settingsState.open) leaveTo(settingsState, true);
}

/** Test seam: back to the closed, Projects-first state. */
export const settingsStoreForTests = {
  reset(): void {
    leaveGuard = null;
    settingsState = CLOSED_SETTINGS;
    phoneList = true;
    for (const listener of settingsListeners) listener();
  },
};
