import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskPlanRun, TaskPlanStepLog } from "../../../../shared/contracts/project-chat";
import * as chatClient from "./chatClient";
import { PlanStepInspector } from "./PlanStepInspector";
import { TestNode, findAll, installTestDom } from "./testDom";

const plan: TaskPlanRun = {
  state: "failed",
  currentStepIndex: 2,
  steps: [
    { id: "1a", title: "Build schema", prompt: "Create the contract.\nKeep it small.", status: "done", commitSha: "abc1234def5678", dependsOn: [] },
    { id: "1b", title: "Wire UI", prompt: "Render progress", status: "running", dependsOn: [] },
    { id: "2", title: "Update docs", prompt: "Write guide", status: "failed", error: "The step turn failed: quota exceeded", dependsOn: ["1a", "1b"] },
    { id: "3", title: "Ship notes", prompt: "Write the notes", status: "pending", dependsOn: ["2"] },
  ],
};

function log(stepIndex: number, over: Partial<TaskPlanStepLog> = {}): TaskPlanStepLog {
  const step = plan.steps[stepIndex]!;
  return {
    stepIndex, stepId: step.id, title: step.title, status: step.status, prompt: step.prompt,
    messages: [], live: false, attempt: 1, ...over,
  };
}

describe("PlanStepInspector", () => {
  let host: TestNode;
  let root: Root;
  const buttons = (text: string) => findAll(host, (n) => n.tagName === "BUTTON" && n.textContent.trim() === text);
  const byClass = (name: string) => findAll(host, (n) => (n.getAttribute("class") ?? "").split(" ").includes(name));

  beforeEach(() => {
    ({ container: host } = installTestDom(new Map()));
    root = createRoot(host as unknown as Element);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(stepIndex: number, props: Partial<Parameters<typeof PlanStepInspector>[0]> = {}) {
    await act(async () => {
      root.render(
        <PlanStepInspector
          projectKey="meridian" sessionId="plan-1" plan={plan} stepIndex={stepIndex}
          runningTurn={false} onBack={() => {}} {...props}
        />,
      );
    });
  }

  it("shows a finished step's facts and saved output, with Re-run step as its only action", async () => {
    const fetchSpy = vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue(log(0, {
      outcome: "done", parallel: true,
      messages: [
        { id: "m1", role: "assistant", text: "Schema is in place." },
        { id: "t1", role: "tool", text: "$ pnpm test", title: "Bash", status: "completed" },
      ],
    }));
    const updated = { id: "plan-1" } as chatClient.ChatSessionSummary;
    const retrySpy = vi.spyOn(chatClient, "retryPlanStep").mockResolvedValue(updated);
    const onPlanUpdated = vi.fn();
    await render(0, { onPlanUpdated });

    expect(fetchSpy).toHaveBeenCalledWith("meridian", "plan-1", 0, expect.anything());
    expect(host.textContent).toContain("Step 1/4");
    expect(host.textContent).toContain("Build schema");
    expect(byClass("plan-step-badge")[0]!.getAttribute("data-status")).toBe("done");
    expect(byClass("plan-step-badge")[0]!.textContent).toContain("Done");
    expect(host.textContent).toContain("Nothing — can run in parallel");
    expect(byClass("plan-step-sha")[0]!.textContent).toBe("abc1234d");
    expect(byClass("plan-step-sha")[0]!.getAttribute("title")).toBe("abc1234def5678");
    expect(host.textContent).toContain("Parallel wave");
    expect(host.textContent).toContain("Schema is in place.");
    expect(findAll(host, (n) => n.getAttribute("role") === "alert")).toHaveLength(0);
    // With output to read the brief starts folded; one click shows it in full.
    expect(byClass("plan-step-brief")).toHaveLength(0);
    act(() => buttons("▸ Step brief")[0]!.dispatchEvent(new Event("click", { bubbles: true })));
    expect(byClass("plan-step-brief")[0]!.textContent).toBe("Create the contract.\nKeep it small.");

    // A finished step is run again from here, under a name that does not read as a failure.
    expect(buttons("Retry step")).toHaveLength(0);
    await act(async () => { buttons("Re-run step")[0]!.dispatchEvent(new Event("click", { bubbles: true })); });
    expect(retrySpy).toHaveBeenCalledWith("meridian", "plan-1", 0);
    expect(onPlanUpdated).toHaveBeenCalledWith(updated);
  });

  it("shows a failed step's whole error, what it waited for, and Retry step", async () => {
    vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue(log(2, { outcome: "failed", attempt: 2 }));
    await render(2);
    const alert = findAll(host, (n) => n.getAttribute("role") === "alert")[0]!;
    expect(alert.textContent).toContain("The step turn failed: quota exceeded");
    expect(byClass("plan-step-dep").map((n) => n.textContent)).toEqual(["✓ 1. Build schema", "● 2. Wire UI"]);
    expect(host.textContent).toContain("attempt 2");
    expect(buttons("Retry step")).toHaveLength(1);
    expect(buttons("Re-run step")).toHaveLength(0);
    expect(host.textContent).toContain("No output was recorded for this step.");
  });

  it("shows a step that waits for the person's OK as finished, in amber, with nothing to run again", async () => {
    vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue(log(2, { outcome: "failed" }));
    const waiting = { ...plan, state: "failed" as const, steps: plan.steps.map((step, index) => index === 2
      ? { ...step, status: "failed" as const, commitWaiting: true, error: "Its changes wait for your OK to commit (see Pull Request)." } : step) };
    await render(2, { plan: waiting });
    expect(byClass("plan-step-badge")[0]!.getAttribute("data-status")).toBe("waiting");
    expect(byClass("plan-step-badge")[0]!.textContent).toContain("Needs your OK");
    expect(byClass("plan-step-error-box")[0]!.getAttribute("data-waiting")).toBe("true");
    expect(byClass("plan-step-error-box")[0]!.textContent).toBe("This step is finishedIts changes wait for your OK to commit (see Pull Request).");
    expect(findAll(host, (n) => n.getAttribute("role") === "alert")).toHaveLength(0);
    expect(buttons("Retry step")).toHaveLength(0);
    // Nor is an earlier, finished step run again meanwhile: the Bridge refuses it.
    await render(0, { plan: waiting });
    expect(buttons("Re-run step")).toHaveLength(0);
  });

  it("shows a running step's live output from the stream and offers no re-run while it runs", async () => {
    vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue(log(1, { live: true }));
    const live = log(1, { live: true, messages: [{ id: "m1", role: "assistant", text: "Wiring the track" }] });
    await render(1, { liveLog: live });
    expect(byClass("plan-step-live")).toHaveLength(1);
    expect(host.textContent).toContain("Wiring the track");
    expect(host.textContent).toContain("Step is running…");
    expect(buttons("Re-run step").length + buttons("Retry step").length).toBe(0);

    // More output arrives on the stream: it is shown without another read.
    await render(1, { liveLog: { ...live, messages: [{ id: "m1", role: "assistant", text: "Wiring the track and the sidebar" }] } });
    expect(host.textContent).toContain("Wiring the track and the sidebar");
    expect(chatClient.fetchPlanStep).toHaveBeenCalledTimes(1);
  });

  it("shows a step that has not run with its brief open, and returns to the plan on Back to plan", async () => {
    vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue(log(3, { attempt: 0 }));
    const onBack = vi.fn();
    await render(3, { onBack });
    expect(host.textContent).toContain("This step has not run yet.");
    expect(byClass("plan-step-brief")[0]!.textContent).toBe("Write the notes");
    expect(byClass("plan-step-dep").map((n) => n.textContent)).toEqual(["! 3. Update docs"]);
    expect(buttons("← All steps")).toHaveLength(0);
    act(() => buttons("← Back to plan")[0]!.dispatchEvent(new Event("click", { bubbles: true })));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("says so when the step cannot be read, and locks its action on a merged task", async () => {
    vi.spyOn(chatClient, "fetchPlanStep").mockRejectedValue(new Error("Project chat is unavailable."));
    await render(0, { readOnly: true });
    expect(findAll(host, (n) => n.getAttribute("role") === "alert")[0]!.textContent).toBe("Project chat is unavailable.");
    expect(buttons("Re-run step")).toHaveLength(0);
  });
});
