import { useEffect, useId, useRef, useState } from "react";
import {
  TOOL_IDS,
  getToolSettings,
  saveToolSettings,
  type ToolApprovalMode,
  type ToolId,
  type ToolSettings,
  type ToolSettingsUpdate,
} from "../transport/toolSettings";

const TOOL_NAMES: Record<ToolId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  opencode: "OpenCode",
  muse: "Muse",
};

/** Where a tool's setting reaches. A Claude Code or OpenCode terminal has no no-prompt start here. */
const TOOL_REACH: Record<ToolId, string> = {
  claude: "Chats and tasks. A terminal uses the permission mode Claude Code starts in.",
  codex: "Chats, tasks and terminals.",
  antigravity: "Chats, tasks and terminals.",
  grok: "Chats, tasks and terminals.",
  opencode: "Chats and tasks. A terminal follows OpenCode's own configuration.",
  muse: "Chats, tasks and terminals.",
};

/** `current` with one unsaved change taken back out. */
function revert(current: ToolSettings, update: ToolSettingsUpdate): ToolSettings {
  const approvals = { ...current.approvals };
  for (const [tool, mode] of Object.entries(update.approvals ?? {}) as [ToolId, ToolApprovalMode][]) {
    approvals[tool] = mode === "auto" ? "ask" : "auto";
  }
  return {
    approvals,
    passApiKeys: update.passApiKeys === undefined ? current.passApiKeys : !update.passApiKeys,
    answerCostPrompt: update.answerCostPrompt === undefined ? current.answerCostPrompt : !update.answerCostPrompt,
  };
}

function sentence(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Settings → Permissions: what Meridian decides for the person when it starts an AI tool.
 * Each control saves the moment it changes, and the screen then shows what the Bridge saved: a
 * refused save puts the control back and says so, so the screen never claims a setting that is
 * not in force.
 */
export function PermissionsSection() {
  const [settings, setSettings] = useState<ToolSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  // Changes made while a save is in flight are sent one after another, in the order they were made.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const headingId = useId();

  useEffect(() => {
    const controller = new AbortController();
    getToolSettings(controller.signal)
      .then(setSettings)
      .catch((error) => {
        if (!controller.signal.aborted) setLoadError(sentence(error, "Could not read the settings."));
      });
    return () => controller.abort();
  }, []);

  function change(update: ToolSettingsUpdate, optimistic: ToolSettings, saved: string) {
    setSettings(optimistic);
    setStatus(null);
    setSaving(true);
    queue.current = queue.current.then(async () => {
      try {
        setSettings(await saveToolSettings(update));
        setStatus({ tone: "ok", text: saved });
      } catch (error) {
        // Show what is really saved, not what was clicked: read it again, and failing that put this control back.
        setSettings(await getToolSettings().catch(() => null) ?? ((current) => current && revert(current, update)));
        setStatus({ tone: "error", text: `Not saved: ${sentence(error, "the Bridge could not be reached.")}` });
      } finally {
        setSaving(false);
      }
    });
  }

  if (loadError) {
    return <p className="settings-project-error" role="alert">The permission settings could not be read. {loadError}</p>;
  }
  if (!settings) return <p className="settings-note" role="status">Loading…</p>;

  const setApproval = (tool: ToolId, mode: ToolApprovalMode) => change(
    { approvals: { [tool]: mode } },
    { ...settings, approvals: { ...settings.approvals, [tool]: mode } },
    mode === "auto"
      ? `Saved. ${TOOL_NAMES[tool]} is approved for automatically.`
      : `Saved. ${TOOL_NAMES[tool]} asks you first.`,
  );

  return (
    <div className="settings-permissions">
      <section aria-labelledby={headingId}>
        <h3 className="settings-permissions-heading" id={headingId}>Approval prompts</h3>
        <p className="settings-note">
          An AI tool can ask before it runs a command or changes a file. <strong>Ask me</strong> leaves that to the tool’s
          own rules, and its questions appear in the chat or the terminal. <strong>Approve automatically</strong> answers
          yes for you and, where the tool has one, starts it in its no-prompt mode: it then runs commands and edits files
          on this computer without asking.
        </p>
        <div className="settings-permissions-tools">
          {TOOL_IDS.map((tool) => (
            <label key={tool} className="settings-permissions-tool" data-tool={tool}>
              <span className="settings-permissions-tool-text">
                <span className="settings-switch-label">{TOOL_NAMES[tool]}</span>
                <span className="settings-permissions-reach">{TOOL_REACH[tool]}</span>
              </span>
              <select
                className="settings-project-select"
                aria-label={`Approval prompts for ${TOOL_NAMES[tool]}`}
                value={settings.approvals[tool]}
                onChange={(event) => setApproval(tool, event.currentTarget.value === "auto" ? "auto" : "ask")}
              >
                <option value="ask">Ask me</option>
                <option value="auto">Approve automatically</option>
              </select>
            </label>
          ))}
        </div>
        <p className="settings-note">
          A change applies to the next request in a chat or task, and to terminals and chat sessions started after it.
          One that is already running keeps the mode it was started in until it is restarted.
        </p>
      </section>

      <section>
        <h3 className="settings-permissions-heading">API keys and tokens</h3>
        <label className="settings-switch-row">
          <span className="settings-switch-label">Pass my API keys and tokens to the tools</span>
          <span className="settings-switch">
            <input
              type="checkbox"
              role="switch"
              checked={settings.passApiKeys}
              data-testid="settings-pass-api-keys"
              onChange={(event) => change(
                { passApiKeys: event.currentTarget.checked },
                { ...settings, passApiKeys: event.currentTarget.checked },
                event.currentTarget.checked ? "Saved. Keys and tokens are passed to tools started from now on." : "Saved. Keys and tokens are removed from tools started from now on.",
              )}
            />
            <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
          </span>
        </label>
        <p className="settings-note">
          Off: before it starts a tool, Meridian removes environment variables that look like a key or token, such
          as <code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code> and <code>GITHUB_TOKEN</code>, so each tool uses its own
          sign-in. A command that needs one of them fails inside Meridian although it works in your own terminal.
          On: they are passed through. A tool that finds a key may use it in place of its sign-in, and the provider then
          bills that key.
        </p>
      </section>

      <section>
        <h3 className="settings-permissions-heading">Cost question</h3>
        <label className="settings-switch-row">
          <span className="settings-switch-label">Continue for me when a resumed Claude Code conversation asks about its cost</span>
          <span className="settings-switch">
            <input
              type="checkbox"
              role="switch"
              checked={settings.answerCostPrompt}
              data-testid="settings-answer-cost-prompt"
              onChange={(event) => change(
                { answerCostPrompt: event.currentTarget.checked },
                { ...settings, answerCostPrompt: event.currentTarget.checked },
                event.currentTarget.checked ? "Saved. The cost question is answered for you." : "Saved. The cost question is left for you to answer.",
              )}
            />
            <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
          </span>
        </label>
        <p className="settings-note">
          When you resume a long conversation in a terminal, Claude Code can ask whether to continue at the cost it shows.
          Off: the question stays on screen for you. On: Meridian chooses to continue.
        </p>
      </section>

      <p className={status?.tone === "error" ? "settings-project-error" : "settings-note settings-permissions-status"}
        role={status?.tone === "error" ? "alert" : "status"}>
        {saving ? "Saving…" : status?.text ?? "Changes save as you make them."}
      </p>
    </div>
  );
}
