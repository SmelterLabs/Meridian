/** Wire shapes for loading, swapping and unloading models on a local server (`/models/local/plan`, `/apply`, ...). */

/**
 * - `load`: the model is put in memory and nothing is taken out.
 * - `swap`: other models are taken out first.
 * - `unload`: the model is taken out.
 * - `none`: nothing to do. The model is already as asked, or the server serves it without being told.
 * - `unavailable`: Meridian cannot bring this about. `message` says why.
 */
export type LocalModelAction = "load" | "swap" | "unload" | "none" | "unavailable";

/** A turn Meridian itself is running on a local model. Turns of other programs are not known. */
export interface LocalModelTurn {
  readonly id: string;
  readonly endpointId: string;
  readonly model: string;
  /** What the turn belongs to, in words: a task's title, a project's chat, a review. */
  readonly label: string;
}

/** The body of `POST /models/local/plan`. With `unload`, the model is taken out of memory instead of loaded. */
export interface LocalModelPlanRequest {
  readonly endpointId: string;
  readonly model: string;
  readonly unload?: boolean;
}

/** What `apply` would do, read from the server at this moment. Nothing has been changed. */
export interface LocalModelPlan {
  /** Covers the request and the state it was read in. Null when there is nothing to apply. */
  readonly token: string | null;
  readonly endpointId: string;
  /** The server's name as its row shows it. */
  readonly endpointName: string;
  readonly model: string;
  readonly action: LocalModelAction;
  /** The models in memory now. */
  readonly loaded: readonly string[];
  /** The models that would be taken out, in order. */
  readonly unload: readonly string[];
  /** The model that would be put in, or null. */
  readonly load: string | null;
  /** Meridian's turns running on a model that would be taken out. */
  readonly activeTurns: readonly LocalModelTurn[];
  /** True when `apply` needs `allowActiveTurns`: an unload that would stop those turns. */
  readonly needsAllowActiveTurns: boolean;
  /** Why `apply` would refuse as things stand (`turn_running`), or null. */
  readonly blocked: { readonly code: string; readonly message: string } | null;
  /** One sentence for the user saying what will happen, or why nothing can. */
  readonly message: string;
  /**
   * A port another program is listening on, which the model being started is
   * saved to compete with. `apply` then needs `allowConflict`.
   */
  readonly conflictPort?: number | null;
}

/** The body of `POST /models/local/apply`. */
export interface LocalModelApplyRequest {
  readonly token: string;
  readonly allowActiveTurns?: boolean;
  /** The user's yes to starting a model while the plan's conflict port is in use. */
  readonly allowConflict?: boolean;
}

export interface LocalModelApplyResult {
  readonly endpointId: string;
  readonly model: string;
  readonly action: LocalModelAction;
  /** The models in memory when the work was done. */
  readonly loaded: readonly string[];
}

export type LocalModelPhase = "unloading" | "loading" | "ready" | "failed";

/** One step of a load, swap or unload. Sent on every open chat stream as `{ type: "local-model", progress }`. */
export interface LocalModelProgress {
  readonly operationId: string;
  readonly endpointId: string;
  readonly endpointName: string;
  readonly phase: LocalModelPhase;
  /** The model this phase is about. Null for `ready` after an unload. */
  readonly model: string | null;
  /** `Unloading <model>`, `Loading <model>`, `Ready`, or `Failed: <reason>`. */
  readonly message: string;
  /** True on a `failed` phase that the user asked for. */
  readonly cancelled?: boolean;
  /** ISO time. */
  readonly at: string;
}

export interface LocalModelSettings {
  /** Picking a model takes every other loaded model on that server out of memory first. Default true. */
  readonly oneModelPerServer: boolean;
}

/** `GET /models/local/operations`: what is being changed right now, and Meridian's turns on local models. */
export interface LocalModelOperations {
  /** The latest phase of each load, swap or unload still running. */
  readonly operations: readonly LocalModelProgress[];
  readonly turns: readonly LocalModelTurn[];
  readonly settings: LocalModelSettings;
}
