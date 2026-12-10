import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelFleetSnapshot } from "../transport/modelFleet";

const getModelFleet = vi.hoisted(() => vi.fn());

vi.mock("../transport/modelFleet", () => ({
  getModelFleet,
}));

import {
  getLiveFleetInventory,
  primeFleetInventory,
  publishFleetInventory,
  resetFleetInventoryForTesting,
  subscribeFleetInventory,
} from "./fleetInventoryClient";

function snap(refreshedAt: string | null): ModelFleetSnapshot {
  return { refreshedAt } as ModelFleetSnapshot;
}

describe("fleetInventoryClient", () => {
  afterEach(() => {
    resetFleetInventoryForTesting();
    getModelFleet.mockReset();
  });

  it("primes once, stores the snapshot and notifies subscribers", async () => {
    getModelFleet.mockResolvedValueOnce(snap("once"));
    const listener = vi.fn();
    const unsubscribe = subscribeFleetInventory(listener);
    await Promise.all([primeFleetInventory(), primeFleetInventory()]);
    expect(getModelFleet).toHaveBeenCalledTimes(1);
    expect(getLiveFleetInventory()?.refreshedAt).toBe("once");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("never rejects and keeps the previous snapshot when the load fails", async () => {
    publishFleetInventory(snap("kept"));
    getModelFleet.mockRejectedValueOnce(new Error("down"));
    await expect(primeFleetInventory()).resolves.toBeUndefined();
    expect(getLiveFleetInventory()?.refreshedAt).toBe("kept");
  });

  it("keeps a snapshot published while a prime is still in flight", async () => {
    let resolve!: (value: ModelFleetSnapshot) => void;
    getModelFleet.mockReturnValueOnce(new Promise<ModelFleetSnapshot>((pass) => {
      resolve = pass;
    }));
    const pending = primeFleetInventory();
    const newer = snap("newer");
    publishFleetInventory(newer);
    resolve(snap("stale"));
    await pending;
    expect(getLiveFleetInventory()).toBe(newer);
  });
});
