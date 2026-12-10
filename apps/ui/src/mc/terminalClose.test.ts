import { beforeEach, describe, expect, it, vi } from "vitest";
const call = vi.hoisted(() => vi.fn());
vi.mock("../transport", () => ({ getTransport: () => ({ call }) }));
import { closeTerminal, terminateTerminal } from "./terminalClose";

function fixture(persistent = false) {
  const panel = { params: { sessionId: "pty", persistent }, api: { close: vi.fn() } };
  let current: typeof panel | undefined = panel;
  return { panel, current: () => current, replace: (next?: typeof panel) => { current = next; } };
}

describe("failure-safe terminal close", () => {
  beforeEach(() => { call.mockReset().mockResolvedValue(undefined); });
  it("preserves a rejected tile and allows retry", async () => {
    const f = fixture();
    call.mockRejectedValueOnce(new Error("offline"));
    await expect(closeTerminal(f.panel, f.current)).rejects.toThrow("offline");
    expect(f.panel.api.close).not.toHaveBeenCalled();
    await expect(closeTerminal(f.panel, f.current)).resolves.toBe(true);
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
  });
  it("waits for a slow close and coalesces double clicks and restart termination", async () => {
    const f = fixture();
    let resolve!: () => void;
    call.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
    const first = closeTerminal(f.panel, f.current);
    expect(closeTerminal(f.panel, f.current)).toBe(first);
    const restart = terminateTerminal("pty");
    expect(call).toHaveBeenCalledTimes(1);
    expect(f.panel.api.close).not.toHaveBeenCalled();
    resolve();
    await Promise.all([first, restart]);
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
  });
  it.each(["replacement", "session", "removed"])("ignores a stale response after %s", async (change) => {
    const f = fixture();
    let resolve!: () => void;
    call.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
    const pending = closeTerminal(f.panel, f.current);
    const replacement = fixture().panel;
    if (change === "replacement") f.replace(replacement);
    if (change === "removed") f.replace();
    if (change === "session") f.panel.params.sessionId = "new";
    resolve();
    await expect(pending).resolves.toBe(false);
    expect(f.panel.api.close).not.toHaveBeenCalled();
    expect(replacement.api.close).not.toHaveBeenCalled();
  });
  it("accepts explicit already-absent PTY evidence", async () => {
    const f = fixture();
    call.mockRejectedValue(new Error("pty not found"));
    await expect(closeTerminal(f.panel, f.current)).resolves.toBe(true);
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
  });
  it("does not mistake a proxy error mentioning absence for proof", async () => {
    const f = fixture();
    call.mockRejectedValue(new Error("upstream unavailable: pty not found?"));
    await expect(closeTerminal(f.panel, f.current)).rejects.toThrow("unavailable");
    expect(f.panel.api.close).not.toHaveBeenCalled();
  });
  it("detaches a persistent terminal without killing it", async () => {
    const f = fixture(true);
    await expect(closeTerminal(f.panel, f.current)).resolves.toBe(true);
    expect(call).not.toHaveBeenCalled();
    expect(f.panel.api.close).toHaveBeenCalledTimes(1);
  });
});
