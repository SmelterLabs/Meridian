import { useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useModalFocus } from "../components/useModalFocus";
import { AccountSettingsBody } from "./AccountSettings";
import { LocalModelsSection } from "./LocalModelsSettings";
import { PermissionsSection } from "./PermissionsSettings";
import { ReviewSection } from "./ReviewSettings";
import { AutomationSection, TestCapacityField } from "./AutomationSettings";
import {
  closeSettings,
  getSettingsPhoneList,
  getSettingsState,
  showSettingsList,
  showSettingsSection,
  subscribeSettings,
  type SettingsSectionId,
} from "./settingsStore";
import { getTheme, setTheme, subscribeTheme, THEMES, THEME_LABELS } from "../theme/theme";
import { AppearanceControls } from "./AppearanceControls";
import { NotificationsSetting } from "./NotificationsSetting";
import { ClockZonesField } from "./ClockZonesField";
import { getDingEnabled, playDing, setDingEnabled, subscribeDingEnabled } from "../sound/ding";
import { overflowMenuLayer } from "../mc/overflowMenu";
import { FleetSection } from "../fleet/FleetPanel";
import { AppUpdateSection, runningVersionLabel } from "../appUpdate/AppUpdatePanel";
import { appUpdateController } from "../appUpdate/controller";
import { DiagnosticsSection } from "../diagnostics/DiagnosticsSection";
import { cliUpdatesController } from "../cliUpdates/controller";
import { getBridgeIdentity, getBridgeSha, subscribeBridgeSha } from "../Titlebar";
import { readBuildInfo } from "../buildTag";
import { usePhoneScreen } from "../smallScreen";
import "./settings-window.css";
import "./settings-phone.css";

export function AppearanceSection() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);
  return (
    <>
      <div className="settings-appearance" role="radiogroup" aria-label="Theme">
        {THEMES.map((choice) => (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={theme === choice}
            data-theme-choice={choice}
            className={`settings-theme-choice${theme === choice ? " is-selected" : ""}`}
            onClick={() => setTheme(choice)}
          >
            {THEME_LABELS[choice]}
          </button>
        ))}
      </div>
      <AppearanceControls theme={theme} />
      <ClockZonesField />
      <NeedsYouSoundSetting />
      <NotificationsSetting />
    </>
  );
}

/** The one sound Meridian makes: on or off, and a button to hear it. */
export function NeedsYouSoundSetting() {
  const enabled = useSyncExternalStore(subscribeDingEnabled, getDingEnabled, getDingEnabled);
  return (
    <div className="settings-sound">
      <h3 className="settings-sound-heading">Sound</h3>
      <div className="settings-sound-row">
        <label className="settings-switch-row settings-sound-toggle">
          <span className="settings-switch-label">Play a short ding when a task needs you</span>
          <span className="settings-switch">
            <input
              type="checkbox"
              role="switch"
              checked={enabled}
              data-testid="settings-needs-you-sound"
              onChange={(event) => setDingEnabled(event.currentTarget.checked)}
            />
            <span className="settings-switch-track" aria-hidden="true">
              <span className="settings-switch-thumb" />
            </span>
          </span>
        </label>
        <button
          type="button"
          className="settings-theme-choice settings-sound-test"
          data-testid="settings-needs-you-sound-test"
          aria-label="Play the ding"
          title="Play the ding"
          onClick={() => playDing({ fromGesture: true })}
        >
          Play
        </button>
      </div>
    </div>
  );
}

const SECTION_LABELS: Record<SettingsSectionId, string> = {
  projects: "Projects",
  accounts: "Accounts",
  permissions: "Permissions",
  "local-models": "Local models",
  review: "Review",
  automation: "Automation",
  appearance: "Appearance",
  updates: "Updates",
  diagnostics: "Diagnostics",
};

const SECTION_ORDER: readonly SettingsSectionId[] = [
  "projects",
  "accounts",
  "permissions",
  "local-models",
  "review",
  "automation",
  "appearance",
  "updates",
  "diagnostics",
];

function SectionIcon({ id }: { id: SettingsSectionId }) {
  const common = {
    viewBox: "0 0 24 24",
    width: 14,
    height: 14,
    "aria-hidden": true,
    focusable: false,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  switch (id) {
    case "projects":
      return <svg {...common}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>;
    case "accounts":
      return <svg {...common}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="10" r="3" /><path d="M6.5 18.5c1-2.3 3-3.5 5.5-3.5s4.5 1.2 5.5 3.5" /></svg>;
    case "permissions":
      return <svg {...common}><path d="M12 3 5 6v5c0 4.4 2.9 8.3 7 9.5 4.1-1.2 7-5.1 7-9.5V6z" /><path d="m9 12 2 2 4-4" /></svg>;
    case "local-models":
      return <svg {...common}><rect x="4" y="5" width="16" height="6" rx="1.5" /><rect x="4" y="13" width="16" height="6" rx="1.5" /><path d="M7.5 8h.01M7.5 16h.01" /></svg>;
    case "review":
      return <svg {...common}><path d="M9 11l3 3 8-8" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>;
    case "automation":
      return <svg {...common}><path d="M5 12a7 7 0 0 1 12-4.9L19 9" /><path d="M19 5v4h-4" /><path d="M19 12a7 7 0 0 1-12 4.9L5 15" /><path d="M5 19v-4h4" /></svg>;
    case "appearance":
      return <svg {...common}><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none" /></svg>;
    case "updates":
      return <svg {...common}><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14" /></svg>;
    case "diagnostics":
      return <svg {...common}><path d="M3 12h4l2.5-6 4 12 2.5-6h5" /></svg>;
  }
}

/**
 * The one settings window (option A): a section list on the left, the
 * section's content on the right, over a dimmed backdrop. Open state and the
 * remembered section live in settingsStore; Escape and focus trapping come
 * from useModalFocus, which returns focus to the gear on close.
 *
 * A phone has no room for the list beside a section. There the window is a full-screen page with one
 * bar at the top (Back, the title, Close) and shows the list or one section, never both: picking a
 * row opens its section, and Back returns to the list. The sections themselves are the same components.
 */
export function SettingsWindow({ projects }: { projects?: ReactNode } = {}) {
  const state = useSyncExternalStore(subscribeSettings, getSettingsState, getSettingsState);
  const cliState = useSyncExternalStore(
    cliUpdatesController.subscribe,
    cliUpdatesController.getSnapshot,
    cliUpdatesController.getSnapshot,
  );
  const appUpdateState = useSyncExternalStore(
    appUpdateController.subscribe,
    appUpdateController.getSnapshot,
    appUpdateController.getSnapshot,
  );
  const daemonSha = useSyncExternalStore(subscribeBridgeSha, getBridgeSha, getBridgeSha);
  const phone = usePhoneScreen();
  const phoneList = useSyncExternalStore(subscribeSettings, getSettingsPhoneList, getSettingsPhoneList);
  const backButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLDivElement>({
    active: state.open,
    onClose: closeSettings,
    initialFocus: closeButton,
  });
  // On a phone the row that was pressed, or Back, leaves the page with its view. Focus follows to the
  // new view: Back in a section, the section's own row in the list. Opening is `useModalFocus`'s.
  const phoneView = !state.open || !phone ? null : phoneList ? "list" : "section";
  const lastPhoneView = useRef<typeof phoneView>(null);
  useEffect(() => {
    const before = lastPhoneView.current;
    lastPhoneView.current = phoneView;
    if (!before || !phoneView || before === phoneView) return;
    if (phoneView === "section") backButton.current?.focus();
    else dialogRef.current?.querySelector<HTMLElement>(`[data-settings-section="${state.section}"]`)?.focus();
  }, [dialogRef, phoneView, state.section]);
  if (!state.open) return null;

  const visibleSections = SECTION_ORDER.filter((id) => id !== "projects" || projects !== undefined);
  const section: SettingsSectionId =
    state.section === "projects" && projects === undefined ? "accounts" : state.section;
  const updatesWaiting =
    (cliState.data?.rows.filter((row) => row.updateAvailable === true).length ?? 0) +
    (appUpdateState.status?.updateAvailable ? 1 : 0);
  const buildInfo = readBuildInfo();
  const bridgeIdentity = getBridgeIdentity();

  const navItems = visibleSections.map((id) => (
    <button
      key={id}
      type="button"
      className={`settings-nav-item${section === id ? " is-selected" : ""}`}
      aria-current={section === id ? "true" : undefined}
      data-settings-section={id}
      onClick={() => showSettingsSection(id)}
    >
      <SectionIcon id={id} />
      <span>{SECTION_LABELS[id]}</span>
      {id === "updates" && updatesWaiting > 0 ? (
        <span className="settings-nav-badge" aria-label={`${updatesWaiting} waiting`}>{updatesWaiting}</span>
      ) : null}
      {phone ? (
        <svg className="settings-nav-chevron" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="m9 6 6 6-6 6" />
        </svg>
      ) : null}
    </button>
  ));
  const buildStamp = (
    <div className="settings-build">
      {/* Meridian's own version on its own line; the build codes of its parts sit below it. */}
      <div data-testid="settings-running-version">{runningVersionLabel(appUpdateState.status)}</div>
      {buildInfo.date ? <div>updated {buildInfo.date}</div> : null}
      {buildInfo.sha ? <div>ui {buildInfo.sha}</div> : null}
      {daemonSha ? (
        <div>bridge {bridgeIdentity.dirty === true ? `${daemonSha}-dirty` : daemonSha}</div>
      ) : null}
    </div>
  );
  const close = (
    <button
      ref={closeButton}
      type="button"
      className="settings-close"
      data-testid="settings-close"
      aria-label="Close settings"
      title="Close settings"
      onClick={closeSettings}
    >
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    </button>
  );
  const sectionBody = (
    <div className="settings-section">
      {section === "projects" ? projects : null}
      {section === "accounts" ? <AccountSettingsBody /> : null}
      {section === "permissions" ? <PermissionsSection /> : null}
      {section === "local-models" ? <LocalModelsSection /> : null}
      {section === "review" ? <ReviewSection /> : null}
      {section === "automation" ? <><AutomationSection /><TestCapacityField /></> : null}
      {section === "appearance" ? <AppearanceSection /> : null}
      {section === "updates" ? (
        <>
          <AppUpdateSection />
          <div className="settings-updates-divider">
            <h3 className="settings-updates-subheading">CLI &amp; Model Updates</h3>
            <FleetSection />
          </div>
        </>
      ) : null}
      {section === "diagnostics" ? <DiagnosticsSection /> : null}
    </div>
  );

  if (phone) {
    return (
      <div className="settings-overlay settings-overlay-phone">
        <div
          ref={dialogRef}
          className="settings-window settings-window-phone"
          role="dialog"
          aria-modal="true"
          aria-labelledby="settings-title"
          data-phone-view={phoneList ? "list" : "section"}
          {...overflowMenuLayer("settings")}
        >
          <header className="settings-phone-bar">
            {phoneList ? null : (
              <button
                ref={backButton}
                type="button"
                className="settings-phone-back"
                data-testid="settings-back"
                aria-label="Back to all settings"
                onClick={showSettingsList}
              >
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m15 6-6 6 6 6" />
                </svg>
              </button>
            )}
            <h2 className="settings-phone-title" id="settings-title">{phoneList ? "Settings" : SECTION_LABELS[section]}</h2>
            {close}
          </header>
          {phoneList ? (
            <nav className="settings-nav settings-phone-list" aria-label="Settings sections">
              {navItems}
              {buildStamp}
            </nav>
          ) : (
            <div className="settings-content">{sectionBody}</div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="settings-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) closeSettings();
      }}
    >
      <div
        ref={dialogRef}
        className="settings-window"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        {...overflowMenuLayer("settings")}
      >
        <nav className="settings-nav" aria-label="Settings sections">
          <div className="settings-nav-title" id="settings-title">Settings</div>
          {navItems}
          {buildStamp}
        </nav>
        <div className="settings-content">
          <header className="settings-content-header">
            <h2 className="settings-content-title">{SECTION_LABELS[section]}</h2>
            {close}
          </header>
          {sectionBody}
        </div>
      </div>
    </div>
  );
}
