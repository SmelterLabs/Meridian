import { describe, expect, it } from "vitest";

import { boundedIngestReport, MAX_IPC_LINE_CHARS, parseWorkerCommand } from "./worker-protocol.js";

describe("worker protocol", () => {
  it("accepts bounded collect and query commands", () => {
    expect(parseWorkerCommand(JSON.stringify({
      op: "collect",
      id: "c1",
      generation: 1,
      deadlineMs: 5000,
      sources: [],
      worktrees: [],
      recover: null,
      synthetic: null,
      lockTimeoutMs: 5000,
    }))).toMatchObject({ op: "collect", id: "c1" });
    expect(parseWorkerCommand(JSON.stringify({
      op: "query",
      id: "q1",
      generation: 1,
      path: "/insights/overview",
      search: "",
      now: "2026-10-11T00:00:00.000Z",
      currentProjectKey: "meridian",
      projects: [],
      workers: [],
      lockTimeoutMs: 5000,
    }))).toMatchObject({ op: "query", id: "q1" });
    expect(parseWorkerCommand(JSON.stringify({ op: "shutdown", id: "stop", generation: 1 }))).toMatchObject({ op: "shutdown" });
  });

  it("rejects unknown paths, oversized payloads, and malformed commands", () => {
    const query = {
      op: "query",
      id: "q1",
      generation: 1,
      path: "/insights/overview",
      search: "",
      now: "2026-10-11T00:00:00.000Z",
      currentProjectKey: "meridian",
      projects: [],
      workers: [],
      lockTimeoutMs: 5000,
    };
    expect(parseWorkerCommand(JSON.stringify({ ...query, path: "/insights/evil" }))).toBeNull();
    expect(parseWorkerCommand(JSON.stringify({ ...query, search: "x".repeat(3000) }))).toBeNull();
    expect(parseWorkerCommand(JSON.stringify({ ...query, generation: 0 }))).toBeNull();
    expect(parseWorkerCommand("not-json")).toBeNull();
    expect(parseWorkerCommand("x".repeat(MAX_IPC_LINE_CHARS + 1))).toBeNull();
    expect(parseWorkerCommand("[]")).toBeNull();
  });

  it("bounds ingest reports from the child", () => {
    expect(boundedIngestReport({ partial: false, harnesses: [] })).toEqual({ partial: false, harnesses: [] });
    expect(boundedIngestReport({ partial: false, harnesses: new Array(9).fill({}) })).toBeNull();
    expect(boundedIngestReport("nope")).toBeNull();
  });
});
