import { useEffect, useState, useSyncExternalStore } from "react";
import { useModalFocus } from "../components/useModalFocus";
import { isProjectChatSession, isTaskDone, listChatSessions, type ChatSessionSummary } from "../chat/chatClient";
import { ProviderModelPicker } from "../models/ProviderModelPicker";
import type { Catalog } from "../models/catalogClient";
import { canonicalModelId, modelLabel, modelsForHarnessWithCatalog, type ModelOption } from "../models/registry";
import { accountsForHarness, harnessHasAccounts, resolveAccountId, type AccountOption } from "./accountChoice";
import {
  FAST_LABELS,
  FAST_MULTIPLIERS,
  isFastCapableHarness,
  readFastMode,
  subscribeFastMode,
  writeFastMode,
} from "./fastMode";
import { useModelCatalog } from "./harnesses";
import { harnessLaunchSpec } from "./launchDefaults";
import { SHELL_LABELS, type Project } from "./projectModel";
import { overflowMenuLayer } from "./overflowMenu";
import type { RailProfile } from "./railLabel";
import type { TerminalPlace } from "./terminalPlaces";
import "../settings/settings-window.css";
import { getLiveFleetInventory } from "../models/fleetInventoryClient";
import { useLocalModels, withLocalModelOptions as addLocalModelOptions } from "../models/localModels";
import "./newTerminalDialog.css";

/** What a terminal can run, in the order the dialog offers it. `cmd` is the plain shell. */
export const TERMINAL_PROGRAMS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "grok", label: "Grok" },
  { id: "antigravity", label: "Antigravity" },
  { id: "muse", label: "Muse" },
  { id: "cmd", label: "Shell" },
] as const;

/** One folder a terminal can open in: the project's own, or an open task's copy of it. */
export type TerminalPlaceChoice = {
  /** "" for the project folder, else the task's id. */
  id: string;
  folder: string;
  label: string;
  /** Remembered for a task's copy, so the tile is titled and routed by its task. */
  place?: TerminalPlace;
};

/** What the stage is handed: `addTerminal(harness, folder, model, opts)` plus the place to remember. */
export type NewTerminalLaunch = {
  harness: string;
  folder: string;
  model: string;
  opts: {
    effort?: string;
    profileId?: string;
    accountId?: string;
    fast: boolean;
    terminalKind: "freeform";
  };
  place?: TerminalPlace;
};

type ProjectLite = Pick<Project, "name" | "folder" | "key" | "project_settings">;

/**
 * The folders the dialog offers: the project folder first, then every open
 * task that has its own copy. A draft has no copy yet, a merged task's copy
 * is deleted, and a task checked off as done is not open.
 */
export function terminalPlaceChoices(
  project: ProjectLite,
  sessions: readonly ChatSessionSummary[],
): TerminalPlaceChoice[] {
  const tasks = sessions.filter(
    (row) =>
      !isProjectChatSession(row) &&
      typeof row.folder === "string" &&
      row.folder.trim().length > 0 &&
      !row.draft &&
      !row.landed &&
      !isTaskDone(row),
  );
  return [
    { id: "", folder: project.folder, label: `Project folder · ${project.name}` },
    ...tasks.map((row) => {
      const title = row.title.trim() || row.id;
      return {
        id: row.id,
        folder: row.folder as string,
        label: `Task · ${title}`,
        place: { projectFolder: project.folder, label: title },
      };
    }),
  ];
}

/**
 * The models a CLI can be opened on: the shared model list (with the live
 * provider catalog for OpenCode), then any model a saved profile of that CLI
 * names that the list does not. Empty for Muse, whose subscription picks the
 * model, and for the shell.
 */
export function terminalModelOptions(
  harness: string,
  profiles: readonly RailProfile[],
  catalog: Catalog | null,
): ModelOption[] {
  if (harness === "cmd" || harness === "muse") return [];
  const options = [...modelsForHarnessWithCatalog(harness, catalog)];
  const listed = new Set(options.map((option) => option.id));
  for (const profile of profiles) {
    if (profile.harness !== harness) continue;
    const raw = profile.model?.trim();
    if (!raw) continue;
    const id = canonicalModelId(raw) ?? raw;
    if (listed.has(id)) continue;
    listed.add(id);
    options.push({ id, label: modelLabel(id) });
  }
  return options;
}

/** The profile of a CLI that names exactly this model, if one is saved. */
function profileForModel(
  profiles: readonly RailProfile[],
  harness: string,
  model: string,
): RailProfile | undefined {
  if (!model) return undefined;
  return profiles.find(
    (profile) =>
      profile.harness === harness &&
      (profile.model === model || canonicalModelId(profile.model) === model),
  );
}

/**
 * The model the dialog starts on: the CLI's default profile (the profile
 * whose id is the CLI's name, else its first), then the shared launch
 * default, then the first model listed.
 */
export function defaultTerminalModel(
  harness: string,
  profiles: readonly RailProfile[],
  options: readonly ModelOption[],
): string {
  if (options.length === 0) return "";
  const group = profiles.filter((profile) => profile.harness === harness);
  const preferred = group.find((profile) => profile.id === harness) ?? group[0];
  const candidates = [preferred?.model, harnessLaunchSpec(harness).model];
  for (const candidate of candidates) {
    const raw = candidate?.trim();
    if (!raw) continue;
    const id = canonicalModelId(raw) ?? raw;
    if (options.some((option) => option.id === id)) return id;
  }
  return options[0].id;
}

/**
 * The launch for one set of picks. The effort is the matching profile's
 * saved effort, else the CLI's shared default. The account is the pick, else
 * the provider's primary account, and is absent for a CLI without accounts.
 */
export function newTerminalLaunch(
  choice: {
    place: TerminalPlaceChoice;
    harness: string;
    model: string;
    accountId?: string | null;
    fast: boolean;
  },
  context: { profiles: readonly RailProfile[]; accounts: readonly AccountOption[] },
): NewTerminalLaunch {
  const { harness } = choice;
  const model = harness === "cmd" || harness === "muse" ? "" : choice.model;
  const profile = profileForModel(context.profiles, harness, model);
  const savedEffort = profile?.effort?.trim();
  const effort = savedEffort && savedEffort !== "n/a" ? savedEffort : harnessLaunchSpec(harness).opts.effort;
  const accountId = resolveAccountId(context.accounts, harness, choice.accountId ?? null);
  return {
    harness,
    folder: choice.place.folder,
    model,
    opts: {
      ...(effort !== undefined ? { effort } : {}),
      ...(profile ? { profileId: profile.id } : {}),
      ...(accountId ? { accountId } : {}),
      fast: isFastCapableHarness(harness) && choice.fast,
      terminalKind: "freeform",
    },
    ...(choice.place.place ? { place: choice.place.place } : {}),
  };
}

/**
 * New terminal: where (the project folder or an open task's copy), what (a
 * CLI or the shell), and for a CLI its model, account and Fast lane. Opening
 * starts a plain terminal in that folder: nothing is registered and no folder
 * or branch is created.
 */
export function NewTerminalDialog({
  project,
  profiles,
  accounts,
  onOpen,
  onClose,
  loadTasks,
  catalog: catalogProp,
}: {
  project: ProjectLite;
  profiles: readonly RailProfile[];
  accounts: readonly AccountOption[];
  onOpen: (launch: NewTerminalLaunch) => void;
  onClose: () => void;
  /** The project's task list; defaults to the Bridge's. Tests pass their own. */
  loadTasks?: () => Promise<ChatSessionSummary[]>;
  /** An explicit catalog (tests); omitted fetches the shared one. */
  catalog?: Catalog | null;
}) {
  const dialogRef = useModalFocus<HTMLDivElement>({ onClose });
  const fetchedCatalog = useModelCatalog(catalogProp === undefined);
  const catalog = catalogProp === undefined ? fetchedCatalog : catalogProp;
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [tasksError, setTasksError] = useState(false);
  const [placeId, setPlaceId] = useState("");
  const [harness, setHarness] = useState<string>(TERMINAL_PROGRAMS[0].id);
  // The model and account picked for each CLI in this dialog; "" = its default.
  const [modelPicks, setModelPicks] = useState<Record<string, string>>({});
  const localModels = useLocalModels();
  const withLocalModelOptions = <T extends { id: string; label: string }>(options: T[], local: typeof localModels) =>
    addLocalModelOptions(options, local, getLiveFleetInventory()?.harnesses.opencode?.models ?? []);
  const [accountPicks, setAccountPicks] = useState<Record<string, string>>({});
  const fast = useSyncExternalStore(
    subscribeFastMode,
    () => readFastMode(harness),
    () => readFastMode(harness),
  );

  const projectKey = project.key;
  useEffect(() => {
    const load = loadTasks ?? (projectKey ? () => listChatSessions(projectKey) : null);
    if (!load) return;
    let active = true;
    load().then(
      (rows) => {
        if (active) setSessions(rows);
      },
      () => {
        if (active) setTasksError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [loadTasks, projectKey]);

  const places = terminalPlaceChoices(project, sessions);
  const place = places.find((candidate) => candidate.id === placeId) ?? places[0];
  const modelOptions = terminalModelOptions(harness, profiles, catalog);
  const model = modelPicks[harness] || defaultTerminalModel(harness, profiles, modelOptions);
  const harnessAccounts = accountsForHarness(accounts, harness);
  const preferredAccount = project.project_settings?.accounts?.[harness];
  const accountId = resolveAccountId(accounts, harness, accountPicks[harness] || (typeof preferredAccount === "string" ? preferredAccount : null));
  const preferred = project.project_settings?.terminalShell;
  const shell = typeof preferred === "string" && Object.prototype.hasOwnProperty.call(SHELL_LABELS, preferred) ? preferred : "cmd";
  const fastHarness = isFastCapableHarness(harness) ? harness : null;

  const open = () => {
    const launch = newTerminalLaunch({ place, harness, model, accountId, fast }, { profiles, accounts });
    onOpen(harness === "cmd" ? { ...launch, harness: shell } : launch);
    onClose();
  };

  return (
    <div
      ref={dialogRef}
      className="mc-kill-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="New terminal"
      {...overflowMenuLayer("new-terminal")}
    >
      <div className="mc-kill-modal mc-new-terminal-dialog">
        <div className="mc-kill-modal-title">New terminal · {project.name}</div>
        <label className="mc-terminal-field">
          <span>Where</span>
          <select name="terminal-place" value={place.id} onChange={(event) => setPlaceId(event.target.value)}>
            {places.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.label}
              </option>
            ))}
          </select>
        </label>
        <div className="mc-terminal-folder" title={place.folder}>{place.folder}</div>
        {tasksError ? (
          <div role="status" className="mc-terminal-note">
            This project's tasks could not be listed. The project folder is still available.
          </div>
        ) : null}
        <label className="mc-terminal-field">
          <span>Run</span>
          <select name="terminal-program" value={harness} onChange={(event) => setHarness(event.target.value)}>
            {TERMINAL_PROGRAMS.map((program) => (
              <option key={program.id} value={program.id}>
                {program.id === "cmd" && shell !== "cmd" ? "Shell · " + SHELL_LABELS[shell] : program.label}
              </option>
            ))}
          </select>
        </label>
        {harness === "opencode" ? (
          <div className="mc-terminal-field mc-terminal-field--picker">
            <span>Model</span>
            <ProviderModelPicker
              value={model}
              onChange={(id) => setModelPicks((picks) => ({ ...picks, opencode: id }))}
              catalog={catalog}
              staticOptions={withLocalModelOptions(terminalModelOptions("opencode", profiles, null), localModels)}
              harness="opencode"
            />
          </div>
        ) : modelOptions.length > 0 ? (
          <label className="mc-terminal-field">
            <span>Model</span>
            <select
              name="terminal-model"
              value={model}
              onChange={(event) => {
                const picked = event.target.value;
                setModelPicks((picks) => ({ ...picks, [harness]: picked }));
              }}
            >
              {modelOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        ) : harness === "muse" ? (
          <div role="status" className="mc-terminal-note">
            Muse runs the model its subscription is set to.
          </div>
        ) : null}
        {harnessHasAccounts(harness) && harnessAccounts.length > 0 ? (
          <label className="mc-terminal-field">
            <span>Account</span>
            <select
              name="terminal-account"
              value={accountId ?? ""}
              onChange={(event) => {
                const picked = event.target.value;
                setAccountPicks((picks) => ({ ...picks, [harness]: picked }));
              }}
            >
              {harnessAccounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {fastHarness ? (
          <label className="settings-switch-row mc-terminal-fast">
            <span className="settings-switch-label">
              {FAST_LABELS[fastHarness]} <span className="settings-switch-mult">{FAST_MULTIPLIERS[fastHarness]}</span>
              <span className="mc-terminal-fast-note">
                Answers sooner on a paid lane, at {FAST_MULTIPLIERS[fastHarness]} the usual cost. Stays as set for the
                next {FAST_LABELS[fastHarness].replace(/ Fast$/, "")} terminal.
              </span>
            </span>
            <span className="settings-switch">
              <input
                type="checkbox"
                role="switch"
                name="terminal-fast"
                aria-label={`${FAST_LABELS[fastHarness]} ${FAST_MULTIPLIERS[fastHarness]}`}
                checked={fast}
                onChange={(event) => writeFastMode(fastHarness, event.currentTarget.checked)}
              />
              <span className="settings-switch-track" aria-hidden="true">
                <span className="settings-switch-thumb" />
              </span>
            </span>
          </label>
        ) : null}
        <div className="mc-kill-modal-actions">
          <button type="button" className="mc-kill-modal-cancel" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="mc-terminal-open" data-testid="mc-new-terminal-open" onClick={open}>
            Open terminal
          </button>
        </div>
      </div>
    </div>
  );
}
