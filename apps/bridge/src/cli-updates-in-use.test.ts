/**
 * CLI updates while the CLI is in use. Claude is swapped whatever runs on it; Codex needs a free moment
 * and waits for one, shown and cancellable. Pressing Update always leads to an update, a wait that is
 * shown, or a failure with its reason. The detector is the real one, run against an invented
 * installation; staging and swapping are stood in for here and tested for real in
 * cli-staged-update.test.ts.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProcessRunner } from "./bounded-spawn.js";
import {
  CliUpdatesManager, DROPPED_BY_RESTART, KEEPS_OLD_VERSION, RESTORED_AT_START, UNREPAIRED_AT_START, type CliUpdatesManagerDeps,
} from "./cli-updates.js";
import { defaultFileSystem, type CliId, type CliUpdateRow, type ExternalProcessInfo, type FileSystemDeps } from "./cli-update-providers.js";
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
  /** What the swap does when it runs. */
  outcome: "installs" | "fails";
  /** Why staging stops, when it should. */
  stageFailure: string | null;
  /** Set to make the swap wait until it is called. */
  finishUpdate: (() => void) | null;
  /** The CLIs whose new version was downloaded and checked, swapped in, and thrown away unused. */
  readonly stageRuns: CliId[];
  readonly updaterRuns: CliId[];
  readonly discarded: CliId[];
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
  const stageRuns: CliId[] = [];
  const discarded: CliId[] = [];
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
    stageFailure: null,
    finishUpdate: null,
    stageRuns,
    updaterRuns,
    discarded,
    installed,
    latest,
    manager: undefined as unknown as CliUpdatesManager,
    row: async (id) => (await self.manager.getSnapshot()).rows.find((row) => row.id === id)!,
    restart: () => host({ noteDir }),
  };
  const runner: ProcessRunner = async () =>
    ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false });
  const stagedUpdate: NonNullable<CliUpdatesManagerDeps["stagedUpdate"]> = {
    stage: async (id, spec, version, fromVersion) => {
      stageRuns.push(id);
      if (self.stageFailure) return { ok: false, reason: self.stageFailure };
      return { ok: true, staged: { id, spec, version, fromVersion, time: 1, entries: [] } };
    },
    swap: async (staged) => {
      const id = staged.id as "claude" | "codex";
      updaterRuns.push(id);
      if (self.finishUpdate !== null) await new Promise<void>((resolve) => { self.finishUpdate = resolve; });
      if (self.outcome === "fails") {
        return { ok: false, reason: "The new version did not start from its place. The previous version was put back." };
      }
      installed[id] = staged.version;
      return { ok: true, version: staged.version };
    },
    discard: (_spec, id) => { discarded.push(id); },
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
    armedScanMs: 0,
    stagedUpdate,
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
const NODE = "C:\\Program Files\\nodejs\\node.exe";
const codexProcess = (pid: number, parentPid?: number): ExternalProcessInfo =>
  ({ pid, parentPid: parentPid ?? null, name: "node.exe", executablePath: NODE, commandLine: `"${NODE}" "${CODEX_JS}" exec` });
/** Codex started the way another program starts it: through the command shim, from an editor. */
const codexFromEditor = (): ExternalProcessInfo[] => [
  { pid: 6000, parentPid: 4, name: "Code.exe", executablePath: "C:\\Programs\\Editor\\Code.exe", commandLine: "Code.exe" },
  { pid: 6001, parentPid: 6000, name: "cmd.exe", executablePath: "C:\\Windows\\System32\\cmd.exe", commandLine: `cmd.exe /d /s /c "${PREFIX}\\codex.cmd exec"` },
  codexProcess(6002, 6001),
];
const finished = (h: Host) => until("the update to settle", () => !h.manager.isUpdateRunning());
/** What a press may lead to: an update that is going on or made, a wait that is shown, or a failure. */
const AFTER_PRESS = ["queued", "running", "waiting", "updated", "failed"];

describe("a CLI that is updated while in use (Claude)", () => {
  it("says one quiet line and nothing about what is running", async () => {
    const h = host();
    const idle = await h.row("claude");
    expect(idle).toMatchObject({
      version: "2.1.356", latestVersion: "2.1.358", updateAvailable: true, state: "ready", canUpdate: true,
      whileInUse: true, detail: KEEPS_OLD_VERSION,
    });

    // The same row with everything on it: Meridian's own reply, a terminal tile and an outside program.
    await ownChat(h.registry, "claude", { replying: true }, 5100);
    h.tiles.set("claude", 2);
    h.procs = [claudeProcess(5100), claudeProcess(7001, 4)];
    const busy = (await h.manager.refresh()).rows.find((row) => row.id === "claude")!;
    expect(busy).toMatchObject({ state: "ready", canUpdate: true, detail: KEEPS_OLD_VERSION, activeSessions: 2 });
    expect(busy.blocker).toBeUndefined();
    expect(busy.whenFree).toBeUndefined();
    expect(busy.detail).not.toMatch(/close|in use/i);
  });

  it("updates with a reply running, a tile open and an outside program using it, and holds and closes nothing", async () => {
    const h = host();
    const replying = await ownChat(h.registry, "claude", { replying: true }, 5100);
    const idle = await ownChat(h.registry, "claude", { replying: false }, 5101);
    h.tiles.set("claude", 1);
    h.procs = [claudeProcess(5100), claudeProcess(5101), claudeProcess(7001, 4)];
    await h.row("claude");

    h.finishUpdate = () => {};
    const pressed = h.manager.startUpdate(["claude"]);
    expect(pressed).toMatchObject({ ok: true, status: 202 });
    expect(pressed.snapshot!.rows.find((row) => row.id === "claude")!.state).toBe("queued");
    await until("the swap to start", () => h.updaterRuns.length === 1);
    // Nothing of Meridian's is held, during the download or the swap: a new turn starts at once.
    expect(h.registry.held("claude")).toBeNull();
    (await h.registry.begin("claude", { kind: "chat" })).end();
    // Starts of other things are not held off either.
    expect(h.manager.holdsStarts()).toBe(false);
    h.finishUpdate!();
    await finished(h);

    expect(h.stageRuns).toEqual(["claude"]);
    expect(replying.closed).toBe(false);
    expect(idle.closed).toBe(false);
    expect(await h.row("claude")).toMatchObject({
      state: "updated", version: "2.1.358", previousVersion: "2.1.356", updateAvailable: false, canUpdate: false,
      detail: "Updated from 2.1.356 to 2.1.358. Running sessions keep 2.1.356 until they are started again.",
    });
  });

  it("is not stopped by a terminal that is being started, or one whose start is unconfirmed", async () => {
    const h = host();
    await h.row("claude");
    h.manager.incrementInFlightStarts();
    h.manager.markUncertainStart();
    expect(h.manager.startUpdate(["codex"])).toMatchObject({ ok: false, status: 409, code: "pty_start_in_progress" });
    expect(h.manager.startUpdate(["claude"])).toMatchObject({ ok: true, status: 202 });
    await finished(h);
    expect(await h.row("claude")).toMatchObject({ state: "updated", version: "2.1.358" });
  });

  it("says why when the download cannot be used, changes nothing, and keeps Retry", async () => {
    const h = host();
    h.stageFailure = "The downloaded claude.exe is signed by a different publisher than the installed one. Nothing was changed.";
    await h.row("claude");
    h.manager.startUpdate(["claude"]);
    await finished(h);
    expect(h.updaterRuns).toEqual([]);
    expect(await h.row("claude")).toMatchObject({
      state: "failed", version: "2.1.356", updateAvailable: true, canUpdate: true, detail: h.stageFailure,
    });
  });

  it("says the previous version was put back when the swap fails", async () => {
    const h = host();
    h.outcome = "fails";
    await h.row("claude");
    h.manager.startUpdate(["claude"]);
    await finished(h);
    expect(await h.row("claude")).toMatchObject({
      state: "failed", version: "2.1.356", canUpdate: true,
      detail: "The new version did not start from its place. The previous version was put back.",
    });
  });

  it("refuses a second update while one runs, so a CLI is never updated twice at once", async () => {
    const h = host();
    await h.row("claude");
    h.finishUpdate = () => {};
    expect(h.manager.startUpdate(["claude"]).ok).toBe(true);
    // The same press from another window.
    expect(h.manager.startUpdate(["claude"])).toMatchObject({ ok: false, status: 409, code: "cli_update_in_progress" });
    await until("the swap to start", () => h.updaterRuns.length === 1);
    expect(h.manager.startUpdate(["claude"])).toMatchObject({ ok: false, status: 409 });
    h.finishUpdate!();
    await finished(h);
    expect(h.updaterRuns).toEqual(["claude"]);
  });
});

describe("a CLI that needs a free moment (Codex)", () => {
  it("reads an install with an update as ready, with nothing running", async () => {
    const h = host();
    const row = await h.row("codex");
    expect(row).toMatchObject({
      version: "0.199.0", latestVersion: "0.200.0", updateAvailable: true, state: "ready", canUpdate: true, detail: "Ready to update",
    });
    expect(row.whenFree).toBeUndefined();
    expect(row.whileInUse).toBeUndefined();
  });

  it("does not wait for Meridian's own idle chat: it closes the chat, swaps, and reads the version again", async () => {
    const h = host();
    const chat = await ownChat(h.registry, "codex", { replying: false }, 5100, () => { h.procs = []; });
    // Its process is in the list, and it is the Bridge's own: never an outside program.
    h.procs = [codexProcess(5100, 999_999)];

    const before = await h.row("codex");
    expect(before).toMatchObject({ state: "ready", canUpdate: true });
    expect(before.whenFree).toBeUndefined();
    expect(before.blocker).toBeUndefined();
    expect(before.detail).toBe("In use by 1 idle Meridian chat. It is closed for the update and resumes on the next message.");

    expect(h.manager.startUpdate(["codex"]).snapshot!.running).toBe(true);
    await finished(h);

    expect(chat.closed).toBe(true);
    expect(h.updaterRuns).toEqual(["codex"]);
    expect(await h.row("codex")).toMatchObject({
      state: "updated", version: "0.200.0", previousVersion: "0.199.0", updateAvailable: false, canUpdate: false,
      detail: "Updated from 0.199.0 to 0.200.0.",
    });
    expect(h.registry.held("codex")).toBeNull();
  });

  it("offers Update when free while Meridian's own chat is replying, and never calls it an outside program", async () => {
    const h = host();
    await ownChat(h.registry, "codex", { replying: true }, 5200);
    await ownChat(h.registry, "codex", { replying: false }, 5201);
    h.procs = [codexProcess(5200), codexProcess(5201)];

    const row = await h.row("codex");
    expect(row).toMatchObject({ state: "ready", canUpdate: true, whenFree: true, detail: "In use by 2 Meridian chats (1 replying, 1 idle)." });
    expect(row.blocker).toBeUndefined();
    expect(JSON.stringify(row)).not.toMatch(/external|outside/i);
  });

  it("counts Meridian's own review and plan step as work an update waits for", async () => {
    const h = host();
    const review = await h.registry.begin("codex", { kind: "review" });
    const step = await h.registry.begin("codex", { kind: "plan-step" });
    expect(await h.row("codex")).toMatchObject({
      state: "ready", canUpdate: true, whenFree: true, detail: "In use by 1 Meridian plan step and 1 Meridian review.",
    });
    review.end();
    step.end();
    expect((await h.row("codex")).whenFree).toBeUndefined();
  });

  it("treats a child of Meridian's own process as its own, however far down", async () => {
    const h = host();
    const chat = await ownChat(h.registry, "codex", { replying: false }, 5300);
    // A helper the CLI started, and one that helper started: neither is known to the Bridge by its id.
    h.procs = [
      { ...codexProcess(5300, process.pid) },
      { pid: 5301, parentPid: 5300, name: "node.exe", executablePath: NODE, commandLine: `node ${CODEX_DIR}\\helper.js` },
      { pid: 5302, parentPid: 5301, name: "node.exe", executablePath: NODE, commandLine: `node ${CODEX_DIR}\\deep.js` },
    ];
    const row = await h.row("codex");
    expect(row).toMatchObject({ state: "ready", canUpdate: true });
    expect(row.blocker).toBeUndefined();
    chat.end();
  });

  it("names the real program that uses it, keeps the button, and updates by itself at the first free moment", async () => {
    const h = host();
    h.procs = codexFromEditor();
    const row = await h.row("codex");
    // Not cmd.exe, which is only the command shim, and not an instruction to close anything.
    expect(row).toMatchObject({
      state: "ready", canUpdate: true, whenFree: true,
      detail: "In use by Code.exe. The update waits for a free moment.",
      blocker: { kind: "outside", program: "Code.exe", pid: 6001 },
    });
    expect(row.detail).not.toMatch(/close|cmd\.exe|6001/i);

    // The press downloads and checks the new version, finds the CLI in use, and waits. It is never
    // "in use" with a dead button.
    const pressed = h.manager.startUpdate(["codex"]);
    expect(AFTER_PRESS).toContain(pressed.snapshot!.rows.find((r) => r.id === "codex")!.state);
    await finished(h);
    expect(h.stageRuns).toEqual(["codex"]);
    expect(h.updaterRuns).toEqual([]);
    expect(await h.row("codex")).toMatchObject({
      state: "waiting", canUpdate: false,
      detail: "Version 0.200.0 is downloaded and checked. Waiting for Code.exe to stop using Codex.",
      blocker: { kind: "outside", program: "Code.exe" },
    });
    // Only the person can end that program, so Meridian's own work is not held for it meanwhile.
    expect(h.registry.held("codex")).toBeNull();
    (await h.registry.begin("codex", { kind: "chat" })).end();

    // It starts and stops a few more times; the update keeps waiting and nothing is stopped.
    h.procs = [];
    h.procs = codexFromEditor();
    await pause(40);
    expect(h.updaterRuns).toEqual([]);
    expect((await h.row("codex")).state).toBe("waiting");

    // The first free moment: only the swap is left, with the copy that was already checked.
    h.procs = [];
    await until("the update to be made", () => h.installed.codex === "0.200.0" && !h.manager.isUpdateRunning());
    expect(h.stageRuns).toEqual(["codex"]);
    expect(h.updaterRuns).toEqual(["codex"]);
    expect(await h.row("codex")).toMatchObject({ state: "updated", version: "0.200.0", detail: "Updated from 0.199.0 to 0.200.0." });
    expect(h.registry.held("codex")).toBeNull();
  });

  it("waits for an open Meridian terminal tile, says so, and updates when it is closed", async () => {
    const h = host();
    h.tiles.set("codex", 2);
    expect(await h.row("codex")).toMatchObject({
      state: "ready", canUpdate: true, whenFree: true, activeSessions: 2,
      detail: "Open in 2 Meridian terminal tiles. The update waits for a free moment.",
      blocker: { kind: "tile" },
    });
    h.manager.startUpdate(["codex"]);
    await finished(h);
    expect(h.updaterRuns).toEqual([]);
    expect(await h.row("codex")).toMatchObject({
      state: "waiting", detail: "Version 0.200.0 is downloaded and checked. Waiting for 2 Meridian terminal tiles to be closed.",
    });
    expect(h.registry.held("codex")).toBeNull();

    h.tiles.clear();
    await until("the update to be made", () => h.installed.codex === "0.200.0" && !h.manager.isUpdateRunning());
    expect(await h.row("codex")).toMatchObject({ state: "updated", version: "0.200.0" });
  });

  it("waits, and says what for, when it cannot check what is running", async () => {
    const h = host();
    await h.row("codex");
    h.procs = null;
    h.manager.startUpdate(["codex"]);
    await finished(h);
    expect(await h.row("codex")).toMatchObject({
      state: "waiting", detail: "Version 0.200.0 is downloaded and checked. Could not check which programs are running. Checking again.",
    });
    h.procs = [];
    await until("the update to be made", () => h.installed.codex === "0.200.0" && !h.manager.isUpdateRunning());
  });

  it("never leaves the row on a dead button after a press, whatever is in the way", async () => {
    const inTheWay: Record<string, (h: Host) => Promise<void> | void> = {
      "an outside program": (h) => { h.procs = codexFromEditor(); },
      "a terminal tile": (h) => { h.tiles.set("codex", 1); },
      "Meridian's own reply": async (h) => { await ownChat(h.registry, "codex", { replying: true }, 5900); },
      "a process list that cannot be read": (h) => { h.procs = null; },
      "a download that fails": (h) => { h.stageFailure = "Downloading version 0.200.0 failed (npm ended with exit code 1). Nothing was changed."; },
      "a swap that fails": (h) => { h.outcome = "fails"; },
      "nothing": () => {},
    };
    for (const [what, arrange] of Object.entries(inTheWay)) {
      const h = host();
      await arrange(h);
      const before = await h.row("codex");
      expect(before.canUpdate, what).toBe(true);
      const pressed = h.manager.startUpdate(["codex"]);
      expect(pressed.ok, what).toBe(true);
      expect(AFTER_PRESS, what).toContain(pressed.snapshot!.rows.find((r) => r.id === "codex")!.state);
      await finished(h);
      const after = await h.row("codex");
      // An update, a wait that is shown, or a failure with its reason.
      expect(["waiting", "updated", "failed"], `${what}: ${after.state} "${after.detail}"`).toContain(after.state);
      expect(after.detail.length, what).toBeGreaterThan(10);
      if (after.state === "failed") expect(after.canUpdate, what).toBe(true);
      await h.manager.close();
    }
  });

  it("says Up to date for a CLI with nothing to install, whatever is running on it", async () => {
    const h = host();
    h.installed.claude = h.latest.claude;
    h.installed.codex = h.latest.codex;
    // Everything at once: an outside program, an open tile, and Meridian's own replying chat.
    h.procs = [claudeProcess(7100, 4), codexProcess(7101, 4)];
    h.tiles.set("codex", 1);
    await ownChat(h.registry, "codex", { replying: true }, 5400);

    for (const id of ["claude", "codex"] as const) {
      const row = await h.row(id);
      expect(row).toMatchObject({ state: "current", detail: "Up to date", canUpdate: false, updateAvailable: false });
      expect(row.blocker).toBeUndefined();
      expect(row.whenFree).toBeUndefined();
    }
    // And again on the next reading, which looks at rows in use afresh.
    expect(await h.row("codex")).toMatchObject({ state: "current", detail: "Up to date" });
  });

  it("stays honest when the latest version is unknown: what uses it is still said", async () => {
    const h = host({ deps: { fetchLatestVersion: async () => null } });
    h.procs = [codexProcess(7200, 4)];
    const row = await h.row("codex");
    expect(row.updateAvailable).toBeUndefined();
    expect(row).toMatchObject({ state: "ready", canUpdate: false, blocker: { kind: "outside", pid: 7200 } });
    h.procs = [];
    expect(await h.row("codex")).toMatchObject({ state: "ready", canUpdate: false, detail: "Latest version unknown" });
  });

  it("arms an update while a reply runs: holds a new turn, waits, updates, then lets the turn start", async () => {
    const h = host();
    const state = { replying: true };
    const chat = await ownChat(h.registry, "codex", state, 5500);
    await h.row("codex");

    const armed = h.manager.startUpdate(["codex"]);
    expect(armed).toMatchObject({ ok: true, status: 202 });
    // Armed, not running: nothing else in Meridian is refused meanwhile.
    expect(armed.snapshot!.running).toBe(false);
    expect(h.manager.isUpdateRunning()).toBe(false);
    expect(armed.snapshot!.rows.find((row) => row.id === "codex")).toMatchObject({
      state: "waiting", canUpdate: false, detail: "Waiting for 1 reply to finish.",
    });
    expect(h.registry.held("codex")).toBe("waiting");
    expect(h.registry.held("claude")).toBeNull();

    // A new turn on that CLI (a message, the next plan step, an automatic review) waits instead of starting.
    let turnStarted = false;
    const said: string[] = [];
    const newTurn = h.registry.begin("codex", { kind: "chat", onHeld: (reason) => said.push(reason) }).then((use) => {
      turnStarted = true;
      return use;
    });
    const nextStep = h.registry.begin("codex", { kind: "plan-step" });
    // Another CLI is not touched.
    const claudeTurn = await h.registry.begin("claude", { kind: "chat" });
    claudeTurn.end();
    await pause(40);
    expect(turnStarted).toBe(false);
    expect(said).toEqual(["waiting"]);
    expect(h.updaterRuns).toEqual([]);
    // The running reply was not cut off.
    expect(chat.closed).toBe(false);
    expect((await h.row("codex")).detail).toBe("Waiting for 1 reply to finish. 2 new turns are waiting and start after the update.");

    // The reply ends by itself. Its chat is idle now and is closed; the update runs; the held turns start.
    h.finishUpdate = () => {};
    state.replying = false;
    await until("the swap to start", () => h.updaterRuns.length === 1);
    expect(chat.closed).toBe(true);
    expect(turnStarted).toBe(false);
    expect(h.registry.held("codex")).toBe("updating");
    expect(h.manager.isUpdateRunning()).toBe(true);
    // While its files are swapped, starts of anything wait.
    expect(h.manager.holdsStarts()).toBe(true);
    h.finishUpdate!();

    const use = await newTurn;
    (await nextStep).end();
    use.end();
    await finished(h);
    expect(h.registry.held("codex")).toBeNull();
    expect(h.manager.holdsStarts()).toBe(false);
    expect(await h.row("codex")).toMatchObject({ state: "updated", version: "0.200.0", detail: "Updated from 0.199.0 to 0.200.0." });
  });

  it("cancels an armed update at once: held turns start and nothing is installed", async () => {
    const h = host();
    const chat = await ownChat(h.registry, "codex", { replying: true }, 5600);
    await h.row("codex");
    h.manager.startUpdate(["codex"]);
    const held = h.registry.begin("codex", { kind: "chat" });
    await pause(20);
    expect(h.registry.waitingStarts("codex")).toBe(1);

    const after = h.manager.cancelWaiting(["codex"]);
    (await held).end();
    expect(h.registry.held("codex")).toBeNull();
    expect(after.rows.find((row) => row.id === "codex")).toMatchObject({ state: "ready", canUpdate: true, whenFree: true });
    await pause(30);
    expect(h.updaterRuns).toEqual([]);
    expect(chat.closed).toBe(false);
  });

  it("cancels a wait for an outside program and throws the downloaded version away", async () => {
    const h = host();
    h.procs = codexFromEditor();
    await h.row("codex");
    h.manager.startUpdate(["codex"]);
    await finished(h);
    expect((await h.row("codex")).state).toBe("waiting");

    const after = h.manager.cancelWaiting(["codex"]);
    expect(after.rows.find((row) => row.id === "codex")).toMatchObject({ state: "ready", canUpdate: true });
    expect(h.discarded).toEqual(["codex"]);
    h.procs = [];
    await pause(40);
    expect(h.updaterRuns).toEqual([]);
    expect(h.installed.codex).toBe("0.199.0");
  });

  it("releases the hold when the swap fails, and says why with a Retry left", async () => {
    const h = host();
    h.outcome = "fails";
    const state = { replying: true };
    await ownChat(h.registry, "codex", state, 5700);
    await h.row("codex");
    h.manager.startUpdate(["codex"]);
    const held = h.registry.begin("codex", { kind: "chat" });
    state.replying = false;

    (await held).end();
    await finished(h);
    expect(h.registry.held("codex")).toBeNull();
    expect(await h.row("codex")).toMatchObject({
      state: "failed", version: "0.199.0", updateAvailable: true, canUpdate: true,
      detail: "The new version did not start from its place. The previous version was put back.",
    });
  });

  it("holds new turns from the moment an update is asked for, so none starts before the swap does", async () => {
    const h = host();
    await h.row("codex");
    h.finishUpdate = () => {};
    h.manager.startUpdate(["codex"]);
    // The very next thing: a turn that tries to start before the update has checked anything.
    let started = false;
    const turn = h.registry.begin("codex", { kind: "chat" }).then((use) => {
      started = true;
      return use;
    });
    await until("the swap to start", () => h.updaterRuns.length === 1);
    expect(started).toBe(false);
    h.finishUpdate!();
    (await turn).end();
    await finished(h);
  });

  it("Update all: Claude updates now with its reply running, Codex waits for its own, by each one's rule", async () => {
    const h = host();
    const state = { replying: true };
    await ownChat(h.registry, "codex", state, 5800);
    await ownChat(h.registry, "claude", { replying: true }, 5801);
    await h.row("codex");

    const started = h.manager.startUpdate(["claude", "codex"]);
    expect(started.snapshot!.rows.find((row) => row.id === "codex")!.state).toBe("waiting");
    expect(started.snapshot!.rows.find((row) => row.id === "claude")!.state).toBe("queued");
    await until("claude to update", () => h.installed.claude === "2.1.358" && !h.manager.isUpdateRunning());
    expect(h.registry.held("claude")).toBeNull();
    expect(h.registry.held("codex")).toBe("waiting");
    expect(await h.row("codex")).toMatchObject({ state: "waiting" });
    expect(await h.row("claude")).toMatchObject({ state: "updated", version: "2.1.358" });

    state.replying = false;
    await until("codex to update", () => h.installed.codex === "0.200.0" && !h.manager.isUpdateRunning());
    expect(h.updaterRuns).toEqual(["claude", "codex"]);
    expect(h.registry.held("codex")).toBeNull();
  });

  it("a Bridge restart drops the armed update and its hold, and the next reading says so", async () => {
    const h = host();
    await ownChat(h.registry, "codex", { replying: true }, 5900);
    await h.row("codex");
    h.manager.startUpdate(["codex"]);
    const held = h.registry.begin("codex", { kind: "chat" });
    await pause(10);

    // The Bridge stops: what waited is let go, and nothing was installed.
    await h.manager.close();
    (await held).end();
    expect(h.registry.held("codex")).toBeNull();
    expect(h.updaterRuns).toEqual([]);

    const next = h.restart();
    const row = await next.row("codex");
    expect(row).toMatchObject({ state: "ready", canUpdate: true, detail: DROPPED_BY_RESTART });
    expect(next.registry.held("codex")).toBeNull();
    // Said once: a recheck clears it, and a second restart does not bring it back.
    expect((await next.manager.refresh()).rows.find((r) => r.id === "codex")!.detail).toBe("Ready to update");
    expect((await next.restart().row("codex")).detail).toBe("Ready to update");
  });
});

describe("what a Bridge does at start", () => {
  it("says what the last stop did on a row that offers no update: one it could not put back reads as failed", async () => {
    const h = host();
    // OpenCode is not installed here (as an installation that could not be put back reads), and Claude's
    // latest version could not be looked up: neither row offers an update.
    const notes = (h.manager as unknown as { startNotes: Map<CliId, string> }).startNotes;
    const quiet = host({ deps: { fetchLatestVersion: async () => null } });
    const quietNotes = (quiet.manager as unknown as { startNotes: Map<CliId, string> }).startNotes;
    notes.set("opencode", UNREPAIRED_AT_START);
    quietNotes.set("claude", RESTORED_AT_START);

    expect(await h.row("opencode")).toMatchObject({ state: "failed", canUpdate: false, detail: UNREPAIRED_AT_START });
    const restored = await quiet.row("claude");
    expect(restored.updateAvailable).toBeUndefined();
    expect(restored).toMatchObject({ state: "ready", canUpdate: false, detail: RESTORED_AT_START });
    // Said until the person has looked: a recheck clears it.
    expect((await h.manager.refresh()).rows.find((r) => r.id === "opencode")).toMatchObject({ state: "missing" });
  });

  it("puts a half-done swap back before the first reading of the installation", async () => {
    const appData = mkdtempSync(join(tmpdir(), "meridian-cli-start-"));
    dirs.push(appData);
    const prefix = join(appData, "npm");
    const pkg = join(prefix, "node_modules", "@anthropic-ai", "claude-code");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    mkdirSync(join(prefix, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(join(prefix, "node_modules", "npm", "bin", "npm-cli.js"), "");
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.1.356" }));
    const exe = join(pkg, "bin", "claude.exe");
    writeFileSync(`${exe}.old.1700000000000`, "the old program");
    const journal = join(prefix, ".meridian-cli-update", "claude", "swap.json");
    mkdirSync(join(prefix, ".meridian-cli-update", "claude"), { recursive: true });
    writeFileSync(journal, JSON.stringify({
      schema: "meridian-cli-swap/v1", cli: "claude", fromVersion: "2.1.356", toVersion: "2.1.358", time: 1700000000000,
      state: "swapping", entries: [{ target: exe, aside: `${exe}.old.1700000000000`, staged: join(prefix, "gone") }],
    }));
    const manager = new CliUpdatesManager({
      platform: "win32", env: { APPDATA: appData }, fs: defaultFileSystem,
      runner: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false }),
      termhostOrigin: "http://127.0.0.1:8750", token: "test-token",
      listSessions: async () => new Map(), externalProcessScanner: async () => [],
      fetchLatestVersion: async (name) => name === "@anthropic-ai/claude-code" ? "2.1.358" : null,
      repairAtStart: true,
    });
    managers.push(manager);
    // The very first reading, asked for before the repair has had its turn: it is not of a
    // half-swapped installation (its program missing), and it already carries the note.
    const row = (await manager.getSnapshot()).rows.find((r) => r.id === "claude")!;
    expect(row).toMatchObject({ state: "ready", version: "2.1.356", canUpdate: true, detail: RESTORED_AT_START });
    expect(readFileSync(exe, "utf8")).toBe("the old program");
  });
  it("puts back a swap a stopped Bridge left half done, removes free leftovers, and says so on the row", async () => {
    const appData = mkdtempSync(join(tmpdir(), "meridian-cli-start-"));
    dirs.push(appData);
    const prefix = join(appData, "npm");
    const pkg = join(prefix, "node_modules", "@anthropic-ai", "claude-code");
    mkdirSync(join(pkg, "bin"), { recursive: true });
    mkdirSync(join(prefix, "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(join(prefix, "node_modules", "npm", "bin", "npm-cli.js"), "");
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.1.356" }));
    // The program was renamed aside and its replacement never arrived.
    const exe = join(pkg, "bin", "claude.exe");
    writeFileSync(`${exe}.old.1700000000000`, "the old program");
    // A leftover of an earlier update that nothing uses any more.
    writeFileSync(`${exe}.old.1600000000000`, "older still");
    const journal = join(prefix, ".meridian-cli-update", "claude", "swap.json");
    mkdirSync(join(prefix, ".meridian-cli-update", "claude", "staging"), { recursive: true });
    writeFileSync(journal, JSON.stringify({
      schema: "meridian-cli-swap/v1", cli: "claude", fromVersion: "2.1.356", toVersion: "2.1.358", time: 1700000000000,
      state: "swapping", entries: [{ target: exe, aside: `${exe}.old.1700000000000`, staged: join(prefix, "gone") }],
    }));

    const manager = new CliUpdatesManager({
      platform: "win32", env: { APPDATA: appData }, fs: defaultFileSystem,
      runner: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false }),
      termhostOrigin: "http://127.0.0.1:8750", token: "test-token",
      listSessions: async () => new Map(), externalProcessScanner: async () => [],
      fetchLatestVersion: async (name) => name === "@anthropic-ai/claude-code" ? "2.1.358" : null,
      repairAtStart: true,
    });
    managers.push(manager);
    await manager.whenRepaired();

    expect(readFileSync(exe, "utf8")).toBe("the old program");
    expect(existsSync(journal)).toBe(false);
    expect(existsSync(join(prefix, ".meridian-cli-update"))).toBe(false);
    expect(existsSync(`${exe}.old.1600000000000`)).toBe(false);
    const row = (await manager.getSnapshot()).rows.find((r) => r.id === "claude")!;
    expect(row).toMatchObject({ state: "ready", version: "2.1.356", canUpdate: true, detail: RESTORED_AT_START });
    // Said once.
    expect((await manager.refresh()).rows.find((r) => r.id === "claude")!.detail).toBe(KEEPS_OLD_VERSION);
  });
});