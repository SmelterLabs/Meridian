import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectChat } from "./project-chat.js";
import { runGit, type GitRunner } from "./sessions/worktree.js";

/** Claude starting a turn by itself in a task: a command it left in the background ended. */
const fixture = fileURLToPath(new URL("./project-chat/fake-claude-turns.mjs", import.meta.url));

type Live = {
  turn: { id: string; own?: boolean; driver: unknown; permission: { visible: { id: string } } | null } | null;
  editing: boolean;
  conversation?: {
    messages: { role: string; text: string }[];
    /** What Claude did in a turn of its own that the chat does not follow yet. */
    own?: { passed: unknown[] };
  };
};

describe("ProjectChat: turns Claude starts by itself", () => {
  let root: string;
  let repo: string;
  let chat: ProjectChat;
  let autoApprove: boolean;
  /** Runs before each git call, so a test can hold a turn at its commit. */
  let beforeGit: (args: string[]) => Promise<void>;
  /** What was true each time the task was reported at rest, which is when automation looks at it. */
  let settled: { running: boolean }[];

  const until = async (what: string, check: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 15_000;
    while (!await check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-own-turn-"));
    repo = join(root, "repo");
    await runGit(["init", "-b", "main", repo], root);
    await runGit(["config", "user.name", "Test"], repo);
    await runGit(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await runGit(["add", "-A"], repo);
    await runGit(["commit", "-m", "init"], repo);
    autoApprove = true;
    beforeGit = async () => {};
    settled = [];
    const git: GitRunner = async (args, ...rest) => {
      await beforeGit(args);
      return runGit(args, ...rest);
    };
    chat = new ProjectChat(root, {
      taskHome: join(root, "tasks"),
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      closeRetryDelayMs: 0,
      git,
      toolSettings: { autoApproves: () => autoApprove, get: () => ({ passApiKeys: false }) } as never,
      spawnCli: ({ cwd, env }) => spawn(process.execPath, [fixture], { cwd, stdio: "pipe", env: { ...process.env, ...env } }),
    });
  });

  afterEach(async () => {
    await chat.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function newTask() {
    const task = await chat.createSession({ key: "alpha", folder: repo }, { title: "Task" });
    const project = { key: "alpha", folder: task.folder!, session: task.id };
    const live = () => (chat as unknown as { projects: Map<string, Live> }).projects.get(`alpha\u0000${task.id}`)!;
    const says = () => live().conversation?.messages.filter(({ role }) => role === "assistant").map(({ text }) => text) ?? [];
    const rest = () => until("the task to be at rest", () => !live().turn);
    const row = () => chat.automationTask("alpha", task.id)!;
    chat.setTaskTurnSettledHandler(() => { settled.push({ running: row().summary.running }); });
    const committed = async () => (await runGit(["ls-tree", "--name-only", "HEAD"], task.folder!)).stdout.split("\n");
    return { project, live, says, rest, row, committed };
  }

  it("shows what Claude says, approves what it asks and commits what it changes, and the task is busy meanwhile", async () => {
    const { project, live, says, rest, row, committed } = await newTask();
    chat.send(project, "[background 1200]", []);
    await until("the first reply to be over", () => says().length === 1 && !live().turn);
    let busy = false;
    await until("Claude's own turn", () => Boolean(live().turn?.own) && (busy = row().summary.running));
    expect(busy).toBe(true);
    await rest();
    expect(says()).toEqual(["started", "own turn wrote own.txt"]);
    expect(await committed()).toContain("own.txt");
    expect(row().lastTurn).toMatchObject({ outcome: "finished", commit: expect.any(String) });
    // Nothing that acts on a task at rest was told so while Claude was at work.
    expect(settled.map(({ running }) => running)).toEqual([false, false]);
  });

  it("asks the person when automatic approval is off", async () => {
    autoApprove = false;
    const { project, live, says, rest } = await newTask();
    chat.send(project, "[background 20]", []);
    await until("the request", () => Boolean(live().turn?.permission));
    chat.permission(project, live().turn!.permission!.visible.id, "allow");
    await until("the answer", () => says().length === 2);
    await rest();
    expect(says()[1]).toBe("own turn wrote own.txt");
  });

  it("loses nothing of a turn that starts while the last one is still being committed", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { project, live, says, rest, committed } = await newTask();
    let holding = false;
    beforeGit = async (args) => {
      if (args[0] === "status" && live().turn && !live().turn!.driver && !holding) {
        holding = true;
        await held;
      }
    };
    chat.send(project, "[background 1]", []);
    await until("the first turn's commit", () => holding);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(says()).toEqual(["started"]);
    release();
    await until("Claude's words", () => says().length === 2);
    await rest();
    expect(says()).toEqual(["started", "own turn wrote own.txt"]);
    expect(await committed()).toContain("own.txt");
    // The first turn ended into the second, so the task was at rest once.
    expect(settled).toHaveLength(1);
  });

  // Each holds the chat without a turn, so nothing but its own end can let Claude's turn in.
  it.each([
    ["the person's OK for changed checks is committing", "allow"],
    ["the task's branch is being checked out", "return"],
    ["a model change is refused", "model"],
  ] as const)("follows a turn that starts while %s, without waiting for a message", async (_what, action) => {
    autoApprove = false;
    const { project, live, says, rest, committed } = await newTask();
    const go = join(root, "command-ended");
    chat.send(project, `[background-until ${go}]`, []);
    await until("the first reply to be over", () => says().length === 1 && !live().turn);

    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let holding = false;
    const hold = async () => { holding = true; await held; };
    beforeGit = async () => { if (live().editing && !holding) await hold(); };
    const conversation = live().conversation!;
    const running = action === "allow" ? chat.allowChecks(project, "0".repeat(64))
      : action === "return" ? chat.returnToTaskBranch(project)
      : (() => {
        // Held where the chat opens, then refused with the CLI still running.
        const inner = chat as unknown as { open: (...args: unknown[]) => Promise<unknown> };
        const open = inner.open.bind(chat);
        inner.open = async (...args) => { inner.open = open; await hold(); return open(...args); };
        return chat.edit(project, "claude/no-such-model").then(() => "changed", (error: Error) => error.message);
      })();
    await until("the chat to be held", () => holding);
    await writeFile(go, "");
    await until("Claude's request to be kept", () => Boolean(conversation.own?.passed.length));
    expect(live().turn).toBeNull();
    release();
    const result = await running;
    if (action === "model") expect(result).toBe("Unknown model.");

    await until("the request", () => Boolean(live().turn?.permission));
    expect(live().turn?.own).toBe(true);
    chat.permission(project, live().turn!.permission!.visible.id, "allow");
    await until("the answer", () => says().length === 2);
    await rest();
    expect(says()[1]).toBe("own turn wrote own.txt");
    expect(await committed()).toContain("own.txt");
  });

  it("takes a message sent during Claude's own turn, and stops that turn like any other", async () => {
    const { project, live, says, rest, row } = await newTask();
    chat.send(project, "[background 20] [own-hold]", []);
    await until("Claude's own turn", () => says().length === 2);
    chat.send(project, "[join] hello", []);
    await until("the answer", () => says().length === 3);
    await rest();
    expect(says()[2]).toBe("answer:[join] hello");

    chat.send(project, "[background 20] [own-hold]", []);
    await until("Claude's own turn", () => says().length === 5 && Boolean(live().turn?.own));
    chat.cancel(project, live().turn!.id);
    await rest();
    expect(row().lastTurn).toMatchObject({ outcome: "stopped" });
    // The task list says so too, until a reply finishes.
    const listed = async () => (await chat.listSessions("alpha")).find((item) => item.id === project.session)!;
    expect((await listed()).lastReplyEnded).toBe("stopped");
    chat.send(project, "hello again", []);
    expect((await listed()).lastReplyEnded).toBeUndefined();
    await rest();
    expect(row().lastTurn).toMatchObject({ outcome: "finished" });
    expect((await listed()).lastReplyEnded).toBeUndefined();
  });

  it("does not hold up a plan: what Claude does between two steps is shown and committed with the next one", async () => {
    const task = await chat.createSession({ key: "alpha", folder: repo }, {
      title: "Plan",
      planSteps: [
        { id: "one", title: "One", prompt: "[background 1]" },
        { id: "two", title: "Two", prompt: "second step", dependsOn: ["one"] },
      ],
    });
    const row = async () => (await chat.listSessions("alpha")).find(({ id }) => id === task.id)!;
    chat.startPlan({ key: "alpha", folder: repo }, task.id);
    await until("the plan to end", async () => (await row()).plan?.state === "completed" && !(await row()).running);
    expect((await row()).plan!.steps.map(({ status }) => status)).toEqual(["done", "done"]);
    const { conversation } = (chat as unknown as { projects: Map<string, Live> }).projects.get(`alpha\u0000${task.id}`)!;
    const said = conversation!.messages.filter(({ role }) => role === "assistant").map(({ text }) => text);
    expect(said).toHaveLength(3);
    expect(said).toContain("own turn wrote own.txt");
    expect((await runGit(["ls-tree", "--name-only", "HEAD"], task.folder!)).stdout).toContain("own.txt");
  });

  it("leaves a question the task asked open: only the person answers it", async () => {
    const { project, rest, row, says } = await newTask();
    chat.send(project, "[background 800] [own-says The command passed.]", []);
    await until("the first reply", () => says().length === 1);
    await until("the first turn's record", () => Boolean(row().lastTurn));
    (row().lastTurn as { waiting?: string }).waiting = "which colour?";
    await until("Claude's words", () => says().length === 2);
    await rest();
    expect(row().lastTurn).toMatchObject({ outcome: "finished", waiting: "which colour?" });
  });
});
