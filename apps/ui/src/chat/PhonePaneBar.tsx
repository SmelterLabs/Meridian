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
export function PhonePaneBar({ pane, detailsAvailable, onSelect, onQuickTask }: {
  pane: PhonePane;
  /** False where there is no task or chat for Details to describe (the new-task composer). */
  detailsAvailable: boolean;
  onSelect: (pane: PhonePane) => void;
  /** Absent while Quick Task cannot open: one is already open or being created. */
  onQuickTask?: (() => void) | undefined;
}) {
  const tab = (id: PhonePane, label: string, icon: ReactNode, disabled = false) => (
    <button
      type="button"
      className="phone-pane-tab"
      aria-current={pane === id ? "page" : undefined}
      disabled={disabled}
      onClick={() => onSelect(id)}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
  return (
    <nav className="phone-pane-bar" aria-label="Screens">
      {tab("tasks", "Tasks", <IconList />)}
      {tab("chat", "Chat", <IconChat />)}
      {tab("details", "Details", <IconPanelRight />, !detailsAvailable)}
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
