import { afterEach, describe, expect, it, vi } from "vitest";
import { getLiveFleetInventory, resetFleetInventoryForTesting } from "../models/fleetInventoryClient";
import { FleetController, type ModelFleetClient } from "./controller";
import { ModelNotSelectableError, MODEL_FLEET_HARNESSES, type ModelDefaultsHarness, type ModelFleetSnapshot } from "../transport/modelFleet";

function snapshot(refreshedAt: string | null = null): ModelFleetSnapshot {
  const harnesses = {} as ModelFleetSnapshot["harnesses"];
  const defaults = {} as ModelFleetSnapshot["defaults"];
  for (const harness of MODEL_FLEET_HARNESSES) {
    harnesses[harness] = { source: "static", models: [{ id: `${harness}-model`, label: harness, efforts: null }], error: null };
    defaults[harness] = { model: `${harness}-model`, effort: "high" };
  }
  return { schema: "meridian-model-fleet/v1", refreshedAt, harnesses, defaults, lastChanges: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((pass, fail) => { resolve = pass; reject = fail; });
  return { promise, resolve, reject };
}

const settle = async () => { for (let i = 0; i < 8; ++i) await Promise.resolve(); };

function setup() {
  const client = {
    get: vi.fn<ModelFleetClient["get"]>().mockResolvedValue(snapshot()),
    refresh: vi.fn<ModelFleetClient["refresh"]>().mockResolvedValue(snapshot("refreshed")),
    putDefault: vi.fn<ModelFleetClient["putDefault"]>().mockResolvedValue(snapshot("saved")),
  };
  return { client, controller: new FleetController(client) };
}

describe("model fleet controller", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetFleetInventoryForTesting();
  });

  it("loads on open and does not fetch while closed", async () => {
    const { client, controller } = setup();
    const unsubscribe = controller.subscribe(() => {});
    await settle();
    expect(client.get).not.toHaveBeenCalled();
    controller.open();
    await settle();
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().open).toBe(true);
    expect(controller.getSnapshot().pending).toBe(false);
    expect(controller.getSnapshot().data?.schema).toBe("meridian-model-fleet/v1");
    controller.open();
    await settle();
    expect(client.get).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(controller.getSnapshot().open).toBe(false);
  });

  it("refreshes and stores the returned snapshot", async () => {
    const { client, controller } = setup();
    controller.open();
    await settle();
    controller.refresh();
    await settle();
    expect(client.refresh).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().data?.refreshedAt).toBe("refreshed");
    expect(getLiveFleetInventory()?.refreshedAt).toBe("refreshed");
    expect(controller.getSnapshot().pending).toBe(false);
    expect(controller.getSnapshot().error).toBeNull();
    controller.close();
  });

  it("saves a default and shows the returned snapshot", async () => {
    const { client, controller } = setup();
    controller.open();
    await settle();
    const input = { harness: "codex" as ModelDefaultsHarness, model: "gpt-6.2-sol", effort: "medium" };
    controller.setDefault(input);
    expect(controller.getSnapshot().savingHarness).toBe("codex");
    await settle();
    expect(client.putDefault).toHaveBeenCalledExactlyOnceWith(input, expect.any(AbortSignal));
    expect(controller.getSnapshot().data?.refreshedAt).toBe("saved");
    expect(controller.getSnapshot().savingHarness).toBeNull();
    controller.setDefault({ harness: "codex", model: "codex-model", effort: "high" });
    expect(client.putDefault).toHaveBeenCalledTimes(1);
    controller.close();
  });

  it("ignores an older response after a newer load", async () => {
    const { client, controller } = setup();
    const older = deferred<ModelFleetSnapshot>();
    client.get.mockReturnValueOnce(older.promise);
    controller.open();
    await settle();
    client.get.mockResolvedValueOnce(snapshot("newer"));
    controller.load();
    await settle();
    older.resolve(snapshot("stale"));
    await settle();
    expect(controller.getSnapshot().data?.refreshedAt).toBe("newer");
    expect(getLiveFleetInventory()?.refreshedAt).toBe("newer");
    expect(controller.getSnapshot().error).toBeNull();
    const staleSave = deferred<ModelFleetSnapshot>();
    client.putDefault.mockReturnValueOnce(staleSave.promise);
    controller.setDefault({ harness: "grok", model: "grok-4.7", effort: "high" });
    await settle();
    client.get.mockResolvedValueOnce(snapshot("after-save"));
    controller.load();
    await settle();
    staleSave.resolve(snapshot("stale-save"));
    await settle();
    expect(controller.getSnapshot().data?.refreshedAt).toBe("after-save");
    expect(getLiveFleetInventory()?.refreshedAt).toBe("after-save");
    controller.close();
  });

  it("keeps the last snapshot when a request fails and ignores a stale error", async () => {
    const { client, controller } = setup();
    const slow = deferred<ModelFleetSnapshot>();
    client.get.mockReturnValueOnce(slow.promise);
    controller.open();
    await settle();
    controller.load();
    await settle();
    const kept = controller.getSnapshot().data;
    slow.reject(new Error("stale failure"));
    await settle();
    expect(controller.getSnapshot().data).toBe(kept);
    expect(controller.getSnapshot().error).toBeNull();
    client.refresh.mockRejectedValueOnce(new ModelNotSelectableError("That model is not selectable for this harness."));
    controller.refresh();
    await settle();
    expect(controller.getSnapshot().data).toBe(kept);
    expect(controller.getSnapshot().error).toBe("That model is not selectable for this harness.");
    expect(controller.getSnapshot().pending).toBe(false);
    expect(controller.getSnapshot().savingHarness).toBeNull();
    controller.close();
  });

  it("stores a 404 message without a snapshot", async () => {
    const { client, controller } = setup();
    client.get.mockRejectedValueOnce(new Error("Model fleet is not available on this Bridge yet."));
    controller.open();
    await settle();
    expect(controller.getSnapshot().data).toBeNull();
    expect(controller.getSnapshot().pending).toBe(false);
    expect(controller.getSnapshot().error).toContain("not available on this Bridge yet");
    controller.close();
  });

  it("drops a response that arrives after close", async () => {
    const { client, controller } = setup();
    const slow = deferred<ModelFleetSnapshot>();
    client.get.mockReturnValueOnce(slow.promise);
    controller.open();
    await settle();
    const signal = client.get.mock.calls[0][0];
    controller.close();
    expect(signal.aborted).toBe(true);
    slow.resolve(snapshot("late"));
    await settle();
    expect(controller.getSnapshot().open).toBe(false);
    expect(controller.getSnapshot().data).toBeNull();
    expect(controller.getSnapshot().pending).toBe(false);
  });

  it("does not start a second save while one is in flight", async () => {
    const { client, controller } = setup();
    const slow = deferred<ModelFleetSnapshot>();
    client.putDefault.mockReturnValueOnce(slow.promise);
    controller.open();
    await settle();
    controller.setDefault({ harness: "codex", model: "next", effort: "high" });
    controller.setDefault({ harness: "grok", model: "other", effort: "high" });
    controller.refresh();
    expect(client.putDefault).toHaveBeenCalledTimes(1);
    expect(client.refresh).not.toHaveBeenCalled();
    slow.resolve(snapshot("done"));
    await settle();
    expect(controller.getSnapshot().savingHarness).toBeNull();
    controller.close();
  });
});
