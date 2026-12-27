import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import type { ReviewSettings, TaskReviewRun, TaskReviewSnapshot, TaskReviewStreamEvent } from "../../../../shared/contracts/review";
import { lazyTranscriptRun, lazyTranscriptSnapshot } from "../../../../shared/review-transcript.js";
import * as httpTransport from "../transport/http";
import * as previewTransport from "../transport/preview";
import * as reviewTransport from "../transport/review";
import type { ChatSessionSummary } from "./chatClient";
import { TestNode, findOne, findOptional, installTestDom } from "./testDom";
import { TaskReviewPanel, applyReviewStreamEvent, mergeReviewSnapshot, olderReview } from "./TaskReviewPanel";

const byTestId = (root: TestNode, id: string) => findOne(root, (n) => n.getAttribute("data-testid") === id);
const byTestIdOptional = (root: TestNode, id: string) => findOptional(root, (n) => n.getAttribute("data-testid") === id);
function click(node: TestNode) {
  act(() => {
    node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  });
}
async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}
function createNdjsonStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(ctrl) { controller = ctrl; } });
  return {
    response: new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } }),
    push(event: TaskReviewStreamEvent) { controller.enqueue(encoder.encode(JSON.stringify(event) + "\n")); },
  };
}
/** A promise settled by hand, for an answer that is still on its way. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const SETTINGS: ReviewSettings = { rankedModels: ["codex:gpt-6.2-sol"], excludeAuthorProvider: true, verifyUiByDefault: false, instructions: "" };
const MODELS = [{ id: "codex:gpt-6.2-sol", label: "Codex · GPT-6.2 Sol" }];
const HEAD = "abcdef1234567890";
const OWN: ProjectChatMessage[] = [
  { id: "t1", role: "tool", title: "Read: src/cart.ts", text: "file contents", status: "completed" },
  { id: "a1", role: "assistant", text: "Reviewer transcript line: the total is rounded twice.", model: "codex:gpt-6.2-sol" },
];
const ASKED: ProjectChatMessage[] = [
  { id: "q1", role: "user", text: "Is it still there with per-line discounts?" },
  { id: "a2", role: "assistant", text: "Follow-up answer: yes, a cent of drift remains.", model: "codex:gpt-6.2-sol" },
];
function makeRun(overrides: Partial<TaskReviewRun> = {}): TaskReviewRun {
  return {
    id: "rev-2", round: 2, commitSha: HEAD, model: "codex:gpt-6.2-sol", authorModel: "claude:claude-opus-5-5", status: "completed",
    verdict: "changes_requested", summary: "Found one issue in the totals.",
    findings: [{ severity: "blocker", file: "src/cart.ts", line: 42, title: "Total is rounded twice", detail: "Round once, on the order." }],
    screenshots: [], messages: [...OWN, ...ASKED], startedAt: "2026-12-08T10:06:00Z", finishedAt: "2026-12-08T10:07:00Z",
    lane: "standard", recommendation: { action: "fix", reason: "One blocker to fix." },
    ...overrides,
  } as TaskReviewRun;
}
const NEWEST = makeRun();
const OLDER = makeRun({
  id: "rev-1", round: 1, commitSha: "1111111222222222", verdict: "approve", summary: "First pass was fine.", findings: [],
  messages: [{ id: "o1", role: "assistant", text: "Older round transcript line.", model: "codex:gpt-6.2-sol" }],
  startedAt: "2026-12-07T10:06:00Z", finishedAt: "2026-12-07T10:07:00Z",
});
const WHOLE: TaskReviewSnapshot = {
  latest: NEWEST, history: [NEWEST, OLDER], suggestedModel: "codex:gpt-6.2-sol", authorModel: "claude:claude-opus-5-5",
  headSha: HEAD, uiFilesTouched: false, stale: false, lane: "standard", suggestedLane: "standard", laneOverride: null,
};
const SHORT = lazyTranscriptSnapshot(WHOLE);
function makeTask(overrides: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return {
    id: "sess-1", title: "Cart totals", model: "claude:claude-opus-5-5", provider: "claude", kind: "task", branch: "task/cart-totals",
    folder: "/work/tasks/cart-totals", running: false, commits: 2, pr: null, landed: false, lastCommitModel: "claude:claude-opus-5-5",
    latestReview: null, createdAt: "2026-12-08T10:00:00Z", updatedAt: "2026-12-08T10:05:00Z",
    ...overrides,
  } as ChatSessionSummary;
}

let container: TestNode;
let root: Root | null = null;
const storageMap = new Map<string, string>();
beforeEach(() => {
  vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue({ state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" });
  vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(SETTINGS);
  storageMap.clear();
  ({ container } = installTestDom(storageMap));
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
function render(props: Partial<Parameters<typeof TaskReviewPanel>[0]> = {}) {
  root ??= createRoot(container as unknown as Element);
  act(() => {
    root!.render(<TaskReviewPanel project="orchard" session="sess-1" task={makeTask()} availableModels={MODELS} {...props} />);
  });
}
/** Mounts the panel on `snapshot`, delivered by the read and by the stream's first line as the Bridge does. */
async function open(snapshot: TaskReviewSnapshot, props: Partial<Parameters<typeof TaskReviewPanel>[0]> = {}) {
  const read = vi.spyOn(reviewTransport, "getTaskReview").mockResolvedValue(snapshot);
  const stream = createNdjsonStream();
  vi.spyOn(httpTransport, "requestBridge").mockResolvedValue(stream.response);
  render(props);
  await act(async () => {
    stream.push({ type: "snapshot", snapshot });
  });
  await flush();
  return { read, stream };
}
/** What the Review section reads before a transcript is opened (the toggle's arrow aside). */
const sectionText = () => ["review-verdict-pill", "review-summary", "review-findings", "review-followup-thread", "review-transcript-toggle", "review-history-select"]
  .map((id) => byTestId(container, id).textContent).join("\n").replace("▾", "▸");

describe("a review history read in its short form", () => {
  it("shows the same section as the whole history, and reads no transcript until one is opened", async () => {
    await open(WHOLE);
    const whole = sectionText();
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    const wholeTranscript = byTestId(container, "review-transcript-body").textContent;
    act(() => root?.unmount());
    root = null;
    vi.restoreAllMocks();
    vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue({ state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "" });
    vi.spyOn(reviewTransport, "getReviewSettings").mockResolvedValue(SETTINGS);
    ({ container } = installTestDom(storageMap));

    const transcript = vi.spyOn(reviewTransport, "getTaskReviewTranscript").mockResolvedValue(NEWEST.messages);
    await open(SHORT);
    expect(sectionText()).toBe(whole);
    expect(byTestId(container, "review-transcript-toggle").textContent).toContain("Review transcript (4 items)");
    expect(byTestId(container, "review-followup-thread").textContent).toContain("Follow-up answer: yes");
    expect(byTestId(container, "review-findings").textContent).toContain("src/cart.ts:42");
    expect(transcript).not.toHaveBeenCalled();

    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(transcript).toHaveBeenCalledTimes(1);
    expect(transcript.mock.calls[0]!.slice(0, 3)).toEqual(["orchard", "sess-1", "rev-2"]);
    // Opened, it reads exactly what the whole history's transcript reads.
    expect(byTestId(container, "review-transcript-body").textContent).toBe(wholeTranscript);
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Reviewer transcript line");
    expect(sectionText()).toBe(whole);
  });

  it("says it is loading, keeps a loaded transcript through later snapshots, and reads each run once", async () => {
    const answer = deferred<ProjectChatMessage[]>();
    const transcript = vi.spyOn(reviewTransport, "getTaskReviewTranscript").mockReturnValue(answer.promise);
    const { stream } = await open(SHORT);
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(byTestId(container, "review-transcript-loading").textContent).toBe("Loading transcript…");
    expect(byTestIdOptional(container, "review-transcript-body")).toBeUndefined();
    await act(async () => {
      answer.resolve(NEWEST.messages);
    });
    await flush();
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Reviewer transcript line");

    // The task's lane changes: the Bridge publishes a new short snapshot.
    await act(async () => {
      stream.push({ type: "snapshot", snapshot: { ...SHORT, laneOverride: "deep", lane: "deep" } });
    });
    await flush();
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Reviewer transcript line");
    expect(byTestIdOptional(container, "review-transcript-loading")).toBeUndefined();
    click(byTestId(container, "review-transcript-toggle"));
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(transcript).toHaveBeenCalledTimes(1);
  });

  it("reads an earlier round's transcript when that round is chosen and opened", async () => {
    const transcript = vi.spyOn(reviewTransport, "getTaskReviewTranscript").mockResolvedValue(OLDER.messages);
    await open(SHORT);
    const select = byTestId(container, "review-history-select");
    act(() => {
      select.value = "rev-1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(byTestId(container, "review-transcript-toggle").textContent).toContain("Review transcript (1 item)");
    if (byTestIdOptional(container, "review-transcript-body") === undefined && byTestIdOptional(container, "review-transcript-loading") === undefined) {
      click(byTestId(container, "review-transcript-toggle"));
    }
    await flush();
    expect(transcript.mock.calls.at(-1)!.slice(0, 3)).toEqual(["orchard", "sess-1", "rev-1"]);
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Older round transcript line");
  });

  it("says when a transcript could not be read and reads it again on Try again", async () => {
    const transcript = vi.spyOn(reviewTransport, "getTaskReviewTranscript")
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(NEWEST.messages);
    await open(SHORT);
    const before = sectionText();
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(byTestId(container, "review-transcript-error").textContent).toBe("Couldn’t load the review transcript.Try again");
    // The rest of the section is untouched by the failure.
    expect(sectionText()).toBe(before);
    click(byTestId(container, "review-transcript-retry"));
    await flush();
    expect(transcript).toHaveBeenCalledTimes(2);
    expect(byTestIdOptional(container, "review-transcript-error")).toBeUndefined();
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Reviewer transcript line");
  });

  it("drops a transcript still on its way when another task is opened", async () => {
    const answer = deferred<ProjectChatMessage[]>();
    const signals: AbortSignal[] = [];
    vi.spyOn(reviewTransport, "getTaskReviewTranscript").mockImplementation((_project, _session, _review, options) => {
      if (options?.signal) signals.push(options.signal);
      return answer.promise;
    });
    const { read } = await open(SHORT);
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(signals).toHaveLength(1);

    const other = makeRun({ id: "rev-9", summary: "The other task's review.", messages: [{ id: "x1", role: "assistant", text: "Other task transcript." }] });
    read.mockResolvedValue({ ...WHOLE, latest: other, history: [other] });
    render({ session: "sess-2", task: makeTask({ id: "sess-2", title: "Other task" }) });
    await flush();
    expect(signals[0]!.aborted).toBe(true);
    await act(async () => {
      answer.resolve(NEWEST.messages);
    });
    await flush();
    expect(byTestId(container, "review-summary").textContent).toContain("The other task's review.");
    expect(byTestIdOptional(container, "review-transcript-body")).toBeUndefined();
    expect(byTestIdOptional(container, "review-transcript-error")).toBeUndefined();
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Other task transcript.");
    expect(byTestId(container, "review-transcript-body").textContent).not.toContain("Reviewer transcript line");
  });

  it("draws a running review's messages as they arrive, with the earlier rounds short", async () => {
    const running = makeRun({ id: "rev-3", round: 3, status: "running", verdict: null, summary: "", findings: [], finishedAt: null, messages: [OWN[1]!] });
    const transcript = vi.spyOn(reviewTransport, "getTaskReviewTranscript").mockResolvedValue([]);
    const short = lazyTranscriptSnapshot({ ...WHOLE, latest: running, history: [running, NEWEST, OLDER] });
    expect(short.history[0]!.messagesOmitted).toBeUndefined();
    expect(short.history[1]!.messagesOmitted).toBe(2);
    const { stream } = await open(short);
    expect(byTestId(container, "review-live-stream").textContent).toContain("Reviewer transcript line");
    await act(async () => {
      stream.push({ type: "message", reviewId: "rev-3", mode: "replace", message: { id: "live-1", role: "assistant", text: "Live line one." } });
      stream.push({ type: "message", reviewId: "rev-3", mode: "append", message: { id: "live-1", role: "assistant", text: " And more." } });
    });
    await flush();
    expect(byTestId(container, "review-live-stream").textContent).toContain("Live line one. And more.");

    // It finishes: the status event carries the whole run, so its transcript opens without a read.
    const done = makeRun({ id: "rev-3", round: 3, messages: [OWN[1]!, { id: "live-1", role: "assistant", text: "Live line one. And more." }] });
    await act(async () => {
      stream.push({ type: "status", reviewId: "rev-3", status: "completed", run: done });
    });
    await flush();
    expect(byTestId(container, "review-transcript-toggle").textContent).toContain("Review transcript (2 items)");
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Live line one. And more.");
    expect(transcript).not.toHaveBeenCalled();
  });

  it("opens a whole history's transcript at once, as a Bridge without the short form sends it", async () => {
    const transcript = vi.spyOn(reviewTransport, "getTaskReviewTranscript").mockResolvedValue([]);
    await open(WHOLE);
    expect(byTestId(container, "review-transcript-toggle").textContent).toContain("Review transcript (4 items)");
    click(byTestId(container, "review-transcript-toggle"));
    await flush();
    expect(byTestId(container, "review-transcript-body").textContent).toContain("Reviewer transcript line");
    expect(transcript).not.toHaveBeenCalled();
  });
});

describe("reading the review again for the task's head", () => {
  it("does not read again when the status read names the head the snapshot already has", async () => {
    const { read } = await open(SHORT);
    expect(read).toHaveBeenCalledTimes(1);
    render({ statusHead: HEAD });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    // The task moves on: the snapshot on screen is of another head.
    render({ statusHead: "9999999888888888" });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    // Back to a head that was seen before, which the snapshot is still not of.
    read.mockResolvedValue({ ...SHORT, headSha: "9999999888888888" });
    render({ statusHead: "7777777666666666" });
    await flush();
    render({ statusHead: HEAD });
    await flush();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("lets the first read finish when the head arrives first, and reads again only if they differ", async () => {
    const first = deferred<TaskReviewSnapshot>();
    const read = vi.spyOn(reviewTransport, "getTaskReview").mockReturnValue(first.promise);
    const signals: AbortSignal[] = [];
    read.mockImplementation((_project, _session, options) => {
      if (options?.signal) signals.push(options.signal);
      return first.promise;
    });
    // The stream has not answered either.
    vi.spyOn(httpTransport, "requestBridge").mockReturnValue(new Promise<Response>(() => {}));
    render();
    await flush();
    render({ statusHead: HEAD });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(signals[0]!.aborted).toBe(false);
    await act(async () => {
      first.resolve(SHORT);
    });
    await flush();
    expect(byTestId(container, "review-summary").textContent).toContain("Found one issue");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads again when the first read answers for another head than the status read named", async () => {
    const first = deferred<TaskReviewSnapshot>();
    const read = vi.spyOn(reviewTransport, "getTaskReview").mockReturnValueOnce(first.promise).mockResolvedValue({ ...SHORT, headSha: "9999999888888888" });
    vi.spyOn(httpTransport, "requestBridge").mockReturnValue(new Promise<Response>(() => {}));
    render();
    await flush();
    render({ statusHead: "9999999888888888" });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      first.resolve(SHORT);
    });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("still reads again for a head when the first read failed", async () => {
    const read = vi.spyOn(reviewTransport, "getTaskReview").mockRejectedValueOnce(new Error("Failed to fetch")).mockResolvedValue(SHORT);
    vi.spyOn(httpTransport, "requestBridge").mockReturnValue(new Promise<Response>(() => {}));
    render();
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    render({ statusHead: HEAD });
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(byTestId(container, "review-summary").textContent).toContain("Found one issue");
  });
});

describe("review state merged from short and whole forms", () => {
  it("takes the newest run from the history when the short form sends it once", () => {
    const merged = mergeReviewSnapshot(null, SHORT);
    expect(merged.latest?.id).toBe("rev-2");
    expect(merged.history.map((run) => run.id)).toEqual(["rev-2", "rev-1"]);
    expect(merged.latest).toBe(merged.history[0]);
    expect(merged.latest?.messages).toEqual(ASKED);
  });

  it("keeps transcripts already held when a short form of the same runs arrives", () => {
    const merged = mergeReviewSnapshot(mergeReviewSnapshot(null, WHOLE), { ...SHORT, stale: true });
    expect(merged.stale).toBe(true);
    expect(merged.latest?.messages).toEqual(NEWEST.messages);
    expect(merged.latest?.messagesOmitted).toBeUndefined();
    expect(merged.history[1]?.messages).toEqual(OLDER.messages);
    // A new follow-up since: the held transcript stays in front of the newer answers.
    const more = [...ASKED, { id: "a3", role: "assistant" as const, text: "One more." }];
    const next = lazyTranscriptSnapshot({ ...WHOLE, latest: null, history: [makeRun({ revision: 2, messages: [...OWN, ...more] }), OLDER] });
    expect(mergeReviewSnapshot(merged, next).latest?.messages.map((m) => m.id)).toEqual(["t1", "a1", "q1", "a2", "a3"]);
  });

  it("does not keep a held transcript when a message the short form left out was changed in place", () => {
    const held = mergeReviewSnapshot(null, WHOLE);
    // Same messages, same count, same length of text: one character of an early message differs.
    const edited = makeRun({ messages: [OWN[0]!, { ...OWN[1]!, text: OWN[1]!.text!.replace("twice", "thrice").slice(0, OWN[1]!.text!.length) }, ...ASKED] });
    expect(edited.messages[1]!.text).toHaveLength(OWN[1]!.text!.length);
    const merged = mergeReviewSnapshot(held, lazyTranscriptSnapshot({ ...WHOLE, latest: null, history: [edited, OLDER] }));
    expect(merged.latest?.messagesOmitted).toBe(2);
    expect(merged.latest?.messages).toEqual(ASKED);
    // The round that did not change keeps its transcript.
    expect(merged.history[1]?.messages).toEqual(OLDER.messages);
  });

  it("counts a short run's messages in full when ordering two forms of one run", () => {
    const finished = lazyTranscriptRun(makeRun({ revision: 1 }));
    const reRunning = makeRun({ revision: 1, status: "running", finishedAt: null, messages: OWN });
    // Two messages are not more than the four the short run stands for.
    expect(olderReview(reRunning, finished)).toBe(true);
    expect(olderReview({ ...reRunning, messages: [...NEWEST.messages, OWN[0]!] }, finished)).toBe(false);
  });

  it("keeps a short run short when a status event arrives without messages", () => {
    const held = mergeReviewSnapshot(null, SHORT);
    const next = applyReviewStreamEvent(held, { type: "status", reviewId: "rev-2", status: "completed", run: makeRun({ revision: 3, messages: [], postedAt: "2026-12-08T11:00:00Z" }) });
    expect(next?.latest?.messages).toEqual(ASKED);
    expect(next?.latest?.messagesOmitted).toBe(2);
  });
});

describe("the review transport", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("asks for the short form by default and for the whole history on request", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => { urls.push(String(input)); return json(SHORT); }) as typeof fetch;
    await reviewTransport.getTaskReview("orchard", "sess-1", { fetchImpl, token: "t" });
    await reviewTransport.getTaskReview("orchard", "sess-1", { fetchImpl, token: "t", whole: true });
    expect(urls[0]).toMatch(/\/project-chat\/review\?project=orchard&session=sess-1&transcript=lazy$/);
    expect(urls[1]).toMatch(/\/project-chat\/review\?project=orchard&session=sess-1$/);
    expect(reviewTransport.taskReviewStreamUrl("orchard", "sess-1")).toMatch(/\/project-chat\/review\/stream\?project=orchard&session=sess-1&transcript=lazy$/);
  });

  it("reads one run's transcript from its own route", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => { urls.push(String(input)); return json({ reviewId: "rev-2", messages: NEWEST.messages }); }) as typeof fetch;
    expect(await reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-2", { fetchImpl, token: "t" })).toEqual(NEWEST.messages);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/\/project-chat\/review\/transcript\?project=orchard&session=sess-1&review=rev-2$/);
  });

  it("asks again for a transcript whose connection was lost, without reading the whole history", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (urls.length === 1) throw new TypeError("Failed to fetch");
      return json({ reviewId: "rev-2", messages: NEWEST.messages });
    }) as typeof fetch;
    expect(await reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-2", { fetchImpl, token: "t", retryDelaysMs: [0, 0] })).toEqual(NEWEST.messages);
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.includes("/project-chat/review/transcript?"))).toBe(true);
  });

  it("reads the whole history only after three lost transcript reads, or at once when the Bridge has no such route", async () => {
    for (const [failure, transcriptReads] of [["dropped", 3], ["missing", 1]] as const) {
      const urls: string[] = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        if (String(input).includes("/review/transcript")) {
          if (failure === "dropped") throw new TypeError("Failed to fetch");
          return json({ error: "Not found." }, 404);
        }
        return json(WHOLE);
      }) as typeof fetch;
      expect(await reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-1", { fetchImpl, token: "t", retryDelaysMs: [0, 0] })).toEqual(OLDER.messages);
      expect(urls).toHaveLength(transcriptReads + 1);
      expect(urls.slice(0, -1).every((url) => url.includes("/project-chat/review/transcript?"))).toBe(true);
      expect(urls.at(-1)).toMatch(/\/project-chat\/review\?project=orchard&session=sess-1$/);
    }
  });

  it("stops waiting to ask again when the caller drops the read", async () => {
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl = (async () => { calls++; throw new TypeError("Failed to fetch"); }) as typeof fetch;
    const reading = reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-2", { fetchImpl, token: "t", signal: controller.signal, retryDelaysMs: [60_000, 60_000] });
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 5));
    controller.abort();
    await expect(reading).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("fails when neither read has the run, and does not fall back after being dropped by the caller", async () => {
    const down = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
    await expect(reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-2", { fetchImpl: down, token: "t", retryDelaysMs: [0, 0] })).rejects.toThrow("Failed to fetch");
    const other = (async (input: RequestInfo | URL) => String(input).includes("/review/transcript") ? json({}, 404) : json({ ...WHOLE, latest: OLDER, history: [OLDER] })) as typeof fetch;
    await expect(reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-2", { fetchImpl: other, token: "t" })).rejects.toThrow("Couldn’t load the review transcript.");

    const controller = new AbortController();
    let calls = 0;
    const aborted = (async () => { calls++; controller.abort(); throw new DOMException("Aborted", "AbortError"); }) as typeof fetch;
    await expect(reviewTransport.getTaskReviewTranscript("orchard", "sess-1", "rev-2", { fetchImpl: aborted, token: "t", signal: controller.signal })).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
