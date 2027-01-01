import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";

export const RIGHT_PANEL_SECTIONS_KEY = "meridian.rightPanelSections";
const MIN_SPLIT_RATIO = 0.16;
const MAX_SPLIT_RATIO = 1 - MIN_SPLIT_RATIO;
const FALLBACK_PAIR_HEIGHT_PX = 480;
const KEYBOARD_SPLIT_STEP = 0.05;
const DEFAULT_MIN_SECTION_HEIGHT_PX = 96;

export interface RightRailSectionConfig {
  readonly id: string;
  readonly title: string;
  readonly ariaLabel?: string | undefined;
  readonly badge?: React.ReactNode | undefined;
  readonly defaultCollapsed?: boolean | undefined;
  readonly defaultWeight?: number | undefined;
  readonly minHeight?: number | undefined;
  readonly content: React.ReactNode;
}

export interface RightRailSectionsState {
  collapsed: Record<string, boolean>;
  weights: Record<string, number>;
}

export interface RightRailFocusRequest {
  readonly id: string;
  readonly nonce: number;
  /** An arrival, not a click on the section's own link: it scrolls and highlights, but the section is opened
   *  by `openFor` and the saved fold is left as the person set it. */
  readonly arrival?: boolean;
}

/** The section that holds the task's recommended button, and a key naming the recommendation it is for. */
export interface RightRailOpenFor {
  readonly id: string;
  readonly key: string;
}

/**
 * Whether a section is shown folded. A section named by `openFor` is open whatever the saved fold says, so the
 * recommended button is never inside a folded section. The saved fold is not changed by that: it applies again
 * when the recommendation moves elsewhere. Folding it by hand (`dismissed` is that recommendation's key) keeps
 * it folded until the recommendation changes.
 */
export function isSectionShownCollapsed(
  section: Pick<RightRailSectionConfig, "id" | "defaultCollapsed">,
  state: RightRailSectionsState,
  openFor: RightRailOpenFor | null | undefined,
  dismissed: string | null,
): boolean {
  if (openFor && openFor.id === section.id) return dismissed === openForKey(openFor);
  return isSectionCollapsed(section, state);
}

function openForKey(openFor: RightRailOpenFor): string {
  return `${openFor.id}\u0000${openFor.key}`;
}

export function readRightPanelSectionsState(storageKey = RIGHT_PANEL_SECTIONS_KEY): RightRailSectionsState {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return { collapsed: {}, weights: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { collapsed: {}, weights: {} };
    }
    const obj = parsed as Record<string, unknown>;
    const collapsed: Record<string, boolean> = {};
    const weights: Record<string, number> = {};

    if (obj.collapsed && typeof obj.collapsed === "object" && !Array.isArray(obj.collapsed)) {
      for (const [k, v] of Object.entries(obj.collapsed as Record<string, unknown>)) {
        if (typeof v === "boolean") collapsed[k] = v;
      }
    }
    if (obj.weights && typeof obj.weights === "object" && !Array.isArray(obj.weights)) {
      for (const [k, v] of Object.entries(obj.weights as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) weights[k] = v;
      }
    }
    return { collapsed, weights };
  } catch {
    return { collapsed: {}, weights: {} };
  }
}

export function persistRightPanelSectionsState(
  state: RightRailSectionsState,
  storageKey = RIGHT_PANEL_SECTIONS_KEY,
): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch {
    // ignore storage errors
  }
}

export function isSectionCollapsed(
  section: Pick<RightRailSectionConfig, "id" | "defaultCollapsed">,
  state: RightRailSectionsState,
): boolean {
  if (section.id in state.collapsed) return Boolean(state.collapsed[section.id]);
  return Boolean(section.defaultCollapsed);
}

export function sectionWeight(
  section: Pick<RightRailSectionConfig, "id" | "defaultWeight">,
  state: RightRailSectionsState,
): number {
  const stored = state.weights[section.id];
  if (typeof stored === "number" && Number.isFinite(stored) && stored > 0) return stored;
  const fallback = section.defaultWeight;
  return typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0 ? fallback : 1;
}

export function computeResizedPairWeights(args: {
  startTopPx: number;
  startBottomPx: number;
  deltaY: number;
  startTopWeight: number;
  startBottomWeight: number;
  topMinPx?: number | undefined;
  bottomMinPx?: number | undefined;
}): { topWeight: number; bottomWeight: number } {
  const totalWeight = Math.max(0.01, args.startTopWeight + args.startBottomWeight);
  const measuredTotalPx = args.startTopPx + args.startBottomPx;
  const totalPx = measuredTotalPx > 20 ? measuredTotalPx : FALLBACK_PAIR_HEIGHT_PX;
  const baseTopPx = measuredTotalPx > 20
    ? args.startTopPx
    : totalPx * (args.startTopWeight / totalWeight);

  const minTopPx = Math.min(args.topMinPx ?? DEFAULT_MIN_SECTION_HEIGHT_PX, totalPx * 0.45);
  const minBottomPx = Math.min(args.bottomMinPx ?? DEFAULT_MIN_SECTION_HEIGHT_PX, totalPx * 0.45);
  const minRatio = Math.max(MIN_SPLIT_RATIO, minTopPx / totalPx);
  const maxRatio = Math.min(MAX_SPLIT_RATIO, 1 - minBottomPx / totalPx);

  const rawRatio = (baseTopPx + args.deltaY) / totalPx;
  const clampedRatio = minRatio <= maxRatio
    ? Math.min(Math.max(rawRatio, minRatio), maxRatio)
    : 0.5;

  const topWeight = Math.round(totalWeight * clampedRatio * 10000) / 10000;
  const bottomWeight = Math.round(totalWeight * (1 - clampedRatio) * 10000) / 10000;
  return { topWeight, bottomWeight };
}

function SectionChevron() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5l4.5 4.5L6 12.5" />
    </svg>
  );
}

interface VerticalDragState {
  pointerId: number;
  topId: string;
  bottomId: string;
  startY: number;
  startTopPx: number;
  startBottomPx: number;
  startTopWeight: number;
  startBottomWeight: number;
  topMinPx: number;
  bottomMinPx: number;
}

export function RightRailSectionStack({
  sections,
  storageKey = RIGHT_PANEL_SECTIONS_KEY,
  focusRequest = null,
  openFor = null,
  reducedMotion = false,
  onCollapsedChange,
}: {
  sections: readonly RightRailSectionConfig[];
  storageKey?: string;
  focusRequest?: RightRailFocusRequest | null;
  /** The section holding the recommended button: shown open without touching the saved fold. */
  openFor?: RightRailOpenFor | null;
  reducedMotion?: boolean;
  /** Told which sections are shown folded, which is the saved fold except for the `openFor` section. */
  onCollapsedChange?: ((collapsed: Record<string, boolean>) => void) | undefined;
}) {
  const baseId = useId();
  const [state, setState] = useState<RightRailSectionsState>(() => readRightPanelSectionsState(storageKey));
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  // The recommendation the person folded its section under by hand. Kept for this page only: it is about one
  // recommendation of one task, not a preference.
  const [dismissed, setDismissed] = useState<string | null>(null);
  const openForRef = useRef(openFor);
  openForRef.current = openFor;

  const stateRef = useRef(state);
  stateRef.current = state;
  const dragRef = useRef<VerticalDragState | null>(null);
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  const toggleRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFocusNonceRef = useRef<number | null>(null);

  const commitState = useCallback((updater: (prev: RightRailSectionsState) => RightRailSectionsState, persist = true) => {
    const next = updater(stateRef.current);
    stateRef.current = next;
    setState(next);
    if (persist) persistRightPanelSectionsState(next, storageKey);
  }, [storageKey]);

  const toggleSection = useCallback((id: string, currentlyCollapsed: boolean) => {
    const held = openForRef.current?.id === id ? openForRef.current : null;
    if (held) {
      setDismissed(currentlyCollapsed ? null : openForKey(held));
      // Opened for the recommendation over a saved fold: folding it again is only "not now", and the saved
      // fold already says folded. Nothing is written.
      if (!currentlyCollapsed && stateRef.current.collapsed[id] === true) return;
    }
    commitState((prev) => ({
      ...prev,
      collapsed: { ...prev.collapsed, [id]: !currentlyCollapsed },
    }), true);
  }, [commitState]);

  const applyPairRatio = useCallback((topSection: RightRailSectionConfig, bottomSection: RightRailSectionConfig, ratio: number) => {
    const topRect = cardRefs.current[topSection.id]?.getBoundingClientRect?.();
    const bottomRect = cardRefs.current[bottomSection.id]?.getBoundingClientRect?.();
    const measuredTotalPx = (topRect?.height ?? 0) + (bottomRect?.height ?? 0);
    const totalPx = measuredTotalPx > 20 ? measuredTotalPx : FALLBACK_PAIR_HEIGHT_PX;
    const prev = stateRef.current;
    const topW = sectionWeight(topSection, prev);
    const bottomW = sectionWeight(bottomSection, prev);
    const startTopPx = measuredTotalPx > 20
      ? (topRect?.height ?? 0)
      : totalPx * (topW / Math.max(0.01, topW + bottomW));
    const targetTopPx = totalPx * ratio;
    const { topWeight, bottomWeight } = computeResizedPairWeights({
      startTopPx,
      startBottomPx: totalPx - startTopPx,
      deltaY: targetTopPx - startTopPx,
      startTopWeight: topW,
      startBottomWeight: bottomW,
      topMinPx: topSection.minHeight ?? DEFAULT_MIN_SECTION_HEIGHT_PX,
      bottomMinPx: bottomSection.minHeight ?? DEFAULT_MIN_SECTION_HEIGHT_PX,
    });
    commitState((current) => ({
      ...current,
      weights: {
        ...current.weights,
        [topSection.id]: topWeight,
        [bottomSection.id]: bottomWeight,
      },
    }), true);
  }, [commitState]);

  const resetPairWeights = useCallback((topSection: RightRailSectionConfig, bottomSection: RightRailSectionConfig) => {
    commitState((prev) => {
      const nextWeights = { ...prev.weights };
      delete nextWeights[topSection.id];
      delete nextWeights[bottomSection.id];
      return { ...prev, weights: nextWeights };
    }, true);
  }, [commitState]);

  const finishDrag = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDraggingKey(null);
    persistRightPanelSectionsState(stateRef.current, storageKey);
  }, [storageKey]);

  useEffect(() => {
    if (!draggingKey || typeof document === "undefined" || !document.body?.style) return;
    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
    return () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    };
  }, [draggingKey]);

  const shownCollapsed: Record<string, boolean> = {};
  for (const section of sections) shownCollapsed[section.id] = isSectionShownCollapsed(section, state, openFor, dismissed);
  const shownCollapsedKey = JSON.stringify(shownCollapsed);
  useEffect(() => {
    onCollapsedChange?.(JSON.parse(shownCollapsedKey) as Record<string, boolean>);
  }, [shownCollapsedKey, onCollapsedChange]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    };
  }, []);

  // Respond to external focus requests (e.g. clicking the PR advisory review pill).
  useEffect(() => {
    if (!focusRequest || focusRequest.nonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusRequest.nonce;
    const target = sections.find((item) => item.id === focusRequest.id);
    if (!target) return;

    const held = openForRef.current?.id === target.id;
    if (held) {
      // Arriving at the recommended section shows it, even after a fold by hand; the saved fold stays.
      setDismissed(null);
    } else if (!focusRequest.arrival && isSectionCollapsed(target, stateRef.current)) {
      commitState((prev) => ({
        ...prev,
        collapsed: { ...prev.collapsed, [target.id]: false },
      }), true);
    }

    setHighlightedId(target.id);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedId(null), 900);

    const card = cardRefs.current[target.id];
    // An arrival is for the recommended button, so the button must end up on screen. The section is put
    // at the top of the room it scrolls in, which shows as much of it as there is room for; where the
    // button would still be under the edge (a phone, with finger-sized controls) the button itself is
    // brought into view. Any other request only makes sure the section can be seen.
    const arrival = focusRequest.arrival === true;
    const show = (behavior: ScrollBehavior) => {
      const step = arrival ? card?.querySelector?.<HTMLElement>(':is([data-recommended="true"], [data-next-step="true"], [data-step-target="true"]):not([hidden])') : null;
      const room = card?.closest?.<HTMLElement>(".project-chat-details-body")?.clientHeight ?? 0;
      const fits = !step || !room || !card?.getBoundingClientRect || !step.getBoundingClientRect ||
        step.getBoundingClientRect().bottom - card.getBoundingClientRect().top <= room;
      (fits ? card : step)?.scrollIntoView?.({ behavior, block: !fits ? "end" : arrival ? "start" : "nearest" });
    };
    show(reducedMotion ? "auto" : "smooth");
    toggleRefs.current[target.id]?.focus();
    // What is above the section can still be arriving (the automation line, the recommendation), and it
    // pushes the section down after this. An arrival is settled once more, shortly after.
    // The timer is kept on a ref, not in this effect's cleanup: the effect runs again on every render
    // of the sections, and that must not cancel it.
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = arrival ? setTimeout(() => show("auto"), 350) : null;
  }, [focusRequest, sections, commitState, reducedMotion]);

  let lastExpandedSection: RightRailSectionConfig | null = null;

  return (
    <div
      className="right-rail-stack"
      data-testid="right-rail-stack"
      data-resizing={draggingKey ? "true" : undefined}
    >
      {sections.map((section, index) => {
        const collapsed = Boolean(shownCollapsed[section.id]);
        const weight = sectionWeight(section, state);
        const bodyId = `${baseId}-body-${section.id}`;
        const prevExpanded = !collapsed ? lastExpandedSection : null;
        if (!collapsed) {
          lastExpandedSection = section;
        }

        const splitterKey = prevExpanded ? `${prevExpanded.id}:${section.id}` : null;
        const isResizingThis = splitterKey !== null && draggingKey === splitterKey;
        const topWeight = prevExpanded ? sectionWeight(prevExpanded, state) : 1;
        const pairRatioPct = prevExpanded
          ? Math.round((topWeight / Math.max(0.01, topWeight + weight)) * 100)
          : 50;

        return (
          <Fragment key={section.id}>
            {index > 0 && prevExpanded && splitterKey ? (
              <div
                className="right-rail-splitter"
                role="separator"
                aria-orientation="horizontal"
                aria-label={`Resize ${prevExpanded.title} and ${section.title} sections`}
                aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
                aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
                aria-valuenow={pairRatioPct}
                tabIndex={0}
                data-resizing={isResizingThis ? "true" : undefined}
                data-testid={`right-rail-splitter-${prevExpanded.id}-${section.id}`}
                title="Drag to resize sections, double-click to reset"
                onPointerDown={(event) => {
                  if (typeof event.button === "number" && event.button !== 0) return;
                  event.preventDefault();
                  event.currentTarget.setPointerCapture?.(event.pointerId);
                  const topEl = cardRefs.current[prevExpanded.id];
                  const bottomEl = cardRefs.current[section.id];
                  const topRect = topEl?.getBoundingClientRect?.();
                  const bottomRect = bottomEl?.getBoundingClientRect?.();
                  dragRef.current = {
                    pointerId: event.pointerId ?? 0,
                    topId: prevExpanded.id,
                    bottomId: section.id,
                    startY: event.clientY,
                    startTopPx: topRect?.height ?? 0,
                    startBottomPx: bottomRect?.height ?? 0,
                    startTopWeight: sectionWeight(prevExpanded, stateRef.current),
                    startBottomWeight: sectionWeight(section, stateRef.current),
                    topMinPx: prevExpanded.minHeight ?? DEFAULT_MIN_SECTION_HEIGHT_PX,
                    bottomMinPx: section.minHeight ?? DEFAULT_MIN_SECTION_HEIGHT_PX,
                  };
                  setDraggingKey(splitterKey);
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current;
                  if (!drag) return;
                  if (typeof event.pointerId === "number" && drag.pointerId !== event.pointerId) return;
                  const { topWeight: nextTop, bottomWeight: nextBottom } = computeResizedPairWeights({
                    startTopPx: drag.startTopPx,
                    startBottomPx: drag.startBottomPx,
                    deltaY: event.clientY - drag.startY,
                    startTopWeight: drag.startTopWeight,
                    startBottomWeight: drag.startBottomWeight,
                    topMinPx: drag.topMinPx,
                    bottomMinPx: drag.bottomMinPx,
                  });
                  commitState((prev) => ({
                    ...prev,
                    weights: {
                      ...prev.weights,
                      [drag.topId]: nextTop,
                      [drag.bottomId]: nextBottom,
                    },
                  }), false);
                }}
                onPointerUp={finishDrag}
                onPointerCancel={finishDrag}
                onLostPointerCapture={finishDrag}
                onDoubleClick={() => resetPairWeights(prevExpanded, section)}
                onKeyDown={(event) => {
                  const currentRatio = topWeight / Math.max(0.01, topWeight + weight);
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    applyPairRatio(prevExpanded, section, currentRatio - KEYBOARD_SPLIT_STEP);
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    applyPairRatio(prevExpanded, section, currentRatio + KEYBOARD_SPLIT_STEP);
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    applyPairRatio(prevExpanded, section, MIN_SPLIT_RATIO);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    applyPairRatio(prevExpanded, section, MAX_SPLIT_RATIO);
                  } else if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    resetPairWeights(prevExpanded, section);
                  }
                }}
              >
                <span className="right-rail-splitter-grip" aria-hidden="true" />
              </div>
            ) : index > 0 ? (
              <div className="right-rail-gap" aria-hidden="true" />
            ) : null}

            <section
              ref={(node) => { cardRefs.current[section.id] = node; }}
              className="right-rail-section"
              aria-label={section.ariaLabel ?? section.title}
              data-section-id={section.id}
              data-collapsed={collapsed ? "true" : "false"}
              data-recommended-section={openFor?.id === section.id ? "true" : undefined}
              data-highlighted={highlightedId === section.id ? "true" : undefined}
              data-testid={`right-rail-section-${section.id}`}
              style={collapsed ? undefined : { flex: `${weight} 1 0px`, minHeight: section.minHeight ?? DEFAULT_MIN_SECTION_HEIGHT_PX }}
            >
              <button
                ref={(node) => { toggleRefs.current[section.id] = node; }}
                type="button"
                className="right-rail-section-toggle"
                aria-expanded={!collapsed}
                aria-controls={bodyId}
                data-testid={`right-rail-toggle-${section.id}`}
                onClick={() => toggleSection(section.id, collapsed)}
              >
                <span className="right-rail-section-chevron" data-open={!collapsed ? "true" : undefined}>
                  <SectionChevron />
                </span>
                <span className="right-rail-section-title">{section.title}</span>
                {section.badge && (
                  <span className="right-rail-section-badge">{section.badge}</span>
                )}
              </button>
              <div
                id={bodyId}
                className="right-rail-section-body"
                data-testid={`right-rail-body-${section.id}`}
                hidden={collapsed}
              >
                {section.content}
              </div>
            </section>
          </Fragment>
        );
      })}
    </div>
  );
}
