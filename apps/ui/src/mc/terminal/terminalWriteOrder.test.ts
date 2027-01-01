import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Call = { args: Record<string, unknown>; answer: () => void; fail: (error: unknown) => void };
const calls = vi.hoisted(() => [] as Call[]);
vi.mock("../../transport", () => ({
  getTransport: () => ({
    call: (name: string, args: Record<string, unknown>) => new Promise<void>((resolve, reject) => {
      if (name === "pty_write") calls.push({ args, answer: resolve, fail: reject });
    }),
  }),
}));
import { bindTerminalInput } from "./terminalConnection";
import { MAX_OPEN_WRITES, WRITE_ANSWER_WAIT_MS } from "../ptyWriteQueue";

/** A terminal's input path with a transport whose answers the test gives one by one, as a slow link does. */
function setup(opts: { readOnly?: () => boolean; demoteOnConflict?: () => boolean } = {}) {
  let onData: (data: string) => void = () => {};
  const term = {
    modes: { bracketedPasteMode: true },
    onData: (handler: (data: string) => void) => { onData = handler; },
    onSelectionChange: () => ({ dispose: () => {} }),
    attachCustomKeyEventHandler: () => {},
    getSelection: () => "",
    focus: () => {},
    paste: (text: string) => onData(`\u001b[200~${text}\u001b[201~`),
  };
  const ref = <T,>(current: T) => ({ current });
  const cleanups: Array<() => void> = [];
  const markBackendDead = vi.fn();
  const first = calls.length;
  bindTerminalInput({
    id: "t1", term, cleanups, confirmPaste: async () => true,
    host: { addEventListener: () => {}, removeEventListener: () => {} },
    reportColorScheme: () => {}, reportColorSchemeRef: ref(null), sendHeldRepliesRef: ref(null), dropWaitingKeysRef: ref(null), heldRepliesRef: ref({ hold: () => {}, take: () => [], clear: () => {} }),
    ownershipRef: ref({ role: "owner" }), demoteOnConflict: opts.demoteOnConflict ?? (() => false), isReadOnly: opts.readOnly ?? (() => false), isObservingOnly: () => false,
    setSearchOpen: () => {}, markBackendDead,
  } as unknown as Parameters<typeof bindTerminalInput>[0]);
  return {
    markBackendDead,
    type: (data: string) => onData(data),
    sent: () => calls.slice(first),
    unmount: () => cleanups.forEach((cleanup) => cleanup()),
  };
}
const turn = () => new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
const order = ({ args }: Call) => [args.orderSeq, args.orderBase];

describe("the order of a terminal's writes", () => {
  beforeEach(() => { calls.length = 0; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("sends each key at once, numbered, without waiting for the one before", () => {
    const tile = setup();
    for (const key of ["l", "s", "\r"]) tile.type(key);
    const sent = tile.sent();
    expect(sent.map(({ args }) => args.data)).toEqual(["l", "s", "\r"]);
    expect(sent.map(order)).toEqual([[0, 0], [1, 0], [2, 0]]);
    expect(typeof sent[0]!.args.orderStream).toBe("string");
    expect(new Set(sent.map(({ args }) => args.orderStream)).size).toBe(1);
  });

  it("names the oldest write still unanswered, so a lost one is not waited for", async () => {
    const tile = setup();
    tile.type("a"); tile.type("b");
    tile.sent()[0]!.fail(new Error("offline"));
    await turn();
    tile.type("c");
    expect(order(tile.sent()[2]!)).toEqual([2, 1]);
    tile.sent()[1]!.answer(); tile.sent()[2]!.answer();
    await turn();
    tile.type("d");
    expect(order(tile.sent()[3]!)).toEqual([3, 3]);
  });

  it("numbers two terminals, and one terminal mounted again, apart", () => {
    const one = setup(); const two = setup();
    one.type("a"); two.type("b");
    expect(one.sent()[0]!.args.orderStream).not.toBe(two.sent()[1]!.args.orderStream);
  });

  it("joins what is typed while as many writes as a browser sends at once are unanswered", async () => {
    const tile = setup();
    const keys = "abcdefghij".split("");
    for (const key of keys) tile.type(key);
    expect(tile.sent().map(({ args }) => args.data)).toEqual(keys.slice(0, MAX_OPEN_WRITES));
    tile.type("\u0003");
    tile.sent()[2]!.answer();
    await turn();
    expect(tile.sent()).toHaveLength(MAX_OPEN_WRITES + 1);
    const joined = tile.sent().at(-1)!;
    expect(joined.args.data).toBe(keys.slice(MAX_OPEN_WRITES).join("") + "\u0003");
    expect(order(joined)).toEqual([MAX_OPEN_WRITES, 0]);
  });

  it("reports a failed write once and goes on sending", async () => {
    const tile = setup();
    for (const key of "abcdefg") tile.type(key);
    tile.sent()[0]!.fail(new Error("offline"));
    await turn();
    expect(tile.markBackendDead).toHaveBeenCalledTimes(1);
    expect(tile.sent().at(-1)!.args.data).toBe("g");
    tile.type("h");
    tile.sent()[1]!.answer();
    await turn();
    expect(tile.sent().at(-1)!.args.data).toBe("h");
  });

  it("sends nothing that was waiting when a write is refused because the terminal was taken over", async () => {
    let readOnly = false;
    const tile = setup({ readOnly: () => readOnly, demoteOnConflict: () => { readOnly = true; return true; } });
    for (const key of "abcdefgh") tile.type(key);
    tile.sent()[0]!.fail(new Error("owner_conflict"));
    await turn();
    expect(tile.sent()).toHaveLength(MAX_OPEN_WRITES);
    expect(tile.markBackendDead).not.toHaveBeenCalled();
  });

  it("stops waiting for a write that gets no answer", async () => {
    const tile = setup();
    for (const key of "abcdefgh") tile.type(key);
    expect(tile.sent()).toHaveLength(MAX_OPEN_WRITES);
    await vi.advanceTimersByTimeAsync(WRITE_ANSWER_WAIT_MS);
    expect(tile.sent().at(-1)!.args.data).toBe("gh");
    // The unanswered ones are no longer named as writes to wait for.
    tile.type("i");
    expect(order(tile.sent().at(-1)!)).toEqual([MAX_OPEN_WRITES + 1, MAX_OPEN_WRITES]);
  });

  it("sends a paste whole, in its place among the keys", () => {
    const tile = setup();
    tile.type("a");
    tile.type("\u001b[200~one\rtwo\u001b[201~");
    tile.type("b");
    expect(tile.sent().map(({ args }) => args.data)).toEqual(["a", "\u001b[200~one\rtwo\u001b[201~", "b"]);
    expect(tile.sent().map(({ args }) => args.orderSeq)).toEqual([0, 1, 2]);
  });

  it("drops keys still waiting when the terminal was taken over or closed, and never sends them later", async () => {
    let readOnly = false;
    const taken = setup({ readOnly: () => readOnly });
    for (const key of "abcdefgh") taken.type(key);
    readOnly = true;
    taken.sent()[0]!.answer();
    await turn();
    expect(taken.sent()).toHaveLength(MAX_OPEN_WRITES);
    readOnly = false;
    taken.sent()[1]!.answer();
    await turn();
    expect(taken.sent()).toHaveLength(MAX_OPEN_WRITES);

    const closed = setup();
    for (const key of "abcdefgh") closed.type(key);
    closed.unmount();
    closed.sent()[0]!.answer();
    await vi.advanceTimersByTimeAsync(WRITE_ANSWER_WAIT_MS);
    expect(closed.sent()).toHaveLength(MAX_OPEN_WRITES);
  });
});
