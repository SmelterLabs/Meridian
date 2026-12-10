import { describe, it, expect } from "vitest";
import { findPanelBySessionId } from "./panelLookup";

const panel = (sessionId?: string) => ({ params: sessionId ? { sessionId } : undefined });

describe("findPanelBySessionId", () => {
  it("finds the panel whose params carry the sessionId", () => {
    const p1 = panel("s1");
    const p2 = panel("s2");
    expect(findPanelBySessionId([p1, p2], "s2")).toBe(p2);
  });

  it("returns undefined when no panel has that session", () => {
    expect(findPanelBySessionId([panel("s1")], "missing")).toBeUndefined();
  });

  it("tolerates panels with no params", () => {
    const bare = panel(undefined);
    const p2 = panel("s2");
    expect(findPanelBySessionId([bare, p2], "s2")).toBe(p2);
  });

  it("is the attach-guard: a second add with the same sessionId finds the first panel", () => {
    // addTerminal must consult this before adding — an existing hit means
    // focus-not-add, so two Dockview panels can never share one pty.
    const staged = [panel("pty-a"), panel("pty-b")];
    expect(findPanelBySessionId(staged, "pty-a")).toBe(staged[0]);
  });
});
