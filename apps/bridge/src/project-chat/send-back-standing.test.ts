import { describe, expect, it } from "vitest";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewRun } from "../../../../shared/contracts/review.js";
import { reviewSendBackHeader } from "../../../../shared/review-recommendation.js";
import { sendBackStanding, type TaskReviewInfo } from "./review.js";
import type { TaskLastTurn } from "./store.js";

/** How a hand-off stands, for every combination of the recorded facts it is read from: the status the
 *  findings message was left with, how the task's last turn ended, and whether anything is running. */

const SENT_AT = "2026-12-01T10:03:00.000Z";
const BEFORE = "2026-12-01T09:00:00.000Z";
const AFTER = "2026-12-01T10:04:00.000Z";

const run: TaskReviewRun = {
  id: "r1", round: 1, commitSha: "aaaaaaa1111111111111111111111111111111111", model: "claude:reviewer", authorModel: "codex:author",
  status: "completed", verdict: "changes_requested", summary: "Fix it.", screenshots: [], messages: [],
  findings: [{ severity: "blocker", title: "Totals are wrong", detail: "Returns NaN." }],
  startedAt: "2026-12-01T10:01:00.000Z", finishedAt: "2026-12-01T10:02:00.000Z",
  sentBackAt: SENT_AT, sentBackMessageId: "m-findings",
};

const prompt = (status: string | undefined, extra: Partial<ProjectChatMessage> = {}): ProjectChatMessage => ({
  id: "m-findings", role: "user", reviewId: "r1", text: `${reviewSendBackHeader(run)}\nSummary: Fix it.`,
  ...(status ? { status } : {}), ...extra,
});
const said = (text: string, status?: string): ProjectChatMessage => ({ id: `a-${text}`, role: "assistant", text, ...(status ? { status } : {}) });
const tool = (status = "completed"): ProjectChatMessage => ({ id: "t1", role: "tool", text: "ok", title: "Read", status });
const user = (text: string): ProjectChatMessage => ({ id: `u-${text}`, role: "user", text });

function task(messages: ProjectChatMessage[], extra: Partial<TaskReviewInfo> = {}): TaskReviewInfo {
  return {
    root: "/repo", folder: "/copies/cart", branch: "task/cart", title: "Cart", model: "codex:author", landed: false, running: false,
    reviewMessages: [user("Build the cart"), said("Done."), ...messages], ...extra,
  };
}
const failed = (extra: Partial<TaskLastTurn> = {}): TaskLastTurn => ({ outcome: "failed", at: AFTER, ...extra });
const standing = (messages: ProjectChatMessage[], extra: Partial<TaskReviewInfo> = {}) => sendBackStanding(task(messages, extra), run, [run]);

describe("sendBackStanding", () => {
  it("is absent until findings were sent", () => {
    const { sentBackAt: _at, sentBackMessageId: _id, ...unsent } = run;
    expect(sendBackStanding(task([]), unsent, [unsent])).toBeUndefined();
    expect(sendBackStanding(task([]), undefined, [])).toBeUndefined();
  });

  it("is working while a turn runs or a cut-off turn is about to be resumed, whatever the transcript says", () => {
    for (const status of ["pending", "interrupted", "completed"]) {
      expect(standing([prompt(status)], { running: true, lastTurn: failed() })).toEqual({ state: "working", at: SENT_AT });
      expect(standing([prompt(status)], { resumePending: true })).toEqual({ state: "working", at: SENT_AT });
    }
  });

  it("is answered by a finished reply to the linked message", () => {
    expect(standing([prompt("completed"), said("Fixed the totals.")], { lastTurn: { outcome: "finished", at: AFTER } }))
      .toEqual({ state: "answered", at: SENT_AT });
  });

  it.each<[string, ProjectChatMessage[], TaskLastTurn | undefined, object]>([
    ["the turn failed, with the recorded reason", [prompt("interrupted")], failed({ failure: "The CLI went away." }), { how: "failed", cause: "The CLI went away." }],
    ["the turn failed on a usage limit", [prompt("interrupted")], failed({ usageLimit: "Account A reached its limit.", failure: "limit" }), { how: "failed", cause: "Account A reached its limit." }],
    ["the turn failed with nothing recorded and nothing said", [prompt("interrupted")], failed(), { how: "failed" }],
    ["the person stopped the turn", [prompt("interrupted"), said("Looking")], { outcome: "stopped", at: AFTER }, { how: "stopped" }],
    ["a task saved before turn endings were recorded", [prompt("interrupted")], undefined, { how: "failed" }],
    ["a later turn failed too", [prompt("interrupted"), user("try again"), said("no")], failed({ failure: "Still failing." }), { how: "failed", cause: "Still failing." }],
    ["the Bridge was killed under the turn and nothing resumed it", [prompt("pending"), tool("interrupted")], { outcome: "finished", at: BEFORE }, { how: "failed", cause: "Meridian restarted while the task was working" }],
  ])("is stopped when %s", (_name, messages, lastTurn, expected) => {
    expect(standing(messages, { lastTurn })).toEqual({ state: "stopped", at: SENT_AT, ...expected });
  });

  it("quotes the tool's only answer as the cause for a task saved without one, and never when it did work", () => {
    expect(standing([prompt("interrupted"), said("The plan of this account has ended.")], { lastTurn: failed() })).toEqual({
      state: "stopped", at: SENT_AT, how: "failed", cause: "its tool answered “The plan of this account has ended”",
    });
    expect(standing([prompt("interrupted"), said("Reading the cart."), tool(), said("Then it broke.")], { lastTurn: failed() }))
      .toEqual({ state: "stopped", at: SENT_AT, how: "failed" });
  });

  it.each<[string, ProjectChatMessage[], TaskLastTurn | undefined, Partial<TaskReviewInfo>]>([
    ["a later turn finished after the findings' turn failed", [prompt("interrupted"), user("carry on"), said("Done.")], { outcome: "finished", at: AFTER }, {}],
    ["a restart resumed the cut-off turn and it finished", [prompt("pending"), said("Done.")], { outcome: "finished", at: AFTER }, {}],
    ["the turn finished without a reply", [prompt("completed"), tool()], { outcome: "finished", at: AFTER }, {}],
    ["the person wrote into the turn", [prompt("steered"), said("x"), user("also this"), said("ok")], { outcome: "finished", at: AFTER }, {}],
    ["the turn ended and the message cannot be found", [], failed(), {}],
  ])("is idle when %s", (_name, messages, lastTurn, extra) => {
    expect(standing(messages, { lastTurn, ...extra })).toEqual({ state: "idle", at: SENT_AT });
  });

  it("reads only the message the round is linked to", () => {
    // The same header on a message the round was not stamped with: an old client's send, or pasted text.
    const unlinked = prompt("interrupted", { id: "m-other" });
    expect(standing([unlinked], { lastTurn: failed() })).toEqual({ state: "idle", at: SENT_AT });
    // Sent twice: the standing is the second message's, and the first no longer counts.
    const first = prompt("interrupted", { id: "m-first" });
    expect(standing([first, said("The plan has ended."), prompt("completed"), said("Fixed.")], { lastTurn: { outcome: "finished", at: AFTER } }))
      .toEqual({ state: "answered", at: SENT_AT });
  });
});
