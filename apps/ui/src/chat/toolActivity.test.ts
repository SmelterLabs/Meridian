import { describe, expect, it } from "vitest";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { groupTranscript, withoutSettledCommitWaits } from "./TranscriptView";
import {
  ACTIVITY_RENDER_LIMIT, canScrollBy, formatToolDuration, hiddenErrorsLabel, hiddenLines, isAtActivityEnd,
  moreLinesLabel, nextFollowing, parseToolTitle, scrollEdges, shownTools, toolState, wheelDeltaPx,
} from "./toolActivity";

const tool = (id: string, status = "completed"): ProjectChatMessage => ({ id, role: "tool", text: "", title: "Read: a.ts", status });

describe("the line that says a commit waits for an OK", () => {
  const wait = (id: string): ProjectChatMessage => ({ id, role: "notice", status: "commit-wait", text: "Waiting for your OK to commit (see Pull Request)." });
  const messages: ProjectChatMessage[] = [{ id: "u", role: "user", text: "go" }, wait("w1"), { id: "a", role: "assistant", text: "More." }, wait("w2"), { id: "n", role: "notice", text: "Committed 2 files." }];

  it("is shown once while the commit waits, and not at all once it is made", () => {
    expect(withoutSettledCommitWaits(messages, true).map((message) => message.id)).toEqual(["u", "a", "w2", "n"]);
    expect(withoutSettledCommitWaits(messages, false).map((message) => message.id)).toEqual(["u", "a", "n"]);
    const plain = messages.filter((message) => message.status !== "commit-wait");
    expect(withoutSettledCommitWaits(plain, true)).toBe(plain);
  });
});

describe("groupTranscript", () => {
  it("keeps the calls between two messages together, in order, and starts a new run after narration", () => {
    const items = groupTranscript([
      { id: "u", role: "user", text: "go" },
      tool("t1"), tool("t2"),
      { id: "a", role: "assistant", text: "Reading on." },
      tool("t3"),
      { id: "b", role: "assistant", text: "Done." },
    ]);
    expect(items.map((item) => item.kind === "tools" ? item.tools.map((t) => t.id) : item.message.id)).toEqual([
      "u", ["t1", "t2"], "a", ["t3"], "b",
    ]);
    // Only the first reply after the user's message carries the provider's name.
    expect(items.flatMap((item) => item.kind === "message" && item.message.role === "assistant" ? [item.showProvider] : []))
      .toEqual([true, false]);
  });
});

describe("a tool row", () => {
  it("splits a title into the tool's name and its key argument, shortening a path", () => {
    expect(parseToolTitle("Bash: git status -sb")).toEqual({ kind: "Bash", detail: "git status -sb", fullDetail: "git status -sb" });
    expect(parseToolTitle("Grep")).toEqual({ kind: "Grep", detail: "", fullDetail: "" });
    expect(parseToolTitle(undefined).kind).toBe("Tool");
    const read = parseToolTitle("Read: C:/projects/app/apps/ui/src/chat/ProjectChat.tsx");
    expect(read.fullDetail).toBe("C:/projects/app/apps/ui/src/chat/ProjectChat.tsx");
    expect(read.detail).toBe("chat/ProjectChat.tsx");
  });

  it("reads a call's state from its status, with anything unknown counted as finished", () => {
    expect(["running", "pending", "failed", "interrupted", "completed", undefined, "odd"].map((status) => toolState({ status })))
      .toEqual(["running", "running", "failed", "interrupted", "completed", "completed", "completed"]);
  });

  it("formats a duration the way a glance reads it, and shows none when none was recorded", () => {
    expect([400, 7_200, 9_960, 41_000, 133_000, 3_840_000].map(formatToolDuration))
      .toEqual(["0.4s", "7.2s", "10.0s", "41s", "2m 13s", "1h 4m"]);
    expect([undefined, -1, Number.NaN].map(formatToolDuration)).toEqual(["", "", ""]);
  });
});

describe("a long run of calls", () => {
  const ids = Array.from({ length: ACTIVITY_RENDER_LIMIT + 5 }, (_, index) => index);

  it("renders everything up to the limit", () => {
    const some = ids.slice(0, ACTIVITY_RENDER_LIMIT);
    expect(shownTools(some, ACTIVITY_RENDER_LIMIT, true)).toEqual({ shown: some, hidden: 0 });
  });

  it("keeps the newest rows while a call is running and the first rows once the run has settled", () => {
    const live = shownTools(ids, ACTIVITY_RENDER_LIMIT, true);
    expect([live.shown[0], live.shown.at(-1), live.hidden]).toEqual([5, ACTIVITY_RENDER_LIMIT + 4, 5]);
    const settled = shownTools(ids, ACTIVITY_RENDER_LIMIT, false);
    expect([settled.shown[0], settled.shown.at(-1), settled.hidden]).toEqual([0, ACTIVITY_RENDER_LIMIT - 1, 5]);
  });

  it("says how many rows one click adds and how many are not shown", () => {
    expect(moreLinesLabel(5, false)).toBe("Show 5 more lines (5 not shown)");
    expect(moreLinesLabel(412, true)).toBe("Show 300 earlier lines (412 not shown)");
  });
});

describe("the activity window", () => {
  const at = (scrollTop: number) => ({ scrollTop, scrollHeight: 500, clientHeight: 200 });

  it("scrolls only when its rows are taller than it, and knows which edges hide rows", () => {
    expect(scrollEdges({ scrollTop: 0, scrollHeight: 200, clientHeight: 200 })).toEqual({ scrollable: false, above: false, below: false });
    expect(scrollEdges({ scrollTop: 0, scrollHeight: 200, clientHeight: 0 }).scrollable).toBe(false);
    expect(scrollEdges(at(0))).toEqual({ scrollable: true, above: false, below: true });
    expect(scrollEdges(at(150))).toEqual({ scrollable: true, above: true, below: true });
    expect(scrollEdges(at(300))).toEqual({ scrollable: true, above: true, below: false });
  });

  it("follows its end until the reader scrolls back, and again once they return to it", () => {
    expect(isAtActivityEnd(at(290))).toBe(true);
    expect(isAtActivityEnd(at(280))).toBe(false);
    // A new row arrived underneath: the position did not move up, so it still follows.
    expect(nextFollowing(true, at(200), 200)).toBe(true);
    // The reader scrolled back.
    expect(nextFollowing(true, at(120), 200)).toBe(false);
    // Scrolling down short of the end does not resume by itself; reaching the end does.
    expect(nextFollowing(false, at(180), 120)).toBe(false);
    expect(nextFollowing(false, at(295), 180)).toBe(true);
    expect(nextFollowing(false, { scrollTop: 0, scrollHeight: 100, clientHeight: 200 }, 0)).toBe(true);
  });

  it("takes the wheel only while it can still move that way", () => {
    expect([canScrollBy(at(0), -40), canScrollBy(at(0), 40), canScrollBy(at(300), 40), canScrollBy(at(300), -40), canScrollBy(at(100), 0)])
      .toEqual([false, true, false, true, false]);
    expect([wheelDeltaPx(3, 0, 600), wheelDeltaPx(3, 1, 600), wheelDeltaPx(1, 2, 600)]).toEqual([3, 60, 600]);
  });

  it("counts the failed rows scrolled out of view on each side", () => {
    const boxes = [{ top: -60, height: 20 }, { top: -18, height: 20 }, { top: 90, height: 20 }, { top: 198, height: 20 }, { top: 260, height: 20 }];
    expect(hiddenLines(boxes, 200)).toEqual({ above: [0, 1], below: [3, 4] });
    expect([hiddenErrorsLabel(1, "above"), hiddenErrorsLabel(3, "below")]).toEqual(["1 error above", "3 errors below"]);
  });
});
