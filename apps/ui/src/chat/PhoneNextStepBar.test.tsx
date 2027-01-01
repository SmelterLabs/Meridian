import { act, type MutableRefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatStatus } from "../../../../shared/contracts/project-chat";
import type { ReviewSettings, TaskReviewRun, TaskReviewSnapshot, TaskReviewSummary } from "../../../../shared/contracts/review";
import * as httpTransport from "../transport/http";
import * as previewTransport from "../transport/preview";
import * as reviewTransport from "../transport/review";
import * as chatClient from "./chatClient";
import type { ChatSessionSummary } from "./chatClient";
import type { DetailsArrival } from "./DetailsRail";
import { PhoneNextStepBar } from "./PhoneNextStepBar";
import { phoneNextStep, type DetailsStepFacts, type PhoneNextStep } from "./phoneNextStep";
import { PhonePaneBar } from "./PhonePaneBar";
import { TaskDetailsDrawer } from "./ProjectChat";
import { RIGHT_PANEL_SECTIONS_KEY } from "./RightRailSections";
import { TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

const HEAD = "a".repeat(40);
const REVIEWER = "codex:gpt-6.2-sol";
const PR = { number: 12, url: "https://example.com/demo/pull/12", state: "open" as const, base: "main" };

function makeTask(extra: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id: "sess-1", title: "Add export", model: "claude:claude-opus-5-5", provider: "claude", kind: "task",
    branch: "task/add-export", folder: "/work/tasks/demo/add-export", running: false, commits: 2, pr: null, landed: false,
    lastCommitModel: "claude:claude-opus-5-5", latestReview: null,
    createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:05:00Z",
    ...extra,
  };
}

function makeStatus(task: Partial<NonNullable<ProjectChatStatus["task"]>> = {}): ProjectChatStatus {
  return {
    project: { key: "demo", folder: "/work/demo", branch: "main", uncommitted: [], uncommittedCount: 0, leftBehind: [] },
    task: {
      id: "sess-1", title: "Add export", branch: "task/add-export", folder: "/work/tasks/demo/add-export", landed: false,
      pr: null, headSha: HEAD, behindCount: 0,
      commits: [{ sha: "abc1234", subject: "Add export" }, { sha: "def5678", subject: "Wire export button" }],
      changedFiles: [{ status: "M", path: "src/export.ts" }], uncommitted: [],
      ...task,
    },
  };
}

function run(extra: Partial<TaskReviewRun> = {}): TaskReviewRun {
  return {
    id: "review-1", revision: 1, round: 1, commitSha: HEAD, model: REVIEWER, authorModel: "claude:claude-opus-5-5",
    status: "completed", verdict: "approve", summary: "The export works.", riskLevel: "low", lane: "standard", effort: "standard",
    findings: [], screenshots: [], messages: [], startedAt: "2026-12-08T10:08:00Z", finishedAt: "2026-12-08T10:10:00Z", error: null,
    ...extra,
  } as TaskReviewRun;
}

function summaryOf(of: TaskReviewRun): TaskReviewSummary {
  const count = (severity: string) => of.findings.filter((finding) => finding.severity === severity).length;
  return {
    id: of.id, revision: of.revision, commitSha: of.commitSha, headSha: HEAD, model: of.model, status: of.status, verdict: of.verdict,
    findingCount: of.findings.length, blockerCount: count("blocker"), warningCount: count("warning"), nitCount: count("nit"),
    round: of.round, stale: false, finishedAt: of.finishedAt,
  } as TaskReviewSummary;
}

function snapshotOf(latest: TaskReviewRun | null): TaskReviewSnapshot {
  return {
    latest, history: latest ? [latest] : [], suggestedModel: REVIEWER, authorModel: "claude:claude-opus-5-5",
    headSha: HEAD, uiFilesTouched: false, stale: false, lane: "standard", suggestedLane: "standard",
  } as TaskReviewSnapshot;
}

const SETTINGS: ReviewSettings = { rankedModels: [REVIEWER], excludeAuthorProvider: true, verifyUiByDefault: false, instructions: "" };
const BLOCKERS = run({
  verdict: "changes_requested", summary: "Two things are wrong.",
  findings: [
    { severity: "blocker", file: "src/export.ts", line: 4, title: "The export drops the header row", detail: "Write the header first." },
    { severity: "blocker", file: "src/export.ts", line: 9, title: "Dates are written in local time", detail: "Use UTC." },
  ],
} as Partial<TaskReviewRun>);

let container: TestNode;
let root: Root | null = null;
let storage: Map<string, string>;

const byTestId = (id: string) => findOne(container, (node) => node.getAttribute("data-testid") === id);
const maybe = (id: string) => findOptional(container, (node) => node.getAttribute("data-testid") === id);
const flush = async (ticks = 10) => { for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); }); };
const click = (node: TestNode) => act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
const section = (id: string) => byTestId(`right-rail-section-${id}`);
const folded = (id: string) => section(id).getAttribute("data-collapsed") === "true";
const sectionOrder = () => findAll(container, (node) => node.getAttribute("class") === "right-rail-section").map((node) => node.getAttribute("data-section-id"));
const savedFold = () => (JSON.parse(storage.get(RIGHT_PANEL_SECTIONS_KEY) ?? "{}") as { collapsed?: Record<string, boolean> }).collapsed ?? {};

beforeEach(() => {
  storage = new Map();
  ({ container } = installTestDom(storage));
  vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue({ state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" });
  vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(SETTINGS);
  // The review stream stays open and silent.
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), {
    status: 200, headers: { "content-type": "application/x-ndjson" },
  }));
});

afterEach(async () => {
  if (root) { act(() => root?.unmount()); root = null; }
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface DrawerOptions {
  phone?: boolean;
  arrival?: DetailsArrival | null;
  onNextStep?: (facts: DetailsStepFacts) => void;
  runRef?: MutableRefObject<(() => boolean) | null>;
  onInsert?: (text: string, reviewId?: string) => void;
}

async function drawer(task: ChatSessionSummary, status: ProjectChatStatus, latest: TaskReviewRun | null, options: DrawerOptions = {}) {
  vi.spyOn(chatClient, "fetchChatStatus").mockResolvedValue(status);
  vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snapshotOf(latest));
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(
    <TaskDetailsDrawer
      project={{ key: "demo", name: "Demo", folder: "/work/demo" }}
      sessionId="sess-1" task={task} models={[{ id: REVIEWER, label: "Codex · GPT-6.2 Sol" }]}
      signalKey={`${task.commits}:${task.pr?.conflicted ? 1 : 0}`} onClose={() => {}}
      phone={options.phone ?? false}
      arrival={options.arrival ?? null}
      onNextStep={options.onNextStep}
      runRecommendedRef={options.runRef}
      onInsertComposerText={options.onInsert ?? (() => {})}
    />,
  ));
  await flush();
}

const approvedTask = () => makeTask({ latestReview: summaryOf(run()) });

describe("the section with the recommended button is open", () => {
  for (const phone of [false, true]) {
    const where = phone ? "on a phone" : "on a desktop";

    it(`an approval opens Pull Request over a saved fold, and the saved fold survives (${where})`, async () => {
      storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { pr: true }, weights: {} }));
      await drawer(approvedTask(), makeStatus(), run(), { phone });
      expect(folded("pr")).toBe(false);
      expect(section("pr").getAttribute("data-recommended-section")).toBe("true");
      expect(byTestId("pr-ship-btn").getAttribute("data-recommended")).toBe("true");
      // The step is said once, on the card above the sections, and its own button is in the open section.
      expect(findAll(container, (node) => node.getAttribute("data-testid") === "task-answer")).toHaveLength(1);
      expect(byTestId("task-answer-primary").textContent).toBe("Ship & Merge");
      expect(findOptional(section("pr"), (node) => node.getAttribute("data-testid") === "task-answer")).toBeUndefined();
      expect(savedFold()).toEqual({ pr: true });
    });

    it(`findings open Review, and a conflict opens Pull Request (${where})`, async () => {
      storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { pr: true, review: true }, weights: {} }));
      await drawer(makeTask({ latestReview: summaryOf(BLOCKERS) }), makeStatus(), BLOCKERS, { phone });
      expect(folded("review")).toBe(false);
      expect(folded("pr")).toBe(true);
      expect(byTestId("review-lifecycle-send-back-btn").getAttribute("data-recommended")).toBe("true");

      const conflicted = makeTask({ latestReview: summaryOf(run()), pr: { ...PR, conflicted: true } });
      await drawer(conflicted, makeStatus({ pr: { ...PR, conflicted: true } }), run(), { phone });
      expect(folded("pr")).toBe(false);
      expect(byTestId("pr-resolve-btn").getAttribute("data-recommended")).toBe("true");
      // The saved fold applies again to the section the recommendation left.
      expect(folded("review")).toBe(true);
      expect(savedFold()).toEqual({ pr: true, review: true });
    });

    it(`unreviewed work opens Review for Run Review (${where})`, async () => {
      storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { review: true }, weights: {} }));
      await drawer(makeTask(), makeStatus(), null, { phone });
      expect(folded("review")).toBe(false);
      expect(byTestId("review-run-btn").getAttribute("data-recommended")).toBe("true");
      expect(savedFold()).toEqual({ review: true });
    });

    it(`a fold by hand is kept until the recommendation changes (${where})`, async () => {
      storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { pr: true }, weights: {} }));
      const task = approvedTask();
      await drawer(task, makeStatus(), run(), { phone });
      expect(folded("pr")).toBe(false);
      click(byTestId("right-rail-toggle-pr"));
      expect(folded("pr")).toBe(true);
      expect(savedFold()).toEqual({ pr: true });
      // The same recommendation, read again, leaves it folded.
      await drawer({ ...task, updatedAt: "2026-12-08T10:30:00Z" }, makeStatus(), run(), { phone });
      expect(folded("pr")).toBe(true);
      // A changed recommendation (the pull request now conflicts) opens it again.
      const conflicted = { ...task, pr: { ...PR, conflicted: true } };
      await drawer(conflicted, makeStatus({ pr: { ...PR, conflicted: true } }), run(), { phone });
      expect(folded("pr")).toBe(false);
      expect(savedFold()).toEqual({ pr: true });
    });

    it(`a section that was never folded and is folded by hand saves that, as before (${where})`, async () => {
      await drawer(approvedTask(), makeStatus(), run(), { phone });
      expect(folded("pr")).toBe(false);
      click(byTestId("right-rail-toggle-pr"));
      expect(folded("pr")).toBe(true);
      expect(savedFold()).toEqual({ pr: true });
      click(byTestId("right-rail-toggle-pr"));
      expect(folded("pr")).toBe(false);
      expect(savedFold()).toEqual({ pr: false });
    });
  }

  it("leaves a folded section folded when nothing in it is recommended", async () => {
    storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { pr: true }, weights: {} }));
    await drawer(makeTask(), makeStatus(), null);
    expect(folded("pr")).toBe(true);
    expect(folded("review")).toBe(false);
  });
});

describe("Details on a phone", () => {
  it("puts the section to act in first, and keeps the desktop order above phone width", async () => {
    await drawer(makeTask(), makeStatus(), null, { phone: false });
    expect(sectionOrder()).toEqual(["pr", "review", "project"]);
    await drawer(makeTask(), makeStatus(), null, { phone: true });
    expect(sectionOrder()).toEqual(["review", "pr", "project"]);
    await drawer(approvedTask(), makeStatus(), run(), { phone: true });
    expect(sectionOrder()).toEqual(["pr", "review", "project"]);
  });

  it("an arrival lands on the card that has the button, and leaves a section folded by hand as it is", async () => {
    storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { pr: true }, weights: {} }));
    const task = approvedTask();
    await drawer(task, makeStatus(), run(), { phone: true, arrival: { nonce: 0 } });
    expect(section("pr").getAttribute("data-highlighted")).toBeNull();
    click(byTestId("right-rail-toggle-pr"));
    expect(folded("pr")).toBe(true);

    await drawer(task, makeStatus(), run(), { phone: true, arrival: { nonce: 1, section: "review" } });
    expect(folded("pr")).toBe(true);
    // The card is above the sections. The hint is only for when Details has nothing to ask.
    expect(byTestId("task-answer").getAttribute("class")).toContain("task-answer-arrived");
    expect(byTestId("task-answer").scrolledIntoView).toBe(true);
    expect(section("pr").getAttribute("data-highlighted")).toBeNull();
    expect(section("review").getAttribute("data-highlighted")).toBeNull();
    expect(savedFold()).toEqual({ pr: true });
  });
});

describe("the bar's button is the Details button", () => {
  it("opens a folded Pull Request and retries the failed step from the phone", async () => {
    storage.set(RIGHT_PANEL_SECTIONS_KEY, JSON.stringify({ collapsed: { pr: true }, weights: {} }));
    const task = makeTask({ plan: { state: "failed", currentStepIndex: 1, steps: [
      { id: "1", title: "Schema", prompt: "Schema", status: "done" },
      { id: "2", title: "Cart", prompt: "Cart", status: "failed" },
    ] } });
    const retry = vi.spyOn(chatClient, "retryPlanStep").mockResolvedValue(makeTask({ running: true }));
    const facts: DetailsStepFacts[] = [];
    const runRef: MutableRefObject<(() => boolean) | null> = { current: null };
    await drawer(task, makeStatus(), null, { phone: true, onNextStep: next => facts.push(next), runRef });
    expect(folded("pr")).toBe(false);
    expect(phoneNextStep({ row: task, details: facts.at(-1)! })).toMatchObject({ kind: "action", label: "Retry step" });
    await act(async () => { expect(runRef.current!()).toBe(true); });
    expect(retry).toHaveBeenCalledExactlyOnceWith("demo", "sess-1");
  });

  it("reports the recommendation and presses Ship & Merge through the same code", async () => {
    const ship = vi.spyOn(chatClient, "shipChatPullRequest").mockResolvedValue(undefined);
    const facts: DetailsStepFacts[] = [];
    const runRef: MutableRefObject<(() => boolean) | null> = { current: null };
    const task = approvedTask();
    await drawer(task, makeStatus(), run(), { phone: true, onNextStep: (next) => facts.push(next), runRef });
    const latest = facts.at(-1)!;
    expect(latest).toMatchObject({
      sessionKey: "demo\u0000sess-1", section: "pr", busy: null, resolving: false,
      recommendation: { action: "ship_merge", label: "Ship & Merge", blocked: false },
      button: { present: true, disabled: false },
    });
    const step = phoneNextStep({ row: task, details: latest });
    expect(step).toMatchObject({ kind: "action", words: "Approved · ready to merge", label: "Ship & Merge", disabled: false });

    let pressed = false;
    await act(async () => { pressed = runRef.current!(); });
    await flush();
    expect(pressed).toBe(true);
    expect(ship).toHaveBeenCalledTimes(1);
    expect(ship).toHaveBeenCalledWith("demo", "sess-1");
  });

  it("presses Run Review and Send findings the same way", async () => {
    const start = vi.spyOn(reviewTransport, "startTaskReview").mockResolvedValue({ ok: true, reviewId: "review-9", model: REVIEWER } as never);
    const runRef: MutableRefObject<(() => boolean) | null> = { current: null };
    const facts: DetailsStepFacts[] = [];
    await drawer(makeTask(), makeStatus(), null, { phone: true, onNextStep: (next) => facts.push(next), runRef });
    expect(facts.at(-1)!.recommendation).toMatchObject({ action: "run_review", label: "Run Review" });
    await act(async () => { runRef.current!(); });
    await flush();
    expect(start).toHaveBeenCalledTimes(1);

    const inserted: string[] = [];
    await drawer(makeTask({ latestReview: summaryOf(BLOCKERS) }), makeStatus(), BLOCKERS, {
      phone: true, onNextStep: (next) => facts.push(next), runRef, onInsert: (text) => inserted.push(text),
    });
    expect(facts.at(-1)!.recommendation).toMatchObject({ action: "send_findings", label: "Send findings to task" });
    await act(async () => { runRef.current!(); });
    await flush();
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toContain("The export drops the header row");
  });

  it("keeps the Details button's confirmation: an unfinished plan is asked about before a merge", async () => {
    const ship = vi.spyOn(chatClient, "shipChatPullRequest").mockResolvedValue(undefined);
    const runRef: MutableRefObject<(() => boolean) | null> = { current: null };
    const plan = {
      state: "paused" as const, currentStepIndex: 1,
      steps: [
        { id: "1", title: "Build export", prompt: "Build it.", status: "done" as const },
        { id: "2", title: "Write notes", prompt: "Notes.", status: "pending" as const },
      ],
    };
    // The unfinished step takes precedence even when the stored state says completed.
    const task = makeTask({ latestReview: summaryOf(run()), plan: { ...plan, state: "completed" as const } });
    await drawer(task, makeStatus(), run(), { phone: true, runRef });
    expect(runRef.current!()).toBe(false);
    const override = byTestId("pr-ship-btn");
    expect(override.getAttribute("class")).toBe("project-chat-pill-btn");
    await act(async () => click(override));
    await flush();
    expect(ship).not.toHaveBeenCalled();
    expect(findOptional(container.ownerDocument.body, (node) => node.getAttribute("role") === "dialog" || node.getAttribute("role") === "alertdialog")).toBeDefined();
  });

  it("has nothing to press while the task is working", async () => {
    const facts: DetailsStepFacts[] = [];
    const runRef: MutableRefObject<(() => boolean) | null> = { current: null };
    const task = makeTask({ latestReview: summaryOf(run()), running: true });
    await drawer(task, makeStatus(), run(), { phone: true, onNextStep: (next) => facts.push(next), runRef });
    // A working task has no recommendation, and nothing for the bar to press.
    expect(facts.at(-1)!.recommendation).toBeNull();
    expect(runRef.current!()).toBe(false);
    expect(phoneNextStep({ row: task, details: facts.at(-1)! })).toBeNull();
  });
});

describe("the bar above the message box", () => {
  const mount = (step: PhoneNextStep | null, props: { compact?: boolean; onAct?: () => void; onDetails?: () => void } = {}) => {
    root ??= createRoot(container as unknown as Element);
    act(() => root!.render(<PhoneNextStepBar step={step} compact={props.compact} onAct={props.onAct ?? (() => {})} onDetails={props.onDetails ?? (() => {})} />));
  };

  it("says the state politely and offers the action and Details", () => {
    const onAct = vi.fn();
    const onDetails = vi.fn();
    mount({ kind: "action", words: "Approved · ready to merge", tone: "ready", label: "Ship & Merge", disabled: false, section: "pr" }, { onAct, onDetails });
    const bar = byTestId("phone-next-step");
    expect(bar.getAttribute("data-tone")).toBe("ready");
    expect(bar.getAttribute("data-compact")).toBeNull();
    const words = byTestId("phone-next-step-words");
    expect(words.getAttribute("role")).toBe("status");
    expect(words.getAttribute("aria-live")).toBe("polite");
    expect(words.textContent).toBe("Approved · ready to merge");
    expect(byTestId("phone-next-step-action").textContent).toBe("Ship & Merge");
    click(byTestId("phone-next-step-action"));
    click(byTestId("phone-next-step-details"));
    expect(onAct).toHaveBeenCalledTimes(1);
    expect(onDetails).toHaveBeenCalledTimes(1);
  });

  it("shows why a button is off, and does not press it", () => {
    const onAct = vi.fn();
    mount({ kind: "action", words: "Not reviewed · 2 commits", tone: "attention", label: "Run Review", disabled: true, reason: "Add a reviewer model first.", section: "review" }, { onAct });
    expect(byTestId("phone-next-step-action").disabled).toBe(true);
    expect(byTestId("phone-next-step-reason").textContent).toBe("Add a reviewer model first.");
    click(byTestId("phone-next-step-action"));
    expect(onAct).not.toHaveBeenCalled();
  });

  it("shows no spinner and no button for a task that only waits for its checks, and a spinner for one that is running", () => {
    const marks = () => findAll(byTestId("phone-next-step-words"), (node) => (node.getAttribute("class") ?? "").includes("phone-next-step-mark"))
      .map((node) => node.getAttribute("class"));
    mount({ kind: "quiet", words: "PR #18 · checks running", tone: "attention" });
    expect(marks()).toEqual(["phone-next-step-dot phone-next-step-mark"]);
    expect(byTestId("phone-next-step").getAttribute("data-tone")).toBe("attention");
    expect(maybe("phone-next-step-action")).toBeUndefined();
    expect(maybe("phone-next-step-details")).toBeUndefined();
    mount({ kind: "quiet", words: "Reviewing…", tone: "active" });
    expect(marks()).toEqual(["project-chat-task-spinner phone-next-step-mark"]);
  });

  it("has no button while something runs, one button for a step in Details, and is one line with the keyboard up", () => {
    mount({ kind: "quiet", words: "Reviewing…", tone: "active" });
    expect(maybe("phone-next-step-action")).toBeUndefined();
    expect(maybe("phone-next-step-details")).toBeUndefined();
    mount({ kind: "details", words: "Changes requested · decide", tone: "failed", label: "Decide", section: "review" });
    expect(byTestId("phone-next-step-action").textContent).toBe("Decide");
    expect(maybe("phone-next-step-details")).toBeUndefined();
    mount({ kind: "chat", words: "Waiting for your answer", detail: "Which carrier?", tone: "attention", label: "Reply", target: "composer" }, { compact: true });
    expect(byTestId("phone-next-step").getAttribute("data-compact")).toBe("true");
    expect(byTestId("phone-next-step-words").textContent).toBe("Waiting for your answerWhich carrier?");
    expect(byTestId("phone-next-step-details").textContent).toBe("Details");
    mount(null);
    expect(maybe("phone-next-step")).toBeUndefined();
  });
});

describe("badges on the bottom bar", () => {
  const mount = (props: { needsYou?: number; detailsStep?: boolean; detailsAvailable?: boolean }) => {
    root ??= createRoot(container as unknown as Element);
    act(() => root!.render(
      <PhonePaneBar pane="chat" detailsAvailable={props.detailsAvailable ?? true} needsYou={props.needsYou} detailsStep={props.detailsStep}
        onSelect={() => {}} onQuickTask={() => {}} />,
    ));
  };
  const tabText = () => findAll(container, (node) => node.getAttribute("class") === "phone-pane-tab").map((node) => node.textContent);

  it("shows the number of tasks in Needs you and a mark on Details, each with words", () => {
    mount({ needsYou: 3, detailsStep: true });
    expect(byTestId("phone-badge-tasks").textContent).toBe("3");
    expect(byTestId("phone-badge-tasks").getAttribute("aria-hidden")).toBe("true");
    expect(byTestId("phone-badge-details").getAttribute("data-dot")).toBe("true");
    expect(tabText()).toEqual(["3Tasks, 3 tasks need you", "Chat", "Details, the next step is here", "Quick Task"]);
    mount({ needsYou: 1, detailsStep: false });
    expect(tabText()[0]).toBe("1Tasks, 1 task needs you");
    mount({ needsYou: 250 });
    expect(byTestId("phone-badge-tasks").textContent).toBe("99+");
    expect(tabText()[0]).toContain("250 tasks need you");
  });

  it("shows no badge when nothing is waiting", () => {
    mount({ needsYou: 0, detailsStep: false });
    expect(maybe("phone-badge-tasks")).toBeUndefined();
    expect(maybe("phone-badge-details")).toBeUndefined();
    expect(tabText()).toEqual(["Tasks", "Chat", "Details", "Quick Task"]);
    // No Details to go to: no mark on a tab that cannot be pressed.
    mount({ detailsStep: true, detailsAvailable: false });
    expect(maybe("phone-badge-details")).toBeUndefined();
  });
});
