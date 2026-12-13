/** Wire shapes for a task's visual proof (`/project-chat/visual-proof*`). */

/** One screenshot the task's session saved to its drop folder. The image itself is read by name. */
export interface TaskVisualProofShot {
  /** File name, e.g. `01-sidebar-hover.png`. */
  readonly name: string;
  /** The file name as words, e.g. `Sidebar hover`. */
  readonly caption: string;
  readonly bytes: number;
}

/** The latest screenshots kept for a task. Always at least one. */
export interface TaskVisualProofCapture {
  /** The commit the task's copy was on when the screenshots were taken in. */
  readonly commitSha: string;
  readonly capturedAt: string;
  /** The task has moved on from `commitSha`. */
  readonly stale: boolean;
  readonly shots: readonly TaskVisualProofShot[];
}

export interface TaskVisualProofStatus {
  /** Null when the task's session has saved no screenshots. */
  readonly capture: TaskVisualProofCapture | null;
}

export interface TaskVisualProofResponse extends TaskVisualProofStatus {
  readonly ok: true;
}
