import type { NotificationMessage } from "../../../../shared/contracts/notifications.js";
import type { ProjectChatSessionSummary } from "../../../../shared/contracts/project-chat.js";
import { taskAnswer } from "../../../../shared/task-answer.js";
import { rowHasReply, taskTurn } from "../../../../shared/task-turn.js";

/** A task that came to the person, with the project's name as the task list shows it. */
export interface WaitingTask { readonly project: string; readonly projectName: string; readonly row: ProjectChatSessionSummary }

/** A push message may be 4 KB at most, encryption included, and a phone shows a few lines of it. */
const MAX_TITLE = 100;
const MAX_BODY = 320;
const MAX_LINE = 140;
/** How many tasks of a group are named one by one. */
const MAX_NAMED = 5;

const clip = (text: string, max: number): string => {
  const letters = [...text.replace(/\s+/g, " ").trim()];
  return letters.length > max ? `${letters.slice(0, max - 1).join("").trimEnd()}…` : letters.join("");
};

/**
 * Whether the task is in **Needs you**. The rule is `taskTurn`'s, the same one the task list asks. Whether a
 * plain reply was read is known only to the browser it was read in, so here a reply counts as unread, as it does
 * on a device that has not opened the task.
 */
export function needsPerson(row: ProjectChatSessionSummary): boolean {
  return taskTurn(row, { unread: rowHasReply(row) }).who === "person";
}

/** What the task's card says: what happened, and what is needed. */
function cardWords(row: ProjectChatSessionSummary): { happened: string; needed: string } {
  const answer = taskAnswer(row);
  if (answer.needsYou && !row.draft) return { happened: answer.happened, needed: answer.needed };
  // The card asks for nothing: a reply to read, or a draft that could not start. Why it is the person's is the turn's.
  const turn = taskTurn(row, { unread: true });
  const says = turn.label ? `${turn.label}: ${turn.says}` : turn.says;
  return { happened: says, needed: row.draft ? "" : answer.happened };
}

/** One message for everything that arrived together. */
export function notificationFor(tasks: readonly WaitingTask[]): NotificationMessage {
  const [first] = tasks;
  if (first && tasks.length === 1) {
    const { happened, needed } = cardWords(first.row);
    return {
      title: clip(first.row.title ?? "", MAX_TITLE) || "A task needs you",
      body: clip(`${clip(first.projectName, 60)}: ${[happened, needed].filter(Boolean).join(" ")}`, MAX_BODY),
      tag: `task:${first.project}:${first.row.id}`,
      open: { project: first.project, session: first.row.id },
    };
  }
  const lines = tasks.slice(0, MAX_NAMED).map(({ row, projectName }) => {
    const { happened, needed } = cardWords(row);
    return clip(`${clip(row.title ?? "Task", 50)} (${clip(projectName, 30)}): ${needed || happened}`, MAX_LINE);
  });
  if (tasks.length > MAX_NAMED) lines.push(`and ${tasks.length - MAX_NAMED} more`);
  return { title: `${tasks.length} tasks need you`, body: lines.join("\n"), tag: "tasks" };
}

export const TEST_MESSAGE: NotificationMessage = {
  title: "Meridian can reach this device",
  body: "This is a test. A task that needs you looks like this, and pressing it opens the task.",
  tag: "test",
};
