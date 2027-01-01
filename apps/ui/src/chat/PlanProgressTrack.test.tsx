import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskPlanRun } from "../../../../shared/contracts/project-chat";
import * as chatClient from "./chatClient";
import { PlanProgressTrack } from "./PlanProgressTrack";
import { TestNode, findAll, installTestDom } from "./testDom";

function makePlan(overrides: Partial<TaskPlanRun> = {}): TaskPlanRun {
  return {
    state: "idle",
    currentStepIndex: 0,
    steps: [
      { id: "step-1", title: "Build schema", prompt: "Create contract", status: "pending" },
      { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "pending" },
      { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
    ],
    ...overrides,
  };
}

function fakeSummary(plan: TaskPlanRun): chatClient.ChatSessionSummary {
  return {
    id: "plan-1",
    title: "Grouped feature",
    model: "claude:sonnet",
    provider: "claude",
    kind: "task",
    branch: "task/grouped-feature",
    folder: "/tmp/task",
    running: plan.state === "running",
    commits: 0,
    pr: null,
    landed: false,
    done: false,
    plan,
    createdAt: "2026-12-13T00:00:00Z",
    updatedAt: "2026-12-13T00:00:00Z",
  };
}

const hasClass = (name: string) => (n: TestNode) => (n.getAttribute("class") ?? "").split(" ").includes(name);

function clickNode(node: TestNode) {
  node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
}

describe("PlanProgressTrack", () => {
  const storageMap = new Map<string, string>();
  let host: TestNode;
  let root: Root;

  beforeEach(() => {
    storageMap.clear();
    ({ container: host } = installTestDom(storageMap));
    root = createRoot(host as unknown as Element);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("formats planProgressLabel accurately across states", () => {
    expect(chatClient.planProgressLabel(makePlan())).toBe("0/3");
    expect(chatClient.planProgressLabel(makePlan({ state: "running", currentStepIndex: 1 }))).toBe("2/3");
    expect(chatClient.planProgressLabel(makePlan({ state: "completed", currentStepIndex: 3 }))).toBe("3/3");
  });

  it("shows Start plan when idle and invokes startPlanRun on click", async () => {
    const startedPlan = makePlan({
      state: "running",
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "running" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "pending" },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
      ],
    });
    const spy = vi.spyOn(chatClient, "startPlanRun").mockResolvedValue(fakeSummary(startedPlan));
    const onPlanUpdated = vi.fn();

    act(() => {
      root.render(
        <PlanProgressTrack
          projectKey="meridian"
          sessionId="plan-1"
          plan={makePlan()}
          runningTurn={false}
          onPlanUpdated={onPlanUpdated}
        />,
      );
    });

    const startBtn = findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Start plan")[0];
    expect(startBtn).toBeTruthy();
    await act(async () => {
      clickNode(startBtn!);
    });
    expect(spy).toHaveBeenCalledWith("meridian", "plan-1");
    expect(onPlanUpdated).toHaveBeenCalledTimes(1);
  });

  it("shows Pause after step while running and calls pausePlanRun", async () => {
    const runningPlan = makePlan({
      state: "running",
      currentStepIndex: 1,
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "running" },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
      ],
    });
    const spy = vi.spyOn(chatClient, "pausePlanRun").mockResolvedValue(fakeSummary({ ...runningPlan, state: "paused" }));

    act(() => {
      root.render(
        <PlanProgressTrack
          projectKey="meridian"
          sessionId="plan-1"
          plan={runningPlan}
          runningTurn={true}
        />,
      );
    });

    expect(host.textContent).toContain("2/3");
    const pauseBtn = findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Pause after step")[0];
    expect(pauseBtn).toBeTruthy();
    await act(async () => {
      clickNode(pauseBtn!);
    });
    expect(spy).toHaveBeenCalledWith("meridian", "plan-1");
  });

  it("shows Retry step and Skip step when failed, plus step error text", async () => {
    const failedPlan = makePlan({
      state: "failed",
      currentStepIndex: 1,
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "failed", error: "The step turn failed." },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
      ],
    });
    const retrySpy = vi.spyOn(chatClient, "retryPlanStep").mockResolvedValue(fakeSummary({ ...failedPlan, state: "running" }));
    const skipSpy = vi.spyOn(chatClient, "skipPlanStep").mockResolvedValue(fakeSummary({ ...failedPlan, state: "paused" }));

    act(() => {
      root.render(
        <PlanProgressTrack
          projectKey="meridian"
          sessionId="plan-1"
          plan={failedPlan}
          runningTurn={false}
        />,
      );
    });

    expect(host.textContent).toContain("The step turn failed.");
    const retryBtn = findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Retry step")[0];
    const skipBtn = findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Skip step")[0];
    expect(retryBtn).toBeTruthy();
    expect(skipBtn).toBeTruthy();
    await act(async () => {
      clickNode(retryBtn!);
    });
    expect(retrySpy).toHaveBeenCalledWith("meridian", "plan-1");
    await act(async () => {
      clickNode(skipBtn!);
    });
    expect(skipSpy).toHaveBeenCalledWith("meridian", "plan-1");
  });

  it("shows completion hint and hides controls when completed", () => {
    const donePlan = makePlan({
      state: "completed",
      currentStepIndex: 3,
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "done" },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "done" },
      ],
    });

    act(() => {
      root.render(
        <PlanProgressTrack
          projectKey="meridian"
          sessionId="plan-1"
          plan={donePlan}
          runningTurn={false}
        />,
      );
    });

    expect(host.textContent).toContain("3/3");
    expect(host.textContent).toContain("All 3 steps finished");
    expect(findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Start plan")).toHaveLength(0);
  });

  it("shows parallel wave progress, Pause after wave, and pending dependency hints", () => {
    const parallelPlan = makePlan({
      state: "running",
      currentStepIndex: 1,
      steps: [
        { id: "0", title: "Prep", prompt: "Prep", status: "done", dependsOn: [] },
        { id: "1a", title: "Part A", prompt: "A", status: "running", dependsOn: ["0"] },
        { id: "1b", title: "Part B", prompt: "B", status: "running", dependsOn: ["0"] },
        { id: "2", title: "Combine", prompt: "Combine", status: "pending", dependsOn: ["1a", "1b"] },
      ],
    });
    expect(chatClient.planProgressLabel(parallelPlan)).toBe("2 \u00b7 1/4");
    expect(chatClient.planProgressTitle(parallelPlan)).toBe("2 running in parallel \u00b7 1 of 4 done");

    act(() => {
      root.render(
        <PlanProgressTrack
          projectKey="meridian"
          sessionId="plan-1"
          plan={parallelPlan}
          runningTurn={true}
        />,
      );
    });

    expect(host.textContent).toContain("Running 2 in parallel ");
    expect(host.textContent).toContain("1/4 done");
    const pauseBtn = findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Pause after wave")[0];
    expect(pauseBtn).toBeTruthy();

    // The pill: a spinner, the running count, then done/total, and what that means in words.
    const pill = findAll(host, hasClass("plan-track-pill"))[0]!;
    expect(pill.textContent).toBe("2·1/4");
    expect(findAll(pill, hasClass("project-chat-task-spinner"))).toHaveLength(1);
    expect(pill.getAttribute("data-parallel")).toBe("true");
    expect(pill.getAttribute("aria-label")).toBe("2 running in parallel · 1 of 4 done");
    expect(pill.getAttribute("title")).toBe("2 running in parallel · 1 of 4 done");

    // Each running step's row carries a spinner in place of a glyph; done and pending rows keep theirs.
    act(() => clickNode(findAll(host, hasClass("plan-track-toggle"))[0]!));
    const glyphs = findAll(host, hasClass("plan-track-step-glyph"));
    expect(glyphs.map((g) => findAll(g, hasClass("project-chat-task-spinner")).length)).toEqual([0, 1, 1, 0]);
    expect(glyphs.map((g) => g.textContent)).toEqual(["✓", "", "", "○"]);
  });

  it("keeps the plain pill outside a parallel wave", () => {
    const plan = makePlan({
      state: "running",
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "running" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "pending" },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
      ],
    });
    act(() => {
      root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={plan} runningTurn={true} />);
    });
    const pill = findAll(host, hasClass("plan-track-pill"))[0]!;
    expect(pill.textContent).toBe("1/3");
    expect(pill.getAttribute("data-parallel")).toBeNull();
    expect(pill.getAttribute("aria-label")).toBeNull();
    expect(findAll(pill, (n) => n.tagName === "SPAN" && n !== pill)).toHaveLength(0);
  });

  const mixedPlan = () => makePlan({
    state: "failed",
    currentStepIndex: 1,
    steps: [
      { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done", commitSha: "abc1234def" },
      { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "failed", error: "The step turn failed." },
      { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
    ],
  });
  const stepRows = () => findAll(host, (n) => (n.getAttribute("class") ?? "").split(" ").includes("plan-track-step-open"));

  it("offers a row's own Retry only on a failed step the bar's buttons do not act on", async () => {
    const plan = mixedPlan();
    plan.steps.push({ id: "step-4", title: "Wire API", prompt: "Call it", status: "failed", error: "It failed too." });
    const retrySpy = vi.spyOn(chatClient, "retryPlanStep").mockResolvedValue(fakeSummary({ ...plan, state: "running" }));
    act(() => {
      root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={plan} runningTurn={false} onSelectStep={() => {}} />);
    });
    const rows = findAll(host, (n) => n.tagName === "LI");
    const retryIn = (row: TestNode) => findAll(row, (n) => n.tagName === "BUTTON" && n.textContent === "Retry");
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual(["done", "failed", "pending", "failed"]);
    expect(rows.map((row) => retryIn(row).length)).toEqual([0, 0, 0, 1]);
    await act(async () => { clickNode(retryIn(rows[3]!)[0]!); });
    expect(retrySpy).toHaveBeenCalledWith("meridian", "plan-1", 3);
  });

  it("does not draw a step's button that Details' card or the phone's bar already has", () => {
    const plan = mixedPlan();
    const shown = (carried: "plan" | null) => {
      act(() => { root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={plan} runningTurn={false} carried={carried} />); });
      return findAll(host, (n) => n.tagName === "BUTTON" && /^(Retry|Mark|Skip)/.test(n.textContent) && n.getAttribute("hidden") === null).map((n) => n.textContent);
    };
    expect(shown(null)).toEqual(["Retry step", "Mark done", "Skip step"]);
    expect(shown("plan")).toEqual(["Mark done", "Skip step"]);
  });

  it("offers Mark done on a failed plan, and the completed plan it returns clears the sidebar's failure", async () => {
    const plan = mixedPlan();
    const finished: TaskPlanRun = {
      state: "completed",
      currentStepIndex: 3,
      steps: plan.steps.map((step) => ({ id: step.id, title: step.title, prompt: step.prompt, status: "done" as const })),
    };
    const doneSpy = vi.spyOn(chatClient, "markPlanStepDone").mockResolvedValue(fakeSummary(finished));
    const onPlanUpdated = vi.fn();
    const render = (shown: TaskPlanRun) => act(() => {
      root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={shown} runningTurn={false} onPlanUpdated={onPlanUpdated} onSelectStep={() => {}} />);
    });
    render(plan);
    expect(chatClient.taskStatus(fakeSummary(plan))).toEqual({ kind: "failed", label: "Plan step failed" });

    // The bar's buttons settle the first failed step, so its row does not repeat them.
    const named = (label: string) => findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === label);
    expect(named("Retry step")).toHaveLength(1);
    expect(named("Skip step")).toHaveLength(1);
    expect(named("Mark done")).toHaveLength(1);
    await act(async () => { clickNode(named("Mark done")[0]!); });
    expect(doneSpy).toHaveBeenLastCalledWith("meridian", "plan-1");

    const updated = onPlanUpdated.mock.calls.at(-1)![0] as chatClient.ChatSessionSummary;
    expect(chatClient.taskStatus(updated).label).not.toBe("Plan step failed");
    expect(chatClient.taskStatus(updated).kind).not.toBe("failed");
    render(updated.plan!);
    expect(named("Mark done")).toHaveLength(0);
    expect(host.textContent).toContain("All 3 steps finished");
  });

  it("makes every step row a button that opens that step, and marks the open one", () => {
    const onSelectStep = vi.fn();
    const render = (selected: number | null) => act(() => {
      root.render(
        <PlanProgressTrack
          projectKey="meridian" sessionId="plan-1" plan={mixedPlan()} runningTurn={false}
          selectedStepIndex={selected} onSelectStep={onSelectStep}
        />,
      );
    });
    render(null);
    expect(stepRows().map((n) => n.tagName)).toEqual(["BUTTON", "BUTTON", "BUTTON"]);
    expect(stepRows()[0]!.getAttribute("aria-label")).toBe("Step 1 of 3: Build schema (Done)");
    expect(findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Back to plan")).toHaveLength(0);
    act(() => clickNode(stepRows()[2]!));
    expect(onSelectStep).toHaveBeenLastCalledWith(2);

    render(2);
    expect(stepRows().map((n) => n.getAttribute("aria-current"))).toEqual([null, null, "true"]);
    expect(findAll(host, (n) => n.tagName === "LI").map((n) => (n.getAttribute("class") ?? "").includes("is-selected")))
      .toEqual([false, false, true]);
    // The open step's row returns to the plan's transcript. The bar has no button for it: the step view's
    // own Back to plan and the plan's sidebar row do that.
    expect(findAll(host, (n) => n.tagName === "BUTTON" && n.textContent === "Back to plan")).toHaveLength(0);
    act(() => clickNode(stepRows()[2]!));
    expect(onSelectStep).toHaveBeenCalledTimes(2);
    expect(onSelectStep).toHaveBeenLastCalledWith(null);
  });

  describe("with a finished step that waits for the person's OK to commit", () => {
    const waitingPlan = (state: TaskPlanRun["state"] = "failed") => makePlan({
      state, currentStepIndex: 1,
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "failed", commitWaiting: true, error: "Its changes wait for your OK to commit (see Pull Request)." },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
      ],
    });
    const labels = () => findAll(host, (n) => n.tagName === "BUTTON" && /plan-track-(btn|step-retry)/.test(n.getAttribute("class") ?? "")).map((n) => n.textContent);
    const draw = (props: Partial<Parameters<typeof PlanProgressTrack>[0]>) => act(() => {
      root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={waitingPlan()} runningTurn={false} {...props} />);
    });

    it.each(["failed", "paused"] as const)("says Needs your OK in amber with one button, and none of Retry, Mark done, Skip and Resume (%s)", (state) => {
      const onSettleCommit = vi.fn();
      draw({ plan: waitingPlan(state), onSettleCommit, onSelectStep: () => {} });
      expect(findAll(host, hasClass("plan-track-state")).map((n) => [n.textContent, n.getAttribute("data-state")])).toEqual([["Needs your OK", "waiting"]]);
      expect(findAll(host, hasClass("plan-track-pill"))[0]!.getAttribute("data-state")).toBe("waiting");
      expect(labels()).toEqual(["Allow and commit"]);
      expect(host.textContent).not.toMatch(/Stopped|Failed|Paused/);
      act(() => clickNode(findAll(host, (n) => n.getAttribute("data-testid") === "plan-allow-commit")[0]!));
      expect(onSettleCommit.mock.calls).toEqual([["allow_commit"]]);
    });

    it("marks the step itself as waiting and not as failed", () => {
      draw({ onSelectStep: () => {} });
      expect(findAll(host, (n) => n.tagName === "LI").map((n) => n.getAttribute("data-status"))).toEqual(["done", "waiting", "pending"]);
      expect(stepRows()[1]!.getAttribute("aria-label")).toBe("Step 2 of 3: Wire UI (Needs your OK)");
      expect(stepRows()[1]!.textContent).toContain("Its changes wait for your OK to commit");
      // Where another bar has the button (on a phone) the track does not repeat it.
      expect(labels()).toEqual([]);
    });

    it("keeps Stopped with Retry, Mark done and Skip for a step that failed", () => {
      const plan = waitingPlan();
      delete plan.steps[1]!.commitWaiting;
      draw({ plan, onSettleCommit: () => {} });
      expect(findAll(host, hasClass("plan-track-state")).map((n) => [n.textContent, n.getAttribute("data-state")])).toEqual([["Stopped", "failed"]]);
      // The step the plan stopped at has its buttons once, in the bar.
      expect(labels()).toEqual(["Retry step", "Mark done", "Skip step"]);
    });
  });

  describe("with a finished step whose commit was refused", () => {
    const refusedPlan = (state: TaskPlanRun["state"] = "failed") => makePlan({
      state, currentStepIndex: 1,
      steps: [
        { id: "step-1", title: "Build schema", prompt: "Create contract", status: "done" },
        { id: "step-2", title: "Wire UI", prompt: "Render progress", status: "failed", commitRefused: true, error: "Its work is finished, but its commit was refused (see Pull Request)." },
        { id: "step-3", title: "Update docs", prompt: "Write guide", status: "pending" },
      ],
    });
    const onSettleCommit = vi.fn();
    beforeEach(() => onSettleCommit.mockClear());
    const draw = (state: TaskPlanRun["state"], fixing: boolean, runningTurn = false) => act(() => {
      root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={refusedPlan(state)} runningTurn={runningTurn} fixing={fixing} onSettleCommit={onSettleCommit} onSelectStep={() => {}} />);
    });
    const state = () => findAll(host, hasClass("plan-track-state")).map((n) => [n.textContent, n.getAttribute("data-state")]);
    const labels = () => findAll(host, (n) => n.tagName === "BUTTON" && /plan-track-(btn|step-retry)/.test(n.getAttribute("class") ?? "")).map((n) => n.textContent);

    it.each(["failed", "paused"] as const)("says Commit blocked with Send to task alone, and none of Retry, Mark done, Skip and Resume (%s)", (planState) => {
      draw(planState, false);
      expect(state()).toEqual([["Commit blocked", "failed"]]);
      expect(labels()).toEqual(["Send to task"]);
      act(() => clickNode(findAll(host, (n) => n.getAttribute("data-testid") === "plan-send-commit")[0]!));
      expect(onSettleCommit.mock.calls).toEqual([["commit_refused"]]);
      // A paused plan's steps start folded.
      expect(stepRows().map((n) => n.getAttribute("aria-label")).at(1)).toBe(planState === "paused" ? undefined : "Step 2 of 3: Wire UI (Commit blocked)");
      expect(host.textContent).not.toMatch(/Stopped|Paused/);
    });

    it.each([true, false])("shows it at work, and nothing red, while it is being fixed (a turn running: %s)", (runningTurn) => {
      draw("failed", true, runningTurn);
      expect(state()).toEqual([["Fixing the commit", "running"]]);
      expect(labels()).toEqual([]);
      expect(findAll(host, (n) => n.getAttribute("data-status") === "failed" || n.getAttribute("data-state") === "failed")).toEqual([]);
      expect(host.textContent).not.toMatch(/Stopped|refused/);
    });

    it("keeps a plan the person paused paused while it is being fixed", () => {
      draw("paused", true);
      expect(state()).toEqual([["Paused", "paused"]]);
    });
  });

  it("keeps the step rows as plain text where no step can be opened (a draft's preview)", () => {
    act(() => {
      root.render(<PlanProgressTrack projectKey="meridian" sessionId="plan-1" plan={makePlan()} runningTurn={false} isDraft />);
    });
    expect(stepRows().map((n) => n.tagName)).toEqual(["SPAN", "SPAN", "SPAN"]);
  });
});
