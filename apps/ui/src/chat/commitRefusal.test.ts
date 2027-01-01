import { describe, expect, it } from "vitest";
import type { TaskAutomationPause } from "../../../../shared/contracts/automation";
import type { TaskCommitFailure, TaskPlanRun } from "../../../../shared/contracts/project-chat";
import { taskStatus, taskStatusTone, type ChatSessionSummary } from "./chatClient";
import { sidebarState } from "./needsYou";
import { phoneNextStep } from "./phoneNextStep";
import { taskAnswer } from "./taskAnswer";

/** A refused commit in every place that names a task's next step: the row, its group, the card and the phone. */

const refused: TaskCommitFailure = { at: "2026-12-08T10:06:00Z", step: "pre-commit", reason: "notes.md: one problem", files: 1 };
const plan: TaskPlanRun = {
  state: "failed", currentStepIndex: 1,
  steps: [
    { id: "a", title: "Prepare", prompt: "p", status: "done" },
    { id: "b", title: "Add a sample", prompt: "p", status: "failed", commitRefused: true },
    { id: "c", title: "Finish", prompt: "p", status: "pending" },
  ],
};
const automation = (autoSendFindings: "off" | "blockers") => ({
  values: { autoReview: "on", autoSendFindings, autoResolveConflicts: "on", autoMerge: "on", autoStartDrafts: "off", holdUiChanges: "off", holdDeepLane: "off", mergeWithoutChecks: "off" },
  sources: { autoReview: "task", autoSendFindings: "task", autoResolveConflicts: "task", autoMerge: "task", autoStartDrafts: "task", holdUiChanges: "default", holdDeepLane: "default", mergeWithoutChecks: "default" },
}) as never;
const question = "The project's pre-commit check still refuses the commit after the task tried to fix it twice: “notes.md: one problem” Let it try again, or look yourself?";
const stopped: TaskAutomationPause = { reason: question, at: "2026-12-08T10:07:00Z", by: "automation", commitRefused: true };
const task = (extra: Partial<ChatSessionSummary>): ChatSessionSummary => ({
  id: "task-1", title: "Add export", model: "claude:claude-opus-5-5", provider: "claude", kind: "task",
  branch: "task/add-export", folder: "/work/tasks/demo/add-export", running: false, commits: 1, pr: null, landed: false,
  latestReview: null, createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:06:00Z", lastTurnAt: "2026-12-08T10:06:00Z",
  commitFailure: refused, ...extra,
});

describe("while automation is dealing with it", () => {
  it.each([["alone", {}], ["with a plan", { plan }], ["over a conflict", { pr: { number: 3, url: "https://example.com/pull/3", state: "open" as const, base: "main", conflicted: true } }]])(
    "is in Working and asks for nothing (%s)", (_what, extra) => {
      const row = task({ commitFailure: { ...refused, automatic: true }, automation: automation("blockers"), automationStatus: { state: "sending_commit" }, ...extra });
      expect(taskStatus(row)).toMatchObject({ kind: "next", label: "Fixing the commit" });
      expect(taskStatusTone(taskStatus(row))).toBe("active");
      expect(sidebarState(row)).toBe("Working");
      expect(taskAnswer(row)).toMatchObject({ needsYou: false, step: null, needed: "Nothing needed from you." });
      expect(phoneNextStep({ row })).toMatchObject({ kind: "quiet", words: "Fixing the commit" });
    });
  it("stays in Working while the task fixes it", () => {
    const row = task({ running: true, plan, automation: automation("blockers") });
    expect(sidebarState(row)).toBe("Working");
    expect(taskAnswer(row).needsYou).toBe(false);
  });
});

describe("when the person is needed", () => {
  it.each([
    ["automation is off", { commitFailure: { ...refused, automatic: true as const }, automation: automation("off") }],
    ["the task is paused", { commitFailure: { ...refused, automatic: true as const }, automation: automation("blockers"), automationPaused: { reason: "Not now.", at: stopped.at } }],
    ["automation could have sent it and says nothing of it", { commitFailure: { ...refused, automatic: true as const }, automation: automation("blockers") }],
    ["the Bridge says it is not one to send", { automation: automation("blockers") }],
    ["an older Bridge says nothing of it", {}],
  ])("names Send to task everywhere: %s", (_what, extra) => {
    const row = task({ plan, ...extra });
    expect(sidebarState(row)).toBe("Needs you");
    expect(taskStatus(row)).toMatchObject({ kind: "failed", label: "Commit blocked" });
    const answer = taskAnswer(row);
    expect(answer).toMatchObject({ needsYou: true, step: "commit_refused", label: "Send to task", where: "send" });
    expect(answer.after).toContain("the step is marked done. The next step then starts by itself.");
    const ask = { label: answer.label!, error: undefined };
    expect(phoneNextStep({ row, details: { sessionKey: "k", recommendation: null, section: "pr", button: { present: true, disabled: false }, busy: null, resolving: false, ask } }))
      .toMatchObject({ kind: "action", label: "Send to task" });
  });

  it("asks automation's one question on the card and the row, and says what the press does", () => {
    const row = task({ plan, automation: automation("blockers"), automationPaused: stopped });
    expect(taskAnswer(row)).toMatchObject({ step: "commit_refused", label: "Send to task", happened: question });
    expect(taskAnswer(row).after).toMatch(/Automation carries on from there\.$/);
    expect(taskStatus(row).detail).toBe(question);
  });

  it("says plainly what to put right when the check could not run", () => {
    const answer = taskAnswer(task({ commitFailure: { ...refused, fault: { kind: "missing-program", program: "linter" } } }));
    expect(answer.happened).toContain("The project's pre-commit check needs “linter”, which was not found on this computer.");
    expect(answer.needed).toBe("Put that right on this computer first. Then press Send to task: Meridian commits again when the task's reply ends.");
  });
});
