import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePage } from "./liveStream.fixture";
import { LiveStream, STREAM_STABLE_MS, STREAM_STALE_MS, bridgeRefusal } from "./liveStream";
import { HttpTransportError } from "./types";

/** One opened stream, as the test controls it. */
interface Opened {
  signal: AbortSignal;
  beat: (keepAlive: boolean) => void;
  end: () => void;
  fail: (failure: unknown) => void;
}

function harness(retry: (failure: unknown) => boolean = () => true) {
  const page = fakePage();
  const opened: Opened[] = [];
  const attempts: string[] = [];
  const drops: unknown[] = [];
  const stream = new LiveStream({
    open: (signal, beat) => new Promise<void>((end, fail) => { opened.push({ signal, beat, end, fail }); }),
    onDrop: (failure) => { drops.push(failure); return retry(failure); },
    onAttempt: (kind) => { attempts.push(kind); },
  }, page.env);
  return { page, opened, attempts, drops, stream, last: () => opened.at(-1)! };
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("a stream that keeps itself open", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it("reopens after a drop with capped backoff, and starts over once a stream has stayed up", async () => {
    const h = harness();
    h.stream.start();
    expect(h.attempts).toEqual(["start"]);
    // Every open fails: 0.5 s, 1 s, 2 s, 5 s, then every 10 s.
    h.last().fail(new TypeError("Failed to fetch"));
    for (const wait of [500, 1_000, 2_000, 5_000, 10_000, 10_000]) {
      const before = h.opened.length;
      await tick(wait - 1);
      expect(h.opened).toHaveLength(before);
      await tick(1);
      expect(h.opened).toHaveLength(before + 1);
      h.last().fail(new TypeError("Failed to fetch"));
    }
    await tick(0);
    expect(h.drops).toHaveLength(7);

    // A stream that opens and drops straight away does not reset the wait: that would hammer the Bridge.
    await tick(10_000);
    h.last().beat(false);
    expect(h.stream.live).toBe(true);
    h.last().end();
    await tick(9_999);
    const flapping = h.opened.length;
    await tick(1);
    expect(h.opened).toHaveLength(flapping + 1);

    // One that stayed up does.
    h.last().beat(false);
    await tick(STREAM_STABLE_MS);
    h.last().end();
    await tick(500);
    expect(h.opened).toHaveLength(flapping + 2);
    expect(h.attempts.slice(1).every((kind) => kind === "retry")).toBe(true);
  });

  it("stops reopening by timer when the drop handler says the answer will not change", async () => {
    const h = harness(() => false);
    h.stream.start();
    h.last().fail(new Error("refused"));
    await tick(120_000);
    expect(h.opened).toHaveLength(1);
    // The person coming back is one more try, not a loop.
    h.page.show();
    expect(h.attempts).toEqual(["start", "resume"]);
    h.last().fail(new Error("refused"));
    await tick(120_000);
    expect(h.opened).toHaveLength(2);
  });

  it("reopens at once when the page is seen again, shown again or back online, from the shortest wait", async () => {
    for (const comeBack of ["show", "pageshow", "online"] as const) {
      const h = harness();
      h.stream.start();
      for (let i = 0; i < 4; i++) {
        h.last().fail(new TypeError("Failed to fetch"));
        await tick([500, 1_000, 2_000, 5_000][i]!);
      }
      h.last().fail(new TypeError("Failed to fetch"));
      await tick(0);
      // Ten seconds of waiting are ahead; the return does not wait for them.
      const before = h.opened.length;
      h.page[comeBack]();
      expect(h.opened).toHaveLength(before + 1);
      expect(h.attempts.at(-1)).toBe("resume");
      h.last().fail(new TypeError("Failed to fetch"));
      await tick(500);
      expect(h.opened).toHaveLength(before + 2);
      h.stream.stop();
    }
  });

  it("burns no retries while the page is hidden, and resumes on return", async () => {
    const h = harness();
    h.stream.start();
    h.last().beat(false);
    h.page.hide();
    h.last().end();
    await tick(10 * 60_000);
    expect(h.opened).toHaveLength(1);
    h.page.show();
    expect(h.opened).toHaveLength(2);

    // Hidden while a retry was already waiting: the timer does nothing, the return does.
    h.last().fail(new TypeError("Failed to fetch"));
    h.page.hide();
    await tick(60_000);
    expect(h.opened).toHaveLength(2);
    // The network returning behind a hidden page is not a reason either (the real page filters this out too).
    h.page.show();
    expect(h.opened).toHaveLength(3);
  });

  it("leaves alone an open that began while the page stayed in view", () => {
    const h = harness();
    h.stream.start();
    // The page's own first `pageshow`, or the network coming back mid-request.
    h.page.pageshow(false);
    h.page.online();
    expect(h.opened).toHaveLength(1);
    expect(h.last().signal.aborted).toBe(false);
    // An open left over from before the page was hidden may be frozen: it is replaced.
    h.page.hide();
    h.page.show();
    expect(h.opened).toHaveLength(2);
    expect(h.opened[0]!.signal.aborted).toBe(true);
  });

  it("replaces a stream that looks open but went silent while the page was away", async () => {
    const h = harness();
    h.stream.start();
    h.last().beat(true);
    h.page.hide();
    await tick(5 * 60_000);
    // Hidden: silence proves nothing, and nothing is touched.
    expect(h.opened).toHaveLength(1);
    h.page.show();
    expect(h.opened).toHaveLength(2);
    expect(h.attempts.at(-1)).toBe("stale");
    expect(h.opened[0]!.signal.aborted).toBe(true);
    // The replaced stream ending is not a drop.
    h.opened[0]!.end();
    await tick(0);
    expect(h.drops).toHaveLength(0);

    // Away for a moment only: the stream has just spoken and is kept.
    h.last().beat(true);
    h.page.hide();
    await tick(3_000);
    h.page.show();
    expect(h.opened).toHaveLength(2);
    // A page restored from the back/forward cache had its connections cut whatever the clock says.
    h.page.pageshow(true);
    expect(h.opened).toHaveLength(3);
  });

  it("replaces a visible stream once the keep-alives stop, and never one that was not sending any", async () => {
    const h = harness();
    h.stream.start();
    h.last().beat(true);
    for (let i = 0; i < 12; i++) {
      await tick(5_000);
      h.last().beat(true);
    }
    expect(h.opened).toHaveLength(1);
    await tick(STREAM_STALE_MS - 1);
    expect(h.opened).toHaveLength(1);
    await tick(1);
    expect(h.opened).toHaveLength(2);
    expect(h.attempts.at(-1)).toBe("stale");
    h.stream.stop();

    // A Bridge from before keep-alives: an idle chat is silent for hours and that is healthy.
    const old = harness();
    old.stream.start();
    old.last().beat(false);
    await tick(60 * 60_000);
    expect(old.opened).toHaveLength(1);
  });

  it("does nothing more once stopped", async () => {
    const h = harness();
    h.stream.start();
    h.last().beat(true);
    h.stream.stop();
    expect(h.last().signal.aborted).toBe(true);
    expect(h.page.listeners.size).toBe(0);
    h.last().fail(new TypeError("Failed to fetch"));
    await tick(120_000);
    h.page.show();
    expect(h.opened).toHaveLength(1);
    expect(h.drops).toHaveLength(0);
  });

  it("tells the Bridge's own refusal from the network", () => {
    expect(bridgeRefusal(new HttpTransportError("Project chat is unavailable: not signed in", 503, { error: "x" })))
      .toBe("Project chat is unavailable: not signed in");
    // A gateway's page, a bare status line and a cut connection are all the network.
    expect(bridgeRefusal(new HttpTransportError("Bad Gateway", 502))).toBe("");
    expect(bridgeRefusal(new HttpTransportError("Daemon HTTP 503", 503, { code: "x" }))).toBe("");
    expect(bridgeRefusal(new TypeError("Failed to fetch"))).toBe("");
    expect(bridgeRefusal(undefined)).toBe("");
  });
});
