import type { TaskAnswer } from "./taskAnswer";

export type Step = NonNullable<TaskAnswer["step"]> | TaskAnswer["alternatives"][number]["step"];

/**
 * The steps the answer card at the top of Details has a button for now. Anything else that could take one of
 * them (a button in a section, the plan's track) is not drawn a second time. In Details it stays in the page,
 * `hidden`, because the card presses the section's own button: its questions and its refusals are its own.
 */
export type CardSteps = ReadonlySet<Step>;

/** Every step that merges: one button is enough for all of them. */
export const MERGE_STEPS: readonly Step[] = ["ship_merge", "merge_now", "merge_anyway", "ship_anyway"];
/** Both start a review. */
export const REVIEW_STEPS: readonly Step[] = ["run_review", "re_review"];
/** The card's own choice for a deadlock sends the open finding, so sending all of them is the same step. */
export const SEND_STEPS: readonly Step[] = ["send_findings", "decide"];

export function onCard(card: CardSteps | undefined, steps: Step | readonly Step[]): boolean {
  return card !== undefined && (typeof steps === "string" ? card.has(steps) : steps.some((step) => card.has(step)));
}
