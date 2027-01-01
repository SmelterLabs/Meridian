import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectChat } from "../project-chat.js";
import { ReviewSettingsStore } from "../review-settings.js";
import { runGit, type GitRunner } from "../sessions/worktree.js";
import { TaskReviewRunner } from "./review.js";
import {
  clonePlanRun,
  createPlanRun,
  formatPlanStepPrompt,
  nextPendingStepIndex,
  onlyBlockedPlanSteps,
  parsePlanStepBlocked,
  parsePlanStepsInput,
  PLAN_STEP_BLOCKED_MARKER,
  planStepCommitMessage,
  readPersistedPlanRun,
  readyPlanStepIndices,
} from "./plan-run.js";
import { ProjectChatStore } from "./store.js";

const fixture = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));

describe("plan-run helpers", () => {
  it("validates planSteps input bounds and non-empty fields", () => {
    expect(parsePlanStepsInput(null)).toBeNull();
    expect(parsePlanStepsInput([])).toBeNull();
    expect(parsePlanStepsInput([{ title: "Only one", prompt: "Do it" }])).toBeNull();
    expect(parsePlanStepsInput([{ title: " ", prompt: "A" }, { title: "B", prompt: "B" }])).toBeNull();
    expect(parsePlanStepsInput([{ title: "A", prompt: "" }, { title: "B", prompt: "B" }])).toBeNull();
    const valid = parsePlanStepsInput([
      { title: " Step 1 ", prompt: " Build API " },
      { title: " Step 2 ", prompt: " Build UI " },
    ]);
    expect(valid).toEqual([
      { title: "Step 1", prompt: "Build API" },
      { title: "Step 2", prompt: "Build UI" },
    ]);
  });

  it("recovers an in-flight running plan to paused on Bridge restart", () => {
    const initial = createPlanRun([
      { title: "Foundation", prompt: "Create schema" },
      { title: "Wiring", prompt: "Hook endpoints" },
    ]);
    initial.state = "running";
    initial.currentStepIndex = 1;
    initial.steps[0]!.status = "done";
    initial.steps[1]!.status = "running";

    const recovered = readPersistedPlanRun(clonePlanRun(initial));
    expect(recovered).toBeDefined();
    expect(recovered!.state).toBe("paused");
    expect(recovered!.currentStepIndex).toBe(1);
    expect(recovered!.steps[0]!.status).toBe("done");
    expect(recovered!.steps[1]!.status).toBe("pending");
  });

  it("formats step prompts and commit messages cleanly", () => {
    const plan = createPlanRun([
      { title: "Schema", prompt: "Add types" },
      { title: "Runner", prompt: "Wire state machine" },
    ]);
    expect(formatPlanStepPrompt(plan, 0)).toContain("[Plan Step 1/2: Schema]");
    expect(formatPlanStepPrompt(plan, 0)).toContain("Add types");
    expect(planStepCommitMessage("Grouped Plan Runs", plan, 1)).toBe("Grouped Plan Runs — Step 2/2: Runner");
    expect(nextPendingStepIndex(plan, 0)).toBe(0);
    plan.steps[0]!.status = "done";
    expect(nextPendingStepIndex(plan, 0)).toBe(1);
  });

  it("tells every step's session the one line that says a step was not completed", () => {
    const plan = createPlanRun([
      { id: "a", title: "Schema", prompt: "Add types", dependsOn: [] },
      { id: "b", title: "Runner", prompt: "Wire state machine", dependsOn: [] },
    ]);
    for (const prompt of [formatPlanStepPrompt(plan, 0), formatPlanStepPrompt(plan, 1, { parallel: true })]) {
      expect(prompt).toContain(`\`${PLAN_STEP_BLOCKED_MARKER} <one-line reason>\``);
      expect(prompt).toContain("Never write that line for a step you completed, including one that needed no changes.");
    }
  });

  it("reads the blocked line only as the last line of the reply, exactly as told", () => {
    expect(parsePlanStepBlocked("Nothing I can do here.\n\nMERIDIAN-STEP-BLOCKED: The release needs the merged branch.\n\n"))
      .toEqual({ reason: "The release needs the merged branch.", text: "Nothing I can do here." });
    expect(parsePlanStepBlocked("MERIDIAN-STEP-BLOCKED: no access\r\n")).toEqual({ reason: "no access", text: "" });
    // Prose is never read: a quote mid-reply, an indented or decorated copy, a sentence around it, no reason.
    expect(parsePlanStepBlocked("MERIDIAN-STEP-BLOCKED: quoted\nBut the step is done.")).toBeNull();
    expect(parsePlanStepBlocked("Done.\n  MERIDIAN-STEP-BLOCKED: indented")).toBeNull();
    expect(parsePlanStepBlocked("Done.\n`MERIDIAN-STEP-BLOCKED: in code`")).toBeNull();
    expect(parsePlanStepBlocked("Done.\nI would write MERIDIAN-STEP-BLOCKED: x if it were.")).toBeNull();
    expect(parsePlanStepBlocked("Done.\nMERIDIAN-STEP-BLOCKED:   ")).toBeNull();
    expect(parsePlanStepBlocked("Changed nothing; it was already right.")).toBeNull();
    expect(parsePlanStepBlocked("")).toBeNull();
    expect(parsePlanStepBlocked(`x\nMERIDIAN-STEP-BLOCKED: ${"r".repeat(900)}`)!.reason).toHaveLength(300);
  });

  it("keeps a blocked step across a save, and loads a plan saved before the field as it was", () => {
    const saved = {
      state: "failed", currentStepIndex: 1,
      steps: [
        { id: "step-1", title: "Build", prompt: "Build it", status: "done", blocked: true },
        { id: "step-2", title: "Release", prompt: "Release it", status: "failed", error: "Needs the merge.", blocked: true },
        { id: "step-3", title: "Old failure", prompt: "From an older version", status: "failed", error: "The step turn failed." },
      ],
    };
    const plan = readPersistedPlanRun(saved)!;
    expect(plan.steps.map((step) => step.blocked)).toEqual([undefined, true, undefined]);
    expect(plan.steps[2]).toMatchObject({ status: "failed", error: "The step turn failed." });
    expect(clonePlanRun(plan).steps[1]).toMatchObject({ blocked: true, error: "Needs the merge." });
    expect(onlyBlockedPlanSteps(plan)).toBe(false);
    plan.steps[2]!.status = "skipped";
    expect(onlyBlockedPlanSteps(plan)).toBe(true);
  });
});

describe("ProjectChat grouped plan runs", () => {
  let root: string;
  let repo: string;
  let chat: ProjectChat;
  let git: GitRunner;
  let edits: boolean;

  function openChat() {
    return new ProjectChat(root, {
      taskHome: join(root, "tasks"),
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      closeRetryDelayMs: 0,
      git: (...args) => git(...args),
      spawnCli: ({ provider, cwd }) => {
        const step = /-p(\d+)-[a-f0-9]+$/.exec(cwd);
        if (edits && step) writeFileSync(join(cwd, `part-${step[1]}.txt`), `part ${step[1]}\n`);
        return spawn(process.execPath, [fixture, provider], { cwd, stdio: ["pipe", "pipe", "pipe"] });
      },
    });
  }

  const parallelSteps = ["a", "b", "c"].map((id) => ({ id, title: id, prompt: `Add ${id}`, dependsOn: [] }));
  const review = { model: "claude:claude-opus-4-6", lane: "standard", verifyUi: false } as const;

  function fakeReviewer() {
    const runner = new TaskReviewRunner(root, new ReviewSettingsStore(root), {
      getTask: (p, s) => chat.getTaskForReview(p, s),
      getAvailableModels: async () => [{ id: review.model, label: "Reviewer" }],
      resolveAccountEnv: async () => ({ env: {}, accountId: undefined }),
      spawnCli: ({ cwd }) => spawn(process.execPath, [fixture, "claude", "fake-reviewer"], {
        cwd, stdio: ["pipe", "pipe", "pipe"],
      }),
    });
    chat.setLatestReviewProvider((p, s, sha) => runner.latestSummary(p, s, sha));
    return runner;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-plan-"));
    repo = join(root, "repo");
    await runGit(["init", "-b", "main", repo], root);
    await runGit(["config", "user.name", "Test"], repo);
    await runGit(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await runGit(["add", "-A"], repo);
    await runGit(["commit", "-m", "init"], repo);

    git = runGit;
    edits = true;
    chat = openChat();
  });

  afterEach(async () => {
    await chat.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function waitForPlanState(sessionId: string, expected: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const sessions = await chat.listSessions("alpha");
      const found = sessions.find((s) => s.id === sessionId);
      if (found?.plan?.state === expected && !found.running) return found;
      await new Promise((r) => setTimeout(r, 40));
    }
    const sessions = await chat.listSessions("alpha");
    throw new Error(`Timed out waiting for plan state=${expected}; got ${JSON.stringify(sessions.find((s) => s.id === sessionId)?.plan)}`);
  }

  it("runs all steps of a draft plan sequentially on one shared branch when started", async () => {
    const draft = await chat.createSession({ key: "alpha", folder: repo }, {
      title: "Context menus",
      draft: true,
      planSteps: [
        { title: "Primitive", prompt: "Build ContextMenu" },
        { title: "Sidebar", prompt: "Wire sidebar rows" },
        { title: "Canvas", prompt: "Wire session canvas" },
      ],
    });
    expect(draft.draft).toBe(true);
    expect(draft.plan?.state).toBe("idle");
    expect(draft.plan?.steps).toHaveLength(3);

    const started = await chat.startDraft({ key: "alpha", folder: repo }, draft.id);
    expect(started.draft).toBeUndefined();
    expect(started.branch).toBeTruthy();
    expect(started.plan?.state).toBe("running");

    const finished = await waitForPlanState(draft.id, "completed");
    expect(finished.plan?.currentStepIndex).toBe(3);
    expect(finished.plan?.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("supports pause, skip, and resume on a live plan", async () => {
    const created = await chat.createSession({ key: "alpha", folder: repo }, {
      title: "Three-step feature",
      planSteps: [
        { title: "Step one", prompt: "Do step one" },
        { title: "Step two", prompt: "Do step two" },
        { title: "Step three", prompt: "Do step three" },
      ],
    });
    expect(created.plan?.state).toBe("idle");
    expect(created.running).toBe(false);

    // Start step 1 and immediately request pause so it stops before step 2.
    chat.startPlan({ key: "alpha", folder: repo }, created.id);
    const pausedReq = chat.pausePlan({ key: "alpha", folder: repo }, created.id);
    expect(pausedReq.plan?.state).toBe("paused");

    const paused = await waitForPlanState(created.id, "paused");
    expect(paused.plan?.steps[0]!.status).toBe("done");
    expect(paused.plan?.steps[1]!.status).toBe("pending");
    expect(paused.plan?.currentStepIndex).toBe(1);

    // Skip step 2 -> stays paused at step 3.
    const skipped = chat.skipPlanStep({ key: "alpha", folder: repo }, created.id);
    expect(skipped.plan?.steps[1]!.status).toBe("skipped");
    expect(skipped.plan?.currentStepIndex).toBe(2);
    expect(skipped.plan?.state).toBe("paused");

    // Resume runs step 3 and completes the plan.
    chat.startPlan({ key: "alpha", folder: repo }, created.id);
    const completed = await waitForPlanState(created.id, "completed");
    expect(completed.plan?.steps.map((s) => s.status)).toEqual(["done", "skipped", "done"]);

    // Persisted plan survives reload.
    const reloaded = new ProjectChatStore(root).load();
    const savedRow = reloaded.get(`alpha\0${created.id}`);
    expect(savedRow?.plan?.state).toBe("completed");
  });

  it("retries a specific step on the same shared branch", async () => {
    const created = await chat.createSession({ key: "alpha", folder: repo }, {
      title: "Retryable plan",
      planSteps: [
        { title: "First", prompt: "Do first" },
        { title: "Second", prompt: "Do second" },
      ],
    });
    chat.startPlan({ key: "alpha", folder: repo }, created.id);
    const done = await waitForPlanState(created.id, "completed");
    expect(done.plan?.steps.map((s) => s.status)).toEqual(["done", "done"]);

    // Retry step 1 (index 0) and confirm it re-runs step 1 cleanly.
    chat.retryPlanStep({ key: "alpha", folder: repo }, created.id, 0);
    const afterRetry = await waitForPlanState(created.id, "completed");
    expect(afterRetry.plan?.steps.map((s) => s.status)).toEqual(["done", "done"]);
  });

  it("parses dependsOn DAGs, rejects cycles, and computes parallel ready waves", () => {
    const parsed = parsePlanStepsInput([
      { id: "1a", title: "Part A", prompt: "Do A", dependsOn: [] },
      { id: "1b", title: "Part B", prompt: "Do B", dependsOn: [] },
      { id: "2", title: "Combine", prompt: "Combine A and B", dependsOn: ["1a", "1b"] },
    ]);
    expect(parsed).toHaveLength(3);
    const plan = createPlanRun(parsed!);
    expect(readyPlanStepIndices(plan)).toEqual([0, 1]);
    plan.steps[0]!.status = "done";
    expect(readyPlanStepIndices(plan)).toEqual([1]);
    plan.steps[1]!.status = "done";
    expect(readyPlanStepIndices(plan)).toEqual([2]);

    // Cyclic dependency is rejected.
    expect(parsePlanStepsInput([
      { id: "a", title: "A", prompt: "A", dependsOn: ["b"] },
      { id: "b", title: "B", prompt: "B", dependsOn: ["a"] },
    ])).toBeNull();

    // Unknown dependency is rejected.
    expect(parsePlanStepsInput([
      { id: "a", title: "A", prompt: "A", dependsOn: ["missing"] },
      { id: "b", title: "B", prompt: "B", dependsOn: [] },
    ])).toBeNull();
  });

  it("starts a plan at creation with the steps that are ready, not with the first one listed", async () => {
    edits = false;
    const project = { key: "alpha", folder: repo };
    const chain = await chat.createSession(project, {
      title: "Listed backwards",
      start: true,
      planSteps: [
        { id: "ship", title: "ship", prompt: "Use what was built", dependsOn: ["build"] },
        { id: "build", title: "build", prompt: "Build it", dependsOn: [] },
      ],
    });
    expect(chain.plan?.steps.map((s) => s.status)).toEqual(["pending", "running"]);
    expect((await waitForPlanState(chain.id, "completed")).plan?.steps.map((s) => s.status)).toEqual(["done", "done"]);

    // Steps that wait for nothing start together, as they do when a saved plan is started.
    const wave = await chat.createSession(project, { title: "Side by side", start: true, planSteps: parallelSteps });
    expect(wave.plan?.steps.map((s) => s.status)).toEqual(["running", "running", "running"]);
    await waitForPlanState(wave.id, "completed");
  });

  it.each([true, false])("counts the combined branch after an early zero read (open chat: %s)", async (live) => {
    const project = { key: "alpha", folder: repo };
    const task = await chat.createSession(project, { title: "Parallel plan", planSteps: parallelSteps });
    expect((await chat.listSessions("alpha")).find(s => s.id === task.id)?.commits).toBe(0);
    chat.startPlan(project, task.id);
    if (live) {
      // Opening after dispatch replaces the row the workers captured. Each notice saves it again.
      const stream = Object.assign(new PassThrough(), { writeHead() {}, flushHeaders() {} });
      stream.resume();
      await chat.stream({ key: "alpha", session: task.id, folder: task.folder! }, stream as never);
    }
    const done = await waitForPlanState(task.id, "completed");
    const detail = (await chat.projectStatus(project, task.id)).task!;
    expect(detail.commits).toHaveLength(6);
    expect(done.plan?.steps.map(s => s.commitSha)).toContain(detail.headSha);
    expect(done).toMatchObject({ commits: 6, lastCommitModel: task.model, latestReview: null, pr: null });
    const saved = new ProjectChatStore(root);
    expect(saved.load().get(`alpha\0${task.id}`)).toMatchObject({
      commits: 6, lastCommitSha: detail.headSha, lastCommitModel: task.model,
    });
    expect(saved.getMessages(`alpha\0${task.id}`).filter(m => m.text.includes("finished and merged"))).toHaveLength(3);
  });

  it("keeps an empty parallel plan at zero without treating the base as a task commit", async () => {
    edits = false;
    const project = { key: "alpha", folder: repo };
    const task = await chat.createSession(project, { title: "No changes", planSteps: parallelSteps });
    chat.startPlan(project, task.id);
    expect(await waitForPlanState(task.id, "completed")).toMatchObject({ commits: 0, lastCommitModel: null });
    const key = `alpha\0${task.id}`;
    const store = new ProjectChatStore(root);
    const saved = store.load().get(key)!;
    expect(saved.lastCommitSha).toBeUndefined();
    await chat.dispose();

    // An older Bridge saved the base even though the count was already zero.
    saved.lastCommitSha = saved.base!;
    expect(store.trySaveIndex()).toBe(true);
    chat = openChat();
    expect(await waitForPlanState(task.id, "completed")).toMatchObject({ commits: 0, lastCommitModel: null });
    expect(new ProjectChatStore(root).load().get(key)?.lastCommitSha).toBeUndefined();
    const runner = fakeReviewer();
    try {
      await expect(runner.start("alpha", task.id, review)).rejects.toThrow("no commits to review");
    } finally {
      await runner.dispose();
    }
  });

  it("repairs a saved completed plan on an ordinary list read, retrying a transient Git failure only until success", async () => {
    const project = { key: "alpha", folder: repo };
    const task = await chat.createSession(project, { title: "Saved plan", planSteps: parallelSteps });
    chat.startPlan(project, task.id);
    await waitForPlanState(task.id, "completed");
    await chat.dispose();
    const key = `alpha\0${task.id}`;
    const store = new ProjectChatStore(root);
    const saved = store.load().get(key)!;
    const head = saved.lastCommitSha;
    saved.commits = 0;
    delete saved.lastCommitSha;
    delete saved.lastCommitModel;
    expect(store.trySaveIndex()).toBe(true);

    let reads = 0;
    git = async (args, cwd, timeout) => {
      if (args[0] === "rev-list" && ++reads === 1) throw new Error("busy");
      return runGit(args, cwd, timeout);
    };
    chat = openChat();
    const list = async () => (await chat.listSessions("alpha")).find(s => s.id === task.id);
    expect(await list()).toMatchObject({ commits: 0, plan: { state: "completed" } });
    expect(await list()).toMatchObject({ commits: 6, lastCommitModel: task.model, latestReview: null });
    expect(new ProjectChatStore(root).load().get(key)).toMatchObject({
      commits: 6, lastCommitSha: head, lastCommitModel: task.model, plan: saved.plan,
    });
    await list();
    expect(reads).toBe(2);
  });

  it("reviews the first wave and marks its approval stale when the next wave advances the combined branch", async () => {
    const project = { key: "alpha", folder: repo };
    const task = await chat.createSession(project, {
      title: "Two waves",
      planSteps: [...parallelSteps.slice(0, 2), ...["c", "d"].map(id => ({
        id, title: id, prompt: `Add ${id}`, dependsOn: ["a", "b"],
      }))],
    });
    chat.startPlan(project, task.id);
    chat.pausePlan(project, task.id);
    expect((await waitForPlanState(task.id, "paused")).commits).toBe(4);
    const head = (await runGit(["rev-parse", "HEAD"], task.folder!)).stdout.trim();
    const runner = fakeReviewer();
    try {
      const result = await runner.start("alpha", task.id, review);
      await vi.waitFor(() => expect(runner.activeRuns).toBe(0), { timeout: 5000 });
      expect((await waitForPlanState(task.id, "paused")).latestReview).toMatchObject({
        id: result.reviewId, commitSha: head, verdict: "approve", stale: false,
      });
      chat.startPlan(project, task.id);
      const completed = await waitForPlanState(task.id, "completed");
      expect(completed.commits).toBe(8);
      expect(completed.latestReview).toMatchObject({ id: result.reviewId, commitSha: head, stale: true });
      expect((await runner.snapshot("alpha", task.id)).stale).toBe(true);
    } finally {
      await runner.dispose();
    }
  });

  it("keeps successful merges when a sibling fails and a pre-wave list read returns late", async () => {
    const project = { key: "alpha", folder: repo };
    const task = await chat.createSession(project, {
      title: "Partial wave", planSteps: [...parallelSteps.slice(0, 2), { ...parallelSteps[2]!, prompt: "[fake:step-exit]" }],
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    git = async (args, cwd, timeout) => {
      const result = await runGit(args, cwd, timeout);
      if (!waiting && args[0] === "rev-list" && cwd === task.folder) {
        waiting = true;
        await held;
      }
      return result;
    };
    const pending = chat.listSessions("alpha");
    try {
      await vi.waitFor(() => expect(waiting).toBe(true));
      chat.startPlan(project, task.id);
      const failed = await waitForPlanState(task.id, "failed");
      expect(failed.plan?.steps.map(step => step.status)).toEqual(["done", "done", "failed"]);
      expect(failed.commits).toBe(4);
    } finally {
      release();
    }
    expect((await pending).find(s => s.id === task.id)?.commits).toBe(4);
    expect(new ProjectChatStore(root).load().get(`alpha\0${task.id}`)?.commits).toBe(4);
  });

  it("runs independent parallel wave steps concurrently in sub-worktrees, merges them, then runs dependent step", async () => {
    const created = await chat.createSession({ key: "alpha", folder: repo }, {
      title: "Parallel feature",
      planSteps: [
        { id: "1a", title: "Create file A", prompt: "Write a.txt", dependsOn: [] },
        { id: "1b", title: "Create file B", prompt: "Write b.txt", dependsOn: [] },
        { id: "2", title: "Finalize", prompt: "Combine A and B", dependsOn: ["1a", "1b"] },
      ],
    });
    expect(created.plan?.state).toBe("idle");
    let additions = 0;
    let active = 0;
    let peak = 0;
    git = async (args, cwd, timeout) => {
      if (args[0] !== "worktree" || args[1] !== "add") return runGit(args, cwd, timeout);
      additions++;
      peak = Math.max(peak, ++active);
      try {
        return await runGit(args, cwd, timeout);
      } finally {
        active--;
      }
    };
    chat.startPlan({ key: "alpha", folder: repo }, created.id);

    const completed = await waitForPlanState(created.id, "completed");
    expect(additions).toBe(2);
    expect(peak).toBe(1);
    expect(completed.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
    expect(completed.plan?.currentStepIndex).toBe(3);
    expect(completed.commits).toBe(4);
  });

  it("marks a failed step done by hand, then completes the plan once the remaining step has run", async () => {
    const project = { key: "alpha", folder: repo };
    const created = await chat.createSession(project, {
      title: "Hand-finished step",
      planSteps: [
        { title: "First", prompt: "Do first" },
        { title: "Second", prompt: "[fake:step-exit]" },
        { title: "Third", prompt: "Do third" },
      ],
    });
    chat.startPlan(project, created.id);
    const failed = await waitForPlanState(created.id, "failed");
    expect(failed.plan?.steps.map((s) => s.status)).toEqual(["done", "failed", "pending"]);
    expect(failed.plan?.steps[1]!.error).toBeTruthy();

    // Only a failed step can be marked done: not a finished one, a pending one, or one past the end.
    expect(() => chat.markPlanStepDone(project, created.id, 0)).toThrow("Only a failed step can be marked done.");
    expect(() => chat.markPlanStepDone(project, created.id, 2)).toThrow("Only a failed step can be marked done.");
    expect(() => chat.markPlanStepDone(project, created.id, 9)).toThrow("Invalid plan step index.");

    // A step is still pending, so the plan waits, paused, at that step: nothing runs by itself.
    const marked = chat.markPlanStepDone(project, created.id);
    expect(marked.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "pending"]);
    expect(marked.plan?.steps[1]!.error).toBeUndefined();
    expect(marked.plan?.state).toBe("paused");
    expect(marked.plan?.currentStepIndex).toBe(2);
    expect(marked.running).toBe(false);

    chat.startPlan(project, created.id);
    const completed = await waitForPlanState(created.id, "completed");
    expect(completed.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
    expect(new ProjectChatStore(root).load().get(`alpha\0${created.id}`)?.plan?.state).toBe("completed");
  });

  it("completes a plan whose only unfinished steps failed once each is marked done or skipped", async () => {
    const project = { key: "alpha", folder: repo };
    const failing = (id: string) => ({ id, title: id, prompt: "[fake:step-exit]", dependsOn: [] });
    const task = await chat.createSession(project, {
      title: "Two failed siblings", planSteps: [parallelSteps[0]!, failing("b"), failing("c")],
    });
    chat.startPlan(project, task.id);
    const failed = await waitForPlanState(task.id, "failed");
    expect(failed.plan?.steps.map((s) => s.status)).toEqual(["done", "failed", "failed"]);

    // One failed step is left, so the plan stays stopped on it.
    const first = chat.markPlanStepDone(project, task.id, 2);
    expect(first.plan?.steps.map((s) => s.status)).toEqual(["done", "failed", "done"]);
    expect(first.plan?.state).toBe("failed");
    expect(first.plan?.currentStepIndex).toBe(1);

    const settled = chat.markPlanStepDone(project, task.id, 1);
    expect(settled.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
    expect(settled.plan?.steps.some((s) => s.error)).toBe(false);
    expect(settled.plan?.state).toBe("completed");
    expect(settled.plan?.currentStepIndex).toBe(3);

    const saved = new ProjectChatStore(root).load().get(`alpha\0${task.id}`);
    expect(saved?.plan?.state).toBe("completed");
    expect(() => chat.markPlanStepDone(project, task.id)).toThrow("Only a failed step can be marked done.");
    const listed = (await chat.listSessions("alpha")).find((s) => s.id === task.id);
    expect(listed?.plan?.state).toBe("completed");
  });
});
