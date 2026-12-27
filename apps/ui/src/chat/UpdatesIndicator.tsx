import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openSettings } from "../settings/settingsStore";
import { cliUpdatesController, WAITING_POLL_MS, type CliUpdatesController } from "../cliUpdates/controller";
import { KEEPS_OLD_VERSION, updateActionLabel } from "../cliUpdates/CliUpdatesPanel";
import {
  cancelCliUpdates,
  getCliUpdates,
  refreshCliUpdates,
  runCliUpdates,
  type CliId,
  type CliUpdateRow,
  type CliUpdatesSnapshot,
} from "../transport/cliUpdates";
import { getNewModels, markModelsSeen, refreshModelFleet, type NewModel } from "../transport/modelFleet";
import { formatModelDisplayName } from "../mc/modelDisplayName";
import { isPhoneScreen } from "../smallScreen";
import { ProviderIcon, providerName } from "./ChatModelPicker";

/**
 * Where a browser kept its own list of seen models before the Bridge kept one for every device. Nothing
 * reads it any more: it is removed once the Bridge has answered, so no device keeps a list that differs.
 */
export const SEEN_PROVIDER_MODELS_KEY = "meridian.seenProviderModels.v1";
export const UPDATES_POLL_INTERVAL_MS = 30 * 60 * 1000;
const RUNNING_POLL_MS = 1000;

export interface UpdatesIndicatorClient {
  getCliUpdates(signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  refreshCliUpdates(signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  runCliUpdates(ids: readonly CliId[] | undefined, signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  /** Stops waiting for an armed update. Absent on a client that cannot: the row then shows no Cancel. */
  cancelCliUpdates?(ids: readonly CliId[] | undefined, signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  /** The models nobody has marked seen. The Bridge keeps that list, so every device gets the same answer. */
  getNewModels(signal?: AbortSignal): Promise<readonly NewModel[]>;
  /** Marks models seen on every device and answers with the ones still new. */
  markModelsSeen(models: readonly NewModel[], signal?: AbortSignal): Promise<readonly NewModel[]>;
  /** Asks the CLIs for their model lists again (Recheck). */
  refreshModelFleet(signal?: AbortSignal): Promise<unknown>;
}

const defaultClient: UpdatesIndicatorClient = {
  getCliUpdates: (signal) => getCliUpdates({ signal }),
  refreshCliUpdates: (signal) => refreshCliUpdates({ signal }),
  runCliUpdates: (ids, signal) => runCliUpdates({ signal }, ids),
  cancelCliUpdates: (ids, signal) => cancelCliUpdates({ signal }, ids),
  getNewModels: (signal) => getNewModels({ signal }),
  markModelsSeen: (models, signal) => markModelsSeen(models, { signal }),
  refreshModelFleet: (signal) => refreshModelFleet({ signal }),
};

export function isCliUpdateAvailable(row: CliUpdateRow): boolean {
  return row.updateAvailable === true;
}

/**
 * Whether the pop-up lists a CLI. A row is listed when there is something to do or to watch: an update is
 * available, waiting, queued or running, or it failed. `updatedHere` are the CLIs updated from this open
 * pop-up: such a row stays, as a result with no button, until Recheck or until the pop-up is closed. A CLI
 * that needs nothing is never listed, so the list and the badge cannot disagree.
 */
export function isCliRowListed(row: CliUpdateRow, updatedHere: ReadonlySet<CliId>): boolean {
  if (row.state === "updated") return updatedHere.has(row.id) || isCliUpdateAvailable(row);
  return isCliUpdateAvailable(row) || row.state === "waiting" || row.state === "queued" ||
    row.state === "running" || row.state === "failed";
}

export function modelSeenKey(provider: NewModel["provider"], id: string): string {
  return `${provider}:${id}`;
}

/** A model's name as the list shows it: the CLI's own label, without the family the provider badge already says. */
export function newModelLabel(model: NewModel): string {
  return formatModelDisplayName(model.id, { provider: model.provider, preferredLabel: model.label, includeFamilyPrefix: false });
}

/** The trigger's accessible name: the CLI updates the badge counts, then the new models the dot stands for. */
export function updatesTriggerLabel(cliUpdates: number, newModels: number): string {
  const parts = [
    cliUpdates > 0 ? `${cliUpdates} ${cliUpdates === 1 ? "update" : "updates"} available` : null,
    newModels > 0 ? `${newModels} new ${newModels === 1 ? "model" : "models"}` : null,
  ].filter((part): part is string => part !== null);
  return parts.join(", ") || "Updates";
}

/** Why a listed update has no working button. A row always says it: a dead button with no reason reads as a fault. */
export function updateBlockedReason(row: CliUpdateRow, anotherRunning: boolean): string | null {
  if (!isCliUpdateAvailable(row) && row.state !== "failed") return null;
  if (row.state === "waiting" || row.state === "queued" || row.state === "running") return null;
  // One update runs at a time, and while it does the Bridge offers no other.
  if (anotherRunning) return "Waiting for the update that is running to finish.";
  // The Bridge's own reason is the row's detail; only a row without one needs these words.
  return row.canUpdate || row.detail ? null : "This update cannot run from here. Open Settings for the details.";
}

function IconUpdateArrow() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 12.25V3.75" />
      <path d="M4.5 7.25 8 3.75l3.5 3.5" />
      <path d="M12.75 2.5v2M11.75 3.5h2" strokeWidth="1.35" />
    </svg>
  );
}

function IconRecheck() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.7h-2.7" />
    </svg>
  );
}

function IconDismiss() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" />
    </svg>
  );
}

function defaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export interface UpdatesIndicatorProps {
  readonly client?: UpdatesIndicatorClient;
  readonly cliController?: CliUpdatesController;
  readonly pollIntervalMs?: number;
  readonly runningPollMs?: number;
  readonly waitingPollMs?: number;
  readonly storage?: Storage | null;
  readonly onOpenSettings?: () => void;
}

export function UpdatesIndicator({
  client = defaultClient,
  cliController = cliUpdatesController,
  pollIntervalMs = UPDATES_POLL_INTERVAL_MS,
  runningPollMs = RUNNING_POLL_MS,
  waitingPollMs = WAITING_POLL_MS,
  storage,
  onOpenSettings,
}: UpdatesIndicatorProps = {}) {
  const resolvedStorage = storage === undefined ? defaultStorage() : storage;
  const [cliSnapshot, setCliSnapshot] = useState<CliUpdatesSnapshot | null>(null);
  const [newModels, setNewModels] = useState<readonly NewModel[]>([]);
  const [open, setOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [mutatingCli, setMutatingCli] = useState(false);
  /** What a press asked for and the Bridge has not answered yet, so the pressed button says so at once. */
  const [pendingCli, setPendingCli] = useState<{ readonly kind: "run" | "cancel"; readonly ids: readonly CliId[] } | null>(null);
  const [markingSeen, setMarkingSeen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** The last thing a press did, said in words: a list that only loses a row does not say why. */
  const [notice, setNotice] = useState<string | null>(null);
  const [recentActionIds, setRecentActionIds] = useState<readonly CliId[]>([]);
  const [pollRetryTick, setPollRetryTick] = useState(0);
  /** Where the list is drawn: beside the button, or on a phone as a sheet resting on the bottom bar. */
  const [anchorPos, setAnchorPos] = useState<{ sheet: boolean; left: number; bottom: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const wasRunningRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyNewModels = useCallback(
    (models: readonly NewModel[]) => {
      setNewModels(models);
      // The Bridge keeps the seen list now. This browser's own list would only differ from it.
      try {
        resolvedStorage?.removeItem(SEEN_PROVIDER_MODELS_KEY);
      } catch {
        // Storage that cannot be written holds nothing to remove.
      }
    },
    [resolvedStorage],
  );

  const loadQuietly = useCallback(
    async (signal?: AbortSignal) => {
      const [cliRes, fleetRes] = await Promise.allSettled([
        client.getCliUpdates(signal),
        client.getNewModels(signal),
      ]);
      if (!mountedRef.current || signal?.aborted) return;
      if (cliRes.status === "fulfilled") {
        setCliSnapshot(cliRes.value);
      }
      if (fleetRes.status === "fulfilled") {
        applyNewModels(fleetRes.value);
      }
    },
    [applyNewModels, client],
  );

  // Initial background load on mount
  useEffect(() => {
    const controller = new AbortController();
    void loadQuietly(controller.signal);
    return () => controller.abort();
  }, [loadQuietly]);

  // Sync with updates or refreshes run from Settings -> Updates
  useEffect(() => {
    return cliController.onSnapshot((snapshot) => {
      if (mountedRef.current) {
        setCliSnapshot(snapshot);
      }
    });
  }, [cliController]);

  // Quietly re-check when the tab/window returns to visible
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && !cliSnapshot?.running) {
        void loadQuietly();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [cliSnapshot?.running, loadQuietly]);

  // Calm background polling interval while document is visible
  useEffect(() => {
    if (pollIntervalMs <= 0) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (cliSnapshot?.running) return;
      void loadQuietly();
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [cliSnapshot?.running, loadQuietly, pollIntervalMs]);

  // Fast poll while a CLI update job is running, and a slower one while an update waits for its CLI to be
  // free; refresh models when the job settles
  const anyWaiting = Boolean(cliSnapshot?.rows.some((row) => row.state === "waiting"));
  useEffect(() => {
    const isRunning = Boolean(cliSnapshot?.running);
    if (!isRunning && anyWaiting) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        void client.getCliUpdates(controller.signal).then(
          (snapshot) => {
            if (mountedRef.current && !controller.signal.aborted) setCliSnapshot(snapshot);
          },
          () => {
            // The next reading says where the update stands.
          },
        ).finally(() => {
          if (mountedRef.current && !controller.signal.aborted) setPollRetryTick((n) => n + 1);
        });
      }, waitingPollMs);
      return () => {
        clearTimeout(timer);
        controller.abort();
      };
    }
    if (!isRunning) {
      if (wasRunningRef.current) {
        wasRunningRef.current = false;
        void client.getNewModels().then(
          (models) => {
            if (mountedRef.current) applyNewModels(models);
          },
          () => {
            // fail silently
          },
        );
      }
      return;
    }
    wasRunningRef.current = true;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void client.getCliUpdates(controller.signal).then(
        (snapshot) => {
          if (mountedRef.current && !controller.signal.aborted) {
            setActionError(null);
            setCliSnapshot(snapshot);
            if (snapshot.running) {
              setPollRetryTick((n) => n + 1);
            }
          }
        },
        (err: unknown) => {
          if (mountedRef.current && !controller.signal.aborted) {
            setActionError(err instanceof Error ? err.message : "Could not check update progress.");
            setPollRetryTick((n) => n + 1);
          }
        },
      );
    }, runningPollMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [anyWaiting, applyNewModels, cliSnapshot?.running, client, pollRetryTick, runningPollMs, waitingPollMs]);

  const updateAnchor = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === "undefined") return;
    if (isPhoneScreen()) {
      // A phone has no room beside the button: the list is a sheet as wide as the screen, resting on the
      // bar along the bottom, so the bar stays in reach and the sheet never depends on where the button
      // has scrolled to.
      const bar = typeof document.querySelector === "function"
        ? document.querySelector(".phone-pane-bar")?.getBoundingClientRect()
        : undefined;
      setAnchorPos({ sheet: true, left: 0, bottom: bar && bar.height > 0 ? Math.max(0, window.innerHeight - bar.top) : 0 });
      return;
    }
    const rect = el.getBoundingClientRect();
    setAnchorPos({
      sheet: false,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 348)),
      bottom: Math.max(8, window.innerHeight - rect.top + 8),
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateAnchor();
    window.addEventListener("resize", updateAnchor);
    window.addEventListener("scroll", updateAnchor, true);
    return () => {
      window.removeEventListener("resize", updateAnchor);
      window.removeEventListener("scroll", updateAnchor, true);
    };
  }, [open, updateAnchor]);

  // Close on Escape or outside click
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  const outdatedCliRows = useMemo(
    () => (cliSnapshot?.rows ?? []).filter(isCliUpdateAvailable),
    [cliSnapshot],
  );

  const visibleCliRows = useMemo(() => {
    const updatedHere = new Set(recentActionIds);
    return (cliSnapshot?.rows ?? []).filter((row) => isCliRowListed(row, updatedHere));
  }, [cliSnapshot, recentActionIds]);

  // What was updated "here", and what the last press said or failed with, belong to one opening of the
  // pop-up, however it was closed: the X, Escape and a press outside included.
  useEffect(() => {
    if (open) return;
    setRecentActionIds([]);
    setActionError(null);
    setNotice(null);
  }, [open]);

  const updatableOutdatedIds = useMemo(
    () => outdatedCliRows.filter((row) => row.canUpdate).map((row) => row.id),
    [outdatedCliRows],
  );

  // The badge is the CLI updates that are really available, and nothing else. A model a CLI starts to
  // offer is news, not something to install: it is listed under its own heading and marked by a dot.
  const cliUpdateCount = outdatedCliRows.length;

  const handleRecheck = useCallback(async () => {
    if (rechecking || mutatingCli || cliSnapshot?.running) return;
    setRechecking(true);
    setActionError(null);
    setNotice(null);
    setRecentActionIds([]);
    try {
      const [cliRes, fleetRes] = await Promise.allSettled([
        client.refreshCliUpdates(),
        // A CLI that cannot be asked again keeps its last list; what is new is read either way.
        client.refreshModelFleet().then(() => undefined, () => undefined).then(() => client.getNewModels()),
      ]);
      if (!mountedRef.current) return;
      if (cliRes.status === "fulfilled") {
        setCliSnapshot(cliRes.value);
        const found = cliRes.value.rows.filter(isCliUpdateAvailable).length;
        setNotice(found === 0 ? "Checked: every CLI is up to date." : `Checked: ${found} CLI ${found === 1 ? "update" : "updates"} available.`);
      } else {
        setActionError(
          cliRes.reason instanceof Error ? cliRes.reason.message : "Failed to recheck CLI updates.",
        );
      }
      if (fleetRes.status === "fulfilled") {
        applyNewModels(fleetRes.value);
      }
    } finally {
      if (mountedRef.current) setRechecking(false);
    }
  }, [applyNewModels, cliSnapshot?.running, client, mutatingCli, rechecking]);

  const handleRunCliUpdates = useCallback(
    async (ids: readonly CliId[]) => {
      if (mutatingCli || cliSnapshot?.running || ids.length === 0) return;
      setMutatingCli(true);
      setPendingCli({ kind: "run", ids });
      setActionError(null);
      setNotice(null);
      setRecentActionIds((prev) => Array.from(new Set([...prev, ...ids])));
      try {
        const next = await client.runCliUpdates(ids);
        if (mountedRef.current) {
          setCliSnapshot(next);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : "CLI update failed.");
        }
      } finally {
        if (mountedRef.current) {
          setMutatingCli(false);
          setPendingCli(null);
        }
      }
    },
    [cliSnapshot?.running, client, mutatingCli],
  );

  const handleCancelWaiting = useCallback(
    async (id: CliId) => {
      const cancel = client.cancelCliUpdates;
      if (!cancel || mutatingCli) return;
      setMutatingCli(true);
      setPendingCli({ kind: "cancel", ids: [id] });
      setActionError(null);
      setNotice(null);
      try {
        const next = await cancel([id]);
        if (mountedRef.current) {
          setCliSnapshot(next);
          const name = next.rows.find((row) => row.id === id)?.name ?? "The";
          setNotice(`${name} update cancelled.`);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : "Could not cancel the update.");
        }
      } finally {
        if (mountedRef.current) {
          setMutatingCli(false);
          setPendingCli(null);
        }
      }
    },
    [client, mutatingCli],
  );

  /** Marks models seen on the Bridge, for every device. The rows stay until it has answered. */
  const handleMarkSeen = useCallback(
    async (models: readonly NewModel[]) => {
      if (markingSeen || models.length === 0) return;
      setMarkingSeen(true);
      setActionError(null);
      setNotice(null);
      try {
        const left = await client.markModelsSeen(models);
        if (mountedRef.current) {
          applyNewModels(left);
          setNotice(models.length === 1 ? `${newModelLabel(models[0]!)} marked as seen.` : `${models.length} models marked as seen.`);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : "The models could not be marked seen. Try again.");
        }
      } finally {
        if (mountedRef.current) setMarkingSeen(false);
      }
    },
    [applyNewModels, client, markingSeen],
  );

  const handleOpenSettings = useCallback(() => {
    setOpen(false);
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      openSettings("updates");
    }
  }, [onOpenSettings]);

  const toggleOpen = useCallback(() => {
    if (open) {
      setOpen(false);
      setActionError(null);
      setNotice(null);
    } else {
      setOpen(true);
      if (!cliSnapshot?.running) {
        void loadQuietly();
      }
    }
  }, [cliSnapshot?.running, loadQuietly, open]);

  const hasAnything = cliUpdateCount > 0 || newModels.length > 0;
  if (!hasAnything && !open) {
    return null;
  }

  const triggerLabel = updatesTriggerLabel(cliUpdateCount, newModels.length);
  const anotherRunning = Boolean(cliSnapshot?.running);

  const popover = open ? (
    <div
      ref={popoverRef}
      className="project-chat-updates-popover"
      role="dialog"
      aria-label="Updates available"
      data-sheet={anchorPos?.sheet ? "true" : undefined}
      style={
        anchorPos
          ? { left: `${anchorPos.left}px`, bottom: `${anchorPos.bottom}px` }
          : { left: "8px", bottom: "48px" }
      }
    >
      <div className="project-chat-updates-head">
        <div className="project-chat-updates-head-title">
          <strong>{hasAnything ? "CLI & model updates" : "All caught up"}</strong>
          {cliUpdateCount > 0 && (
            <span className="project-chat-updates-head-count">{cliUpdateCount}</span>
          )}
        </div>
        <div className="project-chat-updates-head-actions">
          <button
            type="button"
            className="project-chat-updates-action-btn"
            disabled={rechecking || mutatingCli || Boolean(cliSnapshot?.running)}
            onClick={() => void handleRecheck()}
          >
            <IconRecheck />
            <span>{rechecking ? "Checking…" : "Recheck"}</span>
          </button>
          <button
            type="button"
            className="project-chat-updates-close-btn"
            aria-label="Close updates"
            onClick={toggleOpen}
          >
            <IconDismiss />
          </button>
        </div>
      </div>

      {actionError && (
        <div className="project-chat-updates-error" role="alert">
          {actionError}
        </div>
      )}
      {notice && !actionError && (
        <div className="project-chat-updates-notice" role="status">
          {notice}
        </div>
      )}

      <div className="project-chat-updates-body">
        {visibleCliRows.length > 0 && (
          <section className="project-chat-updates-section" aria-label="CLI updates">
            <div className="project-chat-updates-section-head">
              <span>CLI updates</span>
              {updatableOutdatedIds.length > 1 && (
                <button
                  type="button"
                  className="project-chat-updates-link-btn"
                  disabled={mutatingCli || Boolean(cliSnapshot?.running)}
                  onClick={() => void handleRunCliUpdates(updatableOutdatedIds)}
                >
                  {pendingCli?.kind === "run" && pendingCli.ids.length > 1 ? "Starting…" : `Update all (${updatableOutdatedIds.length})`}
                </button>
              )}
            </div>
            <ul className="project-chat-updates-list">
              {visibleCliRows.map((row) => {
                const isUpdating = row.state === "running" || row.state === "queued";
                const isWaiting = row.state === "waiting";
                // A result, not an offer: it has no button, and it is gone at the next Recheck or opening.
                const isUpdated = row.state === "updated" && !isCliUpdateAvailable(row);
                const isFailed = row.state === "failed";
                // A CLI that needs no update is never offered one, whatever else the row says.
                const offersUpdate = isCliUpdateAvailable(row) || isFailed;
                const canRunRow =
                  !mutatingCli &&
                  !cliSnapshot?.running &&
                  row.canUpdate &&
                  offersUpdate;
                const action = updateActionLabel(row);
                const pendingHere = pendingCli?.ids.includes(row.id) ? pendingCli.kind : null;
                const blockedReason = updateBlockedReason(row, anotherRunning);
                return (
                  <li
                    key={row.id}
                    className={`project-chat-updates-item${isFailed ? " is-failed" : ""}${isUpdated ? " is-updated" : ""}${isWaiting ? " is-waiting" : ""}`}
                  >
                    <div className="project-chat-updates-item-main">
                      <ProviderIcon model={row.id} size={16} />
                      <div className="project-chat-updates-item-text">
                        <div className="project-chat-updates-item-title">
                          <span>{row.name}</span>
                          {row.version && !isUpdated && (
                            <span className="project-chat-updates-version">
                              {row.latestVersion && isCliUpdateAvailable(row)
                                ? `${row.version} → ${row.latestVersion}`
                                : row.version}
                            </span>
                          )}
                        </div>
                        {blockedReason && (
                          <div className="project-chat-updates-item-detail project-chat-updates-item-blocked">{blockedReason}</div>
                        )}
                        {row.detail && !isUpdated && !isUpdating && (
                          <div className="project-chat-updates-item-detail">
                            {row.detail}
                            {row.blocker?.kind === "outside" && row.blocker.pid !== undefined && (
                              <span className="project-chat-updates-item-pid"> Process ID {row.blocker.pid}.</span>
                            )}
                          </div>
                        )}
                        {isUpdated && row.whileInUse && (
                          <div className="project-chat-updates-item-detail">{KEEPS_OLD_VERSION}</div>
                        )}
                      </div>
                    </div>
                    <div className="project-chat-updates-item-actions">
                      {isUpdating ? (
                        <span className="project-chat-updates-status is-updating">Updating…</span>
                      ) : isUpdated ? (
                        <span className="project-chat-updates-status is-done">
                          {row.version ? `Updated to ${row.version}` : "Updated"}
                        </span>
                      ) : isWaiting ? (
                        <>
                          <span className="project-chat-updates-status is-updating">Waiting</span>
                          {client.cancelCliUpdates && (
                            <button
                              type="button"
                              className="project-chat-updates-run-btn"
                              aria-label={`Cancel the ${row.name} update`}
                              disabled={mutatingCli}
                              onClick={() => void handleCancelWaiting(row.id)}
                            >
                              {pendingHere === "cancel" ? "Cancelling…" : "Cancel"}
                            </button>
                          )}
                        </>
                      ) : offersUpdate ? (
                        <button
                          type="button"
                          className="project-chat-updates-run-btn"
                          aria-label={`${action} ${row.name}`}
                          disabled={!canRunRow}
                          onClick={() => void handleRunCliUpdates([row.id])}
                        >
                          {pendingHere === "run" ? "Starting…" : action}
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {newModels.length > 0 && (
          <section className="project-chat-updates-section" aria-label="New models">
            <div className="project-chat-updates-section-head">
              <span>New models</span>
              <button
                type="button"
                className="project-chat-updates-link-btn"
                disabled={markingSeen}
                onClick={() => void handleMarkSeen(newModels)}
              >
                {markingSeen ? "Marking…" : "Mark all seen"}
              </button>
            </div>
            <ul className="project-chat-updates-list">
              {newModels.map((model) => {
                const label = newModelLabel(model);
                return (
                  <li
                    key={modelSeenKey(model.provider, model.id)}
                    className="project-chat-updates-item"
                  >
                    <div className="project-chat-updates-item-main">
                      <ProviderIcon model={model.provider} size={16} />
                      <div className="project-chat-updates-item-text">
                        <div className="project-chat-updates-item-title">
                          <span>{label}</span>
                          <span className="project-chat-updates-provider-badge">
                            {providerName(model.provider)}
                          </span>
                        </div>
                        {model.id !== label && (
                          <div className="project-chat-updates-item-detail">{model.id}</div>
                        )}
                      </div>
                    </div>
                    <div className="project-chat-updates-item-actions">
                      <button
                        type="button"
                        className="project-chat-updates-dismiss-btn"
                        aria-label={`Dismiss ${label}`}
                        title="Mark seen"
                        disabled={markingSeen}
                        onClick={() => void handleMarkSeen([model])}
                      >
                        <IconDismiss />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {visibleCliRows.length === 0 && newModels.length === 0 && (
          <p className="project-chat-updates-empty">
            All installed CLIs and provider models are up to date.
          </p>
        )}
      </div>

      <div className="project-chat-updates-foot">
        <span className="project-chat-updates-note">Grok, Antigravity &amp; Muse in Settings</span>
        <button
          type="button"
          className="project-chat-updates-settings-btn"
          title="Open Models & Updates Settings"
          onClick={handleOpenSettings}
        >
          Open Settings
        </button>
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="project-chat-updates-btn"
        data-open={open ? "true" : undefined}
        aria-label={triggerLabel}
        title="CLI & model updates available"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggleOpen}
      >
        <IconUpdateArrow />
        {cliUpdateCount > 0 && (
          <span className="project-chat-updates-badge">{cliUpdateCount}</span>
        )}
        {newModels.length > 0 && <span className="project-chat-updates-dot" aria-hidden="true" />}
      </button>
      {popover && typeof document !== "undefined" ? createPortal(popover, document.body) : null}
    </>
  );
}
