/**
 * CLI updates while Meridian itself is using the CLI: what a row says, what blocks an update and what only
 * makes it wait, and the hold an armed update puts on new turns. The detector and the updater are the real
 * ones, run against an invented installation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProcessRunner } from "./bounded-spawn.js";
import { CliUpdatesManager, DROPPED_BY_RESTART, type CliUpdatesManagerDeps } from "./cli-updates.js";
import type { CliId, CliUpdateRow, ExternalProcessInfo, FileSystemDeps } from "./cli-update-providers.js";
import { CliUseRegistry, type CliUse } from "./cli-use.js";

const APPDATA = "C:\\Users\\sample\\AppData\\Roaming";
const PREFIX = `${APPDATA}\\npm`;
const CLAUDE_DIR = `${PREFIX}\\node_modules\\@anthropic-ai\\claude-code`;
const CLAUDE_EXE = `${CLAUDE_DIR}\\bin\\claude.exe`;
const CODEX_DIR = `${PREFIX}\\node_modules\\@openai\\codex`;
const CODEX_JS = `${CODEX_DIR}\\bin\\codex.js`;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, check: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await pause(5);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const dirs: string[] = [];
const managers: CliUpdatesManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Host {
  readonly manager: CliUpdatesManager;
  readonly registry: CliUseRegistry;
  readonly tiles: Map<string, number>;
  /** The process list the next check reads. Null: the check fails. */
  procs: ExternalProcessInfo[] | null;
  /** What the updater does when it runs. */
  outcome: "installs" | "fails" | "times-out";
  /** Set to make the updater wait until it is called. */
  finishUpdate: (() => void) | null;
  readonly updaterRuns: CliId[];
  readonly installed: Record<"claude" | "codex", string>;
  readonly latest: Record<"claude" | "codex", string>;
  row(id: CliId): Promise<CliUpdateRow>;
  /** A manager started over the same data folder, as a Bridge that restarted would be. */
  restart(): Host;
}

function host(options: { noteDir?: string; deps?: Partial<CliUpdatesManagerDeps> } = {}): Host {
  const noteDir = options.noteDir ?? mkdtempSync(join(tmpdir(), "meridian-cli-updates-"));
  if (!options.noteDir) dirs.push(noteDir);
  const registry = new CliUseRegistry();
  const tiles = new Map<string, number>();
  const installed = { claude: "2.1.356", codex: "0.199.0" };
  const latest = { claude: "2.1.358", codex: "0.200.0" };
  const updaterRuns: CliId[] = [];
  const key = (path: string) => path.toLowerCase().replace(/\//g, "\\");
  const files = (): Record<string, string> => ({
    [key(CLAUDE_EXE)]: "binary",
    [key(`${CLAUDE_DIR}\\package.json`)]: JSON.stringify({ name: "@anthropic-ai/claude-code", version: installed.claude }),
    [key(CODEX_JS)]: "script",
    [key(`${CODEX_DIR}\\package.json`)]: JSON.stringify({ name: "@openai/codex", version: installed.codex }),
    [key(`${PREFIX}\\node_modules\\npm\\bin\\npm-cli.js`)]: "npm",
  });
  const fs: FileSystemDeps = {
    fileExists: async (path) => key(path) in files(),
    pathExists: async (path) => key(path) in files(),
    readTextFile: async (path) => {
      const text = files()[key(path)];
      if (text === undefined) throw new Error("not found");
      return text;
    },
  };
  const self: Host = {
    registry,
    tiles,
    procs: [],
    outcome: "installs",
    finishUpdate: null,
    updaterRuns,
    installed,
    latest,
    manager: undefined as unknown as CliUpdatesManager,
    row: async (id) => (await self.manager.getSnapshot()).rows.find((row) => row.id === id)!,
    restart: () => host({ noteDir }),
  };
  const runner: ProcessRunner = async (_exe, args) => {
    const done = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false };
    if (!args.includes("install")) return done;
    const id: "claude" | "codex" = args.some((arg) => arg.includes("claude-code")) ? "claude" : "codex";
    updaterRuns.push(id);
    if (self.finishUpdate === null && self.outcome === "installs") {
      installed[id] = latest[id];
      return done;
    }
    if (self.finishUpdate !== null) await new Promise<void>((resolve) => { self.finishUpdate = resolve; });
    if (self.outcome === "fails") return { ...done, exitCode: 1 };
    if (self.outcome === "times-out") return { ...done, exitCode: null, timedOut: true };
    installed[id] = latest[id];
    return done;
  };
  const manager = new CliUpdatesManager({
    platform: "win32",
    env: { APPDATA },
    fs,
    runner,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    termhostOrigin: "http://127.0.0.1:8750",
    token: "test-token",
    listSessions: async () => new Map(tiles),
    externalProcessScanner: async () => self.procs,
    fetchLatestVersion: async (pkg) =>
      pkg === "@anthropic-ai/claude-code" ? latest.claude : pkg === "@openai/codex" ? latest.codex : null,
    cliUse: registry,
    armedNotePath: join(noteDir, "cli-update-armed.json"),
    waitPollMs: 5,
    closeWaitMs: 300,
    ...options.deps,
  });
  managers.push(manager);
  (self as { manager: CliUpdatesManager }).manager = manager;
  return self;
}

/** A chat of Meridian's own on a CLI, as ProjectChat registers one: replying or idle, closed like an idle chat. */
async function ownChat(
  registry: CliUseRegistry, cli: CliId, state: { replying: boolean }, pid?: number, onGone?: () => void,
): Promise<CliUse & { closed: boolean }> {
  const use = await registry.begin(cli, { kind: "chat", busy: () => state.replying }) as CliUse & { closed: boolean };
  use.closed = false;
  if (pid !== undefined) use.track({ pid, once: () => use } as never);
  use.closeIfIdle = () => {
    if (state.replying) return false;
    use.closed = true;
    // The process ends a moment after the chat lets go of it.
    setTimeout(() => {
      onGone?.();
      use.end();
    }, 10);
    return true;
  };
  return use;
}

const claudeProcess = (pid: number, parentPid?: number): ExternalProcessInfo =>
  ({ pid, parentPid: parentPid ?? null, name: "claude.exe", executablePath: CLAUDE_EXE, commandLine: `"${CLAUDE_EXE}" --resume` });

describe("CLI updates while the CLI is in use", () => {
  it("reads an install with an update as ready, with nothing running", async () => {
    const h = host();
    expect(await h.row("claude")).toMatchObject({
      version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, state: "ready", canUpdate: true, detail: "Ready to update",
    });
    expect((await h.row("claude")).whenFree).toBeUndefined();
  });

  it("does not block on Meridian's own idle chat: it closes the chat, updates, and reads the version again", async () => {
    const h = host();
    const chat = await ownChat(h.registry, "claude", { replying: false }, 5100, () => { h.procs = []; });
    // Its process is in the list, and it is the Bridge's own: never an outside program.
    h.procs = [claudeProcess(5100, 999_999)];

    const before = await h.row("claude");
    expect(before).toMatchObject({ state: "ready", canUpdate: true });
    expect(before.whenFree).toBeUndefined();
    expect(before.blocker).toBeUndefined();
    expect(before.detail).toBe("In use by 1 idle Meridian chat. It is closed for the update and resumes on the next message.");

    expect(h.manager.startUpdate(["claude"]).snapshot!.running).toBe(true);
    await until("the update to finish", () => !h.manager.isUpdateRunning());

    expect(chat.closed).toBe(true);
    expect(h.updaterRuns).toEqual(["claude"]);
    expect(await h.row("claude")).toMatchObject({
      state: "updated", version: "2.1.358", previousVersion: "2.1.356", updateAvailable: false, canUpdate: false,
      detail: "Updated from 2.1.356 to 2.1.358",
    });
    expect(h.registry.held("claude")).toBeNull();
  });

  it("offers Update when free while Meridian's own chat is replying, and never calls it an outside program", async () => {
    const h = host();
    await ownChat(h.registry, "claude", { replying: true }, 5200);
    await ownChat(h.registry, "claude", { replying: false }, 5201);
    h.procs = [claudeProcess(5200), claudeProcess(5201)];

    const row = await h.row("claude");
    expect(row).toMatchObject({ state: "ready", canUpdate: true, whenFree: true, detail: "In use by 2 Meridian chats (1 replying, 1 idle)." });
    expect(row.blocker).toBeUndefined();
    expect(JSON.stringify(row)).not.toMatch(/external|outside/i);
  });

  it("counts Meridian's own review and plan step as work an update waits for", async () => {
    const h = host();
    const review = await h.registry.begin("claude", { kind: "review" });
    const step = await h.registry.begin("claude", { kind: "plan-step" });
    expect(await h.row("claude")).toMatchObject({
      state: "ready", canUpdate: true, whenFree: true, detail: "In use by 1 Meridian plan step and 1 Meridian review.",
    });
    review.end();
    step.end();
    expect((await h.row("claude")).whenFree).toBeUndefined();
  });

  it("treats a child of Meridian's own process as its own, however far down", async () => {
    const h = host();
    const chat = await ownChat(h.registry, "claude", { replying: false }, 5300);
    // A helper the CLI started, and one that helper started: neither is known to the Bridge by its id.
    h.procs = [
      { pid: 5300, parentPid: process.pid, name: "claude.exe", executablePath: CLAUDE_EXE },
      { pid: 5301, parentPid: 5300, name: "node.exe", executablePath: "C:\\Program Files\\nodejs\\node.exe", commandLine: `node ${CLAUDE_DIR}\\helper.js` },
      { pid: 5302, parentPid: 5301, name: "node.exe", executablePath: "C:\\Program Files\\nodejs\\node.exe", commandLine: `node ${CLAUDE_DIR}\\deep.js` },
    ];
    const row = await h.row("claude");
    expect(row).toMatchObject({ state: "ready", canUpdate: true });
    expect(row.blocker).toBeUndefined();
    chat.end();
  });

  it("blocks on a program outside Meridian and names it, with its process id only as a detail", async () => {
    const h = host();
    h.procs = [claudeProcess(7001, 4)];
    const row = await h.row("claude");
    expect(row).toMatchObject({
      state: "busy", canUpdate: false,
      detail: "In use by claude.exe, outside Meridian. Close it, then update.",
      blocker: { kind: "outside", program: "claude.exe", pid: 7001 },
    });
    expect(row.detail).not.toContain("7001");
    expect(row.whenFree).toBeUndefined();

    // Asked to update anyway, Meridian closes nothing and runs nothing.
    h.manager.startUpdate(["claude"]);
    await until("the update to be refused", () => !h.manager.isUpdateRunning());
    expect(h.updaterRuns).toEqual([]);
    expect(await h.row("claude")).toMatchObject({ state: "busy", canUpdate: false, blocker: { kind: "outside", pid: 7001 } });
    expect(h.registry.held("claude")).toBeNull();

    // Once the person has closed it, the row clears without a recheck.
    h.procs = [];
    expect(await h.row("claude")).toMatchObject({ state: "ready", canUpdate: true, detail: "Ready to update" });
  });

  it("blocks on an open Meridian terminal tile and says to close it", async () => {
    const h = host();
    h.tiles.set("claude", 2);
    expect(await h.row("claude")).toMatchObject({
      state: "busy", canUpdate: false, activeSessions: 2,
      detail: "Open in 2 Meridian terminal tiles. Close them, then update.",
      blocker: { kind: "tile" },
    });
    h.manager.startUpdate(["claude"]);
    await until("the update to be refused", () => !h.manager.isUpdateRunning());
    expect(h.updaterRuns).toEqual([]);
    expect(h.registry.held("claude")).toBeNull();
  });

  it("says Up to date for a CLI with nothing to install, whatever is running on it", async () => {
    const h = host();
    h.installed.claude = h.latest.claude;
    h.installed.codex = h.latest.codex;
    // Everything at once: an outside program, an open tile, and Meridian's own replying chat.
    h.procs = [claudeProcess(7100, 4), { pid: 7101, parentPid: 4, name: "node.exe", executablePath: "C:\\Program Files\\nodejs\\node.exe", commandLine: `node ${CODEX_JS}` }];
    h.tiles.set("codex", 1);
    await ownChat(h.registry, "claude", { replying: true }, 5400);

    for (const id of ["claude", "codex"] as const) {
      const row = await h.row(id);
      expect(row).toMatchObject({ state: "current", detail: "Up to date", canUpdate: false, updateAvailable: false });
      expect(row.blocker).toBeUndefined();
      expect(row.whenFree).toBeUndefined();
    }
    // And again on the next reading, which looks at blocked rows afresh.
    expect(await h.row("codex")).toMatchObject({ state: "current", detail: "Up to date" });
  });

  it("stays honest when the latest version is unknown: what blocks is still said", async () => {
    const h = host({ deps: { fetchLatestVersion: async () => null } });
    h.procs = [claudeProcess(7200, 4)];
    const row = await h.row("claude");
    expect(row.updateAvailable).toBeUndefined();
    expect(row).toMatchObject({ state: "busy", canUpdate: false, blocker: { kind: "outside", pid: 7200 } });
    h.procs = [];
    expect(await h.row("claude")).toMatchObject({ state: "ready", canUpdate: false, detail: "Latest version unknown" });
  });

  it("arms an update while a reply runs: holds a new turn, waits, updates, then lets the turn start", async () => {
    const h = host();
    const state = { replying: true };
    const chat = await ownChat(h.registry, "claude", state, 5500);
    await h.row("claude");

    const armed = h.manager.startUpdate(["claude"]);
    expect(armed).toMatchObject({ ok: true, status: 202 });
    // Armed, not running: nothing else in Meridian is refused meanwhile.
    expect(armed.snapshot!.running).toBe(false);
    expect(h.manager.isUpdateRunning()).toBe(false);
    expect(armed.snapshot!.rows.find((row) => row.id === "claude")).toMatchObject({
      state: "waiting", canUpdate: false, detail: "Waiting for 1 reply to finish.",
    });
    expect(h.registry.held("claude")).toBe("waiting");
    expect(h.registry.held("codex")).toBeNull();

    // A new turn on that CLI (a message, the next plan step, an automatic review) waits instead of starting.
    let turnStarted = false;
    const said: string[] = [];
    const newTurn = h.registry.begin("claude", { kind: "chat", onHeld: (reason) => said.push(reason) }).then((use) => {
      turnStarted = true;
      return use;
    });
    const nextStep = h.registry.begin("claude", { kind: "plan-step" });
    // Another CLI is not touched.
    const codexTurn = await h.registry.begin("codex", { kind: "chat" });
    codexTurn.end();
    await pause(40);
    expect(turnStarted).toBe(false);
    expect(said).toEqual(["waiting"]);
    expect(h.updaterRuns).toEqual([]);
    // The running reply was not cut off.
    expect(chat.closed).toBe(false);
    expect((await h.row("claude")).detail).toBe("Waiting for 1 reply to finish. 2 new turns are waiting and start after the update.");

    // The reply ends by itself. Its chat is idle now and is closed; the update runs; the held turns start.
    h.finishUpdate = () => {};
    state.replying = false;
    await until("the updater to start", () => h.updaterRuns.length === 1);
    expect(chat.closed).toBe(true);
    expect(turnStarted).toBe(false);
    expect(h.registry.held("claude")).toBe("updating");
    expect(h.manager.isUpdateRunning()).toBe(true);
    h.finishUpdate!();

    const use = await newTurn;
    (await nextStep).end();
    use.end();
    await until("the update to finish", () => !h.manager.isUpdateRunning());
    expect(h.registry.held("claude")).toBeNull();
    expect(await h.row("claude")).toMatchObject({ state: "updated", version: "2.1.358", detail: "Updated from 2.1.356 to 2.1.358" });
  });

  it("cancels an armed update at once: held turns start and nothing is installed", async () => {
    const h = host();
    const chat = await ownChat(h.registry, "claude", { replying: true }, 5600);
    await h.row("claude");
    h.manager.startUpdate(["claude"]);
    const held = h.registry.begin("claude", { kind: "chat" });
    await pause(20);
    expect(h.registry.waitingStarts("claude")).toBe(1);

    const after = h.manager.cancelWaiting(["claude"]);
    (await held).end();
    expect(h.registry.held("claude")).toBeNull();
    expect(after.rows.find((row) => row.id === "claude")).toMatchObject({ state: "ready", canUpdate: true, whenFree: true });
    await pause(30);
    expect(h.updaterRuns).toEqual([]);
    expect(chat.closed).toBe(false);
  });

  it("releases the hold when the update fails, and says why with a Retry left", async () => {
    const h = host();
    h.outcome = "fails";
    const state = { replying: true };
    await ownChat(h.registry, "claude", state, 5700);
    await h.row("claude");
    h.manager.startUpdate(["claude"]);
    const held = h.registry.begin("claude", { kind: "chat" });
    state.replying = false;

    (await held).end();
    await until("the update to finish", () => !h.manager.isUpdateRunning());
    expect(h.registry.held("claude")).toBeNull();
    expect(await h.row("claude")).toMatchObject({
      state: "failed", version: "2.1.356", updateAvailable: true, canUpdate: true,
      detail: "The update ended with an error (exit code 1). Nothing else was changed.",
    });
  });

  it("releases the hold when the updater times out", async () => {
    const h = host();
    h.outcome = "times-out";
    await h.row("claude");
    h.manager.startUpdate(["claude"]);
    const held = h.registry.begin("claude", { kind: "chat" });
    (await held).end();
    await until("the update to finish", () => !h.manager.isUpdateRunning());
    expect(h.registry.held("claude")).toBeNull();
    expect(await h.row("claude")).toMatchObject({ state: "failed", detail: "The update did not finish in 5 minutes and was stopped." });
  });

  it("holds new turns from the moment an update is asked for, so none starts before the updater does", async () => {
    const h = host();
    await h.row("claude");
    h.finishUpdate = () => {};
    h.manager.startUpdate(["claude"]);
    // The very next thing: a turn that tries to start before the update has checked anything.
    let started = false;
    const turn = h.registry.begin("claude", { kind: "chat" }).then((use) => {
      started = true;
      return use;
    });
    await until("the updater to start", () => h.updaterRuns.length === 1);
    expect(started).toBe(false);
    h.finishUpdate!();
    (await turn).end();
    await until("the update to finish", () => !h.manager.isUpdateRunning());
  });

  it("Update all: a free CLI updates now, one with a running reply waits, by the same rules", async () => {
    const h = host();
    const state = { replying: true };
    await ownChat(h.registry, "claude", state, 5800);
    await h.row("claude");

    const started = h.manager.startUpdate(["claude", "codex"]);
    expect(started.snapshot!.rows.find((row) => row.id === "claude")!.state).toBe("waiting");
    expect(started.snapshot!.rows.find((row) => row.id === "codex")!.state).toBe("queued");
    await until("codex to update", () => h.installed.codex === "0.200.0" && !h.manager.isUpdateRunning());
    expect(h.registry.held("codex")).toBeNull();
    expect(h.registry.held("claude")).toBe("waiting");
    expect(await h.row("claude")).toMatchObject({ state: "waiting" });
    expect(await h.row("codex")).toMatchObject({ state: "updated", version: "0.200.0" });

    state.replying = false;
    await until("claude to update", () => h.installed.claude === "2.1.358" && !h.manager.isUpdateRunning());
    expect(h.updaterRuns).toEqual(["codex", "claude"]);
    expect(h.registry.held("claude")).toBeNull();
  });

  it("a Bridge restart drops the armed update and its hold, and the next reading says so", async () => {
    const h = host();
    await ownChat(h.registry, "claude", { replying: true }, 5900);
    await h.row("claude");
    h.manager.startUpdate(["claude"]);
    const held = h.registry.begin("claude", { kind: "chat" });
    await pause(10);

    // The Bridge stops: what waited is let go, and nothing was installed.
    await h.manager.close();
    (await held).end();
    expect(h.registry.held("claude")).toBeNull();
    expect(h.updaterRuns).toEqual([]);

    const next = h.restart();
    const row = await next.row("claude");
    expect(row).toMatchObject({ state: "ready", canUpdate: true, detail: DROPPED_BY_RESTART });
    expect(next.registry.held("claude")).toBeNull();
    // Said once: a recheck clears it, and a second restart does not bring it back.
    expect((await next.manager.refresh()).rows.find((r) => r.id === "claude")!.detail).toBe("Ready to update");
    expect((await next.restart().row("claude")).detail).toBe("Ready to update");
  });
});
