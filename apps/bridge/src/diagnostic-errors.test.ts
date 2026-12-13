import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { DiagnosticErrors } from "./diagnostic-errors.js";
import type { ChatSpawnFn } from "./project-chat/cli-drivers.js";

describe("diagnostic error history", () => {
  it("bounds events per server, newest first, without recording untrusted paths", () => {
    const errors = new DiagnosticErrors();
    for (let i = 0; i < 12; i++) errors.requestFailed("/private-name", 500 + i);
    const list = errors.snapshot();
    expect(list).toHaveLength(10);
    expect(list[0]).toMatchObject({ kind: "Bridge", message: "Request failed (HTTP 511)." });
    expect(list[9]?.message).toBe("Request failed (HTTP 502).");
    expect(new DiagnosticErrors().snapshot()).toEqual([]);
  });

  it("records thrown and asynchronous launch failures, excluding CLI output and later errors", () => {
    const errors = new DiagnosticErrors();
    const request = { provider: "codex" as const, cwd: ".", env: {}, modelId: "test" };
    const failure = Object.assign(new Error("private output"), { code: "ENOENT" });
    expect(() => errors.watchLaunches(() => { throw failure; })(request)).toThrow(failure);
    const child = new EventEmitter();
    const start = errors.watchLaunches(() => child as ReturnType<ChatSpawnFn>);
    start(request).emit("error", failure);
    start(request).emit("spawn");
    expect(child.listenerCount("error")).toBe(0);
    const list = errors.snapshot();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ kind: "CLI", message: expect.stringContaining("Could not start codex") });
    expect(JSON.stringify(list)).not.toContain("private output");
  });

  it("records each Runtime outage once until recovery", () => {
    const errors = new DiagnosticErrors();
    const ok = { state: "ok" as const, checkedAt: "t", detail: null };
    const health = { bridgeHttp: ok, runtimeHttp: ok, runtimeWs: ok };
    errors.checkRuntime(health, true);
    errors.checkRuntime(health, true);
    expect(errors.snapshot()).toHaveLength(1);
    errors.checkRuntime(health, false);
    errors.checkRuntime(health, true);
    expect(errors.snapshot()).toHaveLength(2);
  });
});
