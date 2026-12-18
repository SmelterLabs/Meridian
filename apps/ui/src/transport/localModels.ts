import type {
  LocalModelApplyResult,
  LocalModelOperations,
  LocalModelPlan,
  LocalModelSettings,
} from "../../../../shared/contracts/local-model-lifecycle";
import type {
  LocalEndpointInput,
  LocalModelCommandUpdate,
  LocalModelCommands,
  LocalModelsSnapshot,
} from "../../../../shared/contracts/local-models";
import { browserEndpoints, requestBridge } from "./http";
import { HttpTransportError } from "./types";

/** A refusal from a `/models/local` route, in the Bridge's own words. `plan` is set when the state changed under a plan. */
export class LocalModelsError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly plan?: LocalModelPlan) {
    super(message);
    this.name = "LocalModelsError";
  }
}

function url(path = ""): string {
  return `${browserEndpoints().httpBase}/models/local${path}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function read<T>(request: Promise<Response>, valid: (body: Record<string, unknown>) => boolean): Promise<T> {
  let response: Response;
  try {
    response = await request;
  } catch (error) {
    // A refusal carries a sentence for the user, a code, and sometimes the plan as it now stands.
    if (error instanceof HttpTransportError) {
      const { code, plan } = error.body;
      throw new LocalModelsError(
        error.message, error.status ?? 0, typeof code === "string" ? code : "error",
        isRecord(plan) ? plan as unknown as LocalModelPlan : undefined,
      );
    }
    throw error;
  }
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body) || !valid(body)) throw new LocalModelsError("Meridian answered in a form this page does not know.", 502, "invalid_response");
  return body as T;
}

function send(method: "POST" | "PUT", path: string, body: unknown): Promise<Response> {
  return requestBridge(url(path), { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

const isSnapshot = (body: Record<string, unknown>): boolean => Array.isArray(body.runtimes) && Array.isArray(body.endpoints);
const isSettings = (body: Record<string, unknown>): boolean => typeof body.oneModelPerServer === "boolean";

/** The model servers found on this computer and their models. `refresh` asks every server again. */
export function fetchLocalModels(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<LocalModelsSnapshot> {
  return read(requestBridge(url(options.refresh ? "?refresh=1" : ""), options.signal ? { signal: options.signal } : {}), isSnapshot);
}

/** Replaces the whole list of saved servers and answers with a fresh look at all of them. */
export function saveLocalEndpoints(endpoints: readonly LocalEndpointInput[]): Promise<LocalModelsSnapshot> {
  return read(send("PUT", "/endpoints", { endpoints }), isSnapshot);
}

/** What loading (or, with `unload`, unloading) a model would do. Changes nothing. */
export function planLocalModel(endpointId: string, model: string, unload = false): Promise<LocalModelPlan> {
  return read(send("POST", "/plan", { endpointId, model, ...(unload ? { unload: true } : {}) }),
    (body) => typeof body.action === "string" && typeof body.message === "string");
}

/** Carries out a plan. Answers once the server reports the result. */
export function applyLocalModel(token: string, allowActiveTurns = false, allowConflict = false): Promise<LocalModelApplyResult> {
  return read(send("POST", "/apply", {
    token, ...(allowActiveTurns ? { allowActiveTurns: true } : {}), ...(allowConflict ? { allowConflict: true } : {}),
  }),
    (body) => typeof body.action === "string" && Array.isArray(body.loaded));
}

/** Stops the change running on a server. */
export function cancelLocalModel(endpointId: string): Promise<{ cancelled: boolean }> {
  return read(send("POST", "/cancel", { endpointId }), (body) => typeof body.cancelled === "boolean");
}

/** The changes running now, Meridian's turns on local models, and the settings. */
export function fetchLocalModelOperations(signal?: AbortSignal): Promise<LocalModelOperations> {
  return read(requestBridge(url("/operations"), signal ? { signal } : {}),
    (body) => Array.isArray(body.operations) && Array.isArray(body.turns) && isRecord(body.settings));
}

/** The start and stop commands saved for models, and whether this browser may change them. */
export function fetchLocalModelCommands(): Promise<LocalModelCommands> {
  return read(requestBridge(url("/commands"), {}), (body) => typeof body.editable === "boolean" && Array.isArray(body.commands));
}

/** Saves one model's commands, or removes them with `command: null`. Refused (403) from another device. */
export function saveLocalModelCommand(update: LocalModelCommandUpdate): Promise<LocalModelCommands> {
  return read(send("PUT", "/commands", update), (body) => typeof body.editable === "boolean" && Array.isArray(body.commands));
}

export function saveLocalModelSettings(settings: LocalModelSettings): Promise<LocalModelSettings> {
  return read(send("PUT", "/settings", settings), isSettings);
}
