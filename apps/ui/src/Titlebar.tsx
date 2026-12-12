import { useSyncExternalStore } from "react";
import { buildIdentityMismatch, parseBridgeBuildIdentity, readBuildInfo, readSourceShas, type BuildInfo, type BridgeBuildIdentity, type SourceShas } from "./buildTag";
import { resolveBridgeUrl } from "./settings/bridgeClient";
import { closeSettings, getSettingsState, openSettings, subscribeSettings } from "./settings/settingsStore";
import { AppUpdateTitlebarButton } from "./appUpdate/AppUpdatePanel";
import "./InsightsWorkspace.css";
import "./components/dismissiblePanel.css";

// ---------------------------------------------------------------------------
// Bridge sha store (86akk10pm).
//
// The symptom this card exists to kill is a merged Bridge change sitting inert
// behind a `dist` nobody rebuilt. The UI's own sha cannot show that — it is
// stamped by a different build, by a different tool, at a different time. So the
// header carries BOTH, labelled, and the two disagreeing is the diagnosis.
//
// The Bridge's sha is only knowable over the wire, so it is an external store:
// one unauthenticated GET /health on first subscribe, never polled, and silently
// absent if it fails. A header ornament must not retry at a live daemon.
// ---------------------------------------------------------------------------
let bridgeSha: string | null = null;
let bridgeIdentity: BridgeBuildIdentity = { sha: "unstamped", date: "unstamped", dirty: null };
let bridgeShaRequested = false;
const bridgeShaListeners = new Set<() => void>();

async function loadBridgeSha(): Promise<void> {
  try {
    const res = await fetch(`${resolveBridgeUrl()}/health`, { method: "GET" });
    if (!res.ok) return;
    bridgeIdentity = parseBridgeBuildIdentity(await res.json());
    const sha = bridgeIdentity.sha;
    if (!sha) return;
    bridgeSha = sha;
    for (const listener of bridgeShaListeners) listener();
  } catch {
    // No Bridge, no answer, no sha shown. Never a guess.
  }
}

export function subscribeBridgeSha(listener: () => void): () => void {
  bridgeShaListeners.add(listener);
  if (!bridgeShaRequested && typeof fetch === "function") {
    bridgeShaRequested = true;
    void loadBridgeSha();
  }
  return () => {
    bridgeShaListeners.delete(listener);
  };
}

export function getBridgeSha(): string | null {
  return bridgeSha;
}

/** The running Bridge's full build identity, for the settings build foot. */
export function getBridgeIdentity(): BridgeBuildIdentity {
  return bridgeIdentity;
}

/** Test seam: forget the fetched sha and let the next subscribe ask again. */
export function resetBridgeShaForTests(next: string | null = null, source?: SourceShas): void {
  bridgeSha = next;
  bridgeIdentity = { sha: next ?? "unstamped", date: "unstamped", dirty: null, ...(source ? { source } : {}) };
  bridgeShaRequested = false;
  bridgeShaListeners.clear();
}

// ---------------------------------------------------------------------------
// Minute clock (86akmca5j).
//
// UTC and US Central wall time, side by side, minute resolution. Central comes
// from the IANA zone America/Chicago via Intl — never a fixed offset, so DST
// turns itself. Updates ride a single timeout chained from one minute boundary
// to the next; a 1 s titlebar re-render loop would fight the open renderer-CPU
// card (86akke62k).
// ---------------------------------------------------------------------------
const minuteListeners = new Set<() => void>();
let minuteTimer: ReturnType<typeof setTimeout> | null = null;

function minuteNow(): number {
  return Math.floor(Date.now() / 60_000);
}

function scheduleMinuteTick(): void {
  const now = Date.now();
  minuteTimer = setTimeout(
    () => {
      minuteTimer = null;
      for (const listener of minuteListeners) listener();
      if (minuteListeners.size > 0) scheduleMinuteTick();
    },
    (minuteNow() + 1) * 60_000 - now,
  );
}

function subscribeMinuteClock(listener: () => void): () => void {
  minuteListeners.add(listener);
  if (minuteTimer === null) scheduleMinuteTick();
  return () => {
    minuteListeners.delete(listener);
    if (minuteListeners.size === 0 && minuteTimer !== null) {
      clearTimeout(minuteTimer);
      minuteTimer = null;
    }
  };
}

/** Test seam: the store driving the clock, so tick behaviour is assertable. */
export const minuteClockForTests = { subscribeMinuteClock, minuteNow };

const utcClockFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
const centralClockFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "America/Chicago",
});

export interface InsightsWorkspaceState {
  readonly open: boolean;
}

const CLOSED_INSIGHTS: InsightsWorkspaceState = {
  open: false,
};

let insightsState = CLOSED_INSIGHTS;
const insightsListeners = new Set<() => void>();

export function subscribeInsights(listener: () => void): () => void {
  insightsListeners.add(listener);
  return () => {
    insightsListeners.delete(listener);
  };
}

export function getInsightsState(): InsightsWorkspaceState {
  return insightsState;
}

export function openInsights(): void {
  insightsState = { open: true };
  for (const listener of insightsListeners) listener();
}

export function closeInsights(): void {
  insightsState = { open: false };
  for (const listener of insightsListeners) listener();
}

/** Test seam: reset open state and notify listeners. */
export const insightsWorkspaceForTests = {
  reset(): void {
    insightsState = CLOSED_INSIGHTS;
    for (const listener of insightsListeners) listener();
  },
  open(): void {
    openInsights();
  },
  close(): void {
    closeInsights();
  },
};

/** The Settings gear: opens the one settings window on its last section. */
export function SettingsEntry() {
  const state = useSyncExternalStore(subscribeSettings, getSettingsState, getSettingsState);
  return (
    <button
      type="button"
      className="atlas-titlebar-diagnostics atlas-titlebar-settings"
      aria-haspopup="dialog"
      aria-expanded={state.open}
      title="Settings: projects, accounts, appearance, updates and diagnostics"
      onClick={() => (state.open ? closeSettings() : openSettings())}
    >
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
      Settings
    </button>
  );
}

export function InsightsEntry({ onOpen }: { onOpen?: () => void } = {}) {
  const state = useSyncExternalStore(subscribeInsights, getInsightsState, getInsightsState);
  return (
    <button
      type="button"
      className="atlas-titlebar-insights"
      aria-haspopup="dialog"
      aria-expanded={state.open}
      title="Insights: overview, models, work, usage and quality"
      onClick={() => {
        openInsights();
        onOpen?.();
      }}
    >
      Insights
    </button>
  );
}

export function Titlebar({
  buildInfo = readBuildInfo(), sourceShas = readSourceShas(), terminalsOpen = false, onToggleTerminals,
}: {
  buildInfo?: BuildInfo;
  sourceShas?: SourceShas;
  terminalsOpen?: boolean;
  onToggleTerminals?: () => void;
} = {}) {
  // The version, date and build codes moved to the settings window's foot;
  // the prop stays so existing callers and tests keep passing them in.
  void buildInfo;
  const daemonSha = useSyncExternalStore(subscribeBridgeSha, getBridgeSha, getBridgeSha);
  const minute = useSyncExternalStore(subscribeMinuteClock, minuteNow, minuteNow);
  const minuteDate = new Date(minute * 60_000);

  return (
    <div className="atlas-titlebar">
      <div className="atlas-titlebar-brand">
        <span className="atlas-brand-mark">MERIDIAN</span>
        {daemonSha && buildIdentityMismatch(sourceShas, bridgeIdentity) &&
          <span className="atlas-brand-mismatch" role="status" title="The running Bridge is not the Bridge code this UI was built with. Rebuild and restart the Bridge.">Build mismatch</span>}
      </div>
      <div className="atlas-titlebar-drag" />
      {/* the maintainer, 2026-09-19: far right, a hair bigger, boxed. Small is fine. */}
      <div className="atlas-titlebar-clock" title="UTC and US Central time">
        <span className="atlas-brand-clock atlas-brand-clock-utc" title="Coordinated Universal Time">
          UTC {utcClockFormat.format(minuteDate)}
        </span>
        <span
          className="atlas-brand-clock atlas-brand-clock-ct"
          title="US Central time (America/Chicago)"
        >
          CT {centralClockFormat.format(minuteDate)}
        </span>
      </div>
      <button
        type="button"
        className="atlas-titlebar-chat"
        aria-expanded={terminalsOpen}
        title={terminalsOpen ? "Return to Tasks & Chat" : "Open terminals for the current project"}
        onClick={onToggleTerminals}
      >
        {terminalsOpen ? "Tasks" : "Terminals"}
      </button>
      <AppUpdateTitlebarButton />
      <InsightsEntry />
      <SettingsEntry />
    </div>
  );
}
