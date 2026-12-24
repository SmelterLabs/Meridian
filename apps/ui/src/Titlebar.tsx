import { useSyncExternalStore } from "react";
import { buildIdentityMismatch, parseBridgeBuildIdentity, readBuildInfo, readSourceShas, type BuildInfo, type BridgeBuildIdentity, type SourceShas } from "./buildTag";
import { resolveBridgeUrl } from "./settings/bridgeClient";
import { bootstrapDaemonToken, requestBridge } from "./transport/http";
import { closeSettings, getSettingsState, openSettings, subscribeSettings } from "./settings/settingsStore";
import { AppUpdateTitlebarButton } from "./appUpdate/AppUpdatePanel";
import type { ContextMenuAction } from "./components/ContextMenu";
import { clockTime, localTimeZone, zoneLabel } from "./clockZones";
import { getClockZones, subscribeClockZones } from "./transport/clockSettings";
import "./components/dismissiblePanel.css";

// ---------------------------------------------------------------------------
// Bridge sha store.
//
// The symptom this exists to kill is a merged Bridge change sitting inert
// behind a `dist` nobody rebuilt. The UI's own sha cannot show that — it is
// stamped by a different build, by a different tool, at a different time. So the
// header carries BOTH, labelled, and the two disagreeing is the diagnosis.
//
// The Bridge's sha is only knowable over the wire, so it is an external store:
// one GET /health on first subscribe (the build is told only to a signed-in cockpit), never polled, and silently
// absent if it fails. A header ornament must not retry at a live daemon.
// ---------------------------------------------------------------------------
let bridgeSha: string | null = null;
let bridgeIdentity: BridgeBuildIdentity = { sha: "unstamped", date: "unstamped", dirty: null };
let bridgeShaRequested = false;
const bridgeShaListeners = new Set<() => void>();

async function loadBridgeSha(): Promise<void> {
  try {
    await bootstrapDaemonToken();
    const res = await requestBridge(`${resolveBridgeUrl()}/health`, { method: "GET" });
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
// Minute clock.
//
// The computer's own wall time, then any extra zones saved in Settings, side by
// side at minute resolution. Updates ride a single timeout chained from one
// minute boundary to the next: a 1 s titlebar re-render loop would cost renderer
// CPU on every open page for a clock that shows no seconds.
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

/** The Settings gear: opens the one settings window on its last section. */
export function SettingsEntry() {
  const state = useSyncExternalStore(subscribeSettings, getSettingsState, getSettingsState);
  return (
    <button
      type="button"
      className="meridian-titlebar-diagnostics meridian-titlebar-settings"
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

/** The class of the bar's element: a right-click inside it gets `titlebarMenuActions`. */
export const TITLEBAR_CLASS = "meridian-titlebar";

/** The bar's right-click items: the two controls it already has. The app-wide menu (Shell) opens them, so
 *  the bar itself stays free of state. */
export function titlebarMenuActions({ terminalsOpen, onToggleTerminals }: {
  terminalsOpen: boolean;
  onToggleTerminals?: (() => void) | undefined;
}): Array<ContextMenuAction | false> {
  const settingsOpen = getSettingsState().open;
  return [
    onToggleTerminals !== undefined && {
      key: "terminals",
      label: terminalsOpen ? "Show Tasks & Chat" : "Open Terminals",
      onSelect: onToggleTerminals,
    },
    {
      key: "settings",
      label: settingsOpen ? "Close Settings" : "Open Settings",
      onSelect: () => (settingsOpen ? closeSettings() : openSettings()),
    },
  ];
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
  const local = localTimeZone();
  // A saved zone that is the computer's own is already on the bar, and one this browser cannot tell the time in is left out.
  const extraClocks = useSyncExternalStore(subscribeClockZones, getClockZones, getClockZones)
    .filter((zone) => zone !== local)
    .flatMap((zone) => {
      const time = clockTime(minuteDate, zone);
      return time === null ? [] : [{ zone, time }];
    });

  return (
    <div className={TITLEBAR_CLASS}>
      <div className="meridian-titlebar-brand">
        <span className="meridian-brand-mark">MERIDIAN</span>
        {daemonSha && buildIdentityMismatch(sourceShas, bridgeIdentity) &&
          <span className="meridian-brand-mismatch" role="status" title="The running Bridge is not the Bridge code this UI was built with. Rebuild and restart the Bridge.">Build mismatch</span>}
      </div>
      <div className="meridian-titlebar-drag" />
      <div className="meridian-titlebar-clock">
        <span className="meridian-brand-clock meridian-brand-clock-local" title={`This computer's time (${local})`}>
          {clockTime(minuteDate, local)}
        </span>
        {extraClocks.map(({ zone, time }) => (
          <span key={zone} className="meridian-brand-clock" title={`${zone}. Change the zones in Settings → Appearance.`}>
            {`${zoneLabel(zone)} ${time}`}
          </span>
        ))}
      </div>
      <button
        type="button"
        className="meridian-titlebar-chat"
        aria-expanded={terminalsOpen}
        title={terminalsOpen ? "Return to Tasks & Chat" : "Open terminals for the current project"}
        onClick={onToggleTerminals}
      >
        {terminalsOpen ? "Tasks" : "Terminals"}
      </button>
      <AppUpdateTitlebarButton />
      <SettingsEntry />
    </div>
  );
}
