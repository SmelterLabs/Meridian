/**
 * What Meridian decides for a person when it starts an AI tool: whether the tool's approval
 * prompts are answered for them, whether API keys and tokens in the environment reach the tool,
 * and whether a cost question is answered for them. Each differs from one person to the next, so
 * each is a setting, saved in `tool-settings.json` in the Bridge's data folder.
 *
 * Until something is saved, a tool behaves as it does outside Meridian: it asks by its own rules,
 * and nothing is answered for the person. Keys stay removed, which is what every version has done.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolApprovalMode, ToolId, ToolSettings, ToolSettingsUpdate } from "../../../shared/contracts/tool-settings.js";
import { replaceFileAtomicSync } from "./atomic-file.js";

export type { ToolApprovalMode, ToolId, ToolSettings, ToolSettingsUpdate };

export const TOOL_IDS: readonly ToolId[] = ["claude", "codex", "antigravity", "grok", "opencode", "muse"];

const FILE_NAME = "tool-settings.json";

function everyTool(mode: ToolApprovalMode): Record<ToolId, ToolApprovalMode> {
  return Object.fromEntries(TOOL_IDS.map((id) => [id, mode])) as Record<ToolId, ToolApprovalMode>;
}

/** A new install: every tool asks by its own rules and nothing is answered for the person. */
export const NEW_INSTALL_TOOL_SETTINGS: ToolSettings = {
  approvals: everyTool("ask"),
  passApiKeys: false,
  answerCostPrompt: false,
};

/** What every version before these settings did: approve everything, and continue past the cost question. */
export const EARLIER_TOOL_SETTINGS: ToolSettings = {
  approvals: everyTool("auto"),
  passApiKeys: false,
  answerCostPrompt: true,
};

export class ToolSettingsError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A stored document read leniently: anything missing or unknown falls back to the new-install value. */
function fromStored(value: unknown): ToolSettings {
  const stored = isRecord(value) ? value : {};
  const approvals = isRecord(stored.approvals) ? stored.approvals : {};
  return {
    approvals: Object.fromEntries(TOOL_IDS.map((id) => [
      id, approvals[id] === "auto" ? "auto" : approvals[id] === "ask" ? "ask" : NEW_INSTALL_TOOL_SETTINGS.approvals[id],
    ])) as Record<ToolId, ToolApprovalMode>,
    passApiKeys: stored.passApiKeys === true,
    answerCostPrompt: stored.answerCostPrompt === true,
  };
}

/** A change a person asked for, checked strictly: an unknown tool, key or value refuses the whole change. */
function checkUpdate(value: unknown): ToolSettingsUpdate {
  if (!isRecord(value)) throw new ToolSettingsError("Send an object with the settings to change.");
  for (const key of Object.keys(value)) {
    if (key !== "approvals" && key !== "passApiKeys" && key !== "answerCostPrompt") {
      throw new ToolSettingsError(`Unknown setting: ${key.slice(0, 64)}`);
    }
  }
  const update: { approvals?: Partial<Record<ToolId, ToolApprovalMode>>; passApiKeys?: boolean; answerCostPrompt?: boolean } = {};
  if (value.approvals !== undefined) {
    if (!isRecord(value.approvals)) throw new ToolSettingsError("approvals must be an object of tool to \"ask\" or \"auto\".");
    update.approvals = {};
    for (const [tool, mode] of Object.entries(value.approvals)) {
      if (!TOOL_IDS.includes(tool as ToolId)) throw new ToolSettingsError(`Unknown tool: ${tool.slice(0, 64)}`);
      if (mode !== "ask" && mode !== "auto") throw new ToolSettingsError(`The setting for ${tool} must be "ask" or "auto".`);
      update.approvals[tool as ToolId] = mode;
    }
  }
  for (const key of ["passApiKeys", "answerCostPrompt"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") throw new ToolSettingsError(`${key} must be true or false.`);
    update[key] = value[key];
  }
  return update;
}

export class ToolSettingsStore {
  private readonly path: string;
  private cached: ToolSettings | null = null;

  constructor(appDataDir: string) {
    this.path = join(appDataDir, FILE_NAME);
  }

  private read(): unknown {
    try {
      return JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return undefined;
    }
  }

  private exists(): boolean {
    try {
      readFileSync(this.path);
      return true;
    } catch {
      return false;
    }
  }

  private write(settings: ToolSettings): ToolSettings {
    replaceFileAtomicSync(this.path, JSON.stringify(settings, null, 2), { ensureDir: true });
    this.cached = settings;
    return settings;
  }

  /** The settings in force. Read once and kept: this is asked on every permission request and every start. */
  get(): ToolSettings {
    this.cached ??= fromStored(this.read());
    return this.cached;
  }

  /** True when Meridian approves this tool's requests for the person. */
  autoApproves(tool: ToolId): boolean {
    return this.get().approvals[tool] === "auto";
  }

  /** Apply a change and save it. Throws `ToolSettingsError` with a sentence; nothing is saved then. */
  set(value: unknown): ToolSettings {
    const update = checkUpdate(value);
    const current = this.get();
    return this.write({
      approvals: { ...current.approvals, ...update.approvals },
      passApiKeys: update.passApiKeys ?? current.passApiKeys,
      answerCostPrompt: update.answerCostPrompt ?? current.answerCostPrompt,
    });
  }

  /**
   * Run once when the Bridge starts. An install from before these settings approved everything and
   * continued past the cost question, so that is saved as its settings and it behaves as it did.
   * A new install, and any install that already has a settings file, is left alone. Returns true
   * when the earlier behaviour was saved.
   */
  keepEarlierBehaviour(existingInstall: boolean): boolean {
    if (!existingInstall || this.exists()) return false;
    this.write(EARLIER_TOOL_SETTINGS);
    return true;
  }
}
