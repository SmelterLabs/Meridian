import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WRITE_ORDER_HOLD_MS,
  WRITE_ORDER_IDLE_MS,
  WRITE_ORDER_MAX_HELD,
  WRITE_ORDER_REMEMBERED,
  createPtyWriteOrder,
  readWriteOrder,
} from "./pty-write-order.js";

const body = (fields: Record<string, unknown>) => Buffer.from(JSON.stringify({ id: "t1", data: "x", ...fields }));

describe("readWriteOrder", () => {
  it("reads the numbers a page put on a write", () => {
    expect(readWriteOrder(body({ order_stream: "s", order_seq: 4, order_base: 2 }))).toEqual({ stream: "s", seq: 4, base: 2 });
  });

  it("takes a write without usable numbers as one to forward as it arrives", () => {
    for (const fields of [
      {},
      { order_stream: "", order_seq: 1, order_base: 0 },
      { order_stream: "s".repeat(65), order_seq: 1, order_base: 0 },
      { order_stream: "s", order_seq: "1", order_base: 0 },
      { order_stream: "s", order_seq: 1.5, order_base: 0 },
      { order_stream: "s", order_seq: 1, order_base: 2 },
      { order_stream: "s", order_seq: 1, order_base: -1 },
      { order_stream: "s", order_seq: 1 },
      { data: '"order_stream"' },
    ]) expect(readWriteOrder(body(fields)), JSON.stringify(fields)).toBeNull();
    expect(readWriteOrder(Buffer.from('"order_stream" not json'))).toBeNull();
    expect(readWriteOrder(Buffer.from('["order_stream"]'))).toBeNull();
  });
});

describe("the order writes are forwarded in", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** An upstream that answers when the test says so, and records what reached it in which order. */
  function setup() {
    const order = createPtyWriteOrder();
    const reached: string[] = [];
    const answers: Array<() => void> = [];
    const settled: string[] = [];
    const arrive = (name: string, stream: string | null, seq = 0, base = 0, taken = true) => {
      void order.run(stream === null ? null : { stream, seq, base }, () => new Promise<boolean>((resolve) => {
        reached.push(name);
        answers.push(() => resolve(taken));
      })).then((outcome) => settled.push(outcome === "repeat" ? `${name} (repeat)` : name));
    };
    const answerAll = async () => {
      for (let i = 0; i < 2000; i++) {
        answers.shift()?.();
        await Promise.resolve();
      }
    };
    return { reached, settled, arrive, answerAll };
  }

  it("holds a write that overtook the one before it, and forwards one at a time", async () => {
    const t = setup();
    t.arrive("c", "s", 2);
    t.arrive("b", "s", 1);
    expect(t.reached).toEqual([]);
    t.arrive("a", "s", 0);
    // One at a time: the next leaves when the Runtime has answered the one before.
    expect(t.reached).toEqual([]);
    await Promise.resolve();
    expect(t.reached).toEqual(["a"]);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "b", "c"]);
    expect(t.settled).toEqual(["a", "b", "c"]);
  });

  it("adds no wait to writes that arrive in order", async () => {
    const t = setup();
    for (const [i, name] of ["a", "b", "c"].entries()) t.arrive(name, "s", i);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "b", "c"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forwards a write without numbers at once, whatever is held", async () => {
    const t = setup();
    t.arrive("held", "s", 1);
    t.arrive("plain", null);
    expect(t.reached).toEqual(["plain"]);
  });

  it("keeps each terminal's order apart", async () => {
    const t = setup();
    t.arrive("one-b", "one", 1);
    t.arrive("two-a", "two", 0);
    await t.answerAll();
    expect(t.reached).toEqual(["two-a"]);
  });

  it("stops waiting for a missing write after the hold, and forwards a late one when it comes", async () => {
    const t = setup();
    t.arrive("c", "s", 2);
    await vi.advanceTimersByTimeAsync(WRITE_ORDER_HOLD_MS / 2);
    t.arrive("d", "s", 3);
    await vi.advanceTimersByTimeAsync(WRITE_ORDER_HOLD_MS / 2 - 1);
    expect(t.reached).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await t.answerAll();
    // The hold is counted from the first held write: what was typed after it does not start another.
    expect(t.reached).toEqual(["c", "d"]);
    t.arrive("e", "s", 4);
    t.arrive("a", "s", 0);
    await t.answerAll();
    expect(t.reached).toEqual(["c", "d", "e", "a"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait for a write the page says it is no longer waiting for", async () => {
    const t = setup();
    t.arrive("a", "s", 0);
    t.arrive("c", "s", 2, 0);
    await t.answerAll();
    expect(t.reached).toEqual(["a"]);
    // The page learned that write 1 failed: its next write names 2 as the oldest one unanswered.
    t.arrive("d", "s", 3, 2);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "c", "d"]);
  });

  it("starts a stream it has not seen from the oldest unanswered write, as after a Bridge restart", async () => {
    const t = setup();
    t.arrive("y", "s", 41, 40);
    expect(t.reached).toEqual([]);
    t.arrive("x", "s", 40, 40);
    await t.answerAll();
    expect(t.reached).toEqual(["x", "y"]);
  });

  it("goes on after a forward that failed", async () => {
    const order = createPtyWriteOrder();
    const reached: string[] = [];
    const failed = order.run({ stream: "s", seq: 0, base: 0 }, async () => { throw new Error("upstream"); });
    const next = order.run({ stream: "s", seq: 1, base: 0 }, async () => { reached.push("b"); return true; });
    await expect(failed).rejects.toThrow("upstream");
    await next;
    expect(reached).toEqual(["b"]);
  });

  it("never holds more than its limit: one more forwards them all in order", async () => {
    const t = setup();
    for (let seq = WRITE_ORDER_MAX_HELD; seq >= 1; seq--) t.arrive(String(seq), "s", seq);
    expect(t.reached).toEqual([]);
    t.arrive(String(WRITE_ORDER_MAX_HELD + 1), "s", WRITE_ORDER_MAX_HELD + 1);
    await t.answerAll();
    expect(t.reached).toEqual(Array.from({ length: WRITE_ORDER_MAX_HELD + 1 }, (_, i) => String(i + 1)));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forgets streams that have gone quiet", async () => {
    let clock = 0;
    const order = createPtyWriteOrder({ now: () => clock });
    const reached: string[] = [];
    for (let i = 0; i < 100; i++) await order.run({ stream: `old-${i}`, seq: 5, base: 5 }, async () => true);
    clock = WRITE_ORDER_IDLE_MS + 1;
    await order.run({ stream: "new", seq: 0, base: 0 }, async () => true);
    // A forgotten stream starts again from the oldest write its page is waiting for: no hold for 0 to 2.
    await order.run({ stream: "old-7", seq: 3, base: 3 }, async () => { reached.push("old-7"); return true; });
    expect(reached).toEqual(["old-7"]);
  });

  it("forwards a write that arrives twice only once, and tells the second it was taken", async () => {
    const t = setup();
    t.arrive("a", "s", 0);
    // The browser sent the request again when its connection was cut: same stream, same number.
    t.arrive("a again", "s", 0);
    t.arrive("b", "s", 1);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "b"]);
    expect(t.settled).toEqual(["a", "a again (repeat)", "b"]);
  });

  it("knows a repeat of a write it is still holding", async () => {
    const t = setup();
    t.arrive("b", "s", 1);
    t.arrive("b again", "s", 1);
    expect(t.reached).toEqual([]);
    t.arrive("a", "s", 0);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "b"]);
    expect(t.settled).toContain("b again (repeat)");
  });

  it("forwards a repeat of a write the Runtime did not take", async () => {
    const t = setup();
    t.arrive("a", "s", 0, 0, false);
    await t.answerAll();
    t.arrive("a again", "s", 0);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "a again"]);
    // And that one was taken: a third is a repeat.
    t.arrive("a third", "s", 0);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "a again"]);
  });

  it("forwards the waiting copies of a failed write one at a time, and none after one was taken", async () => {
    const t = setup();
    t.arrive("a", "s", 0, 0, false);
    t.arrive("copy 1", "s", 0, 0, false);
    t.arrive("copy 2", "s", 0);
    t.arrive("copy 3", "s", 0);
    await t.answerAll();
    expect(t.reached).toEqual(["a", "copy 1", "copy 2"]);
    expect(t.settled).toEqual(["a", "copy 1", "copy 2", "copy 3 (repeat)"]);
  });

  it("does the same when the forward itself fails", async () => {
    const order = createPtyWriteOrder();
    const reached: string[] = [];
    const send = (name: string, forward: () => Promise<boolean>) =>
      order.run({ stream: "s", seq: 0, base: 0 }, () => { reached.push(name); return forward(); });
    const lost = async () => { throw new Error("upstream"); };
    const answers = await Promise.allSettled([send("a", lost), send("copy 1", lost), send("copy 2", async () => true), send("copy 3", async () => true)]);
    expect(reached).toEqual(["a", "copy 1", "copy 2"]);
    expect(answers.map((answer) => answer.status === "fulfilled" ? answer.value : "failed")).toEqual(["failed", "failed", "forwarded", "repeat"]);
  });

  it("remembers only the latest numbers of a stream", async () => {
    const order = createPtyWriteOrder();
    let forwards = 0;
    const send = (seq: number) => order.run({ stream: "s", seq, base: seq }, async () => { forwards++; return true; });
    for (let seq = 0; seq <= WRITE_ORDER_REMEMBERED; seq++) await send(seq);
    expect(await send(WRITE_ORDER_REMEMBERED)).toBe("repeat");
    expect(await send(1)).toBe("repeat");
    // Number 0 is the one forgotten: it is forwarded, late, like any write whose turn has passed.
    expect(await send(0)).toBe("forwarded");
    expect(forwards).toBe(WRITE_ORDER_REMEMBERED + 2);
  });
});