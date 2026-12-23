import type { AutomationOverrides, AutomationPatch } from "./automation.js";
import type { TaskReviewLane } from "./review.js";

export type ProjectCli = "claude" | "codex" | "antigravity" | "grok" | "opencode" | "muse";

export interface ProjectLaunchDefaults {
  cli?: ProjectCli;
  /** Full provider:model id, as returned by Project Chat. Implies cli when omitted. */
  model?: string;
  effort?: string;
}

/** GET and PATCH /projects/settings?project=<registry key> return only saved overrides. */
export interface ProjectSettings {
  reviewInstructions?: { mode: "append" | "override"; text: string };
  reviewLane?: "auto" | TaskReviewLane;
  task?: ProjectLaunchDefaults;
  projectChat?: ProjectLaunchDefaults;
  /** Provider to public account id. Never a credential or home path. */
  accounts?: Record<string, string>;
  baseBranch?: string;
  gateCommand?: string;
  previewCommand?: string;
  terminalShell?: "cmd" | "powershell" | "pwsh" | "bash" | "wsl";
  /** This project's overrides of the install's automation settings. A missing key inherits. */
  automation?: AutomationOverrides;
}

type Resettable<T> = { [K in keyof T]?: T[K] | null };
/** Missing keys stay unchanged. Null restores inheritance. Instructions are replaced together. */
export type ProjectSettingsPatch = Resettable<Omit<ProjectSettings, "task" | "projectChat" | "accounts" | "automation">> & {
  automation?: AutomationPatch | null;
  task?: Resettable<ProjectLaunchDefaults> | null;
  projectChat?: Resettable<ProjectLaunchDefaults> | null;
  accounts?: Record<string, string | null> | null;
};
