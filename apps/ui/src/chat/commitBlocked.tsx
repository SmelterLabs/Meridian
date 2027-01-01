import { useState } from "react";
import type { TaskCommitFailure } from "../../../../shared/contracts/project-chat";
import {
  ALLOW_COMMIT_LABEL, COMMIT_HOLD_HEADING, COMMIT_HOLD_LABEL, NOTHING_COMMITTED, commitChecksUndoMessage, commitFailureOutput, commitFailureSentence,
  isCommitHold, nothingCommitted, planCommitRefusedSentence, planCommitWaitSentence, type PlanCommitWait,
} from "../../../../shared/commit-failure.js";
import { onCard, type CardSteps } from "./cardSteps";
import { SEND_TO_TASK_LABEL } from "../../../../shared/review-recommendation.js";
import { COMMIT_FIXING_LABEL } from "./commitRefusal";

export { COMMIT_HOLD_LABEL, NOTHING_COMMITTED, commitFailureSentence, isCommitHold, nothingCommitted };

/** What the task's row says while its commits are refused. */
export const COMMIT_BLOCKED_LABEL = "Commit blocked";

const STEPS = new Set(["pre-commit", "commit-msg", "left-changed", "checks-changed", "other"]);
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** A commit that was not made, as the Bridge sends it. Anything else is dropped rather than failing the whole read. */
export function isCommitFailure(value: unknown): value is TaskCommitFailure {
  if (typeof value !== "object" || value === null) return false;
  const { at, step, reason, files, output, checks, fault, automatic } = value as Record<string, unknown>;
  const { files: changed, lines, stamp } = (checks ?? {}) as Record<string, unknown>;
  return typeof at === "string" && typeof step === "string" && STEPS.has(step) && typeof reason === "string" &&
    typeof files === "number" && (output === undefined || typeof output === "string") &&
    (fault === undefined || (typeof fault === "object" && fault !== null && typeof (fault as { kind?: unknown }).kind === "string")) &&
    (automatic === undefined || automatic === true) &&
    (checks === undefined || (typeof stamp === "string" && texts(changed) && (lines === undefined || texts(lines))));
}

/** One changed script of a commit that waits: the check that leads to it, and what the task changed in it,
 *  read when the person opens it. */
function HeldFile({ file, line, onShowDiff }: { file: string; line: string; onShowDiff?: ((file: string) => Promise<string>) | undefined }) {
  const [diff, setDiff] = useState<{ text: string; failed?: boolean } | null>(null);
  return (
    <li className="project-chat-commit-hold-file">
      <code data-testid="pr-commit-hold-trail">{line}</code>
      {onShowDiff && (
        <details className="project-chat-commit-blocked-output">
          <summary
            onClick={() => {
              // A read that failed is tried again; one that worked is what this version of the file is.
              if (diff && !diff.failed) return;
              setDiff({ text: "Reading…" });
              onShowDiff(file).then((text) => setDiff({ text }), (error: unknown) => setDiff({ text: error instanceof Error ? error.message : "Couldn’t read the changes.", failed: true }));
            }}
          >
            See what changed in {file.split("/").pop()}
          </summary>
          <pre data-testid="pr-commit-hold-diff" data-failed={diff?.failed ? "true" : undefined}>{diff?.text ?? ""}</pre>
        </details>
      )}
    </li>
  );
}

/**
 * A commit that was not made, in the Pull Request card. It is one of two things, and they must not look alike.
 *
 * A refusal: a check of the project said no. Red, "Commits blocked", what the check wrote behind a disclosure,
 * and Send to task, which sends the same thing to the task in one press. While the task or automation is already
 * on it (`fixing`), the same facts in a quiet card with nothing to press.
 *
 * A hold (`isCommitHold`): the task changed a script that runs with the person's rights at a commit, and Meridian
 * asks first. Nothing failed, so it is a question, in amber: each changed file after the check that leads to it,
 * what changed in it, and Allow and commit as the main button. Allowing is the person's alone; the other button
 * drafts a request to the task to undo the changes.
 */
export function CommitBlockedCallout({ failure, onUndo, onSend, sending = null, fixing = false, onAllow, onShowDiff, allowing = false, disabled = false, step = true, plan = null, card }: {
  failure: TaskCommitFailure;
  /** Puts a message in the task's composer that asks it to undo a change the person did not ask for. */
  onUndo?: ((text: string) => void) | undefined;
  /** Sends the refusal to the task. */
  onSend?: (() => void) | undefined;
  /** The words while it is being sent. */
  sending?: string | null;
  fixing?: boolean;
  onAllow?: ((stamp: string) => void) | undefined;
  /** Reads what the task changed in one of the listed files, as `stamp` has them. */
  onShowDiff?: ((file: string, stamp: string) => Promise<string>) | undefined;
  allowing?: boolean;
  disabled?: boolean;
  /** Settling this is the task's next step: its main button is marked for the answer card and the phone's bar to press. */
  step?: boolean;
  /** The plan step the question or the refusal is about, when it is what the task's plan waits for. */
  plan?: PlanCommitWait | null | undefined;
  /** What the answer card has a button for: not drawn here again. */
  card?: CardSteps | undefined;
}) {
  if (isCommitHold(failure)) {
    // The task list's own entry says a commit waits before the files are read: the question is shown at once,
    // and the files and the buttons that act on them when they are known. It is never shown as a refusal.
    const checks = failure.checks ?? { files: [], stamp: "" };
    const known = failure.checks !== undefined;
    // A record saved before the lines were kept has them in its output, one for each file.
    const written = commitFailureOutput(failure).split("\n");
    const lines = checks.lines ?? (written.length === checks.files.length ? written : checks.files);
    return (
      <div className="project-chat-pr-conflict project-chat-pr-ask" role="group" aria-label={COMMIT_HOLD_HEADING} data-testid="pr-commit-hold">
        <div className="project-chat-pr-conflict-head">
          <span className="project-chat-conflict-badge" aria-hidden="true">?</span>
          <div className="project-chat-pr-conflict-summary">
            <strong>{COMMIT_HOLD_HEADING}</strong>
            <span>{commitFailureSentence(failure)}</span>
            {plan && <span data-testid="pr-commit-hold-plan">{planCommitWaitSentence(plan)}</span>}
          </div>
        </div>
        {/* Keyed by the stamp too: when the task changes a listed file again, what was read of it before is
            thrown away with the row, so Allow never stands beside an older version's changes. */}
        <ul className="project-chat-commit-hold-files">
          {checks.files.map((file, index) => (
            <HeldFile
              key={`${checks.stamp}:${file}`}
              file={file}
              line={lines[index] ?? file}
              onShowDiff={file.startsWith("Git's hooks") || !onShowDiff ? undefined : (name) => onShowDiff(name, checks.stamp)}
            />
          ))}
        </ul>
        {known && (onUndo || onAllow) && (
          <div className="project-chat-pr-actions">
            {onAllow && (
              <button
                type="button"
                className="project-chat-pill-btn"
                data-recommended={step ? "true" : undefined}
                data-testid="pr-commit-hold-allow"
                hidden={onCard(card, "allow_commit")}
                disabled={disabled || allowing}
                title="Allows these files as they are now and commits. If the task changes them again, Meridian asks again."
                onClick={() => onAllow(checks.stamp)}
              >
                {allowing ? "Allowing…" : ALLOW_COMMIT_LABEL}
              </button>
            )}
            {onUndo && (
              <button
                type="button"
                className="project-chat-pill-btn"
                data-testid="pr-commit-hold-undo"
                hidden={onCard(card, "undo_commit_change")}
                title="For changes you did not ask for. Puts a message in the task's composer that asks it to put these files back. Nothing is sent until you send it."
                onClick={() => onUndo(commitChecksUndoMessage(failure))}
              >
                Ask the task to undo it
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="project-chat-pr-conflict" role={fixing ? "status" : "alert"} data-testid="pr-commit-blocked" data-fixing={fixing ? "true" : undefined}>
      <div className="project-chat-pr-conflict-head">
        <span className="project-chat-conflict-badge" aria-hidden="true">{fixing ? "…" : "!"}</span>
        <div className="project-chat-pr-conflict-summary">
          <strong>{fixing ? COMMIT_FIXING_LABEL : "Commits blocked"}</strong>
          <span>{commitFailureSentence(failure)}</span>
          {plan && !fixing && <span data-testid="pr-commit-blocked-plan">{planCommitRefusedSentence(plan)}</span>}
        </div>
      </div>
      <details className="project-chat-commit-blocked-output">
        <summary>What the commit said</summary>
        <pre data-testid="pr-commit-blocked-output">{commitFailureOutput(failure)}</pre>
      </details>
      {onSend && !fixing && (
        <div className="project-chat-pr-actions">
          <button
            type="button"
            className="project-chat-pill-btn"
            data-testid="pr-commit-blocked-send"
            hidden={onCard(card, "commit_refused")}
            data-recommended={step ? "true" : undefined}
            disabled={disabled || sending !== null}
            title="Sends what the check said to the task, so it can fix the cause. A message you are writing stays as it is."
            onClick={onSend}
          >
            {sending ?? SEND_TO_TASK_LABEL}
          </button>
        </div>
      )}
    </div>
  );
}
