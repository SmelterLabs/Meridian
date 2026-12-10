import {
  useEffect,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import {
  accountLabel,
  accountShortLabel,
  harnessHasAccounts,
  readSeatAccountId,
  resolveAccountId,
  type AccountOption,
} from "./accountChoice";
import { harnessDisplayName } from "../settings/harnessDisplayName";
import {
  seatDisplay,
  type McSession,
  type RailProfile,
  type SeatDisplaySeat,
} from "./railLabel";
import {
  fleetEligibilityPrimary,
  fleetEligibilitySecondary,
  fleetEligibilityTitle,
  fleetEligibilityToggleLabel,
} from "./fleetEligibilityLabels";
import { normPath, type Project } from "./projectModel";
import { eligibleSeats, workersFromProject, type SeatReviewerRole, type WorkerSeatLite } from "./builderFolders";
import { overflowMenu, type OverflowAction } from "./overflowMenu";
import { reopenPlan } from "./reattach";
import { isFastCapableHarness, readFastMode, subscribeFastMode, type FastCapableHarness } from "./fastMode";

// Side-effect import ON PURPOSE: the list's styles travel with the component,
// so it renders styled wherever it is mounted (the rail, the settings window).
import "./missionControl.css";
import "./railFastBadge.css";

export type FleetDropEdge = "before" | "after";

/** Whether each Fast lane is on, re-rendering when either changes here or in another window. */
export function useFastMode(): Record<FastCapableHarness, boolean> {
  return {
    claude: useSyncExternalStore(subscribeFastMode, () => readFastMode("claude")),
    codex: useSyncExternalStore(subscribeFastMode, () => readFastMode("codex")),
  };
}

// A save shows at once and stays shown until the project prop catches up. The
// pending intent belongs to its project (keyed by normalised folder) and lives
// here, not in the component: one project's save never shows or is sent under
// another, and leaving for a project without seats and coming back before the
// registry refresh still shows it. Request tokens are global so an older save
// never settles or clears a newer one, whichever instance made it.
const pendingOrders = new Map<string, PendingFleetOrder>();
const pendingListeners = new Set<() => void>();
let lastRequest = 0;

/** Forget every pending save (tests that render without mounting). */
export function resetPendingOrdersForTesting(): void {
  pendingOrders.clear();
}

function subscribePending(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
}

function updatePending(
  folder: string,
  next: (cur: PendingFleetOrder | null) => PendingFleetOrder | null,
): void {
  const cur = pendingOrders.get(folder) ?? null;
  const value = next(cur);
  if (value === cur) return;
  if (value) pendingOrders.set(folder, value);
  else pendingOrders.delete(folder);
  for (const listener of [...pendingListeners]) listener();
}

/** Move one harness to an exact edge of another without mutating the input. */
export function reorderFleetHarness(
  order: string[],
  source: string,
  target: string,
  edge: FleetDropEdge,
): string[] {
  if (source === target || !order.includes(source) || !order.includes(target)) return order;

  const next = order.filter((harness) => harness !== source);
  const targetIndex = next.indexOf(target);
  next.splice(targetIndex + (edge === "after" ? 1 : 0), 0, source);

  return next.every((harness, index) => harness === order[index]) ? order : next;
}

/**
 * One project's Worker eligibility list: its registered worker SEATS in
 * eligibility order (never harnesses), with drag and keyboard reorder, the
 * Role menu, the standby switch and Reopen. Every save calls
 * `onSeatEligibilityChange` with the full ordered list — each row carries its
 * current `standby` and `reviewer` so nothing is stripped — reviewers pinned
 * last. Any registered project works, not only the active one. A project with
 * zero registered seats renders an empty state; there is no per-harness
 * fallback.
 *
 * `controls: false` is the rail's plain Workers list: the same rows (name,
 * harness line, Fast and reviewer badges, Reopen, "Standby") with no grip,
 * Role menu, switch, keyboard reorder or reviewer note, and nothing to save.
 */
export function WorkerEligibility(props: {
  project: Project;
  /** Open tiles, to mark a worker open or reopenable and name what it runs. */
  rows: McSession[];
  profiles: RailProfile[];
  accounts: AccountOption[];
  onOpenWorker?: (worker: WorkerSeatLite) => void;
  /** A worker's removal is awaiting the Bridge: Reopen waits for it. */
  retiring?: boolean;
} & (
  | {
      controls?: true;
      onSeatEligibilityChange: (
        seats: { id: string; standby: boolean; reviewer?: SeatReviewerRole | null }[],
      ) => void | Promise<void>;
    }
  | { controls: false }
)) {
  const { project, rows, profiles, accounts, onOpenWorker, retiring = false } = props;
  const controls = props.controls !== false;
  const [draggedHarness, setDraggedHarness] = useState<string | null>(null);
  const [fleetDrop, setFleetDrop] = useState<{
    harness: string;
    edge: FleetDropEdge;
  } | null>(null);
  // The dragged harness as a plain mutable holder, written synchronously in
  // onDragStart. dragover/drop read THIS, not the React `draggedHarness` state —
  // state may not have committed yet when the first dragover fires, and if we
  // wait for it we'd skip preventDefault() and the browser would reject the drop
  // (the "dragging frequently does nothing" bug). Lazily created via useState so
  // its identity is stable across renders without pulling in useRef.
  const [dragSource] = useState<{ current: string | null }>(() => ({ current: null }));
  const [reviewMenu, setReviewMenu] = useState<{ id: string; index: number } | null>(null);
  const folder = normPath(project.folder);
  const pendingOrder = useSyncExternalStore(subscribePending, () => pendingOrders.get(folder) ?? null);
  const fast = useFastMode();

  // Rows are the project's registered worker SEATS (label · profile badge), keyed by
  // seat id. Zero seats renders the empty state.
  const seats = eligibleSeats(project);
  const hasSeats = seats.length > 0;
  const seatById = new Map(seats.map((seat) => [seat.id, seat] as const));
  const registeredWorkers = workersFromProject(project);
  const liveSessions = rows.map((r) => ({
    id: r.id,
    folder: r.folder,
    harness: r.harness,
    model: r.model ?? "",
    profileId: r.profileId,
    bufferB64: "",
  }));
  const reopenSeats = reopenPlan(registeredWorkers, liveSessions);
  const reopenSeatIds = new Set(reopenSeats.map((w) => w.id).filter(Boolean));
  // The eligibility source-of-truth, keyed by seat id.
  const eligKeys = seats.map((seat) => seat.id);
  const eligDisabled = new Set(
    seats.filter((seat) => seat.standby).map((seat) => seat.id),
  );
  const eligRoles = new Map<string, SeatReviewerRole | null>(
    seats.map((seat) => [seat.id, seat.reviewer] as const),
  );
  // The project's seats decide WHICH workers exist; a pending save decides only
  // the order, standby and roles of the seats it shares with them. A seat added
  // since the save joins after the shared ones (above the pinned reviewers); a
  // seat removed since is neither shown nor sent. Standby and roles ride with
  // the pending order, so a second pick made while a save is still in flight
  // builds on that save instead of on the not-yet-updated project prop.
  const pendingIds = new Set(pendingOrder?.order ?? []);
  const sharedIds = eligKeys.filter((id) => pendingIds.has(id));
  const pendingShared = pendingOrder?.order.filter((id) => sharedIds.includes(id)) ?? [];
  const activeRoles: ReadonlyMap<string, SeatReviewerRole | null> = new Map(
    eligKeys.map((id) => [id, pendingOrder && pendingIds.has(id) ? (pendingOrder.roles[id] ?? null) : (eligRoles.get(id) ?? null)] as const),
  );
  const activeDisabled = new Set(
    eligKeys.filter((id) => (pendingOrder && pendingIds.has(id) ? pendingOrder.disabled.includes(id) : eligDisabled.has(id))),
  );
  const displayOrder = pinReviewersLast(
    pendingOrder ? [...pendingShared, ...eligKeys.filter((id) => !pendingIds.has(id))] : eligKeys,
    activeRoles,
  );
  // A settled save is done once the project agrees with it on the seats they share.
  const projectAgrees =
    sameOrder(pendingShared, sharedIds) &&
    sharedIds.every((id) => activeDisabled.has(id) === eligDisabled.has(id) && activeRoles.get(id) === (eligRoles.get(id) ?? null));
  const reviewerIdOf = (role: SeatReviewerRole): string | null =>
    displayOrder.find((id) => activeRoles.get(id) === role) ?? null;
  const seatNameOf = (id: string | null): string | null => {
    if (!id) return null;
    const worker = registeredWorkers.find((w) => w.id === id);
    if (typeof worker?.number === "number") return `Worker ${worker.number}`;
    const seat = seatById.get(id);
    return worker?.label ?? seat?.label ?? id;
  };
  const primaryReviewerName = seatNameOf(reviewerIdOf("primary"));
  const backupReviewerName = seatNameOf(reviewerIdOf("backup"));

  useEffect(() => {
    if (!pendingOrder?.settled || !projectAgrees) return;
    updatePending(folder, (cur) => clearPendingOrder(cur, pendingOrder.request));
  }, [folder, pendingOrder?.request, pendingOrder?.settled, projectAgrees]);

  const emitFleetPrefs = (
    order: string[],
    disabled: Set<string>,
    roles: ReadonlyMap<string, SeatReviewerRole | null> = activeRoles,
  ) => {
    if (props.controls === false) return;
    const normalizedOrder = pinReviewersLast(order, roles);
    const request = ++lastRequest;
    // Show the new order and roles immediately. Success remains optimistic
    // until the canonical project prop catches up; rejection clears only
    // this latest intent.
    updatePending(folder, () => ({
      order: normalizedOrder,
      roles: Object.fromEntries(
        normalizedOrder.map((id) => [id, roles.get(id) ?? null] as const),
      ),
      disabled: [...disabled],
      request,
      settled: false,
    }));
    let result: void | Promise<void>;
    try {
      result = props.onSeatEligibilityChange(
        normalizedOrder.map((id) => ({
          id,
          standby: disabled.has(id),
          reviewer: roles.get(id) ?? null,
        })),
      );
    } catch {
      updatePending(folder, (cur) => clearPendingOrder(cur, request));
      return;
    }
    if (result && typeof (result as Promise<void>).then === "function") {
      (result as Promise<void>).then(
        () => updatePending(folder, (cur) => settlePendingOrder(cur, request)),
        () => updatePending(folder, (cur) => clearPendingOrder(cur, request)),
      );
    } else {
      updatePending(folder, (cur) => settlePendingOrder(cur, request));
    }
  };

  const toggleFleetHarness = (harness: string) => {
    const disabled = new Set(activeDisabled);
    if (disabled.has(harness)) disabled.delete(harness);
    else disabled.add(harness);
    emitFleetPrefs(displayOrder, disabled);
  };

  const setReviewRole = (
    seatId: string,
    seatName: string,
    role: SeatReviewerRole | null,
  ) => {
    if ((activeRoles.get(seatId) ?? null) === role) return;
    if (role) {
      const holderId = reviewerIdOf(role);
      if (holderId && holderId !== seatId) {
        const holderName = seatNameOf(holderId) ?? holderId;
        const roleWords = role === "primary" ? "the reviewer" : "the backup reviewer";
        // Replacing a holder is easy to do by accident and changes who
        // checks the work.
        if (
          !window.confirm(
            `Make ${seatName} ${roleWords}? ${holderName} will stop being ${roleWords}.`,
          )
        ) return;
      }
    }
    const nextRoles = new Map(activeRoles);
    if (role) {
      for (const [id, held] of nextRoles) {
        if (held === role) nextRoles.set(id, null);
      }
    }
    nextRoles.set(seatId, role);
    emitFleetPrefs(displayOrder, activeDisabled, nextRoles);
  };

  const moveFleetHarness = (harness: string, dir: -1 | 1) => {
    if (activeRoles.get(harness)) return;
    const i = displayOrder.indexOf(harness);
    const target = displayOrder[i + dir];
    if (i < 0 || !target) return;
    const rawOrder = reorderFleetHarness(
      displayOrder,
      harness,
      target,
      dir === -1 ? "before" : "after",
    );
    const order = pinReviewersLast(rawOrder, activeRoles);
    if (sameOrder(order, displayOrder)) return;
    emitFleetPrefs(order, activeDisabled);
  };

  const clearFleetDrag = () => {
    dragSource.current = null;
    setDraggedHarness(null);
    setFleetDrop(null);
  };

  const startFleetDrag = (event: DragEvent<HTMLDivElement>, harness: string) => {
    const origin = event.target as Element;
    if (
      activeRoles.get(harness) ||
      (origin &&
        typeof origin.closest === "function" &&
        (origin.closest(".mc-fleet-switch-label") ||
          origin.closest(".mc-fleet-reviewer-btn") ||
          origin.closest(".mc-overflow")))
    ) {
      event.preventDefault();
      clearFleetDrag();
      return;
    }
    // Record the source SYNCHRONOUSLY so dragover/drop have a reliable value
    // even before React commits `draggedHarness`.
    dragSource.current = harness;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", harness);
    setDraggedHarness(harness);
    setFleetDrop(null);
  };

  /** The harness being dragged, from the sync ref first, then the DnD payload. */
  const dragSourceFor = (event: DragEvent<HTMLDivElement>): string => {
    if (dragSource.current) return dragSource.current;
    const dt = event.dataTransfer;
    return (dt && typeof dt.getData === "function" ? dt.getData("text/plain") : "") || "";
  };

  const updateFleetDrop = (
    event: DragEvent<HTMLDivElement>,
    target: string,
  ) => {
    const source = dragSourceFor(event);
    if (!source || activeRoles.get(source)) return;
    // preventDefault FIRST and unconditionally while a drag is live — that is
    // what makes the row a valid drop target; gating it behind committed state
    // was what dropped fast reorders on the floor.
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (source === target) {
      if (fleetDrop) setFleetDrop(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    let edge: FleetDropEdge =
      event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    // Nothing drops below a pinned reviewer row.
    if (activeRoles.get(target) && edge === "after") edge = "before";
    if (fleetDrop?.harness !== target || fleetDrop?.edge !== edge) {
      setFleetDrop({ harness: target, edge });
    }
  };

  const dropFleetHarness = (
    event: DragEvent<HTMLDivElement>,
    target: string,
  ) => {
    event.preventDefault();
    const source = dragSourceFor(event);
    const rect = event.currentTarget.getBoundingClientRect();
    const edge: FleetDropEdge =
      event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const rawOrder = reorderFleetHarness(displayOrder, source, target, edge);
    const order = pinReviewersLast(rawOrder, activeRoles);
    if (!sameOrder(order, displayOrder)) emitFleetPrefs(order, activeDisabled);
    clearFleetDrag();
  };

  const reorderFleetWithKeyboard = (
    event: KeyboardEvent<HTMLDivElement>,
    harness: string,
  ) => {
    if (
      event.target !== event.currentTarget ||
      !event.ctrlKey ||
      !event.shiftKey ||
      event.altKey ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")
    ) {
      return;
    }
    event.preventDefault();
    moveFleetHarness(harness, event.key === "ArrowUp" ? -1 : 1);
  };

  return (
    <section
      className={controls ? "mc-fleet-prefs" : "mc-fleet-prefs mc-fleet-prefs--plain"}
      aria-label={controls ? "Worker eligibility" : "Workers"}
    >
      <div className="mc-fleet-prefs-header">
        {controls ? <div className="mc-fleet-prefs-eyebrow">Default fleet order</div> : null}
        <div className="mc-fleet-prefs-title">{controls ? "Worker eligibility" : "Workers"}</div>
      </div>
      <div className="mc-fleet-prefs-list" role="list">
        {!hasSeats ? (
          <span className="mc-fleet-empty" data-testid="mc-fleet-empty">
            No workers — use + Add worker
          </span>
        ) : displayOrder.map((key, idx, renderedOrder) => {
          const seat = seatById.get(key);
          const worker = registeredWorkers.find((w) => w.id === key);
          const isReopenable = reopenSeatIds.has(key);
          // `key` is a seat id; the harness comes off the seat.
          const harness = seat?.harness ?? "";
          const enabled = !activeDisabled.has(key);
          const reviewRole = activeRoles.get(key) ?? null;
          const isReviewer = reviewRole === "primary";
          const isBackupReviewer = reviewRole === "backup";
          const displaySeat: SeatDisplaySeat | null =
            typeof worker?.id === "string" && worker.id.length > 0
              ? {
                  id: worker.id,
                  number:
                    typeof worker.number === "number" ? worker.number : null,
                  label: worker.label ?? seat?.label ?? null,
                  lastProfileId:
                    typeof worker.lastProfileId === "string"
                      ? worker.lastProfileId
                      : null,
                  harness:
                    typeof worker.harness === "string" ? worker.harness : null,
                  model:
                    typeof worker.model === "string" ? worker.model : null,
                }
              : seat
                ? { id: seat.id, label: seat.label }
                : null;
          const badgeCtx = {
            profiles,
          };
          // The seat's open tile, so the row says what the tile is actually
          // running instead of falling silent on a seat with no recorded
          // profile.
          const seatTile =
            typeof worker?.folder === "string" && worker.folder.length > 0
              ? rows.find(
                  (row) =>
                    Boolean(row.folder) &&
                    normPath(row.folder) ===
                      normPath(worker.folder as string),
                )
              : undefined;
          const display = displaySeat
            ? seatDisplay(displaySeat, badgeCtx, seatTile)
            : null;
          const name = display
            ? fleetEligibilityPrimary(display)
            : (seat?.label ?? key);
          const seatMeta = display ? fleetEligibilitySecondary(display) : "";
          // The tooltip (the maintainer, 2026-09-23): "Worker <N> · <harness> · <account>",
          // the account being the one the seat runs on (its open tile's,
          // else the remembered/default choice); nothing else.
          const seatFolder = typeof worker?.folder === "string" ? worker.folder : "";
          const rowAccountId = harnessHasAccounts(harness)
            ? resolveAccountId(
                accounts,
                harness,
                seatTile?.accountId ?? (seatFolder ? readSeatAccountId(seatFolder) : null),
              )
            : null;
          const rowName =
            typeof worker?.number === "number" ? `Worker ${worker.number}` : (worker?.label ?? seat?.label ?? key);
          const rowHarness = harness ? harnessDisplayName(harness) : "";
          const identityDetails = [
            rowName,
            rowHarness && rowHarness.toLowerCase() !== rowName.toLowerCase() ? rowHarness : "",
            rowAccountId ? accountShortLabel(accountLabel(accounts, rowAccountId), harness) : "",
          ]
            .filter(Boolean)
            .join(" · ");
          const eligibilityTitle = fleetEligibilityTitle(enabled);
          const dropClass =
            fleetDrop?.harness === key
              ? ` drop-${fleetDrop.edge}`
              : "";
          return (
            <div
              key={key}
              className={`mc-fleet-prefs-row ${enabled ? "eligible" : "standby"}${
                isReviewer ? " reviewer" : ""
              }${isBackupReviewer ? " backup-reviewer" : ""}${
                isReopenable ? " reopenable" : ""
              }${
                draggedHarness === key ? " dragging" : ""
              }${dropClass}`}
              role="listitem"
              title={identityDetails}
              aria-label={
                !controls
                  ? `${identityDetails}${isReviewer ? ", Reviewer" : isBackupReviewer ? ", Backup reviewer" : ""}${
                      enabled ? "" : ", Standby"
                    }`
                  : isReviewer
                  ? `${identityDetails}, Reviewer, always last. Reviews every finished slice. Takes no coding work.`
                  : isBackupReviewer
                    ? `${identityDetails}, Backup reviewer, second to last. Reviews when the reviewer is busy. Still takes coding work, last in line.`
                    : `${identityDetails}, priority ${idx + 1} of ${renderedOrder.length}, ${
                        enabled ? "Eligible" : "Standby"
                      }. Drag to reorder, or press Control Shift Arrow Up or Arrow Down.`
              }
              {...(controls
                ? {
                    tabIndex: 0,
                    draggable: !isReviewer && !isBackupReviewer,
                    onDragStart: (event: DragEvent<HTMLDivElement>) => startFleetDrag(event, key),
                    onDragOver: (event: DragEvent<HTMLDivElement>) => updateFleetDrop(event, key),
                    onDrop: (event: DragEvent<HTMLDivElement>) => dropFleetHarness(event, key),
                    onDragEnd: clearFleetDrag,
                    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => reorderFleetWithKeyboard(event, key),
                  }
                : {})}
              onClick={(event) => {
                const target = event.target as Element | null;
                if (target?.closest?.(".mc-fleet-switch-label, .mc-fleet-grip, .mc-fleet-reopen-btn, .mc-fleet-reviewer-btn, .mc-overflow")) return;
                if (isReopenable && worker && onOpenWorker) {
                  onOpenWorker(worker);
                }
              }}
            >
              {/* Row order IS the priority and the toggle IS the state, so
                  neither is spelled out visually — both still reach screen
                  readers through the row's aria-label and the toggle's. */}
              <span className="mc-fleet-name-with-badge">
                <span
                  className="mc-fleet-name"
                  style={isReopenable && onOpenWorker ? { cursor: "pointer" } : undefined}
                  title={isReopenable ? `Reopen ${name}` : identityDetails}
                >
                  {name}
                </span>
                {harness && isFastCapableHarness(harness) && fast[harness] ? (
                  <span
                    className={`mc-rail-fast-badge mc-rail-fast-badge--${harness}`}
                    aria-label={`${name} Fast mode`}
                  >
                    Fast
                  </span>
                ) : null}
                {isReviewer ? (
                  <span
                    className="mc-fleet-review-badge"
                    aria-label={`${name}: Reviewer seat`}
                    title="Reviews every finished slice. Takes no coding work."
                  >
                    Reviewer
                  </span>
                ) : null}
                {isBackupReviewer ? (
                  <span
                    className="mc-fleet-review-badge mc-fleet-review-badge--backup"
                    aria-label={`${name}: Backup reviewer seat`}
                    title="Reviews when the reviewer is busy. Still takes coding work, last in line."
                  >
                    Backup reviewer
                  </span>
                ) : null}
                {!controls && !enabled ? (
                  <span className="mc-fleet-standby-tag">Standby</span>
                ) : null}
                {seatMeta ? (
                  <span className="mc-fleet-seat-meta">{seatMeta}</span>
                ) : null}
                {isReopenable && worker && onOpenWorker ? (
                  <button
                    type="button"
                    className="mc-fleet-reopen-btn"
                    title={`Reopen ${name}`}
                    aria-label={`Reopen ${name}`}
                    disabled={retiring}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenWorker(worker);
                    }}
                  >
                    Reopen
                  </button>
                ) : null}
                {controls ? overflowMenu({
                  id: `mc-fleet-review-${key}`,
                  ariaLabel: `Review role for ${name}`,
                  open: reviewMenu?.id === key,
                  activeIndex: reviewMenu?.id === key ? reviewMenu.index : -1,
                  actions: [
                    {
                      key: "primary",
                      label: "Reviewer",
                      hint: reviewRole === "primary" ? "✓ Current role" : "Reviews every finished slice. Takes no coding work.",
                      onSelect: () => setReviewRole(key, name, "primary"),
                    },
                    {
                      key: "backup",
                      label: "Backup reviewer",
                      hint: reviewRole === "backup" ? "✓ Current role" : "Reviews when the reviewer is busy. Still takes coding work, last in line.",
                      onSelect: () => setReviewRole(key, name, "backup"),
                    },
                    {
                      key: "none",
                      label: "No review role",
                      hint: reviewRole === null ? "✓ Current role" : "Ordinary coding seat.",
                      onSelect: () => setReviewRole(key, name, null),
                    },
                  ] as OverflowAction[],
                  onOpen: (index) => setReviewMenu({ id: key, index }),
                  onClose: () =>
                    setReviewMenu((cur) => (cur?.id === key ? null : cur)),
                  onActiveIndex: (index) => setReviewMenu({ id: key, index }),
                  className: "mc-fleet-review-menu",
                  trigger: {
                    label: "Role ▾",
                    className: `mc-fleet-reviewer-btn${reviewRole ? " is-active" : ""}`,
                    title: `Review role for ${name}`,
                  },
                }) : null}
              </span>
              {!controls ? null : isReviewer || isBackupReviewer ? (
                <span className="mc-fleet-grip mc-fleet-lock" aria-hidden="true" title={isReviewer ? "The reviewer always stays last" : "The backup reviewer stays above the reviewer"}>
                  <svg viewBox="0 0 16 16" width="11" height="11" focusable="false">
                    <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                </span>
              ) : (
                <span className="mc-fleet-grip" aria-hidden="true" title="Drag to reorder">
                  ⠿
                </span>
              )}
              {controls ? (
                <label className="mc-fleet-switch-label" title={eligibilityTitle}>
                  <input
                    className="mc-fleet-switch-input"
                    type="checkbox"
                    checked={enabled}
                    onChange={() => toggleFleetHarness(key)}
                    title={eligibilityTitle}
                    aria-label={fleetEligibilityToggleLabel(name, enabled)}
                  />
                  <span className="mc-fleet-switch-track" aria-hidden="true">
                    <span className="mc-fleet-switch-thumb" />
                  </span>
                </label>
              ) : null}
            </div>
          );
        })}
      </div>
      {controls && hasSeats ? (
        <div className="mc-fleet-reviewer-note" role="status">
          {primaryReviewerName
            ? backupReviewerName
              ? `${primaryReviewerName} reviews; ${backupReviewerName} is the backup.`
              : `${primaryReviewerName} reviews.`
            : backupReviewerName
              ? `${backupReviewerName} is the backup.`
              : "No reviewer chosen: the PM reviews alone."}
        </div>
      ) : null}
    </section>
  );
}

/** Same harnesses in the same positions. */
function sameOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((harness, index) => harness === b[index]);
}

/** Keep reviewer seats pinned to the end: ordinary seats, then the backup,
 *  then the primary last, without mutating the input. */
export function pinReviewersLast(
  order: string[],
  roles: ReadonlyMap<string, SeatReviewerRole | null>,
): string[] {
  const ordinary: string[] = [];
  const backups: string[] = [];
  const primaries: string[] = [];
  for (const id of order) {
    const role = roles.get(id);
    if (role === "primary") primaries.push(id);
    else if (role === "backup") backups.push(id);
    else ordinary.push(id);
  }
  const next = [...ordinary, ...backups, ...primaries];
  return sameOrder(next, order) ? order : next;
}

type PendingFleetOrder = {
  order: string[];
  roles: Record<string, SeatReviewerRole | null>;
  /** Seat ids on standby in this intent. */
  disabled: string[];
  request: number;
  settled: boolean;
};

function settlePendingOrder(
  cur: PendingFleetOrder | null,
  request: number,
): PendingFleetOrder | null {
  if (!cur || cur.request !== request) return cur;
  return { ...cur, settled: true };
}

function clearPendingOrder(
  cur: PendingFleetOrder | null,
  request: number,
): PendingFleetOrder | null {
  if (!cur || cur.request !== request) return cur;
  return null;
}
