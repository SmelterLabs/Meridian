import { useRef, useSyncExternalStore, type ReactNode } from "react";
import { useModalFocus } from "../components/useModalFocus";
import { AccountSettingsBody } from "./AccountSettings";
import { GitHubSection } from "./GitHubSettings";
import { ReviewSection } from "./ReviewSettings";
import {
  closeSettings,
  getSettingsState,
  showSettingsSection,
  subscribeSettings,
  type SettingsSectionId,
} from "./settingsStore";
import { FAST_CAPABLE_HARNESSES, readFastMode, subscribeFastMode, writeFastMode, type FastCapableHarness } from "../mc/fastMode";
import { getTheme, setTheme, subscribeTheme, THEMES, THEME_LABELS } from "../theme/theme";
import { overflowMenuLayer } from "../mc/overflowMenu";
import { FleetSection } from "../fleet/FleetPanel";
import { AppUpdateSection, runningVersionLabel } from "../appUpdate/AppUpdatePanel";
import { appUpdateController } from "../appUpdate/controller";
import { DiagnosticsSection } from "../diagnostics/DiagnosticsSection";
import { cliUpdatesController } from "../cliUpdates/controller";
import { getBridgeIdentity, getBridgeSha, subscribeBridgeSha } from "../Titlebar";
import { readBuildInfo } from "../buildTag";
import "./settings-window.css";

const FAST_LABELS: Record<FastCapableHarness, string> = {
  claude: "Claude Fast",
  codex: "Codex Fast",
};
const FAST_MULTIPLIERS: Record<FastCapableHarness, string> = {
  claude: "2×",
  codex: "2.5×",
};

export function WorkersSection() {
  const fastSnapshot = useSyncExternalStore(
    subscribeFastMode,
    () => FAST_CAPABLE_HARNESSES.map((harness) => `${harness}:${readFastMode(harness)}`).join("|"),
    () => FAST_CAPABLE_HARNESSES.map((harness) => `${harness}:${readFastMode(harness)}`).join("|"),
  );
  const fastOn = (harness: FastCapableHarness) => fastSnapshot.includes(`${harness}:true`);
  return (
    <div className="settings-workers">
      <p className="settings-note">
        Fast answers sooner on a paid lane, and costs more while it is on: Claude Fast runs at 2× and Codex Fast at 2.5× the usual cost.
      </p>
      {FAST_CAPABLE_HARNESSES.map((harness) => (
        <label key={harness} className="settings-switch-row">
          <span className="settings-switch-label">
            {FAST_LABELS[harness]} <span className="settings-switch-mult">{FAST_MULTIPLIERS[harness]}</span>
          </span>
          <span className="settings-switch">
            <input
              type="checkbox"
              role="switch"
              aria-label={`${FAST_LABELS[harness]} ${FAST_MULTIPLIERS[harness]}`}
              checked={fastOn(harness)}
              onChange={(event) => writeFastMode(harness, event.currentTarget.checked)}
            />
            <span className="settings-switch-track" aria-hidden="true">
              <span className="settings-switch-thumb" />
            </span>
          </span>
        </label>
      ))}
    </div>
  );
}

export function AppearanceSection() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);
  return (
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
  );
}

const SECTION_LABELS: Record<SettingsSectionId, string> = {
  projects: "Projects",
  accounts: "Accounts",
  github: "GitHub",
  workers: "Workers",
  review: "Review",
  appearance: "Appearance",
  updates: "Updates",
  diagnostics: "Diagnostics",
};

const SECTION_ORDER: readonly SettingsSectionId[] = [
  "projects",
  "accounts",
  "github",
  "workers",
  "review",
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
    case "github":
      return <svg {...common}><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><path d="M6 8.5v7M18 8.5c0 4.5-6 3.5-12 6" /></svg>;
    case "workers":
      return <svg {...common}><circle cx="9" cy="8" r="3.2" /><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" /><path d="M16 5.2a3.2 3.2 0 0 1 0 5.6M18 14.9c1.9.7 3 2.5 3 5.1" /></svg>;
    case "review":
      return <svg {...common}><path d="M9 11l3 3 8-8" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>;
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
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalFocus<HTMLDivElement>({
    active: state.open,
    onClose: closeSettings,
    initialFocus: closeButton,
  });
  if (!state.open) return null;

  const visibleSections = SECTION_ORDER.filter((id) => id !== "projects" || projects !== undefined);
  const section: SettingsSectionId =
    state.section === "projects" && projects === undefined ? "accounts" : state.section;
  const updatesWaiting =
    (cliState.data?.rows.filter((row) => row.updateAvailable === true).length ?? 0) +
    (appUpdateState.status?.updateAvailable ? 1 : 0);
  const buildInfo = readBuildInfo();
  const bridgeIdentity = getBridgeIdentity();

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
          {visibleSections.map((id) => (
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
            </button>
          ))}
          <div className="settings-build">
            {/* Meridian's own version on its own line; the build codes of its parts sit below it. */}
            <div data-testid="settings-running-version">{runningVersionLabel(appUpdateState.status)}</div>
            {buildInfo.date ? <div>updated {buildInfo.date}</div> : null}
            {buildInfo.sha ? <div>ui {buildInfo.sha}</div> : null}
            {daemonSha ? (
              <div>bridge {bridgeIdentity.dirty === true ? `${daemonSha}-dirty` : daemonSha}</div>
            ) : null}
          </div>
        </nav>
        <div className="settings-content">
          <header className="settings-content-header">
            <h2 className="settings-content-title">{SECTION_LABELS[section]}</h2>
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
          </header>
          <div className="settings-section">
            {section === "projects" ? projects : null}
            {section === "accounts" ? <AccountSettingsBody /> : null}
            {section === "github" ? <GitHubSection /> : null}
            {section === "workers" ? <WorkersSection /> : null}
            {section === "review" ? <ReviewSection /> : null}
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
        </div>
      </div>
    </div>
  );
}
