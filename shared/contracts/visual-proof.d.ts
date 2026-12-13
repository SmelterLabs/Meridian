/** Wire shapes for a task's visual proof (`/project-chat/visual-proof*`). */

/** One screenshot the project's `review:ui` harness wrote. The image itself is read by name. */
export interface TaskVisualProofShot {
  /** File name, e.g. `01-task-review.png`. */
  readonly name: string;
  /** The file name as words, e.g. `Task review`. */
  readonly caption: string;
  readonly bytes: number;
}

/** The latest finished capture kept for a task. */
export interface TaskVisualProofCapture {
  /** The commit the task's copy was on when the capture started. */
  readonly commitSha: string;
  readonly capturedAt: string;
  /** False when the harness could not be run, failed, or wrote no screenshot. */
  readonly ok: boolean;
  /** The task has moved on from `commitSha`. */
  readonly stale: boolean;
  /** One sentence on what went wrong, or on a harness that wrote screenshots and still failed. */
  readonly detail: string | null;
  /** The bounded tail of the harness output. Empty for a clean capture. */
  readonly log: string;
  readonly shots: readonly TaskVisualProofShot[];
}

/**
 * Why nothing is captured for this task by itself:
 * - `no-script`: the task's `package.json` has no `review:ui` script.
 * - `no-ui-files`: the task's changes touch no UI file.
 * - `no-commits`: the task has no committed work to capture, or its copy is gone.
 */
export type TaskVisualProofSkipReason = "no-script" | "no-ui-files" | "no-commits";

export interface TaskVisualProofStatus {
  /** The project has a `review:ui` script and this task's changes touch UI files. */
  readonly eligible: boolean;
  readonly skipReason: TaskVisualProofSkipReason | null;
  /** A capture for this task is running or waiting its turn. */
  readonly capturing: boolean;
  readonly capture: TaskVisualProofCapture | null;
}

export interface TaskVisualProofResponse extends TaskVisualProofStatus {
  readonly ok: true;
}
