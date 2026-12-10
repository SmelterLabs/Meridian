import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  registerTerminal,
  getTerminal,
  unregisterTerminal,
  _clearRegistry,
  onTerminalRegistered,
  onTerminalOutput,
  getOutputWatermark,
  recordOutputBytes,
} from "./terminalRegistry";

describe("terminalRegistry", () => {
  beforeEach(() => _clearRegistry());

  it("registers and retrieves a handle by sessionId", () => {
    const handle = {
      serialize: () => "BUF",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    registerTerminal("s1", handle);
    expect(getTerminal("s1")).toBe(handle);
  });

  it("returns undefined for an unknown session", () => {
    expect(getTerminal("nope")).toBeUndefined();
  });

  it("unregister removes the handle", () => {
    registerTerminal("s1", {
      serialize: () => "",
      layoutTile: () => {},
      flushLayout: () => {},
    });
    unregisterTerminal("s1");
    expect(getTerminal("s1")).toBeUndefined();
  });

  it("stale unregister does not remove a newer handle registered for the same id", () => {
    const older = {
      serialize: () => "older",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    const newer = {
      serialize: () => "newer",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    registerTerminal("s1", older);
    registerTerminal("s1", newer);

    // Unregister with the older handle should be ignored
    unregisterTerminal("s1", older);
    expect(getTerminal("s1")).toBe(newer);

    // Unregister with the matching handle removes it
    unregisterTerminal("s1", newer);
    expect(getTerminal("s1")).toBeUndefined();
  });

  it("re-registering the same id replaces the handle (StrictMode remount)", () => {
    const a = {
      serialize: () => "A",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    const b = {
      serialize: () => "B",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    registerTerminal("s1", a);
    registerTerminal("s1", b);
    expect(getTerminal("s1")).toBe(b);
  });

  it("fires onTerminalRegistered when a terminal is registered", () => {
    const fired: string[] = [];
    const unsubscribe = onTerminalRegistered((sid) => fired.push(sid));

    const handle = {
      serialize: () => "BUF",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    registerTerminal("s1", handle);
    expect(fired).toEqual(["s1"]);

    unsubscribe();
    registerTerminal("s2", handle);
    expect(fired).toEqual(["s1"]);
  });

  it("clears listeners when _clearRegistry is called", () => {
    const fired: string[] = [];
    onTerminalRegistered((sid) => fired.push(sid));

    _clearRegistry();

    const handle = {
      serialize: () => "BUF",
      layoutTile: () => {},
      flushLayout: () => {},
    };
    registerTerminal("s1", handle);
    expect(fired).toEqual([]);
  });

  it("watermark advances with recordOutputBytes and never calls serialize", () => {
    const serialize = vi.fn(() => "HUGE-BUFFER-CONTENT");
    registerTerminal("s1", {
      serialize,
      layoutTile: () => {},
      flushLayout: () => {},
    });
    expect(getOutputWatermark("s1")).toBe(0);

    recordOutputBytes("s1", 10);
    recordOutputBytes("s1", 5);
    expect(getOutputWatermark("s1")).toBe(15);
    expect(serialize).not.toHaveBeenCalled();
  });

  it("watermark is 0 for unknown sessions and clears on unregister", () => {
    expect(getOutputWatermark("ghost")).toBe(0);
    registerTerminal("s1", {
      serialize: () => "x",
      layoutTile: () => {},
      flushLayout: () => {},
    });
    recordOutputBytes("s1", 3);
    expect(getOutputWatermark("s1")).toBe(3);
    unregisterTerminal("s1");
    expect(getOutputWatermark("s1")).toBe(0);
  });

  it("fires onTerminalOutput when recordOutputBytes receives live bytes", () => {
    const fired: string[] = [];
    const unsub = onTerminalOutput((sid) => fired.push(sid));

    recordOutputBytes("pty-1", 4);
    recordOutputBytes("pty-1", 0); // ignored — no fire
    recordOutputBytes("pty-2", 1);
    expect(fired).toEqual(["pty-1", "pty-2"]);

    unsub();
    recordOutputBytes("pty-1", 2);
    expect(fired).toEqual(["pty-1", "pty-2"]);
  });

  it("clears output listeners when _clearRegistry is called", () => {
    const fired: string[] = [];
    onTerminalOutput((sid) => fired.push(sid));
    _clearRegistry();
    recordOutputBytes("pty-1", 1);
    expect(fired).toEqual([]);
  });
});
