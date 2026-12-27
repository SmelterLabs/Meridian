import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectChatMessage } from "../../../../shared/contracts/project-chat.js";
import type { TaskReviewRun, TaskReviewSnapshot, TaskReviewStreamEvent } from "../../../../shared/contracts/review.js";
import {
  keepLoadedTranscript, lazyTranscriptRun, lazyTranscriptSnapshot, reviewMessageCount, reviewTranscriptKey, reviewTranscriptLead, withLoadedTranscript,
} from "../../../../shared/review-transcript.js";
import { createAccountBindingRegistry } from "../account-auth.js";
import { AccountStore, DurableAccountManager } from "../account-store.js";
import { ModelsCatalog } from "../models-catalog.js";
import { ProfilesStore } from "../profiles.js";
import { createBridgeServer } from "../server.js";
import { UsageRosterService } from "../usage/roster.js";
import { REVIEWS_DIR_NAME, reviewFileName } from "./review.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const tool = (id: string): ProjectChatMessage => ({ id, role: "tool", title: `Read: src/${id}.ts`, text: "x".repeat(2000), status: "completed" });
const reply = (id: string, text: string): ProjectChatMessage => ({ id, role: "assistant", model: "codex:model-r", text });
const question = (id: string, text: string): ProjectChatMessage => ({ id, role: "user", text });

function run(id: string, round: number, messages: ProjectChatMessage[], over: Partial<TaskReviewRun> = {}): TaskReviewRun {
  return {
    id, revision: 1, round, commitSha: "a".repeat(40), model: "codex:model-r", authorModel: "claude:model-a", status: "completed",
    verdict: "request_changes", summary: `Round ${round} summary.`,
    findings: [{ severity: "blocker", file: "src/cart.ts", line: 12, title: "Total is rounded twice", detail: "Round once, on the order." }],
    screenshots: [], messages, startedAt: `2026-01-0${round}T10:00:00.000Z`, finishedAt: `2026-01-0${round}T10:05:00.000Z`,
    effort: "standard", lane: "standard", recommendation: { action: "fix", reason: "One blocker." },
    ...over,
  } as TaskReviewRun;
}
const OWN = [reply("m1", "Reading the change."), tool("m2"), tool("m3"), reply("m4", "One blocker found.")];
const ASKED = [question("q1", "Is it still there with per-line discounts?"), reply("a1", "Yes."), tool("a2")];
const NEWEST = run("run-2", 2, [...OWN, ...ASKED]);
const OLDER = run("run-1", 1, [reply("o1", "Reading."), tool("o2"), reply("o3", "Looks fine.")], { verdict: "approve", findings: [] });
const WHOLE: TaskReviewSnapshot = {
  latest: NEWEST, history: [NEWEST, OLDER], suggestedModel: "codex:model-r", authorModel: "claude:model-a", headSha: "a".repeat(40),
  uiFilesTouched: false, stale: false, comparisonConfirmed: true, nextFallbackModel: null, suggestedEffort: "standard",
  suggestedLane: "standard", laneOverride: null, lane: "standard",
};
const withoutMessages = ({ messages: _messages, messagesOmitted: _omitted, messagesOmittedKey: _key, ...rest }: TaskReviewRun) => rest;

describe("the short form of a review history", () => {
  it("keeps the follow-up questions and answers and leaves out the reviewer's own transcript", () => {
    const short = lazyTranscriptRun(NEWEST);
    expect(short.messages).toEqual(ASKED);
    expect(short.messagesOmitted).toBe(OWN.length);
    expect(reviewMessageCount(short)).toBe(NEWEST.messages.length);
    // Every other field of the run is what it was: verdict, findings, round, lane, recommendation.
    expect(withoutMessages(short)).toEqual(withoutMessages(NEWEST));
  });

  it("leaves out everything of a run with no follow-up, and says how much", () => {
    const short = lazyTranscriptRun(OLDER);
    expect(short.messages).toEqual([]);
    expect(short.messagesOmitted).toBe(3);
    expect(reviewMessageCount(short)).toBe(3);
  });

  it("sends a run that is still reviewing whole, and one whose follow-up is running without its own transcript", () => {
    const reviewing = run("run-3", 3, OWN, { status: "running", verdict: null, finishedAt: null });
    expect(lazyTranscriptRun(reviewing)).toBe(reviewing);
    const asking = { ...NEWEST, followUpRunning: true };
    expect(lazyTranscriptRun(asking).messages).toEqual(ASKED);
  });

  it("changes nothing in a run with no messages, with a question first, or already short", () => {
    const empty = run("run-4", 4, []);
    expect(lazyTranscriptRun(empty)).toBe(empty);
    const asked = run("run-5", 5, ASKED);
    expect(lazyTranscriptRun(asked)).toBe(asked);
    const short = lazyTranscriptRun(NEWEST);
    expect(lazyTranscriptRun(short)).toBe(short);
    // A run read from a history saved without a message list.
    const old = { ...run("run-6", 6, []), messages: undefined } as unknown as TaskReviewRun;
    expect(lazyTranscriptRun(old)).toBe(old);
  });

  it("sends the newest run once and every other field of the snapshot as it was", () => {
    const short = lazyTranscriptSnapshot(WHOLE);
    expect(short.latest).toBeNull();
    expect(short.history.map(withoutMessages)).toEqual(WHOLE.history.map(withoutMessages));
    const { latest: _a, history: _b, ...rest } = short;
    const { latest: _c, history: _d, ...wholeRest } = WHOLE;
    expect(rest).toEqual(wholeRest);
    expect(JSON.stringify(short).length).toBeLessThan(JSON.stringify(WHOLE).length / 4);
    // Nothing of the whole snapshot is changed by making the short one.
    expect(WHOLE.latest).toBe(NEWEST);
    expect(NEWEST.messages).toHaveLength(OWN.length + ASKED.length);
    expect(NEWEST.messagesOmitted).toBeUndefined();
  });

  it("keeps a newest run that is not the first of the history, and leaves a task with no review alone", () => {
    const odd = { ...WHOLE, latest: NEWEST, history: [OLDER] };
    expect(lazyTranscriptSnapshot(odd).latest?.id).toBe("run-2");
    const none = { ...WHOLE, latest: null, history: [] };
    expect(lazyTranscriptSnapshot(none)).toBe(none);
    const unreadable = { ...WHOLE, history: undefined } as unknown as TaskReviewSnapshot;
    expect(lazyTranscriptSnapshot(unreadable)).toBe(unreadable);
  });

  it("puts a fetched transcript back exactly, keeping what the run shows since", () => {
    const short = lazyTranscriptRun(NEWEST);
    expect(withLoadedTranscript(short, NEWEST.messages)).toEqual(NEWEST);
    // A follow-up answer arrived on screen after the fetch was answered.
    const later = { ...short, messages: [...short.messages, reply("a3", "One more thing.")] };
    expect(withLoadedTranscript(later, NEWEST.messages).messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4", "q1", "a1", "a2", "a3"]);
    // The run lost messages from its front meanwhile: the fetched transcript is taken as it came.
    const trimmed = NEWEST.messages.slice(1);
    const taken = withLoadedTranscript(short, trimmed);
    expect(taken.messages).toEqual(trimmed);
    expect(taken.messagesOmitted).toBeUndefined();
    expect(withLoadedTranscript(NEWEST, [])).toBe(NEWEST);
  });

  it("keeps a transcript already on screen when a later short form of the run arrives", () => {
    const next = { ...lazyTranscriptRun(NEWEST), sentBackAt: "2026-01-02T11:00:00.000Z" };
    expect(keepLoadedTranscript(NEWEST, next)).toEqual({ ...NEWEST, sentBackAt: "2026-01-02T11:00:00.000Z" });
    // Not the same run, not loaded, or a different cut: the short form stands and is fetched when opened.
    expect(keepLoadedTranscript(OLDER, next)).toBe(next);
    expect(keepLoadedTranscript(lazyTranscriptRun(NEWEST), next)).toBe(next);
    expect(keepLoadedTranscript({ ...NEWEST, messages: NEWEST.messages.slice(1) }, next)).toBe(next);
    expect(keepLoadedTranscript(null, next)).toBe(next);
    expect(keepLoadedTranscript(OLDER, NEWEST)).toBe(NEWEST);
    expect(reviewTranscriptLead([])).toBe(0);
  });

  it("fingerprints what it leaves out, so a message changed in place is not mistaken for the one held", () => {
    const short = lazyTranscriptRun(NEWEST);
    expect(short.messagesOmittedKey).toBe(reviewTranscriptKey(NEWEST.messages, OWN.length));
    // The follow-ups are not part of it: a new answer leaves it as it was.
    expect(lazyTranscriptRun({ ...NEWEST, messages: [...NEWEST.messages, reply("a9", "More.")] }).messagesOmittedKey).toBe(short.messagesOmittedKey);
    const changes: ProjectChatMessage[][] = [
      [reply("m1", "Reading the chanGe."), ...OWN.slice(1)],
      [{ ...OWN[0]!, id: "m0" }, ...OWN.slice(1)],
      [OWN[0]!, { ...OWN[1]!, status: "failed" }, ...OWN.slice(2)],
      [OWN[0]!, { ...OWN[1]!, title: "Read: src/m9.ts" }, ...OWN.slice(2)],
      [OWN[0]!, OWN[2]!, OWN[1]!, OWN[3]!],
    ];
    for (const own of changes) {
      expect(own).toHaveLength(OWN.length);
      const edited = lazyTranscriptRun({ ...NEWEST, messages: [...own, ...ASKED] });
      expect(edited.messagesOmitted).toBe(short.messagesOmitted);
      expect(edited.messagesOmittedKey).not.toBe(short.messagesOmittedKey);
      // Held from before the change: not kept. Fetched from before the change: the fetched one is not spliced in.
      expect(keepLoadedTranscript(NEWEST, edited)).toBe(edited);
      expect(withLoadedTranscript(edited, NEWEST.messages).messages).toEqual(NEWEST.messages);
      expect(withLoadedTranscript(edited, [...own, ...ASKED]).messages).toEqual([...own, ...ASKED]);
    }
    // A short form from before the fingerprint is matched on the count, as it was.
    const { messagesOmittedKey: _key, ...unkeyed } = short;
    expect(keepLoadedTranscript(NEWEST, unkeyed)).toEqual(NEWEST);
  });
});

describe("review routes with and without the short form", () => {
  async function startBridge() {
    const appDataDir = makeTempDir("meridian-bridge-transcript-");
    const projectDir = makeTempDir("meridian-bridge-transcript-proj-");
    const taskDir = makeTempDir("meridian-bridge-transcript-task-");
    const regPath = join(appDataDir, "projects.json");
    writeFileSync(regPath, JSON.stringify([{ key: "proj", name: "Proj", folder: projectDir }]), "utf8");
    const key = "proj\u0000t-read";
    writeFileSync(join(appDataDir, "project-chat.json"), JSON.stringify({
      [key]: {
        provider: "claude", model: "claude:claude-opus-4-6", sessionId: "cli-1", messageCount: 0, lastAssistantMessageId: null,
        project: "proj", session: "t-read", kind: "task", title: "Transcript route test", root: projectDir, folder: taskDir,
        branch: "task/transcript-route", base: "main",
      },
    }), "utf8");
    mkdirSync(join(appDataDir, REVIEWS_DIR_NAME), { recursive: true });
    const historyFile = join(appDataDir, REVIEWS_DIR_NAME, reviewFileName(key));
    writeFileSync(historyFile, JSON.stringify([NEWEST, OLDER]), "utf8");
    const token = "test-transcript-token";
    const accountBindings = createAccountBindingRegistry([], { allowlistedRoots: [appDataDir] });
    const bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir, tokenFile: join(appDataDir, "daemon-token"), maxBodyBytes: 1024 * 1024, taskHome: join(appDataDir, "tasks") },
      token,
      registryPath: regPath,
      accountManager: new DurableAccountManager(new AccountStore(appDataDir)),
      accountBindings,
      profilesStore: new ProfilesStore(appDataDir, { log: () => {} }),
      usageRoster: new UsageRosterService({ bindings: accountBindings, fetch: async () => new Response("{}", { status: 500 }) }),
      modelsCatalog: new ModelsCatalog(appDataDir, { listOpencodeModels: async () => [], fetchJson: async () => ({ data: [] }), readNousKey: async () => undefined }),
      log: () => {},
    });
    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
    const get = (path: string, signal?: AbortSignal) => fetch(`${base}${path}`, { headers, ...(signal ? { signal } : {}) });
    return { bridge, base, headers, get, historyFile };
  }
  /** Reads NDJSON events from an open stream, one at a time. */
  function events(response: Response) {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    return async (): Promise<TaskReviewStreamEvent> => {
      for (;;) {
        const at = tail.indexOf("\n");
        if (at >= 0) {
          const line = tail.slice(0, at).trim();
          tail = tail.slice(at + 1);
          if (line) return JSON.parse(line) as TaskReviewStreamEvent;
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("The stream ended.");
        tail += decoder.decode(value, { stream: true });
      }
    };
  }
  const Q = "project=proj&session=t-read";

  it("answers whole as before without the parameter, and short with it", async () => {
    const { bridge, get, historyFile } = await startBridge();
    try {
      const wholeText = await (await get(`/project-chat/review?${Q}`)).text();
      const whole = JSON.parse(wholeText) as TaskReviewSnapshot;
      expect(whole.latest?.id).toBe("run-2");
      expect(whole.latest?.messages).toEqual(NEWEST.messages);
      expect(whole.history.map((item) => item.messages)).toEqual([NEWEST.messages, OLDER.messages]);
      expect(whole.history.some((item) => "messagesOmitted" in item)).toBe(false);
      const stored = readFileSync(historyFile, "utf8");

      const shortText = await (await get(`/project-chat/review?${Q}&transcript=lazy`)).text();
      const short = JSON.parse(shortText) as TaskReviewSnapshot;
      // Exactly the whole answer with the transcripts taken out: nothing else is added, lost or changed.
      expect(short).toEqual(JSON.parse(JSON.stringify(lazyTranscriptSnapshot(whole))));
      expect(short.latest).toBeNull();
      expect(short.history[0]!.messages).toEqual(ASKED);
      expect(short.history[0]!.messagesOmitted).toBe(OWN.length);
      expect(short.history[0]!.messagesOmittedKey).toBe(reviewTranscriptKey(NEWEST.messages, OWN.length));
      expect(wholeText).not.toContain("messagesOmittedKey");
      expect(short.history[0]!.findings).toEqual(whole.latest!.findings);
      expect(short.history[1]!.messages).toEqual([]);
      expect(shortText.length).toBeLessThan(wholeText.length / 3);

      // Asking for it short does not change what a whole read answers afterwards, or what is stored.
      expect(await (await get(`/project-chat/review?${Q}`)).json()).toEqual(whole);
      expect(readFileSync(historyFile, "utf8")).toBe(stored);
    } finally {
      await bridge.close();
    }
  });

  it("returns every message of one run, and refuses a run or task it does not know", async () => {
    const { bridge, base, get, historyFile } = await startBridge();
    try {
      await get(`/project-chat/review?${Q}`);
      const stored = readFileSync(historyFile, "utf8");
      const newest = await get(`/project-chat/review/transcript?${Q}&review=run-2`);
      expect(newest.status).toBe(200);
      expect(await newest.json()).toEqual({ reviewId: "run-2", messages: NEWEST.messages });
      expect(await (await get(`/project-chat/review/transcript?${Q}&review=run-1`)).json()).toEqual({ reviewId: "run-1", messages: OLDER.messages });
      expect((await get(`/project-chat/review/transcript?${Q}&review=nope`)).status).toBe(404);
      expect((await get(`/project-chat/review/transcript?${Q}`)).status).toBe(404);
      expect((await get("/project-chat/review/transcript?project=proj&session=t-none&review=run-2")).status).toBe(404);
      // Without the token it is refused like every other review route.
      expect((await fetch(`${base}/project-chat/review/transcript?${Q}&review=run-2`)).status).toBe(401);
      expect(readFileSync(historyFile, "utf8")).toBe(stored);
    } finally {
      await bridge.close();
    }
  });

  it("opens each stream in the form it asked for and keeps publishing in that form", async () => {
    const { bridge, base, headers, get } = await startBridge();
    const controller = new AbortController();
    try {
      const whole = (await (await get(`/project-chat/review?${Q}`)).json()) as TaskReviewSnapshot;
      const nextShort = events(await get(`/project-chat/review/stream?${Q}&transcript=lazy`, controller.signal));
      const nextWhole = events(await get(`/project-chat/review/stream?${Q}`, controller.signal));
      const firstShort = await nextShort();
      const firstWhole = await nextWhole();
      expect(firstWhole).toEqual({ type: "snapshot", snapshot: whole });
      expect(firstShort).toEqual({ type: "snapshot", snapshot: JSON.parse(JSON.stringify(lazyTranscriptSnapshot(whole))) });

      // A lane change publishes a snapshot to every open stream.
      const set = await fetch(`${base}/project-chat/review/lane`, { method: "POST", headers, body: JSON.stringify({ project: "proj", session: "t-read", lane: "deep" }) });
      expect(set.status).toBe(200);
      const laterShort = await nextShort();
      const laterWhole = await nextWhole();
      if (laterShort.type !== "snapshot" || laterWhole.type !== "snapshot") throw new Error("Expected a snapshot on both streams.");
      expect(laterWhole.snapshot.laneOverride).toBe("deep");
      expect(laterWhole.snapshot.latest?.messages).toEqual(NEWEST.messages);
      expect(laterShort.snapshot).toEqual(JSON.parse(JSON.stringify(lazyTranscriptSnapshot(laterWhole.snapshot))));
      expect(laterShort.snapshot.history[0]!.messagesOmitted).toBe(OWN.length);
    } finally {
      controller.abort();
      await bridge.close();
    }
  });
});
