import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectChat } from "../project-chat.js";
import { runGit } from "../sessions/worktree.js";
import {
  clonePlanRun,
  createPlanRun,
  formatPlanStepPrompt,
  nextPendingStepIndex,
  parsePlanStepsInput,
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
});

describe("ProjectChat grouped plan runs", () => {
  let root: string;
  let repo: string;
  let chat: ProjectChat;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-plan-"));
    repo = join(root, "repo");
    await runGit(["init", "-b", "main", repo], root);
    await runGit(["config", "user.name", "Test"], repo);
    await runGit(["config", "user.email", "test@example.com"], repo);
    await writeFile(join(repo, "README.md"), "# Demo\n");
    await runGit(["add", "-A"], repo);
    await runGit(["commit", "-m", "init"], repo);

    chat = new ProjectChat(root, {
      taskHome: join(root, "tasks"),
      findProcessesInFolder: async () => ({ status: "ok", processes: [] }),
      closeRetryDelayMs: 0,
      spawnCli: ({ provider, cwd }) =>
        spawn(process.execPath, [fixture, provider], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
    });
  });

  afterEach(async () => {
    await chat.dispose();
    await rm(root, { recursive: true, force: true });
  });

  async function waitForPlanState(sessionId: string, expected: string, timeoutMs = 10_000) {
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
    chat.startPlan({ key: "alpha", folder: repo }, created.id);

    const completed = await waitForPlanState(created.id, "completed");
    expect(completed.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
    expect(completed.plan?.currentStepIndex).toBe(3);
  });
});
