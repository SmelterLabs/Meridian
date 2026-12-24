import type { TaskCommitFailure } from "../../../../shared/contracts/project-chat";
import {
  NOTHING_COMMITTED, commitFailureMessage, commitFailureOutput, commitFailureSentence,
} from "../../../../shared/commit-failure.js";

export { NOTHING_COMMITTED, commitFailureMessage, commitFailureSentence };

/** What the task's row says while its commits are refused. */
export const COMMIT_BLOCKED_LABEL = "Commit blocked";

const STEPS = new Set(["pre-commit", "commit-msg", "left-changed", "checks-changed", "other"]);

/** A refused commit as the Bridge sends it. Anything else is dropped rather than failing the whole read. */
export function isCommitFailure(value: unknown): value is TaskCommitFailure {
  if (typeof value !== "object" || value === null) return false;
  const { at, step, reason, files, output, checks } = value as Record<string, unknown>;
  const { files: changed, stamp } = (checks ?? {}) as Record<string, unknown>;
  return typeof at === "string" && typeof step === "string" && STEPS.has(step) && typeof reason === "string" &&
    typeof files === "number" && (output === undefined || typeof output === "string") &&
    (checks === undefined || (typeof stamp === "string" && Array.isArray(changed) && changed.every((file) => typeof file === "string")));
}

/**
 * The refused-commit warning in the Pull Request card: what refused in plain words, the whole output behind a
 * disclosure, and a button that drafts the same thing for the task. The button only fills the composer; the
 * person sends it. When the commit waits because the task changed the project's checks, the changed files are
 * listed and the person can allow them.
 */
export function CommitBlockedCallout({ failure, onSendToTask, onAllow, allowing = false, disabled = false }: {
  failure: TaskCommitFailure;
  onSendToTask?: ((text: string) => void) | undefined;
  onAllow?: ((stamp: string) => void) | undefined;
  allowing?: boolean;
  disabled?: boolean;
}) {
  const checks = failure.step === "checks-changed" ? failure.checks : undefined;
  return (
    <div className="project-chat-pr-conflict" role="alert" data-testid="pr-commit-blocked">
      <div className="project-chat-pr-conflict-head">
        <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
        <div className="project-chat-pr-conflict-summary">
          <strong>{checks ? "Changed commit checks" : "Commits blocked"}</strong>
          <span>{commitFailureSentence(failure)}{checks ? " They run on this computer with your rights when Meridian commits, so look at them first." : ""}</span>
        </div>
      </div>
      <details className="project-chat-commit-blocked-output" open={checks ? true : undefined}>
        <summary>{checks ? `Changed files (${checks.files.length})` : "What the commit said"}</summary>
        <pre data-testid="pr-commit-blocked-output">{commitFailureOutput(failure)}</pre>
      </details>
      {(onSendToTask || (checks && onAllow)) && (
        <div className="project-chat-pr-actions">
          {checks && onAllow && (
            <button
              type="button"
              className="project-chat-pill-btn"
              data-testid="pr-commit-blocked-allow"
              disabled={disabled || allowing}
              title="Allows these files as they are now and commits. If the task changes them again, Meridian asks again."
              onClick={() => onAllow(checks.stamp)}
            >
              {allowing ? "Allowing…" : "Allow and commit"}
            </button>
          )}
          {onSendToTask && (
          <button
            type="button"
            className="project-chat-pill-btn"
            data-testid="pr-commit-blocked-send"
            title="Puts a ready message in the task's composer. Nothing is sent until you send it."
            onClick={() => onSendToTask(commitFailureMessage(failure))}
          >
            Send to task
          </button>
          )}
        </div>
      )}
    </div>
  );
}
