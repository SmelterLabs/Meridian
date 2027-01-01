import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../../shared/automation-settings.js";
import type { AutomationSettings, ResolvedAutomation, TaskAutomationResponse } from "../../../../shared/contracts/automation";
import type { ReviewSettings } from "../../../../shared/contracts/review";
import * as chatClient from "../chat/chatClient";
import { taskStatus, taskStatusText, taskStatusTone } from "../chat/chatClient";
import { sidebarState } from "../chat/needsYou";
import { TaskAutomation } from "../chat/TaskAutomation";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "../chat/testDom";
import { AutomationSection } from "../settings/AutomationSettings";
import * as http from "../transport/http";
import * as reviewTransport from "../transport/review";
import { AutomationControls } from "./AutomationControls";
import { automationActive, automationChoices, automationLine, automationRecoveryText, automationStopRowLabel, readResolvedAutomation } from "./automationText";

/** The automation settings as a person meets them: in Settings, in a task's Details and on a task's row. */

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const on = (values: Partial<AutomationSettings>): AutomationSettings => ({ ...AUTOMATION_DEFAULTS, ...values });
function resolved(values: Partial<AutomationSettings> = {}, sources: Partial<ResolvedAutomation["sources"]> = {}): ResolvedAutomation {
  return {
    values: on(values),
    sources: {
      autoReview: "global", autoSendFindings: "global", autoResolveConflicts: "global", autoMerge: "global", autoStartDrafts: "global",
      holdUiChanges: "global", holdDeepLane: "global", mergeWithoutChecks: "global", ...sources,
    },
  };
}
const ALL = resolved({ autoReview: "on", autoSendFindings: "blockers_and_warnings", autoResolveConflicts: "on", autoMerge: "on" });

const byTestId = (id: string) => findOne(doc.body, (node) => node.getAttribute("data-testid") === id);
const maybe = (id: string) => findOptional(doc.body, (node) => node.getAttribute("data-testid") === id);
const options = (id: string) => findAll(byTestId(id), (node) => node.tagName === "OPTION").map((node) => node.textContent);
const names = () => findAll(doc.body, (node) => node.getAttribute("class") === "automation-row-name").map((node) => node.textContent);

type Handlers = { onChange?: (event: Record<string, unknown>) => void; onClick?: () => void };
function reactProps(node: TestNode): Handlers {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, Handlers>)[key]!;
}
async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
async function choose(id: string, value: string) {
  const node = byTestId(id);
  node.value = value;
  act(() => reactProps(node).onChange!({ target: node, currentTarget: node }));
  await flush();
}
async function press(id: string) {
  act(() => reactProps(byTestId(id)).onClick!());
  await flush();
}

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
  root = createRoot(container as unknown as Element);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

describe("what a task's automation says in one line", () => {
  it("is off for a task with nothing on, and says what is on in the order it happens", () => {
    expect(automationLine({ automation: resolved() })).toEqual({ tone: "off", text: "Automation off" });
    expect(automationLine({ automation: ALL })).toEqual({ tone: "on", text: "Automatic: review, send findings back, resolve conflicts, merge" });
    expect(automationLine({ automation: resolved({ autoMerge: "on", autoReview: "on" }) }).text).toBe("Automatic: review, merge");
    // The holds do nothing by themselves.
    expect(automationLine({ automation: resolved({ holdUiChanges: "off" }) }).tone).toBe("off");
  });

  it("says what automation is doing or waiting for", () => {
    const say = (state: string, detail?: string) => automationLine({ automation: ALL, automationStatus: { state, ...(detail ? { detail } : {}) } as never });
    expect(say("reviewing")).toEqual({ tone: "busy", text: "Reviewing automatically" });
    expect(say("sending").text).toBe("Sending findings back");
    expect(say("resolving").text).toBe("Resolving conflicts");
    expect(say("opening_pr").text).toBe("Opening the pull request");
    expect(say("merging").text).toBe("Merging");
    expect(say("waiting_checks", "its checks are still running")).toEqual({ tone: "waiting", text: "Waiting for checks", reason: "its checks are still running" });
    expect(say("held", "UI files changed")).toEqual({ tone: "held", text: "Ready to merge, held: UI files changed", reason: "UI files changed" });
    // Waiting for the base branch is a wait, with its own second sentence: nothing is asked of the person.
    expect(say("waiting_base", "main")).toEqual({
      tone: "waiting", text: "Waiting for main", reason: "the failed check fails there too",
      detail: "The failed check fails on main too, so it is not this change. Carries on by itself once main passes.",
    });
    // A state this page does not know is not shown as something else.
    expect(say("something_new").tone).toBe("on");
  });

  it("tells a pause the person made from a stop automation made, and keeps the reason", () => {
    expect(automationLine({ automation: ALL, automationPaused: { reason: "You stopped the task.", at: "t" } }))
      .toEqual({ tone: "paused", text: "Paused: you stopped the task", reason: "You stopped the task." });
    expect(automationLine({ automation: ALL, automationPaused: { reason: "Checks failed on pull request #7: unit tests.", at: "t", by: "automation" } }))
      .toEqual({ tone: "stopped", text: "Stopped: Checks failed on pull request #7: unit tests.", reason: "Checks failed on pull request #7: unit tests." });
    // A pause outlasts whatever automation was doing when it was made.
    expect(automationLine({ automation: ALL, automationPaused: { reason: "Paused by you.", at: "t" }, automationStatus: { state: "reviewing" } }).tone).toBe("paused");
    expect(automationActive({ automation: ALL })).toBe(true);
    expect(automationActive({ automation: ALL, automationPaused: { reason: "x", at: "t" } })).toBe(false);
    expect(automationActive({ automation: resolved() })).toBe(false);
  });

  it("says a merge the person asked for is waiting for checks, with every setting off, and what lifts a stop for it", () => {
    const waiting = { since: "2026-12-08T10:00:00Z", head: "a".repeat(40) };
    // Nothing is on: the wait is the person's own press, and the line says so instead of "Automation off".
    expect(automationLine({ automation: resolved(), mergeWhenChecksPass: waiting }))
      .toEqual({ tone: "waiting", text: "Waiting for checks", reason: "its checks are still running" });
    // What the running Bridge says it is waiting for wins over the general words.
    expect(automationLine({ automation: resolved(), mergeWhenChecksPass: waiting, automationStatus: { state: "waiting_checks", detail: "its checks have not been reported yet" } }))
      .toMatchObject({ tone: "waiting", reason: "its checks have not been reported yet" });
    // A stop for a failed check is still a stop, and says the merge goes on when the check passes.
    const stop = { reason: "Checks failed on pull request #7: unit tests.", at: "t", by: "automation" as const, cause: { kind: "checks_failed" as const, pr: 7, head: "a".repeat(40), failed: ["unit tests"] } };
    expect(automationLine({ automation: resolved(), mergeWhenChecksPass: waiting, automationPaused: stop }).tone).toBe("stopped");
    expect(automationRecoveryText({ automation: resolved(), mergeWhenChecksPass: waiting, automationPaused: stop }, 7))
      .toBe("The merge you asked for goes on once Meridian confirms that each failed check has passed.");
    // Without the wait, the same stop with everything off still says automation is off.
    expect(automationRecoveryText({ automation: resolved(), automationPaused: stop }, 7)).toBe("Automation is off. Turn on an automatic action to check again.");
    // A checks-timeout stop carries recovery wording for both automatic merges and a person's merge.
    const timeoutStop = { reason: "The checks of pull request #7 had not finished after 30 minutes.", at: "t", by: "automation" as const, cause: { kind: "checks_timeout" as const, pr: 7, head: "a".repeat(40) } };
    expect(automationRecoveryText({ automation: ALL, automationPaused: timeoutStop }, 7))
      .toBe("Automation resumes once Meridian confirms the checks have passed.");
    expect(automationRecoveryText({ automation: resolved(), mergeWhenChecksPass: waiting, automationPaused: timeoutStop }, 7))
      .toBe("The merge you asked for goes on once Meridian confirms the checks have passed.");
    expect(automationRecoveryText({ automation: resolved(), automationPaused: timeoutStop }, 7))
      .toBe("Automation is off. Turn on an automatic action to check again.");
    // A stop because no checks ran.
    const noChecks = { reason: "No checks ran on pull request #7, so Meridian did not merge it.", at: "t", by: "automation" as const, cause: { kind: "no_checks" as const, pr: 7, head: "a".repeat(40) } };
    expect(automationRecoveryText({ automation: ALL, automationPaused: noChecks }, 7)).toBe("Automation resumes if checks appear on this pull request.");
    expect(automationRecoveryText({ automation: resolved(), mergeWhenChecksPass: waiting, automationPaused: noChecks }, 7))
      .toBe("The merge you asked for goes on if checks appear and pass.");
    expect(automationStopRowLabel(noChecks.reason)).toBe("No checks ran");
  });

  it("names the recommended step when its setting is off and something else is on", () => {
    const sendOnly = resolved({ autoSendFindings: "blockers_and_warnings" });
    const step = (action: string, label: string, more: object = {}) => ({ action, label, ...more }) as never;
    // The agreed example: only sending is automatic, and the task waits for a review nobody started.
    expect(automationLine({ automation: sendOnly, next: step("run_review", "Run Review") }))
      .toEqual({ tone: "manual", text: "Review is manual: press Run Review", also: "Automatic: send findings back" });
    // The button's own name on screen, whichever review it is.
    expect(automationLine({ automation: sendOnly, next: step("re_review", "Review fixes") }).text).toBe("Review is manual: press Review fixes");
    // The other steps, each by its setting and its button.
    const reviewOnly = resolved({ autoReview: "on" });
    expect(automationLine({ automation: reviewOnly, next: step("send_findings", "Send findings to task") }))
      .toEqual({ tone: "manual", text: "Sending findings is manual: press Send findings to task", also: "Automatic: review" });
    expect(automationLine({ automation: reviewOnly, next: step("send_findings", "Send findings again") }).text).toBe("Sending findings is manual: press Send findings again");
    expect(automationLine({ automation: reviewOnly, next: step("resolve_conflicts", "Resolve conflicts") }).text).toBe("Resolving conflicts is manual: press Resolve conflicts");
    expect(automationLine({ automation: reviewOnly, next: step("ship_merge", "Merge PR") }).text).toBe("Merge is manual: press Merge PR");
    expect(automationLine({ automation: reviewOnly, next: step("ship_merge", "Ship & Merge") }))
      .toEqual({ tone: "manual", text: "Merge is manual: press Ship & Merge", also: "Automatic: review" });
  });

  it("never calls a step manual when its setting is on, or when another line already explains the task", () => {
    const sendOnly = resolved({ autoSendFindings: "blockers" });
    const review = { action: "run_review", label: "Run Review" } as never;
    const automatic = { tone: "on", text: "Automatic: review, send findings back, resolve conflicts, merge" };
    // Fully automatic: whatever is recommended, the line is what is on.
    for (const [action, label] of [["run_review", "Run Review"], ["re_review", "Re-review"], ["send_findings", "Send findings to task"], ["resolve_conflicts", "Resolve conflicts"], ["ship_merge", "Merge PR"]]) {
      expect(automationLine({ automation: ALL, next: { action, label } as never })).toEqual(automatic);
    }
    // Sending is on in either form: "Blockers only" has reasons of its own not to send, and they are not this line's to guess.
    expect(automationLine({ automation: sendOnly, next: { action: "send_findings", label: "Send findings to task" } as never }))
      .toEqual({ tone: "on", text: "Automatic: send findings back" });
    // Automation off says only that: every step is the person's, and naming one would single it out.
    expect(automationLine({ automation: resolved(), next: review })).toEqual({ tone: "off", text: "Automation off" });
    // Paused and stopped lines explain themselves.
    expect(automationLine({ automation: sendOnly, next: review, automationPaused: { reason: "Paused by you.", at: "t" } }).text).toBe("Paused: paused by you");
    expect(automationLine({ automation: sendOnly, next: review, automationPaused: { reason: "The review failed twice.", at: "t", by: "automation" } }).text).toBe("Stopped: The review failed twice.");
    // What automation is doing, or waiting for, comes first.
    expect(automationLine({ automation: sendOnly, next: review, automationStatus: { state: "sending" } }).text).toBe("Sending findings back");
    expect(automationLine({ automation: sendOnly, next: review, automationStatus: { state: "held", detail: "UI files changed" } }).tone).toBe("held");
    // A merge the person asked for is waiting for checks: nothing is theirs to press.
    expect(automationLine({ automation: sendOnly, next: { action: "ship_merge", label: "Merge PR" } as never, mergeWhenChecksPass: { since: "t" } }))
      .toEqual({ tone: "waiting", text: "Waiting for checks", reason: "its checks are still running" });
    // Steps no setting takes, and a step that cannot be taken yet, are said by their own card.
    for (const action of ["decide", "check_work", "inspect_checks", "send_failed_checks", "wait_for_checks"]) {
      expect(automationLine({ automation: sendOnly, next: { action, label: "x" } as never }).tone).toBe("on");
    }
    expect(automationLine({ automation: sendOnly, next: { action: "run_review", label: "Add a reviewer model", blocked: true } as never }).tone).toBe("on");
    // An unreviewed Fast-lane task may be shipped by a person, but automatic review reviews it first.
    const reviewOnly = resolved({ autoReview: "on" });
    expect(automationLine({ automation: reviewOnly, next: { action: "ship_merge", label: "Ship & Merge", unreviewed: true } as never }))
      .toEqual({ tone: "on", text: "Automatic: review" });
    expect(automationLine({ automation: sendOnly, next: { action: "ship_merge", label: "Ship & Merge", unreviewed: true } as never }).text).toBe("Merge is manual: press Ship & Merge");
    // No recommendation (the task is working, reviewing or merging): what is on, as before.
    expect(automationLine({ automation: sendOnly, next: null })).toEqual({ tone: "on", text: "Automatic: send findings back" });
  });

  it("shows nothing for a row whose settings are missing or cannot be read", () => {
    expect(readResolvedAutomation(undefined)).toBeNull();
    expect(readResolvedAutomation({ values: { ...AUTOMATION_DEFAULTS, autoMerge: "yes" }, sources: {} })).toBeNull();
    expect(readResolvedAutomation({ values: AUTOMATION_DEFAULTS })).toBeNull();
    expect(automationActive({})).toBe(false);
    expect(automationLine({}).tone).toBe("off");
  });

  it("offers blockers and warnings first when sending is turned on", () => {
    expect(automationChoices("autoSendFindings")).toEqual(["off", "blockers_and_warnings", "blockers"]);
    expect(automationChoices("autoMerge")).toEqual(["off", "on"]);
    expect(automationChoices("holdUiChanges")).toEqual(["on", "off"]);
  });
});

describe("the sidebar row", () => {
  const row = { id: "task-1", kind: "task" as const, running: false, landed: false, pr: null, commits: 2 };

  it("puts a task automation stopped for in Needs you, with the reason", () => {
    const stopped = { ...row, automation: ALL, automationPaused: { reason: "The review failed twice.", at: "t", by: "automation" as const } };
    const status = taskStatus(stopped);
    // The row has room for a few words: a long reason is named in short, and said whole in the tooltip.
    expect(status).toMatchObject({ kind: "waiting", label: "Review failed twice" });
    expect(status.detail).toContain("The review failed twice.");
    const says = (reason: string) => taskStatus({ ...stopped, automationPaused: { reason, at: "t", by: "automation" as const } }).label;
    expect(says("It ran out.")).toBe("Automation stopped: It ran out");
    expect(says("GitHub refused the merge: this branch must not be merged on a Friday.")).toBe("Automation stopped");
    expect(says("No account is left for this request. The first account reached its usage limit. Fix one in Settings → Accounts, or change the model.")).toBe("No account left");
    expect(says("The review could not run: no account is left for this request.")).toBe("Review could not run");
    expect(says("The review was cancelled before it finished.")).toBe("Review cancelled");
    expect(says("The checks of pull request #7 had not finished after 30 minutes.")).toBe("Checks did not finish");
    expect(says("The checks of pull request #7 could not be read.")).toBe("Checks could not be read");
    expect(says("The task answered the findings without a new commit.")).toBe("Task replied · no new commit");
    expect(taskStatusTone(status)).toBe("attention");
    expect(sidebarState(stopped as never)).toBe("Needs you");
  });

  it("says on the row that a person paused the task, and why, and keeps the task's own state in the tooltip", () => {
    const pause = { reason: "You stopped the task.", at: "t" };
    const paused = { ...row, automation: ALL, automationPaused: pause };
    const status = taskStatus(paused);
    expect(status).toMatchObject({ automation: "paused", label: "Paused: you stopped the task" });
    expect(status.detail).toBe("Automation is paused for this task. You stopped the task. Resume it in Details when you want it to carry on. The task: Not reviewed · 2 commits.");
    // The row's words are the pause alone: no commit count is added to them.
    expect(taskStatusText(status, 2)).toBe("Paused: you stopped the task");
    // The group and the colour are the task's own: the pause moved its words, not its state.
    expect(status.kind).toBe(taskStatus(row).kind);
    expect(taskStatusTone(status)).toBe(taskStatusTone(taskStatus(row)));
    expect(sidebarState(paused as never)).toBe("Needs you");
    // The Pause button's own reason is already the whole sentence.
    expect(taskStatus({ ...row, automation: ALL, automationPaused: { reason: "Paused by you.", at: "t" } }).label).toBe("Paused by you");

    // An open pull request nobody reviewed used to read only "PR #12 · not reviewed" on a paused task.
    const open = { ...paused, pr: { number: 12, url: "https://example.test/pull/12", state: "open" as const, base: "main" } };
    const withPr = taskStatus(open);
    expect(withPr).toMatchObject({ kind: "pr", automation: "paused", label: "Paused: you stopped the task" });
    expect(withPr.detail).toContain("The task: PR #12 · not reviewed.");
    // A paused task with no work of its own stays where it was, and still says it is paused.
    const idle = taskStatus({ ...paused, commits: 0 });
    expect(idle).toMatchObject({ kind: "idle", label: "Paused: you stopped the task" });
    expect(sidebarState({ ...paused, commits: 0 } as never)).toBe("Idle");
    // With every setting off there is nothing for a pause to hold, and the row says nothing of it.
    expect(taskStatus({ ...row, automation: resolved(), automationPaused: pause }).label).toBe(taskStatus(row).label);
    expect(taskStatus({ ...row, automationPaused: pause }).label).toBe(taskStatus(row).label);
    // A question the task asked comes first, paused or not: answering it is the step, as the card says.
    expect(taskStatus({ ...paused, waitingFor: "Which currency?" })).toEqual({ kind: "waiting", label: "Waiting for your answer", detail: "Which currency?" });
    expect(taskStatus({ ...row, waitingFor: "Which currency?" }).label).toBe("Waiting for your answer");
    expect(taskStatus({ ...row, automation: ALL, automationPaused: { reason: "The review failed twice.", at: "t", by: "automation" } }).automation).toBe("stopped");
    // Work in flight, and trouble that is named more exactly, come first.
    expect(taskStatus({ ...row, running: true, automationPaused: { reason: "x", at: "t", by: "automation" } }).label).toBe("Working");
    expect(taskStatus({ ...row, commitFailure: {} as never, automationPaused: { reason: "x", at: "t", by: "automation" } }).label).toBe("Commit blocked");
  });
});

describe("the controls", () => {
  it("lists the settings in the order they happen, with the holds only while Merge is on", async () => {
    const changes: [string, string | null][] = [];
    const render = (values: AutomationSettings) => act(async () => {
      root!.render(<AutomationControls values={values} onChange={(key, value) => changes.push([key, value])} />);
    });
    await render(on({}));
    expect(names()).toEqual(["Review automatically", "Send findings automatically", "Resolve conflicts automatically", "Merge automatically", "Start waiting drafts automatically"]);
    expect(options("automation-autoSendFindings")).toEqual(["Off", "Blockers and warnings", "Blockers only"]);
    expect(options("automation-autoReview")).toEqual(["Off", "On"]);
    expect(maybe("automation-holdUiChanges")).toBeUndefined();
    expect(maybe("automation-merge-needs-review")).toBeUndefined();

    await render(on({ autoMerge: "on" }));
    expect(names().slice(4)).toEqual(["Hold UI changes", "Hold Deep-lane tasks", "Start waiting drafts automatically"]);
    expect(options("automation-holdUiChanges")).toEqual(["On", "Off"]);
    // Merge with no review: it says nothing will merge, and offers the review.
    expect(byTestId("automation-merge-needs-review").textContent).toContain("Nothing merges without a review that approved the commit");
    await press("automation-turn-review-on");
    await choose("automation-autoResolveConflicts", "on");
    expect(changes).toEqual([["autoReview", "on"], ["autoResolveConflicts", "on"]]);

    await render(on({ autoMerge: "on", autoReview: "on" }));
    expect(maybe("automation-merge-needs-review")).toBeUndefined();
  });

  it("offers a merge without checks to a project only, as Off or On with nothing to inherit", async () => {
    const changes: [string, string | null][] = [];
    const render = (props: object) => act(async () => {
      root!.render(<AutomationControls values={on({})} onChange={(key, value) => changes.push([key, value])} {...props} />);
    });
    // The install, and a task's own menu.
    await render({});
    expect(maybe("automation-mergeWithoutChecks")).toBeUndefined();
    await render({ overrides: {}, defaults: on({}), compact: true });
    expect(maybe("automation-mergeWithoutChecks")).toBeUndefined();
    await render({ overrides: {}, defaults: on({}), forProject: true });
    expect(options("automation-mergeWithoutChecks")).toEqual(["Off", "On"]);
    expect(byTestId("automation-mergeWithoutChecks").value).toBe("off");
    await choose("automation-mergeWithoutChecks", "on");
    await choose("automation-mergeWithoutChecks", "off");
    expect(changes).toEqual([["mergeWithoutChecks", "on"], ["mergeWithoutChecks", null]]);
  });

  it("offers Use default first for a project or a task, saying what the default is", async () => {
    const changes: [string, string | null][] = [];
    await act(async () => {
      root!.render(<AutomationControls values={on({ autoReview: "on", autoMerge: "off" })} overrides={{ autoMerge: "off" }}
        defaults={on({ autoReview: "on", autoMerge: "on" })} onChange={(key, value) => changes.push([key, value])} />);
    });
    expect(options("automation-autoReview")).toEqual(["Use default · On", "Off", "On"]);
    expect(options("automation-autoSendFindings")).toEqual(["Use default · Off", "Off", "Blockers and warnings", "Blockers only"]);
    expect(byTestId("automation-autoReview").value).toBe("");
    expect(byTestId("automation-autoMerge").value).toBe("off");
    await choose("automation-autoMerge", "");
    await choose("automation-autoReview", "off");
    expect(changes).toEqual([["autoMerge", null], ["autoReview", "off"]]);
  });
});

describe("Settings → Automation", () => {
  const saved: ReviewSettings = { rankedModels: ["codex:reviewer"], excludeAuthorProvider: true, verifyUiByDefault: false, instructions: "Be strict.", automation: on({}) };

  it("saves one setting at a time beside the review settings as they are, and shows what the Bridge saved", async () => {
    let stored = saved;
    vi.spyOn(reviewTransport, "getReviewSettings").mockImplementation(async () => stored);
    const put = vi.spyOn(reviewTransport, "putReviewSettings").mockImplementation(async (next) => {
      stored = { ...stored, automation: { ...stored.automation!, ...next.automation } };
      return stored;
    });
    await act(async () => { root!.render(<AutomationSection />); });
    await flush();
    expect(byTestId("automation-autoReview").value).toBe("off");
    expect(byTestId("automation-cautions").textContent).toContain("count against those accounts’ limits");
    expect(byTestId("automation-cautions").textContent).toContain("Merging to a public repository publishes the change.");

    await choose("automation-autoSendFindings", "blockers_and_warnings");
    expect(put).toHaveBeenCalledWith({ ...saved, automation: { autoSendFindings: "blockers_and_warnings" } });
    expect(byTestId("automation-autoSendFindings").value).toBe("blockers_and_warnings");
    expect(byTestId("settings-automation-status").textContent).toBe("Saved. Send findings automatically: blockers and warnings.");
  });

  it("says that drafts which are ready stay, and how many in every project, when starting drafts is turned on", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(saved);
    const put = vi.spyOn(reviewTransport, "putReviewSettings").mockImplementation(async (next) => ({ ...saved, automation: { ...saved.automation!, ...next.automation } }));
    const draft = (state: "waiting" | "ready") => ({
      id: state, title: state, kind: "task", draft: true, draftDependency: state === "ready" ? "Ready to start" : "Waiting for 1/2 to merge",
      draftStart: { able: true, hold: false, holdBy: "title", state },
    });
    vi.spyOn(http, "requestBridge").mockImplementation(async () => Response.json([{ key: "alpha" }, { key: "beta" }]));
    const list = vi.spyOn(chatClient, "listChatSessions").mockImplementation(async (project) =>
      (project === "alpha" ? [draft("ready"), draft("waiting"), { id: "plain", title: "Plain", kind: "task", draft: true }] : [draft("ready")]) as never);
    await act(async () => { root!.render(<AutomationSection />); });
    await flush();
    // What it does, what it leaves alone, and what it costs are said before it is turned on.
    const row = byTestId("settings-automation").textContent;
    for (const words of ["starts once they have merged", "other drafts and releases wait for you", "while you are away", "your accounts’ limits"]) expect(row).toContain(words);
    expect(maybe("automation-ready-drafts")).toBeUndefined();

    await choose("automation-autoStartDrafts", "on");
    expect(put).toHaveBeenLastCalledWith({ ...saved, automation: { autoStartDrafts: "on" } });
    expect(byTestId("automation-ready-drafts").textContent).toBe("Drafts that are already ready stay for you to start. There are 2 now.");
    await choose("automation-autoStartDrafts", "off");
    expect(maybe("automation-ready-drafts")).toBeUndefined();

    // Not being able to count them does not hide that they stay.
    list.mockRejectedValue(new Error("offline"));
    await choose("automation-autoStartDrafts", "on");
    expect(byTestId("automation-ready-drafts").textContent).toBe("Drafts that are already ready stay for you to start.");
  });

  it("puts a control back and says so when the save is refused", async () => {
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(saved);
    vi.spyOn(reviewTransport, "putReviewSettings").mockRejectedValue(new Error("autoMerge must be one of: off, on."));
    await act(async () => { root!.render(<AutomationSection />); });
    await flush();
    await choose("automation-autoMerge", "on");
    expect(byTestId("automation-autoMerge").value).toBe("off");
    expect(byTestId("settings-automation-status").textContent).toBe("Not saved: autoMerge must be one of: off, on.");
    expect(byTestId("settings-automation-status").getAttribute("role")).toBe("alert");
  });
});

describe("a task's automation strip in Details", () => {
  const answer = (automation: ResolvedAutomation, paused: TaskAutomationResponse["automationPaused"] = null): TaskAutomationResponse =>
    ({ ok: true, overrides: {}, automation, automationPaused: paused });
  const render = (props: Partial<Parameters<typeof TaskAutomation>[0]> = {}) => act(async () => {
    root!.render(<TaskAutomation project="alpha" session="task-1" automation={resolved()} {...props} />);
  });
  const line = () => byTestId("task-automation-line").textContent;

  it("changes a setting for this task only, and pauses and resumes", async () => {
    const set = vi.spyOn(chatClient, "setTaskAutomation").mockResolvedValue(answer(resolved({ autoReview: "on" }, { autoReview: "task" })));
    const pause = vi.spyOn(chatClient, "setTaskAutomationPaused")
      .mockResolvedValueOnce(answer(resolved({ autoReview: "on" }, { autoReview: "task" }), { reason: "Paused by you.", at: "t" }))
      .mockResolvedValueOnce(answer(resolved({ autoReview: "on" }, { autoReview: "task" })));
    let changed = 0;
    await render({ onChanged: () => { changed += 1; } });
    expect(line()).toBe("Automation off");
    // Nothing to pause while nothing is on.
    expect(maybe("task-automation-pause")).toBeUndefined();
    expect(maybe("automation-autoReview")).toBeUndefined();

    await press("task-automation-menu");
    expect(byTestId("task-automation-menu").getAttribute("aria-expanded")).toBe("true");
    expect(options("automation-autoReview")).toEqual(["Use default · Off", "Off", "On"]);
    // The task has started: whether a draft starts by itself is chosen on the draft.
    expect(maybe("automation-autoStartDrafts")).toBeUndefined();
    await choose("automation-autoReview", "on");
    expect(set).toHaveBeenCalledWith("alpha", "task-1", { autoReview: "on" });
    expect(line()).toBe("Automatic: review");
    expect(byTestId("automation-autoReview").value).toBe("on");

    await press("task-automation-pause");
    expect(pause).toHaveBeenLastCalledWith("alpha", "task-1", true);
    expect(line()).toBe("Automation paused");
    await press("task-automation-resume");
    expect(pause).toHaveBeenLastCalledWith("alpha", "task-1", false);
    expect(line()).toBe("Automatic: review");
    expect(changed).toBe(3);
  });

  it("says only what the settings are while automation is stopped: why, and what ends it, are the card's to say", async () => {
    const paused = { reason: "Conflicts remain.", at: "t", by: "automation" as const,
      cause: { kind: "conflict" as const, pr: 7, head: "a".repeat(40) } };
    vi.spyOn(chatClient, "setTaskAutomation").mockResolvedValue(answer(resolved(), paused));
    await render({ automation: resolved({ autoReview: "on" }), automationPaused: paused });
    expect(line()).toBe("Automation paused");
    expect(byTestId("task-automation").textContent).not.toMatch(/Conflicts remain|Automation resumes|Stopped/);
    expect(maybe("task-automation-since")).toBeUndefined();
    await press("task-automation-menu");
    await choose("automation-autoReview", "off");
    expect(line()).toBe("Automation off");
  });

  it("offers Resume beside a stop without highlighting it, and shows a refused change beside the line", async () => {
    vi.spyOn(chatClient, "setTaskAutomationPaused").mockRejectedValue(new Error("This task is closing."));
    await render({ automation: ALL, automationPaused: { reason: "The review failed twice.", at: "t", by: "automation" } });
    expect(byTestId("task-automation").getAttribute("data-tone")).toBe("paused");
    expect(line()).toBe("Automation paused");
    expect(byTestId("task-automation-resume").textContent).toBe("Resume automation");
    // The card above holds the one highlighted button in Details: this one is plain.
    expect(byTestId("task-automation-resume").getAttribute("data-primary")).toBeNull();
    await press("task-automation-resume");
    expect(line()).toBe("Automation paused");
    expect(findOne(doc.body, (node) => node.getAttribute("role") === "alert").textContent).toBe("This task is closing.");
  });

  it("does not draw Resume a second time when the card above offers it", async () => {
    await render({ automation: ALL, automationPaused: { reason: "The review failed twice.", at: "t", by: "automation" }, resumeAbove: true });
    expect(maybe("task-automation-resume")).toBeUndefined();
    expect(maybe("task-automation-menu")).toBeDefined();
  });

  it("names no step and no button: what is automatic, and Pause", async () => {
    await render({ automation: resolved({ autoSendFindings: "blockers_and_warnings" }) });
    expect(line()).toBe("Automatic: send findings back");
    expect(byTestId("task-automation").getAttribute("data-tone")).toBe("on");
    expect(byTestId("task-automation").textContent).not.toMatch(/manual|press/i);
    expect(maybe("task-automation-pause")).toBeDefined();
    await render({ automation: resolved({ autoReview: "on", autoSendFindings: "blockers_and_warnings" }) });
    expect(line()).toBe("Automatic: review, send findings back");
  });

  it("is not drawn for a row with no settings", async () => {
    await render({ automation: ALL });
    expect(line()).toBe("Automatic: review, send findings back, resolve conflicts, merge");
    await render({ automation: undefined });
    expect(maybe("task-automation")).toBeUndefined();
  });
});
