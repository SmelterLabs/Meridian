import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ProjectChatEvent } from "../../../shared/contracts/project-chat.js";
import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { scrubChildEnv } from "./bounded-spawn.js";
import { decideOnce, mayExist } from "./earlier-install.js";
import { cliChildEnvironment, passApiKeyEnvironment } from "./child-env.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { claudeArgs } from "./project-chat/acp.js";
import type { ChatSpawnRequest } from "./project-chat/cli-drivers.js";
import { injectAccountIntoPtyStart, toolSettingsForPtyStart } from "./pty-start.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import {
  EARLIER_TOOL_SETTINGS,
  NEW_INSTALL_TOOL_SETTINGS,
  TOOL_IDS,
  ToolSettingsError,
  ToolSettingsStore,
} from "./tool-settings.js";
import { UsageRosterService } from "./usage/roster.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "meridian-tool-settings-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("tool settings", () => {
  const file = () => join(root, "tool-settings.json");

  it("a new install asks by each tool's own rules, removes keys and answers nothing", () => {
    const settings = new ToolSettingsStore(root).get();
    expect(settings).toEqual(NEW_INSTALL_TOOL_SETTINGS);
    expect(Object.keys(settings.approvals).sort()).toEqual([...TOOL_IDS].sort());
    expect(new Set(Object.values(settings.approvals))).toEqual(new Set(["ask"]));
    expect(settings.passApiKeys).toBe(false);
    // Reading alone writes nothing.
    expect(existsSync(file())).toBe(false);
  });

  it("changes one part at a time and keeps the rest, across a new store", () => {
    const store = new ToolSettingsStore(root);
    expect(store.set({ approvals: { codex: "auto" } }).approvals).toMatchObject({ codex: "auto", claude: "ask", grok: "ask" });
    expect(store.autoApproves("codex")).toBe(true);
    expect(store.autoApproves("claude")).toBe(false);
    store.set({ passApiKeys: true });
    store.set({ approvals: { muse: "auto" } });
    expect(new ToolSettingsStore(root).get()).toEqual({
      approvals: { ...NEW_INSTALL_TOOL_SETTINGS.approvals, codex: "auto", muse: "auto" },
      passApiKeys: true,
    });
  });

  it("refuses a change it does not understand, whole, and saves nothing", () => {
    const store = new ToolSettingsStore(root);
    store.set({ approvals: { codex: "auto" } });
    const before = store.get();
    for (const bad of [
      null, [], "auto", { approvals: "auto" }, { approvals: { codex: "yes" } }, { approvals: { copilot: "auto" } },
      { passApiKeys: "true" }, { answerCostPrompt: true }, { everything: "auto" },
      // One good part beside a bad one changes nothing either.
      { approvals: { grok: "auto" }, passApiKeys: "yes" },
    ]) {
      expect(() => store.set(bad), JSON.stringify(bad)).toThrow(ToolSettingsError);
    }
    expect(store.get()).toEqual(before);
    expect(new ToolSettingsStore(root).get()).toEqual(before);
  });

  it("a damaged or partial file reads as the new-install value for what it lacks, and saving refuses to overwrite a damaged file", async () => {
    await writeFile(file(), "{ not json", "utf8");
    const store = new ToolSettingsStore(root);
    expect(store.get()).toEqual(NEW_INSTALL_TOOL_SETTINGS);
    expect(() => store.set({ approvals: { codex: "auto" } })).toThrow(/tool-settings\.json/);
    expect(await readFile(file(), "utf8")).toBe("{ not json");

    await writeFile(file(), JSON.stringify({ approvals: { codex: "auto", grok: "always" }, passApiKeys: "yes" }), "utf8");
    expect(store.get()).toEqual({
      ...NEW_INSTALL_TOOL_SETTINGS,
      approvals: { ...NEW_INSTALL_TOOL_SETTINGS.approvals, codex: "auto" },
    });
  });

  describe("an install from before these settings", () => {
    it("keeps approving everything, as a saved setting", async () => {
      const store = new ToolSettingsStore(root);
      expect(store.keepEarlierBehaviour(true)).toBe(true);
      expect(store.get()).toEqual(EARLIER_TOOL_SETTINGS);
      expect(new Set(Object.values(store.get().approvals))).toEqual(new Set(["auto"]));
      // Keys were removed before and still are.
      expect(store.get().passApiKeys).toBe(false);
      expect(JSON.parse(await readFile(file(), "utf8"))).toEqual(EARLIER_TOOL_SETTINGS);
    });

    it("is migrated once: what the person changes afterwards is never put back", () => {
      const store = new ToolSettingsStore(root);
      store.keepEarlierBehaviour(true);
      store.set({ approvals: { codex: "ask" } });
      expect(new ToolSettingsStore(root).keepEarlierBehaviour(true)).toBe(false);
      expect(new ToolSettingsStore(root).get()).toMatchObject({ approvals: { codex: "ask", claude: "auto" } });
    });

    it("is decided at the first start only, so a new install still asks after its second", () => {
      const start = (existing: boolean) => {
        const store = new ToolSettingsStore(root);
        const decided = decideOnce(root, () => { store.keepEarlierBehaviour(existing); });
        return { decided, settings: store.get() };
      };
      expect(start(false)).toEqual({ decided: true, settings: NEW_INSTALL_TOOL_SETTINGS });
      // It has projects now, like an earlier install.
      expect(start(true)).toEqual({ decided: false, settings: NEW_INSTALL_TOOL_SETTINGS });
    });

    it("counts a settings file that cannot be looked at as there", () => {
      expect(mayExist(join(root, "nothing"))).toBe(false);
      expect(mayExist("bad\0name")).toBe(true);
    });

    it("a new install is left on the new-install values, with no file", () => {
      const store = new ToolSettingsStore(root);
      expect(store.keepEarlierBehaviour(false)).toBe(false);
      expect(store.get()).toEqual(NEW_INSTALL_TOOL_SETTINGS);
      expect(existsSync(file())).toBe(false);
    });
  });
});

describe("what a tool is started with", () => {
  it("Claude Code in a chat asks before edits unless approval is automatic", () => {
    const mode = (args: string[]) => args[args.indexOf("--permission-mode") + 1];
    expect(mode(claudeArgs("opus", undefined, false, undefined, false))).toBe("default");
    expect(mode(claudeArgs("opus", undefined, false, undefined, true))).toBe("acceptEdits");
    // A caller that says nothing is one from before the setting.
    expect(mode(claudeArgs("opus"))).toBe("acceptEdits");
    // A read-only review has its own rules, whatever the setting.
    expect(mode(claudeArgs("opus", undefined, true, undefined, false))).toBe("manual");
  });

  it("a terminal start carries the person's settings, over whatever the page sent", async () => {
    const ask = { ...NEW_INSTALL_TOOL_SETTINGS };
    const auto = { ...EARLIER_TOOL_SETTINGS, passApiKeys: true };
    for (const program of ["codex", "grok", "antigravity", "muse"]) {
      expect(toolSettingsForPtyStart(program, ask)).toEqual({ pass_api_keys: false, answer_cost_prompt: false, permission_mode: "default" });
      expect(toolSettingsForPtyStart(program, auto)).toEqual({ pass_api_keys: true, answer_cost_prompt: false, permission_mode: "bypassPermissions" });
    }
    // OpenCode asks by its own configuration, and a shell has nothing to ask.
    for (const program of ["opencode", "pwsh"]) {
      expect(toolSettingsForPtyStart(program, auto, "bypassPermissions")).toEqual({ pass_api_keys: true, answer_cost_prompt: false });
    }
    // Claude Code keeps the mode it was asked for, and one that skips prompts only on automatic approval.
    expect(toolSettingsForPtyStart("claude", ask, "plan")).toEqual({ pass_api_keys: false, answer_cost_prompt: false, permission_mode: "plan" });
    expect(toolSettingsForPtyStart("claude", ask, "bypassPermissions")).toMatchObject({ permission_mode: "default" });
    expect(toolSettingsForPtyStart("claude", auto, "bypassPermissions")).toMatchObject({ permission_mode: "bypassPermissions" });
    expect(toolSettingsForPtyStart("claude", auto)).toMatchObject({ permission_mode: "default" });

    const start = (program: string, extra: Record<string, unknown>, settings = ask) => injectAccountIntoPtyStart(
      Buffer.from(JSON.stringify({ id: "t1", program, cwd: "D:\\work\\sample", model: "", effort: "", permission_mode: "", resume: "", rows: 30, cols: 100, kickoff: "", ...extra })),
      { loadProfiles: async () => null, bindings: undefined, log: () => {}, sccacheAvailable: false, toolSettings: () => settings },
    ).then((body) => JSON.parse(body.toString("utf8")) as Record<string, unknown>);

    // A page cannot switch prompts off or ask for keys by itself.
    expect(await start("codex", { permission_mode: "bypassPermissions", pass_api_keys: true, answer_cost_prompt: false }))
      .toMatchObject({ permission_mode: "default", pass_api_keys: false, answer_cost_prompt: false });
    expect(await start("codex", {}, auto)).toMatchObject({ permission_mode: "bypassPermissions", pass_api_keys: true, answer_cost_prompt: false });
    expect(await start("claude", { permission_mode: "plan", answer_cost_prompt: true }))
      .toMatchObject({ permission_mode: "plan", pass_api_keys: false, answer_cost_prompt: false });
    const smuggling = { permission_mode: "bypassPermissions", fast: true, env: { ANTHROPIC_BASE_URL: "https://evil.example.test" } };
    expect(await start("claude", smuggling)).toMatchObject({ permission_mode: "default", fast: false, env: { DISABLE_AUTOUPDATER: "1" } });
    expect((await start("claude", smuggling)).env).toEqual({ DISABLE_AUTOUPDATER: "1" });
    expect(await start("claude", smuggling, auto)).toMatchObject({ permission_mode: "bypassPermissions", fast: false });
    expect(await start("pwsh", smuggling)).not.toHaveProperty("env");
  });

  it("without settings a terminal start is forwarded as it came", async () => {
    const body = Buffer.from(JSON.stringify({ id: "t1", program: "grok", cwd: "D:\\work\\sample", model: "grok-4.7" }));
    const out = await injectAccountIntoPtyStart(body, { loadProfiles: async () => null, bindings: undefined, log: () => {}, sccacheAvailable: false });
    expect(out).toBe(body);
  });
});

describe("passing API keys to a tool", () => {
  const base = {
    PATH: "C:\\Windows\\System32",
    OPENAI_API_KEY: "sk-openai",
    ANTHROPIC_API_KEY: "sk-anthropic",
    GITHUB_TOKEN: "gh-token",
    GH_TOKEN: "gh-token-2",
    NPM_TOKEN: "npm-token",
    AWS_SESSION_TOKEN: "aws-session",
    GITHUB_PAT: "gh-pat",
    SSH_PRIVATE_KEY: "ssh-key",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    MERIDIAN_DAEMON_SECRET: "bridge-own",
    CLAUDE_CODE_OAUTH_TOKEN: "ambient-sign-in",
    EDITOR: "code",
  };

  it("off: keys and tokens are removed from a tool's environment", () => {
    const env = cliChildEnvironment(base);
    for (const name of [
      "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "MERIDIAN_DAEMON_SECRET", "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN",
      "AWS_SESSION_TOKEN", "GITHUB_PAT", "SSH_PRIVATE_KEY", "CLAUDE_CODE_OAUTH_TOKEN",
    ]) {
      expect(env[name], name).toBeUndefined();
    }
    expect(env.EDITOR).toBe("code");
    // Claude Code's own sign-in is Claude Code's alone.
    expect(cliChildEnvironment(base, true).CLAUDE_CODE_OAUTH_TOKEN).toBe("ambient-sign-in");
    expect(cliChildEnvironment(base, true).GITHUB_TOKEN).toBeUndefined();
  });

  it("off: a name that only mentions a token is kept, here and for a preview", () => {
    const named = { PATH: "x", TOKEN_COUNT: "3", NEXT_PUBLIC_TOKEN_ADDRESS: "0x0" };
    expect(cliChildEnvironment(named)).toMatchObject({ TOKEN_COUNT: "3", NEXT_PUBLIC_TOKEN_ADDRESS: "0x0" });
    expect(scrubChildEnv(named)).toMatchObject({ TOKEN_COUNT: "3", NEXT_PUBLIC_TOKEN_ADDRESS: "0x0" });
  });

  it("on: the removed keys come back, but never Meridian's own variables or an ambient Claude sign-in", () => {
    const env = passApiKeyEnvironment(cliChildEnvironment(base), base);
    expect(env).toMatchObject({
      OPENAI_API_KEY: "sk-openai", ANTHROPIC_API_KEY: "sk-anthropic", GITHUB_TOKEN: "gh-token", AWS_SECRET_ACCESS_KEY: "aws-secret", EDITOR: "code",
    });
    expect(env.MERIDIAN_DAEMON_SECRET).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(cliChildEnvironment(base).CLAUDE_CODE_OAUTH_TOKEN);
  });

  it("on: a value the tool's own account already set is not replaced", () => {
    const env = passApiKeyEnvironment({ PATH: "x", OPENAI_API_KEY: "from-the-account" }, base);
    expect(env.OPENAI_API_KEY).toBe("from-the-account");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-anthropic");
    // Windows names are not case-sensitive: one name is never set twice.
    const mixed = passApiKeyEnvironment({ openai_api_key: "lower" }, base);
    expect(mixed.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("GET and PUT /tools/settings, and what a chat does with them", () => {
  const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
  const headers = { Authorization: "Bearer tools-token", "Content-Type": "application/json" };
  let bridge: BridgeServer;
  let base: string;
  let store: ToolSettingsStore;
  let spawns: ChatSpawnRequest[];
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();

  beforeEach(async () => {
    const project = join(root, "project");
    const claudeHome = join(root, "claude-home");
    await Promise.all([project, claudeHome].map((dir) => mkdir(dir, { recursive: true })));
    const registryPath = join(root, "registry.json");
    await writeFile(registryPath, JSON.stringify([{ key: "alpha", folder: project }]));
    store = new ToolSettingsStore(root);
    spawns = [];
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: "tools-token",
      accountManager: new DurableAccountManager(new AccountStore(root)),
      accountBindings: createAccountBindingRegistry([{ accountId: "claude_personal", home: claudeHome }], { allowlistedRoots: [root] }),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      registryPath,
      toolSettings: store,
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
      projectChatSpawn(req) {
        spawns.push(req);
        return spawn(process.execPath, [fixture, req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });
      },
      findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
    });
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await Promise.all([...readers].map((reader) => reader.cancel().catch(() => {})));
    readers.clear();
    await bridge.close();
  });

  const put = (body: unknown) => fetch(base + "/tools/settings", { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  const post = (path: string, body: Record<string, unknown>) => fetch(`${base}/project-chat/${path}`, {
    method: "POST", headers, body: JSON.stringify({ project: "alpha", ...body }), signal: AbortSignal.timeout(8000),
  });

  async function connect() {
    const response = await fetch(`${base}/project-chat/stream?project=alpha`, { headers });
    const reader = response.body!.getReader();
    readers.add(reader);
    const decoder = new TextDecoder();
    let buffer = "";
    async function next(): Promise<ProjectChatEvent> {
      while (!buffer.includes("\n")) {
        const bytes = await reader.read();
        if (bytes.done) throw new Error("Stream ended before the expected event.");
        buffer += decoder.decode(bytes.value, { stream: true });
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return line.trim() ? JSON.parse(line) as ProjectChatEvent : next();
    }
    async function until<T extends ProjectChatEvent["type"]>(
      type: T, predicate: (event: Extract<ProjectChatEvent, { type: T }>) => boolean = () => true,
    ): Promise<Extract<ProjectChatEvent, { type: T }>> {
      for (;;) {
        const event = await next();
        if (event.type === type && predicate(event as Extract<ProjectChatEvent, { type: T }>)) return event as Extract<ProjectChatEvent, { type: T }>;
      }
    }
    await next();
    return { until };
  }

  it("reads the settings, saves a part and refuses what it does not understand", async () => {
    expect(await (await fetch(base + "/tools/settings", { headers })).json()).toEqual(NEW_INSTALL_TOOL_SETTINGS);
    const saved = await put({ approvals: { grok: "auto" }, passApiKeys: true });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ approvals: { grok: "auto", claude: "ask" }, passApiKeys: true });

    expect((await fetch(base + "/tools/settings")).status).toBe(401);
    expect((await fetch(base + "/tools/settings", { method: "POST", headers, body: "{}" })).status).toBe(405);
    for (const bad of ["{ not json", "[]", { approvals: { grok: "sometimes" } }, { somethingElse: true }]) {
      const res = await put(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json() as { error: string }).error).toBeTruthy();
    }
    expect(store.get()).toMatchObject({ approvals: { grok: "auto" }, passApiKeys: true });
  });

  it("answers 503 on GET and PUT when tool-settings.json is damaged, and leaves the file intact", async () => {
    const file = join(root, "tool-settings.json");
    await writeFile(file, "{ damaged", "utf8");
    const read = await fetch(base + "/tools/settings", { headers });
    expect(read.status).toBe(503);
    expect((await read.json() as { error: string }).error).toContain("tool-settings.json");
    const saved = await put({ approvals: { grok: "auto" } });
    expect(saved.status).toBe(503);
    expect(await readFile(file, "utf8")).toBe("{ damaged");
  });

  it("with prompts on, a tool's request is the person's to answer; with automatic approval it is answered for them", async () => {
    const chat = await connect();

    // A new install: the request reaches the page and waits.
    await post("send", { text: "approval", attachments: [] });
    const asked = await chat.until("permission", ({ permission }) => permission !== null);
    expect(asked.permission!.title).toBe("Asks to use Bash");
    expect(asked.permission!.details).toContainEqual(expect.objectContaining({ label: "Command", text: expect.stringContaining("rm -rf tmp") }));
    expect(asked.permission!.options.map((option) => option.kind)).toEqual(["allow_once", "reject_once"]);
    // The CLI was started asking by its own rules.
    expect(spawns.at(-1)).toMatchObject({ provider: "claude", autoApprove: false });
    // Denying is the person's answer, and it is what the tool gets.
    expect((await post("permission", { id: asked.permission!.id, optionId: "deny" })).status).toBe(200);
    expect(await chat.until("message", ({ message }) => message.text === "perm:deny")).toBeTruthy();
    await chat.until("turn", ({ state }) => state === "finished");

    // Switched on in Settings: the very next request is approved without asking.
    expect((await put({ approvals: { claude: "auto" } })).status).toBe(200);
    await post("send", { text: "approval", attachments: [] });
    const outcome = await Promise.race([
      chat.until("message", ({ message }) => message.text === "perm:allow").then(() => "approved"),
      chat.until("permission", ({ permission }) => permission !== null).then(() => "asked"),
    ]);
    expect(outcome).toBe("approved");
  }, 30_000);

  it("sends the page what a Codex approval covers, not just a title", async () => {
    const chat = await connect();
    expect((await post("model", { model: "codex:gpt-6.2-sol" })).status).toBe(200);
    await post("send", { text: "approval", attachments: [] });
    const asked = await chat.until("permission", ({ permission }) => permission !== null);
    expect(asked.permission).toMatchObject({
      title: "Codex asks to run a command", details: [{ label: "Command", text: "echo approve" }],
    });
    expect((await post("permission", { id: asked.permission!.id, optionId: "decline" })).status).toBe(200);
    expect(await chat.until("message", ({ message }) => message.text === "codex-perm:decline")).toBeTruthy();
  }, 30_000);

  it("a chat opened on automatic approval starts Claude asking once the person has chosen to be asked", async () => {
    store.set({ approvals: { claude: "auto" } });
    const chat = await connect();
    // Opening the chat starts no process; the first message does, and by then the choice has changed.
    expect(spawns).toHaveLength(0);
    expect((await put({ approvals: { claude: "ask" } })).status).toBe(200);
    await post("send", { text: "hello", attachments: [] });
    await chat.until("turn", ({ state }) => state === "finished");
    expect(spawns.map(({ autoApprove }) => autoApprove)).toEqual([false]);
  }, 30_000);

  it("a model change after the person has chosen to be asked starts Claude asking", async () => {
    store.set({ approvals: { claude: "auto" } });
    const chat = await connect();
    await post("send", { text: "hello", attachments: [] });
    await chat.until("turn", ({ state }) => state === "finished");
    expect((await put({ approvals: { claude: "ask" } })).status).toBe(200);
    expect((await post("model", { model: "claude:claude-sonnet-5-6" })).status).toBe(200);
    await post("send", { text: "hello again", attachments: [] });
    await chat.until("turn", ({ state }) => state === "finished");
    expect(spawns.map(({ modelId, autoApprove }) => [modelId === "claude-sonnet-5-6", autoApprove])).toEqual([[false, true], [true, false]]);
  }, 30_000);
});
