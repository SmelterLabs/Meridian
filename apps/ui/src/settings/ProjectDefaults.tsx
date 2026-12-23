import { useEffect, useState, type MutableRefObject, type ReactNode } from "react";
import type { ProjectSettings, ProjectSettingsPatch, ProjectLaunchDefaults, ProjectCli } from "../../../../shared/contracts/project-settings";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { ModelOptions } from "../models/ModelOptions";
import { SHARED_LAUNCH_DEFAULTS, SHARED_MODELS } from "../models/sharedModels";
import { getModelFleet, MODEL_FLEET_HARNESSES, type ModelFleetSnapshot } from "../transport/modelFleet";
import { getProjectSettings, patchProjectSettings } from "../transport/projectSettings";
import { browserEndpoints } from "../transport/http";
import { getReviewSettings } from "../transport/review";
import { AUTOMATION_DEFAULTS, readGlobalAutomation } from "../../../../shared/automation-settings.js";
import type { AutomationSettings } from "../../../../shared/contracts/automation";
import { AutomationCautions, AutomationControls } from "../automation/AutomationControls";
import { loadAccountServiceTruth, type AccountServiceTruth } from "./accountClient";
import { effortLabel, supportsChatEffortPicker } from "./effortOptions";
import { harnessDisplayName } from "./harnessDisplayName";
import { setSettingsLeaveGuard, type SettingsLeaveGuard } from "./settingsStore";
import { SHELL_LABELS } from "../mc/projectModel";
import "./projectDefaults.css";

const sections = ["Review", "Automation", "Models", "Accounts", "Workspace"] as const;
type Section = typeof sections[number];

const resetAll: ProjectSettingsPatch = {
  task: null, projectChat: null, accounts: null, automation: null, reviewInstructions: null, reviewLane: null,
  baseBranch: null, gateCommand: null, previewCommand: null, terminalShell: null,
};

// Only submit edited fields. Another window may have changed a different provider or launch preference.
function projectChanges(saved: ProjectSettings, draft: ProjectSettings): ProjectSettingsPatch {
  const patch: ProjectSettingsPatch = {};
  for (const key of ["reviewLane", "reviewInstructions", "baseBranch", "gateCommand", "previewCommand", "terminalShell"] as const) {
    const next = key === "gateCommand" || key === "previewCommand" ? draft[key]?.trim() || undefined : draft[key];
    if (JSON.stringify(saved[key]) !== JSON.stringify(next)) Object.assign(patch, { [key]: next ?? null });
  }
  for (const key of ["task", "projectChat", "accounts", "automation"] as const) {
    const before: Record<string, string | undefined> = { ...saved[key] };
    const after: Record<string, string | undefined> = { ...draft[key] };
    const fields = Object.keys({ ...before, ...after }).filter(name => before[name] !== after[name]);
    if (fields.length) Object.assign(patch, { [key]: Object.fromEntries(fields.map(name => [name, after[name] ?? null])) });
  }
  return patch;
}

function Field({ label, override, children }: { label: string; override: boolean; children: ReactNode }) {
  return <label className="pd-field">
    <span className="pd-caption">{label}<small data-override={override}>{override ? "Override" : "Inherited"}</small></span>
    {children}
  </label>;
}

function Choice({ label, value, inherit, options, onPick, disabled, models = false }: {
  label: string; value?: string; inherit: string; options: Record<string, string>;
  onPick: (value: string) => void; disabled?: boolean;
  /** The options are models: the ones on a local server are grouped under their server with a state word. */
  models?: boolean;
}) {
  return <Field label={label} override={!!value}>
    <select aria-label={label} value={value ?? ""} disabled={disabled}
      onChange={event => onPick(event.currentTarget.value)}>
      <option value="">Inherit · {inherit}</option>
      {value && !Object.prototype.hasOwnProperty.call(options, value) && <option value={value} disabled>Unavailable · {value}</option>}
      {models
        ? <ModelOptions options={Object.entries(options).map(([id, name]) => ({ id, label: name }))} />
        : Object.entries(options).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select>
  </Field>;
}

function launchOptions(value: ProjectLaunchDefaults, fleet?: ModelFleetSnapshot) {
  const cli = value.cli ?? MODEL_FLEET_HARNESSES.find(id => value.model?.startsWith(id + ":")) ?? "claude";
  const table = SHARED_MODELS.harnesses[cli];
  const inventory = fleet?.harnesses[cli]?.models;
  const models = inventory?.length ? inventory : table?.models.filter(m => m.selectable !== false) ?? [];
  const primary = fleet?.defaults[cli] ?? SHARED_LAUNCH_DEFAULTS[cli];
  const defaultModel = value.cli ? primary?.model : SHARED_LAUNCH_DEFAULTS.claude.model;
  const selected = value.model?.slice(cli.length + 1) ?? defaultModel;
  const live = inventory?.find(m => m.id === selected)?.efforts;
  const efforts = !supportsChatEffortPicker(cli) ? [] : live?.length ? live
    : table?.models.find(m => m.id === selected)?.efforts ?? table?.efforts ?? [];
  return { cli, models, efforts, primary, defaultModel };
}

function LaunchFields({ target, value = {}, fleet, onChange }: {
  target: "task" | "projectChat"; value?: ProjectLaunchDefaults; fleet?: ModelFleetSnapshot; onChange: (next: ProjectLaunchDefaults) => void;
}) {
  const { cli, models, efforts, primary, defaultModel } = launchOptions(value, fleet);
  const title = target === "task" ? "Tasks" : "Project Chat";
  const followChat = target === "task" && !value.cli && !value.model;
  const defaultEffort = (value.cli || value.model) && efforts.includes(primary?.effort) ? effortLabel(primary.effort) : "CLI default";
  function update(next: ProjectLaunchDefaults) {
    if (next.effort && !launchOptions(next, fleet).efforts.includes(next.effort)) delete next.effort;
    onChange(next);
  }
  return <div role="group" aria-label={title} className="pd-launch">
    <h4>{title}</h4>
    <div className="pd-grid">
      <Choice label="CLI" value={value.cli} inherit={followChat ? "Current chat" : harnessDisplayName(value.model ? cli : "claude")}
        options={Object.fromEntries(MODEL_FLEET_HARNESSES.map(id => [id, harnessDisplayName(id)]))}
        onPick={id => update({ ...value, cli: (id || undefined) as ProjectCli | undefined, model: id === cli ? value.model : undefined })} />
      <Choice label="Effort" value={value.effort}
        inherit={defaultEffort}
        options={Object.fromEntries(efforts.map(id => [id, effortLabel(id)]))}
        disabled={!efforts.length && !value.effort} onPick={id => update({ ...value, effort: id || undefined })} />
      <Choice label="Model" value={value.model}
        inherit={followChat ? "Current chat" : models.find(m => m.id === defaultModel)?.label ?? defaultModel ?? "CLI default"}
        options={Object.fromEntries(models.map(m => [cli + ":" + m.id, m.label]))}
        disabled={!models.length && !value.model} onPick={id => update({ ...value, model: id || undefined })} models />
    </div>
  </div>;
}

type Props = {
  projectKey: string;
  hasStoredOverrides?: boolean;
  leaveGuard: MutableRefObject<SettingsLeaveGuard | null>;
  onSaved: () => void;
};

export function ProjectDefaults({ projectKey, hasStoredOverrides, leaveGuard, onSaved }: Props) {
  const [section, setSection] = useState<Section>("Review");
  const [saved, setSaved] = useState<ProjectSettings>();
  const [draft, setDraft] = useState<ProjectSettings>({});
  const [globalText, setGlobalText] = useState<string>();
  const [globalAutomation, setGlobalAutomation] = useState<AutomationSettings>();
  const [fleet, setFleet] = useState<ModelFleetSnapshot>();
  const [accounts, setAccounts] = useState<AccountServiceTruth>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const { confirm, dialog } = useConfirmDialog();
  const changes = projectChanges(saved ?? {}, draft);
  const dirty = Object.keys(changes).length > 0;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void getProjectSettings(projectKey, signal).then(settings => {
      if (signal.aborted) return;
      setSaved(settings);
      setDraft(settings);
    }).catch(reason => { if (!signal.aborted) setError(String(reason)); });
    // Read inherited choices from the same Bridge and mount as the project itself.
    const baseUrl = globalThis.location && globalThis.location.origin + browserEndpoints().httpBase;
    void getReviewSettings({ signal }).then(data => {
      if (signal.aborted) return;
      setGlobalText(data.instructions);
      setGlobalAutomation(readGlobalAutomation(data.automation) as AutomationSettings);
    }).catch(() => { if (!signal.aborted) { setGlobalText(undefined); setGlobalAutomation(undefined); } });
    void getModelFleet({ signal, baseUrl }).then(data => {
      if (!signal.aborted) setFleet(data);
    }).catch(() => { if (!signal.aborted) setFleet(undefined); });
    void loadAccountServiceTruth({ signal, baseUrl }).then(data => {
      if (!signal.aborted) setAccounts(data);
    }).catch(() => { if (!signal.aborted) setAccounts(undefined); });
    return () => controller.abort();
  }, [projectKey, attempt]);

  useEffect(() => {
    if (!dirty && !saving) return;
    const guard: SettingsLeaveGuard = proceed => {
      if (!saving) void confirm({
        title: "Discard project settings changes?", detail: "Your edits to this project are unsaved.",
        confirmLabel: "Discard changes", cancelLabel: "Keep editing", tone: "danger",
      }).then(leave => { if (leave) proceed(); });
      return false;
    };
    leaveGuard.current = guard;
    setSettingsLeaveGuard(guard);
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      leaveGuard.current = null;
      setSettingsLeaveGuard(null);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [confirm, dirty, saving, leaveGuard]);

  function edit(fields: Partial<ProjectSettings>) {
    setDraft({ ...draft, ...fields });
    setNotice("");
    setError("");
  }

  async function save(reset = false) {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await patchProjectSettings(projectKey, reset ? resetAll : changes);
      setSaved(result);
      setDraft(result);
      setNotice(reset ? "Using global defaults" : "Saved");
      onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn’t save project settings.");
    } finally {
      setSaving(false);
    }
  }

  if (!saved) return error ? <p role="alert" className="settings-project-error">{error}{" "}
    <button type="button" className="settings-project-button" onClick={() => setAttempt(attempt + 1)}>Retry</button>
  </p> : <p role="status" className="settings-note">Loading project settings…</p>;

  const instructions = draft.reviewInstructions;
  const providers = new Set([...(accounts?.policy.policies.map(p => p.provider) ?? []), ...Object.keys(draft.accounts ?? {})]);
  const global = globalText === undefined ? "Global instructions unavailable" : globalText || "No global instructions set";
  return <form className="project-defaults" aria-label="Project settings"
    onSubmit={event => { event.preventDefault(); if (dirty) void save(); }}>
    <div className="pd-nav" role="group" aria-label="Project settings categories">
      {sections.map(name => <button key={name} type="button" aria-pressed={name === section}
        onClick={() => setSection(name)}>{name}</button>)}
    </div>
    <fieldset disabled={saving}>
      {section === "Review" && <>
        <Choice label="Default review lane" value={draft.reviewLane} inherit="Auto"
          options={{ auto: "Auto", fast: "Fast", standard: "Standard", deep: "Deep" }}
          onPick={lane => edit({ reviewLane: (lane || undefined) as ProjectSettings["reviewLane"] })} />
        <Choice label="Custom review instructions" value={instructions?.mode} inherit="Global instructions"
          options={{ append: "Append to global", override: "Override global" }}
          onPick={mode => edit({ reviewInstructions: mode ? { mode: mode === "append" ? "append" : "override", text: instructions?.text ?? "" } : undefined })} />
        {instructions ? <>
          <textarea aria-label="Project instructions" rows={4} maxLength={16000} value={instructions.text}
            placeholder={instructions.mode === "append" ? "Add instructions after the global rules…" : "Replace global instructions for this project…"}
            onChange={event => edit({ reviewInstructions: { ...instructions, text: event.currentTarget.value } })} />
          <details><summary>Global instructions</summary><p className="pd-global">{global}</p></details>
        </> : <p className="pd-global">{global}</p>}
      </>}
      {section === "Automation" && <>
        <p className="settings-note">
          What Meridian may do unasked to finish this project’s tasks. <strong>Use default</strong> follows Settings → Automation;
          a task can still say otherwise in its Details.
        </p>
        <AutomationControls
          values={{ ...(globalAutomation ?? AUTOMATION_DEFAULTS), ...draft.automation } as AutomationSettings}
          overrides={draft.automation ?? {}}
          defaults={globalAutomation}
          onChange={(key, value) => {
            const next: Record<string, string> = { ...draft.automation };
            if (value) next[key] = value; else delete next[key];
            edit({ automation: Object.keys(next).length ? next as ProjectSettings["automation"] : undefined });
          }} />
        {!globalAutomation && <p className="settings-note">The defaults could not be read, so “Use default” cannot say what it is. Saved choices still apply.</p>}
        <AutomationCautions />
      </>}
      {section === "Models" && <>
        <LaunchFields target="task" value={draft.task} fleet={fleet} onChange={task => edit({ task })} />
        <LaunchFields target="projectChat" value={draft.projectChat} fleet={fleet} onChange={projectChat => edit({ projectChat })} />
        {!fleet && <p className="settings-note">Showing built-in models until the live inventory is available.</p>}
      </>}
      {section === "Accounts" && <>
        <h4>Default accounts</h4>
        {!accounts && <p className="settings-note">Account list unavailable. Saved accounts can still be reset.</p>}
        {Array.from(providers, provider => {
          const rows = accounts?.accounts.filter(a => a.provider === provider && a.state !== "disabled") ?? [];
          const primary = accounts?.policy.policies.find(p => p.provider === provider)?.primary;
          const value = draft.accounts?.[provider];
          return <Choice key={provider} label={harnessDisplayName(provider)} value={value} disabled={!rows.length && !value}
            inherit={rows.find(a => a.id === primary)?.label ?? "Primary account"}
            options={Object.fromEntries(rows.map(a => [a.id, a.label]))}
            onPick={id => {
              const next = { ...draft.accounts };
              if (id) next[provider] = id;
              else delete next[provider];
              edit({ accounts: next });
            }} />;
        })}
        <p className="settings-note">Inherited accounts follow the primary account in global Accounts settings.</p>
      </>}
      {section === "Workspace" && <>
        <div className="pd-grid">
          <Field label="Base branch" override={!!draft.baseBranch}>
            <input aria-label="Base branch" spellCheck={false} maxLength={256} placeholder="Project HEAD" value={draft.baseBranch ?? ""}
              onChange={event => edit({ baseBranch: event.currentTarget.value || undefined })} />
          </Field>
          <Choice label="Terminal shell" value={draft.terminalShell} inherit={SHELL_LABELS.cmd} options={SHELL_LABELS}
            onPick={id => edit({ terminalShell: (id || undefined) as ProjectSettings["terminalShell"] })} />
        </div>
        {(["gateCommand", "previewCommand"] as const).map(key => {
          const label = key === "gateCommand" ? "Verification command" : "Preview command";
          return <Field key={key} label={label} override={!!draft[key]?.trim()}>
            <input aria-label={label} spellCheck={false} autoComplete="off" maxLength={500} value={draft[key] ?? ""}
              placeholder={key === "gateCommand" ? "Repository instructions" : "Detected from package.json"}
              onChange={event => edit({ [key]: event.currentTarget.value || undefined })} />
          </Field>;
        })}
        <p className="settings-note">Tasks receive the verification command as an instruction. Preview supplies a free port as <code>PORT</code> and replaces <code>{"{port}"}</code> in the command.</p>
      </>}
    </fieldset>
    {error && <p role="alert" className="settings-project-error">{error}</p>}
    <div className="pd-actions">
      <button type="button" className="settings-project-button" title="Reset all settings for this project to global defaults"
        disabled={saving || (!dirty && !hasStoredOverrides && !Object.keys(saved).length)}
        onClick={() => void save(true)}>Reset to global</button>
      <span role="status">{saving ? "Saving…" : dirty ? "Unsaved changes" : notice}</span>
      <button type="submit" className="settings-project-button" disabled={saving || !dirty}>Save changes</button>
    </div>
    {dialog}
  </form>;
}
