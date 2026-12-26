import { requestBridge } from "./http";
import { HttpTransportError } from "./types";
import { resolveBridgeUrl, type BridgeLocation } from "../settings/bridgeClient";
import type { NewModel, NewModelsSeenRequest } from "../../../../shared/contracts/new-models";

export type { NewModel };

/** Mirrors `ModelDefaultsHarness` in apps/bridge/src/model-defaults-policy.ts. */
export const MODEL_FLEET_HARNESSES = ["claude", "codex", "grok", "antigravity", "opencode", "muse"] as const;
export type ModelDefaultsHarness = (typeof MODEL_FLEET_HARNESSES)[number];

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

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const nullableString = (value: unknown): value is string | null => value === null || typeof value === "string";
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function isModelFleetHarness(value: unknown): value is ModelDefaultsHarness {
  return typeof value === "string" && (MODEL_FLEET_HARNESSES as readonly string[]).includes(value);
}

function sameHarnessSet(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === MODEL_FLEET_HARNESSES.length && MODEL_FLEET_HARNESSES.every((id) => Object.prototype.hasOwnProperty.call(value, id));
}

function validModels(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const model of value) {
    if (!record(model) || !nonEmptyString(model.id) || typeof model.label !== "string" || seen.has(model.id)) return false;
    seen.add(model.id);
    if (model.efforts === null) continue;
    if (!Array.isArray(model.efforts)) return false;
    const efforts = new Set<string>();
    for (const effort of model.efforts) {
      if (!nonEmptyString(effort) || efforts.has(effort)) return false;
      efforts.add(effort);
    }
  }
  return true;
}

function validInventory(value: unknown): boolean {
  return record(value) && (value.source === "live" || value.source === "static") && nullableString(value.error) && validModels(value.models);
}

function validSelection(value: unknown): boolean {
  return record(value) && nonEmptyString(value.model) && nonEmptyString(value.effort);
}

function validChange(value: unknown): boolean {
  return record(value) && isModelFleetHarness(value.harness) && nonEmptyString(value.from) && nonEmptyString(value.to) &&
    (value.reason === "superseded" || value.reason === "default-changed") && count(value.profiles) &&
    typeof value.at === "string";
}

export function parseModelFleetSnapshot(value: unknown): ModelFleetSnapshot {
  const invalid = () => new Error("The model fleet service returned an invalid response.");
  if (!record(value) || value.schema !== "meridian-model-fleet/v1" || !nullableString(value.refreshedAt)) throw invalid();
  if (!record(value.harnesses) || !sameHarnessSet(value.harnesses)) throw invalid();
  for (const id of MODEL_FLEET_HARNESSES) if (!validInventory(value.harnesses[id])) throw invalid();
  if (!record(value.defaults) || !sameHarnessSet(value.defaults)) throw invalid();
  for (const id of MODEL_FLEET_HARNESSES) if (!validSelection(value.defaults[id])) throw invalid();
  if (!Array.isArray(value.lastChanges) || value.lastChanges.length > 50 || !value.lastChanges.every(validChange)) throw invalid();
  return value as unknown as ModelFleetSnapshot;
}

export class CliUpdateInProgressError extends Error {
  readonly code = "cli_update_in_progress" as const;
  readonly status = 409 as const;
  constructor(message?: string) {
    super(message?.trim() ? message : "A CLI update is in progress. Wait for it to finish, then refresh models.");
    this.name = "CliUpdateInProgressError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ModelNotSelectableError extends Error {
  readonly code = "model_not_selectable" as const;
  readonly status = 400 as const;
  constructor(message?: string) {
    super(message?.trim() ? message : "That model is not selectable for this harness.");
    this.name = "ModelNotSelectableError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EffortNotSupportedError extends Error {
  readonly code = "effort_not_supported" as const;
  readonly status = 400 as const;
  constructor(message?: string) {
    super(message?.trim() ? message : "That effort is not supported for this model.");
    this.name = "EffortNotSupportedError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface ModelFleetOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly location?: BridgeLocation;
  readonly signal?: AbortSignal;
}

function failureFor(error: HttpTransportError): Error {
  if (error.status === 404) return new Error("Model fleet is not available on this Bridge yet.");
  const { code, error: detail } = error.body;
  const message = typeof detail === "string" ? detail : "";
  if (error.status === 409 && code === "cli_update_in_progress") return new CliUpdateInProgressError(message);
  if (error.status === 400 && code === "model_not_selectable") return new ModelNotSelectableError(message);
  if (error.status === 400 && code === "effort_not_supported") return new EffortNotSupportedError(message);
  return new Error(message || `Model fleet request failed (HTTP ${error.status}).`);
}

async function request(options: ModelFleetOptions, method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<ModelFleetSnapshot> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await requestBridge(
      `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}${path}`,
      { method, headers, signal: options.signal, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
      options,
    );
  } catch (error) {
    if (error instanceof HttpTransportError) throw failureFor(error);
    throw new Error("Couldn't reach the model fleet service.");
  }
  let parsed: unknown;
  try { parsed = await response.json(); }
  catch { throw new Error("The model fleet service returned invalid JSON."); }
  return parseModelFleetSnapshot(parsed);
}

export const getModelFleet = (options: ModelFleetOptions = {}) => request(options, "GET", "/models/inventory");
export const refreshModelFleet = (options: ModelFleetOptions = {}) => request(options, "POST", "/models/inventory/refresh", {});

export function putModelDefault(input: ModelSelectionInput, options: ModelFleetOptions = {}) {
  if (!input || !isModelFleetHarness(input.harness) || !nonEmptyString(input.model) || !nonEmptyString(input.effort)) {
    throw new Error("Select a supported harness, model and effort.");
  }
  return request(options, "PUT", "/models/defaults", { harness: input.harness, model: input.model, effort: input.effort });
}

/** A model a coding CLI lists that nobody has marked seen on this install (`GET /models/new`). */

function parseNewModels(value: unknown): NewModel[] {
  const models = (value as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) throw new Error("The Bridge did not return the new models.");
  return models.filter((model): model is NewModel =>
    record(model) && isModelFleetHarness(model.provider) && nonEmptyString(model.id) && typeof model.label === "string");
}

async function requestNewModels(options: ModelFleetOptions, method: "GET" | "POST", path: string, body?: unknown): Promise<NewModel[]> {
  let response: Response;
  try {
    response = await requestBridge(
      `${resolveBridgeUrl(options.baseUrl, options.location).replace(/\/+$/, "")}${path}`,
      { method, signal: options.signal, ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) },
      options,
    );
  } catch (error) {
    if (error instanceof HttpTransportError) {
      const detail = error.body.error;
      throw new Error(typeof detail === "string" && detail ? detail : `The new models could not be read (HTTP ${error.status}).`);
    }
    throw new Error("Couldn't reach the Bridge.");
  }
  return parseNewModels(await response.json().catch(() => null));
}

/** The models still new. The Bridge keeps which were seen, so every device gets the same answer. */
export const getNewModels = (options: ModelFleetOptions = {}) => requestNewModels(options, "GET", "/models/new");

/** Marks models seen for every device, and answers with the ones still new. */
export function markModelsSeen(models: NewModelsSeenRequest["models"], options: ModelFleetOptions = {}) {
  const request: NewModelsSeenRequest = { models: models.map(({ provider, id }) => ({ provider, id })) };
  return requestNewModels(options, "POST", "/models/new/seen", request);
}
