import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ProjectChat, RESTART_RESUME_PLAN_NOTICE, RESTART_RESUME_PROMPT, RESTART_RESUME_TASK_NOTICE,
} from "./project-chat.js";
import { createLauncherRestart, RESTART_EXIT_CODE } from "./launcher-restart.js";
import { PostMergeDeploy, restartBlockerTotal } from "./post-merge-deploy.js";
import { parsePersistedMessages, transcriptFileName, TRANSCRIPTS_DIR_NAME } from "./project-chat/store.js";
import { runGit } from "./sessions/worktree.js";

const fixture = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
const claudeTurns = fileURLToPath(new URL("./project-chat/fake-claude-turns.mjs", import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type SavedRow = {
  resumeOnRestart?: string; restartResumed?: boolean; landed?: boolean; folder?: string; branch?: string;
  plan?: { state: string; steps: { status: string }[] };
};

describe("ProjectChat: resuming tasks a Bridge restart cut off", () => {
  let root: string;
  let repo: string;
  const chats: ProjectChat[] = [];
  const project = () => ({ key: "alpha", folder: repo });
  const indexPath = () => join(root, "project-chat.json");
  const savedRows = () => JSON.parse(readFileSync(indexPath(), "utf8")) as Record<string, SavedRow>;
  const saved = (id: string) => savedRows()[`alpha\u0000${id}`]!;
  /** A task's transcript as saved on disk; empty when nothing was saved for it. */
  const transcript = (id: string) => {
    const file = join(root, TRANSCRIPTS_DIR_NAME, transcriptFileName(`alpha\u0000${id}`));
    return existsSync(file) ? parsePersistedMessages(JSON.parse(readFileSync(file, "utf8"))) : [];
  };

  /** A Bridge's chat. With `hang`, every turn its CLIs are given runs until the Bridge stops. `asked` collects
   *  what each CLI was sent, and `onSpawn` runs as each CLI starts. With `notice`, the CLI is a Claude that was
   *  killed with a background command running: it opens with a turn of its own about that. */
  function newChat(opts: { hang?: boolean; asked?: string[]; onSpawn?: () => void; onChild?: (child: ChildProcess) => void; delayMs?: number; onChatIdle?: () => void; notice?: boolean } = {}): ProjectChat {
    const chat = new ProjectChat(root, {
      ...(opts.onChatIdle ? { onChatIdle: opts.onChatIdle } : {}),
      taskHome: join(root, "tasks"),
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      closeRetryDelayMs: 0,
      ...(opts.delayMs !== undefined ? { restartResumeDelayMs: opts.delayMs } : {}),
      spawnCli: ({ provider, cwd, env }) => {
        opts.onSpawn?.();
        const child = spawn(process.execPath, opts.notice ? [claudeTurns] : [fixture, provider], {
          cwd, stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env, ...env, MERIDIAN_FAKE_CLI_HANG: opts.hang ? "1" : "",
            ...(opts.notice ? { MERIDIAN_FAKE_NOTICE: "1", MERIDIAN_FAKE_EDIT: "resumed.txt" } : {}),
          },
        });
        opts.onChild?.(child);
        const write = child.stdin.write.bind(child.stdin) as (...args: unknown[]) => boolean;
        child.stdin.write = ((...args: unknown[]) => {
          opts.asked?.push(String(args[0]));
          return write(...args);
        }) as typeof child.stdin.write;
        return child;
      },
    });
    chats.push(chat);
    return chat;
  }

  it("stops a hung task CLI before a timed-out close hands off to the launcher", async () => {
    const children: ChildProcess[] = [];
    const chat = newChat({ hang: true, onChild: (child) => children.push(child) });
    const task = await chat.createSession(project(), { title: "Hung task" });
    chat.send({ ...project(), folder: task.folder!, session: task.id }, "Wait", []);
    await until("CLI running", () => children.length > 0 && chat.activeTurns === 1);
    const child = children[0]!;
    const alive = () => child.exitCode === null && child.signalCode === null;
    expect(alive()).toBe(true);
    const exits: boolean[] = [];
    createLauncherRestart({
      close: () => new Promise<void>(() => {}),
      closeLimitMs: 40,
      stopRemainingClis: () => chat.stopRemainingClis(),
      exit: () => exits.push(alive()),
      appendLog: () => {},
    })();
    await until("launcher handoff", () => exits.length > 0);
    expect(exits).toEqual([false]);
  });

  async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await pause(30);
    }
    throw new Error(`Timed out waiting for ${what}`);
  }

  const session = async (chat: ProjectChat, id: string) => (await chat.listSessions("alpha")).find((item) => item.id === id)!;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-restart-resume-"));
    repo = join(root, "repo");
    await runGit(["init", "-b", "main", repo], root);
    await runGit(["config", "user.name", "Test"], repo);
    await runGit(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await runGit(["add", "-A"], repo);
    await runGit(["commit", "-m", "init"], repo);
  });

  afterEach(async () => {
    for (const chat of chats.splice(0)) await chat.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A Bridge with four things in flight: a task's turn, a Grouped Plan Run on its first step, a Project Chat
   *  tab's turn, and a task's pull request turn. */
  async function bridgeWithWorkInFlight() {
    const chat = newChat({ hang: true });
    const task = await chat.createSession(project(), { title: "Normal task" });
    const plan = await chat.createSession(project(), {
      title: "Grouped plan",
      planSteps: [{ title: "One", prompt: "Do one" }, { title: "Two", prompt: "Do two" }],
    });
    const tab = await chat.createSession(project(), { title: "Planning tab", projectChat: true });
    const shipping = await chat.createSession(project(), { title: "Shipping task" });
    chat.send({ key: "alpha", folder: task.folder!, session: task.id }, "Build the thing", []);
    chat.startPlan(project(), plan.id);
    chat.send({ key: "alpha", folder: repo, session: tab.id }, "Think about it", []);
    chat.send({ key: "alpha", folder: shipping.folder!, session: shipping.id }, "Open the pull request", [], { pr: true });
    await until("four turns in flight", () => chat.activeTurns === 4);
    return { chat, task, plan, tab, shipping };
  }

  it("marks a task's turn and a running plan when the Bridge stops, and never a Project Chat tab or a pull request turn", async () => {
    const { chat, task, plan, tab, shipping } = await bridgeWithWorkInFlight();

    // The marks are on disk while the work runs, so a Bridge that is killed leaves them behind too.
    expect(saved(task.id).resumeOnRestart).toBe("task");
    expect(saved(plan.id).resumeOnRestart).toBe("plan");
    expect(saved(tab.id).resumeOnRestart).toBeUndefined();
    expect(saved(shipping.id).resumeOnRestart).toBeUndefined();

    await chat.dispose();
    expect(saved(task.id).resumeOnRestart).toBe("task");
    expect(saved(plan.id).resumeOnRestart).toBe("plan");
    expect(saved(tab.id).resumeOnRestart).toBeUndefined();
    expect(saved(shipping.id).resumeOnRestart).toBeUndefined();
  }, 60_000);

  it("holds a Bridge restart only for work that would not resume: Project Chat and pull request turns, never a task or plan step", async () => {
    const { chat, task, plan, tab, shipping } = await bridgeWithWorkInFlight();
    const turnId = (id: string) =>
      (chat as unknown as { projects: Map<string, { turn: { id: string } | null }> }).projects.get(`alpha\u0000${id}`)!.turn!.id;
    expect(chat.restartBlockers).toEqual({ projectChats: 1, shipping: 1, tasks: 0 });

    chat.cancel({ key: "alpha", folder: repo, session: tab.id }, turnId(tab.id));
    await until("the Project Chat turn to end", () => chat.restartBlockers.projectChats === 0);
    expect(chat.restartBlockers).toEqual({ projectChats: 0, shipping: 1, tasks: 0 });
    chat.cancel({ key: "alpha", folder: shipping.folder!, session: shipping.id }, turnId(shipping.id));
    await until("the pull request turn to end", () => chat.restartBlockers.shipping === 0);

    // The task's turn and the plan's step still run, and hold nothing.
    expect(chat.activeTurns).toBe(2);
    expect(chat.restartBlockers).toEqual({ projectChats: 0, shipping: 0, tasks: 0 });
    expect(chat.markWorkForRestart()).toBe(true);
    expect(saved(task.id).resumeOnRestart).toBe("task");
    expect(saved(plan.id).resumeOnRestart).toBe("plan");

    // A turn the person is stopping would not resume, so the restart waits the moment it takes to end.
    chat.cancel({ key: "alpha", folder: task.folder!, session: task.id }, turnId(task.id));
    if (chat.activeTurns === 2) expect(chat.restartBlockers.tasks).toBe(1);
    await until("the stopped turn to end", () => chat.activeTurns === 1);
    expect(chat.restartBlockers).toEqual({ projectChats: 0, shipping: 0, tasks: 0 });
  }, 60_000);

  it("launches a queued Bridge restart while a task's turn and a parallel plan wave still run, once the Project Chat turn ends, with their marks on disk", async () => {
    // Wired as the server wires them: the restart waits on the chat's blockers, saves the marks before it
    // launches, and looks again whenever a turn ends.
    const served = join(root, "served");
    mkdirSync(join(served, "scripts"), { recursive: true });
    writeFileSync(join(served, "scripts", "restart-service.ps1"), "");
    const launched: string[] = [];
    let marksAtLaunch: (string | undefined)[] = [];
    const deployRef: { current?: PostMergeDeploy } = {};
    const chat = newChat({ hang: true, onChatIdle: () => deployRef.current?.onChatIdle() });
    const task = await chat.createSession(project(), { title: "Normal task" });
    const plan = await chat.createSession(project(), {
      title: "Parallel plan",
      planSteps: ["a", "b"].map((id) => ({ id, title: id, prompt: `Add ${id}`, dependsOn: [] })),
    });
    const tab = await chat.createSession(project(), { title: "Planning tab", projectChat: true });
    const deploy = new PostMergeDeploy({
      servedRepo: served,
      restartBlocking: () => restartBlockerTotal({ ...chat.restartBlockers, reviews: 0 }),
      prepareRestart: () => chat.markWorkForRestart(),
      launchDetached: (command) => {
        marksAtLaunch = [saved(task.id).resumeOnRestart, saved(plan.id).resumeOnRestart];
        launched.push(command);
      },
    });
    deployRef.current = deploy;

    chat.send({ key: "alpha", folder: task.folder!, session: task.id }, "Build the thing", []);
    chat.startPlan(project(), plan.id);
    chat.send({ key: "alpha", folder: repo, session: tab.id }, "Think about it", []);
    // One task turn, two parallel plan steps, one Project Chat turn.
    await until("four pieces of work in flight", () => chat.activeTurns === 4);
    expect(chat.restartBlockers).toEqual({ projectChats: 1, shipping: 0, tasks: 0 });

    // The Project Chat turn would not resume: the restart is queued, nothing is launched.
    deploy.restartBridge();
    expect(launched).toHaveLength(0);
    expect(deploy.status().bridgeRestartPending).toBe(true);

    const tabTurn = (chat as unknown as { projects: Map<string, { turn: { id: string } | null }> })
      .projects.get(`alpha\u0000${tab.id}`)!.turn!.id;
    chat.cancel({ key: "alpha", folder: repo, session: tab.id }, tabTurn);
    await until("the queued restart to launch", () => launched.length === 1);

    // The task's turn and both plan steps were still running when it launched, marked to resume.
    expect(chat.activeTurns).toBe(3);
    expect(marksAtLaunch).toEqual(["task", "plan"]);
    expect(saved(tab.id).resumeOnRestart).toBeUndefined();
  }, 60_000);

  it("restarts through the launcher as it does through the script: waits for Project Chat and pull request turns, cuts a task and a plan off with their marks saved before the exit, and the next Bridge resumes them", async () => {
    const served = join(root, "served");
    mkdirSync(join(served, "scripts"), { recursive: true });
    writeFileSync(join(served, "scripts", "restart-service.ps1"), "");
    const deployRef: { current?: PostMergeDeploy } = {};
    const chat = newChat({ hang: true, onChatIdle: () => deployRef.current?.onChatIdle() });
    const task = await chat.createSession(project(), { title: "Normal task" });
    const plan = await chat.createSession(project(), {
      title: "Grouped plan",
      planSteps: [{ title: "One", prompt: "Do one" }, { title: "Two", prompt: "Do two" }],
    });
    const tab = await chat.createSession(project(), { title: "Planning tab", projectChat: true });
    const shipping = await chat.createSession(project(), { title: "Shipping task" });

    const steps: string[] = [];
    let marksWhenAsked: (string | undefined)[] = [];
    let marksAtExit: (string | undefined)[] = [];
    const exits: number[] = [];
    const marks = () => [task, plan, tab, shipping].map((row) => saved(row.id).resumeOnRestart);
    // The launcher path as the server wires it: the Bridge's own close, then the exit code.
    const throughLauncher = createLauncherRestart({
      stopRemainingClis: () => chat.stopRemainingClis(),
      close: () => { steps.push("close"); return chat.dispose(); },
      exit: (code) => { steps.push("exit"); marksAtExit = marks(); exits.push(code); },
      appendLog: () => {},
    });
    const deploy = new PostMergeDeploy({
      servedRepo: served,
      restartBlocking: () => restartBlockerTotal({ ...chat.restartBlockers, reviews: 0 }),
      prepareRestart: () => { steps.push("marks"); return chat.markWorkForRestart(); },
      launcherRestart: () => { steps.push("launcher"); marksWhenAsked = marks(); throughLauncher(); return true; },
      launchDetached: () => { steps.push("script"); },
    });
    deployRef.current = deploy;

    chat.send({ key: "alpha", folder: task.folder!, session: task.id }, "Build the thing", []);
    chat.startPlan(project(), plan.id);
    chat.send({ key: "alpha", folder: repo, session: tab.id }, "Think about it", []);
    chat.send({ key: "alpha", folder: shipping.folder!, session: shipping.id }, "Open the pull request", [], { pr: true });
    await until("four turns in flight", () => chat.activeTurns === 4);

    // A Project Chat turn and a pull request turn are running: the restart is queued, nothing closes.
    deploy.restartBridge();
    expect(steps).toEqual([]);
    const turnId = (id: string) =>
      (chat as unknown as { projects: Map<string, { turn: { id: string } | null }> }).projects.get(`alpha\u0000${id}`)!.turn!.id;
    chat.cancel({ key: "alpha", folder: repo, session: tab.id }, turnId(tab.id));
    await until("the Project Chat turn to end", () => chat.restartBlockers.projectChats === 0);
    expect(steps).toEqual([]);
    chat.cancel({ key: "alpha", folder: shipping.folder!, session: shipping.id }, turnId(shipping.id));

    // Both ended: the restart runs while the task's turn and the plan's step are still in flight.
    await until("the Bridge to exit for its launcher", () => exits.length === 1);
    expect(exits).toEqual([RESTART_EXIT_CODE]);
    expect(steps).toEqual(["marks", "launcher", "close", "exit"]);
    expect(marksWhenAsked).toEqual(["task", "plan", undefined, undefined]);
    expect(marksAtExit).toEqual(["task", "plan", undefined, undefined]);

    // The next Bridge picks both up, as it does after the script's kill.
    const next = newChat({ delayMs: 20 });
    expect(await next.resumeInterruptedTasks()).toBe(2);
    await until("the plan to complete", async () => {
      const row = await session(next, plan.id);
      return row.plan?.state === "completed" && !row.running;
    });
    await until("the task's turn to end", async () => !(await session(next, task.id)).running);
    expect(saved(task.id).resumeOnRestart).toBeUndefined();
    expect(saved(tab.id).resumeOnRestart).toBeUndefined();
    expect(saved(shipping.id).resumeOnRestart).toBeUndefined();
  }, 90_000);

  it("holds a restart for the last wave of a plan the person paused, which would not resume", async () => {
    const chat = newChat({ hang: true });
    const plan = await chat.createSession(project(), {
      title: "Parallel plan",
      planSteps: ["a", "b"].map((id) => ({ id, title: id, prompt: `Add ${id}`, dependsOn: [] })),
    });
    chat.startPlan(project(), plan.id);
    await until("both steps in flight", () => chat.activeTurns === 2);
    expect(chat.restartBlockers).toEqual({ projectChats: 0, shipping: 0, tasks: 0 });
    chat.pausePlan(project(), plan.id);
    expect(chat.restartBlockers).toEqual({ projectChats: 0, shipping: 0, tasks: 2 });
    expect(chat.markWorkForRestart()).toBe(true);
    expect(saved(plan.id).resumeOnRestart).toBeUndefined();
  }, 60_000);

  it("never resumes a turn the person stopped, even when the Bridge goes down before the turn has ended", async () => {
    const { chat, task, plan } = await bridgeWithWorkInFlight();
    const turnId = (id: string) =>
      (chat as unknown as { projects: Map<string, { turn: { id: string } | null }> }).projects.get(`alpha\u0000${id}`)!.turn!.id;
    chat.cancel({ key: "alpha", folder: task.folder!, session: task.id }, turnId(task.id));
    chat.cancel({ key: "alpha", folder: plan.folder!, session: plan.id }, turnId(plan.id));

    // Off disk at once, before the turns' own cleanup: what a Bridge killed right now leaves behind.
    const killedIndex = readFileSync(indexPath(), "utf8");
    expect(saved(task.id).resumeOnRestart).toBeUndefined();
    expect(saved(plan.id).resumeOnRestart).toBeUndefined();
    expect(saved(plan.id).plan).toMatchObject({ state: "paused" });

    await chat.dispose();
    expect(saved(task.id).resumeOnRestart).toBeUndefined();
    expect(saved(plan.id).resumeOnRestart).toBeUndefined();

    for (const index of [readFileSync(indexPath(), "utf8"), killedIndex]) {
      writeFileSync(indexPath(), index);
      let spawned = 0;
      const next = newChat({ onSpawn: () => spawned++ });
      expect(await next.resumeInterruptedTasks()).toBe(0);
      expect(spawned).toBe(0);
      await next.dispose();
    }
  }, 60_000);

  it("removes the mark when a turn ends on its own, so a later restart resumes nothing", async () => {
    const chat = newChat();
    const task = await chat.createSession(project(), { title: "Quick task" });
    chat.send({ key: "alpha", folder: task.folder!, session: task.id }, "Say hello", []);
    expect(saved(task.id).resumeOnRestart).toBe("task");
    await until("the turn to end", () => chat.activeTurns === 0);
    expect(saved(task.id).resumeOnRestart).toBeUndefined();
    await chat.dispose();

    let spawned = 0;
    const next = newChat({ onSpawn: () => spawned++ });
    expect(await next.resumeInterruptedTasks()).toBe(0);
    expect(spawned).toBe(0);
  }, 60_000);

  it("resumes the task and the plan once the next Bridge starts, with the marks off disk before either is touched", async () => {
    const first = await bridgeWithWorkInFlight();
    await first.chat.dispose();
    expect(saved(first.plan.id).plan!.steps[0]!.status).toBe("running");

    const asked: string[] = [];
    const marksAtSpawn: (string | undefined)[] = [];
    const chat = newChat({
      asked,
      delayMs: 20,
      onSpawn: () => marksAtSpawn.push(saved(first.task.id).resumeOnRestart, saved(first.plan.id).resumeOnRestart),
    });
    chat.scheduleRestartResume();
    await until("the task and the plan to be resumed", async () =>
      (await session(chat, first.task.id)).running || (await session(chat, first.plan.id)).running || marksAtSpawn.length > 0);

    await until("the plan to complete", async () => {
      const row = await session(chat, first.plan.id);
      return row.plan?.state === "completed" && !row.running;
    });
    await until("the task's turn to end", async () => !(await session(chat, first.task.id)).running);

    // No CLI was started while a mark was still on disk.
    expect(marksAtSpawn.length).toBeGreaterThan(0);
    expect(marksAtSpawn.every((mark) => mark === undefined)).toBe(true);

    // The task's CLI was asked to carry on; its transcript shows Meridian's own line and the reply.
    expect(asked.filter((line) => line.includes(RESTART_RESUME_PROMPT))).toHaveLength(1);
    const taskTranscript = transcript(first.task.id);
    expect(taskTranscript.some((m) => m.role === "notice" && m.text === RESTART_RESUME_TASK_NOTICE)).toBe(true);
    expect(taskTranscript.at(-1)).toMatchObject({ role: "assistant" });

    // The plan's cut-off step ran again from pending, and the plan went on to its end.
    const planRow = await session(chat, first.plan.id);
    expect(planRow.plan!.steps.map((step) => step.status)).toEqual(["done", "done"]);
    expect(transcript(first.plan.id).some((m) => m.role === "notice" && m.text === RESTART_RESUME_PLAN_NOTICE)).toBe(true);

    // Nothing was resumed for the tab or the pull request turn, and no mark is left anywhere.
    expect((await session(chat, first.shipping.id)).running).toBe(false);
    expect(transcript(first.shipping.id).some((m) => m.text === RESTART_RESUME_TASK_NOTICE)).toBe(false);
    for (const row of Object.values(savedRows())) {
      expect(row.resumeOnRestart).toBeUndefined();
      expect(row.restartResumed).toBeUndefined();
    }
    expect(await chat.resumeInterruptedTasks()).toBe(0);
  }, 90_000);

  it("shows, approves and commits what a resumed task does after Claude's own notice about a background command", async () => {
    const first = newChat({ hang: true });
    const task = await first.createSession(project(), { title: "Cut off" });
    first.send({ key: "alpha", folder: task.folder!, session: task.id }, "Build the thing", []);
    await until("the turn", () => first.activeTurns === 1);
    await first.dispose();

    const chat = newChat({ notice: true });
    // What automation is told: the task is at rest, and where its branch stands then.
    const atRest: { running: boolean; files: string }[] = [];
    chat.setTaskTurnSettledHandler((key, id) => {
      const { running } = chat.automationTask(key, id)!.summary;
      void runGit(["ls-tree", "--name-only", "HEAD"], task.folder!).then(({ stdout }) => atRest.push({ running, files: stdout }));
    });
    expect(await chat.resumeInterruptedTasks()).toBe(1);
    await until("the task to be at rest", () => atRest.length > 0);

    expect(transcript(task.id).map(({ role, text }) => `${role}: ${text}`)).toEqual(expect.arrayContaining([
      `notice: ${RESTART_RESUME_TASK_NOTICE}`, "assistant: wrote resumed.txt", "notice: Committed 1 file.",
    ]));
    // Once, and only when the answer was over and its work was on the branch.
    expect(atRest).toEqual([{ running: false, files: expect.stringContaining("resumed.txt") }]);
    expect(chat.automationTask("alpha", task.id)!.lastTurn).toMatchObject({ outcome: "finished", commit: expect.any(String) });
    expect(chat.activeTurns).toBe(0);
  }, 60_000);

  it("resumes after a Bridge that was killed, and clears a parallel step's leftover worktree without touching the task's", async () => {
    const first = await bridgeWithWorkInFlight();
    // What a killed Bridge leaves: the index as it was while the work ran, and a step's temporary worktree.
    const killedIndex = readFileSync(indexPath(), "utf8");
    await first.chat.dispose();
    writeFileSync(indexPath(), killedIndex);
    const planSaved = saved(first.plan.id);
    expect(planSaved.plan).toMatchObject({ state: "running" });
    const stepBranch = `${planSaved.branch}-p2-abc123`;
    const stepFolder = join(dirname(planSaved.folder!), `${basename(planSaved.folder!)}-p2-abc123`);
    expect((await runGit(["worktree", "add", "-b", stepBranch, stepFolder, planSaved.branch!], repo)).code).toBe(0);

    const chat = newChat();
    expect(await chat.resumeInterruptedTasks()).toBe(2);
    // The sidebar's row is working again as soon as the pass has run.
    expect((await session(chat, first.task.id)).running).toBe(true);
    expect((await session(chat, first.plan.id)).plan).toMatchObject({ state: "running" });

    expect(existsSync(stepFolder)).toBe(false);
    expect((await runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${stepBranch}`], repo)).code).not.toBe(0);
    expect(existsSync(planSaved.folder!)).toBe(true);
    expect((await runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${planSaved.branch}`], repo)).code).toBe(0);

    await until("the plan to complete", async () => (await session(chat, first.plan.id)).plan?.state === "completed");
    await until("every turn to end", () => chat.activeTurns === 0);
  }, 90_000);

  it("resumes a plan and a task whose chats a browser has open again before the pass runs", async () => {
    const first = await bridgeWithWorkInFlight();
    await first.chat.dispose();

    const chat = newChat();
    // The page reconnects first: each stream opens its chat, whose saves replace the stored row object.
    const streams: string[] = [];
    for (const target of [first.plan, first.task]) {
      const res = Object.assign(new EventEmitter(), {
        destroyed: false, writableLength: 0, writeHead: () => res, flushHeaders: () => {},
        write: (chunk: string) => { streams.push(chunk); return true; }, end: () => {}, destroy: () => {},
      });
      await chat.stream({ key: "alpha", folder: target.folder!, session: target.id }, res as unknown as ServerResponse);
    }
    expect(streams.length).toBeGreaterThan(0);

    expect(await chat.resumeInterruptedTasks()).toBe(2);
    expect((await session(chat, first.plan.id)).plan).toMatchObject({ state: "running" });
    expect((await session(chat, first.task.id)).running).toBe(true);
    expect(transcript(first.plan.id).some((m) => m.role === "notice" && m.text === RESTART_RESUME_PLAN_NOTICE)).toBe(true);

    await until("the plan to complete", async () => {
      const row = await session(chat, first.plan.id);
      return row.plan?.state === "completed" && !row.running;
    });
    await until("every turn to end", () => chat.activeTurns === 0);
    for (const id of [first.plan.id, first.task.id]) {
      expect(saved(id).resumeOnRestart).toBeUndefined();
      expect(saved(id).restartResumed).toBeUndefined();
    }
  }, 90_000);

  it("resumes one interruption once: work cut off a second time waits for the person", async () => {
    const first = await bridgeWithWorkInFlight();
    await first.chat.dispose();

    // The second Bridge resumes both, and is stopped while they run.
    const second = newChat({ hang: true });
    expect(await second.resumeInterruptedTasks()).toBe(2);
    await until("both to be in flight", () => second.activeTurns === 2);
    expect(saved(first.task.id)).toMatchObject({ restartResumed: true });
    expect(saved(first.task.id).resumeOnRestart).toBeUndefined();
    await second.dispose();
    expect(saved(first.task.id).resumeOnRestart).toBeUndefined();
    expect(saved(first.plan.id).resumeOnRestart).toBeUndefined();

    let spawned = 0;
    const third = newChat({ onSpawn: () => spawned++ });
    expect(await third.resumeInterruptedTasks()).toBe(0);
    expect(spawned).toBe(0);
    expect(saved(first.task.id).restartResumed).toBeUndefined();
    expect((await session(third, first.plan.id)).plan).toMatchObject({ state: "paused" });
    expect((await session(third, first.plan.id)).plan!.steps[0]!.status).toBe("pending");
  }, 90_000);

  it("skips a task whose copy is gone and one that has landed, and forgets their marks", async () => {
    const first = await bridgeWithWorkInFlight();
    await first.chat.dispose();
    await rm(saved(first.task.id).folder!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const rows = savedRows();
    rows[`alpha\u0000${first.plan.id}`]!.landed = true;
    writeFileSync(indexPath(), JSON.stringify(rows));

    let spawned = 0;
    const chat = newChat({ onSpawn: () => spawned++ });
    expect(await chat.resumeInterruptedTasks()).toBe(0);
    expect(spawned).toBe(0);
    expect(chat.activeTurns).toBe(0);
    for (const id of [first.task.id, first.plan.id]) {
      expect(saved(id).resumeOnRestart).toBeUndefined();
      expect(saved(id).restartResumed).toBeUndefined();
    }
    expect(await chat.resumeInterruptedTasks()).toBe(0);
  }, 60_000);

  it("goes on to the next task when one resume fails", async () => {
    const first = await bridgeWithWorkInFlight();
    await first.chat.dispose();

    const logged: string[] = [];
    const chat = new ProjectChat(root, {
      taskHome: join(root, "tasks"),
      log: (line) => logged.push(line),
      spawnCli: ({ provider, cwd }) => spawn(process.execPath, [fixture, provider], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
    });
    chats.push(chat);
    const send = chat.send.bind(chat);
    chat.send = (...args: Parameters<ProjectChat["send"]>) => {
      if (args[0].session === first.task.id) throw new Error("no CLI today");
      return send(...args);
    };
    expect(await chat.resumeInterruptedTasks()).toBe(1);
    expect(logged.some((line) => line.includes("no CLI today"))).toBe(true);
    expect(saved(first.task.id).resumeOnRestart).toBeUndefined();
    expect(saved(first.task.id).restartResumed).toBeUndefined();
    await until("the plan to complete", async () => (await session(chat, first.plan.id)).plan?.state === "completed");
  }, 90_000);

  it("cancels a pending startup resume when the Bridge stops first, and keeps the marks for the next start", async () => {
    const first = await bridgeWithWorkInFlight();
    await first.chat.dispose();

    let spawned = 0;
    const chat = newChat({ onSpawn: () => spawned++, delayMs: 60 });
    chat.scheduleRestartResume();
    await chat.dispose();
    await pause(200);
    expect(spawned).toBe(0);
    expect(saved(first.task.id).resumeOnRestart).toBe("task");
    expect(saved(first.plan.id).resumeOnRestart).toBe("plan");
    expect(await chat.resumeInterruptedTasks()).toBe(0);
  }, 60_000);
});
