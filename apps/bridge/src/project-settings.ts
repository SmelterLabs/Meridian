import type { ProjectLaunchDefaults, ProjectSettings } from "../../../shared/contracts/project-settings.js";
import type { ProjectChatModel } from "../../../shared/contracts/project-chat.js";
import type { AccountManager } from "./account-types.js";
import type { ModelFleet } from "./model-fleet.js";
import type { ModelFleetSnapshot } from "./model-fleet-types.js";
import { DEFAULT_CLAUDE_MODEL, effortOptionsForModel, MODEL_DEFAULTS_BASELINE, SELECTABLE_MODELS } from "./model-defaults-policy.js";
import { isChatProvider, parseProviderModel } from "./project-chat/cli-drivers.js";
import { validatePreviewCommand } from "./project-chat/preview.js";
import { PREVIEW_COMMAND_FIELD, projectPreviewCommand, readProjectRegistryRows, type ProjectRegistryRow } from "./project-registry.js";
import { isValidProjectKey, type RegistryWriter } from "./registry-writer.js";
import { MAX_INSTRUCTIONS_LENGTH } from "./review-settings.js";

export class ProjectSettingsError extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ProjectSettingsError(message);
}

function object(value: unknown, keys?: string[]): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "Expected a settings object.");
  if (keys) check(Object.keys(value).every(k => keys.includes(k)), "Unknown project setting.");
  return value as Record<string, unknown>;
}

function projectRow(rows: ProjectRegistryRow[], key: string) {
  const matches = rows.filter(row => row.key === key);
  check(isValidProjectKey(key) && matches.length === 1, "Unknown or ambiguous project key.");
  return matches[0]!;
}

function merge(previous: Record<string, unknown>, patch: Record<string, unknown>) {
  return Object.fromEntries(Object.entries({ ...previous, ...patch }).filter(([, value]) => value !== null));
}

function selectedModel(defaults: ProjectLaunchDefaults, fleet?: ModelFleetSnapshot) {
  const parsed = defaults.model && parseProviderModel(defaults.model);
  const cli = defaults.cli ?? (parsed ? parsed.provider : "claude");
  const primary = fleet?.defaults[cli] ?? MODEL_DEFAULTS_BASELINE[cli].primary;
  return { cli, model: parsed ? parsed.modelId : primary.model, primary };
}

/** Saved choices can disappear after a CLI update. Prefer another model on the selected CLI. */
export function projectModel(defaults: ProjectLaunchDefaults | undefined, models: ProjectChatModel[], fleet?: ModelFleetSnapshot) {
  // No project selection keeps Chat's existing default, independent of terminal profiles.
  if (!defaults?.cli && !defaults?.model) return models.find(m => m.id === "claude:" + DEFAULT_CLAUDE_MODEL)?.id ?? models[0]!.id;
  const { cli, model, primary } = selectedModel(defaults, fleet);
  return models.find(m => m.id === cli + ":" + model)?.id
    ?? models.find(m => m.id === cli + ":" + primary.model)?.id
    ?? models.find(m => m.id.startsWith(cli + ":"))?.id
    ?? models[0]!.id;
}

export function projectEffort(defaults: ProjectLaunchDefaults | undefined, id: string, fleet?: ModelFleetSnapshot) {
  const parsed = parseProviderModel(id);
  if (!defaults || !parsed || (parsed.provider !== "codex" && parsed.provider !== "claude")) return undefined;
  const { cli, primary } = selectedModel(defaults, fleet);
  if ((defaults.cli || defaults.model) && cli !== parsed.provider) return undefined;
  const effort = defaults.effort ?? primary.effort;
  return effortOptionsForModel(parsed.provider, parsed.modelId, fleet?.harnesses).includes(effort) ? effort : undefined;
}

function launch(value: unknown, fleet?: ModelFleetSnapshot, validateSelection = false): ProjectLaunchDefaults {
  const { cli, model, effort } = object(value, ["cli", "model", "effort"]);
  const result: ProjectLaunchDefaults = {};
  if (cli !== undefined) {
    check(typeof cli === "string" && isChatProvider(cli), "Unknown CLI.");
    result.cli = cli;
  }
  if (model !== undefined) {
    check(typeof model === "string" && model.length <= 512, "Invalid project model.");
    const parsed = parseProviderModel(model);
    check(parsed && (!cli || parsed.provider === cli), "Use a provider:model id matching the CLI.");
    result.model = model;
  }
  const selected = selectedModel(result, fleet);
  if (validateSelection && model) {
    const live = fleet?.harnesses[selected.cli]?.models;
    check(live?.length ? live.some(m => m.id === selected.model) : SELECTABLE_MODELS[selected.cli].includes(selected.model),
      "Unknown project model.");
  }
  if (effort !== undefined) {
    check(typeof effort === "string" && /^[a-z0-9_-]{1,32}$/.test(effort), "Invalid project effort.");
    if (validateSelection) {
      check(effortOptionsForModel(selected.cli, selected.model, fleet?.harnesses).includes(effort),
        "Effort is unavailable for this model.");
    }
    result.effort = effort;
  }
  return result;
}

const keys = ["reviewInstructions", "reviewLane", "task", "projectChat", "accounts", "baseBranch",
  "gateCommand", "previewCommand", "terminalShell"];

function decode(raw: Record<string, unknown>, patch: Record<string, unknown> = {}, fleet?: ModelFleetSnapshot): ProjectSettings {
  const values = merge(raw, patch);
  const result: ProjectSettings = {};
  for (const field of ["task", "projectChat", "accounts"] as const) {
    if (values[field] === undefined) continue;
    const nested = merge(object(raw[field] ?? {}), object(patch[field] ?? {}));
    if (!Object.keys(nested).length) continue;
    if (field === "accounts") {
      for (const [provider, id] of Object.entries(nested)) {
        check(isChatProvider(provider) && typeof id === "string" && id.length > 0 && id.length <= 256,
          "Invalid account selection.");
      }
      result.accounts = nested as Record<string, string>;
    } else {
      result[field] = launch(nested, fleet, patch[field] !== undefined);
    }
  }
  const { reviewInstructions, reviewLane, baseBranch, terminalShell } = values;
  if (reviewInstructions !== undefined) {
    const { mode, text } = object(reviewInstructions, ["mode", "text"]);
    check(mode === "override" || mode === "append", "Choose append or override.");
    check(typeof text === "string" && text.length <= MAX_INSTRUCTIONS_LENGTH && !text.includes("\0"), "Invalid review instructions.");
    result.reviewInstructions = { mode, text };
  }
  if (reviewLane !== undefined) {
    check(reviewLane === "auto" || reviewLane === "fast" || reviewLane === "standard" || reviewLane === "deep", "Invalid review lane.");
    result.reviewLane = reviewLane;
  }
  if (baseBranch !== undefined) {
    check(typeof baseBranch === "string" && baseBranch.length <= 256 && baseBranch !== "HEAD" && baseBranch !== "@"
      && !/^(-|refs\/|origin\/)|[\s\x00-\x1f\x7f~^:?*\\[]|\.\.|@\{|\.$/.test(baseBranch)
      && baseBranch.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")), "Invalid base branch name.");
    result.baseBranch = baseBranch;
  }
  if (terminalShell !== undefined) {
    check(terminalShell === "cmd" || terminalShell === "powershell" || terminalShell === "pwsh"
      || terminalShell === "bash" || terminalShell === "wsl", "Unknown terminal shell.");
    result.terminalShell = terminalShell;
  }
  for (const field of ["gateCommand", "previewCommand"] as const) {
    if (values[field] === undefined) continue;
    const checked = validatePreviewCommand(values[field]);
    check(checked.ok && checked.command, "A command must be one nonempty line of at most 500 characters.");
    result[field] = checked.command;
  }
  return result;
}

function overrides(row: ProjectRegistryRow) {
  const raw = object(row.project_settings ?? {}, keys);
  const previewCommand = projectPreviewCommand(row);
  return previewCommand ? { ...raw, previewCommand } : raw;
}

export async function readProjectSettings(path: string | undefined, key: string): Promise<ProjectSettings> {
  return decode(overrides(projectRow(await readProjectRegistryRows(path), key)));
}

export async function patchProjectSettings(
  writer: RegistryWriter, key: string, body: unknown, accounts: Pick<AccountManager, "getAccounts">,
  modelFleet?: Pick<ModelFleet, "snapshot"> | null,
): Promise<ProjectSettings> {
  const patch = object(body, keys);
  for (const field of ["task", "projectChat"] as const) {
    if (patch[field] != null) object(patch[field], ["cli", "model", "effort"]);
  }
  if (patch.accounts != null) {
    const selections = object(patch.accounts);
    const inventory = Object.values(selections).some(id => id !== null) ? await accounts.getAccounts() : [];
    for (const [provider, id] of Object.entries(selections)) {
      check(isChatProvider(provider) && (id === null || inventory.some(a => a.provider === provider && a.id === id && a.state !== "disabled")),
        "Choose an available account for this provider.");
    }
  }
  const fleet = patch.task || patch.projectChat ? await modelFleet?.snapshot() : undefined;
  return writer.rmw(list => {
    const row = projectRow(list, key);
    const result = decode(overrides(row), patch, fleet);
    // Keep the existing preview editor and runner on one source of truth.
    const { previewCommand, ...settings } = result;
    if (previewCommand) row[PREVIEW_COMMAND_FIELD] = previewCommand;
    else delete row[PREVIEW_COMMAND_FIELD];
    if (Object.keys(settings).length) row.project_settings = settings;
    else delete row.project_settings;
    return { list, result };
  });
}
