import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatPrRevertResponse, ProjectChatPullRequest, ProjectChatStatus, TaskPlanRun, TaskPlanStep } from "../../../../shared/contracts/project-chat";
import type { TaskReviewRun, TaskReviewSnapshot, TaskReviewSummary } from "../../../../shared/contracts/review";
import { ASK_TO_FINISH, ASK_TO_FIX_CONFLICTS } from "../../../../shared/review-recommendation.js";
import * as github from "../transport/github";
import * as httpTransport from "../transport/http";
import * as settings from "../settings/settingsStore";
import * as modelFleetTransport from "../transport/modelFleet";
import * as previewTransport from "../transport/preview";
import * as reviewTransport from "../transport/review";
import * as visualProofTransport from "../transport/visualProof";
import { ASK_SETTLE_MS } from "./askTask";
import * as chatClient from "./chatClient";
import { mergeFacts } from "./mergeFacts";
import { GIT_DETAILS_EXPANDED_KEY, TaskDetailsDrawer, type RunRecommended } from "./DetailsRail";
import { sidebarState } from "./needsYou";
import { phoneNextStep, type DetailsStepFacts } from "./phoneNextStep";
import { recommendForTask, recommendedButtonLabel } from "./reviewRecommendation";
import { compareRoundFindings, summaryFromSnapshot } from "./TaskReviewPanel";
import { taskAnswer } from "./taskAnswer";
import { findAll, findOne, installTestDom, type TestNode } from "./testDom";

function byTestId(root: TestNode, id: string): TestNode {
  return findOne(root, (n) => n.getAttribute("data-testid") === id);
}

function click(node: TestNode) {
  node.dispatchEvent(new Event("click", { bubbles: true }));
}

const HEAD = "abcdef1234567890";

function makeTask(overrides: Partial<chatClient.ChatSessionSummary> = {}): chatClient.ChatSessionSummary {
  return {
    id: "sess-1",
    title: "Add a thing",
    model: "claude:claude-opus-5-5",
    provider: "claude",
    kind: "task",
    branch: "task/add-a-thing",
    folder: "/tasks/add-a-thing",
    running: false,
    commits: 2,
    pr: null,
    landed: false,
    latestReview: null,
    createdAt: "2026-12-08T10:00:00Z",
    updatedAt: "2026-12-08T10:05:00Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<TaskReviewRun> = {}): TaskReviewRun {
  return {
    id: "rev-1",
    round: 1,
    commitSha: HEAD,
    model: "codex:gpt-6.2-sol",
    authorModel: "claude:claude-opus-5-5",
    status: "completed",
    verdict: "approve",
    summary: "Clean.",
    findings: [],
    screenshots: [],
    messages: [],
    startedAt: "2026-12-08T10:06:00Z",
    finishedAt: "2026-12-08T10:07:00Z",
    ...overrides,
  };
}

function makeSnapshot(latest: TaskReviewRun | null, overrides: Partial<TaskReviewSnapshot> = {}): TaskReviewSnapshot {
  return {
    latest,
    history: latest ? [latest] : [],
    suggestedModel: "codex:gpt-6.2-sol",
    authorModel: "claude:claude-opus-5-5",
    headSha: HEAD,
    uiFilesTouched: false,
    stale: false,
    ...overrides,
  };
}

function makeStatus(taskOverrides: Partial<NonNullable<ProjectChatStatus["task"]>> = {}): ProjectChatStatus {
  return {
    project: { key: "proj", folder: "/projects/proj", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
    task: {
      id: "sess-1",
      title: "Add a thing",
      branch: "task/add-a-thing",
      folder: "/tasks/add-a-thing",
      landed: false,
      pr: null,
      commits: [{ sha: "abcdef1", subject: "Add a thing" }],
      changedFiles: [],
      uncommitted: [],
      behindCount: 0,
      ...taskOverrides,
    },
  };
}

function summaryOf(overrides: Partial<TaskReviewSummary> = {}): TaskReviewSummary {
  return {
    id: "rev-1",
    commitSha: HEAD,
    model: "codex:gpt-6.2-sol",
    status: "completed",
    verdict: "approve",
    findingCount: 0,
    blockerCount: 0,
    warningCount: 0,
    stale: false,
    finishedAt: "2026-12-08T10:07:00Z",
    ...overrides,
  };
}

const blocker = { severity: "blocker" as const, title: "Crash on empty input", detail: "Guard the empty case." };

let container: TestNode;
let root: Root | null = null;

beforeEach(() => {
  // The rail's preview control reads its own status; keep it off the stubbed review stream.
  vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue({ state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" });
  // Likewise the task's screenshots: none, unless a test says otherwise.
  vi.spyOn(visualProofTransport, "fetchVisualProof").mockResolvedValue({ capture: null });
  ({ container } = installTestDom(new Map()));
});

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

/** Mounts the task's rail on the given state; `show` re-renders it on a new state. */
async function mountRail(opts: {
  task: chatClient.ChatSessionSummary;
  status?: ProjectChatStatus;
  snapshot?: TaskReviewSnapshot;
  models?: { id: string; label: string }[];
  onInsertComposerText?: (text: string, reviewId?: string) => void;
  onPlanUpdated?: (updated: chatClient.ChatSessionSummary) => void;
  onShip?: () => Promise<void>;
  onSendChecks?: () => Promise<void>;
  onCancelMerge?: () => Promise<void>;
  onNextStep?: (facts: DetailsStepFacts) => void;
  onRevertCompleted?: (result: ProjectChatPrRevertResponse) => void;
  onMarkTaskDone?: () => void;
  onCloseTask?: () => void;
  onSendMessage?: (text: string) => Promise<string | null>;
  taskActionBusy?: boolean;
  runRecommendedRef?: { current: RunRecommended | null };
}) {
  let status = opts.status ?? makeStatus();
  let snapshot = opts.snapshot ?? makeSnapshot(null);
  const models = opts.models ?? [{ id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2 Sol" }];
  vi.spyOn(chatClient, "fetchChatStatus").mockImplementation(async () => status);
  vi.spyOn(modelFleetTransport, "getModelFleet").mockResolvedValue({ providers: [] } as never);
  vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue({
    rankedModels: models.map((m) => m.id), excludeAuthorProvider: true, verifyUiByDefault: false, instructions: "",
  });
  vi.spyOn(reviewTransport, "getTaskReview").mockImplementation(async () => snapshot);
  // The review's live stream: a new review state reaches the panel the way the Bridge sends it.
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async () => new Response(
    new ReadableStream<Uint8Array>({ start(ctrl) { streamController = ctrl; } }),
  ));

  const pressed: string[] = [];
  const record = (name: string) => async () => { pressed.push(name); throw new Error(`${name} must not run by itself`); };
  vi.spyOn(chatClient, "shipChatPullRequest").mockImplementation(opts.onShip ?? record("ship"));
  vi.spyOn(chatClient, "sendChatFailedChecks").mockImplementation(opts.onSendChecks ?? record("send-checks"));
  vi.spyOn(chatClient, "cancelChatMergeWhenChecksPass").mockImplementation(opts.onCancelMerge ?? record("cancel-merge"));
  vi.spyOn(chatClient, "openChatPullRequest").mockImplementation(record("open"));
  vi.spyOn(chatClient, "resolveChatPullRequestConflicts").mockImplementation(record("resolve"));
  vi.spyOn(reviewTransport, "startTaskReview").mockImplementation(record("review"));
  vi.spyOn(reviewTransport, "markTaskReviewSentBack").mockImplementation(record("send-back"));

  let signal = 0;
  const render = (task: chatClient.ChatSessionSummary) => (
    <TaskDetailsDrawer
      project={{ key: "proj", name: "Proj", folder: "/projects/proj" }}
      sessionId={task.id}
      task={task}
      onPlanUpdated={opts.onPlanUpdated ?? (() => {})}
      models={models}
      signalKey={`signal-${signal}`}
      onInsertComposerText={opts.onInsertComposerText ?? (() => {})}
      onRevertCompleted={opts.onRevertCompleted}
      onMarkTaskDone={opts.onMarkTaskDone}
      onCloseTask={opts.onCloseTask}
      taskActionBusy={opts.taskActionBusy}
      runRecommendedRef={opts.runRecommendedRef}
      onNextStep={opts.onNextStep}
      onFocusChat={(target) => { pressed.push(`chat:${target}`); }}
      onSendMessage={opts.onSendMessage ?? (async () => null)}
      onClose={() => {}}
    />
  );
  root = createRoot(container as unknown as Element);
  act(() => root!.render(render(opts.task)));
  await flush();
  return {
    pressed: () => pressed,
    async push(run: TaskReviewRun) {
      const event = { type: "status", reviewId: run.id, status: run.status, run };
      streamController?.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      await flush();
    },
    async show(next: { task: chatClient.ChatSessionSummary; status?: ProjectChatStatus; snapshot?: TaskReviewSnapshot }) {
      if (next.status) status = next.status;
      if (next.snapshot) {
        snapshot = next.snapshot;
        streamController?.enqueue(encoder.encode(`${JSON.stringify({ type: "snapshot", snapshot })}\n`));
      }
      signal += 1;
      act(() => root!.render(render(next.task)));
      await flush();
    },
  };
}

/** The answer card at the top of Details. */
const card = () => findAll(container, (n) => n.getAttribute("data-testid") === "task-answer")[0];
const cardText = (part: "happened" | "needed" | "after") => findAll(container, (n) => n.getAttribute("data-testid") === `task-answer-${part}`)[0]?.textContent;
/** In the page for the card to press, and not drawn. */
const hidden = (n: TestNode) => n.getAttribute("hidden") !== null || (n as unknown as { hidden?: boolean }).hidden === true;
const cardPrimary = () => findAll(container, (n) => n.getAttribute("data-testid") === "task-answer-primary")[0];
const cardDetail = () => findAll(container, (n) => n.getAttribute("data-testid") === "task-answer-detail")[0]?.textContent ?? "";
/** The card's three sentences, without its buttons and without the lines behind its disclosure. */
const cardSays = () => [cardText("happened"), cardText("needed"), cardText("after")].filter(Boolean).join(" ");
const cardChoice = (step: string) => findAll(container, (n) => n.getAttribute("data-testid") === "task-answer-alt" && n.getAttribute("data-step") === step)[0];
/** Every button or link in Details drawn as the one to press. */
const drawnAsPrimary = () => findAll(container, (n) => /(^| )(project-chat-pr-primary|is-primary|task-review-decision-btn-primary)( |$)/.test(n.getAttribute("class") ?? "") || n.getAttribute("data-primary") === "true");
/**
 * What the shared rule recommends, as Details shows it: the card carries the rule's action, source and
 * button label, and the rule's own reason is its first technical line. Read back in the rule's form
 * (`Recommended: <label>. <reason>`), so each state's expected recommendation is still checked on screen.
 */
const lines = (rootNode: TestNode = container) => findAll(rootNode, (n) => n.getAttribute("data-testid") === "task-answer" && n.getAttribute("data-action") !== null)
  .map((node) => {
    const reason = findAll(node, (n) => n.getAttribute("data-testid") === "task-answer-rule")[0]?.textContent ?? "";
    // A decision's evidence (the rounds and the task's reply) is part of what the card says about it.
    const evidence = findAll(node, (n) => n.getAttribute("data-testid") === "review-deadlock-callout")[0]?.textContent ?? "";
    const text = `Recommended: ${node.getAttribute("data-label")}. ${reason}`;
    return { node, textContent: text + evidence, getAttribute: (name: string) => (name === "title" ? text : node.getAttribute(name)) };
  });
const recommended = () => findAll(container, (n) => n.tagName === "BUTTON" && n.getAttribute("data-recommended") === "true");
const button = (text: string) => findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === text)[0];

describe("recommended next action in the task rail", () => {
  it("shows one line beside its target control, marks the recommended button, and follows the task's state", async () => {
    // 1. Commits that were never reviewed: Run Review (rendered once, inside the Review section).
    const rail = await mountRail({ task: makeTask() });
    const never = "Recommended: Run Review. This task has changes that have never been reviewed.";
    expect(lines().map((n) => n.textContent)).toEqual([never]);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(lines()[0]!.getAttribute("title")).toBe(never);
    expect(lines()[0]!.getAttribute("data-action")).toBe("run_review");
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["review-run-btn"]);
    // Ship & Merge is still there and still works; it only steps back from the primary style.
    const ship = byTestId(container, "pr-ship-btn");
    expect(ship.textContent).toBe("Ship & Merge");
    expect(ship.disabled).toBe(false);
    expect(ship.getAttribute("class")).toBe("project-chat-pill-btn");
    expect(button("Open PR")).toBeDefined();

    // 2. The review came back with a blocker, and the reviewer said what to do: Send findings.
    const changes = makeRun({
      verdict: "changes_requested",
      summary: "One crash.",
      findings: [blocker],
      recommendation: { action: "send_findings", reason: "The empty case crashes and needs a guard." },
    });
    await rail.show({
      task: makeTask({ updatedAt: "2026-12-08T10:08:00Z" }),
      snapshot: makeSnapshot(changes),
    });
    const send = "Recommended: Send findings to task. The empty case crashes and needs a guard.";
    expect(lines().map((n) => n.textContent)).toEqual([send]);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(lines()[0]!.getAttribute("data-source")).toBe("reviewer");
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["review-lifecycle-send-back-btn"]);
    expect(byTestId(container, "pr-ship-btn").getAttribute("data-recommended")).toBeNull();
    expect(byTestId(container, "pr-ship-btn").disabled).toBe(false);
    expect(byTestId(container, "review-run-btn").disabled).toBe(false);

    // 3. A later round approved, and the branch is level with main: Ship & Merge (rendered once, inside PR).
    await rail.show({
      task: makeTask({ updatedAt: "2026-12-08T10:20:00Z" }),
      snapshot: makeSnapshot(makeRun({ id: "rev-2", round: 2 })),
    });
    const shipLine = "Recommended: Ship & Merge. The review approved and the branch is up to date with main.";
    expect(lines().map((n) => n.textContent)).toEqual([shipLine]);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    expect(lines()[0]!.getAttribute("data-source")).toBe("rule");
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["pr-ship-btn"]);
    // The step's own button is marked for the card to press and drawn like any other: the card's is the one highlighted.
    expect(byTestId(container, "pr-ship-btn").getAttribute("class")).toBe("project-chat-pill-btn");
    expect(drawnAsPrimary().map((n) => [n.getAttribute("data-testid"), n.textContent])).toEqual([["task-answer-primary", "Ship & Merge"]]);

    // 4. The code changed after the approval: Review updates (rendered once, inside Review).
    await rail.show({
      task: makeTask({ commits: 3, updatedAt: "2026-12-08T10:30:00Z" }),
      snapshot: makeSnapshot(makeRun({ id: "rev-2", round: 2 }), { headSha: "fedcba9876543210", stale: true }),
    });
    const stale = "Recommended: Review updates. The code changed since the last approved review.";
    expect(lines().map((n) => n.textContent)).toEqual([stale]);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["review-stale-rerun-btn"]);
    expect(recommended()[0]!.textContent).toBe("Review updates");
    expect(byTestId(container, "pr-ship-btn").getAttribute("data-recommended")).toBeNull();

    // 5. An open pull request that clashes with main: Resolve conflicts (rendered once, inside PR).
    const pr: ProjectChatPullRequest = { number: 7, url: "https://example.test/o/r/pull/7", state: "open", base: "main", conflicted: true };
    await rail.show({
      task: makeTask({ commits: 3, pr, updatedAt: "2026-12-08T10:31:00Z" }),
      status: makeStatus({ pr, behindCount: 2 }),
    });
    const conflict = "Recommended: Resolve conflicts. This task's changes clash with main, and it cannot merge until that is sorted out.";
    expect(lines().map((n) => n.textContent)).toEqual([conflict]);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["pr-resolve-btn"]);
    expect(byTestId(container, "review-stale-rerun-btn").disabled).toBe(false);

    // Advice only: through every state, nothing was pressed on the user's behalf.
    expect(rail.pressed()).toEqual([]);
  });

  it("keeps one visible recommendation at the top of the rail when its target section is collapsed", async () => {
    const rail = await mountRail({ task: makeTask() });
    // Target is Review (`run_review`), initially expanded: 1 line inside Review.
    expect(lines()).toHaveLength(1);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);

    // Collapse Review: still 1 visible line, now at the top of the rail outside the collapsed section.
    await act(async () => {
      click(byTestId(container, "right-rail-toggle-review"));
    });
    await flush();
    expect(lines()).toHaveLength(1);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(card()!.getAttribute("class")).toContain("task-answer");

    // Re-expand Review: moves back inside Review, still 1 line total.
    await act(async () => {
      click(byTestId(container, "right-rail-toggle-review"));
    });
    await flush();
    expect(lines()).toHaveLength(1);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);

    // Switch to approved (`ship_merge`, target is PR), then collapse PR: 1 line moves to rail top.
    await rail.show({
      task: makeTask({ updatedAt: "2026-12-08T10:20:00Z" }),
      snapshot: makeSnapshot(makeRun()),
    });
    expect(lines()).toHaveLength(1);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);

    await act(async () => {
      click(byTestId(container, "right-rail-toggle-pr"));
    });
    await flush();
    expect(lines()).toHaveLength(1);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(card()!.getAttribute("class")).toContain("task-answer");
  });

  it("never recommends Ship & Merge when the task copy has local unresolved conflicts before a PR opens", async () => {
    await mountRail({
      task: makeTask(),
      status: makeStatus({ pr: null, conflictingFiles: ["src/app.ts"], behindCount: 0 }),
      snapshot: makeSnapshot(makeRun()),
    });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]!.getAttribute("data-action")).toBe("resolve_conflicts");
    expect(lines()[0]!.getAttribute("data-blocked")).toBe("true");
    expect(lines()[0]!.textContent).toContain("Recommended: Ask the task to fix conflicts.");
    expect(byTestId(container, "pr-ship-btn").getAttribute("data-recommended")).toBeNull();
    expect(byTestId(container, "pr-ship-btn").getAttribute("class")).toBe("project-chat-pill-btn");
    expect(recommended()).toHaveLength(0);
  });

  it("never highlights Run Review when no reviewer model is available", async () => {
    await mountRail({
      task: makeTask(),
      models: [],
      snapshot: makeSnapshot(null, { suggestedModel: null }),
    });
    const runBtn = byTestId(container, "review-run-btn");
    expect(runBtn.disabled).toBe(true);
    expect(runBtn.getAttribute("data-recommended")).toBeNull();
    expect(recommended()).toHaveLength(0);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]!.getAttribute("data-blocked")).toBe("true");
    expect(lines()[0]!.textContent).toBe(
      "Recommended: Add a reviewer model. Make a reviewer model available in Settings before reviewing these changes.",
    );
  });

  it("shows no line when there is nothing to decide", async () => {
    // No commits yet.
    const rail = await mountRail({ task: makeTask({ commits: 0 }), status: makeStatus({ commits: [] }) });
    expect(lines()).toHaveLength(0);
    expect(recommended()).toHaveLength(0);

    // A review is running.
    const running = makeRun({ status: "running", verdict: null, finishedAt: null, summary: "" });
    await rail.show({
      task: makeTask({ latestReview: summaryOf({ status: "running", verdict: null, finishedAt: null }) }),
      status: makeStatus(),
      snapshot: makeSnapshot(running),
    });
    expect(lines()).toHaveLength(0);
    expect(recommended()).toHaveLength(0);
    expect(button("Ship & Merge")).toBeDefined();

    // Already merged.
    const merged: ProjectChatPullRequest = { number: 7, url: "https://example.test/o/r/pull/7", state: "merged", base: "main" };
    await rail.show({
      task: makeTask({ pr: merged, latestReview: summaryOf() }),
      status: makeStatus({ pr: merged }),
      snapshot: makeSnapshot(makeRun()),
    });
    expect(lines()).toHaveLength(0);
    expect(recommended()).toHaveLength(0);
  });

  it("follows the live work and decision across four rounds, a failed retry and a merge", async () => {
    const task = makeTask();
    const r1 = makeRun({ verdict: "changes_requested", findings: [blocker], summary: "Empty input crashes." });
    const rail = await mountRail({ task, snapshot: makeSnapshot(r1) });
    const advice = () => lines().map((node) => node.textContent).join("");
    expect(advice()).toContain("Send findings to task. Round 1 flags “Crash on empty input”");
    const sent = { ...r1, sentBackAt: "2026-12-08T10:10:00Z" };
    await rail.push(sent);
    expect(lines()).toHaveLength(0);
    await rail.show({ task: { ...task, running: true }, snapshot: makeSnapshot(sent) });
    expect(lines()).toHaveLength(0);
    expect(byTestId(container, "review-lifecycle-title").textContent).toContain("working on fixes");
    await rail.show({ task, snapshot: makeSnapshot(sent, { repliedAfterSendBack: true }) });
    expect(advice()).toContain("Review updates. The task answered");
    await rail.show({ task, status: makeStatus({ uncommitted: [" M app.ts"] }) });
    expect(advice()).toContain("commit or discard");
    expect(recommended()).toHaveLength(0);
    const head = "bbbb222";
    const fixed = makeTask({ commits: 3 });
    await rail.show({ task: fixed, status: makeStatus({ headSha: head }), snapshot: makeSnapshot(sent, { headSha: head, stale: true }) });
    expect(advice()).toContain("Review fixes. The task changed its work");
    const r2 = makeRun({ id: "r2", round: 2, commitSha: head, status: "running", verdict: null, finishedAt: null });
    await rail.push(r2);
    expect(lines()).toHaveLength(0);
    await rail.push({ ...r2, status: "failed", error: "Timed out" });
    expect(advice()).toContain("Re-review. The last review did not finish");
    const r3 = makeRun({ id: "r3", round: 3, commitSha: head, verdict: "changes_requested",
      findings: [{ ...blocker, title: "Missing retry limit", detail: "Requests can loop." }] });
    await rail.push(r3);
    expect(advice()).toContain("Decide in chat. Still unresolved after 3 rounds (“Missing retry limit”).");
    expect(advice()).not.toContain(blocker.title);

    const r4 = { ...r3, round: 4, id: "r4", revision: 2, commitSha: "cccc333",
      recommendation: { action: "send_findings" as const, reason: "Resend the previous list." },
      coderReply: "I disagree about the missing retry limit. Retries are bounded upstream." };
    const next = makeTask({ commits: 4 });
    const status = makeStatus({ headSha: r4.commitSha });
    const round4 = makeSnapshot(r4, { headSha: r4.commitSha, history: [r4, r3, sent] });
    await rail.show({ task: next, status, snapshot: round4 });
    expect(lines()).toHaveLength(1);
    expect(advice()).toContain("Decide in chat. Round 4 still flags “Missing retry limit”");
    expect(advice()).toContain("disputed behavior");
    expect(advice()).toContain("Coder · I disagree about the missing retry limit.");
    expect(advice()).toContain("Round 4 · 1 blocker still open: Missing retry limit");
    expect(advice()).not.toContain("Resend");
    expect(recommended()).toHaveLength(0);
    expect(byTestId(container, "review-lifecycle-send-back-btn").getAttribute("data-prominence")).toBe("secondary");
    await act(async () => click(byTestId(container, "right-rail-toggle-review")));
    expect(advice()).toContain("Decide in chat");
    const revised = { ...r4, revision: 3, findings: [{ ...blocker, title: "Lost preferences" }] };
    await rail.push(revised);
    expect(advice()).toContain("raised a different issue");
    expect(advice()).toContain("Lost preferences");
    expect(advice()).not.toContain("still flags");
    expect(advice()).toContain("Round 4 · 1 new blocker: Lost preferences");
    expect(advice()).toContain("Coder on prior findings");
    expect(advice()).not.toContain("disputed behavior");
    await rail.push({ ...revised, revision: 4, coderReply: "Summary\nDone. Added retry limits. Tests passed." });
    expect(advice()).toContain("Coder on prior findings · Added retry limits.");
    expect(advice()).not.toContain("I disagree");
    await rail.push({ ...revised, revision: 5, coderReply: undefined, coderReplyStatus: "unanswered" });
    expect(advice()).toContain("No finished reply to the prior findings yet.");
    expect(advice()).not.toContain("Coder");
    await rail.push({ ...revised, revision: 6, coderReply: undefined, coderReplyStatus: "unavailable" });
    expect(advice()).toContain("Missing or ambiguous history");
    expect(advice()).not.toContain("Verify the task");
    await rail.push({ ...revised, revision: 7, status: "running" });
    expect(lines()).toHaveLength(0);
    const approved = { ...revised, revision: 8, verdict: "approve" as const, findings: [], recommendation: undefined };
    await rail.push(approved);
    expect(advice()).toContain("Ship & Merge. The review approved");
    expect(advice()).not.toContain("Coder");
    await rail.push(r4);
    await rail.show({ task: next, snapshot: makeSnapshot(r3, { headSha: head }) });
    expect(advice()).toContain("Ship & Merge. The review approved");
    const pr = { state: "open" as const, number: 12, url: "https://example.test/pr/12", conflicted: true };
    await rail.show({ task: next, status: makeStatus({ headSha: r4.commitSha, pr }) });
    expect(advice()).toContain("Resolve conflicts. This task's changes clash");
    await rail.show({ task: next, status: makeStatus({ headSha: r4.commitSha, pr: { ...pr, conflicted: false }, behindCount: 3 }) });
    expect(advice()).toContain("Merge PR. The review approved. Merging brings in newer work");
    await rail.show({ task: next, status: makeStatus({ pr: { ...pr, state: "merged" } }) });
    expect(lines()).toHaveLength(0);
    expect(rail.pressed()).toEqual([]);
  });

  it("replaces the prior fix on consecutive decisions without treating unrelated work as a dispute", async () => {
    const round = (n: number, coderReply: string) => makeRun({
      id: "run-" + n, round: n, commitSha: "commit-" + n, verdict: "changes_requested",
      findings: [blocker], coderReply, coderReplyStatus: "answered",
    });
    const r4 = round(4, "Earlier reply.");
    const r5 = round(5, "Added a null guard.");
    const r6 = round(6, "I disagree about the docs, but fixed the crash on empty input.");
    const rail = await mountRail({ task: makeTask({ commits: 5 }), status: makeStatus({ headSha: r5.commitSha }),
      snapshot: makeSnapshot(r5, { headSha: r5.commitSha, history: [r5, r4] }) });
    const text = () => lines()[0]?.textContent;
    expect(text()).toContain("Added a null guard.");
    await rail.show({ task: makeTask({ commits: 6 }), status: makeStatus({ headSha: r6.commitSha }),
      snapshot: makeSnapshot(r6, { headSha: r6.commitSha, history: [r6, r5, r4] }) });
    expect(text()).toContain("Round 6 still flags");
    expect(text()).toContain("fixed the crash on empty input.");
    expect(text()).not.toContain("null guard");
    expect(text()).not.toContain("disputed behavior");
    expect(text()).not.toContain("docs");
    expect(rail.pressed()).toEqual([]);
  });

  it("rejects a late GET after a streamed verdict, and reloads evidence across task switches", async () => {
    const task = makeTask();
    const first = makeRun({ verdict: "changes_requested", findings: [blocker], revision: 1 });
    const rail = await mountRail({ task, snapshot: makeSnapshot(first) });
    let finish!: (result: TaskReviewSnapshot) => void;
    vi.mocked(reviewTransport.getTaskReview).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const changed = makeTask({ commits: 3 });
    await rail.show({ task: changed });
    expect(lines()).toHaveLength(0);
    await rail.push({ ...first, revision: 2, findings: [{ ...blocker, title: "New error" }],
      recommendation: { action: "send_findings", reason: "The new error needs a test." } });
    finish(makeSnapshot(first));
    await flush();
    expect(lines()[0]!.textContent).toContain("The new error needs a test.");
    await rail.push({ ...first, revision: 3, recommendation: { action: "send_findings", reason: "Only empty input still fails." } });
    expect(lines()[0]!.textContent).toContain("Only empty input still fails.");
    expect(lines()[0]!.textContent).not.toContain("new error");
    let oldStatus!: (result: ProjectChatStatus) => void;
    vi.mocked(chatClient.fetchChatStatus).mockImplementationOnce(() => new Promise((resolve) => { oldStatus = resolve; }));
    await rail.show({ task: changed });
    const other = makeTask({ id: "sess-2" });
    vi.mocked(reviewTransport.getTaskReview).mockResolvedValue(makeSnapshot(makeRun()));
    await rail.show({ task: other, status: makeStatus({ id: other.id }) });
    oldStatus(makeStatus({ conflictingFiles: ["app.ts"] }));
    await flush();
    expect(lines()[0]!.textContent).toContain("Ship & Merge. The review approved");
    vi.mocked(reviewTransport.getTaskReview).mockResolvedValue(makeSnapshot(first, { headSha: null }));
    await rail.show({ task, status: makeStatus() });
    expect(lines()[0]!.textContent).toContain("Verify the current commit");
    expect(recommended()).toHaveLength(0);
  });

  it("says beside the pull request buttons why they are off while the task works, and stops saying it when the turn ends", async () => {
    const reason = "Codex is working. You can review or ship when it finishes.";
    const count = () => (container.textContent ?? "").split(reason).length - 1;
    const working = makeTask({ model: "codex:gpt-6.2-sol", running: true });
    const rail = await mountRail({ task: working });
    expect(byTestId(container, "pr-ship-btn").disabled).toBe(true);
    expect(button("Open PR")?.disabled).toBe(true);
    // In view, in the Pull Request card and beside the review button: once each, by the tool's own name.
    const inPr = byTestId(byTestId(container, "right-rail-section-pr"), "pr-working-reason");
    expect(inPr.textContent).toBe(reason);
    expect(inPr.getAttribute("role")).toBe("status");
    expect(byTestId(byTestId(container, "right-rail-section-review"), "review-disabled-reason").textContent).toBe(reason);
    expect(byTestId(container, "review-run-btn").disabled).toBe(true);
    expect(count()).toBe(2);

    // The turn ends: the buttons come back by themselves and nothing is left saying why they were off.
    await rail.show({ task: { ...working, running: false } });
    expect(count()).toBe(0);
    expect(byTestId(container, "pr-ship-btn").disabled).toBe(false);
    expect(button("Open PR")?.disabled).toBe(false);
    expect(byTestId(container, "review-run-btn").disabled).toBe(false);
  });

  it("keeps a review whose task moved on as out of date: one sentence, Re-review, and no merge or send on it", async () => {
    const sentence = "The task changed while this review ran, so it covers abcdef1, not the latest work.";
    const approved = makeRun({ changedDuring: "task" });
    const headSha = "bbbb222";
    await mountRail({
      task: makeTask({ commits: 3 }), status: makeStatus({ headSha }),
      snapshot: makeSnapshot(approved, { headSha, stale: true }),
    });
    expect(lines()[0]?.getAttribute("data-action")).toBe("re_review");
    expect(lines()[0]?.textContent).toContain("The task changed while the last review ran");
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["review-stale-rerun-btn"]);
    expect(byTestId(container, "review-stale-rerun-btn").textContent).toBe("Re-review");
    // Said once on the whole screen, and nothing on it reads as a failure or names the reviewer.
    expect((container.textContent ?? "").split(sentence).length - 1).toBe(1);
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe(sentence);
    expect(container.textContent).not.toContain("violated");
    expect(container.textContent).not.toContain("Review failed");
    expect(findAll(container, (node) => node.getAttribute?.("data-testid") === "review-run-error-box")).toHaveLength(0);
    // An approval of an older state is not what the merge button is recommended for.
    expect(byTestId(container, "pr-ship-btn").getAttribute("data-recommended")).toBeNull();
  });

  it("uses live edits and HEAD after a completed review recorded leftover files", async () => {
    const task = makeTask();
    const reviewed = makeRun({ dirtyWarning: "The task has uncommitted changes (notes.txt). This review covers only abcdef1." });
    const snapshot = makeSnapshot(reviewed);
    const dirty = makeStatus({ headSha: HEAD, uncommitted: ["?? notes.txt"] });
    const rail = await mountRail({ task, snapshot, status: dirty });
    const advice = () => lines()[0]?.textContent;
    expect(advice()).toContain("commit or discard");
    expect(recommended()).toHaveLength(0);

    await rail.show({ task, status: makeStatus({ headSha: HEAD }) });
    expect(advice()).toContain("Ship & Merge. The review approved");
    // The task's own loose files: a quiet note, not a warning about the reviewer.
    const note = byTestId(container, "review-loose-files-note");
    expect(note.textContent).toBe("The task has uncommitted changes (notes.txt). This review covers only abcdef1.");
    expect(note.getAttribute("role")).toBe("note");
    expect(note.getAttribute("class")).toBe("task-review-guard");
    await rail.show({ task, status: dirty });
    const headSha = "bbbb222";
    await rail.show({
      task: makeTask({ commits: 3 }), status: makeStatus({ headSha }),
      snapshot: makeSnapshot(reviewed, { headSha, stale: true }),
    });
    expect(advice()).toContain("Review updates. The code changed since the last approved review.");
    expect(recommended()[0]?.textContent).toBe("Review updates");
    expect(rail.pressed()).toEqual([]);
  });

  it("keeps an answered handoff actionable after another turn without commits", async () => {
    const sent = makeRun({ verdict: "changes_requested", findings: [blocker], sentBackAt: "2026-12-08T10:10:00Z", sentBackMessageId: "handoff" });
    const snapshot = makeSnapshot(sent, { repliedAfterSendBack: true });
    const rail = await mountRail({ task: makeTask(), snapshot });
    const advice = "Review updates. The task answered the findings without a new commit.";
    expect(lines()[0]?.textContent).toContain(advice);
    await rail.show({ task: makeTask({ running: true }) });
    expect(lines()).toHaveLength(0);
    await rail.show({ task: makeTask({ lastTurnAt: "2026-12-08T10:15:00Z" }) });
    expect(lines()[0]?.textContent).toContain(advice);
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Task replied (no new commits)");
    expect(recommended()[0]?.textContent).toBe("Review updates");
  });

  it("refreshes missed follow-ups from the session poll and rechecks a changed HEAD with the same commit count", async () => {
    const task = makeTask();
    const first = makeRun({ revision: 2 });
    const rail = await mountRail({ task, snapshot: makeSnapshot(first), status: makeStatus({ headSha: HEAD }) });
    const current = () => lines()[0]?.textContent;
    expect(current()).toContain("Ship & Merge");
    const followUp = { ...first, revision: 4, verdict: "changes_requested" as const, findings: [blocker] };
    vi.mocked(reviewTransport.getTaskReview).mockResolvedValue(makeSnapshot(followUp));
    const polled = { ...task, latestReview: summaryOf({
      revision: 4, verdict: "changes_requested", findingCount: 1, blockerCount: 1,
    }) };
    await rail.show({ task: polled });
    expect(current()).toContain("Send findings to task. Round 1 flags “Crash on empty input”");
    const newHead = "def0000000123456";
    vi.mocked(reviewTransport.getTaskReview).mockResolvedValue(makeSnapshot(followUp, { headSha: newHead, stale: true }));
    await rail.show({ task: polled, status: makeStatus({ headSha: newHead }) });
    expect(current()).toContain("Review updates. The code changed since the last review.");
    expect(current()).not.toContain(blocker.title);
    await rail.show({ task: polled, snapshot: makeSnapshot(followUp, { headSha: newHead, syncedWithBase: true }) });
    expect(current()).toContain("Send findings to task.");
    await rail.show({ task: polled, snapshot: makeSnapshot(null, { headSha: newHead }) });
    expect(current()).toContain("Verify the current commit");
    expect(recommended()).toHaveLength(0);
    expect(rail.pressed()).toEqual([]);
  });

  it("words the line with the real button's label and never with an identifier", () => {
    const openPr = { state: "open" as const, base: "main" };
    // An open pull request merges with "Merge PR", not "Ship & Merge".
    expect(recommendForTask({ commits: 2, pr: openPr, behindCount: 0, review: summaryOf() })?.text)
      .toBe("Recommended: Merge PR. The review approved and the branch is up to date with main.");
    expect(recommendedButtonLabel("re_review", { commits: 2, review: summaryOf({ status: "failed", verdict: null }) }))
      .toBe("Re-review");
    expect(recommendedButtonLabel("re_review", {
      commits: 2, review: summaryOf({ stale: true, sentBackAt: "2026-12-08T10:10:00Z" }),
    })).toBe("Review fixes");
    // A summary from an older Bridge has one finding count: "changes requested" reads as blockers.
    expect(recommendForTask({
      commits: 2,
      review: { ...summaryOf({ verdict: "changes_requested", findingCount: 2 }), blockerCount: undefined, warningCount: undefined } as TaskReviewSummary,
    })?.text).toBe("Recommended: Send findings to task. 2 blockers need fixing before this can merge.");
    // A stale or conflicted state never reads "Ship & Merge", whatever the reviewer suggested.
    const shipIt = { action: "ship_merge" as const, reason: "All good." };
    expect(recommendForTask({ commits: 2, review: summaryOf({ stale: true, recommendation: shipIt }) })?.action).toBe("re_review");
    expect(recommendForTask({
      commits: 2, pr: { ...openPr, conflicted: true }, review: summaryOf({ recommendation: shipIt }),
    })?.action).toBe("resolve_conflicts");
    for (const text of [
      recommendForTask({ commits: 2 })?.text,
      recommendForTask({ commits: 2, review: summaryOf({ stale: true }) })?.text,
    ]) {
      expect(text).not.toMatch(/[0-9a-f]{7,}|rev-1|sess-1/);
    }
  });

  it("sends a second round's findings back and keeps the Decision Card for the third", async () => {
    const r1 = makeRun({ id: "r1", round: 1, commitSha: "1111111aaaaaaa", verdict: "changes_requested", sentBackAt: "2026-12-08T10:10:00Z", findings: [blocker] });
    const r2 = makeRun({
      id: "r2", round: 2, commitSha: HEAD, verdict: "changes_requested", coderReply: "Added empty-string check before parsing.",
      findings: [{ severity: "blocker", file: "src/parser.ts", line: 42, title: "Still throws on null payload", detail: "Handle null before trimming." }],
    });
    await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD }), snapshot: makeSnapshot(r2, { headSha: HEAD, history: [r2, r1] }) });
    const advice = lines().map((node) => node.textContent).join("");
    expect(advice).toContain("Recommended: Send findings to task.");
    expect(advice).not.toContain("Decide in chat");
    expect(findAll(container, (n) => n.getAttribute("data-testid") === "review-deadlock-callout")).toHaveLength(0);
  });

  it("enforces the 3-round cap with a 4-button Decision Card wired to fix, switch model, ship, and rethink", async () => {
    const inserted: Array<{ text: string; reviewId?: string }> = [];
    let shipped = 0;
    const switchSpy = vi.spyOn(chatClient, "setChatSessionModel").mockResolvedValue();
    const r1 = makeRun({
      id: "r1",
      round: 1,
      commitSha: "1111111aaaaaaa",
      verdict: "changes_requested",
      sentBackAt: "2026-12-08T10:10:00Z",
      findings: [blocker],
    });
    // Round 2 approved, so round 3 is at the cap without three requests for changes in a row.
    const r2 = makeRun({ id: "r2", round: 2, commitSha: "2222222bbbbbbb", verdict: "approve", findings: [] });
    const r3 = makeRun({
      id: "r3",
      round: 3,
      commitSha: HEAD,
      verdict: "changes_requested",
      coderReply: "Added empty-string check before parsing.",
      findings: [{ severity: "blocker", file: "src/parser.ts", line: 42, title: "Still throws on null payload", detail: "Handle null before trimming." }],
    });
    await mountRail({
      task: makeTask({ model: "claude:claude-opus-5-5" }),
      status: makeStatus({ headSha: HEAD }),
      snapshot: makeSnapshot(r3, { headSha: HEAD, history: [r3, r2, r1] }),
      models: [
        { id: "claude:claude-opus-5-5", label: "Claude · Opus 5.5" },
        { id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2 Sol" },
      ],
      onInsertComposerText: (text, reviewId) => inserted.push({ text, ...(reviewId ? { reviewId } : {}) }),
      onShip: async () => { shipped += 1; },
    });

    const advice = lines().map((node) => node.textContent).join("");
    expect(advice).toContain("Decide in chat");
    expect(advice).toContain("Still unresolved after 3 rounds");
    expect(advice).toContain("Added empty-string check before parsing.");
    expect(advice).toContain("Round 3 · 1 new blocker: src/parser.ts:42 Still throws on null payload");

    // 1. One more targeted fix inserts targeted blocker prompt with reviewId.
    click(cardPrimary()!);
    await flush();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.reviewId).toBe("r3");
    expect(inserted[0]!.text).toContain("Targeted fix only");
    expect(inserted[0]!.text).toContain("Still throws on null payload");

    // 2. Switch model & fix switches task model to the alternate model, then inserts targeted fix.
    click(cardChoice("switch_model")!);
    await flush();
    expect(switchSpy).toHaveBeenCalledWith("proj", "sess-1", "codex:gpt-6.2-sol");
    expect(inserted).toHaveLength(2);
    expect(inserted[1]!.reviewId).toBe("r3");

    // 3. Stop & rethink inserts a rethink prompt without reviewId.
    click(cardChoice("stop_rethink")!);
    await flush();
    expect(inserted).toHaveLength(3);
    expect(inserted[2]!.reviewId).toBeUndefined();
    expect(inserted[2]!.text).toContain("pause the review loop");

    // 4. Ship anyway triggers ship explicitly on human click.
    click(cardChoice("ship_anyway")!);
    await flush();
    expect(shipped).toBe(1);
  });

  it("shows Fast lane badge, recommends Ship & Merge directly, and updates recommendation on one-click lane override", async () => {
    const laneSpy = vi.spyOn(reviewTransport, "setTaskReviewLane").mockResolvedValue({
      ok: true,
      lane: "deep",
      suggestedLane: "fast",
      suggestedLaneReason: "Styles or copy only",
      laneOverride: "deep",
    });
    await mountRail({
      task: makeTask({ commits: 1 }),
      status: makeStatus({ headSha: HEAD, behindCount: 0 }),
      snapshot: makeSnapshot(null, {
        lane: "fast",
        suggestedLane: "fast",
        suggestedLaneReason: "Styles or copy only",
        laneOverride: null,
      }),
    });

    const badge = byTestId(container, "task-lane-badge");
    expect(badge.textContent).toBe("Fast lane");
    expect(badge.getAttribute("data-lane")).toBe("fast");
    expect(lines().map((node) => node.textContent).join("")).toContain("Recommended: Ship & Merge. Fast lane: ready to ship");
    expect(byTestId(container, "pr-ship-btn").getAttribute("data-recommended")).toBe("true");
    // Run Review stays one click away even on Fast lane.
    expect(byTestId(container, "review-run-btn").disabled).toBe(false);

    // One-click override to Deep persists through setTaskReviewLane and switches recommendation to Run Review.
    click(byTestId(container, "review-lane-deep"));
    await flush();
    expect(laneSpy).toHaveBeenCalledWith({ project: "proj", session: "sess-1", lane: "deep" });
    expect(byTestId(container, "task-lane-badge").textContent).toBe("Deep lane");
    expect(lines().map((node) => node.textContent).join("")).toContain("Recommended: Run Review.");
  });

  it("on the Fast lane, screenshots of the current commit sit at the bottom of Review and the recommendation points at them", async () => {
    vi.mocked(visualProofTransport.fetchVisualProof).mockResolvedValue({
      capture: {
        commitSha: HEAD, capturedAt: "2026-12-08T10:09:00Z", stale: false,
        shots: [{ name: "01-order-summary.png", caption: "Order summary", bytes: 10 }],
      },
    });
    vi.spyOn(visualProofTransport, "fetchVisualProofImage").mockResolvedValue(new Blob(["png"]));
    const snapshot = makeSnapshot(null, { lane: "fast", suggestedLane: "fast", suggestedLaneReason: "Styles or copy only", laneOverride: null });
    await mountRail({ task: makeTask({ commits: 1 }), status: makeStatus({ headSha: HEAD, behindCount: 0 }), snapshot });

    expect(lines().map((node) => node.textContent).join("")).toContain(
      "Recommended: Ship & Merge. Fast lane: check the screenshots in Review, then ship (review optional).",
    );
    // The screenshots sit at the bottom of the Review panel, below the other review details.
    const panel = byTestId(container, "task-review-panel");
    expect(panel.childNodes[panel.childNodes.length - 1]?.getAttribute("data-testid")).toBe("visual-proof");
    expect(byTestId(container, "visual-proof").getAttribute("data-state")).toBe("current");
    expect(byTestId(container, "visual-proof-fast-note").textContent).toContain("stand in for a review");
    expect(byTestId(container, "visual-proof-shot-0").textContent).toBe("Order summary");
    // Run Review stays one click away.
    expect(byTestId(container, "review-run-btn").disabled).toBe(false);
  });

  it("confirms and triggers Undo ship on a merged PR, then shows the revert PR link once reverted", async () => {
    const mergedPr: ProjectChatPullRequest = {
      number: 42,
      url: "https://example.test/o/r/pull/42",
      state: "merged",
      base: "main",
      mergedAt: "2026-12-12T10:00:00Z",
      mergeCommitSha: "1234567890abcdef1234567890abcdef12345678",
    };
    const revertSpy = vi.spyOn(chatClient, "revertChatPullRequest").mockResolvedValue({
      ok: true,
      status: "reverted",
      revertPr: { number: 43, url: "https://example.test/o/r/pull/43", state: "merged", base: "main" },
      message: "Reverted PR #42 via PR #43 and updated the project folder.",
    });
    const completed: ProjectChatPrRevertResponse[] = [];
    const rail = await mountRail({
      task: makeTask({ pr: mergedPr, landed: true }),
      status: makeStatus({ pr: mergedPr, landed: true }),
      onRevertCompleted: (res) => completed.push(res),
    });

    const undoBtn = byTestId(container, "pr-undo-ship-btn");
    expect(undoBtn.textContent).toBe("Undo ship");
    click(undoBtn);
    await flush();
    expect(revertSpy).not.toHaveBeenCalled();

    const confirmOk = findOne(document.body as unknown as TestNode, (n) => n.tagName === "BUTTON" && (n.getAttribute("class") ?? "").includes("meridian-confirm-ok"));
    click(confirmOk);
    await flush();

    expect(revertSpy).toHaveBeenCalledWith("proj", "sess-1");
    expect(completed).toHaveLength(1);
    expect(byTestId(container, "pr-revert-notice").textContent).toContain("Reverted PR #42 via PR #43");

    const revertedPr: ProjectChatPullRequest = {
      ...mergedPr,
      revertedAt: "2026-12-12T10:05:00Z",
      revertPrNumber: 43,
      revertPrUrl: "https://example.test/o/r/pull/43",
    };
    await rail.show({
      task: makeTask({ pr: revertedPr, landed: true }),
      status: makeStatus({ pr: revertedPr, landed: true }),
    });

    expect(findAll(container, (n) => n.getAttribute("data-testid") === "pr-undo-ship-btn")).toHaveLength(0);
    const revertLink = byTestId(container, "pr-revert-link");
    expect(revertLink.textContent).toBe("Revert PR #43");
    expect(revertLink.getAttribute("href")).toBe("https://example.test/o/r/pull/43");
  });

  it("collapses Git details by default behind a one-line summary and persists user toggle state", async () => {
    localStorage.removeItem(GIT_DETAILS_EXPANDED_KEY);
    const openPr: ProjectChatPullRequest = {
      number: 18,
      url: "https://example.test/o/r/pull/18",
      state: "open",
      base: "main",
    };
    const status = makeStatus({
      branch: "task/compact-git",
      pr: openPr,
      commits: [{ sha: "abc1234", subject: "Compact details" }],
      changedFiles: [{ status: "M", path: "apps/ui/src/chat/DetailsRail.tsx" }],
      uncommitted: [],
    });
    await mountRail({ task: makeTask({ branch: "task/compact-git", commits: 1, pr: openPr }), status });

    const toggle = byTestId(container, "git-details-toggle");
    const body = byTestId(container, "git-details-body");
    const summary = byTestId(container, "git-details-summary");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body.hasAttribute("hidden")).toBe(true);
    expect(summary.textContent).toContain("#18 (open)");
    expect(summary.textContent).toContain("task/compact-git");
    expect(summary.textContent).toContain("1 commit");
    expect(summary.textContent).toContain("1 file");

    await act(async () => click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(body.hasAttribute("hidden")).toBe(false);
    expect(localStorage.getItem(GIT_DETAILS_EXPANDED_KEY)).toBe("true");

    // Remounting preserves the user's expanded preference.
    await act(async () => { root?.unmount(); });
    root = createRoot(container as unknown as Element);
    await mountRail({ task: makeTask({ branch: "task/compact-git", commits: 1, pr: openPr }), status });
    expect(byTestId(container, "git-details-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(byTestId(container, "git-details-body").hasAttribute("hidden")).toBe(false);

    await act(async () => click(byTestId(container, "git-details-toggle")));
    expect(byTestId(container, "git-details-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(byTestId(container, "git-details-body").hasAttribute("hidden")).toBe(true);
    expect(localStorage.getItem(GIT_DETAILS_EXPANDED_KEY)).toBe("false");
  });
});

describe("an incomplete plan in the task rail", () => {
  const step = (n: number, title: string, status: TaskPlanStep["status"]): TaskPlanStep => ({
    id: `step-${n}`, title, prompt: `${title}.`, status, ...(status === "failed" ? { error: "Merge conflict in cart.ts" } : {}),
  });
  const failedPlan: TaskPlanRun = {
    state: "failed",
    currentStepIndex: 2,
    steps: [step(1, "Schema", "done"), step(2, "Endpoints", "done"), step(3, "Cart page", "failed"), step(4, "Docs", "done")],
  };
  const dialog = () => findAll(container.ownerDocument.body, (n) => n.getAttribute("role") === "alertdialog")[0];
  const inDialog = (className: string) => findOne(dialog()!, (n) => (n.getAttribute("class") ?? "").split(" ").includes(className));
  const press = async (node: TestNode) => {
    await act(async () => click(node));
    await flush();
  };
  const sentence = "Plan incomplete (3/4): 1 step failed and is not finished on this branch — retry, mark done, or skip it before";

  it.each([
    ["failed", "Retry step", "retryPlanStep"],
    ["failed", "Mark done", "markPlanStepDone"],
    ["failed", "Skip step", "skipPlanStep"],
    ["paused", "Resume", "startPlanRun"],
    ["paused", "Skip step", "skipPlanStep"],
    ["idle", "Start plan", "startPlanRun"],
  ] as const)("runs %s recovery via %s, each from one place in Details", async (state, label, endpoint) => {
    const plan = state === "failed" ? failedPlan : { state, currentStepIndex: 0, steps: [step(1, "Schema", "pending"), step(2, "Docs", "pending")] };
    const task = makeTask({ plan });
    const updated = makeTask({ running: true });
    const onPlanUpdated = vi.fn();
    const spy = vi.spyOn(chatClient, endpoint).mockResolvedValue(updated);
    await mountRail({ task, onPlanUpdated });
    expect(byTestId(container, "pr-ship-btn").getAttribute("class")).toBe("project-chat-pill-btn");
    expect(findAll(container, n => n.getAttribute("data-recommended") === "true").map(n => n.textContent))
      .toEqual([state === "failed" ? "Retry step" : state === "paused" ? "Resume" : "Start plan"]);
    const shown = findAll(container, n => n.tagName === "BUTTON" && n.textContent === label && !hidden(n));
    expect(shown).toHaveLength(1);
    await press(shown[0]!);
    expect(spy).toHaveBeenCalledExactlyOnceWith("proj", task.id);
    expect(onPlanUpdated).toHaveBeenCalledExactlyOnceWith(updated);
  });

  it.each(["running", "merging"] as const)("locks the plan's buttons while the task is %s", async (flag) => {
    await mountRail({ task: makeTask({ plan: failedPlan, [flag]: true }) });
    const buttons = findAll(byTestId(container, "pr-plan-incomplete"), n => n.tagName === "BUTTON");
    expect(buttons).toHaveLength(3);
    expect(buttons.every(n => n.disabled)).toBe(true);
    // Review says why it waits and leaves the plan's buttons to the one place that has them.
    expect(findAll(byTestId(container, "review-plan-incomplete"), n => n.tagName === "BUTTON")).toHaveLength(0);
  });

  it("locks the other answers while the card retries, and says why a retry was refused", async () => {
    let reject!: (err: Error) => void;
    vi.spyOn(chatClient, "retryPlanStep").mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    await mountRail({ task: makeTask({ plan: failedPlan }) });
    const pr = byTestId(container, "pr-plan-incomplete");
    expect(pr.textContent).toContain("Cart page");
    expect(pr.textContent).toContain("Merge conflict in cart.ts");
    await press(cardPrimary()!);
    expect(findOne(pr, n => n.textContent === "Retrying…").disabled).toBe(true);
    expect(findOne(pr, n => n.textContent === "Skip step").disabled).toBe(true);
    await act(async () => reject(new Error("Step changed")));
    expect(pr.textContent).toContain("Step changed");
    expect(findOne(pr, n => n.textContent === "Retry step").disabled).toBe(false);
  });

  it("names the missing step beside the pull request and review buttons", async () => {
    await mountRail({ task: makeTask({ plan: failedPlan }) });
    const callout = byTestId(container, "pr-plan-incomplete");
    expect(callout.textContent).toContain(`!${sentence} merging.`);
    expect(findAll(byTestId(container, "right-rail-section-pr"), (n) => n === callout)).toHaveLength(1);
    expect(byTestId(container, "review-plan-incomplete").textContent).toContain(`${sentence} spending a review round on this branch.`);
    // The buttons stay usable: the warning asks, it does not lock.
    expect(byTestId(container, "pr-ship-btn").disabled).toBe(false);
    expect(byTestId(container, "review-run-btn").disabled).toBe(false);
  });

  it("asks before Ship & Merge, Open PR and Run Review, and does nothing when the answer is no", async () => {
    const rail = await mountRail({ task: makeTask({ plan: failedPlan }) });

    await press(byTestId(container, "pr-ship-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("Ship & merge an incomplete plan?");
    expect(inDialog("meridian-confirm-detail").textContent)
      .toBe("1 of this plan’s 4 steps is not finished on this branch. Merging now ships the branch without that work.");
    expect(inDialog("meridian-confirm-path").textContent).toBe("Step 3/4: Cart page — failed");
    await press(inDialog("meridian-confirm-cancel"));
    expect(dialog()).toBeUndefined();
    expect(rail.pressed()).toEqual([]);

    await press(byTestId(container, "pr-ship-btn"));
    expect(inDialog("meridian-confirm-ok").textContent).toBe("Ship & merge anyway");
    await press(inDialog("meridian-confirm-ok"));
    expect(rail.pressed()).toEqual(["ship"]);

    await press(button("Open PR")!);
    expect(inDialog("meridian-confirm-title").textContent).toBe("Open a pull request for an incomplete plan?");
    expect(rail.pressed()).toEqual(["ship"]);
    await press(inDialog("meridian-confirm-ok"));
    expect(rail.pressed()).toEqual(["ship", "open"]);

    await press(byTestId(container, "review-run-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("Review an incomplete plan?");
    expect(inDialog("meridian-confirm-path").textContent).toBe("Step 3/4: Cart page — failed");
    await press(inDialog("meridian-confirm-cancel"));
    expect(rail.pressed()).toEqual(["ship", "open"]);
    await press(byTestId(container, "review-run-btn"));
    await press(inDialog("meridian-confirm-ok"));
    expect(rail.pressed()).toEqual(["ship", "open", "review"]);
  });

  it("asks before Merge PR on a paused plan with steps that have not run, listing each one", async () => {
    const pr: ProjectChatPullRequest = { number: 18, url: "https://example.test/o/r/pull/18", state: "open", base: "main" };
    const paused: TaskPlanRun = {
      state: "paused",
      currentStepIndex: 1,
      steps: [step(1, "Schema", "done"), step(2, "Endpoints", "pending"), step(3, "Cart page", "pending")],
    };
    const rail = await mountRail({ task: makeTask({ plan: paused, pr }), status: makeStatus({ pr }) });
    expect(byTestId(container, "pr-plan-incomplete").textContent)
      .toContain("!Plan incomplete (1/3): 2 steps have not run yet — run or skip them before merging.");

    expect(byTestId(container, "pr-merge-btn").getAttribute("class")).toBe("project-chat-pill-btn");
    await press(byTestId(container, "pr-merge-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("Merge an incomplete plan?");
    expect(inDialog("meridian-confirm-path").textContent)
      .toBe("Step 2/3: Endpoints — not run yet\nStep 3/3: Cart page — not run yet");
    expect(rail.pressed()).toEqual([]);
    await press(inDialog("meridian-confirm-ok"));
    expect(rail.pressed()).toEqual(["ship"]);
  });

  const warnings = () =>
    findAll(container, (n) => ["pr-plan-incomplete", "review-plan-incomplete"].includes(n.getAttribute("data-testid") ?? ""));

  it("shows no standing warning while the plan is running normally, but still asks before acting", async () => {
    const running: TaskPlanRun = {
      state: "running",
      currentStepIndex: 0,
      steps: [step(1, "Schema", "running"), step(2, "Endpoints", "running"), step(3, "Cart page", "pending")],
    };
    const rail = await mountRail({ task: makeTask({ plan: running }) });
    expect(warnings()).toHaveLength(0);

    await press(byTestId(container, "pr-ship-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("Ship & merge an incomplete plan?");
    expect(inDialog("meridian-confirm-path").textContent)
      .toBe("Step 1/3: Schema — still running\nStep 2/3: Endpoints — still running\nStep 3/3: Cart page — not run yet");
    await press(inDialog("meridian-confirm-cancel"));
    expect(rail.pressed()).toEqual([]);

    await press(byTestId(container, "review-run-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("Review an incomplete plan?");
    await press(inDialog("meridian-confirm-cancel"));
    expect(rail.pressed()).toEqual([]);
  });

  it("shows no standing warning between steps of a running plan", async () => {
    const between: TaskPlanRun = {
      state: "running",
      currentStepIndex: 1,
      steps: [step(1, "Schema", "done"), step(2, "Endpoints", "pending"), step(3, "Cart page", "pending")],
    };
    await mountRail({ task: makeTask({ plan: between }) });
    expect(warnings()).toHaveLength(0);
  });

  it("warns about a failed step even when the plan's state says it is running or completed", async () => {
    const withState = (state: TaskPlanRun["state"]): TaskPlanRun => ({
      state,
      currentStepIndex: 1,
      steps: [step(1, "Schema", "failed"), step(2, "Endpoints", "running"), step(3, "Cart page", "done")],
    });
    const rail = await mountRail({ task: makeTask({ plan: withState("running") }) });
    for (const state of ["running", "completed"] as const) {
      await rail.show({ task: makeTask({ plan: withState(state) }) });
      expect(byTestId(container, "pr-plan-incomplete").getAttribute("role")).toBe("alert");
      expect(byTestId(container, "pr-plan-incomplete").textContent).toContain("Plan incomplete (1/3): 1 step failed");
      expect(byTestId(container, "review-plan-incomplete").textContent).toContain("Plan incomplete (1/3): 1 step failed");
    }
  });

  it("warns when the run stopped with steps left, whether paused or idle", async () => {
    const withState = (state: TaskPlanRun["state"]): TaskPlanRun => ({
      state,
      currentStepIndex: 1,
      steps: [step(1, "Schema", "done"), step(2, "Endpoints", "pending"), step(3, "Cart page", "pending")],
    });
    const rail = await mountRail({ task: makeTask({ plan: withState("running") }) });
    expect(warnings()).toHaveLength(0);
    for (const state of ["paused", "idle"] as const) {
      await rail.show({ task: makeTask({ plan: withState(state) }) });
      expect(byTestId(container, "pr-plan-incomplete").textContent)
        .toContain("!Plan incomplete (1/3): 2 steps have not run yet — run or skip them before merging.");
      expect(byTestId(container, "review-plan-incomplete").textContent)
        .toContain("Plan incomplete (1/3): 2 steps have not run yet — run or skip them before spending a review round on this branch.");
    }
  });

  it("stays out of the way once every step is done or skipped", async () => {
    const settled: TaskPlanRun = {
      state: "completed",
      currentStepIndex: 3,
      steps: [step(1, "Schema", "done"), step(2, "Endpoints", "skipped"), step(3, "Cart page", "done")],
    };
    const rail = await mountRail({ task: makeTask({ plan: settled }) });
    expect(warnings()).toHaveLength(0);
    await press(byTestId(container, "pr-ship-btn"));
    expect(dialog()).toBeUndefined();
    expect(rail.pressed()).toEqual(["ship"]);
  });
});

describe("review colour follows the worst open finding of the latest round", () => {
  const attr = (name: string, value: string) => (n: TestNode) => n.getAttribute(name) === value;
  const tags = () => findAll(container, attr("data-testid", "review-finding-status")).map((n) => n.textContent);
  const sidebar = (snapshot: TaskReviewSnapshot) => {
    const status = chatClient.taskStatus(makeTask({ latestReview: summaryFromSnapshot(snapshot) }));
    return { label: status.label, tone: chatClient.taskStatusTone(status) };
  };

  it("draws a blocker found in round 3 red and leads with it, after a round 2 that approved with warnings", async () => {
    const r0 = makeRun({ id: "r0", round: 1, commitSha: "0000000aaaaaaa", verdict: "approve", findings: [] });
    const r1 = makeRun({
      id: "r1", round: 2, commitSha: "1111111aaaaaaa", verdict: "approve", sentBackAt: "2026-12-08T10:10:00Z",
      findings: [
        { severity: "warning", file: "src-tauri/src/microphone.rs", line: 40, title: "Reply channel is never closed on error", detail: "Close it." },
        { severity: "warning", file: "src/ui/Recorder.tsx", line: 12, title: "Recording state can go stale", detail: "Reset it." },
      ],
    });
    const r2 = makeRun({
      id: "r2", round: 3, commitSha: HEAD, verdict: "changes_requested",
      coderReply: "Both review findings are fixed and committed.",
      findings: [
        { severity: "nit", title: "Rename the helper", detail: "Prefer take_reply." },
        { severity: "blocker", file: "src-tauri/src/microphone.rs", line: 52, title: "reply.borrow_mut().take() drops the sender on success", detail: "The reply is never sent." },
      ],
    });
    const snapshot = makeSnapshot(r2, { headSha: HEAD, history: [r2, r1, r0] });
    await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD }), snapshot });

    // The card: red, newest round first, then the earlier round and the reply to it.
    const card = byTestId(container, "review-deadlock-callout");
    expect(lines()[0]!.getAttribute("data-severity")).toBe("blocker");
    expect(card.getAttribute("data-severity")).toBe("blocker");
    const lead = byTestId(card, "review-round-lead");
    expect(lead.textContent).toBe(
      "blocker Round 3 · 1 new blocker: src-tauri/src/microphone.rs:52 reply.borrow_mut().take() drops the sender on success",
    );
    expect(findOne(lead, (n) => (n.getAttribute("class") ?? "") === "task-review-severity").getAttribute("data-severity")).toBe("blocker");
    const text = card.textContent ?? "";
    const order = ["Round 3 · 1 new blocker", "Round 2 · 2 warnings, fixed", "Coder on prior findings · Both review findings are fixed"]
      .map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(findAll(card, attr("data-testid", "review-round-earlier")).map((n) => n.textContent))
      .toEqual(["Round 2 · 2 warnings, fixed", "Round 1 · Approved"]);

    // The Review header badge, the pill beside the pull request and the round's status line.
    const badge = findOne(container, (n) => (n.getAttribute("class") ?? "") === "project-chat-section-review-indicator");
    expect(badge.textContent).toBe("1 blocker");
    expect(badge.getAttribute("data-severity")).toBe("blocker");
    expect(byTestId(container, "pr-review-pill").getAttribute("data-severity")).toBe("blocker");
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-tone")).toBe("danger");
    expect(byTestId(container, "review-findings-pill").textContent).toBe("1 blocker");

    // The findings: the open blocker first, then the nit, then what the round before raised and this one did not.
    const items = findAll(container, (n) => (n.getAttribute("class") ?? "") === "task-review-finding-item");
    expect(items.map((n) => `${n.getAttribute("data-severity")}:${n.getAttribute("data-round-status")}`))
      .toEqual(["blocker:new", "nit:new", "warning:fixed", "warning:fixed"]);
    expect(tags()).toEqual(["new this round", "new this round", "fixed", "fixed"]);

    expect(sidebar(snapshot)).toEqual({ label: "Blocker · decide", tone: "failed" });
  });

  it("keeps amber when the worst open finding is a warning", async () => {
    const warning = { severity: "warning" as const, file: "src/retry.ts", line: 8, title: "Missing retry limit on upload", detail: "Requests can loop." };
    const r1 = makeRun({ id: "r1", round: 1, commitSha: "1111111aaaaaaa", verdict: "changes_requested", sentBackAt: "2026-12-08T10:10:00Z", findings: [warning] });
    const r2 = makeRun({ id: "r2", round: 2, commitSha: "2222222bbbbbbb", verdict: "changes_requested", sentBackAt: "2026-12-08T10:40:00Z", findings: [{ ...warning, line: 9 }] });
    const r3 = makeRun({ id: "r3", round: 3, commitSha: HEAD, verdict: "changes_requested", coderReply: "Added a retry limit.", findings: [{ ...warning, line: 11 }] });
    const snapshot = makeSnapshot(r3, { headSha: HEAD, history: [r3, r2, r1] });
    await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD }), snapshot });

    const card = byTestId(container, "review-deadlock-callout");
    expect(card.getAttribute("data-severity")).toBe("warning");
    expect(byTestId(card, "review-round-lead").textContent).toBe("warning Round 3 · 1 warning still open: src/retry.ts:11 Missing retry limit on upload");
    expect(card.textContent).toContain("Round 2 · 1 warning, still open");
    expect(card.textContent).toContain("Round 1 · 1 warning, still open");
    const badge = findOne(container, (n) => (n.getAttribute("class") ?? "") === "project-chat-section-review-indicator");
    expect(badge.getAttribute("data-severity")).toBe("warning");
    expect(byTestId(container, "review-lifecycle-banner").getAttribute("data-tone")).toBe("warn");
    expect(byTestId(container, "review-findings-pill").getAttribute("data-tone")).toBe("warn");
    expect(tags()).toEqual(["still open"]);
    expect(sidebar(snapshot)).toEqual({ label: "Changes requested · decide", tone: "attention" });
  });

  it("compares a round with the one before it, and calls a finding new when unsure", () => {
    const prior = makeRun({ id: "r1", commitSha: "1111111", findings: [
      { severity: "warning", file: "a.ts", line: 3, title: "Timer is never cleared", detail: "" },
      { severity: "blocker", file: "b.ts", title: "Token is logged in plain text", detail: "" },
    ] });
    const run = makeRun({ id: "r2", round: 2, findings: [
      // Same file and line as a prior finding, but a different defect: new.
      { severity: "warning", file: "a.ts", line: 3, title: "Interval leaks on unmount", detail: "" },
      { severity: "blocker", file: "b.ts", line: 9, title: "Token is logged in plain text", detail: "" },
    ] });
    const compared = compareRoundFindings(run, prior);
    expect(compared.current.map((item) => `${item.finding.severity}:${item.status}`)).toEqual(["blocker:open", "warning:new"]);
    expect(compared.fixed.map((finding) => finding.title)).toEqual(["Timer is never cleared"]);
    // The first round has nothing to compare with; a second look at the same commit fixed nothing.
    expect(compareRoundFindings(run, null).current.every((item) => item.status === null)).toBe(true);
    expect(compareRoundFindings({ ...run, commitSha: prior.commitSha }, prior).fixed).toEqual([]);
  });
});

describe("findings that were sent and not worked on", () => {
  const AT = "2026-12-08T10:10:00Z";
  const sent = makeRun({ verdict: "changes_requested", summary: "One crash.", findings: [blocker], sentBackAt: AT, sentBackMessageId: "handoff", sentBackCommit: HEAD });
  const stopped = (cause?: string) => makeSnapshot(sent, { sendBack: { state: "stopped", at: AT, how: "failed", ...(cause ? { cause } : {}) } });
  const dialog = () => findAll(container.ownerDocument.body, (n) => n.getAttribute("role") === "alertdialog")[0];
  const inDialog = (className: string) => findOne(dialog()!, (n) => (n.getAttribute("class") ?? "").split(" ").includes(className));
  const press = async (node: TestNode) => {
    await act(async () => click(node));
    await flush();
  };
  const pr: ProjectChatPullRequest = { number: 18, url: "https://example.test/o/r/pull/18", state: "open", base: "main" };

  it("says the task stopped, in amber with the blocker named, and offers to send the same findings again", async () => {
    const inserted: Array<{ text: string; reviewId?: string }> = [];
    const rail = await mountRail({
      task: makeTask({ pr }), status: makeStatus({ headSha: HEAD, pr }), snapshot: stopped("The plan of this account has ended."),
      onInsertComposerText: (text, reviewId) => inserted.push({ text, ...(reviewId ? { reviewId } : {}) }),
    });
    const line = "Recommended: Send findings again. The task stopped before it worked on the findings: The plan of this account has ended.";
    expect(lines().map((n) => n.textContent)).toEqual([line]);
    expect(lines(byTestId(container, "right-rail-section-review"))).toHaveLength(0);
    // Amber, not the red of findings nobody has sent, and not the grey of "nothing to do".
    expect(lines()[0]!.getAttribute("data-severity")).toBe("warning");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Findings not worked on · 1 blocker open");
    expect(byTestId(container, "review-lifecycle-detail").textContent).toBe("The task stopped before it worked on the findings: The plan of this account has ended.");
    expect(findOne(container, (n) => n.getAttribute("data-stage") === "sent_back_stopped").getAttribute("data-tone")).toBe("warn");
    expect(byTestId(container, "pr-review-pill").getAttribute("data-state")).toBe("unworked");
    expect(byTestId(container, "pr-review-pill").textContent).toContain("Findings not worked on · 1 blocker open");
    // One recommended button, live, with the words of the step. No dead "Sent back ✓" in its place.
    expect(recommended().map((n) => [n.getAttribute("data-testid"), n.textContent, n.disabled]))
      .toEqual([["review-lifecycle-send-back-btn", "Send findings again", false]]);
    expect(findAll(container, (n) => n.getAttribute("data-testid") === "review-lifecycle-sent-back-btn")).toHaveLength(0);
    // Merge PR is still there and is not the highlighted button.
    const merge = byTestId(container, "pr-merge-btn");
    expect(merge.disabled).toBe(false);
    expect(merge.getAttribute("class")).toBe("project-chat-pill-btn");

    // The same review, the same message: the draft carries the review's id, as the first send did.
    click(recommended()[0]!);
    await flush();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.reviewId).toBe("rev-1");
    expect(inserted[0]!.text).toContain("Crash on empty input");

    // Sent again and running: nothing to press. The old reading is for the earlier send and says nothing now.
    const resent = { ...sent, revision: 2, sentBackAt: "2026-12-08T10:30:00Z", sentBackMessageId: "handoff-2" };
    await rail.push(resent);
    await rail.show({ task: makeTask({ pr, running: true }) });
    expect(lines()).toHaveLength(0);
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Sent back to task — working on fixes…");
  });

  it("asks for a review when the task is at rest with no commit and no reply", async () => {
    await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD }), snapshot: makeSnapshot(sent, { sendBack: { state: "idle", at: AT } }) });
    expect(lines()[0]!.textContent).toBe("Recommended: Review updates. The task is no longer working on the findings and made no new commit. Check its reply against the open findings.");
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("No fix committed · 1 blocker open");
    expect(recommended().map((n) => n.textContent)).toEqual(["Review updates"]);
  });

  it("keeps the quiet sent-back state while the Bridge says the task is working on it", async () => {
    await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD }), snapshot: makeSnapshot(sent, { sendBack: { state: "working", at: AT } }) });
    expect(lines()).toHaveLength(0);
    expect(byTestId(container, "review-lifecycle-title").textContent).toBe("Sent back to task");
    expect(byTestId(container, "review-lifecycle-sent-back-btn").disabled).toBe(true);
  });

  it("asks before merging over an open blocker, names it, and goes back by default", async () => {
    let shipped = 0;
    await mountRail({ task: makeTask({ pr }), status: makeStatus({ headSha: HEAD, pr }), snapshot: stopped(), onShip: async () => { shipped += 1; } });
    await press(byTestId(container, "pr-merge-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("A blocker is still open");
    expect(inDialog("meridian-confirm-detail").textContent)
      .toBe("The latest review found a blocker: “Crash on empty input”. It was sent to the task and no fix has been committed. Merging now ships the work as it is.");
    expect(inDialog("meridian-confirm-cancel").textContent).toBe("Go back");
    expect((dialog()!.getAttribute("class") ?? "")).toContain("is-danger");
    await press(inDialog("meridian-confirm-cancel"));
    expect(dialog()).toBeUndefined();
    expect(shipped).toBe(0);
    // Merging stays possible.
    await press(byTestId(container, "pr-merge-btn"));
    expect(inDialog("meridian-confirm-ok").textContent).toBe("Merge anyway");
    await press(inDialog("meridian-confirm-ok"));
    expect(shipped).toBe(1);
  });

  it("asks before Ship & Merge over a blocker that was never sent, and not once the work is approved", async () => {
    let shipped = 0;
    const unsent = makeRun({ verdict: "changes_requested", findings: [blocker, { ...blocker, title: "Second crash" }] });
    const rail = await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD }), snapshot: makeSnapshot(unsent), onShip: async () => { shipped += 1; } });
    expect(byTestId(container, "pr-ship-btn").getAttribute("class")).toBe("project-chat-pill-btn");
    await press(byTestId(container, "pr-ship-btn"));
    expect(inDialog("meridian-confirm-title").textContent).toBe("2 blockers are still open");
    expect(inDialog("meridian-confirm-detail").textContent).toContain("the first: “Crash on empty input”. It has not been sent to the task.");
    expect(inDialog("meridian-confirm-ok").textContent).toBe("Ship & merge anyway");
    await press(inDialog("meridian-confirm-cancel"));
    expect(shipped).toBe(0);

    await rail.show({ task: makeTask({ updatedAt: "2026-12-08T10:20:00Z" }), snapshot: makeSnapshot(makeRun({ id: "rev-2", round: 2 })) });
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["pr-ship-btn"]);
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Ship & Merge"]);
    await press(byTestId(container, "pr-ship-btn"));
    expect(dialog()).toBeUndefined();
    expect(shipped).toBe(1);
  });
});

describe("an approved task whose pull request checks failed", () => {
  const url = "https://example.test/o/r/pull/18";
  const open: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", mergeableHead: HEAD };
  const failed: ProjectChatPullRequest = { ...open, checks: { state: "failed", headSha: HEAD, failed: ["semgrep", "unit tests"] } };
  const STOP = "Checks failed on pull request #18: semgrep, unit tests.";
  const automation = {
    values: { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off" },
    sources: { autoReview: "global", autoSendFindings: "global", autoResolveConflicts: "global", autoMerge: "global", autoStartDrafts: "global", holdUiChanges: "global", holdDeepLane: "global", mergeWithoutChecks: "global" },
  };
  const stoppedTask = (pr: ProjectChatPullRequest) => makeTask({
    pr, latestReview: summaryOf({ headSha: HEAD }), automation, automationPaused: { reason: STOP, at: "2026-12-08T10:20:00Z", by: "automation" },
  } as Partial<chatClient.ChatSessionSummary>);
  const approved = () => makeSnapshot(makeRun());
  const highlighted = () => findAll(container, (n) => n.getAttribute("data-recommended") === "true").map((n) => [n.tagName, n.getAttribute("data-testid"), n.textContent]);
  const optional = (id: string) => findAll(container, (n) => n.getAttribute("data-testid") === id)[0];
  const alerts = () => findAll(container, (n) => n.getAttribute("role") === "alert").map((n) => n.textContent);
  const press = async (node: TestNode) => {
    await act(async () => click(node));
    await flush();
  };
  const CHECKS_LINE = "Recommended: View failed checks. Checks failed on pull request #18: semgrep, unit tests. Open the pull request to see why. Merge once they pass: ask the task for a fix, or run them again on GitHub.";

  it("names the failed checks, points at them on the pull request, and does not recommend the merge", async () => {
    await mountRail({ task: stoppedTask(failed), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved() });
    // The card says what is wrong now, in plain words, and what to press. The stop's own words are a detail.
    expect(cardText("happened")).toBe("The checks “semgrep” and “unit tests” failed on this pull request.");
    expect(cardText("needed")).toBe("Press View failed checks to see why. Then ask the task for a fix, or run them again on GitHub.");
    expect(cardSays()).not.toContain("#18");
    expect(cardDetail()).toContain(`Automation paused itself: ${STOP}`);
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automation paused");
    expect(lines().map((n) => n.textContent)).toEqual([CHECKS_LINE]);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    // The one highlighted control is the card's link to the checks; the link in the section is the same step, plain.
    expect(drawnAsPrimary().map((n) => [n.tagName, n.getAttribute("data-testid"), n.textContent, n.getAttribute("href")]))
      .toEqual([["A", "task-answer-primary", "View failed checks", `${url}/checks`]]);
    expect(highlighted()).toEqual([["A", "pr-checks-link", "View failed checks"]]);
    expect(byTestId(container, "pr-checks-link").getAttribute("class")).toBe("project-chat-pill-btn");
    expect(byTestId(container, "pr-checks-link").getAttribute("href")).toBe(`${url}/checks`);
    // Merging is still the person's to press, as a second choice that says what it comes to, and resuming
    // automation is still theirs to ask for. Each is offered once.
    const merge = byTestId(container, "pr-merge-btn");
    expect([merge.disabled, merge.getAttribute("class"), merge.getAttribute("data-recommended")]).toEqual([false, "project-chat-pill-btn", null]);
    expect([cardChoice("merge_anyway")!.textContent, (cardChoice("merge_anyway")!.parentNode as TestNode).textContent]).toEqual(["Merge anyway", "Merge anywaymerges with the failed check"]);
    expect(cardChoice("resume_automation")).toBeUndefined();
    expect([byTestId(container, "task-automation-resume").disabled, byTestId(container, "task-automation-resume").getAttribute("data-primary")]).toEqual([false, null]);
    expect(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Resume automation")).toHaveLength(1);
    // Nothing on the screen speaks of a conflict.
    expect(container.textContent).not.toMatch(/conflict/i);
  });

  it("on a phone, the bar above the message box names the same step and opens the checks in one tap", () => {
    const facts = (action: "inspect_checks" | "ship_merge", label: string) => ({
      sessionKey: "proj\u0000sess-1", recommendation: { action, label, blocked: false }, section: "pr" as const,
      button: { present: true, disabled: false }, busy: null, resolving: false,
    });
    const row = makeTask({ pr: failed, latestReview: summaryOf({ headSha: HEAD }) });
    expect(phoneNextStep({ row, details: facts("inspect_checks", "View failed checks") }))
      .toMatchObject({ kind: "action", label: "View failed checks", words: "PR #18 · checks failed", section: "pr", disabled: false });
    // Stopped by automation over the same checks: the row and the bar name the checks, as the card does, and the step is still to look.
    expect(phoneNextStep({ row: stoppedTask(failed), details: facts("inspect_checks", "View failed checks") }))
      .toMatchObject({ kind: "action", label: "View failed checks", words: "PR #18 · checks failed" });
    // Before Details has read the task, the bar leads to the Pull Request section, not to a merge.
    expect(phoneNextStep({ row })).toMatchObject({ kind: "details", label: "Open Details", section: "pr" });
  });

  it("lets the phone's bar press the link, as it presses any recommended button", async () => {
    const runRecommendedRef: { current: RunRecommended | null } = { current: null };
    await mountRail({ task: stoppedTask(failed), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved(), runRecommendedRef });
    let opened = 0;
    byTestId(container, "pr-checks-link").addEventListener("click", () => { opened += 1; });
    expect(runRecommendedRef.current?.()).toBe(true);
    expect(opened).toBe(1);
  });

  it("says so in the task's row as well", () => {
    const row = makeTask({ pr: failed, latestReview: summaryOf({ headSha: HEAD }) });
    expect(chatClient.taskStatus(row)).toMatchObject({ kind: "pr", label: "PR #18 · checks failed" });
    expect(chatClient.taskStatus({ ...row, pr: open })).toMatchObject({ kind: "pr", label: "PR #18 · approved" });
  });

  it("drops an old conflict message once GitHub says the pull request is mergeable, and not before", async () => {
    const conflicted: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", conflicted: true, mergeError: "The pull request has merge conflicts with main." };
    const OLD = "Pull request #18 has merge conflicts. Use Resolve conflicts to fix them.";
    // The Bridge marks the pull request before it answers the press, so the next read already has the conflict.
    let current = makeStatus({ headSha: HEAD, pr: open });
    const rail = await mountRail({
      task: makeTask({ pr: open }), status: current, snapshot: approved(),
      onShip: async () => {
        current = makeStatus({ headSha: HEAD, pr: conflicted, conflictingFiles: ["src/cart.ts"] });
        throw new Error(OLD);
      },
    });
    vi.mocked(chatClient.fetchChatStatus).mockImplementation(async () => current);
    expect(lines()[0]!.textContent).toContain("Recommended: Merge PR.");
    // The merge finds a conflict: the answer to the press is shown, and so is the conflict itself.
    await press(byTestId(container, "pr-merge-btn"));
    await rail.show({ task: makeTask({ pr: conflicted }) });
    expect(alerts()).toContain(OLD);
    expect(lines()[0]!.textContent).toContain("Recommended: Resolve conflicts.");
    expect(highlighted()).toEqual([["BUTTON", "pr-resolve-btn", "Resolve conflicts"]]);
    // Read again with nothing changed (GitHub still working out whether it can merge leaves the mark as it is): it stays.
    await rail.show({ task: makeTask({ pr: conflicted }) });
    expect(alerts()).toContain(OLD);
    // Resolved and pushed; the checks of the new commit then fail. The old instruction is gone.
    current = makeStatus({ headSha: HEAD, pr: failed });
    await rail.show({ task: stoppedTask(failed) });
    expect(alerts()).toEqual([]);
    expect(container.textContent).not.toMatch(/conflict/i);
    expect(lines().map((n) => n.textContent)).toEqual([CHECKS_LINE]);
    expect(highlighted()).toEqual([["A", "pr-checks-link", "View failed checks"]]);
  });

  it("keeps a real conflict ahead of the checks", async () => {
    const both: ProjectChatPullRequest = { ...failed, conflicted: true, mergeError: "The pull request has merge conflicts with main." };
    delete both.mergeableHead;
    await mountRail({ task: stoppedTask(both), status: makeStatus({ headSha: HEAD, pr: both, conflictingFiles: ["src/cart.ts"] }), snapshot: approved() });
    expect(lines()[0]!.textContent).toBe("Recommended: Resolve conflicts. This task's changes clash with main, and it cannot merge until that is sorted out.");
    expect(highlighted()).toEqual([["BUTTON", "pr-resolve-btn", "Resolve conflicts"]]);
    expect(alerts().join(" ")).toContain("Pull request #18 has merge conflicts with main.");
    expect(optional("pr-checks-link")).toBeUndefined();
  });

  it("advises the checks over a merge GitHub refused, and still shows the refusal", async () => {
    const refused: ProjectChatPullRequest = { ...failed, mergeError: "Pull request #18 is not mergeable: the base branch policy prohibits the merge." };
    await mountRail({ task: makeTask({ pr: refused }), status: makeStatus({ headSha: HEAD, pr: refused }), snapshot: approved() });
    // The refusal is said in Meridian's words; what GitHub said is beside it.
    expect(alerts()).toHaveLength(1);
    expect(byTestId(container, "pr-merge-refusal").getAttribute("data-kind")).toBe("protected");
    expect(byTestId(container, "pr-merge-refusal-github").textContent).toBe("GitHub said: “Pull request #18 is not mergeable: the base branch policy prohibits the merge.”");
    expect(lines().map((n) => n.textContent)).toEqual([CHECKS_LINE]);
    // A refusal with no failed check known is answered as before: no advice over it.
    const { checks: _checks, ...plain } = refused;
    await mountRail({ task: makeTask({ pr: plain }), status: makeStatus({ headSha: HEAD, pr: plain }), snapshot: approved() });
    expect(lines()).toHaveLength(0);
    expect(byTestId(container, "pr-merge-btn").getAttribute("class")).toBe("project-chat-pill-btn");
  });

  it("explains automatic recovery while checks rerun without treating a passed rollup as proof", async () => {
    const pending: ProjectChatPullRequest = { ...open, checks: { state: "pending", headSha: HEAD, failed: [] } };
    const task = stoppedTask(pending);
    task.automationPaused = { ...task.automationPaused!, cause: { kind: "checks_failed", pr: 18, head: HEAD, failed: ["semgrep", "unit tests"] } };
    const rail = await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: pending }), snapshot: approved() });
    const message = "Automation resumes once Meridian confirms that each failed check has passed.";
    // Nothing is needed: the card and the row say so in plain words, and the row is not in Needs you.
    const plain = "Nothing needed from you. The checks that failed are running again. When they pass, Meridian carries on by itself.";
    expect(chatClient.taskStatus(task)).toMatchObject({ label: "PR #18 · checks running", waitsOn: "checks", automation: "stopped", detail: plain });
    expect(sidebarState(task)).toBe("Working");
    expect(card()!.getAttribute("data-needs-you")).toBe("false");
    expect([cardText("needed"), cardText("happened"), cardText("after")].join(" ")).toBe(plain);
    expect(cardPrimary()).toBeUndefined();
    // How the stop ends, exactly, is a technical detail behind the disclosure.
    expect(cardSays()).not.toContain("confirms");
    expect(cardDetail()).toContain(message);
    // The rollup passes: what the stop was about is over, so it is no longer said as the problem. The step
    // is the merge the review earned, and the old reason is a detail.
    const passed: ProjectChatPullRequest = { ...open, checks: { state: "passed", headSha: HEAD, failed: [] } };
    await rail.show({ task: { ...task, pr: passed }, status: makeStatus({ headSha: HEAD, pr: passed }) });
    expect(card()!.getAttribute("data-step")).toBe("ship_merge");
    expect(cardPrimary()!.textContent).toBe("Merge PR");
    expect(cardSays()).not.toMatch(/failed/i);
    expect(cardDetail()).toContain(`Automation paused itself earlier, for something that has changed since: ${STOP}`);
    expect(cardDetail()).not.toContain(message);
  });

  it("explains conflict recovery on the row and in Details only for the same open PR", async () => {
    const pr = { ...open, conflicted: true };
    const task = stoppedTask(pr);
    task.automationPaused = { ...task.automationPaused!, reason: "Conflicts remain.", cause: { kind: "conflict", pr: 18, head: HEAD } };
    const message = "Automation resumes once GitHub confirms this pull request has no conflicts.";
    expect(chatClient.taskStatus(task)).toMatchObject({ label: "PR #18 · conflict", detail: message });
    // The same pull request no longer conflicts: the stop is about something that is over, and the row says
    // what the task is now, not the old reason.
    expect(chatClient.taskStatus({ ...task, pr: open })).toMatchObject({ label: "PR #18 · approved", automation: "stopped" });
    expect(chatClient.taskStatus({ ...task, pr: open }).detail).not.toMatch(/conflict/i);
    const rail = await mountRail({ task, status: makeStatus({ headSha: HEAD, pr }), snapshot: approved() });
    expect(cardText("happened")).toContain("it still clashes");
    expect(cardPrimary()!.textContent).toBe("Resolve conflicts");
    expect(cardSays()).not.toContain("GitHub confirms");
    expect(cardDetail()).toContain(message);
    const other = { ...open, number: 19 };
    await rail.show({ task: { ...task, pr: other }, status: makeStatus({ headSha: HEAD, pr: other }) });
    expect(cardDetail()).not.toContain(message);
    expect(cardSays()).not.toMatch(/clash|conflict/i);
    expect(chatClient.taskStatus({ ...task, pr: other }).detail).not.toContain(message);
  });

  it("does not promise recovery with only holds enabled, for either cause", async () => {
    const pr: ProjectChatPullRequest = { ...open, checks: { state: "pending", headSha: HEAD, failed: [] } };
    const task = stoppedTask(pr);
    task.automation = { ...task.automation!, values: { autoReview: "off", autoMerge: "off", autoResolveConflicts: "off",
      autoSendFindings: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off" } };
    task.automationPaused = { ...task.automationPaused!, cause: { kind: "checks_failed", pr: 18, head: HEAD, failed: ["unit tests"] } };
    const rail = await mountRail({ task, status: makeStatus({ headSha: HEAD, pr }), snapshot: approved() });
    const message = "Automation is off. Turn on an automatic action to check again.";
    // Nothing is automatic, so the stop holds nothing back: the card and the row say what the task waits
    // for and whose the merge is, and promise nothing of Meridian. Why is behind the disclosure.
    const plain = "Nothing needed from you. Waiting for this pull request's checks. When they pass, the merge is yours to press.";
    expect(chatClient.taskStatus(task).detail).toBe(plain);
    expect([cardText("needed"), cardText("happened"), cardText("after")].join(" ")).toBe(plain);
    expect(cardPrimary()).toBeUndefined();
    expect(cardDetail()).toContain(message);
    // A stop for a conflict the pull request no longer has is over: the same plain answer, and no promise.
    const conflict = { ...task, automationPaused: { ...task.automationPaused, reason: "Conflicts remain.", cause: { kind: "conflict" as const, pr: 18, head: HEAD } } };
    await rail.show({ task: conflict });
    expect(chatClient.taskStatus(conflict).detail).toBe(plain);
    expect(cardSays()).toBe("Waiting for this pull request's checks. Nothing needed from you. When they pass, the merge is yours to press.");
    expect(cardSays()).not.toMatch(/Meridian (merges|carries)/);
  });

  it("recommends the merge again once the checks pass, and says the stop's reason is in the past", async () => {
    const passed: ProjectChatPullRequest = { ...open, checks: { state: "passed", headSha: HEAD, failed: [] } };
    const rail = await mountRail({ task: stoppedTask(failed), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved() });
    expect(highlighted()).toEqual([["A", "pr-checks-link", "View failed checks"]]);
    // Run again and still going: nothing is known to have failed, and nothing is called passed.
    const pending: ProjectChatPullRequest = { ...open, checks: { state: "pending", headSha: HEAD, failed: [] } };
    await rail.show({ task: stoppedTask(pending), status: makeStatus({ headSha: HEAD, pr: pending }) });
    // An older stop, saved without its cause, does not end by itself: resuming is the step, and it is the card's.
    expect(cardText("happened")).toBe("Meridian paused itself earlier, over something that has changed since. Waiting for this pull request's checks.");
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Resume automation"]);
    expect(optional("task-automation-resume")).toBeUndefined();
    await rail.show({ task: stoppedTask(passed), status: makeStatus({ headSha: HEAD, pr: passed }) });
    expect(lines()[0]!.textContent).toContain("Recommended: Merge PR.");
    expect(highlighted()).toEqual([["BUTTON", "pr-merge-btn", "Merge PR"]]);
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Merge PR"]);
    expect(optional("pr-checks-link")).toBeUndefined();
    // Automation stays paused until it is resumed or the merge is pressed. The reason is in the past: it is
    // kept as a detail, and never said as what is wrong.
    expect(cardSays()).not.toMatch(/failed/i);
    expect(cardText("after")).toBe("The pull request is merged into main and the task is finished. Automation carries on from there.");
    expect(cardDetail()).toContain(`Automation paused itself earlier, for something that has changed since: ${STOP}`);
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automation paused");
    expect(byTestId(container, "task-automation-resume").textContent).toBe("Resume automation");
    expect(byTestId(container, "task-automation-resume").getAttribute("data-primary")).toBeNull();
  });

  it("takes checks that were not read, or are of another commit, as unknown: neither failed nor passed", async () => {
    const elsewhere: ProjectChatPullRequest = { ...open, checks: { state: "failed", headSha: "0000000aaaaaaaaa", failed: ["semgrep"] } };
    const rail = await mountRail({ task: stoppedTask(elsewhere), status: makeStatus({ headSha: HEAD, pr: elsewhere }), snapshot: approved() });
    expect(lines()[0]!.textContent).toContain("Recommended: Merge PR.");
    const passedElsewhere: ProjectChatPullRequest = { ...open, checks: { state: "passed", headSha: "0000000aaaaaaaaa", failed: [] } };
    await rail.show({ task: stoppedTask(passedElsewhere), status: makeStatus({ headSha: HEAD, pr: passedElsewhere }) });
    await rail.show({ task: stoppedTask(open), status: makeStatus({ headSha: HEAD, pr: open }) });
    expect(lines()[0]!.textContent).toContain("Recommended: Merge PR.");
    expect(recommendedButtonLabel("inspect_checks", { commits: 1 })).toBe("View failed checks");
    expect(recommendForTask({ commits: 2, pr: failed, headSha: HEAD, review: summaryOf() })?.action).toBe("inspect_checks");
    expect(recommendForTask({ commits: 2, pr: failed, headSha: "1111111bbbbbbbbb", review: summaryOf() })?.action).toBe("ship_merge");
  });
});

describe("Send failed checks to task", () => {
  const url = "https://example.test/o/r/pull/18";
  const open: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", mergeableHead: HEAD };
  /** Semgrep ran to its end and failed this commit; the preview deploy was cancelled. */
  const failed: ProjectChatPullRequest = { ...open, checks: { state: "failed", headSha: HEAD, failed: ["Semgrep", "deploy preview"], fixable: ["Semgrep"] } };
  const SAID = "Checks failed on pull request #18: Semgrep, deploy preview.";
  const SEND_LINE = `Recommended: Send failed checks to task. ${SAID} Send them to the task: it fixes the cause, the checks run again on the new commit, and the fix is reviewed before it merges.`;
  const approved = () => makeSnapshot(makeRun());
  const task = (pr: ProjectChatPullRequest, extra: Partial<chatClient.ChatSessionSummary> = {}) => makeTask({ pr, latestReview: summaryOf({ headSha: HEAD }), ...extra });
  const highlighted = () => findAll(container, (n) => n.getAttribute("data-recommended") === "true").map((n) => [n.tagName, n.getAttribute("data-testid"), n.textContent]);
  const optional = (id: string) => findAll(container, (n) => n.getAttribute("data-testid") === id)[0];
  const alerts = () => findAll(container, (n) => n.getAttribute("role") === "alert").map((n) => n.textContent);
  const press = async (node: TestNode) => {
    await act(async () => click(node));
    await flush();
  };

  it("is the one recommended button for checks that failed the commit the task is on, with the checks still a press away", async () => {
    let sent = 0;
    await mountRail({ task: task(failed), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved(), onSendChecks: async () => { sent += 1; } });
    expect(lines().map((n) => n.textContent)).toEqual([SEND_LINE]);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(highlighted()).toEqual([["BUTTON", "pr-send-checks-btn", "Send failed checks to task"]]);
    // View failed checks stays, as the second choice, and still opens them where they ran.
    const link = byTestId(container, "pr-checks-link");
    expect([link.textContent, link.getAttribute("href"), link.getAttribute("class"), link.getAttribute("data-recommended")])
      .toEqual(["View failed checks", `${url}/checks`, "project-chat-pill-btn", null]);
    // The merge is not the highlighted button, and is still the person's to press.
    const merge = byTestId(container, "pr-merge-btn");
    expect([merge.disabled, merge.getAttribute("class"), merge.getAttribute("data-recommended")]).toEqual([false, "project-chat-pill-btn", null]);
    await press(byTestId(container, "pr-send-checks-btn"));
    expect(sent).toBe(1);
    expect(alerts()).toEqual([]);
  });

  it("is what the phone's bar shows and presses in one tap", async () => {
    const runRecommendedRef: { current: RunRecommended | null } = { current: null };
    let sent = 0;
    const seen: DetailsStepFacts[] = [];
    await mountRail({
      task: task(failed), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved(), runRecommendedRef,
      onSendChecks: async () => { sent += 1; }, onNextStep: (next) => { seen.push(next); },
    });
    const facts = seen.at(-1)!;
    expect(facts).toMatchObject({ recommendation: { action: "send_failed_checks", label: "Send failed checks to task", blocked: false }, section: "pr", button: { present: true, disabled: false } });
    expect(phoneNextStep({ row: task(failed), details: facts }))
      .toMatchObject({ kind: "action", label: "Send failed checks to task", words: "PR #18 · checks failed", section: "pr", disabled: false });
    // Before Details has read the task, the bar leads to the Pull Request section.
    expect(phoneNextStep({ row: task(failed) })).toMatchObject({ kind: "details", label: "Open Details", section: "pr" });
    await act(async () => { expect(runRecommendedRef.current?.()).toBe(true); });
    await flush();
    expect(sent).toBe(1);
  });

  it("shows the Bridge's refusal as it was given, and claims nothing was sent", async () => {
    const REFUSED = "The checks of pull request #18 are running again. Nothing was sent.";
    await mountRail({ task: task(failed), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved(), onSendChecks: async () => { throw new Error(REFUSED); } });
    await press(byTestId(container, "pr-send-checks-btn"));
    expect(alerts()).toEqual([REFUSED]);
    // Still there to press again.
    expect(byTestId(container, "pr-send-checks-btn").disabled).toBe(false);
  });

  it("cannot be pressed while the task is working, and is not offered then", async () => {
    await mountRail({ task: task(failed, { running: true }), status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: approved() });
    expect(lines()).toHaveLength(0);
    expect(optional("pr-send-checks-btn")).toBeUndefined();
  });

  it("is not offered for a check that fails on the base branch too: the section says where it fails and the step is to look", async () => {
    const onBase: ProjectChatPullRequest = { ...failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["Semgrep"] } };
    await mountRail({ task: task(onBase), status: makeStatus({ headSha: HEAD, pr: onBase }), snapshot: approved() });
    expect(lines().map((n) => n.textContent)).toEqual([
      `Recommended: View failed checks. ${SAID} The same failure is on main, so it is not this task's to fix and was not sent to it. Merge anyway, or merge once main is fixed and the checks pass here.`,
    ]);
    expect(highlighted()).toEqual([["A", "pr-checks-link", "View failed checks"]]);
    expect(optional("pr-send-checks-btn")).toBeUndefined();
    expect(byTestId(container, "pr-checks-on-base").textContent).toBe(" Already failing on main: Semgrep.");
    // Merge PR stays, for the person who decides to merge anyway.
    expect(optional("pr-merge-btn")).toBeDefined();
    // Found for another commit, it says nothing about this one.
    const stale: ProjectChatPullRequest = { ...failed, checksOnBase: { headSha: "0000000aaaaaaaaa", base: "main", failed: ["Semgrep"] } };
    expect(recommendForTask({ commits: 2, pr: stale, headSha: HEAD, review: summaryOf() })?.action).toBe("send_failed_checks");
  });

  it("is offered once per commit: sent and not fixed, the step is to look at the checks", async () => {
    const sent: ProjectChatPullRequest = { ...failed, checksSent: [{ headSha: HEAD, at: "2026-12-08T10:20:00Z", failed: ["Semgrep"], by: "person", delivered: true }] };
    await mountRail({ task: task(sent), status: makeStatus({ headSha: HEAD, pr: sent }), snapshot: approved() });
    expect(lines().map((n) => n.textContent)).toEqual([
      `Recommended: View failed checks. ${SAID} They were sent to the task for this commit and it made no new commit. Open the pull request to see why, then tell the task what to do, or run them again on GitHub.`,
    ]);
    expect(highlighted()).toEqual([["A", "pr-checks-link", "View failed checks"]]);
    expect(optional("pr-send-checks-btn")).toBeUndefined();
    // A hand-over for an earlier commit, or one still on its way, does not count for this one.
    for (const checksSent of [
      [{ headSha: "0000000aaaaaaaaa", at: "2026-12-08T10:20:00Z", failed: ["Semgrep"], by: "automation" as const, delivered: true as const }],
      [{ headSha: HEAD, at: "2026-12-08T10:20:00Z", failed: ["Semgrep"], by: "automation" as const }],
    ]) {
      expect(recommendForTask({ commits: 2, pr: { ...failed, checksSent }, headSha: HEAD, review: summaryOf() })?.action).toBe("send_failed_checks");
    }
  });

  it("is not offered for a failure that is not the task's to fix, or not known to be of this commit", async () => {
    const actionOf = (pr: ProjectChatPullRequest, headSha: string | null = HEAD) => recommendForTask({ commits: 2, pr, headSha, review: summaryOf() })?.action;
    // Cancelled, timed out, stale: they stop the merge, and looking is the step.
    expect(actionOf({ ...open, checks: { state: "failed", headSha: HEAD, failed: ["build", "e2e"] } })).toBe("inspect_checks");
    expect(actionOf({ ...open, checks: { state: "failed", headSha: HEAD, failed: ["build"], fixable: [] } })).toBe("inspect_checks");
    // A name in `fixable` that is not among the failed ones is not believed.
    expect(actionOf({ ...open, checks: { state: "failed", headSha: HEAD, failed: ["build"], fixable: ["Semgrep"] } })).toBe("inspect_checks");
    // Still running: the step is to wait for them, and nothing is sent.
    expect(actionOf({ ...open, checks: { state: "pending", headSha: HEAD, failed: [] } })).toBe("wait_for_checks");
    // Passed, none, unread: nothing is known to have failed.
    for (const state of ["passed", "none"] as const) {
      expect(actionOf({ ...open, checks: { state, headSha: HEAD, failed: [], fixable: ["Semgrep"] } })).toBe("ship_merge");
    }
    expect(actionOf(open)).toBe("ship_merge");
    // Checks of another commit say nothing about this one, and an unknown commit is never sent for.
    expect(actionOf(failed, "1111111bbbbbbbbb")).toBe("ship_merge");
    expect(actionOf(failed, null)).toBe("inspect_checks");
    // The row in the list has no commit to compare: it says the checks failed and leads to Details.
    expect(chatClient.taskStatus(task(failed))).toMatchObject({ kind: "pr", label: "PR #18 · checks failed" });
    // Work that is not approved is reviewed first, whatever its checks say.
    expect(recommendForTask({ commits: 2, pr: failed, headSha: HEAD, review: null })?.action).toBe("run_review");
    expect(recommendedButtonLabel("send_failed_checks", { commits: 1 })).toBe("Send failed checks to task");
  });

  it("gives way to a conflict, and goes when the checks pass", async () => {
    const both: ProjectChatPullRequest = { ...failed, conflicted: true, mergeError: "The pull request has merge conflicts with main." };
    delete both.mergeableHead;
    const rail = await mountRail({ task: task(both), status: makeStatus({ headSha: HEAD, pr: both, conflictingFiles: ["src/cart.ts"] }), snapshot: approved() });
    expect(highlighted()).toEqual([["BUTTON", "pr-resolve-btn", "Resolve conflicts"]]);
    expect(optional("pr-send-checks-btn")).toBeUndefined();
    // Passed on the same commit: the advice about the failure is gone and the merge is the step again.
    const passed: ProjectChatPullRequest = { ...open, checks: { state: "passed", headSha: HEAD, failed: [] } };
    await rail.show({ task: task(passed), status: makeStatus({ headSha: HEAD, pr: passed }) });
    expect(lines()[0]!.textContent).toContain("Recommended: Merge PR.");
    expect(highlighted()).toEqual([["BUTTON", "pr-merge-btn", "Merge PR"]]);
    expect(optional("pr-send-checks-btn")).toBeUndefined();
    expect(optional("pr-checks-link")).toBeUndefined();
  });

  it("is still the step over a merge GitHub refused, with the refusal shown", async () => {
    const refused: ProjectChatPullRequest = { ...failed, mergeError: "Pull request #18 is not mergeable: the base branch policy prohibits the merge." };
    await mountRail({ task: task(refused), status: makeStatus({ headSha: HEAD, pr: refused }), snapshot: approved() });
    // The refusal is said in Meridian's words; what GitHub said is beside it.
    expect(alerts()).toHaveLength(1);
    expect(byTestId(container, "pr-merge-refusal").getAttribute("data-kind")).toBe("protected");
    expect(byTestId(container, "pr-merge-refusal-github").textContent).toBe("GitHub said: “Pull request #18 is not mergeable: the base branch policy prohibits the merge.”");
    expect(lines().map((n) => n.textContent)).toEqual([SEND_LINE]);
  });
});

describe("the Pull Request section and the pull request's checks", () => {
  const url = "https://example.test/o/r/pull/18";
  const SHORT = HEAD.slice(0, 7);
  const open: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", mergeableHead: HEAD };
  const failed: ProjectChatPullRequest = { ...open, checks: { state: "failed", headSha: HEAD, failed: ["security mistakes (semgrep)"], fixable: ["security mistakes (semgrep)"] } };
  const running: ProjectChatPullRequest = { ...open, checks: { state: "pending", headSha: HEAD, failed: [] } };
  const passed: ProjectChatPullRequest = { ...open, checks: { state: "passed", headSha: HEAD, failed: [] } };
  const BASE_MODIFIED = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";
  const approved = () => makeSnapshot(makeRun());
  const task = (pr: ProjectChatPullRequest) => makeTask({ pr, latestReview: summaryOf({ headSha: HEAD }) });
  const show = (pr: ProjectChatPullRequest, onShip?: () => Promise<void>) =>
    mountRail({ task: task(pr), status: makeStatus({ headSha: HEAD, pr }), snapshot: approved(), ...(onShip ? { onShip } : {}) });
  const highlighted = () => findAll(container, (n) => n.getAttribute("data-recommended") === "true").map((n) => [n.tagName, n.getAttribute("data-testid"), n.textContent]);
  const optional = (id: string) => findAll(container, (n) => n.getAttribute("data-testid") === id)[0];
  const dialog = () => findAll(container.ownerDocument.body, (n) => n.getAttribute("role") === "alertdialog")[0];
  const answer = async (label: string) => {
    await act(async () => click(findOne(dialog()!, (n) => n.tagName === "BUTTON" && n.textContent === label)));
    await flush();
  };
  const press = async (node: TestNode) => {
    await act(async () => click(node));
    await flush();
  };
  const mergeLook = () => {
    const merge = byTestId(container, "pr-merge-btn");
    return [merge.disabled, merge.getAttribute("class"), merge.getAttribute("data-recommended")];
  };

  it("shows which check failed and on which commit, ahead of the approval, and does not style Merge PR as the step", async () => {
    await show(failed);
    const line = byTestId(container, "pr-checks-line");
    expect([line.textContent, line.getAttribute("data-state")]).toEqual([`Checks failed on commit ${SHORT}: security mistakes (semgrep).`, "failed"]);
    // The badge row leads with the check, in the failure's colour; the approval is still named, without its green.
    const pill = byTestId(container, "pr-checks-pill");
    expect([pill.textContent, pill.getAttribute("data-state"), pill.getAttribute("href")]).toEqual(["Check failed", "failed", `${url}/checks`]);
    const review = byTestId(container, "pr-review-pill");
    expect(review.textContent).toContain("Approved");
    expect(review.getAttribute("data-outranked")).toBe("true");
    const row = byTestId(container, "pr-review-pill").parentNode as TestNode;
    expect(row.children[0]).toBe(pill);
    // Sending the check to the task is the one highlighted step; the merge is there, plain.
    expect(highlighted()).toEqual([["BUTTON", "pr-send-checks-btn", "Send failed checks to task"]]);
    expect(mergeLook()).toEqual([false, "project-chat-pill-btn", null]);
    // And the task's row says the same.
    expect(chatClient.taskStatus(task(failed))).toMatchObject({ kind: "pr", label: "PR #18 · checks failed" });
  });

  it("says once the failed check was sent to the task", async () => {
    const sent: ProjectChatPullRequest = { ...failed, checksSent: [{ headSha: HEAD, at: "2026-12-08T10:30:00Z", failed: ["security mistakes (semgrep)"], by: "person", delivered: true }] };
    await show(sent);
    expect(byTestId(container, "pr-checks-line").textContent).toBe(`Checks failed on commit ${SHORT}: security mistakes (semgrep). They were sent to the task.`);
  });

  it("says checks are still running, advises waiting, and highlights nothing to press", async () => {
    const seen: DetailsStepFacts[] = [];
    await mountRail({ task: task(running), status: makeStatus({ headSha: HEAD, pr: running }), snapshot: approved(), onNextStep: (next) => { seen.push(next); } });
    expect(byTestId(container, "pr-checks-line").textContent).toBe(`Checks are still running on commit ${SHORT}.`);
    expect(byTestId(container, "pr-checks-pill").textContent).toBe("Checks running");
    expect(byTestId(container, "pr-review-pill").getAttribute("data-outranked")).toBe("true");
    expect(lines().map((n) => n.textContent)).toEqual([`Recommended: Wait for the checks. Checks are still running on commit ${SHORT}. Merge when they have passed.`]);
    expect(lines(byTestId(container, "right-rail-section-pr"))).toHaveLength(0);
    expect(highlighted()).toEqual([]);
    expect(mergeLook()).toEqual([false, "project-chat-pill-btn", null]);
    // The row is not "approved" yet, and is not red: nothing is wrong.
    const status = chatClient.taskStatus(task(running));
    expect(status).toMatchObject({ kind: "pr", label: "PR #18 · checks running" });
    expect(chatClient.taskStatusTone(status)).toBe("attention");
    // Nothing is needed from anyone until they finish: the row is in Working, with its own amber words.
    expect(status.waitsOn).toBe("checks");
    expect(sidebarState(task(running))).toBe("Working");
    // On a phone the bar says the same and has no button: there is nothing to press, in Details either.
    expect(phoneNextStep({ row: task(running), details: seen.at(-1)! })).toEqual({ kind: "quiet", words: "PR #18 · checks running", tone: "attention" });
  });

  it("says checks passed and recommends the merge as before", async () => {
    await show(passed);
    expect(byTestId(container, "pr-checks-line").textContent).toBe(`Checks passed on commit ${SHORT}.`);
    expect(optional("pr-checks-pill")).toBeUndefined();
    expect(byTestId(container, "pr-review-pill").getAttribute("data-outranked")).toBeNull();
    expect(highlighted()).toEqual([["BUTTON", "pr-merge-btn", "Merge PR"]]);
    // Nothing is said of checks nobody has read, or of another commit's.
    await show(open);
    expect(optional("pr-checks-line")).toBeUndefined();
    await show({ ...open, checks: { state: "failed", headSha: "f".repeat(40), failed: ["semgrep"] } });
    expect(optional("pr-checks-line")).toBeUndefined();
    expect(optional("pr-checks-pill")).toBeUndefined();
  });

  it("asks before merging over a failed check, names it, and merges only when the person chooses to", async () => {
    let merges = 0;
    await show(failed, async () => { merges += 1; });
    await press(byTestId(container, "pr-merge-btn"));
    expect(dialog()!.textContent).toContain("A check failed");
    expect(dialog()!.textContent).toContain(`Checks failed on commit ${SHORT}: security mistakes (semgrep).`);
    expect(merges).toBe(0);
    await answer("Go back");
    expect(merges).toBe(0);
    expect(dialog()).toBeUndefined();
    await press(byTestId(container, "pr-merge-btn"));
    await answer("Merge anyway");
    expect(merges).toBe(1);
    // The choice travels with the merge, so the Bridge does not hold it back for the same checks.
    expect(vi.mocked(chatClient.shipChatPullRequest).mock.calls.at(-1)).toEqual(["proj", task(failed).id, true]);
  });

  it("while checks are still running, offers to merge when they pass first, and keeps Merge anyway", async () => {
    let merges = 0;
    await show(running, async () => { merges += 1; });
    await press(byTestId(container, "pr-merge-btn"));
    expect(dialog()!.textContent).toContain("Checks are still running");
    expect(dialog()!.textContent).toContain(`commit ${SHORT}`);
    // Three answers, in this order; the recommended one is the dialog's own confirm button, and is focused.
    expect(findAll(dialog()!, (n) => n.tagName === "BUTTON").map((n) => n.textContent)).toEqual(["Go back", "Merge anyway", "Merge when checks pass"]);
    expect(findOne(dialog()!, (n) => n.tagName === "BUTTON" && n.textContent === "Merge when checks pass").getAttribute("class")).toBe("meridian-confirm-ok");
    await answer("Go back");
    expect(merges).toBe(0);
    // Merge when checks pass: one request, without the choice to merge over them. The Bridge remembers it.
    await press(byTestId(container, "pr-merge-btn"));
    await answer("Merge when checks pass");
    expect(merges).toBe(1);
    expect(vi.mocked(chatClient.shipChatPullRequest).mock.calls.at(-1)).toEqual(["proj", task(running).id]);
    await press(byTestId(container, "pr-merge-btn"));
    await answer("Merge anyway");
    expect(merges).toBe(2);
    expect(vi.mocked(chatClient.shipChatPullRequest).mock.calls.at(-1)).toEqual(["proj", task(running).id, true]);
  });

  describe("while a merge the person asked for waits for the checks", () => {
    const waitingTask = (pr: ProjectChatPullRequest) => ({ ...task(pr), mergeWhenChecksPass: { since: "2026-12-08T10:00:00Z", head: HEAD } });
    const showWaiting = (pr: ProjectChatPullRequest, extra: Partial<Parameters<typeof mountRail>[0]> = {}) =>
      mountRail({ task: waitingTask(pr), status: makeStatus({ headSha: HEAD, pr }), snapshot: approved(), ...extra });

    it("says Waiting for checks in the section and on the row, with the approval outranked and nothing to press", async () => {
      const seen: DetailsStepFacts[] = [];
      await showWaiting(running, { onNextStep: (next) => { seen.push(next); } });
      expect(byTestId(container, "pr-checks-pill").textContent).toBe("Waiting for checks");
      expect(byTestId(container, "pr-review-pill").getAttribute("data-outranked")).toBe("true");
      expect(byTestId(container, "pr-merge-waiting").textContent).toContain("Waiting for checks. Meridian merges pull request #18 when they pass; nothing is needed from you.");
      expect(lines().map((n) => n.textContent)).toEqual([
        `Recommended: Wait for the checks. Checks are still running on commit ${SHORT}. Meridian merges it when they pass; nothing is needed from you.`,
      ]);
      expect(highlighted()).toEqual([]);
      const status = chatClient.taskStatus(waitingTask(running));
      expect(status).toMatchObject({ kind: "pr", label: "PR #18 · waiting for checks" });
      expect(chatClient.taskStatusTone(status)).toBe("attention");
      expect(sidebarState(waitingTask(running))).toBe("Working");
      // The phone's bar says the same and has nothing to press, before and after Details has read the task.
      expect(phoneNextStep({ row: waitingTask(running), details: seen.at(-1)! })).toEqual({ kind: "quiet", words: "PR #18 · waiting for checks", tone: "attention" });
      expect(phoneNextStep({ row: waitingTask(running) })).toEqual({ kind: "quiet", words: "PR #18 · waiting for checks", tone: "attention" });
    });

    it("never shows a plain approval before any check has reported", async () => {
      // Approved, and GitHub has said nothing of the checks yet: without the wait this is a green "Approved".
      await showWaiting(open);
      expect(byTestId(container, "pr-checks-pill").textContent).toBe("Waiting for checks");
      expect(byTestId(container, "pr-review-pill").getAttribute("data-outranked")).toBe("true");
      expect(highlighted()).toEqual([]);
      expect(mergeLook()).toEqual([false, "project-chat-pill-btn", null]);
      expect(chatClient.taskStatus(waitingTask(open))).toMatchObject({ kind: "pr", label: "PR #18 · waiting for checks", review: "check" });
      // The same pull request with nothing waiting is the approved one it was.
      expect(chatClient.taskStatus(task(open))).toMatchObject({ label: "PR #18 · approved" });
    });

    it("says waiting even when no review was run or its findings are open: the merge was the person's choice", () => {
      const unreviewed = { ...makeTask({ pr: running, latestReview: null }), mergeWhenChecksPass: { since: "2026-12-08T10:00:00Z", head: HEAD } };
      expect(chatClient.taskStatus(unreviewed)).toMatchObject({ kind: "pr", label: "PR #18 · waiting for checks" });
      expect(recommendForTask({ commits: 2, pr: running, headSha: HEAD, review: null, mergeWaiting: true })?.action).toBe("wait_for_checks");
      // A conflict stands in the way of the merge and keeps its own answer.
      expect(recommendForTask({ commits: 2, pr: { ...running, conflicted: true }, headSha: HEAD, review: summaryOf(), mergeWaiting: true })?.action).toBe("resolve_conflicts");
    });

    it("says a failed check, not waiting, and still offers to send it to the task", async () => {
      await showWaiting(failed);
      expect(byTestId(container, "pr-checks-pill").textContent).toBe("Check failed");
      expect(byTestId(container, "pr-merge-waiting").textContent).toContain("You asked for pull request #18 to be merged. It is merged once the failed checks pass.");
      expect(highlighted()).toEqual([["BUTTON", "pr-send-checks-btn", "Send failed checks to task"]]);
      expect(chatClient.taskStatus(waitingTask(failed))).toMatchObject({ label: "PR #18 · checks failed" });
    });

    it("is cancelled with one press, in the section", async () => {
      let cancelled = 0;
      await showWaiting(running, { onCancelMerge: async () => { cancelled += 1; } });
      const cancel = byTestId(container, "pr-merge-waiting-cancel");
      expect(cancel.textContent).toBe("Cancel");
      await press(cancel);
      expect(dialog()).toBeUndefined();
      expect(cancelled).toBe(1);
      expect(vi.mocked(chatClient.cancelChatMergeWhenChecksPass).mock.calls.at(-1)).toEqual(["proj", waitingTask(running).id]);
    });

    it("asks only about merging over the checks when Merge PR is pressed during the wait", async () => {
      let merges = 0;
      await showWaiting(running, { onShip: async () => { merges += 1; } });
      await press(byTestId(container, "pr-merge-btn"));
      expect(findAll(dialog()!, (n) => n.tagName === "BUTTON").map((n) => n.textContent)).toEqual(["Keep waiting", "Merge anyway"]);
      await answer("Keep waiting");
      expect(merges).toBe(0);
      await press(byTestId(container, "pr-merge-btn"));
      await answer("Merge anyway");
      expect(vi.mocked(chatClient.shipChatPullRequest).mock.calls.at(-1)).toEqual(["proj", waitingTask(running).id, true]);
    });
  });

  it("merges without a question when the checks passed", async () => {
    let merges = 0;
    await show(passed, async () => { merges += 1; });
    await press(byTestId(container, "pr-merge-btn"));
    expect(dialog()).toBeUndefined();
    expect(merges).toBe(1);
    expect(vi.mocked(chatClient.shipChatPullRequest).mock.calls.at(-1)).toEqual(["proj", task(passed).id]);
  });

  it.each([
    ["base_modified", BASE_MODIFIED, "still taking in a change", "Press Merge PR again.", "Base branch was modified. Review and try the merge again."],
    ["checks_failed", 'GraphQL: Required status check "semgrep" is failing. (mergePullRequest)', "a check that main requires failed", "Send the failed checks to the task", 'Required status check "semgrep" is failing.'],
    ["checks_running", 'GraphQL: Required status check "semgrep" is expected. (mergePullRequest)', "has not finished", "when the checks have passed", 'Required status check "semgrep" is expected.'],
    ["protected", "X Pull request #18 is not mergeable: the base branch policy prohibits the merge.", "a rule on main does not allow it yet", "Meridian does not go round a branch rule.", "Pull request #18 is not mergeable: the base branch policy prohibits the merge."],
    ["not_mergeable", "GraphQL: Pull Request is not mergeable (mergePullRequest)", "did not say why", "Open the pull request", "Pull Request is not mergeable"],
  ])("says a refused merge (%s) in Meridian's words with the next step, and keeps GitHub's beside it", async (kind, mergeError, said, next, github) => {
    await show({ ...open, mergeError });
    const refusal = byTestId(container, "pr-merge-refusal");
    expect([refusal.getAttribute("role"), refusal.getAttribute("data-kind")]).toEqual(["alert", kind]);
    expect(refusal.textContent).toContain("Pull request #18 was not merged:");
    expect(refusal.textContent).toContain(said);
    expect(byTestId(container, "pr-merge-refusal-next").textContent).toContain(next);
    const words = byTestId(container, "pr-merge-refusal-github");
    expect([words.textContent, words.getAttribute("title")]).toEqual([`GitHub said: “${github}”`, mergeError]);
    // Never the raw text alone, and never the old bare "Merge failed".
    expect(container.textContent).not.toMatch(/GraphQL|mergePullRequest|Merge failed ·/);
    // Nothing is recommended over a refusal, and the merge button is not dressed as the step.
    expect(highlighted()).toEqual([]);
    expect(mergeLook()).toEqual([false, "project-chat-pill-btn", null]);
  });

  it("does not repeat the Bridge's answer to the press under the refusal it already shows", async () => {
    const refused: ProjectChatPullRequest = { ...open, mergeError: BASE_MODIFIED };
    const SAID = "Pull request #18 was not merged: GitHub was still taking in a change to the branch or to main when the merge was asked for. Nothing is wrong with the pull request. Press Merge PR again.";
    let current = makeStatus({ headSha: HEAD, pr: open });
    const rail = await mountRail({
      task: task(open), status: current, snapshot: approved(),
      onShip: async () => { current = makeStatus({ headSha: HEAD, pr: refused }); throw new Error(SAID); },
    });
    vi.mocked(chatClient.fetchChatStatus).mockImplementation(async () => current);
    await press(byTestId(container, "pr-merge-btn"));
    await rail.show({ task: task(refused) });
    const alerts = findAll(container, (n) => n.getAttribute("role") === "alert");
    expect(alerts.map((n) => n.getAttribute("data-testid"))).toEqual(["pr-merge-refusal"]);
  });

  it("words the task's row as Details does: what to do, or why", () => {
    const rowOf = (mergeError: string, pr: ProjectChatPullRequest = open) => chatClient.taskStatus(task({ ...pr, mergeError }));
    const again = rowOf(BASE_MODIFIED);
    expect(again).toMatchObject({
      kind: "pr", label: "PR #18 · not merged · try again",
      detail: "Pull request #18 was not merged: GitHub was still taking in a change to the branch or to main when the merge was asked for. Nothing is wrong with the pull request. Press Merge PR again.",
    });
    expect(chatClient.taskStatusTone(again)).toBe("attention");
    const rule = rowOf("X Pull request #18 is not mergeable: the base branch policy prohibits the merge.");
    expect(rule.label).toBe("PR #18 · blocked by a branch rule");
    expect(chatClient.taskStatusTone(rule)).toBe("failed");
    expect(rowOf('GraphQL: Required status check "semgrep" is expected. (mergePullRequest)').label).toBe("PR #18 · required check running");
    expect(rowOf("HTTP 502: Bad Gateway").label).toBe("PR #18 · merge refused · see Details");
    // A check known to have failed is the row's word, whatever the refusal said.
    const checks = rowOf(BASE_MODIFIED, failed);
    expect(checks.label).toBe("PR #18 · checks failed");
    expect(checks.detail).toContain(`Checks failed on commit ${SHORT}: security mistakes (semgrep).`);
    for (const status of [again, rule, checks]) expect(status.label).not.toMatch(/merge failed|GraphQL/);
  });
});

describe("a task that waits for a review nobody started", () => {
  const url = "https://example.test/o/r/pull/18";
  const running: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", checks: { state: "pending", headSha: HEAD, failed: [] } };
  const automation = (values: Record<string, string> = {}) => {
    const all = { autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "on", mergeWithoutChecks: "off", ...values };
    return { values: all, sources: Object.fromEntries(Object.keys(all).map((key) => [key, "project"])) };
  };
  const SEND_ONLY = automation({ autoSendFindings: "blockers_and_warnings" });
  const optional = (id: string) => findAll(container, (n) => n.getAttribute("data-testid") === id)[0];
  const badges = () => (byTestId(container, "pr-checks-pill").parentNode as TestNode).children.map((n) => n.textContent);
  const unreviewed = (overrides: Partial<chatClient.ChatSessionSummary> = {}) => makeTask({ pr: running, automation: SEND_ONLY, ...overrides } as never);
  const show = (task: chatClient.ChatSessionSummary, pr: ProjectChatPullRequest | null = running) =>
    mountRail({ task, status: makeStatus({ headSha: HEAD, pr }) });

  it("says Not reviewed beside Checks running, and that the review is the person's to start", async () => {
    const task = unreviewed();
    await show(task);
    // 1. The badge row: the checks, and that nobody has reviewed the work.
    expect(badges().slice(0, 2)).toEqual(["Checks running", "Not reviewed"]);
    expect(byTestId(container, "pr-not-reviewed-pill").getAttribute("data-state")).toBe("unreviewed");
    // 2. The card names the step and its button, and says the step is the person's; the strip says what is automatic.
    expect(cardText("happened")).toBe("This task has finished work that nobody has reviewed yet.");
    expect(cardText("needed")).toBe("Review is manual: press Run Review.");
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Run Review"]);
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automatic: send findings back");
    expect(byTestId(container, "task-automation").getAttribute("data-tone")).toBe("on");
    // The step named is the one the shared rule recommends, and the button it names is on screen.
    expect(lines().map((n) => n.textContent)).toEqual(["Recommended: Run Review. This task has changes that have never been reviewed."]);
    expect(recommended().map((n) => n.textContent)).toEqual(["Run Review"]);
    // 3. The row is where it was, in the words it had.
    expect(sidebarState(task)).toBe("Needs you");
    expect(chatClient.taskStatus(task)).toMatchObject({ kind: "pr", label: "PR #18 · not reviewed" });
  });

  it("does not call the review manual when it is automatic, and still says Not reviewed", async () => {
    await show(unreviewed({ automation: automation({ autoReview: "on", autoSendFindings: "blockers_and_warnings" }) } as never));
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automatic: review, send findings back");
    expect(cardText("needed")).toBe("Press Run Review.");
    expect(badges().slice(0, 2)).toEqual(["Checks running", "Not reviewed"]);
  });

  it("reads Automation off with every setting off, with the badge", async () => {
    await show(unreviewed({ automation: automation() } as never));
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automation off");
    expect(cardText("needed")).toBe("Press Run Review.");
    expect(badges().slice(0, 2)).toEqual(["Checks running", "Not reviewed"]);
  });

  it("claims nothing while the task is working, or while automation is paused", async () => {
    await show(unreviewed({ running: true }));
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automatic: send findings back");
    expect([cardText("needed"), cardText("happened")]).toEqual(["Nothing needed from you.", "The task is working."]);
    expect(drawnAsPrimary()).toEqual([]);
    await act(async () => root?.unmount());
    root = null;
    await show(unreviewed({ automationPaused: { reason: "Paused by you.", at: "2026-12-08T10:06:00Z" } } as never));
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automation paused");
    expect(cardText("happened")).toMatch(/^You paused automation for this task\./);
    expect(cardText("needed")).toBe("Press Run Review.");
    expect(cardDetail()).toContain("Automation is paused for this task: Paused by you.");
    // Resuming is offered once, on the strip, beside the words that say it is paused.
    expect(cardChoice("resume_automation")).toBeUndefined();
    expect(byTestId(container, "task-automation-resume").textContent).toBe("Resume automation");
  });

  it("says Not reviewed without a pull request too, and not once a review exists", async () => {
    await show(unreviewed({ pr: null }), null);
    expect(byTestId(container, "pr-not-reviewed-pill").textContent).toBe("Not reviewed");
    await act(async () => root?.unmount());
    root = null;
    const reviewed = makeTask({ pr: running, automation: SEND_ONLY, latestReview: summaryOf({ headSha: HEAD }) } as never);
    await mountRail({ task: reviewed, status: makeStatus({ headSha: HEAD, pr: running }), snapshot: makeSnapshot(makeRun()) });
    expect(optional("pr-not-reviewed-pill")).toBeUndefined();
    expect(byTestId(container, "pr-review-pill").textContent).toContain("Approved");
  });
});

describe("one plain answer at the top of a task that needs you", () => {
  const url = "https://example.test/o/r/pull/18";
  const OLD = "1111111aaaaaaaaa";
  const open: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", mergeableHead: HEAD };
  const pending: ProjectChatPullRequest = { ...open, checks: { state: "pending", headSha: HEAD, failed: [] } };
  const failed: ProjectChatPullRequest = { ...open, checks: { state: "failed", headSha: HEAD, failed: ["unit tests"] } };
  const STOP = "Checks failed on pull request #18: unit tests.";
  const settings = (values: Record<string, string> = {}) => {
    const all = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off", ...values };
    return { values: all, sources: Object.fromEntries(Object.keys(all).map((key) => [key, "global"])) };
  };
  const OFF = settings({ autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off" });
  /** Automation stopped itself for failed checks at an older commit. */
  const stoppedAtOld = { reason: STOP, at: "2026-12-08T10:20:00Z", by: "automation" as const, cause: { kind: "checks_failed" as const, pr: 18, head: OLD, failed: ["unit tests"] } };
  const optional = (id: string) => findAll(container, (n) => n.getAttribute("data-testid") === id)[0];
  /** Everything Details shows, without what is behind the card's disclosure. */
  const inView = () => (container.textContent ?? "").replace(cardDetail(), "");
  const press = async (node: TestNode) => {
    await act(async () => click(node));
    await flush();
  };
  /** The scene that was reported: a stop about an older commit, checks running on the new one, and a review owed. */
  const reported = () => makeTask({
    commits: 3, pr: pending, automation: settings(), automationPaused: stoppedAtOld, lastTurnAt: "2026-12-08T10:30:00Z",
    latestReview: summaryOf({ id: "rev-2", commitSha: OLD, headSha: HEAD, stale: true }),
  } as Partial<chatClient.ChatSessionSummary>);
  const reportedSnapshot = () => makeSnapshot(makeRun({ id: "rev-2", round: 2, commitSha: OLD }), { headSha: HEAD, stale: true });

  it("says what happened, what is needed and what happens next, for the commit the task is on", async () => {
    const seen: DetailsStepFacts[] = [];
    const rail = await mountRail({ task: reported(), status: makeStatus({ headSha: HEAD, pr: pending }), snapshot: reportedSnapshot(), onNextStep: (next) => { seen.push(next); } });
    // 1. One card, three plain sentences.
    expect(findAll(container, (n) => n.getAttribute("data-testid") === "task-answer")).toHaveLength(1);
    expect(card()!.getAttribute("data-needs-you")).toBe("true");
    expect(cardText("happened")).toBe("The code changed since the last approved review.");
    expect(cardText("needed")).toBe("Press Review updates.");
    expect(cardText("after")).toBe("A reviewer model checks the work as it is now and says what it found. Automation carries on from there.");
    // 2. Exactly one highlighted button, and it is the step. Nothing else recommends anything.
    expect(drawnAsPrimary().map((n) => [n.getAttribute("data-testid"), n.textContent])).toEqual([["task-answer-primary", "Review updates"]]);
    expect(inView()).not.toContain("Recommended:");
    expect(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Resume automation").map((n) => n.getAttribute("data-primary"))).toEqual([null]);
    expect(byTestId(container, "pr-merge-btn").getAttribute("class")).toBe("project-chat-pill-btn");
    // 3. The stop's reason belongs to an older commit: it is not said as the problem, anywhere in view.
    expect(inView()).not.toMatch(/checks failed|unit tests|stopped/i);
    // No commit id in the card's sentences: the commits are named in Git details and behind the disclosure.
    expect(cardSays()).not.toMatch(/\b[0-9a-f]{7,40}\b/);
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automation paused");
    // It is kept, with the commits, behind the disclosure.
    expect(cardDetail()).toContain(`Automation paused itself earlier, for something that has changed since: ${STOP}`);
    expect(cardDetail()).toContain("Automation stopped at commit 1111111.");
    expect(cardDetail()).toContain("The task is on commit abcdef1.");
    // The card's button presses the task's own button for the step: the same call, and nothing else.
    await press(cardPrimary()!);
    expect(rail.pressed()).toEqual(["review"]);
    // 5. The row and the phone's bar name the same step.
    const status = chatClient.taskStatus(reported());
    expect(status.label).toBe("PR #18 · review out of date · re-review");
    expect(status.label).not.toMatch(/stopped|failed/i);
    expect(sidebarState(reported())).toBe("Needs you");
    expect(phoneNextStep({ row: reported(), details: seen.at(-1)! })).toMatchObject({ kind: "action", label: "Review updates", words: status.label });
  });

  it("makes Resume automation the one step when the stop is about an older commit and nothing else can be pressed", async () => {
    const resume = vi.spyOn(chatClient, "setTaskAutomationPaused").mockResolvedValue({ ok: true, overrides: {}, automation: settings(), automationPaused: null } as never);
    const task = makeTask({ commits: 3, pr: pending, automation: settings(), automationPaused: stoppedAtOld, latestReview: summaryOf({ headSha: HEAD }) } as Partial<chatClient.ChatSessionSummary>);
    const seen: DetailsStepFacts[] = [];
    await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: pending }), snapshot: makeSnapshot(makeRun()), onNextStep: (next) => { seen.push(next); } });
    expect(cardText("happened")).toBe("Meridian paused itself earlier, over something that has changed since. Waiting for this pull request's checks.");
    expect(cardText("needed")).toBe("Press Resume automation.");
    expect(cardText("after")).toBe("Meridian looks at the work as it is now, from the start.");
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Resume automation"]);
    // Offered once: the strip under the card does not repeat it.
    expect(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Resume automation")).toHaveLength(1);
    expect(inView()).not.toMatch(/checks failed|unit tests/i);
    // The row and the bar say the same step. Without the stop this task would only be waiting for checks.
    expect(chatClient.taskStatus(task)).toMatchObject({ kind: "waiting", label: "Resume automation", automation: "stopped" });
    expect(sidebarState(task)).toBe("Needs you");
    expect(phoneNextStep({ row: task, details: seen.at(-1)! })).toMatchObject({ kind: "details", label: "Resume automation" });
    await press(cardPrimary()!);
    expect(resume).toHaveBeenCalledWith("proj", "sess-1", false);
  });

  it("says nothing is needed, and what Meridian is doing, when the task only waits", async () => {
    const task = makeTask({
      pr: pending, automation: settings(), automationStatus: { state: "waiting_checks", detail: "its checks are still running" },
      latestReview: summaryOf({ headSha: HEAD }),
    } as Partial<chatClient.ChatSessionSummary>);
    await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: pending }), snapshot: makeSnapshot(makeRun()) });
    expect(card()!.getAttribute("data-needs-you")).toBe("false");
    // The whole path in one line, and nothing after it.
    expect([cardText("needed"), cardText("happened"), cardText("after")]).toEqual([
      "Nothing needed from you.", "Built and approved. Waiting for checks. Then merge.", undefined,
    ]);
    expect(drawnAsPrimary()).toEqual([]);
    expect(optional("task-answer-primary")).toBeUndefined();
    // Merging now is still possible, as a plain second choice that says what it comes to.
    expect((cardChoice("merge_now")!.parentNode as TestNode).textContent).toBe("Merge PRmerges without waiting for the checks");
    expect(sidebarState(task)).toBe("Working");
    expect(phoneNextStep({ row: task })).toMatchObject({ kind: "quiet" });
    // With the merge left to the person, it says whose it is and promises nothing of Meridian.
    await act(async () => root?.unmount());
    root = null;
    await mountRail({ task: { ...task, automation: OFF, automationStatus: undefined } as never, status: makeStatus({ headSha: HEAD, pr: pending }), snapshot: makeSnapshot(makeRun()) });
    expect(cardText("after")).toBe("When they pass, the merge is yours to press.");
  });

  it("says the same path in every section while Meridian has the next step, marks no button, and still lets each be pressed", async () => {
    const findings = [{ severity: "blocker" as const, title: "Totals are wrong", detail: "NaN for an empty cart." }];
    const changes = { verdict: "changes_requested" as const, findingCount: 1, blockerCount: 1 };
    const cases: { name: string; task: Partial<chatClient.ChatSessionSummary>; run: TaskReviewRun | null; path: string; button: string }[] = [
      { name: "in line for a review", task: { automationStatus: { state: "review_queue", ahead: 2 } }, run: null, button: "review-run-btn",
        path: "Built. In line for review, 2 ahead. Then checks, then merge." },
      { name: "sending the findings", task: { latestReview: summaryOf({ headSha: HEAD, ...changes }), automationStatus: { state: "sending" } }, run: makeRun({ verdict: "changes_requested", findings }), button: "review-lifecycle-send-back-btn",
        path: "Built and reviewed. Sending the findings back. Then the fix, then review, then checks, then merge." },
      { name: "opening the pull request", task: { latestReview: summaryOf({ headSha: HEAD }), automationStatus: { state: "opening_pr" } }, run: makeRun(), button: "pr-ship-btn",
        path: "Built and approved. Opening the pull request. Then checks, then merge." },
    ];
    for (const { name, task: over, run, path, button } of cases) {
      const task = makeTask({ commits: 2, pr: null, automation: settings(), ...over } as Partial<chatClient.ChatSessionSummary>);
      const seen: DetailsStepFacts[] = [];
      await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: null }), snapshot: makeSnapshot(run), onNextStep: (next) => { seen.push(next); } });
      expect(cardText("happened"), name).toBe(path);
      expect(cardText("needed"), name).toBe("Nothing needed from you.");
      expect(byTestId(container, "pr-next-step").textContent, name).toBe(path);
      expect(byTestId(container, "review-next-step").textContent, name).toBe(path);
      expect(chatClient.taskStatus(task).detail, name).toBe(path);
      expect(phoneNextStep({ row: task, details: seen.at(-1)! }), name).toMatchObject({ kind: "quiet", detail: path });
      // No button is drawn as the one to press, anywhere in Details.
      expect(drawnAsPrimary(), name).toEqual([]);
      expect(findAll(container, (n) => n.getAttribute("data-recommended") === "true" || n.getAttribute("data-prominence") === "primary").map((n) => n.textContent), name).toEqual([]);
      // The task's own button is there to be pressed all the same.
      expect(byTestId(container, button).getAttribute("disabled"), name).toBeNull();
      expect(optional("task-automation-pause"), name).toBeDefined();
      await act(async () => root?.unmount());
      root = null;
    }
  });

  it("gives a stalled task back with the reason and one button", async () => {
    const reason = "Meridian got no further with starting a review, so the next step is yours.";
    const status = { state: "stalled" as const, brief: "Review did not start", detail: reason };
    const task = makeTask({ commits: 2, pr: null, automation: settings(), automationStatus: status } as Partial<chatClient.ChatSessionSummary>);
    await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: null }), snapshot: makeSnapshot(null) });
    expect(card()!.getAttribute("data-needs-you")).toBe("true");
    expect(cardText("happened")).toContain(reason);
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Run Review"]);
    expect(optional("review-next-step")).toBeUndefined();
    await act(async () => root?.unmount());
    root = null;
    // Nothing of its own to press: Meridian is asked to look again, by the same call as Resume automation.
    const resume = vi.spyOn(chatClient, "setTaskAutomationPaused").mockResolvedValue({ ok: true, overrides: {}, automation: settings(), automationPaused: null } as never);
    const waiting = { ...task, pr: pending, latestReview: summaryOf({ headSha: HEAD }) } as chatClient.ChatSessionSummary;
    await mountRail({ task: waiting, status: makeStatus({ headSha: HEAD, pr: pending }), snapshot: makeSnapshot(makeRun()) });
    expect(cardText("happened")).toBe(reason);
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Resume automation"]);
    await press(cardPrimary()!);
    expect(resume).toHaveBeenCalledWith("proj", "sess-1", false);
  });

  it("shows a real alternative as a plain second choice with its consequence, and asks before it acts", async () => {
    let shipped = 0;
    const task = makeTask({ pr: failed, automation: OFF, latestReview: summaryOf({ headSha: HEAD }) } as Partial<chatClient.ChatSessionSummary>);
    await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: failed }), snapshot: makeSnapshot(makeRun()), onShip: async () => { shipped += 1; } });
    expect(cardText("happened")).toBe("The check “unit tests” failed on this pull request.");
    expect(drawnAsPrimary().map((n) => [n.tagName, n.textContent])).toEqual([["A", "View failed checks"]]);
    const anyway = cardChoice("merge_anyway")!;
    expect(anyway.getAttribute("class")).toBe("project-chat-pill-btn task-answer-alt-btn");
    expect((anyway.parentNode as TestNode).textContent).toBe("Merge anywaymerges with the failed check");
    // It is the Pull Request section's own merge: the same question is asked before anything merges.
    await press(anyway);
    const dialog = findAll(container.ownerDocument.body, (n) => n.getAttribute("role") === "alertdialog")[0];
    expect(dialog).toBeDefined();
    expect(shipped).toBe(0);
  });

  it("never highlights more than the card's own button, whatever the task's state", async () => {
    const states: { name: string; task: chatClient.ChatSessionSummary; status?: ProjectChatStatus; snapshot?: TaskReviewSnapshot; step: string | null }[] = [
      { name: "never reviewed", task: makeTask(), step: "Run Review" },
      { name: "approved", task: makeTask(), snapshot: makeSnapshot(makeRun()), step: "Ship & Merge" },
      { name: "findings", task: makeTask(), snapshot: makeSnapshot(makeRun({ verdict: "changes_requested", findings: [blocker] })), step: "Send findings to task" },
      { name: "conflict", task: makeTask({ pr: { ...open, conflicted: true } }), status: makeStatus({ headSha: HEAD, pr: { ...open, conflicted: true }, conflictingFiles: ["src/a.ts"] }), snapshot: makeSnapshot(makeRun()), step: "Resolve conflicts" },
      { name: "off its branch", task: makeTask({ offBranch: { on: "main" } }), status: makeStatus({ headSha: HEAD, offBranch: { on: "main" } } as never), step: "Return to task branch" },
      { name: "working", task: makeTask({ running: true }), step: null },
      { name: "no work yet", task: makeTask({ commits: 0 }), status: makeStatus({ commits: [] }), step: null },
    ];
    for (const state of states) {
      await mountRail({ task: state.task, ...(state.status ? { status: state.status } : {}), ...(state.snapshot ? { snapshot: state.snapshot } : {}) });
      expect([state.name, drawnAsPrimary().map((n) => n.textContent)]).toEqual([state.name, state.step ? [state.step] : []]);
      expect([state.name, card()!.getAttribute("data-needs-you")]).toEqual([state.name, state.step ? "true" : "false"]);
      expect([state.name, inView().includes("Recommended:")]).toEqual([state.name, false]);
      if (!state.step) expect([state.name, cardText("needed")]).toEqual([state.name, "Nothing needed from you."]);
      await act(async () => root?.unmount());
      root = null;
    }
  });

  it("gives a button the step names no look of its own: only the card's button is styled as the one to press", () => {
    const css = ["./projectChat.css", "./taskReviewPanel.css", "../automation/automation.css", "../theme/glass.css"]
      .map((file) => readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")).join("\n");
    expect(css).not.toMatch(/\[data-recommended[^\]]*\][^{},]*[,{][^}]*(border-color|box-shadow|font-weight)/);
    expect(css).not.toMatch(/data-primary|task-review-decision-btn-primary/);
  });

  it("explains a finished 0-commit reply and offers plain Mark done and Close task actions on the card", async () => {
    const onMarkTaskDone = vi.fn();
    const onCloseTask = vi.fn();
    const replied = makeTask({ commits: 0, lastAssistantMessageId: "a-1", messageCount: 2 });
    const rail = await mountRail({
      task: replied,
      status: makeStatus({ commits: [] }),
      onMarkTaskDone,
      onCloseTask,
    });

    expect(card()!.getAttribute("data-needs-you")).toBe("false");
    expect(drawnAsPrimary()).toEqual([]);
    expect(optional("task-answer-primary")).toBeUndefined();
    expect([cardText("needed"), cardText("happened"), cardText("after")]).toEqual([
      "Nothing needed from you.",
      "Finished without committing code changes.",
      "Mark it done or close it if the task is complete, or reply to continue.",
    ]);
    const markDone = cardChoice("mark_done")!;
    const closeTask = cardChoice("close_task")!;
    expect([markDone.textContent, markDone.getAttribute("class"), markDone.disabled]).toEqual([
      "Mark done", "project-chat-pill-btn task-answer-alt-btn", false,
    ]);
    expect([closeTask.textContent, closeTask.getAttribute("class"), closeTask.disabled]).toEqual([
      "Close task", "project-chat-pill-btn task-answer-alt-btn", false,
    ]);

    await press(markDone);
    expect(onMarkTaskDone).toHaveBeenCalledTimes(1);
    await press(closeTask);
    expect(onCloseTask).toHaveBeenCalledTimes(1);

    // Already marked done: do not offer Mark done again, keep Close task.
    await rail.show({ task: { ...replied, done: true }, status: makeStatus({ commits: [] }) });
    expect(card()!.getAttribute("data-needs-you")).toBe("false");
    expect(cardText("happened")).toBe("Finished without committing code changes.");
    expect(cardText("after")).toBe("This task is marked done. Close it to remove its copy and branch, or reply to continue.");
    expect(cardChoice("mark_done")).toBeUndefined();
    expect(cardChoice("close_task")?.textContent).toBe("Close task");

    // No reply yet: keeps the original copy with no completion actions.
    await rail.show({ task: makeTask({ commits: 0, lastAssistantMessageId: null }), status: makeStatus({ commits: [] }) });
    expect([cardText("needed"), cardText("happened"), cardText("after")]).toEqual([
      "Nothing needed from you.",
      "This task has not committed any work yet.",
      "Tell it what to do in the conversation whenever you like.",
    ]);
    expect(cardChoice("mark_done")).toBeUndefined();
    expect(cardChoice("close_task")).toBeUndefined();

    // Uncommitted edits in copy: says so with Ask the task to finish, and does not offer Mark done / Close task.
    await rail.show({ task: replied, status: makeStatus({ commits: [], uncommitted: [" M notes.md"] }) });
    expect(card()!.getAttribute("data-needs-you")).toBe("true");
    expect(cardText("happened")).toBe("The task has edits it has not committed, and a review only checks committed work.");
    expect(cardPrimary()?.textContent).toBe("Ask the task to finish");
    expect(cardChoice("mark_done")).toBeUndefined();
    expect(cardChoice("close_task")).toBeUndefined();

    // Running turn: stays in working state with no completion actions.
    await rail.show({ task: { ...replied, running: true }, status: makeStatus({ commits: [] }) });
    expect(cardText("happened")).toBe("The task is working.");
    expect(cardChoice("mark_done")).toBeUndefined();
    expect(cardChoice("close_task")).toBeUndefined();

    // Task with commits: normal review recommendation, no Mark done / Close task on the card.
    await rail.show({ task: { ...replied, commits: 2 }, status: makeStatus() });
    expect(card()!.getAttribute("data-needs-you")).toBe("true");
    expect(cardPrimary()?.textContent).toBe("Run Review");
    expect(cardChoice("mark_done")).toBeUndefined();
    expect(cardChoice("close_task")).toBeUndefined();
  });

  it("disables Mark done and Close task on the card while a task action is busy", async () => {
    await mountRail({
      task: makeTask({ commits: 0, lastAssistantMessageId: "a-1", messageCount: 2 }),
      status: makeStatus({ commits: [] }),
      onMarkTaskDone: () => {},
      onCloseTask: () => {},
      taskActionBusy: true,
    });
    expect(cardChoice("mark_done")?.disabled).toBe(true);
    expect(cardChoice("close_task")?.disabled).toBe(true);
  });
});

/*
 * Every way a task can be in "Needs you", by name. Each is mounted as a person meets it: the row in the list
 * and Details open. The test fails when one of them has no card, a card with a sentence missing or with a
 * commit id or the executor's own phrases in it, no button to press, or more than one highlighted button,
 * and when the row and the card name different things. A new way into "Needs you" belongs in this table.
 */
describe("every way a task needs you, as a first-time user meets it", () => {
  const url = "https://example.test/o/r/pull/18";
  const OLD = "1111111aaaaaaaaa";
  const open: ProjectChatPullRequest = { number: 18, url, state: "open", base: "main", mergeableHead: HEAD };
  const pending: ProjectChatPullRequest = { ...open, checks: { state: "pending", headSha: HEAD, failed: [] } };
  const failed: ProjectChatPullRequest = { ...open, checks: { state: "failed", headSha: HEAD, failed: ["unit tests"], fixable: ["unit tests"] } };
  const settings = (values: Record<string, string> = {}) => {
    const all = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off", ...values };
    return { values: all, sources: Object.fromEntries(Object.keys(all).map((key) => [key, "global"])) };
  };
  const ON = settings();
  const at = "2026-12-08T10:20:00Z";
  const stop = (reason: string, cause?: { kind: "checks_failed"; pr: number; head: string; failed: string[] } | { kind: "checks_timeout" | "no_checks"; pr: number; head: string } | { kind: "conflict"; pr: number; head: string }) =>
    ({ reason, at, by: "automation" as const, ...(cause ? { cause } : {}) });
  const approved = summaryOf({ headSha: HEAD });
  const approvedSnapshot = () => makeSnapshot(makeRun());
  const findings = summaryOf({ headSha: HEAD, verdict: "changes_requested", findingCount: 1, blockerCount: 1 });
  const findingsRun = (extra: Partial<TaskReviewRun> = {}) => makeRun({ verdict: "changes_requested", findings: [blocker], ...extra });
  const planStep = (index: number, title: string, status: TaskPlanStep["status"], extra: Partial<TaskPlanStep> = {}): TaskPlanStep => ({ index, title, prompt: "Do it.", status, ...extra } as TaskPlanStep);
  const plan = (state: TaskPlanRun["state"], second: Partial<TaskPlanStep> = {}): TaskPlanRun => ({
    state, currentStepIndex: 1, steps: [planStep(0, "Schema", "done"), planStep(1, "Endpoints", state === "failed" ? "failed" : "pending", second)],
  } as TaskPlanRun);
  const HOLD = { at, step: "checks-changed", reason: "Waiting for your OK", files: 1, output: "pre-push -> scripts/gate.mjs", checks: { files: ["scripts/gate.mjs"], lines: ["pre-push -> scripts/gate.mjs"], stamp: "s1" } };
  /** A task row as the Bridge sends it; the automation settings above are plain strings, as on the wire. */
  const task = (extra: Record<string, unknown>) => makeTask(extra as Partial<chatClient.ChatSessionSummary>);

  /** Three rounds, each sent back, and the third still has a blocker: the rule stops sending and asks. */
  const rounds = [3, 2, 1].map((round) => findingsRun({
    id: `r${round}`, round, commitSha: round === 3 ? HEAD : `${round}`.repeat(7) + "aaaaaaa",
    ...(round < 3 ? { sentBackAt: at, sentBackMessageId: `handoff-${round}` } : { coderReply: "Both findings are fixed and committed." }),
  }));
  const decision = makeSnapshot(rounds[0]!, { history: rounds });

  interface State {
    name: string;
    task: chatClient.ChatSessionSummary;
    status?: ProjectChatStatus;
    snapshot?: TaskReviewSnapshot;
    /** The row's words, and the label of the one highlighted button. */
    row: string;
    press: string;
    /** What is needed is said without the button's name. */
    unnamed?: true;
  }
  const withPr = (pr: ProjectChatPullRequest, extra: Partial<NonNullable<ProjectChatStatus["task"]>> = {}) => makeStatus({ headSha: HEAD, pr, ...extra });
  const STATES: State[] = [
    { name: "not reviewed", task: task({}), row: "Not reviewed · 2 commits", press: "Run Review" },
    { name: "findings to send", task: task({ latestReview: findings }), snapshot: makeSnapshot(findingsRun()), row: "Changes requested", press: "Send findings to task" },
    { name: "findings sent, and the task stopped before working on them",
      task: task({ latestReview: { ...findings, sentBackAt: at, sentBackCommit: HEAD, sendBack: { state: "stopped", at, how: "failed" } } }),
      snapshot: makeSnapshot(findingsRun({ sentBackAt: at, sentBackMessageId: "handoff", sentBackCommit: HEAD }), { sendBack: { state: "stopped", at, how: "failed" } }), row: "Stopped · 1 blocker · send again", press: "Send findings again" },
    { name: "review failed", task: task({ latestReview: summaryOf({ status: "failed", verdict: null }) }),
      snapshot: makeSnapshot(makeRun({ status: "failed", verdict: null, error: "The reviewer stopped before it gave a verdict." })), row: "Review failed", press: "Re-review" },
    { name: "review cancelled", task: task({ latestReview: summaryOf({ status: "canceled", verdict: null }) }),
      snapshot: makeSnapshot(makeRun({ status: "canceled", verdict: null })), row: "Review canceled · retry", press: "Re-review" },
    { name: "decision after the last round", task: task({ latestReview: summaryFromSnapshot(decision) }), snapshot: decision, row: "Blocker · decide", press: "One more targeted fix" },
    { name: "approved and not merged", task: task({ latestReview: approved }), snapshot: approvedSnapshot(), row: "Approved · ready to merge", press: "Ship & Merge" },
    { name: "checks failed on the task", task: task({ pr: failed, latestReview: approved }), status: withPr(failed), snapshot: approvedSnapshot(), row: "PR #18 · checks failed", press: "Send failed checks to task" },
    { name: "checks failed that are not the code's to fix",
      task: task({ pr: { ...failed, checks: { state: "failed", headSha: HEAD, failed: ["deploy preview"], fixable: [] } }, latestReview: approved }),
      status: withPr({ ...failed, checks: { state: "failed", headSha: HEAD, failed: ["deploy preview"], fixable: [] } }), snapshot: approvedSnapshot(), row: "PR #18 · checks failed", press: "View failed checks" },
    { name: "checks failing on the base branch too",
      task: task({ pr: { ...failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["unit tests"] } }, latestReview: approved }),
      status: withPr({ ...failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["unit tests"] } }), snapshot: approvedSnapshot(), row: "PR #18 · checks failed", press: "View failed checks" },
    { name: "checks that failed while the base branch did, and the base branch passes again",
      task: task({ pr: { ...failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["unit tests"], basePassed: true } }, latestReview: approved }),
      status: withPr({ ...failed, checksOnBase: { headSha: HEAD, base: "main", failed: ["unit tests"], basePassed: true } }), snapshot: approvedSnapshot(), row: "PR #18 · checks failed", press: "Merge PR" },
    { name: "checks that never finished",
      task: task({ pr: { ...pending, checks: { ...pending.checks!, overdue: true } }, latestReview: approved }),
      status: withPr({ ...pending, checks: { ...pending.checks!, overdue: true } }), snapshot: approvedSnapshot(), row: "PR #18 · checks still running", press: "View checks" },
    { name: "checks that never finished, where automation stopped waiting",
      task: task({ pr: pending, latestReview: approved, automation: ON, automationPaused: stop("The checks of pull request #18 had not finished after 30 minutes.", { kind: "checks_timeout", pr: 18, head: HEAD }) }),
      status: withPr(pending), snapshot: approvedSnapshot(), row: "Checks did not finish", press: "Resume automation" },
    { name: "no checks ran, where automation would have merged",
      task: task({ pr: open, latestReview: approved, automation: ON, automationPaused: stop("No checks ran on pull request #18, so Meridian did not merge it.", { kind: "no_checks", pr: 18, head: HEAD }) }),
      status: withPr(open), snapshot: approvedSnapshot(), row: "No checks ran", press: "Merge PR" },
    { name: "no checks ran, where a person asked for the merge and nothing is automatic",
      task: task({ pr: open, latestReview: approved, mergeWhenChecksPass: { since: at, head: HEAD }, automation: settings({ autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off" }),
        automationPaused: stop("No checks ran on pull request #18, so Meridian did not merge it.", { kind: "no_checks", pr: 18, head: HEAD }) }),
      status: withPr(open), snapshot: approvedSnapshot(), row: "No checks ran", press: "Merge PR" },
    { name: "a check that failed again after its rerun",
      task: task({ pr: failed, latestReview: approved, automation: settings({ autoSendFindings: "off" }), automationPaused: stop("Checks failed on pull request #18: unit tests.", { kind: "checks_failed", pr: 18, head: HEAD, failed: ["unit tests"] }) }),
      status: withPr(failed), snapshot: approvedSnapshot(), row: "PR #18 · checks failed", press: "Send failed checks to task" },
    { name: "checks that still fail after the task tried twice",
      task: task({ pr: failed, latestReview: approved, automation: ON,
        automationPaused: stop("The check “unit tests” still fails on pull request #18 after the task tried to fix it twice. Let it try again, merge anyway, or leave it?", { kind: "checks_failed", pr: 18, head: HEAD, failed: ["unit tests"] }) }),
      status: withPr(failed), snapshot: approvedSnapshot(), row: "PR #18 · checks failed", press: "Send failed checks to task" },
    { name: "conflict", task: task({ pr: { ...open, conflicted: true }, latestReview: approved }), status: withPr({ ...open, conflicted: true }, { conflictingFiles: ["src/a.ts"] }), snapshot: approvedSnapshot(), row: "PR #18 · conflict", press: "Resolve conflicts" },
    { name: "conflict that automation could not settle",
      task: task({ pr: { ...open, conflicted: true }, latestReview: approved, automation: ON,
        automationPaused: stop("The pull request still conflicts after 2 automatic attempts to resolve it.", { kind: "conflict", pr: 18, head: HEAD }) }),
      status: withPr({ ...open, conflicted: true }, { conflictingFiles: ["src/a.ts"] }), snapshot: approvedSnapshot(), row: "PR #18 · conflict", press: "Resolve conflicts" },
    { name: "conflict left in the task's copy", task: task({ hasLocalConflicts: true }), status: makeStatus({ headSha: HEAD, conflictingFiles: ["src/a.ts"] }), row: "Merge conflict", press: "Ask the task to fix conflicts" },
    { name: "edits the task has not committed", task: task({ hasUncommitted: true }), status: makeStatus({ headSha: HEAD, uncommitted: [" M src/a.ts"] }), row: "Uncommitted edits · ask to finish", press: "Ask the task to finish" },
    { name: "refused merge",
      task: task({ pr: { ...open, mergeError: "Pull request #18 is not mergeable: the base branch policy prohibits the merge." }, latestReview: approved }),
      status: withPr({ ...open, mergeError: "Pull request #18 is not mergeable: the base branch policy prohibits the merge." }), snapshot: approvedSnapshot(), row: "PR #18 · blocked by a branch rule", press: "View PR", unnamed: true },
    { name: "commit needing an OK", task: task({ commitFailure: { at, step: "checks-changed", reason: "Waiting for your OK", files: 1, output: "pre-push -> scripts/gate.mjs", checks: { files: ["scripts/gate.mjs"], lines: ["pre-push -> scripts/gate.mjs"], stamp: "s1" } } } as never),
      status: makeStatus({ headSha: HEAD, commitFailure: { at, step: "checks-changed", reason: "Waiting for your OK", files: 1, output: "pre-push -> scripts/gate.mjs", checks: { files: ["scripts/gate.mjs"], lines: ["pre-push -> scripts/gate.mjs"], stamp: "s1" } } } as never), row: "Needs your OK", press: "Allow and commit" },
    { name: "plan step waiting for an OK to commit", task: task({ commits: 1, plan: plan("failed", { error: "Its changes wait for your OK to commit (see Pull Request).", commitWaiting: true }), commitFailure: HOLD } as never),
      status: makeStatus({ headSha: HEAD, commitFailure: HOLD } as never), row: "Needs your OK", press: "Allow and commit" },
    { name: "commit refused", task: task({ commitFailure: { at, step: "pre-commit", reason: "The commit check refused it.", files: 2 } } as never),
      status: makeStatus({ headSha: HEAD, commitFailure: { at, step: "pre-commit", reason: "The commit check refused it.", files: 2 } } as never), row: "Commit blocked", press: "Send to task" },
    { name: "copy off its branch", task: task({ offBranch: { on: "main" } }), status: makeStatus({ headSha: HEAD, offBranch: { on: "main" } } as never), row: "Copy off its branch", press: "Return to task branch" },
    { name: "plan not started", task: task({ plan: plan("idle") }), row: "Start plan", press: "Start plan" },
    { name: "plan paused", task: task({ plan: plan("paused") }), row: "Plan paused · resume", press: "Resume" },
    { name: "plan step failed", task: task({ plan: plan("failed", { error: "The step's tests failed." }) }), row: "Plan step failed", press: "Retry step" },
    { name: "plan step blocked", task: task({ plan: plan("failed", { blocked: true, error: "It waits for an API key." }) }), row: "Plan step blocked", press: "Retry step" },
    { name: "an agent's question", task: task({ waitingFor: "Which carrier's rates should the estimate use?" }), row: "Waiting for your answer", press: "Reply" },
    { name: "an agent's question before any work", task: task({ commits: 0, waitingFor: "Which carrier's rates should the estimate use?" }), status: makeStatus({ commits: [] }), row: "Waiting for your answer", press: "Reply" },
    { name: "an agent waiting for approval", task: task({ needsAttention: true, running: true }), row: "Needs approval", press: "Answer" },
    { name: "no account left before any work", task: task({ commits: 0, automation: ON, automationPaused: stop("No account is left for this request. Every account that can run this model has reached its limit.") }), status: makeStatus({ commits: [] }), row: "No account left", press: "Open Accounts" },
    { name: "paused by the person", task: task({ automation: ON, automationPaused: { reason: "Paused by you.", at } }), row: "Paused by you", press: "Run Review" },
    { name: "no account left",
      task: task({ latestReview: approved, automation: ON, automationPaused: stop("No account is left for this request. Every account that can run this model has reached its limit.") }),
      snapshot: approvedSnapshot(), row: "No account left", press: "Open Accounts" },
    { name: "the review could not run", task: task({ automation: ON, automationPaused: stop("The review could not run: no account is left for this request.") }), row: "Review could not run", press: "Run Review" },
    { name: "the task answered the findings without a new commit",
      task: task({ latestReview: { ...findings, sentBackAt: at, sentBackCommit: HEAD, repliedAfterSendBack: true, sendBack: { state: "answered", at } }, automation: ON, automationPaused: stop("The task answered the findings without a new commit.") }),
      snapshot: makeSnapshot(findingsRun({ sentBackAt: at, sentBackMessageId: "handoff", sentBackCommit: HEAD }), { sendBack: { state: "answered", at }, repliedAfterSendBack: true } as never), row: "Task replied · no new commit", press: "Review updates" },
    { name: "a stop about an older commit, with a step of the task's own",
      task: task({ commits: 3, pr: pending, automation: ON, lastTurnAt: "2026-12-08T10:30:00Z", latestReview: summaryOf({ commitSha: OLD, headSha: HEAD, stale: true }),
        automationPaused: stop("Checks failed on pull request #18: unit tests.", { kind: "checks_failed", pr: 18, head: OLD, failed: ["unit tests"] }) }),
      status: withPr(pending), snapshot: makeSnapshot(makeRun({ commitSha: OLD }), { headSha: HEAD, stale: true }), row: "PR #18 · review out of date · re-review", press: "Review updates" },
    { name: "a stop about an older commit, with nothing else to press",
      task: task({ commits: 3, pr: pending, automation: ON, latestReview: approved, automationPaused: stop("Checks failed on pull request #18: unit tests.", { kind: "checks_failed", pr: 18, head: OLD, failed: ["unit tests"] }) }),
      status: withPr(pending), snapshot: approvedSnapshot(), row: "Resume automation", press: "Resume automation" },
    { name: "work that could not be read", task: task({ workUnknown: true }), status: makeStatus({ headSha: null } as never), row: "Check task changes", press: "Refresh details" },
  ];

  it("has one card, three plain sentences and exactly one highlighted button in every state", async () => {
    const steps = new Set<string>();
    for (const state of STATES) {
      const where = (what: string) => `${state.name}: ${what}`;
      // The row: in "Needs you", in words that are not the grey of a task with nothing to do.
      const status = chatClient.taskStatus(state.task);
      expect([where("group"), sidebarState(state.task)]).toEqual([where("group"), "Needs you"]);
      expect([where("row"), chatClient.taskStatusText(status, state.task.commits)]).toEqual([where("row"), state.row]);
      expect([where("row colour"), chatClient.taskStatusTone(status) === "rest"]).toEqual([where("row colour"), false]);

      await mountRail({ task: state.task, status: state.status ?? makeStatus({ headSha: HEAD }), ...(state.snapshot ? { snapshot: state.snapshot } : {}) });
      // One card, and it asks for something.
      expect([where("cards"), findAll(container, (n) => n.getAttribute("data-testid") === "task-answer").length]).toEqual([where("cards"), 1]);
      expect([where("needs you"), card()!.getAttribute("data-needs-you")]).toEqual([where("needs you"), "true"]);
      // Three whole sentences, in plain words: no commit id, and none of the executor's own phrases.
      for (const part of ["happened", "needed", "after"] as const) {
        const said = cardText(part) ?? "";
        expect([where(part), /^[A-Z“].{6,}[.?!]$/.test(said)]).toEqual([where(part), true]);
        expect([where(part), /\b[0-9a-f]{7,40}\b|Automation resumes once|confirms that|\bhead\b|\bSHA\b|undefined|null/.test(said)]).toEqual([where(part), false]);
      }
      // Exactly one highlighted button: the card's own, with the step's name, and it can be pressed.
      expect([where("highlighted"), drawnAsPrimary().map((n) => [n.getAttribute("data-testid"), n.textContent])]).toEqual([where("highlighted"), [["task-answer-primary", state.press]]]);
      expect([where("can be pressed"), Boolean(cardPrimary()!.disabled)]).toEqual([where("can be pressed"), false]);
      // What is needed names that button, except where GitHub's own refusal says what to do in its place.
      if (!state.unnamed) expect([where("names its button"), cardText("needed")!.includes(state.press)]).toEqual([where("names its button"), true]);
      // The phone's bar has a button too: never only words.
      const bar = phoneNextStep({ row: state.task });
      expect([where("phone bar"), bar !== null && bar.kind !== "quiet"]).toEqual([where("phone bar"), true]);
      steps.add(card()!.getAttribute("data-step") ?? "");
      await act(async () => root?.unmount());
      root = null;
    }
    // Every kind of step a person can be asked for is in the table above.
    expect([...steps].sort()).toEqual([
      "allow_commit", "answer", "check_work", "commit_refused", "decide", "inspect_checks", "merge_refused", "open_accounts", "plan", "re_review", "reply",
      "resolve_conflicts", "resume_automation", "run_review", "send_failed_checks", "send_findings", "ship_merge", "view_checks",
    ]);
  });
});

describe("a project with no GitHub repository", () => {
  const press = (node: TestNode) => act(async () => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  const approved = () => ({ task: makeTask({ latestReview: summaryFromSnapshot(approvedSnapshot()) }), snapshot: approvedSnapshot(), status: makeStatus({ headSha: HEAD, noRemote: true }) });
  const approvedSnapshot = () => makeSnapshot(makeRun(), { headSha: HEAD } as never);
  const maybe = (id: string) => findAll(container, (n) => n.getAttribute("data-testid") === id)[0];

  it("says so before the press, and links one from the card", async () => {
    const link = vi.spyOn(github, "linkProjectRemote").mockResolvedValue({ ok: true });
    await mountRail(approved());
    expect(cardText("happened")).toBe("This work is ready to ship, but the project is not on GitHub yet, so there is nowhere to open a pull request.");
    expect(cardPrimary()!.textContent).toBe("Connect to GitHub");
    // The buttons that would fail cannot be pressed, and say why.
    for (const id of ["pr-ship-btn", "pr-open-btn"]) {
      expect(byTestId(container, id).disabled).toBe(true);
      expect(byTestId(container, id).getAttribute("title")).toContain("not on GitHub yet");
    }
    await press(cardPrimary()!);
    const form = maybe("connect-github")!;
    expect(form.textContent).toContain("Create a private repository");
    // The card no longer says to press the button the form took the place of.
    expect(maybe("task-answer-needed")).toBeUndefined();
    await press(findOne(form, (n) => n.tagName === "BUTTON" && n.textContent === "Create repository"));
    expect(link).toHaveBeenCalledWith(expect.objectContaining({ mode: "create", visibility: "private" }));
    expect(maybe("connect-github")).toBeUndefined();
  });

  it("keeps the form and says why when it could not be linked", async () => {
    vi.spyOn(github, "linkProjectRemote").mockRejectedValue(new Error("GitHub CLI (gh) was not found on this computer."));
    await mountRail(approved());
    await press(cardPrimary()!);
    await press(findOne(maybe("connect-github")!, (n) => n.tagName === "BUTTON" && n.textContent === "Create repository"));
    expect(maybe("connect-github")!.textContent).toContain("GitHub CLI (gh) was not found on this computer.");
  });

  it("still asks for the review first, and offers the link beside the pull request buttons", async () => {
    await mountRail({ task: makeTask(), status: makeStatus({ headSha: HEAD, noRemote: true }) });
    expect(cardPrimary()!.textContent).toBe("Run Review");
    expect(byTestId(container, "pr-no-remote").textContent).toContain("not on GitHub yet");
    await press(byTestId(container, "pr-connect-btn"));
    expect(maybe("connect-github")).toBeDefined();
  });

  it("leads to Details from the phone's bar", () => {
    const shown = recommendForTask({ commits: 2, pr: null, noRemote: true, lane: "fast" });
    expect(shown).toMatchObject({ action: "ship_merge", blocked: true, label: "Connect to GitHub" });
    expect(phoneNextStep({ row: makeTask(), details: {
      sessionKey: "k", recommendation: { action: "ship_merge", label: shown!.label, blocked: true }, section: "pr", button: { present: false, disabled: false }, busy: null, resolving: false,
    } })).toMatchObject({ kind: "details", label: "Connect to GitHub" });
  });
});

describe("a task no account could serve", () => {
  const press = (node: TestNode) => act(async () => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  const REASON = "No account is left for this request. Claude (work) reached its usage limit. Fix one in Settings → Accounts, or change the model.";
  const stopped = (over: Partial<chatClient.ChatSessionSummary> = {}) => makeTask({
    automation: { values: { autoReview: "on", autoMerge: "on" }, sources: {} }, automationPaused: { reason: REASON, at: "2026-12-08T10:01:00Z", by: "automation" }, ...over,
  } as never);

  it("leads to Settings → Accounts, and trying again asks the task to go on and ends the stop", async () => {
    settings.closeSettings();
    const sent: string[] = [];
    const resumed = vi.spyOn(chatClient, "setTaskAutomationPaused").mockResolvedValue(undefined as never);
    await mountRail({ task: stopped(), status: makeStatus({ headSha: HEAD }), onSendMessage: async (text: string) => { sent.push(text); return null; } });
    expect(cardText("happened")).toBe("No account is left for this request. Claude (work) reached its usage limit.");
    expect(cardPrimary()!.textContent).toBe("Open Accounts");
    await press(cardPrimary()!);
    expect(settings.getSettingsState()).toMatchObject({ open: true, section: "accounts" });
    expect(sent).toEqual([]);
    // The way on is on the card, in plain sight, and only there.
    const again = cardChoice("try_again")!;
    expect(again.textContent).toBe("Try again");
    expect(findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "Resume automation")).toEqual([]);
    await press(again);
    expect(sent).toEqual(["Continue from where you were interrupted."]);
    expect(resumed).toHaveBeenCalledWith(expect.anything(), expect.anything(), false);
    settings.closeSettings();
  });

  it("keeps the stop, and says why, when trying again sent nothing", async () => {
    const resumed = vi.spyOn(chatClient, "setTaskAutomationPaused").mockResolvedValue(undefined as never);
    await mountRail({ task: stopped(), status: makeStatus({ headSha: HEAD }), onSendMessage: async () => "The conversation is not connected." });
    await press(cardChoice("try_again")!);
    expect(resumed).not.toHaveBeenCalled();
    expect(findAll(card()!, (n) => n.getAttribute("role") === "alert")[0]?.textContent).toBe("The conversation is not connected.");
    expect(cardPrimary()!.textContent).toBe("Open Accounts");
  });

  it("is named the same on the phone's bar, and is over once the task has worked since", () => {
    expect(phoneNextStep({ row: stopped() })).toMatchObject({ kind: "details", label: "Open Accounts", section: null });
    expect(taskAnswer(stopped({ lastTurnAt: "2026-12-08T10:30:00Z" })).step).toBe("run_review");
  });
});

describe("a merge left to the person by a setting", () => {
  const DETAIL = "UI files changed, and “Hold UI changes” is on";
  const values = { autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "on", holdDeepLane: "off", mergeWithoutChecks: "off" };
  const sources = Object.fromEntries(Object.keys(values).map((key) => [key, "project"]));
  const heldTask = (where: string, automation: object, setting = "holdUiChanges", detail = DETAIL) => makeTask({
    commits: 2, latestReview: summaryOf({ headSha: HEAD }), automation: { values, sources, ...automation },
    automationStatus: { state: "held", detail: `${detail} ${where}`, setting },
  } as never);
  const ONLY_HERE = { sources: { ...sources, holdUiChanges: "task" }, inherited: { holdUiChanges: "off" } };
  const show = (task: chatClient.ChatSessionSummary) => mountRail({ task, status: makeStatus({ headSha: HEAD }), snapshot: makeSnapshot(makeRun()) });
  const press = (node: TestNode) => act(async () => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });

  it("says it is on for this task only, and puts that one setting back in one press", async () => {
    const change = vi.spyOn(chatClient, "setTaskAutomation").mockResolvedValue({ ok: true, overrides: {}, automation: { values, sources }, automationPaused: null } as never);
    const rail = await show(heldTask("for this task only", ONLY_HERE));
    expect(cardText("happened")).toContain("Meridian left the merge to you: UI files changed, and “Hold UI changes” is on for this task only.");
    // Ship & Merge is still the one highlighted button, and the other one says what it comes to.
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Ship & Merge"]);
    expect(cardChoice("use_project_setting")!.textContent).toBe("Use the project’s setting");
    expect(card()!.textContent).toContain("“Hold UI changes” goes back to off, and Meridian carries on by itself");
    await press(cardChoice("use_project_setting")!);
    // The same call as Use default under Change, for that setting and no other.
    expect(change.mock.calls).toEqual([["proj", "sess-1", { holdUiChanges: null }]]);
    expect(rail.pressed()).toEqual([]);
  });

  it("says why on the card when the setting could not be changed, and keeps the button", async () => {
    vi.spyOn(chatClient, "setTaskAutomation").mockRejectedValue(new Error("The task list could not be saved."));
    await show(heldTask("for this task only", ONLY_HERE));
    await press(cardChoice("use_project_setting")!);
    expect(card()!.textContent).toContain("The task list could not be saved.");
    expect(cardChoice("use_project_setting")).toBeDefined();
  });

  it("offers it for merging switched off on the task, also when nothing else is automatic", async () => {
    const off = { ...values, autoReview: "off", autoSendFindings: "off", autoResolveConflicts: "off", autoMerge: "off" };
    const task = heldTask("for this task only", { values: off, sources: { ...sources, autoMerge: "task" }, inherited: { autoMerge: "on" } }, "autoMerge", "“Merge automatically” is off");
    await show(task);
    expect(cardText("happened")).toContain("Meridian left the merge to you: “Merge automatically” is off for this task only.");
    expect(cardText("needed")).toBe("Press Ship & Merge.");
    expect(cardChoice("use_project_setting")).toBeDefined();
  });

  it.each([
    ["the project's setting", "for this project", {}],
    ["a choice the project makes too", "for this task", { sources: { ...sources, holdUiChanges: "task" }, inherited: { holdUiChanges: "on" } }],
  ])("has no such button for %s", async (_name, where, automation) => {
    await show(heldTask(where, automation));
    expect(cardText("happened")).toContain(`“Hold UI changes” is on ${where}.`);
    expect(cardChoice("use_project_setting")).toBeUndefined();
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Ship & Merge"]);
  });
});

describe("a step that is one message to the task", () => {
  const dirty = () => ({ task: makeTask({ hasUncommitted: true }), status: makeStatus({ headSha: HEAD, uncommitted: [" M src/a.ts"] }) });
  const press = (node = cardPrimary()!) => act(async () => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  /** A send that is answered when the test says so. */
  const held = () => {
    const sent: string[] = [];
    let answer!: (refused: string | null) => void;
    return { sent, answer: (refused: string | null) => act(async () => { answer(refused); }), send: (text: string) => { sent.push(text); return new Promise<string | null>((resolve) => { answer = resolve; }); } };
  };
  const cardError = () => findAll(card()!, (n) => n.getAttribute("role") === "alert")[0]?.textContent;

  it("sends the message in one press, changes the card at once, and waits for the task to be seen working", async () => {
    const wire = held();
    const rail = await mountRail({ ...dirty(), onSendMessage: wire.send });
    expect(cardSays()).toBe("The task has edits it has not committed, and a review only checks committed work. Press Ask the task to finish. "
      + "The task gets a message asking it to finish, then commit or discard its edits. The work can then be reviewed.");
    await press();
    expect(wire.sent).toEqual([ASK_TO_FINISH.message]);
    // The card has changed before the send is answered, and the message box was not visited.
    expect(cardSays()).toBe("Asking the task to finish… Nothing needed from you.");
    expect(cardPrimary()).toBeUndefined();
    expect(rail.pressed()).toEqual([]);
    // Sent, and the row does not say so yet: the button is not offered again in between.
    await wire.answer(null);
    expect(cardPrimary()).toBeUndefined();
    await rail.show({ task: { ...dirty().task, running: true } });
    expect(cardSays()).toContain("The task is working.");
    // The turn is over and edits are still loose: the step is there again, and can be pressed again.
    await rail.show({ task: { ...dirty().task, lastTurnAt: "2026-12-08T11:00:00Z" } });
    expect(cardPrimary()!.textContent).toBe("Ask the task to finish");
    await press();
    expect(wire.sent).toHaveLength(2);
  });

  it("sends once for a double press, also when nothing was drawn between the two", async () => {
    const wire = held();
    const runRef: { current: (() => boolean) | null } = { current: null };
    await mountRail({ ...dirty(), onSendMessage: wire.send, runRecommendedRef: runRef });
    const button = cardPrimary()!;
    await act(async () => {
      button.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
      button.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
      runRef.current!();
    });
    expect(wire.sent).toHaveLength(1);
  });

  it("says why nothing was sent, on the card and to the phone's bar, and can be pressed again", async () => {
    const wire = held();
    const facts: DetailsStepFacts[] = [];
    const rail = await mountRail({ ...dirty(), onSendMessage: wire.send, onNextStep: (next) => { facts.push(next); } });
    expect(facts.at(-1)!.ask).toEqual({ label: "Ask the task to finish" });
    await press();
    expect(facts.at(-1)!.busy).toBe("Asking the task to finish…");
    await wire.answer("This task is closing.");
    expect(cardError()).toBe("This task is closing.");
    expect(facts.at(-1)).toMatchObject({ busy: null, ask: { label: "Ask the task to finish", error: "This task is closing." } });
    expect(cardPrimary()!.disabled).toBe(false);
    // The next press takes the old reason away, and so does the task moving on.
    await press();
    expect(cardError()).toBeUndefined();
    await wire.answer("Couldn’t send the message. Try again.");
    await rail.show({ task: makeTask(), status: makeStatus({ headSha: HEAD }) });
    expect(cardError()).toBeUndefined();
    expect(wire.sent).toHaveLength(2);
  });

  it("presses the same from the phone's bar, for conflicts left in the task's copy too", async () => {
    const wire = held();
    const runRef: { current: (() => boolean) | null } = { current: null };
    await mountRail({ task: makeTask({ hasLocalConflicts: true }), status: makeStatus({ headSha: HEAD, conflictingFiles: ["src/a.ts"] }), onSendMessage: wire.send, runRecommendedRef: runRef });
    let pressed = false;
    await act(async () => { pressed = runRef.current!(); });
    expect(pressed).toBe(true);
    expect(wire.sent).toEqual([ASK_TO_FIX_CONFLICTS.message]);
    expect(cardText("happened")).toBe("Asking the task to fix conflicts…");
  });

  it("offers the button again when nothing is seen to come of a sent message", async () => {
    const rail = await mountRail({ ...dirty() });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await press();
      expect(cardPrimary()).toBeUndefined();
      await act(async () => { await vi.advanceTimersByTimeAsync(ASK_SETTLE_MS); });
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(cardPrimary()!.textContent).toBe("Ask the task to finish");
    expect(rail.pressed()).toEqual([]);
  });

  it("takes the person to the message box for a question, and sends nothing", async () => {
    const wire = held();
    const rail = await mountRail({ task: makeTask({ waitingFor: "Which carrier?" }), onSendMessage: wire.send });
    expect(cardPrimary()!.textContent).toBe("Reply");
    await press();
    expect(rail.pressed()).toEqual(["chat:composer"]);
    expect(wire.sent).toEqual([]);
  });
});

describe("a plan step that waits for the person's OK to commit", () => {
  const at = "2026-12-08T10:20:00Z";
  const hold = { at, step: "checks-changed" as const, reason: "Waiting for your OK", files: 2, output: "pre-push -> scripts/gate.mjs",
    checks: { files: ["scripts/gate.mjs"], lines: ["pre-push -> scripts/gate.mjs"], stamp: "s1" } };
  const planOf = (steps: number, state: TaskPlanRun["state"] = "failed"): TaskPlanRun => ({
    state, currentStepIndex: 1,
    steps: ["Schema", "Endpoints", "Screens", "Docs"].slice(0, steps).map((title, index): TaskPlanStep => ({
      id: `step-${index + 1}`, title, prompt: "Do it.", status: index === 0 ? "done" : index === 1 ? "failed" : "pending",
      ...(index === 1 ? { commitWaiting: true, error: "Its changes wait for your OK to commit (see Pull Request)." } : {}),
    })),
  });
  const waiting = (plan: TaskPlanRun, extra: Partial<chatClient.ChatSessionSummary> = {}) => makeTask({ commits: 1, plan, commitFailure: hold, ...extra });
  const status = () => makeStatus({ headSha: HEAD, commitFailure: hold });
  const click = (node: TestNode) => node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));

  it("says in the card what the OK does, how many steps are left and that nothing merges until then", async () => {
    const rail = await mountRail({ task: waiting(planOf(4)), status: status() });
    expect(cardText("happened")).toBe("Step 2/4 (“Endpoints”) is finished. It changed a script that runs when it commits, so its work has not been committed yet.");
    expect(cardText("after")).toBe("The work is committed and the step is marked done. The next step then starts by itself. 2 steps are left, and nothing merges until they are finished.");
    await rail.show({ task: waiting(planOf(3)) });
    expect(cardText("after")).toContain("1 step is left, and nothing merges until it is finished.");
    await rail.show({ task: waiting(planOf(3, "paused")) });
    expect(cardText("after")).toBe("The work is committed and the step is marked done. You paused this plan, so the next step starts when you press Resume. 1 step is left, and nothing merges until it is finished.");
    await rail.show({ task: waiting(planOf(2)) });
    expect(cardText("after")).toBe("The work is committed and the plan is complete, because this is its last step. It can then be reviewed.");
  });

  it.each(["failed", "paused"] as const)("says the same in Pull Request and Review, in amber, with one button to press (plan %s)", async (state) => {
    await mountRail({ task: waiting(planOf(3, state)), status: status() });
    const sentence = "Step 2/3 (“Endpoints”) is finished and waits for your OK to commit. 1 step is left after it, and nothing merges until that step is finished.";
    expect(byTestId(container, "pr-commit-hold").getAttribute("class")).toContain("project-chat-pr-ask");
    expect(byTestId(container, "pr-commit-hold-plan").textContent).toBe(sentence);
    expect(byTestId(container, "review-plan-incomplete").textContent).toBe(sentence);
    // One card in Pull Request, and none of the buttons a failed or a paused plan has.
    expect(findAll(container, (n) => n.getAttribute("data-testid") === "pr-plan-incomplete")).toHaveLength(0);
    for (const text of ["Retry step", "Mark done", "Skip step", "Resume"]) expect(button(text)).toBeUndefined();
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Allow and commit"]);
    expect(recommended().map((n) => n.getAttribute("data-testid"))).toEqual(["pr-commit-hold-allow"]);
    expect(cardChoice("undo_commit_change")?.textContent).toContain("Ask the task to undo it");
    expect(container.textContent).not.toMatch(/Plan incomplete|step failed|stopped/i);
  });

  it("gives the OK for the files shown, once, from the plan track's button too", async () => {
    const runRecommendedRef: { current: RunRecommended | null } = { current: null };
    let settle!: () => void;
    const allow = vi.spyOn(chatClient, "allowChatChecks").mockImplementation(() => new Promise((resolve) => { settle = () => resolve(undefined as never); }));
    await mountRail({ task: waiting(planOf(3)), status: status(), runRecommendedRef });
    await act(async () => { expect(runRecommendedRef.current!("allow_commit")).toBe(true); });
    // Pressed again while the first is on its way, on the track and on the card.
    await act(async () => { runRecommendedRef.current!("allow_commit"); if (cardPrimary()) click(cardPrimary()!); });
    expect(allow.mock.calls).toEqual([["proj", "sess-1", "s1"]]);
    await act(async () => { settle(); });
  });

  it("never presses another step's button for the plan track", async () => {
    const runRecommendedRef: { current: RunRecommended | null } = { current: null };
    const rail = await mountRail({ task: makeTask(), runRecommendedRef });
    expect(recommended()).toHaveLength(1);
    await act(async () => { expect(runRecommendedRef.current!("allow_commit")).toBe(false); });
    expect(rail.pressed()).toEqual([]);
  });

  it("says why when the commit failed after the OK, and the step is an ordinary failed one again", async () => {
    const reason = { at, step: "pre-commit" as const, reason: "The commit check refused it.", files: 2, output: "lint: 1 error" };
    const plan = planOf(3);
    plan.steps[1] = { ...plan.steps[1]!, commitWaiting: undefined, error: "The project's pre-commit check refused the last commit." };
    await mountRail({ task: waiting(plan, { commitFailure: reason }), status: makeStatus({ headSha: HEAD, commitFailure: reason }) });
    expect(byTestId(container, "pr-commit-blocked").textContent).toContain("lint: 1 error");
    expect(drawnAsPrimary().map((n) => n.textContent)).toEqual(["Send to task"]);
    expect(byTestId(container, "review-plan-incomplete").textContent).toContain("1 step failed");
  });
});

describe("what was really checked, where the merge is decided", () => {
  const pr = (checks?: ProjectChatPullRequest["checks"]): ProjectChatPullRequest => ({ number: 18, url: "https://example.test/o/r/pull/18", state: "open", base: "main", ...(checks ? { checks } : {}) });
  const checks = (state: "none" | "passed" | "pending" | "failed", headSha = HEAD) => ({ state, headSha, failed: state === "failed" ? ["unit tests"] : [] });
  const short = HEAD.slice(0, 7);
  const shots = (names: string[], stale = false) => ({ capture: { commitSha: HEAD, capturedAt: "2026-12-08T10:09:00Z", stale, shots: names.map((caption) => ({ name: `${caption}.png`, caption, bytes: 10 })) } });
  const said = (input: Parameters<typeof mergeFacts>[0]) => Object.fromEntries(mergeFacts(input).map((fact) => [fact.key, [fact.said, fact.tone]]));
  const facts = () => findAll(container, (n) => n.getAttribute("data-testid") === "merge-facts");
  const shown = (testId: string) => findAll(container, (n) => n.getAttribute("data-testid") === testId && !hidden(n));

  it.each([
    ["passed", { pr: pr(checks("passed")) }, `Passed on commit ${short}`, "good"],
    ["failed", { pr: pr(checks("failed")) }, `Failed on commit ${short}`, "bad"],
    ["running", { pr: pr(checks("pending")) }, `Still running on commit ${short}`, "open"],
    ["never ran", { pr: pr(checks("none")) }, `No checks ran on commit ${short}`, "none"],
    ["not started, and still expected", { pr: pr(checks("none")), checksExpected: true }, `No checks have started yet on commit ${short}`, "open"],
    ["of another commit", { pr: pr(checks("passed", "f".repeat(40))) }, `Not known yet for commit ${short}`, "none"],
    ["not read", { pr: pr() }, `Not known yet for commit ${short}`, "none"],
    ["no pull request", { pr: null }, "No checks ran: there is no pull request yet", "none"],
  ] as const)("says what GitHub's checks came to: %s", (_name, input, words, tone) => {
    // An approval beside them changes nothing about what the checks are said to be.
    expect(said({ review: summaryOf(), headSha: HEAD, screenshots: null, ...input }).checks).toEqual([words, tone]);
  });

  it.each([
    [null, "No review has run", "none"],
    [summaryOf(), `Approved commit ${short}`, "good"],
    [summaryOf({ warningCount: 2, findingCount: 2 }), `Approved commit ${short}, with 2 warnings`, "good"],
    [summaryOf({ stale: true }), `Approved commit ${short}. The work has changed since`, "open"],
    [summaryOf({ verdict: "changes_requested", blockerCount: 1, findingCount: 1 }), `Asked for changes to commit ${short}: 1 blocker`, "bad"],
    [summaryOf({ verdict: "comment" }), `Commented on commit ${short} without approving it`, "open"],
    [summaryOf({ status: "running", verdict: null }), `Still reviewing commit ${short}`, "open"],
    [summaryOf({ status: "failed", verdict: null }), `The review of commit ${short} failed`, "bad"],
  ] as const)("says what the reviewer said, and of which commit (%#)", (review, words, tone) => {
    // Checks that passed beside it do not make a review.
    expect(said({ review, pr: pr(checks("passed")), headSha: HEAD, screenshots: null }).review).toEqual([words, tone]);
  });

  it("says which screenshots exist, and never in green", () => {
    const of = (screenshots: Parameters<typeof mergeFacts>[0]["screenshots"]) => said({ review: null, pr: null, screenshots }).screenshots;
    expect(of(null)).toEqual(["Not read yet", "none"]);
    expect(of({ capture: null })).toEqual(["None", "none"]);
    expect(of(shots(["Pickup button"]))).toEqual([`1 of commit ${short}: Pickup button`, "none"]);
    expect(of(shots(["A", "B", "C"], true))).toEqual([`3 of older commit ${short}: A, B and 1 more`, "none"]);
  });

  it("shows them on the card that merges, once, with one merge button in Details", async () => {
    await mountRail({ task: makeTask({ pr: pr(checks("none")) }), status: makeStatus({ headSha: HEAD, pr: pr(checks("none")) }), snapshot: makeSnapshot(makeRun()) });
    expect(cardPrimary()!.textContent).toBe("Merge PR");
    expect(facts()).toHaveLength(1);
    expect(facts()[0]!.textContent).toContain(`No checks ran on commit ${short}`);
    expect(findAll(byTestId(container, "task-answer"), (n) => n === facts()[0])).toHaveLength(1);
    expect(byTestId(container, "merge-fact-checks").getAttribute("data-tone")).toBe("none");
    expect(shown("pr-merge-btn")).toEqual([]);
  });

  it("shows them beside the section's own merge button when the card asks for something else", async () => {
    await mountRail({ task: makeTask() });
    expect(cardPrimary()!.textContent).toBe("Run Review");
    expect(shown("review-run-btn")).toEqual([]);
    expect(shown("pr-ship-btn")).toHaveLength(1);
    expect(facts()).toHaveLength(1);
    expect(findAll(byTestId(container, "right-rail-section-pr"), (n) => n === facts()[0])).toHaveLength(1);
  });

  it("gives a completed review no label that reads as a test result", async () => {
    await mountRail({ task: makeTask(), snapshot: makeSnapshot(makeRun()) });
    const pill = byTestId(container, "review-integrity-pill");
    expect(pill.textContent).toBe("No weakened tests seen");
    expect(pill.getAttribute("data-tone")).toBe("none");
    expect(pill.getAttribute("title")).toContain("does not say that any test ran");
  });

  it("gives the phone's bar the same facts on one line when it offers the merge", async () => {
    const seen: DetailsStepFacts[] = [];
    const task = makeTask({ pr: pr(checks("none")), latestReview: summaryOf({ headSha: HEAD }) });
    await mountRail({ task, status: makeStatus({ headSha: HEAD, pr: pr(checks("none")) }), snapshot: makeSnapshot(makeRun()), onNextStep: (next) => { seen.push(next); } });
    expect(phoneNextStep({ row: task, details: seen.at(-1)! })).toMatchObject({ kind: "action", label: "Merge PR", detail: `Approved ${short} · No checks ran · No screenshots` });
  });
});

describe("TaskAnswerCard shows the actual person-pause reason", () => {
  const at = "2026-12-08T10:06:00Z";
  const ALL_ON = {
    values: {
      autoReview: "on", autoSendFindings: "blockers", autoResolveConflicts: "on", autoMerge: "on",
      autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off",
    },
    sources: {
      autoReview: "global", autoSendFindings: "global", autoResolveConflicts: "global", autoMerge: "global",
      autoStartDrafts: "global", holdUiChanges: "global", holdDeepLane: "global", mergeWithoutChecks: "project",
    },
  };
  const HOLD = {
    at, step: "checks-changed", reason: "Waiting for your OK", files: 1, output: "pre-push -> scripts/gate.mjs",
    checks: { files: ["scripts/gate.mjs"], lines: ["pre-push -> scripts/gate.mjs"], stamp: "a".repeat(64) },
  };
  const pendingPr: ProjectChatPullRequest = {
    number: 18, url: "https://example.test/o/r/pull/18", state: "open", base: "main", mergeableHead: HEAD,
    checks: { state: "pending", headSha: HEAD, failed: [] },
  };

  it("leads with 'You stopped the task, so automation is paused.' for Allow and commit and when nothing is pressable", async () => {
    const withHold = makeTask({
      automation: ALL_ON,
      automationPaused: { reason: "You stopped the task.", at },
      commitFailure: HOLD,
    } as never);
    await mountRail({ task: withHold, status: makeStatus({ headSha: HEAD, commitFailure: HOLD } as never) });
    expect(cardText("happened")).toBe(
      "You stopped the task, so automation is paused. The task changed a script that runs when it commits, so its work has not been committed yet.",
    );
    expect(cardPrimary()!.textContent).toBe("Allow and commit");
    expect(cardDetail()).toContain("Automation is paused for this task: You stopped the task.");
    expect(cardDetail()).not.toContain("You paused automation for this task: You stopped the task.");
    expect(byTestId(container, "task-automation-line").textContent).toBe("Automation paused");

    await act(async () => root?.unmount());
    root = null;
    const waitingChecks = makeTask({
      automation: ALL_ON,
      automationPaused: { reason: "You stopped the task.", at },
      pr: pendingPr,
      latestReview: summaryOf({ headSha: HEAD }),
    } as never);
    await mountRail({ task: waitingChecks, status: makeStatus({ headSha: HEAD, pr: pendingPr }), snapshot: makeSnapshot(makeRun()) });
    expect(cardText("needed")).toBe("Nothing needed from you.");
    expect(cardText("happened")).toBe("You stopped the task, so automation is paused. Waiting for this pull request's checks.");
    expect(cardDetail()).toContain("Automation is paused for this task: You stopped the task.");
    expect(cardDetail()).not.toContain("You paused automation for this task: You stopped the task.");
    expect(chatClient.taskStatusText(chatClient.taskStatus(waitingChecks), waitingChecks.commits)).toBe("Paused: you stopped the task");
  });

  it("shows a custom person-pause reason directly in the card headline", async () => {
    const custom = makeTask({
      automation: ALL_ON,
      automationPaused: { reason: "Waiting on design feedback.", at },
    } as never);
    await mountRail({ task: custom, status: makeStatus({ headSha: HEAD }) });
    expect(cardText("happened")).toBe(
      "Automation is paused for this task: Waiting on design feedback. This task has finished work that nobody has reviewed yet.",
    );
    expect(cardPrimary()!.textContent).toBe("Run Review");
    expect(cardDetail()).toContain("Automation is paused for this task: Waiting on design feedback.");
    expect(chatClient.taskStatusText(chatClient.taskStatus(custom), custom.commits)).toBe("Paused: waiting on design feedback");
  });
});
