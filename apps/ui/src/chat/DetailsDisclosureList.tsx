import { useCallback, useId, useState, type ReactNode } from "react";
import { IconChevron } from "./chatShared";

/** Where each list of the task details rail keeps its choices: one JSON object of task id -> expanded per
 *  list, holding only the tasks whose list the user has toggled. A key per list keeps the lists independent. */
export const CHANGED_FILES_EXPANDED_KEY = "meridian.changedFilesExpanded";
export const COMMITS_EXPANDED_KEY = "meridian.commitsExpanded";
export const UNCOMMITTED_EXPANDED_KEY = "meridian.uncommittedExpanded";
/** A list this long or shorter starts expanded; a longer one starts collapsed. */
export const DETAILS_LIST_AUTO_EXPAND_MAX = 8;
/** Oldest choices are dropped past this many tasks so a stored object cannot grow without bound. */
const MAX_REMEMBERED_TASKS = 200;

type Choices = Record<string, boolean>;

function readChoices(storageKey: string): Choices {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Choices = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeChoice(storageKey: string, taskId: string, expanded: boolean): Choices {
  // Re-read so a choice made in another window is kept; re-insert so the newest choice is dropped last.
  const next = readChoices(storageKey);
  delete next[taskId];
  next[taskId] = expanded;
  const keys = Object.keys(next);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_TASKS))) delete next[stale];
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Storage unavailable: the choice still holds for this page.
  }
  return next;
}

/** A "Title (N)" block of the task details rail: a disclosure button over a list. The user's toggle is
 *  remembered per task under `storageKey`, so neither a status refresh nor a remount resets it; until they
 *  toggle, the list follows its length. With no items the heading is plain text over `emptyText`, or the
 *  block is left out when there is no `emptyText`. `children` are the list's `<li>` rows, one per item. */
export function DetailsDisclosureList({ taskId, storageKey, title, count, emptyText, testId, children }: {
  taskId: string;
  storageKey: string;
  title: string;
  count: number;
  emptyText?: string;
  /** Prefix of the `data-testid`s: `<testId>-toggle` and `<testId>-list`. */
  testId: string;
  children: ReactNode;
}) {
  const listId = useId();
  const [choices, setChoices] = useState<Choices>(() => readChoices(storageKey));
  const expanded = choices[taskId] ?? count <= DETAILS_LIST_AUTO_EXPAND_MAX;
  const toggle = useCallback(() => {
    setChoices(writeChoice(storageKey, taskId, !expanded));
  }, [storageKey, taskId, expanded]);

  if (count === 0) {
    if (emptyText === undefined) return null;
    return (
      <div className="project-chat-details-sub">
        <h5>{title} (0)</h5>
        <p className="project-chat-details-muted">{emptyText}</p>
      </div>
    );
  }

  return (
    <div className="project-chat-details-sub">
      <h5>
        <button
          type="button"
          className="project-chat-details-disclosure"
          aria-expanded={expanded}
          aria-controls={listId}
          title={expanded ? "Collapse" : "Expand"}
          data-testid={`${testId}-toggle`}
          onClick={toggle}
        >
          <IconChevron />
          <span>{title} ({count})</span>
        </button>
      </h5>
      <ul id={listId} className="project-chat-details-list" data-testid={`${testId}-list`} hidden={!expanded}>
        {children}
      </ul>
    </div>
  );
}
