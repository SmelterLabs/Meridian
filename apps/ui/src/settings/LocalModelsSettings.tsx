import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  LocalEndpoint,
  LocalEndpointInput,
  LocalModelCommand,
  LocalModelCommands,
  LocalRuntime,
} from "../../../../shared/contracts/local-models";
import { useConfirmDialog } from "../components/ConfirmDialog";
import {
  changeLocalModel,
  loadLocalModels,
  progressText,
  publishLocalModelSettings,
  publishLocalModels,
  useLocalModels,
} from "../models/localModels";
import {
  LocalModelsError,
  fetchLocalModelCommands,
  saveLocalEndpoints,
  saveLocalModelCommand,
  saveLocalModelSettings,
} from "../transport/localModels";
import { LocalModelCommandEditor, draftFor } from "./LocalModelCommandEditor";
import "./localModelsSettings.css";

/**
 * Settings → Local models: the model servers found on this computer and the
 * ones the user added, what each has in memory, and the one switch that
 * decides whether picking a model unloads the others.
 */

/** The published default address of each supported runtime, as a one-click start for the form. */
export const LOCAL_RUNTIME_PRESETS: readonly { readonly name: string; readonly baseUrl: string }[] = [
  { name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { name: "vLLM", baseUrl: "http://127.0.0.1:8000/v1" },
];

const KIND_LABELS: Record<string, string> = {
  ollama: "Ollama", lmstudio: "LM Studio", llamacpp: "llama.cpp", generic: "OpenAI-compatible",
};

const STATUS_LABELS: Record<LocalRuntime["status"], string> = {
  running: "Running",
  not_running: "Not running",
  unreachable: "Not answering",
  needs_key: "Needs an API key",
  unrecognized: "Not a model server",
  blocked: "Address not allowed",
};

interface Draft {
  /** The saved endpoint being edited, or null for a new one. */
  readonly id: string | null;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
}

const EMPTY_DRAFT: Draft = { id: null, name: "", baseUrl: "", apiKeyEnv: "" };

function toInput(endpoint: LocalEndpoint): LocalEndpointInput {
  return { id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl, apiKeyEnv: endpoint.apiKeyEnv };
}

function contextLabel(tokens: number | null): string | null {
  if (tokens === null) return null;
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K context` : `${tokens} context`;
}

export function LocalModelsSection() {
  const local = useLocalModels();
  const { confirm, dialog } = useConfirmDialog();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  /** Why this browser may not change the servers, once the Bridge has said so: it is on another device. */
  const [readOnly, setReadOnly] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ serverId: string; message: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // What a server holds changes outside this page: read it again each time the section is opened.
  useEffect(() => { void loadLocalModels({ refresh: true }); }, []);

  /** The command editor that is open: a server and a model, or a new model on that server. */
  const [editing, setEditing] = useState<{ serverId: string; model: string | null } | null>(null);
  /** The saved start/stop commands, and whether this browser may change them: read each time the editor is
   *  opened, and null until they are here. The form is shown only then, so it never stands blank over
   *  commands that exist, where Save would put the blank in their place. */
  const [commands, setCommands] = useState<LocalModelCommands | null>(null);
  const [commandsError, setCommandsError] = useState<string | null>(null);
  const commandsRead = useRef(0);
  async function openCommands(target: { serverId: string; model: string | null }) {
    const read = ++commandsRead.current;
    setEditing(target);
    setCommands(null);
    setCommandsError(null);
    try {
      const next = await fetchLocalModelCommands();
      if (read === commandsRead.current) setCommands(next);
    } catch (error) {
      if (read === commandsRead.current) setCommandsError(error instanceof Error && error.message ? error.message : "no reason was given.");
    }
  }
  const savedCommand = (serverId: string, model: string): LocalModelCommand | null =>
    commands?.commands.find((entry) => entry.endpointId === serverId && entry.model === model) ?? null;

  async function writeCommand(serverId: string, model: string, command: Omit<LocalModelCommand, "endpointId" | "model"> | null): Promise<string | null> {
    if (editing?.model === null && savedCommand(serverId, model)) {
      return `${model} already has commands on this server. Open them with its Commands button to change them.`;
    }
    try {
      await saveLocalModelCommand({ endpointId: serverId, model, command });
      setEditing(null);
      void loadLocalModels({ refresh: true });
      return null;
    } catch (error) {
      return error instanceof Error && error.message ? error.message : "The commands could not be saved.";
    }
  }

  const snapshot = local.snapshot;
  const endpoints = snapshot?.endpoints ?? [];
  // A default port with nothing on it is not a server; a saved endpoint is always shown, whatever answers.
  // A default port with nothing on it is not a server, unless commands are saved for it: then it is one that is off.
  const servers = (snapshot?.runtimes ?? []).filter((runtime) => runtime.source === "endpoint" || runtime.status !== "not_running" ||
    runtime.models.some((model) => model.managed !== undefined));
  /** Commands are for a server on this computer that cannot change its model through its API. */
  const takesCommands = (server: LocalRuntime): boolean => server.loopback && !(server.status === "running" && server.capabilities.canLoad);

  async function saveEndpoints(next: readonly LocalEndpointInput[]): Promise<boolean> {
    setSaving(true);
    setFormError(null);
    try {
      publishLocalModels(await saveLocalEndpoints(next));
      return true;
    } catch (error) {
      if (error instanceof LocalModelsError && error.code === "endpoints_local_only") {
        // No other answer will come on this device: the form and its buttons make way for the reason.
        setDraft(null);
        setReadOnly(error.message);
        return false;
      }
      setFormError(error instanceof Error && error.message ? error.message : "The server could not be saved.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const row: LocalEndpointInput = {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name.trim(),
      baseUrl: draft.baseUrl.trim(),
      apiKeyEnv: draft.apiKeyEnv.trim() || null,
    };
    // The whole list is saved: the edited row in its place, a new row at the end.
    const next = draft.id
      ? endpoints.map((endpoint) => endpoint.id === draft.id ? row : toInput(endpoint))
      : [...endpoints.map(toInput), row];
    if (await saveEndpoints(next)) setDraft(null);
  }

  async function remove(endpoint: LocalEndpoint) {
    const yes = await confirm({
      title: `Remove ${endpoint.name}?`,
      detail: "Meridian forgets this server and its models. Nothing on the server itself is changed.",
      path: endpoint.baseUrl,
      confirmLabel: "Remove",
      tone: "danger",
    });
    if (yes) await saveEndpoints(endpoints.filter((row) => row.id !== endpoint.id).map(toInput));
  }

  async function unload(server: LocalRuntime, model: string) {
    setBusy(`${server.id}/${model}`);
    setNotice(null);
    const result = await changeLocalModel(server.id, model, {
      unload: true,
      alwaysConfirm: true,
      confirm: (plan) => confirm({
        title: `Unload ${model}?`,
        detail: plan.activeTurns.length
          ? `${server.name} will take ${model} out of memory. This stops what is running on it:`
          : `${server.name} will take ${model} out of memory. The next message to it loads it again.`,
        ...(plan.activeTurns.length ? { path: plan.activeTurns.map((turn) => turn.label).join("\n") } : {}),
        confirmLabel: "Unload",
        tone: plan.activeTurns.length ? "danger" : "default",
      }),
    });
    setBusy(null);
    if (result.outcome === "refused") setNotice({ serverId: server.id, message: result.message });
  }

  async function setOneModel(oneModelPerServer: boolean) {
    const previous = local.settings;
    publishLocalModelSettings({ oneModelPerServer });
    try {
      publishLocalModelSettings(await saveLocalModelSettings({ oneModelPerServer }));
    } catch (error) {
      publishLocalModelSettings(previous);
      setFormError(error instanceof Error && error.message ? error.message : "The setting could not be saved.");
    }
  }

  return (
    <div className="settings-local" data-testid="settings-local-models">
      <p className="settings-note">
        Models served on this computer can run OpenCode chats, tasks and terminals. Meridian looks for Ollama, LM Studio,
        llama.cpp and vLLM on their usual ports, and for any server you add here.
      </p>

      <div className="settings-local-toolbar">
        <button type="button" className="settings-project-button" data-testid="local-rescan" disabled={local.loading}
          onClick={() => void loadLocalModels({ refresh: true })}>
          {local.loading ? "Looking…" : "Rescan"}
        </button>
        {!readOnly && (
          <button type="button" className="settings-project-button" data-testid="local-add" disabled={draft !== null}
            onClick={() => { setFormError(null); setDraft(EMPTY_DRAFT); }}>
            Add endpoint
          </button>
        )}
      </div>

      {readOnly && (
        <p className="settings-local-error" role="alert" data-testid="local-endpoints-readonly">
          {readOnly} From here you can still pick, load and unload models.
        </p>
      )}

      {local.error && <p className="settings-local-error" role="alert">{local.error}</p>}

      {draft && (
        <form className="settings-local-form" data-testid="local-endpoint-form" onSubmit={(event) => void submit(event)}>
          <h3>{draft.id ? "Edit endpoint" : "Add endpoint"}</h3>
          {!draft.id && (
            <div className="settings-local-presets" role="group" aria-label="Start from a runtime's usual address">
              {LOCAL_RUNTIME_PRESETS.map((preset) => (
                <button key={preset.name} type="button" className="settings-project-button"
                  onClick={() => setDraft({ ...draft, name: draft.name || preset.name, baseUrl: preset.baseUrl })}>
                  {preset.name}
                </button>
              ))}
            </div>
          )}
          <label>
            <span>Name</span>
            <input value={draft.name} maxLength={128} required autoComplete="off" placeholder="Workshop PC"
              onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })} />
          </label>
          <label>
            <span>Address</span>
            <input value={draft.baseUrl} required autoComplete="off" spellCheck={false} placeholder="http://192.168.1.20:11434/v1"
              onChange={(event) => setDraft({ ...draft, baseUrl: event.currentTarget.value })} />
          </label>
          <label>
            <span>API key variable <small>(optional)</small></span>
            <input value={draft.apiKeyEnv} autoComplete="off" spellCheck={false} placeholder="MERIDIAN_LOCAL_MODEL_KEY"
              onChange={(event) => setDraft({ ...draft, apiKeyEnv: event.currentTarget.value })} />
            <small>
              The name of an environment variable that holds the key, not the key itself. It starts with{" "}
              <code>MERIDIAN_LOCAL_MODEL_</code>, then capital letters, digits or underscores. Outside your own network,
              the address must then start with <code>https://</code>.
            </small>
          </label>
          {formError && <p className="settings-local-error" role="alert">{formError}</p>}
          <div className="settings-local-form-actions">
            <button type="submit" className="settings-project-button" disabled={saving}>{saving ? "Saving…" : "Save"}</button>
            <button type="button" className="settings-project-button" disabled={saving}
              onClick={() => { setDraft(null); setFormError(null); }}>Cancel</button>
          </div>
        </form>
      )}
      {!draft && formError && <p className="settings-local-error" role="alert">{formError}</p>}

      {snapshot && servers.length === 0 && (
        <p className="settings-local-empty" data-testid="local-empty">
          No model server is running on this computer. Install and start Ollama, LM Studio, llama.cpp or vLLM with a model
          of your choice, then choose Rescan, or add a server at another address with Add endpoint.
        </p>
      )}

      <ul className="settings-local-servers">
        {servers.map((server) => {
          const endpoint = endpoints.find((row) => row.id === server.id);
          const progress = local.progress[server.id];
          return (
            <li key={server.id} className="settings-local-server" data-testid={`local-server-${server.id}`} data-status={server.status}>
              <div className="settings-local-server-head">
                <div className="settings-local-server-title">
                  <strong>{server.name}</strong>
                  <span className={`settings-github-badge ${server.status === "running" ? "is-connected" : "is-disconnected"}`}>
                    {STATUS_LABELS[server.status]}
                  </span>
                </div>
                {endpoint && !readOnly && (
                  <div className="settings-local-server-actions">
                    <button type="button" className="settings-project-button" disabled={saving}
                      aria-label={`Edit ${endpoint.name}`}
                      onClick={() => { setFormError(null); setDraft({ id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl, apiKeyEnv: endpoint.apiKeyEnv ?? "" }); }}>
                      Edit
                    </button>
                    <button type="button" className="settings-project-button" disabled={saving}
                      aria-label={`Remove ${endpoint.name}`} onClick={() => void remove(endpoint)}>
                      Remove
                    </button>
                  </div>
                )}
              </div>
              <p className="settings-local-server-detail">
                {/* A server that is not answering cannot say what it is: only its address is shown. */}
                {server.kind ? KIND_LABELS[server.kind] : ""}
                {server.runtime && server.kind === "generic" && server.runtime !== "OpenAI-compatible server" ? ` (${server.runtime})` : ""}
                {server.version ? ` ${server.version}` : ""}{server.kind ? " · " : ""}<code>{server.baseUrl}</code>
                {endpoint?.apiKeyEnv ? ` · key from ${endpoint.apiKeyEnv}${endpoint.hasApiKey ? "" : " (not set)"}` : ""}
              </p>
              {server.error && <p className="settings-local-server-detail">{server.error.message}</p>}
              {progress && progress.phase !== "ready" && (
                <p className="settings-local-progress" role="status">{progressText(progress)}</p>
              )}
              {notice?.serverId === server.id && <p className="settings-local-error" role="alert">{notice.message}</p>}
              {server.status === "running" && server.models.length === 0 && (
                <p className="settings-local-server-detail">This server lists no models yet.</p>
              )}
              {server.models.length > 0 && (
                <ul className="settings-local-models">
                  {server.models.map((model) => {
                    const word = model.state === "loaded" ? "loaded"
                      : server.capabilities.canLoad || server.capabilities.loadsOnRequest || model.managed?.canStart ? "not loaded" : "cannot swap";
                    const unloadable = model.managed ? model.managed.canStop : server.capabilities.canUnload;
                    return (
                      <li key={model.id} data-testid={`local-model-${server.id}-${model.id}`}>
                        <span className="settings-local-model-name" title={model.id}>{model.name}</span>
                        <span className="settings-local-model-state" data-state={word.replace(/ /g, "-")}>{word}</span>
                        {contextLabel(model.contextWindow) && <span className="settings-local-model-context">{contextLabel(model.contextWindow)}</span>}
                        {model.managed && <span className="settings-local-model-context">group {model.managed.group}</span>}
                        {takesCommands(server) && (
                          <button type="button" className="settings-project-button" aria-label={`Start/stop commands for ${model.name}`}
                            data-testid={`local-commands-${server.id}-${model.id}`}
                            onClick={() => void openCommands({ serverId: server.id, model: model.id })}>
                            {model.managed ? "Commands" : "Add commands"}
                          </button>
                        )}
                        {model.state === "loaded" && unloadable && (
                          <button type="button" className="settings-project-button" disabled={busy !== null}
                            aria-label={`Unload ${model.name}`} onClick={() => void unload(server, model.id)}>
                            {busy === `${server.id}/${model.id}` ? "Unloading…" : "Unload"}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {takesCommands(server) && editing?.serverId !== server.id && (
                <button type="button" className="settings-project-button settings-local-add-command"
                  data-testid={`local-add-command-${server.id}`} onClick={() => void openCommands({ serverId: server.id, model: null })}>
                  Add a model with start/stop commands
                </button>
              )}
              {editing?.serverId === server.id && !commands && (
                <div className="settings-local-form settings-local-commands" data-testid="local-command-loading">
                  <h3>Start/stop commands · {editing.model ?? server.name}</h3>
                  {commandsError
                    ? <p className="settings-local-error" role="alert">The saved commands could not be read: {commandsError}</p>
                    : <p className="settings-local-form-note" role="status">Reading the saved commands…</p>}
                  <div className="settings-local-form-actions">
                    {commandsError && (
                      <button type="button" className="settings-project-button" onClick={() => void openCommands(editing)}>Try again</button>
                    )}
                    <button type="button" className="settings-project-button" onClick={() => setEditing(null)}>Close</button>
                  </div>
                </div>
              )}
              {editing?.serverId === server.id && commands && (
                <LocalModelCommandEditor
                  key={editing.model ?? "new"}
                  serverName={server.name}
                  initial={draftFor(editing.model ?? "", editing.model ? savedCommand(server.id, editing.model) : null)}
                  isNew={editing.model === null}
                  saved={editing.model !== null && savedCommand(server.id, editing.model) !== null}
                  editable={commands.editable}
                  onSave={(model, command) => writeCommand(server.id, model, command)}
                  onRemove={(model) => writeCommand(server.id, model, null)}
                  onCancel={() => setEditing(null)}
                />
              )}
            </li>
          );
        })}
      </ul>

      <label className="settings-switch-row">
        <span className="settings-switch-label">
          Keep one model loaded per server
          <small className="settings-local-switch-note">Picking a model unloads the others on that server first.</small>
        </span>
        <span className="settings-switch">
          <input type="checkbox" role="switch" data-testid="local-one-model" checked={local.settings.oneModelPerServer}
            onChange={(event) => void setOneModel(event.currentTarget.checked)} />
          <span className="settings-switch-track" aria-hidden="true"><span className="settings-switch-thumb" /></span>
        </span>
      </label>
      {dialog}
    </div>
  );
}
