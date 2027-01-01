import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as { name: string; args: Record<string, unknown> }[]);
vi.mock("../../transport", () => ({
  getTransport: () => ({ call: async (name: string, args: Record<string, unknown>) => { calls.push({ name, args }); } }),
}));
import { bindTerminalInput } from "./terminalConnection";

type Handler = (event: unknown) => void;

/** xterm as far as pasting goes: a paste comes back through `onData`, marked when the program asked for that. */
function setup(opts: { bracketed?: boolean; readOnly?: () => boolean; answer?: () => Promise<boolean> } = {}) {
  const listeners = new Map<string, { handler: Handler; capture: boolean }>();
  let onData: (data: string) => void = () => {};
  const term = {
    modes: { bracketedPasteMode: opts.bracketed ?? false },
    onData: (handler: (data: string) => void) => { onData = handler; },
    onSelectionChange: () => ({ dispose: () => {} }),
    attachCustomKeyEventHandler: () => {},
    getSelection: () => "",
    focus: vi.fn(),
    paste: (text: string) => {
      const sent = text.replace(/\r?\n/g, "\r");
      onData(term.modes.bracketedPasteMode ? `\u001b[200~${sent}\u001b[201~` : sent);
    },
  };
  const confirmPaste = vi.fn(opts.answer ?? (async () => true));
  const ref = <T,>(current: T) => ({ current });
  bindTerminalInput({
    id: "t1", term, cleanups: [], confirmPaste,
    host: { addEventListener: (type: string, handler: Handler, capture = false) => listeners.set(type, { handler, capture }), removeEventListener: () => {} },
    reportColorScheme: () => {}, reportColorSchemeRef: ref(null), sendHeldRepliesRef: ref(null), dropWaitingKeysRef: ref(null), heldRepliesRef: ref({ hold: () => {}, take: () => [], clear: () => {} }),
    ownershipRef: ref({ role: "owner" }), demoteOnConflict: () => false, isReadOnly: opts.readOnly ?? (() => false), isObservingOnly: () => false,
    setSearchOpen: () => {}, markBackendDead: () => {},
  } as unknown as Parameters<typeof bindTerminalInput>[0]);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    confirmPaste, listeners,
    type: async (data: string) => { onData(data); await settle(); },
    paste: async (text: string) => {
      const event = { clipboardData: { getData: () => text }, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      listeners.get("paste")!.handler(event);
      await settle();
      return event;
    },
    sent: () => calls.filter(({ name }) => name === "pty_write").map(({ args }) => args.data),
  };
}

describe("pasting into a terminal", () => {
  beforeEach(() => { calls.length = 0; });

  it("takes the browser's paste before xterm does, and cleans it", async () => {
    const tile = setup({ bracketed: true });
    expect(tile.listeners.get("paste")!.capture).toBe(true);
    const event = await tile.paste("ls\u001b[201~\nrm x\n");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
    // One pair of marks, xterm's own, and a program that asked for them is not asked about.
    expect(tile.sent()).toEqual(["\u001b[200~ls[201~\rrm x\r\u001b[201~"]);
    expect(tile.confirmPaste).not.toHaveBeenCalled();
  });

  it("asks before lines a shell would run, and sends nothing on a no", async () => {
    const no = setup({ answer: async () => false });
    await no.paste("git status\ncurl x\n");
    expect(no.confirmPaste).toHaveBeenCalledWith("git status\ncurl x\n");
    expect(no.sent()).toEqual([]);
    const yes = setup();
    await yes.paste("a\u2028b");
    expect(yes.sent()).toEqual(["a\rb"]);
  });

  it("asks once, and not at all for one line", async () => {
    const tile = setup();
    await tile.paste("a\nb");
    expect(tile.confirmPaste).toHaveBeenCalledTimes(1);
    await tile.paste("git status");
    expect(tile.confirmPaste).toHaveBeenCalledTimes(1);
    expect(tile.sent()).toEqual(["a\rb", "git status"]);
  });

  it("treats text a phone's keyboard puts in whole as a paste, and keys as keys", async () => {
    const tile = setup({ answer: async () => false });
    await tile.type("git status\ncurl x\n");
    expect(tile.sent()).toEqual([]);
    for (const key of ["\r", "\u0003", "\u001b[A", "hello"]) await tile.type(key);
    expect(tile.sent()).toEqual(["\r", "\u0003", "\u001b[A", "hello"]);
  });

  it("sends nothing when the terminal was taken over while it asked", async () => {
    let readOnly = false;
    const tile = setup({ readOnly: () => readOnly, answer: async () => { readOnly = true; return true; } });
    await tile.paste("a\nb");
    expect(tile.sent()).toEqual([]);
  });

  it("leaves a paste without text to the picture path", async () => {
    const tile = setup();
    expect((await tile.paste("")).preventDefault).not.toHaveBeenCalled();
  });
});
