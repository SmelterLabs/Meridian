import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as http from "./http";
import {
  LIVE_STREAM_WS_PATH,
  SOCKET_FAILURES_BEFORE_DOUBT,
  SOCKET_OPEN_TIMEOUT_MS,
  SOCKET_RETRY_AFTER_MS,
  openLiveStream,
  resetLiveStreamSocket,
  type LiveStreamSocketEnv,
} from "./liveStreamSocket";
import { bridgeRefusal } from "./liveStream";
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

type TestEnv = LiveStreamSocketEnv & { clock: { at: number }; bridge: { up: boolean; asked: number } };
function env(over: Partial<LiveStreamSocketEnv> = {}): TestEnv {
  const clock = { at: 1_000_000 };
  const bridge = { up: true, asked: 0 };
  return {
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    onHttp1: () => true,
    bridgeAnswers: async () => { bridge.asked++; return bridge.up; },
    now: () => clock.at,
    clock, bridge, ...over,
  };
}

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

  it("fetches the stream when the Bridge answers and the WebSocket still cannot be opened, and keeps fetching for a while", async () => {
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
    expect(request).toHaveBeenCalledWith(URL_, expect.objectContaining({ headers: { Accept: "application/x-ndjson" } }));
    // No further attempt at a socket that something between the page and the Bridge does not carry.
    await openLiveStream(URL_, signal(), e);
    expect(FakeSocket.opened).toHaveLength(2);
    e.clock.at += SOCKET_RETRY_AFTER_MS;
    void openLiveStream(URL_, signal(), e);
    expect(FakeSocket.opened).toHaveLength(3);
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

  it("on a page where the socket has worked, takes the first failed opens as the Bridge being away without asking", async () => {
    const e = env();
    await openOnce(e);
    for (let i = 0; i < SOCKET_FAILURES_BEFORE_DOUBT; i++) {
      const opening = openLiveStream(URL_, signal(), e);
      last().end(false);
      await expect(opening).rejects.toBeInstanceOf(TypeError);
    }
    expect(e.bridge.asked).toBe(0);
    expect(request).not.toHaveBeenCalled();
    // It keeps failing: now the Bridge is asked, and a Bridge that answers while the socket fails is believed.
    const opening = openLiveStream(URL_, signal(), e);
    last().end(false);
    await settle();
    expect(e.bridge.asked).toBe(1);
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
    expect(e.bridge.asked).toBe(0);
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

  it("leaves a token the Bridge no longer takes to the fetch, which renews it", async () => {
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

  it("asks the Bridge's open health route whether it is answering", async () => {
    vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol: "http/1.1" }] });
    vi.stubGlobal("WebSocket", FakeSocket);
    request.mockImplementation(async (url) => {
      if (url === "/health") throw new HttpTransportError("Daemon HTTP 503", 503);
      return fetched();
    });
    const opening = openLiveStream(URL_, signal());
    last().end(false);
    await expect(opening).rejects.toBeInstanceOf(TypeError);
    // Asked through the Bridge seam with no token, so a refusal cannot start a token renewal; the stream is not fetched.
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/health", expect.objectContaining({ cache: "no-store" }), { token: null });

    // A Bridge that answers: the socket is tried once more.
    request.mockImplementation(async () => fetched());
    void openLiveStream(URL_, signal()).catch(() => {});
    const before = FakeSocket.opened.length;
    last().end(false);
    await settle();
    expect(FakeSocket.opened.length).toBe(before + 1);
  });
});
