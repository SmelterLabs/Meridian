import { useReducer } from "react";
import type { ProjectChatContextUsage } from "../../../../shared/contracts/project-chat";
import { IconClearChat, IconClose } from "./chatShared";
import { contextNudgeStep, contextNudgeText, readingPercent, type ContextNudgeStep } from "./contextUsage";

/**
 * The one amber line above a Project Chat's message box that says the chat is nearly full and offers
 * Clear chat. It clears nothing itself.
 *
 * Shown from 75% of the context window. Dismissed, it stays away for that session of the chat and comes
 * back once at 90%. A session of the chat ends when the chat is cleared, which adds one earlier session:
 * that count is what a dismissal is remembered against, so a cleared chat starts with none.
 */

const KEY_PREFIX = "meridian.clearChatNudge.";
/** `<earlier sessions>:<step>` per chat, read once and then kept here. */
const remembered = new Map<string, string>();

function readDismissed(key: string, session: number): ContextNudgeStep {
  let raw = remembered.get(key);
  if (raw === undefined) {
    try { raw = localStorage.getItem(KEY_PREFIX + key) ?? ""; } catch { raw = ""; }
    remembered.set(key, raw);
  }
  const [at, step] = raw.split(":").map(Number);
  return at === session && (step === 75 || step === 90) ? step : 0;
}

function writeDismissed(key: string, session: number, step: ContextNudgeStep): void {
  const raw = `${session}:${step}`;
  remembered.set(key, raw);
  try { localStorage.setItem(KEY_PREFIX + key, raw); } catch { /* remembered for this page only */ }
}

/** For tests: what this page remembers of dismissals. */
export function forgetClearChatNudges(): void {
  remembered.clear();
}

export function ClearChatNudge({ chatKey, earlierCount, context, quiet, onClear }: {
  /** The chat this line belongs to: project and tab. */
  chatKey: string;
  /** How many earlier sessions the chat keeps, which numbers its current one. */
  earlierCount: number;
  context: ProjectChatContextUsage | null | undefined;
  /** Nothing is said now: a reply is running, or another bar already stands above the message box. */
  quiet: boolean;
  /** The chat's one Clear chat action, confirmation included. */
  onClear: () => void;
}) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const percent = readingPercent(context);
  const step = contextNudgeStep(percent);
  if (quiet || percent === null || step === 0 || step <= readDismissed(chatKey, earlierCount)) return null;
  return (
    <div className="project-chat-status project-chat-clear-nudge" role="status" data-testid="clear-chat-nudge">
      <span>{contextNudgeText(percent)}</span>
      <span className="project-chat-clear-nudge-actions">
        <button type="button" className="project-chat-pill-btn" onClick={onClear}>
          <IconClearChat />
          Clear chat
        </button>
        <button
          type="button"
          className="project-chat-icon-btn"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={() => { writeDismissed(chatKey, earlierCount, step); redraw(); }}
        >
          <IconClose />
        </button>
      </span>
    </div>
  );
}
