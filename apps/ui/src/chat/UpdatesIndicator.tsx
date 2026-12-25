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
import {
  getModelFleet,
  MODEL_FLEET_HARNESSES,
  refreshModelFleet,
  type ModelDefaultsHarness,
  type ModelFleetSnapshot,
} from "../transport/modelFleet";
import { formatModelDisplayName } from "../mc/modelDisplayName";
import { ProviderIcon, providerName } from "./ChatModelPicker";

export const SEEN_PROVIDER_MODELS_KEY = "meridian.seenProviderModels.v1";
export const UPDATES_POLL_INTERVAL_MS = 30 * 60 * 1000;
const RUNNING_POLL_MS = 1000;

export interface SeenProviderModel {
  readonly id: string;
  readonly provider: ModelDefaultsHarness;
  readonly label: string;
  readonly firstSeenAt: string;
}

export interface UpdatesIndicatorClient {
  getCliUpdates(signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  refreshCliUpdates(signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  runCliUpdates(ids: readonly CliId[] | undefined, signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  /** Stops waiting for an armed update. Absent on a client that cannot: the row then shows no Cancel. */
  cancelCliUpdates?(ids: readonly CliId[] | undefined, signal?: AbortSignal): Promise<CliUpdatesSnapshot>;
  getModelFleet(signal?: AbortSignal): Promise<ModelFleetSnapshot>;
  refreshModelFleet(signal?: AbortSignal): Promise<ModelFleetSnapshot>;
}

const defaultClient: UpdatesIndicatorClient = {
  getCliUpdates: (signal) => getCliUpdates({ signal }),
  refreshCliUpdates: (signal) => refreshCliUpdates({ signal }),
  runCliUpdates: (ids, signal) => runCliUpdates({ signal }, ids),
  cancelCliUpdates: (ids, signal) => cancelCliUpdates({ signal }, ids),
  getModelFleet: (signal) => getModelFleet({ signal }),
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

export function modelSeenKey(provider: ModelDefaultsHarness, id: string): string {
  return `${provider}:${id}`;
}

export interface SeenProviderModelsStore {
  readonly seen: Record<string, SeenProviderModel>;
  readonly seededProviders: Partial<Record<ModelDefaultsHarness, true>>;
}

function normalizeSeenEntry(item: unknown): SeenProviderModel | null {
  if (
    item &&
    typeof item === "object" &&
    typeof (item as SeenProviderModel).id === "string" &&
    typeof (item as SeenProviderModel).provider === "string"
  ) {
    const entry = item as SeenProviderModel;
    return {
      id: entry.id,
      provider: entry.provider,
      label: typeof entry.label === "string" ? entry.label : entry.id,
      firstSeenAt: typeof entry.firstSeenAt === "string" ? entry.firstSeenAt : "",
    };
  }
  return null;
}

export function readSeenProviderModelsStore(storage: Storage | null): SeenProviderModelsStore {
  if (!storage) return { seen: {}, seededProviders: {} };
  try {
    const raw = storage.getItem(SEEN_PROVIDER_MODELS_KEY);
    if (raw === null) return { seen: {}, seededProviders: {} };
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof (parsed as { seen?: unknown }).seen !== "object" ||
      (parsed as { seen?: unknown }).seen === null
    ) {
      return { seen: {}, seededProviders: {} };
    }
    const record = parsed as { seen: Record<string, unknown>; seededProviders?: Record<string, unknown> };
    const seen: Record<string, SeenProviderModel> = {};
    const seededProviders: Partial<Record<ModelDefaultsHarness, true>> = {};
    for (const [key, item] of Object.entries(record.seen)) {
      const entry = normalizeSeenEntry(item);
      if (entry) seen[key] = entry;
    }
    if (record.seededProviders && typeof record.seededProviders === "object") {
      for (const provider of MODEL_FLEET_HARNESSES) {
        if (record.seededProviders[provider] === true) seededProviders[provider] = true;
      }
    }
    return { seen, seededProviders };
  } catch {
    return { seen: {}, seededProviders: {} };
  }
}

export function writeSeenProviderModelsStore(
  store: SeenProviderModelsStore,
  storage: Storage | null,
): void {
  if (!storage) return;
  try {
    storage.setItem(SEEN_PROVIDER_MODELS_KEY, JSON.stringify(store));
  } catch {
    // ignore storage quota/privacy errors
  }
}

export function reconcileProviderModels(
  snapshot: ModelFleetSnapshot,
  previousUnseen: readonly SeenProviderModel[],
  storage: Storage | null,
  nowIso: string = new Date().toISOString(),
): SeenProviderModel[] {
  const store = readSeenProviderModelsStore(storage);
  const nextSeen: Record<string, SeenProviderModel> = { ...store.seen };
  const nextSeeded: Partial<Record<ModelDefaultsHarness, true>> = { ...store.seededProviders };
  const prevByKey = new Map(previousUnseen.map((m) => [modelSeenKey(m.provider, m.id), m]));
  const unseen: SeenProviderModel[] = [];
  let storeChanged = false;

  for (const provider of MODEL_FLEET_HARNESSES) {
    const harness = snapshot.harnesses[provider];
    // Skip empty lists or failed static fallbacks so transient outages do not mis-seed or flood later.
    if (harness.models.length === 0 || (harness.source === "static" && harness.error !== null)) {
      continue;
    }
    if (!nextSeeded[provider]) {
      // First clean non-empty read for this provider: seed its current models so the user is not spammed.
      for (const model of harness.models) {
        const key = modelSeenKey(provider, model.id);
        if (!Object.prototype.hasOwnProperty.call(nextSeen, key)) {
          nextSeen[key] = {
            id: model.id,
            provider,
            label: formatModelDisplayName(model.id, { provider, preferredLabel: model.label, includeFamilyPrefix: false }),
            firstSeenAt: nowIso,
          };
        }
      }
      nextSeeded[provider] = true;
      storeChanged = true;
      continue;
    }

    for (const model of harness.models) {
      const key = modelSeenKey(provider, model.id);
      if (Object.prototype.hasOwnProperty.call(nextSeen, key)) continue;
      const existing = prevByKey.get(key);
      unseen.push({
        id: model.id,
        provider,
        label: formatModelDisplayName(model.id, { provider, preferredLabel: model.label, includeFamilyPrefix: false }),
        firstSeenAt: existing?.firstSeenAt ?? nowIso,
      });
    }
  }

  if (storeChanged) {
    writeSeenProviderModelsStore({ seen: nextSeen, seededProviders: nextSeeded }, storage);
  }
  return unseen;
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
  const [unseenModels, setUnseenModels] = useState<SeenProviderModel[]>([]);
  const [open, setOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [mutatingCli, setMutatingCli] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [recentActionIds, setRecentActionIds] = useState<readonly CliId[]>([]);
  const [pollRetryTick, setPollRetryTick] = useState(0);
  const [anchorPos, setAnchorPos] = useState<{ left: number; bottom: number } | null>(null);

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

  const applyModelFleet = useCallback(
    (snapshot: ModelFleetSnapshot) => {
      setUnseenModels((prev) => reconcileProviderModels(snapshot, prev, resolvedStorage));
    },
    [resolvedStorage],
  );

  const loadQuietly = useCallback(
    async (signal?: AbortSignal) => {
      const [cliRes, fleetRes] = await Promise.allSettled([
        client.getCliUpdates(signal),
        client.getModelFleet(signal),
      ]);
      if (!mountedRef.current || signal?.aborted) return;
      if (cliRes.status === "fulfilled") {
        setCliSnapshot(cliRes.value);
      }
      if (fleetRes.status === "fulfilled") {
        applyModelFleet(fleetRes.value);
      }
    },
    [applyModelFleet, client],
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
        void client.getModelFleet().then(
          (fleet) => {
            if (mountedRef.current) applyModelFleet(fleet);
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
  }, [anyWaiting, applyModelFleet, cliSnapshot?.running, client, pollRetryTick, runningPollMs, waitingPollMs]);

  const updateAnchor = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    setAnchorPos({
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

  // What was updated "here" belongs to one opening of the pop-up, however it was closed.
  useEffect(() => {
    if (!open) setRecentActionIds([]);
  }, [open]);

  const updatableOutdatedIds = useMemo(
    () => outdatedCliRows.filter((row) => row.canUpdate).map((row) => row.id),
    [outdatedCliRows],
  );

  const totalUpdateCount = outdatedCliRows.length + unseenModels.length;

  const handleRecheck = useCallback(async () => {
    if (rechecking || mutatingCli || cliSnapshot?.running) return;
    setRechecking(true);
    setActionError(null);
    setRecentActionIds([]);
    try {
      const [cliRes, fleetRes] = await Promise.allSettled([
        client.refreshCliUpdates(),
        client.refreshModelFleet().catch(() => client.getModelFleet()),
      ]);
      if (!mountedRef.current) return;
      if (cliRes.status === "fulfilled") {
        setCliSnapshot(cliRes.value);
      } else {
        setActionError(
          cliRes.reason instanceof Error ? cliRes.reason.message : "Failed to recheck CLI updates.",
        );
      }
      if (fleetRes.status === "fulfilled") {
        applyModelFleet(fleetRes.value);
      }
    } finally {
      if (mountedRef.current) setRechecking(false);
    }
  }, [applyModelFleet, cliSnapshot?.running, client, mutatingCli, rechecking]);

  const handleRunCliUpdates = useCallback(
    async (ids: readonly CliId[]) => {
      if (mutatingCli || cliSnapshot?.running || ids.length === 0) return;
      setMutatingCli(true);
      setActionError(null);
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
        if (mountedRef.current) setMutatingCli(false);
      }
    },
    [cliSnapshot?.running, client, mutatingCli],
  );

  const handleCancelWaiting = useCallback(
    async (id: CliId) => {
      const cancel = client.cancelCliUpdates;
      if (!cancel || mutatingCli) return;
      setMutatingCli(true);
      setActionError(null);
      try {
        const next = await cancel([id]);
        if (mountedRef.current) setCliSnapshot(next);
      } catch (err: unknown) {
        if (mountedRef.current) {
          setActionError(err instanceof Error ? err.message : "Could not cancel the update.");
        }
      } finally {
        if (mountedRef.current) setMutatingCli(false);
      }
    },
    [client, mutatingCli],
  );

  const handleDismissModel = useCallback(
    (model: SeenProviderModel) => {
      const store = readSeenProviderModelsStore(resolvedStorage);
      writeSeenProviderModelsStore(
        {
          seen: {
            ...store.seen,
            [modelSeenKey(model.provider, model.id)]: model,
          },
          seededProviders: {
            ...store.seededProviders,
            [model.provider]: true,
          },
        },
        resolvedStorage,
      );
      setUnseenModels((prev) =>
        prev.filter((item) => !(item.provider === model.provider && item.id === model.id)),
      );
    },
    [resolvedStorage],
  );

  const handleMarkAllSeen = useCallback(() => {
    if (unseenModels.length === 0) return;
    const store = readSeenProviderModelsStore(resolvedStorage);
    const nextSeen = { ...store.seen };
    const nextSeeded = { ...store.seededProviders };
    for (const model of unseenModels) {
      nextSeen[modelSeenKey(model.provider, model.id)] = model;
      nextSeeded[model.provider] = true;
    }
    writeSeenProviderModelsStore({ seen: nextSeen, seededProviders: nextSeeded }, resolvedStorage);
    setUnseenModels([]);
  }, [resolvedStorage, unseenModels]);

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
    } else {
      setOpen(true);
      if (!cliSnapshot?.running) {
        void loadQuietly();
      }
    }
  }, [cliSnapshot?.running, loadQuietly, open]);

  if (totalUpdateCount === 0 && !open) {
    return null;
  }

  const triggerLabel =
    totalUpdateCount > 0
      ? `${totalUpdateCount} ${totalUpdateCount === 1 ? "update" : "updates"} available`
      : "Updates";

  const popover = open ? (
    <div
      ref={popoverRef}
      className="project-chat-updates-popover"
      role="dialog"
      aria-label="Updates available"
      style={
        anchorPos
          ? { left: `${anchorPos.left}px`, bottom: `${anchorPos.bottom}px` }
          : { left: "8px", bottom: "48px" }
      }
    >
      <div className="project-chat-updates-head">
        <div className="project-chat-updates-head-title">
          <strong>{totalUpdateCount > 0 ? "CLI & model updates" : "All caught up"}</strong>
          {totalUpdateCount > 0 && (
            <span className="project-chat-updates-head-count">{totalUpdateCount}</span>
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
                  Update all ({updatableOutdatedIds.length})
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
                              Cancel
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
                          {action}
                        </button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {unseenModels.length > 0 && (
          <section className="project-chat-updates-section" aria-label="New models">
            <div className="project-chat-updates-section-head">
              <span>New models</span>
              <button
                type="button"
                className="project-chat-updates-link-btn"
                onClick={handleMarkAllSeen}
              >
                Mark all seen
              </button>
            </div>
            <ul className="project-chat-updates-list">
              {unseenModels.map((model) => (
                <li
                  key={modelSeenKey(model.provider, model.id)}
                  className="project-chat-updates-item"
                >
                  <div className="project-chat-updates-item-main">
                    <ProviderIcon model={model.provider} size={16} />
                    <div className="project-chat-updates-item-text">
                      <div className="project-chat-updates-item-title">
                        <span>{model.label}</span>
                        <span className="project-chat-updates-provider-badge">
                          {providerName(model.provider)}
                        </span>
                      </div>
                      {model.id !== model.label && (
                        <div className="project-chat-updates-item-detail">{model.id}</div>
                      )}
                    </div>
                  </div>
                  <div className="project-chat-updates-item-actions">
                    <button
                      type="button"
                      className="project-chat-updates-dismiss-btn"
                      aria-label={`Dismiss ${model.label}`}
                      title="Mark seen"
                      onClick={() => handleDismissModel(model)}
                    >
                      <IconDismiss />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {visibleCliRows.length === 0 && unseenModels.length === 0 && (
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
        {totalUpdateCount > 0 && (
          <span className="project-chat-updates-badge">{totalUpdateCount}</span>
        )}
      </button>
      {popover && typeof document !== "undefined" ? createPortal(popover, document.body) : null}
    </>
  );
}
