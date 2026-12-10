import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from "react";
import { meridianPath } from "./appPath";
import { readBuildInfo } from "./buildTag";
import { useConfirmDialog } from "./components/ConfirmDialog";
import { createSequencedTick, startVisiblePoll } from "./mc/visiblePoll";
import {
  STALE_BUNDLE_POLL_MS,
  defaultStaleBundleCheck,
} from "./staleBundle";
import {
  SESSION_EXPIRED_MESSAGE,
  getSessionExpired,
  requestBridge,
  subscribeSessionExpired,
} from "./transport/http";
import { isDocumentVisible, onVisibilityChange } from "./visibility";
import "./DeployBanner.css";

export const DEPLOY_POLL_MS = 6_000;

export interface DeployStatus {
  building: { ui: boolean; bridge: boolean; runtime: boolean };
  pending: { ui: number; bridge: number; runtime: number };
  bridgeStale: boolean;
  bridgeRestartPending: boolean;
  uiSha: string | null;
  lastError: string | null;
  chatTurns: number;
}

export interface DeployBannerProps {
  /** Override poll interval for deploy status (tests). */
  pollMs?: number;
  /** Override stale-bundle poll interval (tests). */
  stalePollMs?: number;
  /** Override stale-bundle check function (tests). */
  checkStale?: () => Promise<boolean>;
  /** Override loaded UI build SHA (tests). */
  buildSha?: string;
  /** Override fetch implementation passed to requestBridge (tests). */
  fetchImpl?: typeof fetch;
  /** Override auth token passed to requestBridge (tests). */
  token?: string | null;
  /** Override page reload action (tests). */
  onReload?: () => void;
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function parseDeployStatus(raw: unknown): DeployStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const building = obj.building && typeof obj.building === "object" && !Array.isArray(obj.building)
    ? (obj.building as Record<string, unknown>)
    : null;
  const pending = obj.pending && typeof obj.pending === "object" && !Array.isArray(obj.pending)
    ? (obj.pending as Record<string, unknown>)
    : null;
  if (!building || !pending) return null;
  return {
    building: {
      ui: Boolean(building.ui),
      bridge: Boolean(building.bridge),
      runtime: Boolean(building.runtime),
    },
    pending: {
      ui: asNonNegativeInt(pending.ui),
      bridge: asNonNegativeInt(pending.bridge),
      runtime: asNonNegativeInt(pending.runtime),
    },
    bridgeStale: Boolean(obj.bridgeStale),
    bridgeRestartPending: Boolean(obj.bridgeRestartPending),
    uiSha: typeof obj.uiSha === "string" && obj.uiSha.trim() ? obj.uiSha.trim() : null,
    lastError: typeof obj.lastError === "string" && obj.lastError.trim() ? obj.lastError.trim() : null,
    chatTurns: asNonNegativeInt(obj.chatTurns),
  };
}

const BRIDGE_RESTART_WAITING_TITLE =
  "Bridge restart is queued and will run automatically as soon as active chats finish.";

function formatChatTurns(count: number): string {
  return count === 1 ? "1 chat running" : `${count} chats running`;
}

function formatWaitingForChats(count: number): string {
  return count === 1 ? "Waiting for 1 chat…" : `Waiting for ${count} chats…`;
}

export function DeployBanner(props: DeployBannerProps = {}): JSX.Element | null {
  const {
    pollMs = DEPLOY_POLL_MS,
    stalePollMs = STALE_BUNDLE_POLL_MS,
    checkStale,
    buildSha,
    fetchImpl,
    token,
    onReload,
  } = props;

  const [status, setStatus] = useState<DeployStatus | null>(null);
  const [stale, setStale] = useState(false);
  const [busyAction, setBusyAction] = useState<"bridge" | "runtime" | null>(null);
  const [bridgeRestarting, setBridgeRestarting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedServerError, setDismissedServerError] = useState<string | null>(null);

  const sessionExpired = useSyncExternalStore(
    subscribeSessionExpired,
    getSessionExpired,
    () => false,
  );
  const { confirm, dialog } = useConfirmDialog();
  const refreshRef = useRef<(() => void) | null>(null);

  const reqOpts = fetchImpl !== undefined || token !== undefined
    ? { ...(fetchImpl !== undefined ? { fetchImpl } : {}), ...(token !== undefined ? { token } : {}) }
    : undefined;

  // Poll GET /deploy/status while the document is visible. Older Bridges (404)
  // and transient network hiccups fail silently.
  useEffect(() => {
    const sequencer = createSequencedTick(async (isLatest) => {
      try {
        const res = await requestBridge(
          meridianPath("/deploy/status"),
          { method: "GET" },
          reqOpts,
        );
        const parsed = parseDeployStatus(await res.json());
        if (!isLatest() || !parsed) return;
        setStatus(parsed);
        if (
          parsed.lastError !== null ||
          (parsed.pending.bridge === 0 && !parsed.bridgeStale && !parsed.building.bridge && !parsed.bridgeRestartPending)
        ) {
          setBridgeRestarting(false);
        }
      } catch {
        // Silent: older Bridge without /deploy/status or temporary disconnect.
      }
    });
    refreshRef.current = () => sequencer.run();
    const stop = startVisiblePoll({
      tick: () => sequencer.runUnlessInflight(),
      onReturn: () => sequencer.run(),
      isVisible: isDocumentVisible,
      onVisibilityChange,
      pollMs,
    });
    return () => {
      refreshRef.current = null;
      stop();
      sequencer.dispose();
    };
  }, [pollMs, fetchImpl, token]);

  // Notify the Bridge once on mount with the loaded UI build SHA so refreshing
  // the page automatically clears pending.ui.
  useEffect(() => {
    const sha = (buildSha !== undefined ? buildSha : readBuildInfo().sha).trim();
    if (!sha || sha === "unstamped") return;
    let cancelled = false;
    void requestBridge(
      meridianPath("/deploy/ui-loaded"),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha }),
      },
      reqOpts,
    )
      .then((res) => res.json().catch(() => null))
      .then((body: unknown) => {
        if (cancelled) return;
        if (body && typeof body === "object" && (body as { cleared?: unknown }).cleared === true) {
          refreshRef.current?.();
        }
      })
      .catch(() => {
        // Silent on older Bridges or network errors.
      });
    return () => {
      cancelled = true;
    };
  }, [buildSha, fetchImpl, token]);

  // Keep stale-bundle detection unified in this banner so there is never a
  // duplicate reload bar on older Bridges or manual UI builds.
  useEffect(() => {
    if (stale) return;
    const runCheck = checkStale ?? defaultStaleBundleCheck();
    let cancelled = false;
    const tick = () => {
      void runCheck()
        .then((next) => {
          if (!cancelled && next) setStale(true);
        })
        .catch(() => {
          // Fail open: a probe error must not claim the window is stale.
        });
    };
    const stop = startVisiblePoll({
      tick,
      isVisible: isDocumentVisible,
      onVisibilityChange,
      pollMs: stalePollMs,
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [checkStale, stalePollMs, stale]);

  const handleReload = useCallback(() => {
    if (onReload) onReload();
    else if (typeof window !== "undefined") window.location.reload();
  }, [onReload]);

  const handleRestartBridge = useCallback(async () => {
    if (busyAction) return;
    setActionError(null);
    setDismissedServerError(null);
    setBusyAction("bridge");
    try {
      await requestBridge(
        meridianPath("/deploy/restart-bridge"),
        { method: "POST" },
        reqOpts,
      );
      setBridgeRestarting(true);
      refreshRef.current?.();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Bridge restart failed.");
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, fetchImpl, token]);

  const handleRestartRuntime = useCallback(async () => {
    if (busyAction) return;
    const accepted = await confirm({
      title: "Restart Runtime?",
      detail: "Rebuilding and swapping the Runtime closes all open terminal tiles. Active chat sessions are preserved.",
      confirmLabel: "Restart Runtime",
      cancelLabel: "Cancel",
      tone: "danger",
    });
    if (!accepted) return;
    setActionError(null);
    setBusyAction("runtime");
    try {
      await requestBridge(
        meridianPath("/deploy/restart-runtime"),
        { method: "POST" },
        reqOpts,
      );
      refreshRef.current?.();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Runtime restart failed.");
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, confirm, fetchImpl, token]);

  const serverError = status?.lastError && status.lastError !== dismissedServerError
    ? status.lastError
    : null;
  const visibleError = actionError ?? serverError;

  const buildingUi = Boolean(status?.building.ui);
  const buildingBridge = Boolean(status?.building.bridge);
  const buildingRuntime = Boolean(status?.building.runtime);
  const pendingUi = status?.pending.ui ?? 0;
  const pendingBridge = status?.pending.bridge ?? 0;
  const pendingRuntime = status?.pending.runtime ?? 0;
  const bridgeStale = Boolean(status?.bridgeStale);
  const isBridgeRestartPending = bridgeRestarting || Boolean(status?.bridgeRestartPending);
  const chatTurns = status?.chatTurns ?? 0;

  const showStaleUiFallback = stale && !buildingUi && pendingUi === 0;
  const showStaleBridgeFallback = bridgeStale && !buildingBridge && pendingBridge === 0;
  const hasContent =
    sessionExpired ||
    showStaleUiFallback ||
    showStaleBridgeFallback ||
    buildingUi ||
    buildingBridge ||
    buildingRuntime ||
    pendingUi > 0 ||
    pendingBridge > 0 ||
    pendingRuntime > 0 ||
    isBridgeRestartPending ||
    Boolean(visibleError);

  if (!hasContent) {
    return dialog ? <>{dialog}</> : null;
  }

  return (
    <>
      <div
        className="deploy-banner"
        data-testid="deploy-banner"
        role="status"
        aria-live="polite"
      >
        <div className="deploy-banner-items">
          {sessionExpired ? (
            <div className="deploy-banner-item deploy-banner-item--error" data-testid="deploy-session-expired">
              <span className="deploy-banner-label">{SESSION_EXPIRED_MESSAGE}</span>
              <button
                type="button"
                className="deploy-banner-btn deploy-banner-btn--primary"
                onClick={handleReload}
              >
                Reload
              </button>
            </div>
          ) : null}

          {buildingUi ? (
            <div className="deploy-banner-item deploy-banner-item--building" data-testid="deploy-ui-building">
              <span className="deploy-banner-dot" aria-hidden="true" />
              <span className="deploy-banner-label">Building UI…</span>
            </div>
          ) : pendingUi > 0 ? (
            <div className="deploy-banner-item" data-testid="deploy-ui-pending">
              <span className="deploy-banner-label">
                UI updated{" "}
                <span className="deploy-banner-count" data-testid="deploy-ui-count">({pendingUi})</span>
              </span>
              <button
                type="button"
                className="deploy-banner-btn deploy-banner-btn--primary"
                data-testid="deploy-ui-refresh"
                onClick={handleReload}
              >
                Refresh
              </button>
            </div>
          ) : showStaleUiFallback ? (
            <div className="deploy-banner-item" data-testid="deploy-ui-stale">
              <span className="deploy-banner-label">UI updated</span>
              <button
                type="button"
                className="deploy-banner-btn deploy-banner-btn--primary"
                data-testid="deploy-ui-refresh"
                onClick={handleReload}
              >
                Refresh
              </button>
            </div>
          ) : null}

          {buildingBridge ? (
            <div className="deploy-banner-item deploy-banner-item--building" data-testid="deploy-bridge-building">
              <span className="deploy-banner-dot" aria-hidden="true" />
              <span className="deploy-banner-label">Building Bridge…</span>
            </div>
          ) : isBridgeRestartPending ? (
            chatTurns > 0 ? (
              <div
                className="deploy-banner-item deploy-banner-item--building"
                data-testid="deploy-bridge-waiting"
                title={BRIDGE_RESTART_WAITING_TITLE}
              >
                <span className="deploy-banner-dot" aria-hidden="true" />
                <span className="deploy-banner-label">
                  Bridge restart
                  {pendingBridge > 0 ? (
                    <>
                      {" "}
                      <span className="deploy-banner-count" data-testid="deploy-bridge-count">({pendingBridge})</span>
                    </>
                  ) : null}
                </span>
                <span className="deploy-banner-note" data-testid="deploy-bridge-waiting-label">
                  {formatWaitingForChats(chatTurns)}
                </span>
              </div>
            ) : (
              <div className="deploy-banner-item deploy-banner-item--building" data-testid="deploy-bridge-restarting">
                <span className="deploy-banner-dot" aria-hidden="true" />
                <span className="deploy-banner-label">Restarting Bridge…</span>
              </div>
            )
          ) : pendingBridge > 0 ? (
            <div className="deploy-banner-item" data-testid="deploy-bridge-pending">
              <span className="deploy-banner-label">
                Bridge restart{" "}
                <span className="deploy-banner-count" data-testid="deploy-bridge-count">({pendingBridge})</span>
              </span>
              {chatTurns > 0 ? (
                <span className="deploy-banner-note" data-testid="deploy-chat-turns">
                  {formatChatTurns(chatTurns)}
                </span>
              ) : null}
              <button
                type="button"
                className="deploy-banner-btn"
                data-testid="deploy-bridge-restart"
                disabled={busyAction !== null}
                onClick={() => void handleRestartBridge()}
              >
                {busyAction === "bridge" ? "Starting…" : "Restart Bridge"}
              </button>
            </div>
          ) : showStaleBridgeFallback ? (
            <div className="deploy-banner-item" data-testid="deploy-bridge-stale">
              <span className="deploy-banner-label">Bridge restart</span>
              {chatTurns > 0 ? (
                <span className="deploy-banner-note" data-testid="deploy-chat-turns">
                  {formatChatTurns(chatTurns)}
                </span>
              ) : null}
              <button
                type="button"
                className="deploy-banner-btn"
                data-testid="deploy-bridge-restart"
                disabled={busyAction !== null}
                onClick={() => void handleRestartBridge()}
              >
                {busyAction === "bridge" ? "Starting…" : "Restart Bridge"}
              </button>
            </div>
          ) : null}

          {buildingRuntime ? (
            <div className="deploy-banner-item deploy-banner-item--building" data-testid="deploy-runtime-building">
              <span className="deploy-banner-dot" aria-hidden="true" />
              <span className="deploy-banner-label">Rebuilding Runtime…</span>
            </div>
          ) : pendingRuntime > 0 ? (
            <div className="deploy-banner-item" data-testid="deploy-runtime-pending">
              <span className="deploy-banner-label">
                Runtime restart{" "}
                <span className="deploy-banner-count" data-testid="deploy-runtime-count">({pendingRuntime})</span>
              </span>
              <button
                type="button"
                className="deploy-banner-btn deploy-banner-btn--danger"
                data-testid="deploy-runtime-restart"
                disabled={busyAction !== null}
                onClick={() => void handleRestartRuntime()}
              >
                {busyAction === "runtime" ? "Starting…" : "Restart Runtime"}
              </button>
            </div>
          ) : null}

          {visibleError ? (
            <div className="deploy-banner-item deploy-banner-item--error" data-testid="deploy-error">
              <span className="deploy-banner-error-text">{visibleError}</span>
              <button
                type="button"
                className="deploy-banner-btn"
                data-testid="deploy-error-retry"
                onClick={() => {
                  setActionError(null);
                  setDismissedServerError(null);
                  refreshRef.current?.();
                }}
              >
                Retry
              </button>
              <button
                type="button"
                className="deploy-banner-dismiss"
                data-testid="deploy-error-dismiss"
                aria-label="Dismiss deploy error"
                onClick={() => {
                  if (actionError) setActionError(null);
                  else if (status?.lastError) setDismissedServerError(status.lastError);
                }}
              >
                ×
              </button>
            </div>
          ) : null}
        </div>
      </div>
      {dialog}
    </>
  );
}
