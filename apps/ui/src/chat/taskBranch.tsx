import type { TaskOffBranch, TaskOutsideMerge } from "../../../../shared/contracts/project-chat";
import {
  OFF_BRANCH_FIX, OFF_BRANCH_LABEL, RETURN_TO_BRANCH_LABEL, offBranchSentence, outsideMergeSentence,
} from "../../../../shared/task-branch.js";
import { onCard, type CardSteps } from "./cardSteps";

export { OFF_BRANCH_FIX, OFF_BRANCH_LABEL, RETURN_TO_BRANCH_LABEL, offBranchSentence, outsideMergeSentence };

/** Why the pull request and review buttons are off while the copy is somewhere else. */
export const OFF_BRANCH_DISABLED = "The task’s copy is not on its branch. Return it to the task branch first.";

/**
 * The warning in the Pull Request card for a copy that is on another branch or on none: where it is, by
 * name, and a button that puts it back. The button is the person's to press; nothing switches by itself.
 */
export function OffBranchCallout({ branch, offBranch, busy, error, disabled, step = true, card, onReturn }: {
  branch: string;
  offBranch: TaskOffBranch;
  busy?: boolean;
  /** The Bridge's refusal, as it said it. */
  error?: string | null;
  disabled?: boolean;
  /** Going back is the task's next step: the button is marked for the answer card and the phone's bar to press. */
  step?: boolean;
  /** What the answer card has a button for: not drawn here again. */
  card?: CardSteps | undefined;
  onReturn?: (() => void) | undefined;
}) {
  return (
    <div className="project-chat-pr-conflict" role="alert" data-testid="pr-off-branch">
      <div className="project-chat-pr-conflict-head">
        <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
        <div className="project-chat-pr-conflict-summary">
          <span>{offBranchSentence(branch, offBranch.on)}</span>
          <span className="project-chat-pr-behind">{OFF_BRANCH_FIX}</span>
        </div>
      </div>
      {error && <p className="project-chat-sessions-error" role="alert" data-testid="pr-off-branch-error">{error}</p>}
      {onReturn && (
        <div className="project-chat-pr-actions">
          <button
            type="button"
            className="project-chat-pill-btn"
            data-testid="pr-return-branch-btn"
            hidden={onCard(card, "check_work")}
            data-recommended={step ? "true" : undefined}
            disabled={disabled || busy}
            title={`Check out ${branch} in the task’s copy. Refused when that would lose uncommitted changes or commits.`}
            onClick={onReturn}
          >
            {busy ? "Returning…" : RETURN_TO_BRANCH_LABEL}
          </button>
        </div>
      )}
    </div>
  );
}

/** How many of the left-out commits are listed before the rest are counted. */
const MAX_LISTED = 8;

/** The warning for a pull request that merged outside Meridian without every commit on the task's branch. */
export function OutsideMergeCallout({ gap }: { gap: TaskOutsideMerge }) {
  const more = gap.missingCount - Math.min(gap.missing.length, MAX_LISTED);
  return (
    <div className="project-chat-pr-conflict" role="alert" data-testid="pr-outside-merge">
      <div className="project-chat-pr-conflict-head">
        <span className="project-chat-conflict-badge" aria-hidden="true">!</span>
        <div className="project-chat-pr-conflict-summary">
          <span>{outsideMergeSentence(gap)}</span>
          <span className="project-chat-pr-behind">
            Open a new pull request for what is left, or close the task if it is not needed.
          </span>
        </div>
      </div>
      {gap.missing.length > 0 && (
        <ul className="project-chat-pr-file-list" aria-label="Commits not in the merged pull request">
          {gap.missing.slice(0, MAX_LISTED).map((commit) => (
            <li key={commit.sha} className="project-chat-pr-file-pill" title={commit.subject}>
              <code>{commit.sha.slice(0, 7)}</code> {commit.subject}
            </li>
          ))}
          {more > 0 && <li className="project-chat-pr-file-more">+{more} more</li>}
        </ul>
      )}
      <div className="project-chat-pr-actions">
        <a className="project-chat-pill-btn" href={gap.url} target="_blank" rel="noreferrer">View PR #{gap.number}</a>
      </div>
    </div>
  );
}
