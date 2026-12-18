import { describe, expect, it } from "vitest";

import type { ChatDriver } from "../project-chat/cli-drivers.js";
import { LocalModelLifecycleError } from "./lifecycle.js";
import { gateLocalTurns, localModelResolver, localProviderSlugs, turnRefusalText, type LocalTurnGate } from "./turn-gate.js";
import type { TurnAdmission } from "./lifecycle.js";

function fakeDriver(provider: ChatDriver["provider"] = "opencode") {
  const calls: string[] = [];
  const driver: ChatDriver = {
    provider,
    exited: new Promise(() => {}),
    send: async (text) => { calls.push(`send ${text}`); return "finished"; },
    steer: async (text) => { calls.push(`steer ${text}`); },
    cancel: () => { calls.push("cancel"); },
    setModel: async (model) => { calls.push(`model ${model}`); },
    close: () => { calls.push("close"); },
  };
  return { driver, calls };
}

/** A gate whose local models are the ones under the `nest` provider. */
function fakeGate(admit: (admission: TurnAdmission) => Promise<() => void>) {
  const admitted: TurnAdmission[] = [];
  const gate: LocalTurnGate = {
    lifecycle: { admitTurn: (admission) => { admitted.push(admission); return admit(admission); } },
    resolve: async (modelId) => modelId.startsWith("nest/") ? { endpointId: "default:1", model: modelId.slice(5) } : null,
  };
  return { gate, admitted };
}

const options = (lines: unknown[] = []) => ({
  modelId: "nest/heron:latest",
  label: () => "Count eggs",
  notice: (line: unknown) => { lines.push(line); },
});

describe("gateLocalTurns", () => {
  it("leaves another CLI's driver, and a driver without a gate, as they are", () => {
    const { gate } = fakeGate(async () => () => {});
    const claude = fakeDriver("claude").driver;
    expect(gateLocalTurns(claude, gate, options())).toBe(claude);
    const opencode = fakeDriver().driver;
    expect(gateLocalTurns(opencode, undefined, options())).toBe(opencode);
  });

  it("admits the turn before the CLI is asked, and ends it when the reply ends", async () => {
    const { driver, calls } = fakeDriver();
    let released = 0;
    const { gate, admitted } = fakeGate(async () => { calls.push("admitted"); return () => { released += 1; }; });
    const gated = gateLocalTurns(driver, gate, options());
    expect(await gated.send("hello", [])).toBe("finished");
    expect(calls).toEqual(["admitted", "send hello"]);
    expect(admitted[0]).toMatchObject({ endpointId: "default:1", model: "heron:latest", label: "Count eggs" });
    expect(released).toBe(1);
  });

  it("does not gate a model that is not local, and follows a model change", async () => {
    const { driver, calls } = fakeDriver();
    const { gate, admitted } = fakeGate(async () => () => {});
    const gated = gateLocalTurns(driver, gate, { ...options(), modelId: "cloud/big-1" });
    await gated.send("one", []);
    expect(admitted).toHaveLength(0);
    await gated.setModel("nest/wren:3b");
    await gated.send("two", []);
    expect(admitted).toMatchObject([{ model: "wren:3b" }]);
    expect(calls).toEqual(["send one", "model nest/wren:3b", "send two"]);
  });

  it("writes each phase to the chat as one line that changes", async () => {
    const lines: { id: string; text: string; failed: boolean }[] = [];
    const { gate } = fakeGate(async (admission) => {
      const at = "2030-01-01T00:00:00.000Z";
      const step = { operationId: "op", endpointId: "default:1", endpointName: "Nest", at };
      admission.onWait?.();
      admission.onProgress?.({ ...step, phase: "unloading", model: "sparrow:7b", message: "Unloading sparrow:7b" });
      admission.onProgress?.({ ...step, phase: "loading", model: "heron:latest", message: "Loading heron:latest" });
      admission.onProgress?.({ ...step, phase: "ready", model: "heron:latest", message: "Ready" });
      return () => {};
    });
    await gateLocalTurns(fakeDriver().driver, gate, options(lines)).send("hello", []);
    expect(lines.map((line) => line.text)).toEqual([
      "Waiting for the model server to finish changing models…",
      "Nest: unloading sparrow:7b…",
      "Nest: loading heron:latest…",
      "Nest: heron:latest is ready.",
    ]);
    expect(new Set(lines.slice(1).map((line) => line.id)).size).toBe(1);
    expect(lines.every((line) => !line.failed)).toBe(true);
  });

  it("fails the turn with the engine's words and never asks the CLI", async () => {
    const { driver, calls } = fakeDriver();
    const { gate } = fakeGate(async () => {
      throw new LocalModelLifecycleError(409, "turn_running", 'Nest cannot switch to heron:latest: "Tidy the nest" is running.');
    });
    await expect(gateLocalTurns(driver, gate, options()).send("hello", []))
      .rejects.toThrow('Nest cannot switch to heron:latest: "Tidy the nest" is running.');
    expect(calls).toEqual([]);
  });

  it("a stop while the model is loading ends the wait, not a reply the CLI never began", async () => {
    const { driver, calls } = fakeDriver();
    const { gate } = fakeGate((admission) => new Promise((_, reject) => {
      admission.signal?.addEventListener("abort", () => reject(new LocalModelLifecycleError(409, "cancelled", "Cancelled.")));
    }));
    const gated = gateLocalTurns(driver, gate, options());
    const sending = gated.send("hello", []);
    await new Promise((resolve) => setTimeout(resolve, 10));
    gated.cancel();
    expect(await sending).toBe("interrupted");
    expect(calls).toEqual([]);
    // With nothing being loaded, Stop goes to the CLI as before.
    gated.cancel();
    expect(calls).toEqual(["cancel"]);
  });
});

describe("localModelResolver", () => {
  const runtimes = [
    { id: "default:11434", source: "default", kind: "ollama" },
    { id: "Garage_Box", source: "endpoint", kind: "lmstudio" },
    { id: "default:8080", source: "default", kind: null },
  ] as const;
  const resolve = localModelResolver({ snapshot: async () => ({ checkedAt: "", endpoints: [], runtimes: runtimes as never }) });

  it("matches a provider id to the server it was written for", async () => {
    expect(localProviderSlugs(runtimes[0])).toEqual(["ollama", "local-default-11434"]);
    expect(localProviderSlugs(runtimes[1])).toEqual(["local-garage-box"]);
    expect(await resolve("ollama/heron:latest")).toEqual({ endpointId: "default:11434", model: "heron:latest" });
    expect(await resolve("local-garage-box/aviary/wren-3b")).toEqual({ endpointId: "Garage_Box", model: "aviary/wren-3b" });
  });

  it("says why a turn cannot start in one sentence that names the server and the model", () => {
    expect(turnRefusalText(
      new LocalModelLifecycleError(409, "server_unavailable", "Nest is not running. Start it, then try again."), "sparrow:7b",
    )).toBe("sparrow:7b cannot be used right now: Nest is not running. Start it, then try again.");
    expect(turnRefusalText(
      new LocalModelLifecycleError(409, "model_unavailable", "Nest has no model named sparrow:7b."), "sparrow:7b",
    )).toBe("Nest has no model named sparrow:7b. Pick another model, or add sparrow:7b to that server.");
    expect(turnRefusalText(new LocalModelLifecycleError(409, "turn_running", "Busy."), "sparrow:7b")).toBe("Busy.");
  });

  it("answers null for anything that is not a local model", async () => {
    expect(await resolve("cloud/big-1")).toBeNull();
    expect(await resolve("lmstudio/aviary/wren-3b")).toBeNull();
    expect(await resolve("no-provider")).toBeNull();
    expect(await resolve("ollama/")).toBeNull();
  });
});
