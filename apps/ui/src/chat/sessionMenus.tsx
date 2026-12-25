import { useCallback, useRef, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { menuSections, useContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import {
  answerContextMenu, copyMenuActions, copyText, findWithin, hasClass, readContextTarget, selectedText,
  type ContextNode, type ContextTarget,
} from "../components/contextTarget";
import { QUICK_TASK_SHORTCUT_LABEL } from "./QuickTaskPopover";

/**
 * The right-click menu of the session window (Project Chat and a task's conversation) and of the rest of the
 * Tasks view around it.
 *
 * The most specific item comes first: the highlighted text, the link, the code block or tool output, the
 * message. The general items (Quick Task, the Details panel) follow a divider, and a Project Chat's New
 * session comes last, after its own. Every item calls something a button or a key already does; the menu
 * adds no action of its own.
 */

/** The attribute a message's element carries, so a right-click can find the message it landed on. */
export const MESSAGE_ID_ATTR = "data-message-id";

/** What the right-click landed on inside a conversation. */
export type SessionTarget = {
  /** The code of the code block under the pointer, without its fence or language label. */
  codeBlock: string | null;
  /** The output of the tool call under the pointer. */
  toolOutput: string | null;
  /** The id of the message under the pointer. */
  messageId: string | null;
};

/** The text of the `<pre>` inside a block, as the block's own Copy button copies it. */
function preText(block: ContextNode | undefined): string | null {
  if (!block) return null;
  const pre = findWithin(block, (node) => typeof node.tagName === "string" && node.tagName.toUpperCase() === "PRE");
  const text = (pre?.textContent ?? "").replace(/\n$/, "");
  return text === "" ? null : text;
}

export function readSessionTarget(target: ContextTarget): SessionTarget {
  const { path } = target;
  return {
    codeBlock: preText(path.find((node) => hasClass(node, "project-chat-codeblock"))),
    toolOutput: preText(path.find((node) => hasClass(node, "project-chat-tool-output"))),
    messageId: path.map((node) => node.getAttribute?.(MESSAGE_ID_ATTR) ?? null).find((id) => Boolean(id)) ?? null,
  };
}

export type SessionMenuActions = {
  /** The text Copy message copies for a message id: what the message's own Copy button copies. Null when the
   *  message has no text to copy yet (it is still streaming) or is not in this conversation. */
  messageText?: ((id: string) => string | null) | undefined;
  /** Opens Quick Task for the active project, as Ctrl+Q does. Absent when it cannot open now. */
  onQuickTask?: (() => void) | undefined;
  /** Shows or hides the Details panel, as the header's button does. Absent where there is no panel. */
  onToggleDetails?: (() => void) | undefined;
  detailsOpen?: boolean | undefined;
  /** Clears the chat, as the header's Clear chat button does. Absent where that button is not shown
   *  (a task, a merged conversation, outside a conversation). */
  onClearChat?: (() => void) | undefined;
  /** The button is disabled now (a turn is running): the item is shown, disabled. */
  clearChatDisabled?: boolean | undefined;
  /** When it becomes available again, shown beside the disabled item: "after this reply". */
  clearChatWhen?: string | undefined;
  copy?: ((text: string) => void) | undefined;
};

/** What a conversation adds to the menu opened inside it. */
export type SessionConversationActions = Pick<SessionMenuActions, "onClearChat" | "clearChatDisabled" | "clearChatWhen">;

export function sessionMenuItems(target: ContextTarget, actions: SessionMenuActions): ContextMenuItem[] {
  const copy = actions.copy ?? copyText;
  const session = readSessionTarget(target);
  const message = session.messageId ? actions.messageText?.(session.messageId) ?? null : null;
  // A dialog covers the page: its right-click offers the copy items and nothing from underneath.
  const general = !target.inModal;
  return menuSections(
    [
      ...copyMenuActions(target, copy),
      session.codeBlock !== null && {
        key: "copy-code",
        label: "Copy code block",
        onSelect: () => copy(session.codeBlock!),
      },
      session.toolOutput !== null && {
        key: "copy-tool-output",
        label: "Copy tool output",
        onSelect: () => copy(session.toolOutput!),
      },
      message !== null && message !== "" && {
        key: "copy-message",
        label: "Copy message",
        onSelect: () => copy(message),
      },
    ],
    [
      general && actions.onQuickTask && {
        key: "quick-task",
        label: "Quick Task",
        shortcut: QUICK_TASK_SHORTCUT_LABEL,
        onSelect: actions.onQuickTask,
      },
      general && actions.onToggleDetails && {
        key: "details",
        label: actions.detailsOpen ? "Hide Details panel" : "Show Details panel",
        onSelect: actions.onToggleDetails,
      },
    ],
    [
      general && actions.onClearChat && {
        key: "clear-chat",
        label: "Clear chat…",
        disabled: Boolean(actions.clearChatDisabled),
        ...(actions.clearChatDisabled && actions.clearChatWhen ? { shortcut: actions.clearChatWhen } : {}),
        onSelect: actions.onClearChat,
      },
    ],
  );
}

export type SessionContextMenuHandler = (
  event: ReactMouseEvent<HTMLElement>,
  messageText?: (id: string) => string | null,
  conversation?: SessionConversationActions,
) => void;

/**
 * One menu for the Tasks view. `onContextMenu` goes on the view's root, and on a conversation, which passes
 * the lookup for its own messages; the inner handler answers first and the outer one then leaves the event
 * alone. Render `element` once.
 */
export function useSessionContextMenu(
  actions: Omit<SessionMenuActions, "messageText" | keyof SessionConversationActions>,
): { onContextMenu: SessionContextMenuHandler; element: ReactNode } {
  const menu = useContextMenu();
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const open = menu.open;
  const onContextMenu = useCallback<SessionContextMenuHandler>((event, messageText, conversation) => {
    const target = readContextTarget(event.target, selectedText());
    answerContextMenu({ open }, event, target, sessionMenuItems(target, { ...actionsRef.current, messageText, ...conversation }), "Session actions");
  }, [open]);
  return { onContextMenu, element: menu.element };
}
