import { describe, expect, it } from "vitest";
import { HELD_REPLY_MAX_AGE_MS, HeldTerminalReplies, isTerminalReply } from "./heldTerminalReplies";

describe("isTerminalReply", () => {
  it("recognizes the answers a terminal gives to startup probes", () => {
    expect(isTerminalReply("\x1b[24;1R")).toBe(true); // cursor position
    expect(isTerminalReply("\x1b[?1;2c")).toBe(true); // device attributes
    expect(isTerminalReply("\x1b[>0;276;0c")).toBe(true);
    expect(isTerminalReply("\x1b[0n")).toBe(true);
    expect(isTerminalReply("\x1b[?2026;2$y")).toBe(true);
    expect(isTerminalReply("\x1b]11;rgb:0000/0000/0000\x1b\\")).toBe(true);
    expect(isTerminalReply("\x1b[1;1R\x1b[?1;2c")).toBe(true); // two answers in one chunk
  });

  it("never mistakes typing, pasting or key presses for a reply", () => {
    expect(isTerminalReply("")).toBe(false);
    expect(isTerminalReply("x")).toBe(false);
    expect(isTerminalReply("\r")).toBe(false);
    expect(isTerminalReply("\x1b[A")).toBe(false); // arrow key
    expect(isTerminalReply("\x1b[200~rm -rf\x1b[201~")).toBe(false); // bracketed paste
    expect(isTerminalReply("\x1b[24;1Ry")).toBe(false); // a reply with typing attached
    expect(isTerminalReply("\x03")).toBe(false);
  });
});

describe("HeldTerminalReplies", () => {
  it("holds replies in order and hands them over once", () => {
    const held = new HeldTerminalReplies(() => 1_000);
    expect(held.hold("\x1b[24;1R")).toBe(true);
    expect(held.hold("x")).toBe(false);
    expect(held.hold("\x1b[?1;2c")).toBe(true);
    expect(held.take()).toEqual(["\x1b[24;1R", "\x1b[?1;2c"]);
    expect(held.take()).toEqual([]);
  });

  it("drops a reply nobody is still waiting on", () => {
    let now = 1_000;
    const held = new HeldTerminalReplies(() => now);
    held.hold("\x1b[24;1R");
    now += HELD_REPLY_MAX_AGE_MS + 1;
    held.hold("\x1b[5;1R");
    expect(held.take()).toEqual(["\x1b[5;1R"]);
  });

  it("clear forgets everything", () => {
    const held = new HeldTerminalReplies(() => 1_000);
    held.hold("\x1b[24;1R");
    held.clear();
    expect(held.take()).toEqual([]);
  });
});
