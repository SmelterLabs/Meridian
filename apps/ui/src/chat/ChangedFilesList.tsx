import { useCallback, useId, useState } from "react";
import { IconChevron } from "./chatShared";

/** One JSON object of task id -> expanded, holding only the tasks whose list the user has toggled. */
export const CHANGED_FILES_EXPANDED_KEY = "meridian.changedFilesExpanded";
/** A list this long or shorter starts expanded; a longer one starts collapsed. */
export const CHANGED_FILES_AUTO_EXPAND_MAX = 8;
/** Oldest choices are dropped past this many tasks so the stored object cannot grow without bound. */
const MAX_REMEMBERED_TASKS = 200;

type Choices = Record<string, boolean>;

function readChoices(): Choices {
  try {
    const raw = localStorage.getItem(CHANGED_FILES_EXPANDED_KEY);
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

function writeChoice(taskId: string, expanded: boolean): Choices {
  // Re-read so a choice made in another window is kept; re-insert so the newest choice is dropped last.
  const next = readChoices();
  delete next[taskId];
  next[taskId] = expanded;
  const keys = Object.keys(next);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_TASKS))) delete next[stale];
  try {
    localStorage.setItem(CHANGED_FILES_EXPANDED_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the choice still holds for this page.
  }
  return next;
}

/** The "Changed files (N)" block of the task details rail: a disclosure button over the file list.
 *  The user's toggle is remembered per task, so neither a status refresh nor a remount resets it;
 *  until they toggle, the list follows its length. */
export function ChangedFilesList({ taskId, files, emptyText }: {
  taskId: string;
  files: readonly { status: string; path: string }[];
  emptyText: string;
}) {
  const listId = useId();
  const [choices, setChoices] = useState<Choices>(readChoices);
  const expanded = choices[taskId] ?? files.length <= CHANGED_FILES_AUTO_EXPAND_MAX;
  const toggle = useCallback(() => {
    setChoices(writeChoice(taskId, !expanded));
  }, [taskId, expanded]);

  if (files.length === 0) {
    return (
      <div className="project-chat-details-sub">
        <h5>Changed files (0)</h5>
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
          data-testid="changed-files-toggle"
          onClick={toggle}
        >
          <IconChevron />
          <span>Changed files ({files.length})</span>
        </button>
      </h5>
      <ul id={listId} className="project-chat-details-list" data-testid="changed-files-list" hidden={!expanded}>
        {files.map((f, idx) => (
          <li key={`${f.path}-${idx}`}>
            <span className="project-chat-details-file-st" data-st={f.status}>{f.status}</span>
            <span className="project-chat-details-item-text" title={f.path}>{f.path}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
