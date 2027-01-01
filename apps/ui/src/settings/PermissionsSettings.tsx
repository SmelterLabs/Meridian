import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { startVisiblePoll } from "../mc/visiblePoll";
import { getBrowserSessions, revokeBrowserSessions, type BrowserSession } from "../transport/browserSessions";
import {
  TOOL_IDS,
  getSignInCode,
  getToolSettings,
  saveToolSettings,
  type ToolApprovalMode,
  type ToolId,
  type ToolSettings,
  type ToolSettingsUpdate,
} from "../transport/toolSettings";
import { isDocumentVisible, onVisibilityChange } from "../visibility";
import { timeAgo } from "../wording";

const TOOL_NAMES: Record<ToolId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  opencode: "OpenCode",
  muse: "Muse",
};

/** Where a tool's setting reaches. A Claude Code terminal has no no-prompt start here. */
const TOOL_REACH: Record<ToolId, string> = {
  claude: "Chats and tasks. A terminal uses the permission mode Claude Code starts in.",
  codex: "Chats, tasks and terminals.",
  antigravity: "Chats, tasks and terminals.",
  grok: "Chats, tasks and terminals.",
  opencode: "Chats, tasks and terminals.",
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
  };
}

function sentence(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function SignInCode() {
  const [shown, setShown] = useState<{ code: string } | { error: string } | null>(null);
  const show = () => void getSignInCode().then((code) => setShown({ code }), (error: unknown) => setShown({ error: sentence(error, "The code could not be read.") }));
  return (
    <div className="settings-sign-in">
      {shown && "code" in shown && (
        <p role="status"><code className="settings-sign-in-code" data-testid="settings-sign-in-code">{shown.code}</code> works once. Show a new one for each browser.</p>
      )}
      {shown && "error" in shown && <p className="settings-project-error" role="alert">{shown.error}</p>}
      <button type="button" className="settings-project-button" data-testid="settings-sign-in-show" onClick={show}>
        {shown && "code" in shown ? "Show the current code" : "Show code"}
      </button>
    </div>
  );
}

/** A device that signs in with a code shown here appears in the list this soon. */
const DEVICES_POLL_MS = 15_000;

/** The browsers and phones that are signed in, each with the button that signs it out. */
function SignedInDevices() {
  const [devices, setDevices] = useState<readonly BrowserSession[] | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const { confirm, dialog } = useConfirmDialog();
  const headingId = useId();
  /** Counts what was asked, so that a list read before a sign-out cannot bring the device back. */
  const asked = useRef(0);
  const signingOut = useRef(false);

  const show = useCallback((next: readonly BrowserSession[]) => {
    setDevices(next);
    setNow(Date.now());
    setUnread(null);
  }, []);
  const read = useCallback(async () => {
    if (signingOut.current) return;
    const mine = ++asked.current;
    try {
      const next = await getBrowserSessions();
      if (mine === asked.current) show(next);
    } catch (error) {
      if (mine === asked.current) setUnread(sentence(error, "the Bridge could not be reached."));
    }
  }, [show]);
  useEffect(() => {
    const stop = startVisiblePoll({ tick: () => void read(), isVisible: isDocumentVisible, onVisibilityChange, pollMs: DEVICES_POLL_MS });
    return () => { asked.current++; stop(); };
  }, [read]);

  async function signOut(target: BrowserSession | "others") {
    const self = target !== "others" && target.current;
    if (self && !await confirm({
      title: "Sign out this browser?",
      detail: "To sign in again you need a one-time code, from another signed-in browser or from the computer Meridian runs on.",
      confirmLabel: "Sign out",
    })) return;
    asked.current++;
    signingOut.current = true;
    setBusy(true);
    setFailed(null);
    try {
      const left = await revokeBrowserSessions(target === "others" ? { allOther: true } : { id: target.id });
      // The page starts again at the sign-in screen, with nothing of this session left on it.
      if (self) window.location.reload();
      else show(left);
    } catch (error) {
      setFailed(sentence(error, "The device could not be signed out."));
      // It may be signed out all the same, with only the saving of it refused.
      signingOut.current = false;
      void read();
    } finally {
      signingOut.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={headingId}>
      <h3 className="settings-permissions-heading" id={headingId}>Signed-in devices</h3>
      <p className="settings-note">
        Every browser and phone that can use Meridian. One that you sign out is cut off at once and needs a new code to come back.
      </p>
      {devices === null && !unread && <p className="settings-note" role="status">Loading…</p>}
      {devices && devices.length > 0 && (
        <ul className="settings-devices">
          {devices.map((device) => (
            <li key={device.id} className="settings-permissions-tool" data-testid="settings-device">
              <span className="settings-permissions-tool-text">
                <span className="settings-switch-label">
                  {device.label}
                  {device.current && <span className="settings-device-current">This browser</span>}
                </span>
                <time className="settings-permissions-reach" dateTime={device.lastSeenAt} title={new Date(device.lastSeenAt).toLocaleString()}>
                  Last active {timeAgo(Date.parse(device.lastSeenAt), now)}
                </time>
              </span>
              <button type="button" className="settings-project-button" disabled={busy}
                aria-label={`Sign out ${device.label}${device.current ? ", this browser" : ""}`} onClick={() => void signOut(device)}>
                Sign out
              </button>
            </li>
          ))}
        </ul>
      )}
      {devices === null && unread && <p className="settings-project-error" role="alert">The signed-in devices could not be read: {unread}</p>}
      {failed && <p className="settings-project-error" role="alert">{failed}</p>}
      {devices?.some((device) => !device.current) && (
        <button type="button" className="settings-project-button" data-testid="settings-devices-sign-out-others"
          disabled={busy} onClick={() => void signOut("others")}>
          Sign out all other devices
        </button>
      )}
      {dialog}
    </section>
  );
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
          <strong>Ask me</strong>: in a chat or task the tool asks before every command, every file edit and any access
          outside the project, whatever its own settings or the project’s files say. In a terminal its own screen asks, by
          its own rules. <strong>Approve automatically</strong> answers yes for you: the tool then runs commands and edits
          files on this computer without asking.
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
        <h3 className="settings-permissions-heading">Browsers and phones</h3>
        <p className="settings-note">
          A browser or phone that opens Meridian for the first time asks for a one-time code. This browser is signed in and can show it.
        </p>
        <SignInCode />
      </section>

      <SignedInDevices />

      <p className={status?.tone === "error" ? "settings-project-error" : "settings-note settings-permissions-status"}
        role={status?.tone === "error" ? "alert" : "status"}>
        {saving ? "Saving…" : status?.text ?? "Changes save as you make them."}
      </p>
    </div>
  );
}
