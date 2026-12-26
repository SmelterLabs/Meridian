import type { ReactNode } from "react";
import { IconList, IconPanelRight } from "./chatShared";
import { IconQuickTask } from "./QuickTaskPopover";

/** The pane a phone shows. A wider screen shows all three side by side and ignores this. */
export type PhonePane = "tasks" | "chat" | "details";

/**
 * The bar along the bottom of a phone. A phone is too narrow for the task list, the conversation and
 * Details side by side, so it shows one at a time and this bar moves between them; Quick Task opens
 * its composer as a sheet over whichever is showing. The stylesheet hides the bar on wider screens.
 */
export function PhonePaneBar({ pane, detailsAvailable, needsYou = 0, detailsStep = false, onSelect, onQuickTask }: {
  pane: PhonePane;
  /** How many tasks are in Needs you: the same number the list's own filter shows. None is no badge. */
  needsYou?: number;
  /** The open task has a next step in Details. */
  detailsStep?: boolean;
  /** False where there is no task or chat for Details to describe (the new-task composer). */
  detailsAvailable: boolean;
  onSelect: (pane: PhonePane) => void;
  /** Absent while Quick Task cannot open: one is already open or being created. */
  onQuickTask?: (() => void) | undefined;
}) {
  // A badge is drawn for the eye and said in words: the words are part of the button's name.
  const tab = (id: PhonePane, label: string, icon: ReactNode, disabled = false, badge?: { text: string; said: string }) => (
    <button
      type="button"
      className="phone-pane-tab"
      aria-current={pane === id ? "page" : undefined}
      disabled={disabled}
      onClick={() => onSelect(id)}
    >
      <span className="phone-pane-tab-icon">
        {icon}
        {badge && <span className="phone-pane-badge" data-testid={`phone-badge-${id}`} data-dot={badge.text ? undefined : "true"} aria-hidden="true">{badge.text}</span>}
      </span>
      <span>{label}</span>
      {badge && <span className="phone-visually-hidden">, {badge.said}</span>}
    </button>
  );
  const count = Math.max(0, Math.floor(needsYou));
  return (
    <nav className="phone-pane-bar" aria-label="Screens">
      {tab("tasks", "Tasks", <IconList />, false, count > 0
        ? { text: count > 99 ? "99+" : String(count), said: `${count} ${count === 1 ? "task needs" : "tasks need"} you` }
        : undefined)}
      {tab("chat", "Chat", <IconChat />)}
      {tab("details", "Details", <IconPanelRight />, !detailsAvailable, detailsStep && detailsAvailable
        ? { text: "", said: "the next step is here" }
        : undefined)}
      <button type="button" className="phone-pane-tab" disabled={!onQuickTask} onClick={onQuickTask}>
        <IconQuickTask />
        <span>Quick Task</span>
      </button>
    </nav>
  );
}

function IconChat() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 3.5h11v7.5h-6l-3 2.5v-2.5h-2z" />
    </svg>
  );
}
