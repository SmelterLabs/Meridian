import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { ProjectChatContextUsage, ProjectChatModel } from "../../../../shared/contracts/project-chat";
import { providerName } from "./ChatModelPicker";
import { IconClearChat } from "./chatShared";
import {
  CONTEXT_POPOVER_WIDTH, TASK_FRESH_SESSION, contextArc, describeContextUsage, placeContextPopover,
  type ContextPopoverPlace,
} from "./contextUsage";
import { modelRows } from "./modelPicker";

/**
 * The context-window ring beside the composer's model picker.
 *
 * A borderless button whose outline is drawn clockwise from 12 o'clock for the share of the model's context
 * window in use: green, amber from `CONTEXT_AMBER_PERCENT`, red from `CONTEXT_RED_PERCENT`
 * (`contextUsage.ts`). Hover or keyboard focus shows the figures in a popover for as long as the pointer or
 * the focus stays; a click, Enter or Space pins it until Esc, a press outside or a second click. A touch
 * screen has no hover, so there the tap is the way in.
 *
 * Everything is derived from the props. The ring starts no request and runs no timer.
 *
 * The detail is also where a person looks when the chat is full, so it says what can be done about it: in a
 * Project Chat a Clear chat button beside the figures, which runs the chat's own action; in a task, which
 * cannot be cleared, one line on how a task gets a fresh session.
 */
export type ContextRingClearing =
  | {
    kind: "project";
    /** The chat's one Clear chat action, confirmation included. */
    onClear: () => void;
    disabled: boolean;
    /** When a disabled button comes back: "after this reply". */
    when?: string | undefined;
  }
  | { kind: "task" };

export function ContextRing({ context, model, models, running = false, clearing }: {
  /** The open session's reading: `null` when its CLI has reported none, `undefined` from an older Bridge. */
  context: ProjectChatContextUsage | null | undefined;
  /** `<provider>:<modelId>` the session is set to. */
  model: string;
  models: readonly ProjectChatModel[];
  /** A reply is in progress. */
  running?: boolean;
  /** What the detail offers for a full chat. Absent: nothing. */
  clearing?: ContextRingClearing | undefined;
}) {
  const names = useMemo(() => {
    const byId = new Map<string, string>();
    for (const row of modelRows(models)) for (const variant of row.variants) byId.set(variant.id, row.name);
    return byId;
  }, [models]);
  const view = useMemo(() => describeContextUsage({
    context,
    sessionModel: model,
    providerLabel: providerName(context?.model ?? model),
    modelLabel: (id) => names.get(id) ?? id.slice(id.indexOf(":") + 1),
    running,
  }), [context, model, names, running]);

  const panelId = useId();
  const root = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  /** Closed by Esc or a second click while the pointer or the focus is still on the ring. */
  const [dismissed, setDismissed] = useState(false);
  const shown = pinned || ((hovered || focused) && !dismissed);
  const [place, setPlace] = useState<ContextPopoverPlace>({
    left: 8, top: null, bottom: 0, width: CONTEXT_POPOVER_WIDTH, maxHeight: 320,
  });

  const inside = (target: EventTarget | null) => {
    const node = target as Node | null;
    return Boolean(node && (root.current?.contains(node) || panel.current?.contains(node)));
  };
  const enter = () => { setHovered(true); setDismissed(false); };
  /** The pointer may cross from the ring to its popover and back without closing it. */
  const leave = (event: ReactPointerEvent) => { if (!inside(event.relatedTarget)) setHovered(false); };
  const toggle = () => {
    if (shown && pinned) {
      setPinned(false);
      setDismissed(true);
    } else {
      setPinned(true);
      setDismissed(false);
    }
  };

  // While the popover is up it follows the ring: the window resizes, the page scrolls, or the composer
  // grows a line.
  useLayoutEffect(() => {
    if (!shown) return;
    const reposition = () => {
      const rect = root.current?.getBoundingClientRect();
      if (rect) setPlace(placeContextPopover(rect, { width: window.innerWidth, height: window.innerHeight }));
    };
    reposition();
    const onScroll = (event: Event) => { if (!panel.current?.contains(event.target as Node | null)) reposition(); };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    const row = root.current?.parentElement;
    const observer = row && typeof ResizeObserver !== "undefined" ? new ResizeObserver(reposition) : null;
    if (row) observer?.observe(row);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
      observer?.disconnect();
    };
  }, [shown]);

  useEffect(() => {
    if (!shown) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A pinned popover takes the key (it would otherwise stop the running turn); a passing one only steps aside.
      if (pinned) {
        event.preventDefault();
        event.stopPropagation();
      }
      setPinned(false);
      setDismissed(true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!pinned || inside(event.target)) return;
      // The press may leave the focus on the ring, so the popover is closed outright, not left to the blur.
      setPinned(false);
      setDismissed(true);
    };
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [shown, pinned]);

  return (
    <span ref={root} className="context-ring-root" onPointerEnter={enter} onPointerLeave={leave}>
      <button
        type="button"
        className="context-ring"
        data-testid="context-ring"
        data-level={view.level}
        data-percent={view.percent ?? ""}
        aria-label={view.accessibleName}
        aria-expanded={pinned}
        aria-controls={shown ? panelId : undefined}
        onFocus={() => { setFocused(true); setDismissed(false); }}
        onBlur={() => setFocused(false)}
        onClick={toggle}
      >
        <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden="true">
          <circle className="context-ring-track" cx="9" cy="9" r="6.7" />
          <circle
            className="context-ring-arc"
            cx="9"
            cy="9"
            r="6.7"
            pathLength={100}
            strokeDasharray={`${contextArc(view.percent)} 100`}
            transform="rotate(-90 9 9)"
          />
        </svg>
      </button>
      {shown && createPortal(
        <div
          ref={panel}
          id={panelId}
          role="group"
          aria-label="Context window usage"
          className="context-ring-panel"
          data-testid="context-ring-panel"
          data-pinned={pinned}
          data-level={view.level}
          data-side={place.top === null ? "above" : "below"}
          style={{
            left: place.left,
            width: place.width,
            ...(place.top === null ? { bottom: place.bottom ?? 0 } : { top: place.top }),
          }}
          onPointerEnter={enter}
          onPointerLeave={leave}
        >
          <div className="context-ring-body" style={{ maxHeight: place.maxHeight }}>
            <p className="context-ring-title">Context window</p>
            <div className="context-ring-top">
              <p className="context-ring-headline" data-testid="context-ring-headline">
                <span className="context-ring-dot" aria-hidden="true" />{view.headline}
              </p>
              {clearing?.kind === "project" && (
                <button
                  type="button"
                  className="project-chat-pill-btn context-ring-clear"
                  data-testid="context-ring-clear"
                  disabled={clearing.disabled}
                  onClick={() => {
                    // The question that follows takes the screen; the detail steps aside for it.
                    setPinned(false);
                    setDismissed(true);
                    clearing.onClear();
                  }}
                >
                  <IconClearChat />
                  Clear chat
                </button>
              )}
            </div>
            {view.rows.length > 0 && (
              <dl className="context-ring-rows">
                {view.rows.map((row) => (
                  <div key={row.label}>
                    <dt>{row.label}</dt>
                    <dd title={row.exact}>{row.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {clearing?.kind === "project" && clearing.disabled && clearing.when && (
              <p className="context-ring-note" data-testid="context-ring-clear-when">Clear chat is available {clearing.when}.</p>
            )}
            {clearing?.kind === "task" && (
              <p className="context-ring-note" data-testid="context-ring-task-note">{TASK_FRESH_SESSION}</p>
            )}
            {view.notes.map((note) => <p key={note} className="context-ring-note">{note}</p>)}
          </div>
        </div>,
        document.body,
      )}
    </span>
  );
}
