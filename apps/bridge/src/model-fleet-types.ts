import type { ModelDefaultsHarness } from "./model-defaults-policy.js";

/**
 * Shared contract for the fleet model-defaults arc
 * (docs/plans/2026-11-18-fleet-model-defaults-plan.md, spec
 * docs/specs/2026-11-18-fleet-model-defaults.md). PM-authored and frozen:
 * the inventory slice produces these, the apply slice consumes them, the
 * wiring slice serves them. Change it only through the PM.
 */

/** One model a harness CLI reports it can run. */
export interface InventoryModel {
  readonly id: string;
  readonly label: string;
  /** Effort tiers the CLI reports for this model; null when it reports none. */
  readonly efforts: readonly string[] | null;
}

export interface HarnessInventory {
  /** "live" = read from the CLI just now; "static" = Meridian's built-in list. */
  readonly source: "live" | "static";
  readonly models: readonly InventoryModel[];
  /** Why a live read fell back to the static list; null when it did not. */
  readonly error: string | null;
}

export type FleetInventory = Record<ModelDefaultsHarness, HarnessInventory>;

/** A newly appeared model that replaces an older one of the same family. */
export interface ModelSupersession {
  readonly harness: ModelDefaultsHarness;
  readonly from: string;
  readonly to: string;
}

export interface ModelInventoryRefresh {
  readonly refreshedAt: string;
  readonly harnesses: FleetInventory;
  /** Only supersessions first seen by THIS refresh; empty on a repeat. */
  readonly supersessions: readonly ModelSupersession[];
}

export interface ModelSelectionInput {
  readonly harness: ModelDefaultsHarness;
  readonly model: string;
  readonly effort: string;
}

/** One line of what a refresh or a default change did to saved selections. */
export interface ModelChangeReport {
  readonly harness: ModelDefaultsHarness;
  readonly from: string;
  readonly to: string;
  readonly reason: "superseded" | "default-changed";
  /** Saved profiles rewritten from `from` to `to`. */
  readonly profiles: number;
  /** Worker seats rewritten from `from` to `to`, across every project. */
  readonly workers: number;
  readonly at: string;
}

/** Body of GET /models/inventory, POST /models/inventory/refresh and PUT /models/defaults. */
export interface ModelFleetSnapshot {
  readonly schema: "meridian-model-fleet/v1";
  readonly refreshedAt: string | null;
  readonly harnesses: FleetInventory;
  /** The saved launch default per harness (the harness-id profile). */
  readonly defaults: Record<ModelDefaultsHarness, { readonly model: string; readonly effort: string }>;
  /** Newest first, capped at 50. */
  readonly lastChanges: readonly ModelChangeReport[];
}
