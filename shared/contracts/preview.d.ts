/** Wire shapes for a task's live web-app preview (`/project-chat/preview/*`). */

/**
 * - `stopped`: nothing is running for this task (never started, stopped, or the server exited).
 * - `starting`: the command is running and nothing is listening yet.
 * - `ready`: the server accepts connections at `url`.
 * - `failed`: the command could not be found or started, exited before listening, or timed out.
 */
export type TaskPreviewState = "stopped" | "starting" | "ready" | "failed";

/** Where the command came from: the project's setting, or a script found in the task's `package.json`. */
export type TaskPreviewCommandSource = "settings" | "package.json";

export interface TaskPreviewStatus {
  readonly state: TaskPreviewState;
  /** Loopback address to open. Set only while `ready`. */
  readonly url: string | null;
  /** The port handed to the command. The server may listen elsewhere; `url` is what answered. */
  readonly port: number | null;
  /** The command as run, with the port filled in. */
  readonly command: string | null;
  readonly commandSource: TaskPreviewCommandSource | null;
  /** ISO time of the last start. */
  readonly startedAt: string | null;
  /** One sentence on why the preview is `failed`, or why a `stopped` one ended on its own. */
  readonly detail: string | null;
  /** The bounded tail of the command's output. */
  readonly log: string;
}

export interface TaskPreviewResponse extends TaskPreviewStatus {
  readonly ok: true;
}
