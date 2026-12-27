import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as chatClient from "../chat/chatClient";
import { loadAccountServiceTruth } from "../settings/accountClient";
import { requestBridge } from "./http";
import { getProfiles } from "./profiles";
import { PERIODIC_READ_TIMEOUT_MS, STATUS_READ_TIMEOUT_MS, readDeadline } from "./readDeadline";

/** A fetch that never answers, as a request on a connection that has silently stopped carrying data. */
function hung(): { fetchImpl: typeof fetch; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  const fetchImpl = ((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init!.signal!;
    signals.push(signal);
    signal.addEventListener("abort", () => reject(signal.reason));
  })) as typeof fetch;
  return { fetchImpl, signals };
}

describe("a read with a time limit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("localStorage", { getItem: () => "fixture-token" });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("gives up a request the Bridge never answers, which frees its connection", async () => {
    const { fetchImpl, signals } = hung();
    const reading = requestBridge("/project-chat/sessions?project=a", {}, { fetchImpl, timeoutMs: 1_000 });
    const failure = reading.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(999);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(await failure).toMatchObject({ name: "TimeoutError" });
  });

  it("gives up an answer whose body never finishes", async () => {
    let signal!: AbortSignal;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      signal = init!.signal!;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"sessions":['));
          signal.addEventListener("abort", () => controller.error(signal.reason));
        },
      }));
    }) as typeof fetch;
    const failure = requestBridge("/x", {}, { fetchImpl, timeoutMs: 1_000 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await failure).toMatchObject({ name: "TimeoutError" });
  });

  it("returns the same answer when the Bridge is in time, and leaves no timer behind", async () => {
    const fetchImpl = (async () => new Response('{"ok":true}', { status: 200, headers: { "Content-Type": "application/json", "X-Kept": "yes" } })) as typeof fetch;
    const response = await requestBridge("/x", {}, { fetchImpl, timeoutMs: 1_000 });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-kept")).toBe("yes");
    expect(await response.json()).toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    // An answer with no body stays one.
    const empty = await requestBridge("/x", {}, { fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch, timeoutMs: 1_000 });
    expect(empty.status).toBe(204);
  });

  it("still reports a refusal as the Bridge's own sentence", async () => {
    const fetchImpl = (async () => new Response('{"error":"Unknown project."}', { status: 404 })) as typeof fetch;
    await expect(requestBridge("/x", {}, { fetchImpl, timeoutMs: 1_000 })).rejects.toMatchObject({ message: "Unknown project.", status: 404 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops at once when the caller stops, with the caller's reason", async () => {
    const { fetchImpl, signals } = hung();
    const caller = new AbortController();
    const failure = requestBridge("/x", { signal: caller.signal }, { fetchImpl, timeoutMs: 60_000 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    expect(signals[0]!.aborted).toBe(true);
    expect(await failure).toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("turns an account read the Bridge never answers into the usual could-not-reach failure", async () => {
    const { fetchImpl, signals } = hung();
    const failure = loadAccountServiceTruth({ fetchImpl, baseUrl: "http://127.0.0.1:8740", timeoutMs: PERIODIC_READ_TIMEOUT_MS }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(PERIODIC_READ_TIMEOUT_MS);
    expect(signals[0]!.aborted).toBe(true);
    expect(await failure).toMatchObject({ code: "connection_failed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves the Settings account read under the caller's control beyond the poll deadline", async () => {
    const { fetchImpl, signals } = hung();
    const caller = new AbortController();
    const failure = loadAccountServiceTruth({ fetchImpl, baseUrl: "http://127.0.0.1:8740", signal: caller.signal }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(PERIODIC_READ_TIMEOUT_MS * 2);
    expect(signals[0]!.aborted).toBe(false);
    caller.abort();
    expect(await failure).toMatchObject({ name: "AbortError" });
  });

  it("has no limit unless one is asked for", async () => {
    const { fetchImpl, signals } = hung();
    void requestBridge("/project-chat/send", { method: "POST", body: "{}" }, { fetchImpl }).catch(() => {});
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeUndefined();
  });

  it("is a signal that aborts on its own or with the caller's", async () => {
    const own = readDeadline(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(own.signal.aborted).toBe(true);
    const caller = new AbortController();
    const tied = readDeadline(500, caller.signal);
    caller.abort();
    expect(tied.signal.aborted).toBe(true);
    const done = readDeadline(500);
    done.done();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done.signal.aborted).toBe(false);
  });
});

describe("which requests have a time limit", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("limits task list and profile polls while leaving one-off reads and writes untimed", async () => {
    const calls: { url: string; method: string; timeoutMs: number | undefined }[] = [];
    const http = await import("./http");
    vi.spyOn(http, "requestBridge").mockImplementation(async (url, init, options) => {
      calls.push({ url: String(url).split("?")[0]!, method: init.method ?? "GET", timeoutMs: options?.timeoutMs });
      return new Response(JSON.stringify(String(url).includes("/sessions") ? { ok: true, sessions: [] } : { ok: true, project: {} }));
    });
    await chatClient.listChatSessions("demo");
    await chatClient.listChatSessions("demo", undefined, { timeoutMs: PERIODIC_READ_TIMEOUT_MS });
    await getProfiles({ baseUrl: "http://127.0.0.1:8740" });
    await getProfiles({ baseUrl: "http://127.0.0.1:8740", timeoutMs: PERIODIC_READ_TIMEOUT_MS });
    await chatClient.fetchChatStatus("demo", "s1");
    await chatClient.shipChatPullRequest("demo", "s1").catch(() => {});
    await chatClient.createChatSession("demo", "A task", "claude:fixture").catch(() => {});
    for (const path of ["/sessions", "/profiles"]) {
      expect(calls.filter((call) => call.url.endsWith(path)).map((call) => call.timeoutMs)).toEqual([undefined, PERIODIC_READ_TIMEOUT_MS]);
    }
    expect(calls.find((call) => call.url.endsWith("/status"))?.timeoutMs).toBe(STATUS_READ_TIMEOUT_MS);
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) expect(post.timeoutMs, post.url).toBeUndefined();
  });
});
