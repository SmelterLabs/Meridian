/**
 * What Meridian decides for a person when it starts an AI tool: whether the tool's approval
 * prompts are answered for them, and whether API keys and tokens in the environment reach the tool. Each differs from one person to the next, so
 * each is a setting, saved in `tool-settings.json` in the Bridge's data folder.
 *
 * Until something is saved, every tool asks the person and nothing is answered for them. Keys stay removed, which is what every version has done.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolApprovalMode, ToolId, ToolSettings, ToolSettingsUpdate } from "../../../shared/contracts/tool-settings.js";
import { replaceFileAtomicSync } from "./atomic-file.js";
import { mayExist } from "./earlier-install.js";

export type { ToolApprovalMode, ToolId, ToolSettings, ToolSettingsUpdate };

export const TOOL_IDS: readonly ToolId[] = ["claude", "codex", "antigravity", "grok", "opencode", "muse"];

const FILE_NAME = "tool-settings.json";

function everyTool(mode: ToolApprovalMode): Record<ToolId, ToolApprovalMode> {
  return Object.fromEntries(TOOL_IDS.map((id) => [id, mode])) as Record<ToolId, ToolApprovalMode>;
}

/** A new install: every tool asks, and nothing is answered for the person. */
export const NEW_INSTALL_TOOL_SETTINGS: ToolSettings = {
  approvals: everyTool("ask"),
  passApiKeys: false,
};

/** What every version before these settings did: approve everything. */
export const EARLIER_TOOL_SETTINGS: ToolSettings = {
  approvals: everyTool("auto"),
  passApiKeys: false,
};

export class ToolSettingsError extends Error {}

/** The tool settings file is there and could not be read or parsed. The message is shown to the user. */
export class ToolSettingsUnreadableError extends Error {}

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
  };
}

/** A change a person asked for, checked strictly: an unknown tool, key or value refuses the whole change. */
function checkUpdate(value: unknown): ToolSettingsUpdate {
  if (!isRecord(value)) throw new ToolSettingsError("Send an object with the settings to change.");
  for (const key of Object.keys(value)) {
    if (key !== "approvals" && key !== "passApiKeys") {
      throw new ToolSettingsError(`Unknown setting: ${key.slice(0, 64)}`);
    }
  }
  const update: { approvals?: Partial<Record<ToolId, ToolApprovalMode>>; passApiKeys?: boolean } = {};
  if (value.approvals !== undefined) {
    if (!isRecord(value.approvals)) throw new ToolSettingsError("approvals must be an object of tool to \"ask\" or \"auto\".");
    update.approvals = {};
    for (const [tool, mode] of Object.entries(value.approvals)) {
      if (!TOOL_IDS.includes(tool as ToolId)) throw new ToolSettingsError(`Unknown tool: ${tool.slice(0, 64)}`);
      if (mode !== "ask" && mode !== "auto") throw new ToolSettingsError(`The setting for ${tool} must be "ask" or "auto".`);
      update.approvals[tool as ToolId] = mode;
    }
  }
  if (value.passApiKeys !== undefined) {
    if (typeof value.passApiKeys !== "boolean") throw new ToolSettingsError("passApiKeys must be true or false.");
    update.passApiKeys = value.passApiKeys;
  }
  return update;
}

export class ToolSettingsStore {
  private readonly path: string;
  private cached: ToolSettings | null = null;

  constructor(appDataDir: string) {
    this.path = join(appDataDir, FILE_NAME);
  }

  private readStrict(): ToolSettings {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return NEW_INSTALL_TOOL_SETTINGS;
      throw new ToolSettingsUnreadableError(
        `Meridian could not read ${FILE_NAME} in its data folder. Try again in a moment.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ToolSettingsUnreadableError(
        `${FILE_NAME} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    if (!isRecord(parsed)) {
      throw new ToolSettingsUnreadableError(
        `${FILE_NAME} in Meridian's data folder is damaged, so Meridian will not save over it. ` +
          "Fix the file, or rename it to keep a copy and start fresh, then try again.",
      );
    }
    return fromStored(parsed);
  }

  private write(settings: ToolSettings): ToolSettings {
    replaceFileAtomicSync(this.path, JSON.stringify(settings, null, 2), { ensureDir: true });
    this.cached = settings;
    return settings;
  }

  /** The settings in force. Read once and kept when valid; a damaged or unreadable file falls back to safe defaults without caching the failure. */
  get(): ToolSettings {
    if (this.cached) return this.cached;
    try {
      this.cached = this.readStrict();
      return this.cached;
    } catch (error) {
      if (!(error instanceof ToolSettingsUnreadableError)) throw error;
      return NEW_INSTALL_TOOL_SETTINGS;
    }
  }

  /** Saved settings for Settings reads and saves: throws on a damaged or unreadable file instead of returning defaults. */
  readSaved(): ToolSettings {
    const settings = this.readStrict();
    this.cached = settings;
    return settings;
  }

  /** True when Meridian approves this tool's requests for the person. */
  autoApproves(tool: ToolId): boolean {
    return this.get().approvals[tool] === "auto";
  }

  /** Apply a change and save it. Throws `ToolSettingsError` or `ToolSettingsUnreadableError`; nothing is saved then. */
  set(value: unknown): ToolSettings {
    const update = checkUpdate(value);
    const current = this.readSaved();
    return this.write({
      approvals: { ...current.approvals, ...update.approvals },
      passApiKeys: update.passApiKeys ?? current.passApiKeys,
    });
  }

  /**
   * Run at an install's first start with these settings. One from before them approved everything, so that
   * is saved as its setting and it behaves as it did.
   * A new install, and any install that already has a settings file, is left alone. Returns true
   * when the earlier behaviour was saved.
   */
  keepEarlierBehaviour(existingInstall: boolean): boolean {
    if (!existingInstall || mayExist(this.path)) return false;
    this.write(EARLIER_TOOL_SETTINGS);
    return true;
  }
}
