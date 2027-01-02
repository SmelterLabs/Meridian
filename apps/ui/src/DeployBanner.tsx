import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { meridianPath } from "./appPath";
import { readBuildInfo } from "./buildTag";
import { useConfirmDialog } from "./components/ConfirmDialog";
import { createSequencedTick, startVisiblePoll } from "./mc/visiblePoll";
import {
  STALE_BUNDLE_POLL_MS,
  defaultStaleBundleCheck,
} from "./staleBundle";
import {
  PERIODIC_READ_TIMEOUT_MS,
  requestBridge,
} from "./transport/http";
import { isDocumentVisible, onVisibilityChange } from "./visibility";
import "./DeployBanner.css";

export const DEPLOY_POLL_MS = 6_000;

/** How long the Bridge may stay unreachable once a restart is expected before the banner says it has not
 *  come back. A restart that works closes the port for about a second, or a few seconds through the script. */
export const BRIDGE_RESTART_OVERDUE_MS = 30_000;

export const BRIDGE_RESTART_OVERDUE_MESSAGE =
  "The Bridge is still unreachable. Check bridge-restart.log and bridge.log for startup errors.";

export type DeployErrorKind = "build" | "runtime" | "bridge-restart" | "notice";

export interface DeployStatus {
  building: { ui: boolean; bridge: boolean; runtime: boolean };
  pending: { ui: number; bridge: number; runtime: number };
  bridgeStale: boolean;
  bridgeRestartPending: boolean;
  uiSha: string | null;
  lastError: string | null;
  /** What `lastError` is about; null from a Bridge built before it reported error kinds. */
  lastErrorKind: DeployErrorKind | null;
  /** Every chat, task and plan turn plus every review in flight. */
  chatTurns: number;
  /** What a Bridge restart waits for, by kind; null from a Bridge built before it reported them. */
  restartBlockers: RestartBlockers | null;
}

/** Work in flight that would not start again by itself after a Bridge restart, so the restart waits for it. */
export interface RestartBlockers {
  projectChats: number;
  reviews: number;
  /** Turns that open, merge or repair a pull request. */
  shipping: number;
  /** Task turns and plan steps that would not resume: being stopped, in a paused plan, or resumed once already. */
  tasks: number;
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
  /** Override page reload action (tests). */
  onReload?: () => void;
  /** Override how long a restarting Bridge may stay unreachable before the banner says so (tests). */
  restartOverdueMs?: number;
  /** Called when a UI or Bridge build finishes (succeeded or failed), so the updater indicator can refresh. */
  onBuildSettled?: () => void;
}

function asNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function parseRestartBlockers(raw: unknown): RestartBlockers | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  return {
    projectChats: asNonNegativeInt(obj.projectChats),
    reviews: asNonNegativeInt(obj.reviews),
    shipping: asNonNegativeInt(obj.shipping),
    tasks: asNonNegativeInt(obj.tasks),
  };
}

function parseErrorKind(raw: unknown): DeployErrorKind | null {
  return raw === "build" || raw === "runtime" || raw === "bridge-restart" || raw === "notice" ? raw : null;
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
    lastErrorKind: parseErrorKind(obj.lastErrorKind),
    chatTurns: asNonNegativeInt(obj.chatTurns),
    restartBlockers: parseRestartBlockers(obj.restartBlockers),
  };
}

export const BRIDGE_RESTART_RESUME_NOTE =
  "Running tasks and plan steps do not hold the restart up: they are interrupted and resume by themselves after it.";

export const BRIDGE_RESTART_WAITING_TITLE =
  `The Bridge restart is queued and runs by itself as soon as these finish. ${BRIDGE_RESTART_RESUME_NOTE}`;

const BLOCKER_KINDS: readonly (readonly [keyof RestartBlockers, string, string])[] = [
  ["projectChats", "Project Chat", "Project Chats"],
  ["reviews", "review", "reviews"],
  ["shipping", "pull request step", "pull request steps"],
  ["tasks", "task that will not resume", "tasks that will not resume"],
];

/** What a Bridge restart is waiting for, in words ("1 Project Chat, 2 reviews"); null when nothing holds it.
 *  Kinds with nothing running are left out. A Bridge that reports only a number is described as chats. */
export function describeRestartBlockers(status: Pick<DeployStatus, "chatTurns" | "restartBlockers">): string | null {
  if (!status.restartBlockers) {
    if (status.chatTurns <= 0) return null;
    return status.chatTurns === 1 ? "1 chat" : `${status.chatTurns} chats`;
  }
  const blockers = status.restartBlockers;
  const parts = BLOCKER_KINDS
    .filter(([kind]) => blockers[kind] > 0)
    .map(([kind, one, many]) => `${blockers[kind]} ${blockers[kind] === 1 ? one : many}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

export function DeployBanner(props: DeployBannerProps = {}): JSX.Element | null {
  const {
    pollMs = DEPLOY_POLL_MS,
    stalePollMs = STALE_BUNDLE_POLL_MS,
    checkStale,
    buildSha,
    fetchImpl,
    onReload,
    restartOverdueMs = BRIDGE_RESTART_OVERDUE_MS,
    onBuildSettled,
  } = props;

  const [status, setStatus] = useState<DeployStatus | null>(null);
  const [stale, setStale] = useState(false);
  const [busyAction, setBusyAction] = useState<"build" | "bridge" | "runtime" | null>(null);
  const [bridgeRestarting, setBridgeRestarting] = useState(false);
  const [restartOverdue, setRestartOverdue] = useState(false);
  /** Mirrors `bridgeRestarting` for the poll: Restart Bridge was clicked here and nothing has cleared it. */
  const restartAskedRef = useRef(false);
  /** True while a Bridge restart is under way or about to be: asked for here, reported pending, or a Bridge
   *  build is running. A stale or pending build alone does not imply a restart. */
  const restartExpectedRef = useRef(false);
  /** When the Bridge first failed to answer during an expected restart. */
  const unreachableSinceRef = useRef<number | null>(null);
  /** Tracks whether a UI or Bridge build was running on the last poll so we notify once when it settles. */
  const wasBuildingRef = useRef(false);
  const onBuildSettledRef = useRef(onBuildSettled);
  onBuildSettledRef.current = onBuildSettled;
  const [actionError, setActionError] = useState<{
    message: string;
    kind: "build" | "bridge-restart" | "runtime";
  } | null>(null);
  const [dismissedServerError, setDismissedServerError] = useState<string | null>(null);

  const { confirm, dialog } = useConfirmDialog();
  const refreshRef = useRef<(() => void) | null>(null);

  const reqOpts = fetchImpl !== undefined ? { fetchImpl } : undefined;
  // The status poll is given up when the Bridge does not answer; the actions below are not.
  const pollOpts = { ...reqOpts, timeoutMs: PERIODIC_READ_TIMEOUT_MS };

  // Poll GET /deploy/status while the document is visible. Older Bridges (404)
  // and transient network hiccups fail silently.
  useEffect(() => {
    const sequencer = createSequencedTick(async (isLatest) => {
      try {
        const res = await requestBridge(
          meridianPath("/deploy/status"),
          { method: "GET" },
          pollOpts,
        );
        const parsed = parseDeployStatus(await res.json());
        if (!isLatest() || !parsed) return;
        unreachableSinceRef.current = null;
        setRestartOverdue(false);
        setStatus(parsed);
        const nowBuilding = parsed.building.ui || parsed.building.bridge;
        if (wasBuildingRef.current && !nowBuilding) {
          onBuildSettledRef.current?.();
        }
        wasBuildingRef.current = nowBuilding;
        if (
          parsed.lastError !== null ||
          (parsed.pending.bridge === 0 && !parsed.bridgeStale && !parsed.building.bridge && !parsed.bridgeRestartPending)
        ) {
          setBridgeRestarting(false);
          restartAskedRef.current = false;
        }
        // A Bridge build ends in a restart within moments, too fast for a poll to see it reported pending.
        restartExpectedRef.current = parsed.bridgeRestartPending || restartAskedRef.current ||
          parsed.building.bridge;
      } catch {
        // Silent: older Bridge without /deploy/status or temporary disconnect. A Bridge that stays away
        // during a build or restart is the exception. Report the outage without assuming a cause.
        if (!isLatest() || !restartExpectedRef.current) return;
        const since = unreachableSinceRef.current ?? (unreachableSinceRef.current = Date.now());
        if (Date.now() - since >= restartOverdueMs) setRestartOverdue(true);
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
  }, [pollMs, fetchImpl, restartOverdueMs]);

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
  }, [buildSha, fetchImpl]);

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

  const handleRetryBuild = useCallback(async () => {
    if (busyAction) return;
    setActionError(null);
    setDismissedServerError(null);
    setBusyAction("build");
    try {
      await requestBridge(
        meridianPath("/deploy/retry"),
        { method: "POST" },
        reqOpts,
      );
      refreshRef.current?.();
    } catch (error) {
      setActionError({
        message: error instanceof Error ? error.message : "Build retry failed.",
        kind: "build",
      });
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, fetchImpl]);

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
      restartAskedRef.current = true;
      restartExpectedRef.current = true;
      refreshRef.current?.();
    } catch (error) {
      setActionError({
        message: error instanceof Error ? error.message : "Bridge restart failed.",
        kind: "bridge-restart",
      });
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, fetchImpl]);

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
    setDismissedServerError(null);
    setBusyAction("runtime");
    try {
      await requestBridge(
        meridianPath("/deploy/restart-runtime"),
        { method: "POST" },
        reqOpts,
      );
      refreshRef.current?.();
    } catch (error) {
      setActionError({
        message: error instanceof Error ? error.message : "Runtime restart failed.",
        kind: "runtime",
      });
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, confirm, fetchImpl]);

  const serverError = status?.lastError && status.lastError !== dismissedServerError
    ? status.lastError
    : null;
  const visibleError = actionError?.message ?? serverError;
  const visibleErrorKind: DeployErrorKind | null = actionError
    ? actionError.kind
    : serverError
      ? status?.lastErrorKind ?? null
      : null;

  const buildingUi = Boolean(status?.building.ui);
  const buildingBridge = Boolean(status?.building.bridge);
  const buildingRuntime = Boolean(status?.building.runtime);
  const pendingUi = status?.pending.ui ?? 0;
  const pendingBridge = status?.pending.bridge ?? 0;
  const pendingRuntime = status?.pending.runtime ?? 0;
  const bridgeStale = Boolean(status?.bridgeStale);
  const isBridgeRestartPending = bridgeRestarting || Boolean(status?.bridgeRestartPending);
  const waitingFor = status ? describeRestartBlockers(status) : null;

  const showStaleUiFallback = stale && !buildingUi && pendingUi === 0;
  const showStaleBridgeFallback = bridgeStale && !buildingBridge && pendingBridge === 0;
  const hasContent =
    showStaleUiFallback ||
    showStaleBridgeFallback ||
    buildingUi ||
    buildingBridge ||
    buildingRuntime ||
    pendingUi > 0 ||
    pendingBridge > 0 ||
    pendingRuntime > 0 ||
    isBridgeRestartPending ||
    restartOverdue ||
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

          {restartOverdue ? (
            // The last status the Bridge gave is stale by now, so this comes before what it said.
            <div className="deploy-banner-item deploy-banner-item--error" data-testid="deploy-bridge-overdue">
              <span className="deploy-banner-error-text deploy-banner-error-text--whole">{BRIDGE_RESTART_OVERDUE_MESSAGE}</span>
            </div>
          ) : buildingBridge ? (
            <div className="deploy-banner-item deploy-banner-item--building" data-testid="deploy-bridge-building">
              <span className="deploy-banner-dot" aria-hidden="true" />
              <span className="deploy-banner-label">Building Bridge…</span>
            </div>
          ) : isBridgeRestartPending ? (
            waitingFor ? (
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
                  Waiting for {waitingFor}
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
              {waitingFor ? (
                <span className="deploy-banner-note" data-testid="deploy-chat-turns">
                  {waitingFor} running
                </span>
              ) : null}
              <button
                type="button"
                className="deploy-banner-btn"
                data-testid="deploy-bridge-restart"
                title={BRIDGE_RESTART_RESUME_NOTE}
                disabled={busyAction !== null}
                onClick={() => void handleRestartBridge()}
              >
                {busyAction === "bridge" ? "Starting…" : "Restart Bridge"}
              </button>
            </div>
          ) : showStaleBridgeFallback ? (
            <div className="deploy-banner-item" data-testid="deploy-bridge-stale">
              <span className="deploy-banner-label">Bridge restart</span>
              {waitingFor ? (
                <span className="deploy-banner-note" data-testid="deploy-chat-turns">
                  {waitingFor} running
                </span>
              ) : null}
              <button
                type="button"
                className="deploy-banner-btn"
                data-testid="deploy-bridge-restart"
                title={BRIDGE_RESTART_RESUME_NOTE}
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
              <span className="deploy-banner-error-text" title={visibleError}>{visibleError}</span>
              <button
                type="button"
                className="deploy-banner-btn"
                data-testid="deploy-error-retry"
                disabled={
                  busyAction !== null ||
                  ((visibleErrorKind === "build" || visibleErrorKind === "runtime" || visibleErrorKind === "bridge-restart") &&
                    (buildingUi || buildingBridge || buildingRuntime))
                }
                onClick={() => {
                  if (visibleErrorKind === "build") {
                    void handleRetryBuild();
                  } else if (visibleErrorKind === "runtime") {
                    void handleRestartRuntime();
                  } else if (visibleErrorKind === "bridge-restart") {
                    void handleRestartBridge();
                  } else {
                    setActionError(null);
                    setDismissedServerError(null);
                    refreshRef.current?.();
                  }
                }}
              >
                {visibleErrorKind === "build"
                  ? (busyAction === "build" ? "Retrying…" : "Retry")
                  : visibleErrorKind === "runtime"
                    ? (busyAction === "runtime" ? "Starting…" : "Retry")
                    : visibleErrorKind === "bridge-restart"
                      ? (busyAction === "bridge" ? "Starting…" : "Retry")
                      : "Check status"}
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
