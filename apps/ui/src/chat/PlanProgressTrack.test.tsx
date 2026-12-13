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
    expect(chatClient.planProgressLabel(parallelPlan)).toBe("2\u2225 \u00b7 1/4");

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
  });
});
