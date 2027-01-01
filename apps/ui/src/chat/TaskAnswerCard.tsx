import type { ReactNode } from "react";
import type { DraftStartAnswer } from "../../../../shared/draft-start.js";
import type { TaskAnswer } from "./taskAnswer";

/** How one of the card's buttons acts: a press, or a link that opens elsewhere. Neither: the button is not drawn. */
export interface AnswerPress {
  readonly onPress?: (() => void) | undefined;
  readonly href?: string | undefined;
  readonly disabled?: boolean | undefined;
  /** Why it cannot be pressed now. */
  readonly title?: string | undefined;
}

export interface TaskAnswerCardProps {
  readonly answer: TaskAnswer;
  /** How the answer's one step is taken. `null`: the step is named in words and has no button here. */
  readonly primary: AnswerPress | null;
  /** How each alternative is taken, by its step. One with no entry is not offered. */
  readonly alternatives?: Partial<Record<TaskAnswer["alternatives"][number]["step"], AnswerPress>> | undefined;
  /** The words of an action that is running (`Sending…`): shown in place of the answer, with no buttons. */
  readonly busy?: string | null | undefined;
  /** The shared rule's recommendation the answer was worked out from: its reason is the first technical line,
   *  in the rule's own words (commit ids and all), and its facts mark the card for whoever reads the page. */
  readonly rule?: { readonly action: string; readonly source: string; readonly blocked: boolean; readonly severity: string; readonly label: string; readonly reason: string } | null | undefined;
  /** More technical lines, after the answer's own. */
  readonly detail?: readonly string[] | undefined;
  /** What the decision is about, when the step is a choice. */
  readonly evidence?: ReactNode;
  /** What was really checked, when one of the card's buttons merges. */
  readonly facts?: ReactNode;
  /** What the step opened on the card, with buttons of its own: it stands in place of the card's, and of the line that says to press them. */
  readonly form?: ReactNode;
  readonly error?: string | null | undefined;
  /** An arrival from elsewhere has just landed on the card. */
  readonly arrived?: boolean | undefined;
  /** The drafts that wait for this task to merge. One quiet line, so it never crowds the answer. */
  readonly follows?: readonly { readonly title: string; readonly start: DraftStartAnswer }[] | undefined;
}

function Follows({ drafts }: { drafts: NonNullable<TaskAnswerCardProps["follows"]> }) {
  const [first, ...more] = drafts;
  if (!first) return null;
  const who = first.start.who === "meridian" ? "starts by itself" : "waits for you";
  return (
    <p className="task-answer-then" data-testid="task-answer-then" title={drafts.map(({ title, start }) => `${title}: ${start.says}`).join("\n")}>
      <span className="task-answer-then-title">Then: {first.title}</span>
      <span>{`\u00a0· ${more.length ? `and ${more.length} more` : who}`}</span>
    </p>
  );
}

function PressButton({ press, className, testId, step, children }: {
  press: AnswerPress; className: string; testId: string; step?: string | undefined; children: ReactNode;
}) {
  if (press.href) {
    return <a className={className} data-testid={testId} data-step={step} href={press.href} target="_blank" rel="noreferrer">{children}</a>;
  }
  return (
    <button type="button" className={className} data-testid={testId} data-step={step} disabled={press.disabled || !press.onPress}
      title={press.title} onClick={() => press.onPress?.()}>
      {children}
    </button>
  );
}

/**
 * The one answer at the top of a task's Details: what happened, what is needed from the person, and what
 * happens after they press. It holds the only highlighted button in Details. Real second choices follow it,
 * plain, each with what it comes to. The words are the shared rule's (`answerNextStep`); this only draws them.
 */
export function TaskAnswerCard({ answer, primary, alternatives = {}, busy, rule, detail = [], evidence, facts, form, error, arrived, follows = [] }: TaskAnswerCardProps) {
  const same = (line: string) => line.replace(/\s+/g, " ").trim().replace(/[.!?…]$/, "");
  const ruleReason = rule?.reason.trim() ?? "";
  const lines = [...answer.detail, ...detail]
    .filter((line, index, all) => line && all.indexOf(line) === index && same(line) !== same(ruleReason));
  const offered = answer.alternatives.flatMap((choice) => {
    const press = alternatives[choice.step];
    return press && (press.href || press.onPress) ? [{ choice, press }] : [];
  });
  const cls = `task-answer project-chat-details-card${arrived ? " task-answer-arrived" : ""}`;
  if (busy) {
    return (
      <section className={cls} data-testid="task-answer" data-needs-you="false" data-busy="true" aria-label="What this task needs" role="status">
        <p className="task-answer-needed" data-testid="task-answer-needed">Nothing needed from you.</p>
        <p className="task-answer-happened" data-testid="task-answer-happened">{busy}</p>
      </section>
    );
  }
  return (
    <section className={cls} data-testid="task-answer" data-needs-you={answer.needsYou ? "true" : "false"} data-step={answer.step ?? undefined}
      data-action={rule?.action} data-source={rule?.source} data-blocked={rule?.blocked ? "true" : undefined} data-severity={rule?.severity}
      data-label={rule?.label} aria-label="What this task needs">
      <div role="status">
        {/* A task that needs nothing says so first; one that needs the person says what happened first. */}
        {!answer.needsYou && <p className="task-answer-needed" data-testid="task-answer-needed">{answer.needed}</p>}
        <p className="task-answer-happened" data-testid="task-answer-happened">{answer.happened}</p>
        {answer.needsYou && answer.needed && !form && <p className="task-answer-needed" data-testid="task-answer-needed">{answer.needed}</p>}
        {answer.after && <p className="task-answer-after" data-testid="task-answer-after">{answer.after}</p>}
      </div>
      <Follows drafts={follows} />
      {evidence}
      {facts}
      {form}
      {!form && ((answer.needsYou && answer.label && primary) || offered.length > 0) && (
        <div className="task-answer-actions">
          {answer.needsYou && answer.label && primary && (
            <PressButton press={primary} className="project-chat-pill-btn project-chat-pr-primary task-answer-primary" testId="task-answer-primary" step={answer.step ?? undefined}>
              {answer.label}
            </PressButton>
          )}
          {offered.map(({ choice, press }) => (
            <span key={choice.step} className="task-answer-alt">
              <PressButton press={press} className="project-chat-pill-btn task-answer-alt-btn" testId="task-answer-alt" step={choice.step}>{choice.label}</PressButton>
              {choice.consequence && <span className="task-answer-consequence">{choice.consequence}</span>}
            </span>
          ))}
        </div>
      )}
      {error && <p className="task-answer-error" role="alert">{error}</p>}
      {(lines.length > 0 || ruleReason) && (
        <details className="task-answer-detail" data-testid="task-answer-detail">
          <summary>Technical detail</summary>
          {ruleReason && <p data-testid="task-answer-rule">{ruleReason}</p>}
          {lines.map((line) => <p key={line}>{line}</p>)}
        </details>
      )}
    </section>
  );
}
