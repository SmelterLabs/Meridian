import { publishFleetInventory } from "../models/fleetInventoryClient";
import {
  getModelFleet,
  putModelDefault,
  refreshModelFleet,
  type ModelDefaultsHarness,
  type ModelFleetSnapshot,
  type ModelSelectionInput,
} from "../transport/modelFleet";

export interface ModelFleetClient {
  get(signal: AbortSignal): Promise<ModelFleetSnapshot>;
  refresh(signal: AbortSignal): Promise<ModelFleetSnapshot>;
  putDefault(input: ModelSelectionInput, signal: AbortSignal): Promise<ModelFleetSnapshot>;
}

const bridgeClient: ModelFleetClient = {
  get: (signal) => getModelFleet({ signal }),
  refresh: (signal) => refreshModelFleet({ signal }),
  putDefault: (input, signal) => putModelDefault(input, { signal }),
};

export interface FleetViewState {
  readonly open: boolean;
  readonly pending: boolean;
  readonly savingHarness: ModelDefaultsHarness | null;
  readonly data: ModelFleetSnapshot | null;
  readonly error: string | null;
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export class FleetController {
  private state: FleetViewState = { open: false, pending: false, savingHarness: null, data: null, error: null };
  private listeners = new Set<() => void>();
  private epoch = 0;
  private read: AbortController | null = null;
  private mutation: AbortController | null = null;

  constructor(private client: ModelFleetClient = bridgeClient) {}

  getSnapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.close();
    };
  };

  private set(patch: Partial<FleetViewState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** Drop every in-flight response. A later resolution cannot pass the epoch check. */
  private stop() {
    this.epoch += 1;
    this.read?.abort();
    this.read = null;
    this.mutation?.abort();
    this.mutation = null;
  }

  private start(slot: "read" | "mutation"): { epoch: number; signal: AbortSignal } {
    this.stop();
    const epoch = this.epoch;
    const controller = new AbortController();
    if (slot === "read") this.read = controller;
    else this.mutation = controller;
    return { epoch, signal: controller.signal };
  }

  private finish(epoch: number, slot: "read" | "mutation", apply: () => void) {
    if (epoch !== this.epoch || !this.state.open) return;
    if (slot === "read") this.read = null;
    else this.mutation = null;
    apply();
  }

  /** Keep a snapshot the epoch check already accepted, and hand it to the pickers. */
  private store(data: ModelFleetSnapshot) {
    publishFleetInventory(data);
    this.set({ data, pending: false, savingHarness: null, error: null });
  }

  open = () => {
    if (this.state.open) return;
    this.set({ open: true });
    this.load();
  };

  close = () => {
    this.stop();
    this.set({ open: false, pending: false, savingHarness: null });
  };

  load = () => {
    if (!this.state.open) return;
    const { epoch, signal } = this.start("read");
    this.set({ pending: true, savingHarness: null, error: null });
    void this.client.get(signal).then(
      (data) => this.finish(epoch, "read", () => this.store(data)),
      (failure: unknown) => this.finish(epoch, "read", () => this.set({ pending: false, error: messageOf(failure) })),
    );
  };

  refresh = () => {
    if (!this.state.open || this.state.pending || this.state.savingHarness) return;
    this.mutate(null, (signal) => this.client.refresh(signal));
  };

  setDefault = (input: ModelSelectionInput) => {
    if (!this.state.open || this.state.pending || this.state.savingHarness) return;
    const current = this.state.data?.defaults[input.harness];
    if (current && current.model === input.model && current.effort === input.effort) return;
    this.mutate(input.harness, (signal) => this.client.putDefault(input, signal));
  };

  private mutate(savingHarness: ModelDefaultsHarness | null, request: (signal: AbortSignal) => Promise<ModelFleetSnapshot>) {
    const { epoch, signal } = this.start("mutation");
    this.set({ pending: savingHarness === null, savingHarness, error: null });
    void request(signal).then(
      (data) => this.finish(epoch, "mutation", () => this.store(data)),
      (failure: unknown) => this.finish(epoch, "mutation", () => this.set({ pending: false, savingHarness: null, error: messageOf(failure) })),
    );
  }
}

export const fleetController = new FleetController();
