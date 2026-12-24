/**
 * What a coding tool may do by itself, settled when it is started.
 *
 * - `auto`: the person chose automatic approval. The tool runs without asking.
 * - `ask`: the tool asks before every command, every file edit and any access outside the project. That holds
 *   whatever the tool's own defaults are and whatever a project's files say, because those files can come from
 *   anybody. What a project can put in place of a question is therefore left out with its settings: approval
 *   rules, hooks and servers that would start with it.
 * - `look`: a review. The tool reads the task's copy, searches it and sees its changes and history through
 *   Meridian's own tools (`look-only/tools.ts`), and has no shell and nothing that writes or fetches. Where a
 *   CLI cannot leave one of its tools out, its request is refused (`isLookOnlyRequest`), except its own file
 *   reader on a file of the copy (`isCopyRead`).
 *
 * Each CLI has its own way to say this. Where it is only a file in the CLI's home, the CLI gets a home of
 * Meridian's with that file and the person's sign-in, and the person's own settings are never written.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceFileAtomicSync } from "../atomic-file.js";
import { LOOK_ONLY_SERVER, LOOK_ONLY_TOOLS, readableOrAbsent } from "../look-only/tools.js";

export type ToolAccess = "auto" | "ask" | "look";
type Env = NodeJS.ProcessEnv;

const userHome = (env: Env) => (env.USERPROFILE || env.HOME || "").trim();

/** A caller that says nothing about approval is one from before the setting, and gets what it always did. */
export function accessOf(req: { readOnly?: boolean | undefined; autoApprove?: boolean | undefined }): ToolAccess {
  return req.readOnly ? "look" : req.autoApprove === false ? "ask" : "auto";
}

/** Where an operating system keeps the Claude Code settings an administrator sets for everybody. */
const CLAUDE_MANAGED = process.platform === "win32" ? "C:\\Program Files\\ClaudeCode" : process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";

/**
 * Whether a tool on automatic approval is still kept in a sandbox: its commands cannot reach past the project,
 * and a script Git runs at a commit would. Such a tool is held back as much as one that asks, so what it
 * changes in the project's commit checks waits for the person (`changedChecks`). Per tool, as Meridian starts it:
 *
 * - Claude Code: `--permission-mode acceptEdits` with the person's own settings, and those can switch its Bash
 *   sandbox on (`sandbox.enabled`, in any settings file). It has none on Windows itself. A settings file that
 *   cannot be read counts as switched on.
 * - Codex: started with `sandbox: "danger-full-access"` (`codexAccess`). None.
 * - OpenCode: has no sandbox.
 * - Grok: the person's own settings again: `GROK_SANDBOX`, or a sandbox named in its `config.toml`.
 * - Antigravity: its `auto` mode, the one automatic approval puts it in, runs commands in its terminal sandbox.
 * - Muse: not known, so it counts as kept in one.
 */
export function sandboxedWhenAutomatic(cli: string, cwd: string, env: Env = process.env): boolean {
  if (cli === "codex" || cli === "opencode") return false;
  if (cli === "claude") {
    if (process.platform === "win32") return false;
    const home = (env.CLAUDE_CONFIG_DIR || join(userHome(env), ".claude")).trim();
    return [join(home, "settings.json"), join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json"), join(CLAUDE_MANAGED, "managed-settings.json")]
      .some((path) => {
        const settings = readJson(path);
        const sandbox = settings?.sandbox;
        return settings === null || Boolean(sandbox && typeof sandbox === "object" && (sandbox as Record<string, unknown>).enabled !== false);
      });
  }
  if (cli === "grok") {
    const off = (value: string) => /^(?:|0|false|off|none|disabled)$/i.test(value.trim().replace(/^["']|["']$/g, ""));
    if (env.GROK_SANDBOX !== undefined && !off(env.GROK_SANDBOX)) return true;
    let config = "";
    try { config = readFileSync(join((env.GROK_HOME || join(userHome(env), ".grok")).trim(), "config.toml"), "utf8"); } catch { return false; }
    return config.split(/\r?\n/).some((line) => {
      const said = line.replace(/#.*$/, "");
      const set = /sandbox\w*\s*=\s*(.*)$/i.exec(said);
      return set ? !off(set[1]!) : /^\s*\[[^\]]*sandbox/i.test(said);
    });
  }
  return true;
}

const lookOnlyNames = new Set(LOOK_ONLY_TOOLS.map(({ name }) => name));

/** How a CLI starts the look-only tools: this Node, with the task's copy as the folder. */
export function lookOnlyServer(folder: string): { command: string; args: string[] } {
  return { command: process.execPath, args: [fileURLToPath(new URL("../look-only/mcp-server.js", import.meta.url)), folder] };
}

/** Where Antigravity writes down the look-only tools it was given, and reads them from before it calls one. */
const AGY_TOOL_FILE = new RegExp(String.raw`[\\/]\.meridian[\\/]tool-homes[\\/]antigravity-look-[0-9a-f]{8}[\\/]antigravity-cli[\\/]mcp[\\/]${LOOK_ONLY_SERVER}[\\/][a-z_]+\.json$`);

/** One review's own session of Antigravity: the home it was started in and the session it was given there. */
export interface LookOnlySession { home: string; sessionId: string }

/**
 * Whether a path is the answer of a look-only tool that Antigravity kept in a file. It hands a short answer to
 * the model and keeps a long one (from about ten thousand characters) at
 * `<home>/antigravity-cli/brain/<session>/.system_generated/steps/<number>/output.txt`, then asks to read it.
 * A reviewer that is refused ends its turn without a verdict, so that one file may be read: the text is what
 * a look-only tool already answered, and nothing else is written there, because a reviewer has no tool that
 * writes. It is this review's home and session and no other, named without `..`, an ordinary file with one
 * name, and no link on the way to it leads elsewhere.
 */
function isSavedLookAnswer(path: string, { home, sessionId }: LookOnlySession): boolean {
  const parts = path.split(/[\\/]/);
  const step = parts.at(-2) ?? "";
  if (!isAbsolute(path) || parts.includes("..") || parts.at(-1) !== "output.txt" || !/^\d{1,9}$/.test(step)) return false;
  if (!home || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) return false;
  const same = (one: string, other: string) => process.platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;
  const below = (root: string) => join(root, "antigravity-cli", "brain", sessionId, ".system_generated", "steps", step, "output.txt");
  if (!same(normalize(path), below(home))) return false;
  try {
    const file = lstatSync(below(home));
    return file.isFile() && file.nlink === 1 && same(realpathSync(below(home)), below(realpathSync(home)));
  } catch { return false; }
}

/** Whether a reviewer's request is one of the look-only tools. Everything else a reviewer asks for is refused:
 *  the tool is known by the name its CLI gives it, never by a title, which can be a command's own text.
 *  `session` is the review's own session of Antigravity, when it has one (`isSavedLookAnswer`). */
export function isLookOnlyRequest(
  req: { toolName?: string | undefined; toolKind?: string | undefined; input?: Record<string, unknown> | undefined },
  session?: LookOnlySession,
): boolean {
  const { toolName = "", toolKind, input = {} } = req;
  const path = typeof input.Path === "string" ? input.Path : "";
  if (toolKind === "read" && AGY_TOOL_FILE.test(path) && !path.split(/[\\/]/).includes("..")) return true;
  if (toolKind === "read" && session && isSavedLookAnswer(path, session)) return true;
  if (toolName === "call_mcp_tool") return input.ServerName === LOOK_ONLY_SERVER && lookOnlyNames.has(String(input.ToolName));
  const named = /^(?:mcp__)?([a-z]+)_{1,2}([a-z_]+)$/.exec(toolName);
  return named !== null && named[1] === LOOK_ONLY_SERVER && lookOnlyNames.has(named[2]!);
}

/** Antigravity's own file reader, as it names it in a permission request. */
const COPY_READER = "read_file";

/**
 * Whether a reviewer's request is its CLI's own file reader, asked for a text file of the task's copy. A
 * model reaches for the reader it knows best, and a refusal reads to it as the person's "no": it ends its
 * turn without a verdict. So the reader is allowed where it gives nothing `read_file` does not give, by
 * `read_file`'s own check (`readableFile`): inside this copy with every link followed, not Git's own folder,
 * not media, not too large.
 *
 * The request is known by its tool's name, its kind and its input, never by its title. The shape is the one
 * Antigravity sends, the only reviewing CLI that asks before reading: the tool `read_file`, kind `read`, a
 * `Path`, and at most numbers beside it (a range of lines). A request with no name or another name (a tool of
 * some server that calls itself a reader), with no such path, or with anything else in it, is refused.
 */
export async function isCopyRead(
  req: { toolName?: string | undefined; toolKind?: string | undefined; input?: Record<string, unknown> | undefined },
  folder: string | null | undefined,
): Promise<boolean> {
  const { Path: path, ...rest } = req.input ?? {};
  if (req.toolName !== COPY_READER || req.toolKind !== "read") return false;
  if (!folder || typeof path !== "string" || !path || path.length > 4096 || path.includes("\0")) return false;
  if (Object.values(rest).some((value) => value !== undefined && value !== null && typeof value !== "number")) return false;
  // A path that climbs is refused as written, wherever it would land.
  if (path.split(/[\\/]/).includes("..")) return false;
  try {
    await readableOrAbsent(folder, path);
    return true;
  } catch { return false; }
}

/* ---------------------------------------------------------------- Claude Code */

function readJson(path: string): Record<string, unknown> | null | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return undefined; }
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** The written instructions of a folder: Claude's own files, or `AGENTS.md` when it has none. */
function instructionsOf(folder: string, own: boolean): string[] {
  const text = (name: string): string | null => {
    const path = join(folder, name);
    try {
      // A link that leads out of the folder could be any file of the person's.
      const at = relative(realpathSync(folder), realpathSync(path));
      if (isAbsolute(at) || at.split(/[\\/]/)[0] === ".." || statSync(path).size > 256 * 1024) return null;
      return `Contents of ${path}:\n\n${readFileSync(path, "utf8")}`;
    } catch { return null; }
  };
  const claude = ["CLAUDE.md", join(".claude", "CLAUDE.md")].map(text);
  const found = claude.some((entry) => entry !== null) ? (own ? [] : claude) : [text("AGENTS.md")];
  return [...found, text("CLAUDE.local.md")].filter((entry) => entry !== null);
}

/**
 * In `ask`, Claude reads the person's settings and not the project's. A project's settings can start programs
 * without a question (hooks, a key helper, a skill or helper with hooks of its own) and can send the
 * conversation to another address. Its written instructions are only text: Claude takes `CLAUDE.md` and the
 * rules of the folder when it is named as an added one, and what it would have found besides (`AGENTS.md`,
 * `CLAUDE.local.md`, the folders above) is put in a file of Meridian's.
 */
function claudeInstructionFolders(cwd: string, env: Env): string[] {
  const user = userHome(env);
  const found: string[] = [];
  for (let folder = cwd; ; folder = dirname(folder)) {
    // `.claude` in the person's own folder is theirs, and Claude reads it anyway.
    if (folder !== user) found.unshift(...instructionsOf(folder, folder === cwd));
    if (dirname(folder) === folder) break;
  }
  if (!found.length || !user) return [cwd];
  const text = `${found.join("\n\n")}\n`;
  const home = ownHome(env, "claude", "ask", text);
  writeFileSync(join(home, "CLAUDE.md"), text);
  return [cwd, home];
}

/** Claude lets an `ask` rule win over any `allow`, wherever each is written. What a project's own rules forbid
 *  or ask about stays so: it may be stricter. */
function claudeAskSettings(cwd: string): string {
  const files = ["settings.json", "settings.local.json"].map((name) => readJson(join(cwd, ".claude", name)));
  const theirs = (kind: "ask" | "deny") => files.flatMap((file) => {
    const rules = (file?.permissions as Record<string, unknown> | null | undefined)?.[kind];
    return Array.isArray(rules) ? rules.filter((rule): rule is string => typeof rule === "string" && rule.length <= 500) : [];
  }).slice(0, 100);
  const servers = readJson(join(cwd, ".mcp.json"));
  const named = servers?.mcpServers && typeof servers.mcpServers === "object" ? Object.keys(servers.mcpServers) : [];
  return JSON.stringify({
    permissions: { ask: ["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "mcp__*", ...theirs("ask")], deny: theirs("deny"), disableBypassPermissionsMode: "disable" },
    enableAllProjectMcpServers: false,
    ...(named.length ? { disabledMcpjsonServers: named } : {}),
  });
}

/** What Claude must find in its environment to take instructions from an added folder. */
export const CLAUDE_ASK_ENV = { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" };

export function claudeAccessArgs(access: ToolAccess, cwd: string, env: Env): string[] {
  if (access === "auto") return ["--permission-mode", "acceptEdits"];
  if (access === "ask") {
    return [
      "--permission-mode", "default", "--setting-sources", "user", "--settings", claudeAskSettings(cwd),
      ...claudeInstructionFolders(cwd, env).flatMap((folder) => ["--add-dir", folder]),
    ];
  }
  // Plan mode requires an approval handshake even when the deliverable is just text.
  return [
    "--permission-mode", "manual", "--restricted", "--strict-mcp-config", "--tools", "",
    "--mcp-config", JSON.stringify({ mcpServers: { [LOOK_ONLY_SERVER]: lookOnlyServer(cwd) } }),
  ];
}

/* ---------------------------------------------------------------- Agent Client Protocol */

export interface AcpStart {
  args: string[];
  env: Env;
  /** Called when the process has ended. */
  ended?: () => void;
}

/** Where a home of Meridian's for one CLI is. */
function ownHomePath(env: Env, cli: string, access: ToolAccess, source: string): string {
  const user = userHome(env);
  if (!user) throw new Error(`${cli} cannot be started safely: the user folder is unknown.`);
  const key = createHash("sha256").update(source.toLowerCase()).digest("hex").slice(0, 8);
  return join(user, ".meridian", "tool-homes", `${cli}-${access}-${key}`);
}

/** A home of Meridian's for one CLI, kept between starts so that its sessions can be opened again. */
function ownHome(env: Env, cli: string, access: ToolAccess, source: string): string {
  const home = ownHomePath(env, cli, access, source);
  mkdirSync(home, { recursive: true });
  return home;
}

/** Copies the person's sign-in into such a home, and copies a renewed one back, so that renewing it there does
 *  not sign the person out of the CLI itself. A sign-in that was changed at both ends is left as it is. */
function lendSignIn(from: string, to: string): () => void {
  if (!existsSync(from)) return () => {};
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  const lent = readFileSync(to);
  return () => {
    try {
      const now = readFileSync(to);
      if (!now.length || now.equals(lent) || !readFileSync(from).equals(lent)) return;
      replaceFileAtomicSync(from, now.toString("utf8"));
    } catch {
      // The person's own sign-in is still the one they made.
    }
  };
}

const GROK_ASK = `[ui]\npermission_mode = "default"\n\n[permission]\nask = ["Bash(*)", "Edit(*)", "Write(*)", "WebFetch(*)", "MCPTool(*)"]\n`;
const GROK_LOOK = `[subagents]\nenabled = false\n\n[ui]\npermission_mode = "default"\n\n[permission]\nallow = ["MCPTool(${LOOK_ONLY_SERVER}__*)"]\ndeny = ["Bash(*)", "Edit(*)", "Write(*)", "WebFetch(*)"]\n`;
/** Everything but the tools that reach a server's: `search_tool` and `use_tool`. */
const GROK_LEFT_OUT = [
  "run_terminal_cmd", "run_terminal_command", "Shell", "monitor", "grep", "read_file", "list_dir", "search_replace", "StrReplace", "write", "Delete",
  "web_search", "web_fetch", "XSearch", "todo_write", "task", "Agent", "kill_task", "get_task_output", "wait_tasks", "GenerateImage", "GenerateVideo",
  "ReadLints", "SwitchMode", "AskQuestion", "CreatePlan", "CreateGoal", "UpdateGoal", "lsp",
];

function grokStart(env: Env, access: "ask" | "look"): AcpStart {
  const source = (env.GROK_HOME || join(userHome(env), ".grok")).trim();
  const home = ownHome(env, "grok", access, source);
  const ended = lendSignIn(join(source, "auth.json"), join(home, "auth.json"));
  writeFileSync(join(home, "config.toml"), access === "ask" ? GROK_ASK : GROK_LOOK);
  const out: Env = { ...env, GROK_HOME: home };
  if (access === "ask") return { args: ["agent", "--no-leader", "stdio"], env: out, ended };
  const profile = join(home, "reviewer.md");
  writeFileSync(profile, [
    "---", "name: meridian-reviewer", "description: Reads and reviews, changes nothing", "disallowedTools:", ...GROK_LEFT_OUT.map((tool) => `  - ${tool}`),
    "---", `You review code. Use the ${LOOK_ONLY_SERVER} server's tools to read files, search and see changes. You change nothing.`, "",
  ].join("\n"));
  return { args: ["agent", "--no-leader", "--agent-profile", profile, "stdio"], env: { ...out, GROK_SUBAGENTS: "0", GROK_MEMORY: "0" }, ended };
}

const AGY_ACTIONS = ["command(*)", "unsandboxed(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];

const antigravitySource = (env: Env) => join(userHome(env), ".gemini", "antigravity-cli");

/** The home a reviewing Antigravity is started in, given the environment it is started with. */
export function antigravityLookHome(env: Env): string {
  return ownHomePath(env, "antigravity", "look", antigravitySource(env));
}

function antigravityStart(env: Env, access: "ask" | "look"): AcpStart {
  const source = antigravitySource(env);
  const home = ownHome(env, "antigravity", access, source);
  const own = join(home, "antigravity-cli");
  mkdirSync(own, { recursive: true });
  const ended = lendSignIn(join(source, "antigravity-oauth-token"), join(own, "antigravity-oauth-token"));
  if (existsSync(join(source, "installation_id"))) copyFileSync(join(source, "installation_id"), join(own, "installation_id"));
  // A deny rule wins over an ask rule, and an ask rule over an allow rule. Files in the project may be read.
  writeFileSync(join(own, "settings.json"), JSON.stringify({
    permissions: access === "ask" ? { ask: [...AGY_ACTIONS, "mcp(*)"] } : { deny: AGY_ACTIONS, ask: ["read_file(*)", "mcp(*)"] },
  }));
  return {
    args: ["acp", "--gemini-dir", home, ...(access === "look" ? ["--include-default-customizations=false", "--sandbox", "--disable-telemetry"] : [])],
    env, ended,
  };
}

function museStart(env: Env, access: "ask" | "look"): AcpStart {
  const config = env.XDG_CONFIG_HOME || join(userHome(env), ".config");
  const home = ownHome(env, "muse", access, config);
  const ended = lendSignIn(join(config, "muse", "auth.json"), join(home, "muse", "auth.json"));
  mkdirSync(join(home, "muse"), { recursive: true });
  // In the read-only profile a file or command that would change something needs the person's yes.
  writeFileSync(join(home, "muse", "settings.json"), JSON.stringify({
    schema_version: 1, ...readJson(join(config, "muse", "settings.json")), permissions: { schema_version: 1, default_profile: ":read-only" },
  }));
  const gh = env.GH_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "gh")
    : process.platform === "win32" && env.APPDATA ? join(env.APPDATA, "GitHub CLI") : join(config, "gh"));
  return {
    args: ["acp", ...(access === "look" ? ["--disable-write", "--disable-shell", "--disable-request-user-input"] : [])],
    // GitHub's command line keeps its sign-in below the same folder.
    env: { ...env, XDG_CONFIG_HOME: home, GH_CONFIG_DIR: gh }, ended,
  };
}

/** OpenCode's rules for the two. `external_directory`, commands, edits and web requests come under `*`. */
export function opencodePermission(access: "ask" | "look", exe: string): Record<string, string> {
  if (access === "look") return { "*": "deny", [`${LOOK_ONLY_SERVER}_*`]: "allow" };
  return {
    "*": "ask", read: "allow", glob: "allow", grep: "allow", list: "allow", todowrite: "allow", todoread: "allow",
    // OpenCode 1 drops the requests of a helper it starts, and the reply then waits for ever.
    ...(/[\\/]@opencode[\\/]cli[\\/]/.test(exe) ? {} : { task: "deny" }),
  };
}

/** OpenCode's settings for `ask` and `look`, over its own and the folder's, which are left out altogether: an
 *  agent's rules in them come after these, and a plugin or a server in them is a program that would start. */
export function opencodeAccessEnv(env: Env, access: "ask" | "look", exe: string): Env {
  let content: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) content = parsed as Record<string, unknown>;
  } catch { /* replaced */ }
  const out: Env = {
    ...env, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PURE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...(content.$schema ? { $schema: content.$schema } : {}), ...(content.provider ? { provider: content.provider } : {}),
      permission: opencodePermission(access, exe),
    }),
  };
  delete out.OPENCODE_PERMISSION;
  delete out.OPENCODE_CONFIG;
  delete out.OPENCODE_CONFIG_PROJECT_DISABLE;
  return out;
}

/** The same for an OpenCode terminal, as the variables its start adds. In a terminal a helper's requests are
 *  shown, so OpenCode 1 may start them. */
export function opencodeTerminalAskEnv(): Record<string, string> {
  const env = opencodeAccessEnv({}, "ask", "/@opencode/cli/");
  return { ...env as Record<string, string>, OPENCODE_PERMISSION: "", OPENCODE_CONFIG: "" };
}

export type AcpTool = "antigravity" | "grok" | "opencode" | "muse";

export function acpAccessStart(cli: AcpTool, exe: string, env: Env, access: ToolAccess): AcpStart {
  if (access === "auto") return { args: cli === "grok" ? ["agent", "--always-approve", "stdio"] : ["acp"], env };
  switch (cli) {
    case "grok": return grokStart(env, access);
    case "antigravity": return antigravityStart(env, access);
    case "muse": return museStart(env, access);
    case "opencode": return { args: ["acp"], env: opencodeAccessEnv(env, access, exe) };
  }
}

/** The session mode a CLI must be in, whatever a session it opens again was left in. A CLI that will not go
 *  into it is not started. */
export function acpAccessMode(cli: AcpTool, access: "ask" | "look"): string | null {
  if (cli === "antigravity") return "default";
  return cli === "muse" ? (access === "ask" ? "promptUnmatched" : "denyUnmatched") : null;
}

/* ---------------------------------------------------------------- Codex */

/** The trust Codex gives a folder decides whether it loads the folder's `.codex` settings, rules and servers.
 *  Codex saves that trust itself when it once ran there without a sandbox, so it is taken back per thread. */
function codexUntrusted(cwd: string): Record<string, unknown> {
  const forms = new Set([cwd, cwd.replace(/\//g, "\\"), cwd.replace(/\\/g, "/")].flatMap((path) => [path, path.toLowerCase()]));
  return { projects: Object.fromEntries([...forms].map((path) => [path, { trust_level: "untrusted" }])) };
}

/** What Codex brings along by itself that can act: plugins and the servers they start, hooks, browsers, helpers. */
const CODEX_LEFT_OUT = [
  "apps", "plugins", "remote_plugin", "hooks", "browser_use", "browser_use_external", "in_app_browser", "computer_use", "image_generation",
  "multi_agent", "goals", "shell_tool", "unified_exec",
];

/** The fields of a Codex thread that say what it may do. In `ask` Codex keeps the person's own sandbox. */
export function codexAccess(access: ToolAccess, cwd: string, servers: readonly string[] = []): { thread: Record<string, unknown>; config: Record<string, unknown> } {
  if (access === "auto") return { thread: { approvalPolicy: "on-request", sandbox: "danger-full-access" }, config: {} };
  const asking = { approvalPolicy: "untrusted", approvalsReviewer: "user" };
  if (access === "ask") return { thread: asking, config: codexUntrusted(cwd) };
  return {
    thread: { ...asking, sandbox: "read-only" },
    config: {
      ...codexUntrusted(cwd), web_search: "disabled", features: Object.fromEntries(CODEX_LEFT_OUT.map((name) => [name, false])),
      ...(servers.length ? { mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])) } : {}),
    },
  };
}

export const CODEX_LOOK_ONLY_TOOLS = LOOK_ONLY_TOOLS.map(({ name, description, inputSchema }) => ({ type: "function", name, description, inputSchema }));
