import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as http from "./http";
import {
  LIVE_STREAM_WS_PATH,
  SOCKET_FAILURES_BEFORE_DOUBT,
  SOCKET_OPEN_TIMEOUT_MS,
  SOCKET_RECONNECT_TIMEOUT_MS,
  SOCKET_RECHECK_DELAYS_MS,
  openLiveStream,
  resetLiveStreamSocket,
  yieldFallbackOnStall,
  type LiveStreamSocketEnv,
} from "./liveStreamSocket";
import { bridgeRefusal, RECONNECT_DELAYS_MS } from "./liveStream";
import { ChatSession } from "../chat/chatClient";
import { HttpTransportError } from "./types";

/** A WebSocket the test drives: what the page did is recorded, what the Bridge does is called. */
class FakeSocket {
  static opened: FakeSocket[] = [];
  binaryType = "";
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { wasClean: boolean }) => void) | null = null;
  constructor(readonly url: string) { FakeSocket.opened.push(this); }
  close(): void { this.closed = true; }
  open(): void { this.onopen?.(); }
  head(status: number, body?: string): void { this.onmessage?.({ data: JSON.stringify({ status, ...(body === undefined ? {} : { body }) }) }); }
  bytes(text: string): void { this.onmessage?.({ data: new TextEncoder().encode(text).buffer }); }
  end(wasClean: boolean): void { this.onclose?.({ wasClean }); }
}

type TestEnv = LiveStreamSocketEnv & { page: { visible: boolean }; bridge: { up: boolean; asked: number } };
function env(over: Partial<LiveStreamSocketEnv> = {}): TestEnv {
  const page = { visible: true };
  const bridge = { up: true, asked: 0 };
  return {
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    onHttp1: () => true,
    bridgeAnswers: async () => { bridge.asked++; return bridge.up; },
    isVisible: () => page.visible,
    page, bridge, ...over,
  };
}
/** The sockets opened only to ask whether a socket reaches the Bridge. */
const probes = () => FakeSocket.opened.filter((socket) => new URL(socket.url).searchParams.get("probe") === "1");
/** A stream that never ends by itself, as a live stream does. */
const endless = () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("fetched\n")); } }));

async function readAll(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += decoder.decode(value, { stream: true });
  }
}

const URL_ = "/project-chat/stream?project=demo&session=s1&context=1";
const fetched = () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("fetched\n")); c.close(); } }));
const last = () => FakeSocket.opened.at(-1)!;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const signal = () => new AbortController().signal;
/** One stream opened over a socket, start to finish, so the page has seen the socket work. */
async function openOnce(e: TestEnv): Promise<void> {
  const opening = openLiveStream(URL_, signal(), e);
  last().open(); last().head(200);
  await (await opening).body!.cancel();
}

describe("a live stream carried over a WebSocket", () => {
  let request: ReturnType<typeof vi.fn<typeof http.requestBridge>>;
  beforeEach(() => {
    FakeSocket.opened = [];
    resetLiveStreamSocket();
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:8740", hostname: "127.0.0.1", port: "8740", origin: "http://127.0.0.1:8740", href: "http://127.0.0.1:8740/", pathname: "/" });
    vi.stubGlobal("localStorage", { getItem: () => "fixture token/+" });
    request = vi.fn<typeof http.requestBridge>(async () => fetched());
    vi.spyOn(http, "requestBridge").mockImplementation(request);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("asks the Bridge for the same route and query, with the token, and makes no HTTP request", async () => {
    const e = env();
    const opening = openLiveStream(URL_, signal(), e);
    const asked = new URL(last().url);
    expect(`${asked.protocol}//${asked.host}${asked.pathname}`).toBe(`ws://127.0.0.1:8740${LIVE_STREAM_WS_PATH}`);
    expect(asked.searchParams.get("token")).toBe("fixture token/+");
    expect(asked.searchParams.get("path")).toBe(URL_);
    last().open(); last().head(200);
    await opening;
    expect(request).not.toHaveBeenCalled();
    expect(e.bridge.asked).toBe(0);
  });

  it("delivers the bytes of the stream in the order sent, keep-alive lines included, and ends when the Bridge ends it", async () => {
    const opening = openLiveStream(URL_, signal(), env());
    last().open(); last().head(200);
    const { body } = await opening;
    last().bytes('{"type":"snapshot"}\n'); last().bytes("\n"); last().bytes('{"type":"mess'); last().bytes('age"}\n');
    last().end(true);
    expect(await readAll(body!)).toBe('{"type":"snapshot"}\n\n{"type":"message"}\n');
  });

  it("fails the read when the connection is lost, as a fetched stream does", async () => {
    const opening = openLiveStream(URL_, signal(), env());
    last().open(); last().head(200);
    const { body } = await opening;
    last().bytes("a\n"); last().end(false);
    await expect(readAll(body!)).rejects.toBeInstanceOf(TypeError);
  });

  it("gives a refusal the same error a refused fetch gives", async () => {
    const refusal = JSON.stringify({ error: "Too many project chat streams." });
    const viaFetch = await http.errorFromResponse(new Response(refusal, { status: 429 }));
    const opening = openLiveStream(URL_, signal(), env());
    last().open(); last().head(429, refusal);
    const failure = await opening.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpTransportError);
    expect(failure).toMatchObject({ message: viaFetch.message, status: 429, body: viaFetch.body });
    // The sentence is shown to the person and is not retried by timer.
    expect(bridgeRefusal(failure)).toBe("Too many project chat streams.");
    expect(last().closed).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it("fetches the stream when the Bridge answers and the WebSocket still cannot be opened, and keeps fetching", async () => {
    const e = env();
    const opening = openLiveStream(URL_, signal(), e);
    last().end(false);
    await settle();
    // The Bridge was asked, it answered, and the socket was tried once more before being given up.
    expect(e.bridge.asked).toBe(1);
    expect(FakeSocket.opened).toHaveLength(2);
    expect(request).not.toHaveBeenCalled();
    last().end(false);
    expect(await readAll((await opening).body!)).toBe("fetched\n");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(URL_, expect.objectContaining({ cache: "no-store", headers: { Accept: "application/x-ndjson" } }));
    // No further stream is tried on a socket that something between the page and the Bridge does not carry.
    await openLiveStream(URL_, signal(), e);
    expect(FakeSocket.opened).toHaveLength(2);
    expect(request).toHaveBeenLastCalledWith(URL_, expect.objectContaining({ cache: "no-store" }));
  });

  describe("a stream fetched in place of a socket", () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    /** Opens a stream with the socket refused twice while the Bridge answers: it is fetched. */
    async function fallBack(e: TestEnv) {
      request.mockImplementation(async () => endless());
      const opening = openLiveStream(URL_, signal(), e);
      last().end(false);
      await tick(0);
      last().end(false);
      const reader = (await opening).body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("fetched\n");
      return reader;
    }

    it("is moved back onto a socket when one opens: the fetched stream ends, and the reopen uses the socket", async () => {
      const e = env();
      const reader = await fallBack(e);
      const pending = reader.read();
      await tick(SOCKET_RECHECK_DELAYS_MS[0]! - 1);
      expect(probes()).toHaveLength(0);
      await tick(1);
      // The question names no route, and carries the token.
      expect(probes()).toHaveLength(1);
      const asked = new URL(probes()[0]!.url);
      expect(asked.pathname).toBe(LIVE_STREAM_WS_PATH);
      expect([...asked.searchParams.keys()].sort()).toEqual(["probe", "token"]);
      probes()[0]!.open(); probes()[0]!.head(204, "");
      await expect(pending).rejects.toBeInstanceOf(TypeError);
      expect(probes()[0]!.closed).toBe(true);
      const before = FakeSocket.opened.length;
      const reopened = openLiveStream(URL_, signal(), e);
      expect(FakeSocket.opened).toHaveLength(before + 1);
      expect(new URL(last().url).searchParams.get("path")).toBe(URL_);
      last().open(); last().head(200);
      await reopened;
      // Nothing is left to move: no further questions.
      await tick(SOCKET_RECHECK_DELAYS_MS.at(-1)! * 3);
      expect(probes()).toHaveLength(1);
    });

    it("gives one connection back only when a list poll and a small read are both stuck", async () => {
      const e = env();
      const reader = await fallBack(e);
      const second = await openLiveStream(URL_, signal(), e);
      const other = second.body!.getReader();
      await other.read();
      const ended = vi.fn();
      const pending = reader.read().catch(ended);

      // A slow list alone leaves the stream alone.
      request.mockResolvedValueOnce(new Response("{}"));
      yieldFallbackOnStall(4_000);
      await tick(5_000);
      expect(request.mock.calls.at(-1)![0]).toBe("/health");
      expect(ended).not.toHaveBeenCalled();
      const stuck = () => request.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      }));
      stuck();
      const stop = yieldFallbackOnStall(4_000)!;
      await tick(4_500);
      stop();
      await tick(500);
      expect(ended).not.toHaveBeenCalled();
      stuck();
      yieldFallbackOnStall(4_000);
      await tick(5_000);
      expect(ended).toHaveBeenCalledWith(expect.any(TypeError));
      await pending;
      // The other stream was not interrupted.
      await other.cancel();
      expect(yieldFallbackOnStall(4_000)).toBeUndefined();
    });

    it("reconnects chat from a fresh socket snapshot when the probe interrupts a partial event", async () => {
      vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol: "http/1.1" }] });
      vi.stubGlobal("WebSocket", FakeSocket);
      const snapshot = { type: "snapshot", messages: [], model: "demo", models: [], turnId: null, interrupting: false, permission: null };
      const cancel = vi.fn();
      request.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify(snapshot) + '\n{"type":"list-changed","project":"alpha"}\n{"type":"mess')); },
        cancel,
      })));
      const changed = vi.fn();
      const chat = new ChatSession("demo", () => true, "main", undefined, changed);
      try {
        chat.connect();
        const first = last();
        const path = new URL(first.url).searchParams.get("path");
        expect(path).toContain("list=1");
        expect(path).toContain("images=ref");
        first.open(); first.end(false); // No status frame, so the stream falls back to fetch.
        await tick(0);
        expect(chat.getState().connection).toBe("connected");
        expect(request.mock.calls[0]![0]).toBe(path);
        expect(changed.mock.calls).toEqual([["alpha"]]);
        await tick(SOCKET_RECHECK_DELAYS_MS[0]!);
        const probe = probes()[0]!;
        probe.open(); probe.head(204);
        await tick(0);
        expect(cancel).toHaveBeenCalledOnce();
        expect(chat.getState().connection).toBe("reconnecting");
        await tick(RECONNECT_DELAYS_MS[0]!);
        expect(last().url).toBe(first.url);
        last().open(); last().head(200);
        const messages = [{ id: "reply", role: "assistant", text: "Complete reply" }];
        last().bytes(JSON.stringify({ ...snapshot, messages }) + "\n");
        await tick(0);
        expect(chat.getState()).toMatchObject({ connection: "connected", messages });
        last().bytes('{"type":"list-changed","project":"beta"}\n');
        await tick(0);
        expect(changed.mock.calls).toEqual([["alpha"], ["beta"]]);
      } finally {
        chat.close();
      }
    });

    it("asks again on a bounded schedule while the socket stays refused, and leaves the fetched stream alone", async () => {
      const e = env();
      const reader = await fallBack(e);
      let ended = false;
      void reader.read().then(() => { ended = true; });
      const waits = [...SOCKET_RECHECK_DELAYS_MS, SOCKET_RECHECK_DELAYS_MS.at(-1)!, SOCKET_RECHECK_DELAYS_MS.at(-1)!];
      expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
      for (const [i, wait] of waits.entries()) {
        await tick(wait - 1);
        expect(probes(), `before check ${i + 1}`).toHaveLength(i);
        await tick(1);
        expect(probes()).toHaveLength(i + 1);
        probes().at(-1)!.end(false);
        await tick(0);
      }
      expect(ended).toBe(false);
      // And streams opened meanwhile are fetched, without touching a socket.
      const sockets = FakeSocket.opened.length;
      await openLiveStream(URL_, signal(), e);
      expect(FakeSocket.opened).toHaveLength(sockets);
    });

    it("gives up a question that gets no answer in time, and asks again later", async () => {
      const e = env();
      await fallBack(e);
      await tick(SOCKET_RECHECK_DELAYS_MS[0]!);
      expect(probes()).toHaveLength(1);
      await tick(SOCKET_OPEN_TIMEOUT_MS);
      expect(probes()[0]!.closed).toBe(true);
      await tick(SOCKET_RECHECK_DELAYS_MS[1]!);
      expect(probes()).toHaveLength(2);
    });

    it("does not take a refusal as a socket that works", async () => {
      const e = env();
      const reader = await fallBack(e);
      let ended = false;
      void reader.read().then(() => { ended = true; });
      await tick(SOCKET_RECHECK_DELAYS_MS[0]!);
      probes()[0]!.open(); probes()[0]!.head(400, "");
      await tick(0);
      expect(ended).toBe(false);
    });

    it("leaves a hidden page's streams as they are, and asks once the page is seen again", async () => {
      const e = env();
      await fallBack(e);
      e.page.visible = false;
      await tick(SOCKET_RECHECK_DELAYS_MS[0]! * 4);
      expect(probes()).toHaveLength(0);
      e.page.visible = true;
      await tick(SOCKET_RECHECK_DELAYS_MS[0]!);
      expect(probes()).toHaveLength(1);
    });

    it("stops asking once the fetched stream is let go and the socket was never given up", async () => {
      const e = env();
      request.mockImplementation(async () => endless());
      // The socket opened and the Bridge ended it before answering: fetched, with the socket still trusted.
      const opening = openLiveStream(URL_, signal(), e);
      last().open(); last().end(false);
      const reader = (await opening).body!.getReader();
      await reader.cancel();
      await tick(SOCKET_RECHECK_DELAYS_MS.at(-1)! * 2);
      expect(probes()).toHaveLength(0);
    });

    it("moves a stream that was fetched after an early end back at the first check", async () => {
      const e = env();
      request.mockImplementation(async () => endless());
      const opening = openLiveStream(URL_, signal(), e);
      last().open(); last().end(false);
      const reader = (await opening).body!.getReader();
      await reader.read();
      const pending = reader.read();
      await tick(SOCKET_RECHECK_DELAYS_MS[0]!);
      probes()[0]!.open(); probes()[0]!.head(204, "");
      await expect(pending).rejects.toBeInstanceOf(TypeError);
    });

    it("passes a fetched stream's bytes, end and failure through unchanged", async () => {
      const e = env();
      let source!: ReadableStreamDefaultController<Uint8Array>;
      request.mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start(c) { source = c; } })));
      const opening = openLiveStream(URL_, signal(), e);
      last().open(); last().end(false);
      const reader = (await opening).body!.getReader();
      source.enqueue(new TextEncoder().encode("a\n")); source.enqueue(new TextEncoder().encode("b\n"));
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("a\n");
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("b\n");
      source.error(new TypeError("network error"));
      await expect(reader.read()).rejects.toBeInstanceOf(TypeError);
    });
  });

  it("uses the socket when it only failed because the Bridge was just coming back", async () => {
    const e = env();
    const opening = openLiveStream(URL_, signal(), e);
    last().end(false);
    await settle();
    last().open(); last().head(200);
    const { body } = await opening;
    last().bytes("over the socket\n"); last().end(true);
    expect(await readAll(body!)).toBe("over the socket\n");
    expect(request).not.toHaveBeenCalled();
    // Nothing was given up: the next stream goes straight to the socket.
    void openLiveStream(URL_, signal(), e);
    expect(FakeSocket.opened).toHaveLength(3);
  });

  it("reports a Bridge that is away as a failed open, fetches nothing, and tries the socket again next time", async () => {
    const e = env();
    e.bridge.up = false;
    const opening = openLiveStream(URL_, signal(), e);
    last().end(false);
    const failure = await opening.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    // A network failure: reopened by timer, with no sentence to show.
    expect(bridgeRefusal(failure)).toBe("");
    expect(request).not.toHaveBeenCalled();
    expect(FakeSocket.opened).toHaveLength(1);
    void openLiveStream(URL_, signal(), e).catch(() => {});
    expect(FakeSocket.opened).toHaveLength(2);
  });

  it("checks credentials but keeps trusting a working socket through the first failed opens", async () => {
    const e = env();
    await openOnce(e);
    for (let i = 0; i < SOCKET_FAILURES_BEFORE_DOUBT; i++) {
      const opening = openLiveStream(URL_, signal(), e);
      last().end(false);
      await expect(opening).rejects.toBeInstanceOf(TypeError);
    }
    expect(e.bridge.asked).toBe(SOCKET_FAILURES_BEFORE_DOUBT);
    expect(request).not.toHaveBeenCalled();
    // It keeps failing despite a valid token, so try once more before fetching.
    const opening = openLiveStream(URL_, signal(), e);
    last().end(false);
    await settle();
    expect(e.bridge.asked).toBe(SOCKET_FAILURES_BEFORE_DOUBT + 1);
    last().end(false);
    expect(await readAll((await opening).body!)).toBe("fetched\n");
  });

  it("starts the count again once a socket opens", async () => {
    const e = env();
    await openOnce(e);
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < SOCKET_FAILURES_BEFORE_DOUBT; i++) {
        const opening = openLiveStream(URL_, signal(), e);
        last().end(false);
        await expect(opening).rejects.toBeInstanceOf(TypeError);
      }
      await openOnce(e);
    }
    expect(e.bridge.asked).toBe(3 * SOCKET_FAILURES_BEFORE_DOUBT);
    expect(request).not.toHaveBeenCalled();
  });

  it("gives up a WebSocket that does not open in time, twice, and fetches instead", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opening = openLiveStream(URL_, signal(), env());
    await vi.advanceTimersByTimeAsync(SOCKET_OPEN_TIMEOUT_MS);
    expect(FakeSocket.opened[0]!.closed).toBe(true);
    expect(FakeSocket.opened).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SOCKET_OPEN_TIMEOUT_MS);
    expect(await readAll((await opening).body!)).toBe("fetched\n");
    expect(last().closed).toBe(true);
  });

  it.each([true, false])("allows a throttled final reconnect, with a bound (opens: %s)", async (opens) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const e = env();
    await openOnce(e);
    for (let i = 0; i < SOCKET_FAILURES_BEFORE_DOUBT; i++) {
      const failure = expect(openLiveStream(URL_, signal(), e)).rejects.toBeInstanceOf(TypeError);
      await vi.advanceTimersByTimeAsync(SOCKET_OPEN_TIMEOUT_MS);
      await failure;
    }
    const opening = openLiveStream(URL_, signal(), e);
    await vi.advanceTimersByTimeAsync(SOCKET_OPEN_TIMEOUT_MS);
    const retry = last();
    await vi.advanceTimersByTimeAsync(SOCKET_RECONNECT_TIMEOUT_MS - 1);
    expect(retry.closed).toBe(false);
    expect(request).not.toHaveBeenCalled();
    if (opens) {
      retry.open(); retry.head(200);
      await (await opening).body!.cancel();
      expect(request).not.toHaveBeenCalled();
    } else {
      await vi.advanceTimersByTimeAsync(1);
      expect(retry.closed).toBe(true);
      expect(await readAll((await opening).body!)).toBe("fetched\n");
    }
  });

  it("does not wait on a slow Bridge once the WebSocket is open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const opening = openLiveStream(URL_, signal(), env());
    last().open();
    await vi.advanceTimersByTimeAsync(SOCKET_OPEN_TIMEOUT_MS * 10);
    last().head(200);
    await opening;
    expect(request).not.toHaveBeenCalled();
  });

  it("fetches when the socket ends before the Bridge answered, without giving the WebSocket up", async () => {
    const e = env();
    const opening = openLiveStream(URL_, signal(), e);
    last().open(); last().end(false);
    expect(await readAll((await opening).body!)).toBe("fetched\n");
    expect(e.bridge.asked).toBe(0);
    void openLiveStream(URL_, signal(), e);
    expect(FakeSocket.opened).toHaveLength(2);
  });

  it("leaves a 401 status frame after upgrade to the fetch", async () => {
    const opening = openLiveStream(URL_, signal(), env());
    last().open(); last().head(401, '{"error":"Unauthorized"}');
    expect(await readAll((await opening).body!)).toBe("fetched\n");
  });

  it("closes the socket when the open is aborted, before or after the stream started", async () => {
    const early = new AbortController();
    const opening = openLiveStream(URL_, early.signal, env());
    const first = last();
    early.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(first.closed).toBe(true);
    expect(request).not.toHaveBeenCalled();

    const late = new AbortController();
    const second = openLiveStream(URL_, late.signal, env());
    last().open(); last().head(200);
    const { body } = await second;
    late.abort();
    expect(last().closed).toBe(true);
    await expect(readAll(body!)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops at an abort while the Bridge is being asked, opening nothing more", async () => {
    const abort = new AbortController();
    let answer!: (up: boolean) => void;
    const e = env({ bridgeAnswers: () => new Promise<boolean>((resolve) => { answer = resolve; }) });
    const opening = openLiveStream(URL_, abort.signal, e);
    last().end(false);
    await settle();
    abort.abort();
    answer(false);
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(FakeSocket.opened).toHaveLength(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("closes the socket when the reader lets go of the body", async () => {
    const opening = openLiveStream(URL_, signal(), env());
    last().open(); last().head(200);
    const { body } = await opening;
    await body!.getReader().cancel();
    expect(last().closed).toBe(true);
  });

  it("names the Bridge's own route behind a mounted page", async () => {
    vi.stubGlobal("location", { protocol: "https:", host: "cockpit.example", hostname: "cockpit.example", port: "", origin: "https://cockpit.example", href: "https://cockpit.example/chat/", pathname: "/chat/" });
    void openLiveStream("/chat/project-chat/review/stream?project=demo&session=s1", signal(), env());
    const asked = new URL(last().url);
    expect(`${asked.protocol}//${asked.host}${asked.pathname}`).toBe("wss://cockpit.example/chat/live-ws");
    expect(asked.searchParams.get("path")).toBe("/project-chat/review/stream?project=demo&session=s1");
  });

  it.each([
    ["the page came over HTTP/2 or HTTP/3", () => env({ onHttp1: () => false }), URL_],
    ["there is no WebSocket", () => env({ WebSocket: undefined }), URL_],
    ["the stream is on another origin", () => env(), "http://127.0.0.1:9999/project-chat/stream?project=demo"],
  ])("fetches exactly as before when %s", async (_why, makeEnv, url) => {
    const e = makeEnv();
    expect(await readAll((await openLiveStream(url, signal(), e)).body!)).toBe("fetched\n");
    expect(FakeSocket.opened).toHaveLength(0);
    expect(e.bridge.asked).toBe(0);
    expect(request).toHaveBeenCalledWith(url, expect.objectContaining({ headers: { Accept: "application/x-ndjson" } }));
    expect(request.mock.calls[0]![1].cache).toBeUndefined();
  });

  it("returns the fetch's own promise where the stream is fetched as before", () => {
    const pending = new Promise<Response>(() => {});
    request.mockReturnValue(pending);
    expect(openLiveStream(URL_, signal(), env({ onHttp1: () => false }))).toBe(pending);
  });

  it("fetches exactly as before when the browser holds no token", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    await openLiveStream(URL_, signal(), env());
    expect(FakeSocket.opened).toHaveLength(0);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("uses the WebSocket only where the browser says the page is on HTTP/1.x", async () => {
    const entries = vi.fn<() => unknown[]>();
    vi.stubGlobal("performance", { getEntriesByType: entries });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const opens = async (): Promise<boolean> => {
      const before = FakeSocket.opened.length;
      void openLiveStream(URL_, signal()).catch(() => {});
      await settle();
      return FakeSocket.opened.length > before;
    };
    entries.mockReturnValue([{ nextHopProtocol: "http/1.1" }]);
    expect(await opens()).toBe(true);
    entries.mockReturnValue([{ nextHopProtocol: "h2" }]);
    expect(await opens()).toBe(false);
    entries.mockReturnValue([{ nextHopProtocol: "h3" }]);
    expect(await opens()).toBe(false);
    // A page shown from the cache names no protocol: plain http is HTTP/1.x in every browser.
    entries.mockReturnValue([{ nextHopProtocol: "" }]);
    expect(await opens()).toBe(true);
    vi.stubGlobal("location", { protocol: "https:", host: "cockpit.example", origin: "https://cockpit.example", href: "https://cockpit.example/", pathname: "/" });
    expect(await opens()).toBe(false);
    // Not a browser page at all.
    entries.mockReturnValue([]);
    expect(await opens()).toBe(false);
  });

  it("retries a refused handshake immediately with a refreshed token, without fetching the stream", async () => {
    vi.restoreAllMocks();
    vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol: "http/1.1" }] });
    vi.stubGlobal("WebSocket", FakeSocket);
    let token: string | null = "old";
    vi.stubGlobal("localStorage", {
      getItem: () => token, removeItem: () => { token = null; },
      setItem: (_key: string, value: string) => { token = value; },
    });
    const calls: [string, string | null][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url, location.href).pathname;
      const auth = new Headers(init.headers).get("Authorization");
      calls.push([path, auth]);
      if (path === "/token-bootstrap") return Response.json({ token: "fresh" });
      return Response.json({}, { status: auth === "Bearer fresh" ? 200 : 401 });
    });
    await openOnce(env());
    const opening = openLiveStream(URL_, signal());
    expect(new URL(last().url).searchParams.get("token")).toBe("old");
    last().end(false); // No open event or status frame when the handshake itself is refused.
    await settle();
    expect(calls).toEqual([["/health", "Bearer old"], ["/token-bootstrap", null], ["/health", "Bearer fresh"]]);
    expect(new URL(last().url).searchParams.get("token")).toBe("fresh");
    last().open(); last().head(200);
    await (await opening).body!.cancel();
    await openOnce(env());
    expect(calls).toHaveLength(3);
  });

  it("keeps the socket available if the first handshake with the new token also fails", async () => {
    const e = env({ bridgeAnswers: async () => {
      vi.stubGlobal("localStorage", { getItem: () => "replacement" });
      return true;
    } });
    const opening = openLiveStream(URL_, signal(), e);
    last().end(false);
    await settle();
    expect(new URL(last().url).searchParams.get("token")).toBe("replacement");
    last().end(false);
    await expect(opening).rejects.toBeInstanceOf(TypeError);
    await openOnce(e);
    expect(FakeSocket.opened).toHaveLength(3);
    expect(request).not.toHaveBeenCalled();
  });

  it("passes through a health check that still requires sign-in without blocking sockets", async () => {
    vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol: "http/1.1" }] });
    vi.stubGlobal("WebSocket", FakeSocket);
    const refusal = new HttpTransportError("Unauthorized", 401, { error: "Unauthorized" });
    request.mockRejectedValueOnce(refusal);
    const opening = openLiveStream(URL_, signal());
    last().end(false);
    await expect(opening).rejects.toBe(refusal);
    expect(FakeSocket.opened).toHaveLength(1);
    await openOnce(env());
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("asks the Bridge's health route with the current token", async () => {
    vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol: "http/1.1" }] });
    vi.stubGlobal("WebSocket", FakeSocket);
    request.mockImplementation(async (url) => {
      if (url === "/health") throw new HttpTransportError("Daemon HTTP 503", 503);
      return fetched();
    });
    const opening = openLiveStream(URL_, signal());
    last().end(false);
    await expect(opening).rejects.toBeInstanceOf(TypeError);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/health", expect.objectContaining({ cache: "no-store" }), { timeoutMs: http.PERIODIC_READ_TIMEOUT_MS });

    // A Bridge that answers: the socket is tried once more.
    request.mockImplementation(async () => fetched());
    void openLiveStream(URL_, signal()).catch(() => {});
    const before = FakeSocket.opened.length;
    last().end(false);
    await settle();
    expect(FakeSocket.opened.length).toBe(before + 1);
  });
});
