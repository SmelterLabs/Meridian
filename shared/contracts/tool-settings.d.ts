/** The AI tools a setting can be chosen for. */
export type ToolId = "claude" | "codex" | "antigravity" | "grok" | "opencode" | "muse";

/**
 * `ask`: the tool asks before it acts, by its own rules. `auto`: Meridian approves for the person
 * and, where the tool has one, starts it in its no-prompt mode.
 */
export type ToolApprovalMode = "ask" | "auto";

/** `GET /tools/settings`, and the answer to `PUT /tools/settings`. */
export interface ToolSettings {
  /** Approval prompts, per tool. */
  readonly approvals: Readonly<Record<ToolId, ToolApprovalMode>>;
  /** Pass API keys and tokens found in the environment on to the tools. Off: they are removed. */
  readonly passApiKeys: boolean;
  /** Answer "continue" for the person when a resumed conversation asks about its cost. */
  readonly answerCostPrompt: boolean;
}

/** `PUT /tools/settings`: any part; what is left out keeps its saved value. */
export interface ToolSettingsUpdate {
  readonly approvals?: Partial<Record<ToolId, ToolApprovalMode>>;
  readonly passApiKeys?: boolean;
  readonly answerCostPrompt?: boolean;
}
