/**
 * What the Bridge decides about a `POST /pty/start` before the Runtime gets it.
 *
 * The UI sends the runtime's usual body (`id`, `program`, `cwd`, `model`, ...)
 * plus an optional `account_id` and/or `profile_id`. When an explicit account
 * or profile accountRef is requested, it is resolved to that account's credential
 * home, which goes into the forwarded `env` — `{ CLAUDE_CONFIG_DIR }` for the
 * claude program, `{ CODEX_HOME }` for codex.
 *
 * The page is not trusted with what decides how a program runs: an `env` it
 * sends is dropped whole and only the rules here fill one, a permission mode
 * that skips prompts needs the person's setting, and the paid fast lane is
 * Codex's alone.
 *
 * If a requested account cannot be resolved, bound, or mismatches the program,
 * resolution fails with a typed actionable error (PtyAccountResolutionError)
 * so runtime spawn is prevented. Default-home launch without account injection
 * is preserved ONLY when no account was requested (or deliberate null/default).
 * For Claude accounts whose home holds `oauth-token.txt`, `CLAUDE_CODE_OAUTH_TOKEN`
 * is forwarded alongside `CLAUDE_CONFIG_DIR`; token values are never logged or
 * returned by any route.
 *
 * Every claude start also gets `DISABLE_AUTOUPDATER=1`. A tile stays open for
 * days; Claude Code's own updater compares the version the tile is running with
 * the newest release, so an old tile reinstalls the global package on every
 * check even when the disk already holds that release, and `claude` vanishes
 * for a moment under scheduled jobs. Updates
 * come from the Fleet / CLI Updates panel instead.
 */
import {
  type AccountBindingRegistry,
  bindAccountRuntime,
  readClaudeSetupToken,
} from "./account-auth.js";
import { isAccountId } from "./account-types.js";
import { isSccacheEnabled, resolveSccacheWrapper } from "./child-env.js";
import { legacyModelUpgrade } from "./model-defaults-policy.js";
import type { ProfilesDocument } from "./profiles.js";
import type { ToolSettings } from "./tool-settings.js";
import { opencodeTerminalAskEnv } from "./project-chat/tool-access.js";

export class PtyAccountResolutionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "ACCOUNT_RESOLUTION_FAILED") {
    super(message);
    this.name = "PtyAccountResolutionError";
    this.status = status;
    this.code = code;
  }
}

export interface PtyStartInjectionDeps {
  readonly loadProfiles: () => Promise<ProfilesDocument | null>;
  readonly bindings: AccountBindingRegistry | undefined;
  readonly log?: (message: string) => void;
  /** Override host `sccache` availability check (tests). */
  readonly sccacheAvailable?: boolean;
  /** Approval prompts and key passing, as the person set them. Absent: the body is
   *  forwarded without them and the Runtime uses its own defaults (ask, remove keys). */
  readonly toolSettings?: () => ToolSettings;
}

/** The terminal tools the Runtime can start with approval prompts off. `permission_mode` tells it which. */
const NO_PROMPT_TERMINAL_PROGRAMS: ReadonlySet<string> = new Set(["codex", "grok", "antigravity", "muse"]);

/** Claude Code's permission modes a page may ask for whatever the setting. The empty one is Claude Code's own choice. */
const CLAUDE_ASKING_MODES: ReadonlySet<unknown> = new Set(["", "default", "plan", "acceptEdits"]);
/** The ones that run without asking: only for a person who has Claude Code approve automatically. */
const CLAUDE_NO_PROMPT_MODES: ReadonlySet<unknown> = new Set(["bypassPermissions", "dontAsk"]);

function claudePermissionMode(requested: unknown, settings: ToolSettings): string {
  const allowed = CLAUDE_ASKING_MODES.has(requested) ||
    (settings.approvals.claude === "auto" && CLAUDE_NO_PROMPT_MODES.has(requested));
  return allowed ? requested as string : "default";
}

/** Programs whose paid fast lane a person can switch on (`FAST_CAPABLE_HARNESSES` in the UI). The Runtime knows a flag for
 *  Claude Code too, which would only bill more. */
const FAST_LANE_PROGRAMS: ReadonlySet<string> = new Set(["codex"]);

/** Fields the Runtime hands to the program as arguments of their own. */
const ARGUMENT_FIELDS = ["id", "model", "effort", "resume"] as const;

/**
 * The fields of a start request the person's settings decide. They are always written over whatever
 * the page sent, so a page cannot switch a tool's prompts off or ask for keys by itself.
 * A Claude Code terminal keeps the permission mode it asks for, unless that mode skips prompts and the person has not
 * chosen automatic approval. An OpenCode terminal is told what to ask about in its environment (`opencodeTerminalAskEnv`).
 */
export function toolSettingsForPtyStart(program: string, settings: ToolSettings, requestedMode?: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    pass_api_keys: settings.passApiKeys,
    // A Runtime from before 0.4.1 can still answer Claude's old cost question. It is never told to.
    answer_cost_prompt: false,
  };
  if (NO_PROMPT_TERMINAL_PROGRAMS.has(program)) {
    const tool = program as keyof ToolSettings["approvals"];
    fields.permission_mode = settings.approvals[tool] === "auto" ? "bypassPermissions" : "default";
  } else if (program === "claude") {
    fields.permission_mode = claudePermissionMode(requestedMode, settings);
  }
  return fields;
}

const ENV_BY_PROGRAM: Readonly<Record<string, string>> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Returns the body to forward. Identity (the same Buffer) means "unchanged".
 */
export async function injectAccountIntoPtyStart(
  body: Buffer,
  deps: PtyStartInjectionDeps,
): Promise<Buffer> {
  const log = deps.log ?? ((message: string) => console.log(message));

  let requested: unknown;
  try {
    requested = JSON.parse(body.toString("utf8"));
  } catch { /* refused below */ }
  // Never forwarded: the Runtime also reads a start written as a list of values, which none of these rules would see.
  if (!isPlainObject(requested)) throw new PtyAccountResolutionError("The terminal start must be a JSON object.", 400, "bad_request");
  for (const field of ARGUMENT_FIELDS) {
    const value = requested[field];
    // `--resume` takes an optional value, so a tool would read such a text as a switch: one that skips its prompts, say.
    if (typeof value === "string" && value.trimStart().startsWith("-")) {
      throw new PtyAccountResolutionError(`${field} cannot start with "-".`, 400, "bad_request");
    }
  }

  const program = typeof requested.program === "string" ? requested.program.trim().toLowerCase() : "";

  /** The child's extra environment: filled by the rules below and by nothing in the request. */
  const env: Record<string, string> = {};
  const { env: sentEnv, ...withoutEnv } = requested;
  let parsed: Record<string, unknown> = sentEnv === undefined ? requested : withoutEnv;
  /** The body to forward: the bytes that came when no rule changed anything. */
  const forward = (): Buffer => {
    if (Object.keys(env).length > 0) parsed = { ...parsed, env };
    return parsed === requested ? body : Buffer.from(JSON.stringify(parsed), "utf8");
  };
  const skip = (why: string): Buffer => {
    log(`[bridge] pty/start: forwarding without account injection (${why})`);
    return forward();
  };

  if (requested.fast !== undefined && requested.fast !== false && !FAST_LANE_PROGRAMS.has(program)) {
    parsed = { ...parsed, fast: false };
  }
  // Claude Code gets its first message as an argument. The space keeps one that starts with "-" a message.
  if (program === "claude" && typeof requested.kickoff === "string" && requested.kickoff.startsWith("-")) {
    parsed = { ...parsed, kickoff: ` ${requested.kickoff}` };
  }
  // Resolve legacy ids and blank Antigravity selections before forwarding.
  if (requested.model === undefined || typeof requested.model === "string") {
    const model = legacyModelUpgrade(program, requested.model);
    if (model !== requested.model) {
      const previous = requested.model?.trim() ? `retired model "${requested.model}"` : "blank model";
      log(`[bridge] pty/start: ${previous} launches as "${model}"`);
      parsed = { ...parsed, model };
    }
  }
  if (deps.toolSettings) {
    const settings = deps.toolSettings();
    parsed = { ...parsed, ...toolSettingsForPtyStart(program, settings, requested.permission_mode) };
    if (program === "opencode" && settings.approvals.opencode === "ask") Object.assign(env, opencodeTerminalAskEnv());
  }
  if (program === "claude") env.DISABLE_AUTOUPDATER = "1";
  const sccacheWrapper = deps.sccacheAvailable === true
    ? "sccache"
    : deps.sccacheAvailable === false
      ? null
      : (isSccacheEnabled() ? resolveSccacheWrapper() : null);
  // The person's own wrapper, set where the Bridge runs, comes before Meridian's.
  const rustcWrapper = process.env.RUSTC_WRAPPER?.trim() || sccacheWrapper;
  if (rustcWrapper) env.RUSTC_WRAPPER = rustcWrapper;
  const envKey = ENV_BY_PROGRAM[program];

  // The account comes from `account_id` (the tile's Account dropdown) first;
  // a `profile_id` whose profile carries an accountRef is the fallback.
  const accountIdRaw = parsed.account_id;
  if (accountIdRaw !== undefined && accountIdRaw !== null && typeof accountIdRaw !== "string") {
    throw new PtyAccountResolutionError("account_id is not a string");
  }
  const explicitAccount =
    typeof accountIdRaw === "string" && accountIdRaw.trim().length > 0 ? accountIdRaw.trim() : "";
  const profileId = parsed.profile_id;
  if (profileId !== undefined && profileId !== null && typeof profileId !== "string") {
    throw new PtyAccountResolutionError("profile_id is not a string");
  }
  const hasProfile = typeof profileId === "string" && profileId.trim().length > 0;
  if (!explicitAccount && !hasProfile) {
    return skip("no profile_id or account_id");
  }
  if (explicitAccount && envKey === undefined) {
    throw new PtyAccountResolutionError(`program "${program || "?"}" takes no account home`);
  }

  let accountRef: string;
  let source: string;
  if (explicitAccount) {
    accountRef = explicitAccount;
    source = `account_id "${accountRef}"`;
    if (!isAccountId(accountRef)) {
      throw new PtyAccountResolutionError(`unknown account "${accountRef}"`);
    }
  } else {
    let profiles: ProfilesDocument | null;
    try {
      profiles = await deps.loadProfiles();
    } catch (error) {
      throw new PtyAccountResolutionError(
        `profiles unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const profile = profiles?.profiles.find((item) => item.id === profileId);
    if (!profile) {
      throw new PtyAccountResolutionError(`unknown profile "${profileId}"`);
    }
    if (profile.harness !== program) {
      throw new PtyAccountResolutionError(
        `profile "${profileId}" is a ${profile.harness} profile; program is ${program}`,
      );
    }
    accountRef = profile.accountRef?.trim() ?? "";
    source = `profile "${profileId}"`;
    if (accountRef.length === 0) {
      return skip(`profile "${profileId}" has no accountRef`);
    }
    if (envKey === undefined) {
      throw new PtyAccountResolutionError(`program "${program || "?"}" takes no account home`);
    }
    if (!isAccountId(accountRef)) {
      throw new PtyAccountResolutionError(
        `profile "${profileId}" names unknown account "${accountRef}"`,
      );
    }
  }
  if (!deps.bindings) {
    throw new PtyAccountResolutionError("account bindings unavailable");
  }

  let home: string;
  try {
    const bound = bindAccountRuntime(accountRef, deps.bindings);
    if (bound.selector !== envKey) {
      throw new PtyAccountResolutionError(
        `account "${accountRef}" is a ${bound.provider} account; program is ${program}`,
      );
    }
    home = bound.home;
  } catch (error) {
    if (error instanceof PtyAccountResolutionError) throw error;
    throw new PtyAccountResolutionError(
      `account "${accountRef}" home unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  env[envKey] = home;
  const setupToken = program === "claude" ? readClaudeSetupToken(home) : null;
  if (setupToken) env.CLAUDE_CODE_OAUTH_TOKEN = setupToken;
  parsed = { ...parsed, account_id: accountRef };
  log(`[bridge] pty/start: ${source} → ${envKey} from account "${accountRef}"`);
  return forward();
}
