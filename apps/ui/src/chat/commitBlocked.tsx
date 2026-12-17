import type { TaskCommitFailure } from "../../../../shared/contracts/project-chat";
import {
  NOTHING_COMMITTED, commitFailureMessage, commitFailureOutput, commitFailureSentence,
} from "../../../../shared/commit-failure.js";

export { NOTHING_COMMITTED, commitFailureMessage, commitFailureSentence };

/** What the task's row says while its commits are refused. */
export const COMMIT_BLOCKED_LABEL = "Commit blocked";

const STEPS = new Set(["pre-commit", "commit-msg", "left-changed", "other"]);

/** A refused commit as the Bridge sends it. Anything else is dropped rather than failing the whole read. */
export function isCommitFailure(value: unknown): value is TaskCommitFailure {
  if (typeof value !== "object" || value === null) return false;
  const { at, step, reason, files, output } = value as Record<string, unknown>;
  return typeof at === "string" && typeof step === "string" && STEPS.has(step) && typeof reason === "string" &&
    typeof files === "number" && (output === undefined || typeof output === "string");
}

/**
 * The refused-commit warning in the Pull Request card: what refused in plain words, the whole output behind a
 * disclosure, and a button that drafts the same thing for the task. The button only fills the composer; the
 * person sends it.
 */
export function CommitBlockedCallout({ failure, onSendToTask }: {
  failure: TaskCommitFailure;
  onSendToTask?: ((text: string) => void) | undefined;
}) {
  return (
    <div className="project-chat-pr-conflict" role="alert" data-testid="pr-commit-blocked">
      <div className="project-chat-pr-conflict-head">
        <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
        <div className="project-chat-pr-conflict-summary">
          <strong>Commits blocked</strong>
          <span>{commitFailureSentence(failure)}</span>
        </div>
      </div>
      <details className="project-chat-commit-blocked-output">
        <summary>What the commit said</summary>
        <pre data-testid="pr-commit-blocked-output">{commitFailureOutput(failure)}</pre>
      </details>
      {onSendToTask && (
        <div className="project-chat-pr-actions">
          <button
            type="button"
            className="project-chat-pill-btn"
            data-testid="pr-commit-blocked-send"
            title="Puts a ready message in the task's composer. Nothing is sent until you send it."
            onClick={() => onSendToTask(commitFailureMessage(failure))}
          >
            Send to task
          </button>
        </div>
      )}
    </div>
  );
}
