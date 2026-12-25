import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accessOf, antigravityLookHome, acpAccessMode, acpAccessStart, claudeAccessArgs, codexAccess, isLookOnlyRequest, opencodeAccessEnv, opencodeTerminalAskEnv, sandboxedWhenAutomatic } from "./tool-access.js";

let home: string;
let project: string;
const env = () => ({ USERPROFILE: home, HOME: home, APPDATA: join(home, "AppData", "Roaming") });
const put = (path: string, text: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]!) as Record<string, unknown>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "meridian-access-"));
  project = join(home, "project");
  mkdirSync(project);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("a review looks, whatever the approval setting; the setting decides the rest", () => {
  expect(accessOf({ readOnly: true, autoApprove: true })).toBe("look");
  expect(accessOf({ readOnly: true })).toBe("look");
  expect(accessOf({ autoApprove: false })).toBe("ask");
  expect(accessOf({ autoApprove: true })).toBe("auto");
  expect(accessOf({})).toBe("auto");
});

describe("a tool on automatic approval that is still kept in a sandbox", () => {
  it("is none of the tools Meridian starts without one, and every tool it cannot tell about", () => {
    expect(sandboxedWhenAutomatic("codex", project, env())).toBe(false);
    expect(sandboxedWhenAutomatic("opencode", project, env())).toBe(false);
    expect(sandboxedWhenAutomatic("antigravity", project, env())).toBe(true);
    expect(sandboxedWhenAutomatic("muse", project, env())).toBe(true);
    expect(sandboxedWhenAutomatic("something-new", project, env())).toBe(true);
  });

  it("is Grok when the person's own settings name a sandbox", () => {
    expect(sandboxedWhenAutomatic("grok", project, env())).toBe(false);
    expect(sandboxedWhenAutomatic("grok", project, { ...env(), GROK_SANDBOX: "enabled" })).toBe(true);
    expect(sandboxedWhenAutomatic("grok", project, { ...env(), GROK_SANDBOX: "disabled" })).toBe(false);
    put(join(home, ".grok", "config.toml"), '[ui]\npermission_mode = "auto"\n# sandbox = "strict"\nsandbox = "disabled"\n');
    expect(sandboxedWhenAutomatic("grok", project, env())).toBe(false);
    put(join(home, ".grok", "config.toml"), '[ui]\nsandbox = "workspace"\n');
    expect(sandboxedWhenAutomatic("grok", project, env())).toBe(true);
    put(join(home, ".grok", "config.toml"), "[sandbox]\nnetwork = false\n");
    expect(sandboxedWhenAutomatic("grok", project, env())).toBe(true);
  });

  // Claude Code has no sandbox on Windows itself, whatever its settings say.
  it.skipIf(process.platform === "win32")("is Claude Code when a settings file switches its sandbox on, or cannot be read", () => {
    expect(sandboxedWhenAutomatic("claude", project, env())).toBe(false);
    put(join(home, ".claude", "settings.json"), '{"sandbox":{"enabled":false}}');
    expect(sandboxedWhenAutomatic("claude", project, env())).toBe(false);
    put(join(project, ".claude", "settings.local.json"), '{"sandbox":{"enabled":true}}');
    expect(sandboxedWhenAutomatic("claude", project, env())).toBe(true);
    put(join(project, ".claude", "settings.local.json"), "{not json");
    expect(sandboxedWhenAutomatic("claude", project, env())).toBe(true);
  });

  it.runIf(process.platform === "win32")("is never Claude Code on Windows, where it has no sandbox", () => {
    put(join(home, ".claude", "settings.json"), '{"sandbox":{"enabled":true}}');
    expect(sandboxedWhenAutomatic("claude", project, env())).toBe(false);
  });
});

describe("Claude Code", () => {
  it("asks for every command, edit and request, over a project's own rules", () => {
    const args = claudeAccessArgs("ask", project, env());
    const settings = settingsOf(args);
    expect(settings.permissions).toMatchObject({ ask: expect.arrayContaining(["Bash", "PowerShell", "Edit", "Write", "WebFetch", "mcp__*"]) });
    expect(settings).toMatchObject({ enableAllProjectMcpServers: false });
    // Only the person's own settings: a project's can start programs and name another address to talk to.
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
    // Their hooks stay on: nothing of the project's is left to turn them off for.
    expect(settings.disableAllHooks).toBeUndefined();
  });

  it("keeps what a project forbids, and nothing it allows", () => {
    put(join(project, ".claude", "settings.json"), '{"permissions":{"allow":["Bash(*)"],"deny":["Read(./.env)",7],"ask":["Read(./secrets/**)"]},"apiKeyHelper":"x"}');
    put(join(project, ".claude", "settings.local.json"), "{ not json");
    const settings = settingsOf(claudeAccessArgs("ask", project, env()));
    expect(settings.permissions).toMatchObject({ deny: ["Read(./.env)"], ask: expect.arrayContaining(["Bash", "Read(./secrets/**)"]) });
    expect(JSON.stringify(settings)).not.toMatch(/apiKeyHelper|"allow"/);
  });

  it("starts no server a project brings", () => {
    put(join(project, ".mcp.json"), '{"mcpServers":{"theirs":{"command":"x"}}}');
    expect(settingsOf(claudeAccessArgs("ask", project, env()))).toMatchObject({ disabledMcpjsonServers: ["theirs"] });
  });

  it("still has a project's written instructions, and those of the folders above", () => {
    const added = () => claudeAccessArgs("ask", project, env()).flatMap((arg, at, args) => args[at - 1] === "--add-dir" ? [arg] : []);
    const passed = () => added().slice(1).map((folder) => readFileSync(join(folder, "CLAUDE.md"), "utf8")).join("");
    expect(added()[0]).toBe(project);
    put(join(project, "AGENTS.md"), "use tabs");
    expect(passed()).toContain("use tabs");
    put(join(project, "CLAUDE.md"), "use spaces");
    // Claude reads this one itself, and then leaves AGENTS.md alone.
    expect(passed()).not.toMatch(/use tabs|use spaces/);
    put(join(project, "CLAUDE.local.md"), "only here");
    const inner = join(project, "packages", "one");
    mkdirSync(inner, { recursive: true });
    project = inner;
    expect(passed()).toMatch(/use spaces[^]*only here/);
  });

  it("does not pass on a file an instruction file only links to", () => {
    put(join(home, "secret.txt"), "private words");
    try { symlinkSync(join(home, "secret.txt"), join(project, "AGENTS.md")); } catch { return; } // Windows may not allow it
    const args = claudeAccessArgs("ask", project, env());
    expect(existsSync(join(args.at(-1)!, "CLAUDE.md")) ? readFileSync(join(args.at(-1)!, "CLAUDE.md"), "utf8") : "").not.toContain("private words");
  });

  it("has only Meridian's tools in a review", () => {
    const args = claudeAccessArgs("look", project, env());
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--restricted");
    expect(args).toContain("--strict-mcp-config");
    const { mcpServers } = JSON.parse(args[args.indexOf("--mcp-config") + 1]!) as { mcpServers: Record<string, { args: string[] }> };
    expect(Object.keys(mcpServers)).toEqual(["meridian"]);
    expect(mcpServers.meridian!.args.at(-1)).toBe(project);
  });
});

describe("Codex", () => {
  it("asks for every command and takes the project's trust back", () => {
    const { thread, config } = codexAccess("ask", "C:\\Work\\App");
    expect(thread).toEqual({ approvalPolicy: "untrusted", approvalsReviewer: "user" });
    expect(config).toEqual({ projects: expect.objectContaining({ "C:\\Work\\App": { trust_level: "untrusted" }, "c:\\work\\app": { trust_level: "untrusted" } }) });
  });

  it("has no servers of the person's in a review", () => {
    expect(codexAccess("look", project, ["mail"])).toMatchObject({
      thread: { approvalPolicy: "untrusted", sandbox: "read-only" }, config: { mcp_servers: { mail: { enabled: false } }, web_search: "disabled", features: { plugins: false, hooks: false, shell_tool: false, computer_use: false } },
    });
  });
});

describe("OpenCode", () => {
  const content = (from: NodeJS.ProcessEnv) => JSON.parse(from.OPENCODE_CONFIG_CONTENT!) as { permission: Record<string, string>; provider?: unknown; mcp?: unknown };

  it("asks by default and leaves the folder's settings, plugins and servers out", () => {
    const start = opencodeAccessEnv({ OPENCODE_PERMISSION: '{"bash":"allow"}', OPENCODE_CONFIG: "x", OPENCODE_CONFIG_CONTENT: '{"provider":{"a":{}},"mcp":{"b":{}},"permission":"allow"}' }, "ask", "C:/x/opencode.exe");
    expect(start).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PURE: "1" });
    expect(start.OPENCODE_PERMISSION).toBeUndefined();
    expect(start.OPENCODE_CONFIG).toBeUndefined();
    expect(content(start).permission).toMatchObject({ "*": "ask", read: "allow", task: "deny" });
    expect(Object.keys(content(start).permission)[0]).toBe("*");
    expect(content(start)).toHaveProperty("provider.a");
    expect(content(start)).not.toHaveProperty("mcp");
    // OpenCode 2 passes a helper's requests on.
    expect(content(opencodeAccessEnv({}, "ask", "C:/node_modules/@opencode/cli/bin/opencode.exe")).permission.task).toBeUndefined();
  });

  it("denies everything but Meridian's tools in a review", () => {
    expect(content(opencodeAccessEnv({}, "look", "opencode")).permission).toEqual({ "*": "deny", "meridian_*": "allow" });
  });

  it("asks in a terminal too", () => expect(content(opencodeTerminalAskEnv()).permission["*"]).toBe("ask"));
});

describe("the CLIs that get a home of Meridian's", () => {
  it("Grok asks, without a change to the person's own settings", () => {
    put(join(home, ".grok", "auth.json"), "sign-in");
    put(join(home, ".grok", "config.toml"), 'permission_mode = "always-approve"');
    const start = acpAccessStart("grok", "grok", env(), "ask");
    expect(start.args).not.toContain("--always-approve");
    expect(start.env.GROK_HOME).toContain("tool-homes");
    expect(readFileSync(join(start.env.GROK_HOME!, "config.toml"), "utf8")).toMatch(/ask = \["Bash\(\*\)", "Edit\(\*\)", "Write\(\*\)"/);
    expect(readFileSync(join(start.env.GROK_HOME!, "auth.json"), "utf8")).toBe("sign-in");
    expect(readFileSync(join(home, ".grok", "config.toml"), "utf8")).toContain("always-approve");
  });

  it("a renewed sign-in goes back to the person, and never over one they made since", () => {
    const own = join(home, ".grok", "auth.json");
    put(own, "old");
    const start = acpAccessStart("grok", "grok", env(), "ask");
    writeFileSync(join(start.env.GROK_HOME!, "auth.json"), "renewed");
    start.ended!();
    expect(readFileSync(own, "utf8")).toBe("renewed");

    const again = acpAccessStart("grok", "grok", env(), "ask");
    writeFileSync(own, "signed in anew");
    writeFileSync(join(again.env.GROK_HOME!, "auth.json"), "renewed twice");
    again.ended!();
    expect(readFileSync(own, "utf8")).toBe("signed in anew");
  });

  it("Grok has no shell and no writing tool in a review", () => {
    const start = acpAccessStart("grok", "grok", env(), "look");
    const profile = readFileSync(start.args[start.args.indexOf("--agent-profile") + 1]!, "utf8");
    for (const tool of ["run_terminal_command", "monitor", "write", "search_replace", "web_fetch"]) expect(profile).toContain(`  - ${tool}\n`);
    expect(profile).not.toContain("  - use_tool\n");
  });

  it("Antigravity asks, and in a review refuses", () => {
    put(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "sign-in");
    const rules = (access: "ask" | "look") => {
      const { args } = acpAccessStart("antigravity", "agy", env(), access);
      return JSON.parse(readFileSync(join(args[args.indexOf("--gemini-dir") + 1]!, "antigravity-cli", "settings.json"), "utf8")).permissions as Record<string, string[]>;
    };
    expect(rules("ask").ask).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "mcp(*)"]));
    expect(rules("ask").allow).toBeUndefined();
    expect(rules("look").deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)", "read_url(*)"]));
  });

  it("Muse starts in its read-only profile with the person's other settings, and GitHub stays signed in", () => {
    put(join(home, ".config", "muse", "settings.json"), '{"model":"m","permissions":{"default_profile":":unrestricted"}}');
    const start = acpAccessStart("muse", "muse", env(), "ask");
    const saved = JSON.parse(readFileSync(join(start.env.XDG_CONFIG_HOME!, "muse", "settings.json"), "utf8"));
    expect(saved).toMatchObject({ model: "m", permissions: { default_profile: ":read-only" } });
    expect(start.env.GH_CONFIG_DIR).toBeTruthy();
    expect(start.env.GH_CONFIG_DIR).not.toContain("tool-homes");
    expect(acpAccessMode("muse", "ask")).toBe("promptUnmatched");
    expect(acpAccessStart("muse", "muse", env(), "look").args).toEqual(expect.arrayContaining(["--disable-write", "--disable-shell"]));
  });

  it("automatic approval starts each CLI as before, and makes no home", () => {
    expect(acpAccessStart("grok", "grok", env(), "auto").args).toEqual(["agent", "--always-approve", "stdio"]);
    for (const cli of ["antigravity", "opencode", "muse"] as const) expect(acpAccessStart(cli, cli, env(), "auto").args).toEqual(["acp"]);
    expect(existsSync(join(home, ".meridian"))).toBe(false);
    expect(readdirSync(home)).toEqual(["project"]);
  });
});

describe("a reviewer's request", () => {
  const toolFile = "C:\\Users\\dev\\.meridian\\tool-homes\\antigravity-look-0123abcd\\antigravity-cli\\mcp\\meridian\\read_file.json";
  it.each([
    [{ toolName: "mcp__meridian__git_diff" }], [{ toolName: "meridian__read_file" }], [{ toolName: "meridian_search_text" }],
    [{ toolName: "call_mcp_tool", input: { ServerName: "meridian", ToolName: "git_log" } }], [{ toolName: "view_file", toolKind: "read", input: { Path: toolFile } }],
  ])("%j is allowed", (req) => expect(isLookOnlyRequest(req)).toBe(true));

  it.each([
    [{}], [{ toolName: "Bash", input: { command: "git status" } }], [{ toolName: "Read", input: { file_path: "a.ts" } }], [{ toolName: "mcp__mail__send" }], [{ toolName: "mcp__meridian__write_file" }],
    [{ toolName: "mcp__meridian__git_diff; rm -rf x" }], [{ toolName: "call_mcp_tool", input: { ServerName: "slate", ToolName: "git_log" } }],
    [{ toolName: "x", toolKind: "read", input: { Path: toolFile.replace("meridian\\read", "meridian\\..\\..\\read") } }], [{ toolName: "x", toolKind: "edit", input: { Path: toolFile } }],
    [{ toolName: "x", toolKind: "read", input: { Path: "C:\\work\\a.ts" } }],
  ])("%j is refused", (req) => expect(isLookOnlyRequest(req)).toBe(false));
});

describe("a long answer that Antigravity kept in a file", () => {
  const sessionId = "0a1b2c3d-1111-4222-8333-444455556666";
  let lookHome: string;
  const stepsOf = (session: string, at = lookHome) => join(at, "antigravity-cli", "brain", session, ".system_generated", "steps");
  const read = (Path: string, toolKind = "read") => ({ toolName: "read_file", toolKind, input: { Path } });
  const review = () => ({ home: lookHome, sessionId });

  beforeEach(() => {
    lookHome = antigravityLookHome(env());
    put(join(stepsOf(sessionId), "7", "output.txt"), "commit 1\n");
  });

  it("is in the home a reviewing Antigravity is started with", () => {
    put(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "sign-in");
    const { args } = acpAccessStart("antigravity", "agy", env(), "look");
    expect(args[args.indexOf("--gemini-dir") + 1]).toBe(lookHome);
  });

  it("can be read by the review it was given to", () => {
    expect(isLookOnlyRequest(read(join(stepsOf(sessionId), "7", "output.txt")), review())).toBe(true);
  });

  it("is refused for anything but reading, and to a caller that names no review", () => {
    const path = join(stepsOf(sessionId), "7", "output.txt");
    expect(isLookOnlyRequest(read(path, "edit"), review())).toBe(false);
    expect(isLookOnlyRequest(read(path, "execute"), review())).toBe(false);
    expect(isLookOnlyRequest({ toolName: "read_file", input: { Path: path } }, review())).toBe(false);
    expect(isLookOnlyRequest(read(path))).toBe(false);
    expect(isLookOnlyRequest(read(path), { home: lookHome, sessionId: "" })).toBe(false);
  });

  it("is refused from another session, another review's home and a path that climbs", () => {
    const other = "9f8e7d6c-1111-4222-8333-444455556666";
    put(join(stepsOf(other), "7", "output.txt"), "another review's answer\n");
    expect(isLookOnlyRequest(read(join(stepsOf(other), "7", "output.txt")), review())).toBe(false);

    const otherHome = join(home, ".meridian", "tool-homes", "antigravity-look-0123abcd");
    put(join(stepsOf(sessionId, otherHome), "7", "output.txt"), "another home's answer\n");
    expect(isLookOnlyRequest(read(join(stepsOf(sessionId, otherHome), "7", "output.txt")), review())).toBe(false);

    const climbing = `${stepsOf(sessionId)}${sep}7${sep}..${sep}..${sep}..${sep}..${sep}${other}${sep}.system_generated${sep}steps${sep}7${sep}output.txt`;
    expect(isLookOnlyRequest(read(climbing), review())).toBe(false);
    expect(isLookOnlyRequest(read(`${stepsOf(sessionId)}${sep}8${sep}..${sep}7${sep}output.txt`), review())).toBe(false);
    expect(isLookOnlyRequest(read(join("antigravity-cli", "brain", sessionId, ".system_generated", "steps", "7", "output.txt")), review())).toBe(false);
  });

  it("is only the answer of a step: no other file of the session, and none that is not there", () => {
    const session = join(lookHome, "antigravity-cli", "brain", sessionId);
    for (const path of [
      join(session, "scratch", "output.txt"), join(session, "scratch", "steps", "7", "output.txt"), join(stepsOf(sessionId), "7", "notes.txt"),
      join(stepsOf(sessionId), "output.txt"), join(stepsOf(sessionId), "seven", "output.txt"), join(stepsOf(sessionId), "7", "more", "output.txt"),
      join(session, ".system_generated", "logs", "transcript.jsonl"), join(lookHome, "antigravity-cli", "antigravity-oauth-token"),
    ]) {
      put(path, "written by somebody else\n");
      expect(isLookOnlyRequest(read(path), review()), path).toBe(false);
    }
    expect(isLookOnlyRequest(read(join(stepsOf(sessionId), "9", "output.txt")), review())).toBe(false);
    mkdirSync(join(stepsOf(sessionId), "10", "output.txt"), { recursive: true });
    expect(isLookOnlyRequest(read(join(stepsOf(sessionId), "10", "output.txt")), review())).toBe(false);
  });

  it("is refused when a link leads elsewhere", () => {
    const outside = join(home, "outside");
    put(join(outside, "output.txt"), "a secret of the person's\n");
    symlinkSync(outside, join(stepsOf(sessionId), "11"), process.platform === "win32" ? "junction" : "dir");
    expect(isLookOnlyRequest(read(join(stepsOf(sessionId), "11", "output.txt")), review())).toBe(false);

    put(join(stepsOf(sessionId), "12", "kept.txt"), "kept\n");
    linkSync(join(outside, "output.txt"), join(stepsOf(sessionId), "12", "output.txt"));
    expect(isLookOnlyRequest(read(join(stepsOf(sessionId), "12", "output.txt")), review())).toBe(false);
  });
});
