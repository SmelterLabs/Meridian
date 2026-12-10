import { describe, expect, it, vi } from "vitest";
import { fillDefaultFleet } from "./defaultFleet";
import type { Project } from "./projectModel";

const profiles = [
  { id: "claude", label: "Claude", harness: "claude", model: "sonnet" },
  { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7" },
  { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.6" },
  { id: "antigravity", label: "Antigravity", harness: "antigravity", model: "gemini" },
  { id: "opencode", label: "OpenCode", harness: "opencode", model: "qwen" },
];

function project(workers: Project["workers"] = []): Project {
  return { name: "Meridian", folder: "C:\\Projects\\Meridian", createdAt: "", lastActiveAt: "", workers };
}

function services() {
  let number = 0;
  return {
    call: vi.fn(async (command: string, _args: Record<string, unknown>) => command === "add_worker" ? { worker: { id: `seat-${++number}` } } : { ok: true }),
    operationId: vi.fn(() => "operation-id"),
  };
}

describe("fillDefaultFleet", () => {
  it("creates and prepares each missing profile in default order", async () => {
    const api = services();
    const result = await fillDefaultFleet({ project: project(), profiles, defaultFleet: profiles.map((p) => p.id), services: api });
    expect(result).toEqual({ created: profiles.map((p) => p.id), skipped: [] });
    expect(api.call.mock.calls).toEqual([
      ["add_worker", { operationId: "operation-id", projectFolder: "C:\\Projects\\Meridian", harness: "claude", model: "sonnet" }],
      ["prepare_worker", { projectFolder: "C:\\Projects\\Meridian", seatId: "seat-1", profileId: "claude" }],
      ["add_worker", { operationId: "operation-id", projectFolder: "C:\\Projects\\Meridian", harness: "grok", model: "grok-4.7" }],
      ["prepare_worker", { projectFolder: "C:\\Projects\\Meridian", seatId: "seat-2", profileId: "grok" }],
      ["add_worker", { operationId: "operation-id", projectFolder: "C:\\Projects\\Meridian", harness: "codex", model: "gpt-5.6" }],
      ["prepare_worker", { projectFolder: "C:\\Projects\\Meridian", seatId: "seat-3", profileId: "codex" }],
      ["add_worker", { operationId: "operation-id", projectFolder: "C:\\Projects\\Meridian", harness: "antigravity", model: "gemini" }],
      ["prepare_worker", { projectFolder: "C:\\Projects\\Meridian", seatId: "seat-4", profileId: "antigravity" }],
      ["add_worker", { operationId: "operation-id", projectFolder: "C:\\Projects\\Meridian", harness: "opencode", model: "qwen" }],
      ["prepare_worker", { projectFolder: "C:\\Projects\\Meridian", seatId: "seat-5", profileId: "opencode" }],
    ]);
  });

  it("skips seats already matched by profile id or harness and model", async () => {
    const api = services();
    const result = await fillDefaultFleet({
      project: project([{ lastProfileId: "claude" }, { harness: "grok", model: "grok-4.7" }]),
      profiles,
      defaultFleet: profiles.map((p) => p.id),
      services: api,
    });
    expect(result.created).toEqual(["codex", "antigravity", "opencode"]);
    expect(result.skipped).toEqual(["claude", "grok"]);
  });

  it("warns and skips unknown profiles", async () => {
    const api = services();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(fillDefaultFleet({ project: project(), profiles, defaultFleet: ["missing"], services: api }))
      .resolves.toEqual({ created: [], skipped: ["missing"] });
    expect(warn).toHaveBeenCalledWith("[default fleet] unknown profile: missing");
    warn.mockRestore();
  });

  it("stops after a prepare failure and keeps earlier created seats", async () => {
    const api = services();
    api.call.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === "add_worker") return { worker: { id: `seat-${args.harness}` } };
      if (args.profileId === "grok") throw new Error("prepare failed");
      return { ok: true };
    });
    await expect(fillDefaultFleet({ project: project(), profiles, defaultFleet: ["claude", "grok", "codex"], services: api }))
      .resolves.toEqual({ created: ["claude"], skipped: [], error: "prepare failed" });
    expect(api.call).toHaveBeenCalledTimes(4);
  });

  it("fires onProgress once per profile with the right index/total, then once for opening", async () => {
    const api = services();
    const steps: unknown[] = [];
    const result = await fillDefaultFleet({
      project: project(),
      profiles,
      defaultFleet: profiles.map((p) => p.id),
      services: api,
      onProgress: (step) => steps.push(step),
    });
    expect(result).toEqual({ created: profiles.map((p) => p.id), skipped: [] });
    expect(steps).toEqual([
      {
        phase: "creating",
        index: 1,
        total: 5,
        profileId: "claude",
        harness: "claude",
        label: "Claude",
        workerLabel: "Worker 1",
      },
      {
        phase: "creating",
        index: 2,
        total: 5,
        profileId: "grok",
        harness: "grok",
        label: "Grok",
        workerLabel: "Worker 2",
      },
      {
        phase: "creating",
        index: 3,
        total: 5,
        profileId: "codex",
        harness: "codex",
        label: "Codex",
        workerLabel: "Worker 3",
      },
      {
        phase: "creating",
        index: 4,
        total: 5,
        profileId: "antigravity",
        harness: "antigravity",
        label: "Antigravity",
        workerLabel: "Worker 4",
      },
      {
        phase: "creating",
        index: 5,
        total: 5,
        profileId: "opencode",
        harness: "opencode",
        label: "OpenCode",
        workerLabel: "Worker 5",
      },
      {
        phase: "opening",
        total: 5,
        index: 5,
      },
    ]);
  });
});

