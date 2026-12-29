import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatStatus, TaskPlanRun, TaskPlanStepLog } from "../../../../shared/contracts/project-chat";
import type { ReviewSettings, TaskReviewSnapshot } from "../../../../shared/contracts/review";
import { recommendNextAction } from "../../../../shared/review-recommendation.js";
import * as httpTransport from "../transport/http";
import * as previewTransport from "../transport/preview";
import * as reviewTransport from "../transport/review";
import * as chatClient from "./chatClient";
import {
  isOffBranch, isOutsideMerge, planProgressLabel, returnChatTaskBranch, taskStatus, taskStatusTone,
  type ChatSessionSummary,
} from "./chatClient";
import { sidebarState } from "./needsYou";
import { planGap, planGapConfirm, planGapSentence } from "./planGap";
import { PlanProgressTrack } from "./PlanProgressTrack";
import { PlanStepInspector, stepStatusLabel } from "./PlanStepInspector";
import { TaskDetailsDrawer } from "./ProjectChat";
import { recommendForTask, recommendationSection } from "./reviewRecommendation";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

const PR_URL = "https://github.com/example/demo/pull/12";
const BRANCH = "task/add-export-1a2b3c4d";

function makeTask(overrides: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id: "sess-1", title: "Add export", model: "claude:claude-opus-5-5", provider: "claude", kind: "task",
    branch: BRANCH, folder: "/work/tasks/demo/add-export", running: false, commits: 2, pr: null, landed: false,
    lastCommitModel: "claude:claude-opus-5-5", latestReview: null,
    createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:05:00Z",
    ...overrides,
  };
}

function makeStatus(task: Partial<NonNullable<ProjectChatStatus["task"]>> = {}): ProjectChatStatus {
  return {
    project: { key: "demo", folder: "/work/demo", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
    task: {
      id: "sess-1", title: "Add export", branch: BRANCH, folder: "/work/tasks/demo/add-export", landed: false,
      pr: null, headSha: "a".repeat(40),
      commits: [{ sha: "abc1234", subject: "Add export" }, { sha: "def5678", subject: "Wire export button" }],
      changedFiles: [{ status: "M", path: "src/export.ts" }], uncommitted: [],
      ...task,
    },
  };
}

const SNAPSHOT: TaskReviewSnapshot = {
  latest: null, history: [], suggestedModel: "codex:gpt-6.2-sol", authorModel: "claude:claude-opus-5-5",
  headSha: "a".repeat(40), uiFilesTouched: false, stale: false,
};
const SETTINGS: ReviewSettings = {
  rankedModels: ["codex:gpt-6.2-sol"], excludeAuthorProvider: true, verifyUiByDefault: false, instructions: "",
};

const blockedPlan = (extra: Partial<TaskPlanRun> = {}): TaskPlanRun => ({
  state: "failed",
  currentStepIndex: 2,
  steps: [
    { id: "step-1", title: "Build export", prompt: "Build it", status: "done", commitSha: "abc1234" },
    { id: "step-2", title: "Wire button", prompt: "Wire it", status: "done", commitSha: "def5678" },
    { id: "step-3", title: "Cut the release", prompt: "Release it", status: "failed", blocked: true,
      error: "The release needs this branch merged first." },
  ],
  ...extra,
});

/** A wave of two: one finished and merged, one blocked; the step after them has not started. */
const parallelPlan: TaskPlanRun = {
  state: "failed",
  currentStepIndex: 1,
  steps: [
    { id: "1a", title: "Build export", prompt: "Build it", status: "done", commitSha: "abc1234", dependsOn: [] },
    { id: "1b", title: "Sign the build", prompt: "Sign it", status: "failed", blocked: true, error: "No signing key is set up here.", dependsOn: [] },
    { id: "2", title: "Write notes", prompt: "Notes", status: "pending", dependsOn: ["1a", "1b"] },
  ],
};

describe("validators", () => {
  it("accepts where a copy is and drops anything else", () => {
    expect(isOffBranch({ on: "main" })).toBe(true);
    expect(isOffBranch({ on: null })).toBe(true);
    expect(isOffBranch({ on: 3 })).toBe(false);
    expect(isOffBranch("main")).toBe(false);
    expect(isOutsideMerge({ number: 12, url: PR_URL, missingCount: 1, missing: [{ sha: "abc1234", subject: "Later fix" }] })).toBe(true);
    expect(isOutsideMerge({ number: 12, url: "javascript:alert(1)", missingCount: 1, missing: [] })).toBe(false);
    expect(isOutsideMerge({ number: 12, url: PR_URL, missingCount: 1, missing: [{ sha: 1 }] })).toBe(false);
  });

  it("keeps a session list whose new fields are malformed, without them", async () => {
    const good = makeTask({ offBranch: { on: "main" }, plan: blockedPlan() });
    const bad = { ...makeTask({ id: "sess-2" }), offBranch: "main", outsideMerge: { number: "12" } };
    vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(new Response(JSON.stringify({ ok: true, sessions: [good, bad] })));
    const rows = await chatClient.listChatSessions("demo");
    expect(rows[0]!.offBranch).toEqual({ on: "main" });
    expect(rows[0]!.plan?.steps[2]!.blocked).toBe(true);
    expect(rows[1]!.id).toBe("sess-2");
    expect(rows[1]!.offBranch).toBeUndefined();
    expect(rows[1]!.outsideMerge).toBeUndefined();
    vi.restoreAllMocks();
  });

  it("asks the Bridge to return the copy and passes its refusal on", async () => {
    const request = vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(new Response(JSON.stringify({ ok: true })));
    await returnChatTaskBranch("demo", "sess-1");
    const [path, init] = request.mock.calls[0]!;
    expect(String(path)).toContain("/project-chat/branch/return");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ project: "demo", session: "sess-1" });
    request.mockRejectedValue(new Error("The copy has 2 uncommitted changes. Commit or discard them first."));
    await expect(returnChatTaskBranch("demo", "sess-1")).rejects.toThrow("The copy has 2 uncommitted changes. Commit or discard them first.");
    vi.restoreAllMocks();
  });
});

describe("a copy that is not on its task branch: row, recommendation", () => {
  for (const on of ["main", null] as const) {
    it(`reads the same on the row and in the recommendation (${on ?? "detached"})`, () => {
      const row = makeTask({ offBranch: { on } });
      const status = taskStatus(row);
      expect(status).toEqual({ kind: "waiting", label: "Copy off its branch" });
      expect(taskStatusTone(status)).toBe("attention");
      expect(sidebarState(row)).toBe("Needs you");
      const advice = recommendForTask({ commits: row.commits, pr: null, review: null, offBranch: true });
      expect(advice?.action).toBe("check_work");
      expect(advice?.label).toBe("Return to task branch");
      expect(advice?.text).not.toContain("Run Review");
      expect(advice?.text).not.toContain("Ship");
      expect(recommendationSection("check_work", true)).toBe("pr");
      expect(recommendationSection("check_work")).toBe("review");
    });
  }

  it("comes before a review or ship recommendation, and is nothing for a merged or empty task", () => {
    expect(recommendNextAction({ commits: 2, offBranch: true, lane: "fast" })?.action).toBe("check_work");
    expect(recommendNextAction({ commits: 2, offBranch: true, pr: { state: "open" }, review: { status: "completed", verdict: "approve" } })?.action)
      .toBe("check_work");
    expect(recommendNextAction({ commits: 2, offBranch: true, merged: true })).toBeNull();
    expect(recommendNextAction({ commits: 0, offBranch: true })).toBeNull();
    // A merged or draft task is never called off its branch, whatever an old row still carries.
    expect(taskStatus(makeTask({ offBranch: { on: "main" }, pr: { number: 12, url: PR_URL, state: "merged" } })).label).toBe("Merged");
    expect(taskStatus(makeTask({ offBranch: { on: "main" }, draft: true })).label).toBe("Draft");
    // A refused commit is said first: it is why nothing reaches the branch.
    expect(taskStatus(makeTask({ offBranch: { on: "main" }, commitFailure: { at: "2026-12-08T10:06:00Z", step: "pre-commit", reason: "refused", files: 1 } })).label)
      .toBe("Commit blocked");
  });
});

describe("a blocked plan step: row, pill, gap", () => {
  it("is worded as blocked with its reason, needs the person, and is not counted", () => {
    const row = makeTask({ plan: blockedPlan() });
    const status = taskStatus(row);
    expect(status).toEqual({ kind: "failed", label: "Plan step blocked", detail: "Plan step blocked · The release needs this branch merged first." });
    expect(sidebarState(row)).toBe("Needs you");
    expect(planProgressLabel(row.plan!)).toBe("2/3");
    expect(stepStatusLabel(row.plan!.steps[2]!)).toBe("Blocked");
    expect(stepStatusLabel({ status: "failed" })).toBe("Failed");
    // A step that failed for another reason keeps the failed wording.
    expect(taskStatus(makeTask({ plan: blockedPlan({ steps: [
      ...blockedPlan().steps.slice(0, 2), { id: "step-3", title: "Cut the release", prompt: "x", status: "failed", error: "The step turn failed." },
    ] }) })).label).toBe("Plan step failed");
  });

  it("says blocked in the gap sentence and in the question asked before acting", () => {
    const gap = planGap(blockedPlan())!;
    expect(gap.blocked).toBe(1);
    expect(gap.finished).toBe(2);
    expect(gap.progressing).toBe(false);
    expect(planGapSentence(gap, "merge")).toBe(
      "Plan incomplete (2/3): 1 step is blocked and is not finished on this branch — retry, mark done, or skip it before merging.",
    );
    expect(gap.missing).toEqual(["Step 3/3: Cut the release — blocked: The release needs this branch merged first."]);
    expect(planGapConfirm(gap, "ship").path).toContain("blocked: The release needs this branch merged first.");
  });

  it("in a parallel wave keeps the finished sibling counted and the dependent step pending", () => {
    const row = makeTask({ plan: parallelPlan });
    expect(taskStatus(row).label).toBe("Plan step blocked");
    expect(taskStatus(row).detail).toBe("Plan step blocked · No signing key is set up here.");
    expect(planProgressLabel(parallelPlan)).toBe("1/3");
    const gap = planGap(parallelPlan)!;
    expect(gap.summary).toBe("Plan incomplete (1/3): 1 step is blocked and is not finished on this branch, 1 step has not run yet");
    expect(gap.missing).toEqual([
      "Step 2/3: Sign the build — blocked: No signing key is set up here.",
      "Step 3/3: Write notes — not run yet",
    ]);
  });
});

describe("mounted cards", () => {
  let container: TestNode;
  let root: Root | null = null;
  const byTestId = (id: string) => findOne(container, (n) => n.getAttribute("data-testid") === id);
  const byTestIdOptional = (id: string) => findOptional(container, (n) => n.getAttribute("data-testid") === id);
  const button = (text: string) => findOptional(container, (n) => n.tagName === "BUTTON" && n.textContent.trim() === text);
  const flush = async (ticks = 8) => { for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); }); };
  const click = (node: TestNode) => act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  const mount = (element: React.ReactElement) => {
    root = createRoot(container as unknown as Element);
    act(() => root!.render(element));
  };

  beforeEach(() => {
    vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue({ state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(SETTINGS);
    vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(SNAPSHOT);
    // The review stream stays open and silent.
    vi.spyOn(httpTransport, "requestBridge").mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      status: 200, headers: { "content-type": "application/x-ndjson" },
    }));
    ({ container } = installTestDom(new Map()));
  });

  afterEach(async () => {
    if (root) { act(() => root?.unmount()); root = null; }
    await flush(2);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function drawer(task: ChatSessionSummary, status: ProjectChatStatus, beside?: React.ReactNode) {
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(status);
    mount(<>
      {beside}
      <TaskDetailsDrawer
        project={{ key: "demo", name: "Demo", folder: "/work/demo" }}
        sessionId="sess-1" task={task} models={[{ id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2 Sol" }]}
        signalKey="branch-states" onClose={() => {}}
      />
    </>);
    await flush();
  }

  for (const [name, on, place] of [
    ["another branch", "main", "main"],
    ["a detached HEAD", null, "a detached HEAD (no branch)"],
  ] as const) {
    it(`names where the copy is in both cards and offers the way back (${name})`, async () => {
      await drawer(makeTask({ offBranch: { on } }), makeStatus({ offBranch: { on } }));
      const sentence = `This task's copy is on ${place}, not on its branch ${BRANCH}.`;

      const pr = byTestId("pr-off-branch");
      expect(pr.getAttribute("role")).toBe("alert");
      expect(pr.textContent).toContain(sentence);
      expect(byTestId("review-off-branch").textContent).toContain(sentence);
      expect(byTestId("pr-return-branch-btn").textContent).toBe("Return to task branch");
      expect(byTestId("pr-return-branch-btn").disabled).toBe(false);

      // No button that would act on the branch from the wrong place.
      expect(byTestId("pr-ship-btn").disabled).toBe(true);
      expect(byTestId("pr-open-btn").disabled).toBe(true);
      expect(button("Run Review")!.disabled).toBe(true);
      expect(button("Run Review")!.getAttribute("title")).toContain(sentence);
      expect(container.textContent).not.toContain("No commits to review yet.");
      expect(byTestIdOptional("review-disabled-reason")).toBeUndefined();

      // The card names the one step, and its button is the way back: pressing it presses that button.
      const advice = byTestId("task-answer");
      expect(advice.getAttribute("data-step")).toBe("check_work");
      expect(byTestId("task-answer-happened").textContent).toBe("The task's copy of the project is not on the task's own branch.");
      expect(byTestId("task-answer-primary").textContent).toBe("Return to task branch");
      expect(byTestId("pr-return-branch-btn").getAttribute("data-recommended")).toBe("true");
      expect(advice.textContent).not.toContain("Run Review");
      // The row the sidebar draws from the same task says the same thing.
      expect(taskStatus(makeTask({ offBranch: { on } })).label).toBe("Copy off its branch");
    });
  }

  it("returns the copy only on a click, and shows the Bridge's refusal", async () => {
    const back = vi.spyOn(chatClient, "returnChatTaskBranch")
      .mockRejectedValueOnce(new Error("The copy has 2 uncommitted changes. Commit or discard them first."))
      .mockResolvedValueOnce(undefined);
    await drawer(makeTask({ offBranch: { on: "main" } }), makeStatus({ offBranch: { on: "main" } }));
    expect(back).not.toHaveBeenCalled();

    click(byTestId("pr-return-branch-btn"));
    await flush();
    expect(back).toHaveBeenCalledWith("demo", "sess-1");
    expect(container.textContent).toContain("The copy has 2 uncommitted changes. Commit or discard them first.");
    expect(byTestIdOptional("pr-off-branch")).toBeDefined();

    // The second click goes through; the status read after it says the copy is back.
    vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(makeStatus());
    click(byTestId("pr-return-branch-btn"));
    await flush();
    expect(back).toHaveBeenCalledTimes(2);
    expect(byTestIdOptional("pr-off-branch")).toBeUndefined();
    expect(byTestIdOptional("review-off-branch")).toBeUndefined();
    expect(byTestId("pr-ship-btn").disabled).toBe(false);
  });

  it("follows the newer status read when the list still says the copy is off its branch", async () => {
    await drawer(makeTask({ offBranch: { on: "main" } }), makeStatus());
    expect(byTestIdOptional("pr-off-branch")).toBeUndefined();
    expect(byTestIdOptional("review-off-branch")).toBeUndefined();
    expect(button("Run Review")!.disabled).toBe(false);
  });

  it("says which commits a pull request merged outside left out, and keeps the task open", async () => {
    const outsideMerge = { number: 12, url: PR_URL, missingCount: 1, missing: [{ sha: "def5678aa", subject: "Wire export button" }] };
    await drawer(makeTask({ outsideMerge }), makeStatus({ outsideMerge }));
    const alert = byTestId("pr-outside-merge");
    expect(alert.textContent).toContain("Pull request #12 was merged outside Meridian, but 1 commit on this task's branch is not in it, so the task was left open and nothing was cleaned up.");
    expect(alert.textContent).toContain("def5678 Wire export button");
    expect(findOne(alert, (n) => n.tagName === "A").getAttribute("href")).toBe(PR_URL);
    // Still an open task: its buttons work and its row is an ordinary waiting row.
    expect(byTestId("pr-ship-btn").disabled).toBe(false);
    expect(taskStatus(makeTask({ outsideMerge })).kind).toBe("waiting");
  });

  it("shows a task merged outside as Merged with its number and no review, open or merge button", async () => {
    const merged = { number: 12, url: PR_URL, state: "merged" as const, base: "main", mergedAt: "2026-12-08T11:00:00Z" };
    const task = makeTask({ pr: merged, landed: true, done: false, folder: null });
    await drawer(task, makeStatus({ pr: merged, landed: true, commits: [], changedFiles: [] }));

    expect(taskStatus(task)).toEqual({ kind: "done", label: "Merged" });
    expect(sidebarState(task)).toBe("Merged");
    expect(findAll(container, (n) => n.textContent === "#12").length).toBeGreaterThan(0);
    expect(byTestIdOptional("pr-ship-btn")).toBeUndefined();
    expect(byTestIdOptional("pr-open-btn")).toBeUndefined();
    expect(byTestIdOptional("pr-merge-btn")).toBeUndefined();
    expect(button("Run Review")).toBeUndefined();
    expect(button("Re-review")).toBeUndefined();
    expect(byTestIdOptional("task-answer")).toBeUndefined();
    expect(byTestIdOptional("pr-off-branch")).toBeUndefined();
  });

  it("locks only this task across the track and both cards until each plan request settles", async () => {
    const plan = blockedPlan();
    let finish!: (row: ChatSessionSummary) => void;
    let fail!: (error: Error) => void;
    const retry = vi.spyOn(chatClient, "retryPlanStep").mockImplementation(() =>
      new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue({
      stepIndex: 2, stepId: "step-3", title: "Cut the release", status: "failed", prompt: "Release it",
      messages: [], live: false, attempt: 1, outcome: "failed",
    });
    await drawer(makeTask({ plan }), makeStatus(), <>
      <PlanStepInspector projectKey="demo" sessionId="sess-1" plan={plan} stepIndex={2} runningTurn={false} onBack={() => {}} />
      <PlanProgressTrack projectKey="demo" sessionId="sess-1" plan={plan} runningTurn={false} />
      <div data-testid="other-project">
        <PlanProgressTrack projectKey="other" sessionId="sess-1" plan={plan} runningTurn={false} />
      </div>
      <div data-testid="other-session">
        <PlanProgressTrack projectKey="demo" sessionId="sess-2" plan={plan} runningTurn={false} />
      </div>
    </>);
    const control = (id: string, text: string) => findOne(byTestId(id), n => n.tagName === "BUTTON" && n.textContent === text);
    const track = control("plan-progress-track", "Retry");
    const pr = control("pr-plan-incomplete", "Retry step");
    const review = control("review-plan-incomplete", "Retry step");
    const inspector = control("plan-step-inspector", "Retry step");
    // Dispatch both before React flushes the disabled state. The handler itself must guard the request.
    act(() => {
      for (const node of [track, pr]) node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
    });
    expect(inspector.disabled).toBe(true);
    expect(pr.disabled).toBe(true);
    expect(review.textContent).toBe("Retrying…");
    expect(control("other-project", "Retry").disabled).toBe(false);
    expect(control("other-session", "Retry").disabled).toBe(false);
    expect(retry).toHaveBeenCalledExactlyOnceWith("demo", "sess-1", 2);
    await act(async () => fail(new Error("Try again")));
    expect(review.disabled).toBe(false);
    click(review);
    expect(track.disabled).toBe(true);
    expect(control("plan-progress-track", "Skip step").disabled).toBe(true);
    click(track);
    expect(retry).toHaveBeenCalledTimes(2);
    await act(async () => finish(makeTask({ running: true })));
    expect(track.disabled).toBe(false);
    expect(pr.disabled).toBe(false);
    expect(inspector.disabled).toBe(false);
  });

  it("names a blocked step beside the pull request and review buttons", async () => {
    await drawer(makeTask({ plan: blockedPlan() }), makeStatus());
    const sentence = "Plan incomplete (2/3): 1 step is blocked and is not finished on this branch";
    expect(byTestId("pr-plan-incomplete").textContent).toContain(sentence);
    expect(byTestId("review-plan-incomplete").textContent).toContain(sentence);
  });

  it("draws a blocked step as Blocked in the track, with its reason and the usual three actions", async () => {
    mount(<PlanProgressTrack projectKey="demo" sessionId="sess-1" plan={blockedPlan()} runningTurn={false} onSelectStep={() => {}} />);
    await flush(2);
    const track = byTestId("plan-progress-track");
    expect(findOne(track, (n) => (n.getAttribute("class") ?? "") === "plan-track-state").textContent).toBe("Blocked");
    expect(findOne(track, (n) => (n.getAttribute("class") ?? "") === "plan-track-pill").textContent).toBe("2/3");
    const step = findOne(track, (n) => n.getAttribute("data-blocked") === "true" && n.tagName === "LI");
    expect(step.textContent).toContain("Blocked: The release needs this branch merged first.");
    expect(findOne(step, (n) => n.tagName === "BUTTON" && Boolean(n.getAttribute("aria-label"))).getAttribute("aria-label"))
      .toBe("Step 3 of 3: Cut the release (Blocked)");
    for (const label of ["Retry step", "Mark done", "Skip step"]) expect(button(label)).toBeDefined();
  });

  it("opens a blocked step as blocked, with the reason and Retry step", async () => {
    const plan = blockedPlan();
    const log: TaskPlanStepLog = {
      stepIndex: 2, stepId: "step-3", title: "Cut the release", status: "failed", prompt: "Release it",
      messages: [{ id: "m1", role: "assistant", text: "I stopped: the release needs this branch merged first." }],
      live: false, attempt: 1, outcome: "failed", error: "The release needs this branch merged first.",
    };
    vi.spyOn(chatClient, "fetchPlanStep").mockResolvedValue(log);
    mount(<PlanStepInspector projectKey="demo" sessionId="sess-1" plan={plan} stepIndex={2} runningTurn={false} onBack={() => {}} />);
    await flush();
    const badge = findOne(container, (n) => (n.getAttribute("class") ?? "") === "plan-step-badge");
    expect(badge.textContent).toContain("Blocked");
    const box = findOne(container, (n) => (n.getAttribute("class") ?? "") === "plan-step-error-box");
    expect(box.textContent).toContain("This step is blocked");
    expect(box.textContent).toContain("The release needs this branch merged first.");
    expect(box.textContent).not.toContain("This step failed");
    expect(button("Retry step")).toBeDefined();
  });
});
