import { useEffect, useSyncExternalStore } from "react";
import type {
  LocalModelPlan,
  LocalModelProgress,
  LocalModelSettings,
} from "../../../../shared/contracts/local-model-lifecycle";
import type { LocalModelsSnapshot, LocalRuntime } from "../../../../shared/contracts/local-models";
import { LOCAL_KIND_PROVIDER_NAMES, splitLocalModelId } from "../../../../shared/local-model-id.js";
import {
  LocalModelsError,
  applyLocalModel,
  fetchLocalModelOperations,
  fetchLocalModels,
  planLocalModel,
} from "../transport/localModels";

/**
 * What the cockpit knows about the model servers on this computer: one store
 * that every model picker and the Settings section read, and the one way a
 * model is loaded, swapped or unloaded from the page.
 */

/** The small word beside a local model. */
export type LocalStateWord = "loaded" | "not loaded" | "server offline" | "cannot swap";

export interface LocalModelView {
  /** The OpenCode model id, `<provider>/<model>`. */
  readonly id: string;
  /** The server's row id. Null when no row is known for the provider (its server is off, or was removed). */
  readonly serverId: string | null;
  readonly serverName: string;
  /** The id as the server reports it. */
  readonly model: string;
  readonly word: LocalStateWord;
  /** What picking it would do on the server ("Unloads A, loads B"), or null when nothing would change. */
  readonly swap: string | null;
  readonly contextWindow: number | null;
}

export interface LocalModelsState {
  readonly snapshot: LocalModelsSnapshot | null;
  readonly settings: LocalModelSettings;
  /** The latest phase of a change this page started or saw, by server row id. */
  readonly progress: Readonly<Record<string, LocalModelProgress>>;
  /** Why the servers could not be read, in words. */
  readonly error: string | null;
  readonly loading: boolean;
}

/** Strips a leading `opencode:`; the rest is the OpenCode model id. Null for another CLI's model. */
export function opencodeModelId(id: string): string | null {
  const colon = id.indexOf(":");
  const slash = id.indexOf("/");
  // A CLI prefix comes before the first slash; a colon after it belongs to the model's own id (`sparrow:7b`).
  if (colon < 0 || (slash >= 0 && slash < colon)) return id;
  return id.slice(0, colon) === "opencode" ? id.slice(colon + 1) : null;
}

/** True for a model on a local server, written as `opencode:<provider>/<model>` or `<provider>/<model>`. */
export function isLocalModel(id: string): boolean {
  const modelId = opencodeModelId(id);
  return modelId !== null && splitLocalModelId(modelId) !== null;
}

function runtimeFor(snapshot: LocalModelsSnapshot | null, slug: string): LocalRuntime | undefined {
  return snapshot?.runtimes.find((runtime) => runtime.status === "running" && runtime.providerSlug === slug);
}

function names(models: readonly string[]): string {
  return models.length <= 1 ? models.join("") : `${models.slice(0, -1).join(", ")} and ${models.at(-1)}`;
}

/**
 * What picking `model` would do on its server, as the picker's small line. It
 * is read from the last look at the server, so it is a forecast: the Bridge
 * plans again from the server's state at the moment of the click.
 */
export function swapForecast(runtime: LocalRuntime, model: string, settings: LocalModelSettings): string | null {
  const target = runtime.models.find((entry) => entry.id === model);
  if (!target || target.state === "loaded" || !runtime.capabilities.canLoad) return null;
  const others = runtime.capabilities.canUnload && settings.oneModelPerServer
    ? runtime.models.filter((entry) => entry.state === "loaded" && entry.id !== model).map((entry) => entry.id)
    : [];
  return others.length ? `Unloads ${names(others)}, loads ${model}` : `Loads ${model}`;
}

/**
 * How a local model reads in a picker. `serverName` is used when the server is
 * not running and so cannot be asked its name. Null for a model that is not local.
 */
export function localModelView(
  id: string,
  state: Pick<LocalModelsState, "snapshot" | "settings">,
  serverName?: string,
): LocalModelView | null {
  const modelId = opencodeModelId(id);
  const split = modelId === null ? null : splitLocalModelId(modelId);
  if (modelId === null || split === null) return null;
  const runtime = runtimeFor(state.snapshot, split.slug);
  const listed = runtime?.models.find((entry) => entry.id === split.model);
  if (!runtime || !listed) {
    return {
      id: modelId, serverId: runtime?.id ?? null, model: split.model, contextWindow: null, swap: null,
      serverName: runtime?.name ?? serverName ?? LOCAL_KIND_PROVIDER_NAMES[split.slug] ?? split.slug,
      // A running server that no longer lists the model cannot be made to serve it.
      word: runtime ? "cannot swap" : "server offline",
    };
  }
  const changeable = runtime.capabilities.canLoad || runtime.capabilities.loadsOnRequest;
  return {
    id: modelId, serverId: runtime.id, serverName: runtime.name, model: split.model, contextWindow: listed.contextWindow,
    word: listed.state === "loaded" ? "loaded" : changeable ? "not loaded" : "cannot swap",
    swap: swapForecast(runtime, split.model, state.settings),
  };
}

export interface LocalModelGroup<T> {
  readonly serverName: string;
  readonly offline: boolean;
  readonly items: readonly { readonly item: T; readonly view: LocalModelView }[];
}

/**
 * Splits a model list into the models that are not local and the local ones
 * grouped by server, in the order the servers first appear.
 */
export function groupLocalModels<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  state: Pick<LocalModelsState, "snapshot" | "settings">,
  serverNameOf: (item: T) => string | undefined = () => undefined,
): { readonly other: T[]; readonly local: LocalModelGroup<T>[] } {
  const other: T[] = [];
  const groups = new Map<string, { serverName: string; offline: boolean; items: { item: T; view: LocalModelView }[] }>();
  for (const item of items) {
    const view = localModelView(idOf(item), state, serverNameOf(item));
    if (!view) {
      other.push(item);
      continue;
    }
    const key = view.serverId ?? `offline:${view.serverName}`;
    if (!groups.has(key)) groups.set(key, { serverName: view.serverName, offline: view.word === "server offline", items: [] });
    groups.get(key)!.items.push({ item, view });
  }
  return { other, local: [...groups.values()] };
}

/** The phase of a change as the picker and Settings show it. */
export function progressText(progress: LocalModelProgress): string {
  switch (progress.phase) {
    case "unloading": return `Unloading ${progress.model ?? "the model"}…`;
    case "loading": return `Loading ${progress.model ?? "the model"}…`;
    case "ready": return "Ready";
    case "failed": return progress.cancelled ? "Cancelled" : progress.message;
  }
}

const DEFAULT_SETTINGS: LocalModelSettings = { oneModelPerServer: true };
const POLL_MS = 700;

let state: LocalModelsState = { snapshot: null, settings: DEFAULT_SETTINGS, progress: {}, error: null, loading: false };
let inFlight: Promise<void> | null = null;
/** Whether the read in flight asked every server again. */
let inFlightFresh = false;
let primed = false;
const listeners = new Set<() => void>();

function set(next: Partial<LocalModelsState>): void {
  state = { ...state, ...next };
  for (const listener of [...listeners]) listener();
}

export function getLocalModelsState(): LocalModelsState {
  return state;
}

export function subscribeLocalModels(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function describe(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "The model servers could not be read.";
}

/** Reads the servers and the settings. Never rejects; a failure is kept in `error` and the last look stays. */
export function loadLocalModels(options: { refresh?: boolean } = {}): Promise<void> {
  // A read that only took the Bridge's recent answer does not satisfy a request to ask the servers again.
  if (inFlight) return options.refresh && !inFlightFresh ? inFlight.then(() => loadLocalModels(options)) : inFlight;
  primed = true;
  inFlightFresh = options.refresh === true;
  set({ loading: true });
  const run = Promise.all([fetchLocalModels(options), fetchLocalModelOperations()]).then(
    ([snapshot, operations]) => {
      const progress = { ...state.progress };
      for (const operation of operations.operations) progress[operation.endpointId] = operation;
      set({ snapshot, settings: operations.settings, progress, error: null, loading: false });
    },
    (error: unknown) => set({ error: describe(error), loading: false }),
  );
  inFlight = run.finally(() => { inFlight = null; });
  return inFlight;
}

/** A snapshot the Bridge answered a save with. */
export function publishLocalModels(snapshot: LocalModelsSnapshot): void {
  set({ snapshot, error: null });
}

export function publishLocalModelSettings(settings: LocalModelSettings): void {
  set({ settings });
}

/** The store, loaded on first use. A picker that mounts later reads what is already there. */
export function useLocalModels(): LocalModelsState {
  const current = useSyncExternalStore(subscribeLocalModels, getLocalModelsState, getLocalModelsState);
  useEffect(() => {
    if (!primed) void loadLocalModels();
  }, []);
  return current;
}

export type LocalModelChangeResult =
  /** The server is as asked. */
  | { readonly outcome: "done" }
  /** Nothing was changed. `message` says why, in the Bridge's words. */
  | { readonly outcome: "refused"; readonly message: string }
  /** The caller's `confirm` answered no. */
  | { readonly outcome: "declined" };

export interface LocalModelChangeOptions {
  readonly unload?: boolean;
  /**
   * Asked before a change that needs a person's yes: one that would stop
   * running turns, or an unload someone asked for. Absent, such a change is
   * refused rather than made.
   */
  readonly confirm?: (plan: LocalModelPlan) => Promise<boolean>;
  /** Always ask, even when no turn would be stopped. For an unload asked for by hand. */
  readonly alwaysConfirm?: boolean;
}

/**
 * Loads, swaps to or unloads a model: plan, ask when the plan needs it, apply,
 * and follow the phases in the store until the server reports the result.
 * Never throws; every way it can stop is a result.
 */
export async function changeLocalModel(
  serverId: string,
  model: string,
  options: LocalModelChangeOptions = {},
): Promise<LocalModelChangeResult> {
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    const plan = await planLocalModel(serverId, model, options.unload === true);
    if (plan.action === "unavailable") return { outcome: "refused", message: plan.message };
    if (plan.blocked) return { outcome: "refused", message: plan.blocked.message };
    if (plan.token === null || plan.action === "none") return { outcome: "done" };
    if (plan.needsAllowActiveTurns || options.alwaysConfirm) {
      if (!options.confirm) return { outcome: "refused", message: plan.message };
      if (!(await options.confirm(plan))) return { outcome: "declined" };
    }
    const follow = (): void => {
      void fetchLocalModelOperations().then((operations) => {
        const latest = operations.operations.find((operation) => operation.endpointId === serverId);
        if (latest) set({ progress: { ...state.progress, [serverId]: latest } });
      }, () => undefined);
    };
    poll = setInterval(follow, POLL_MS);
    follow();
    await applyLocalModel(plan.token, plan.needsAllowActiveTurns);
    const { [serverId]: _done, ...rest } = state.progress;
    set({ progress: rest });
    return { outcome: "done" };
  } catch (error) {
    const { [serverId]: _failed, ...rest } = state.progress;
    set({ progress: rest });
    return { outcome: "refused", message: error instanceof LocalModelsError ? error.message : describe(error) };
  } finally {
    if (poll) clearInterval(poll);
    // Whatever happened, what the server holds now is what the pickers must show.
    void loadLocalModels({ refresh: true });
  }
}

/** Test hook: an empty store with no subscribers. */
export function resetLocalModelsForTesting(next: Partial<LocalModelsState> = {}): void {
  state = { snapshot: null, settings: DEFAULT_SETTINGS, progress: {}, error: null, loading: false, ...next };
  inFlight = null;
  primed = Object.keys(next).length > 0;
  listeners.clear();
}

/**
 * `options` with every known local model added: the ones running servers list
 * now, and the ones the Bridge remembers from servers that are off (they are
 * among OpenCode's models in the fleet inventory).
 */
export function withLocalModelOptions<T extends { readonly id: string; readonly label: string }>(
  options: readonly T[],
  current: Pick<LocalModelsState, "snapshot">,
  remembered: readonly { readonly id: string; readonly label: string }[] = [],
): (T | { id: string; label: string })[] {
  const out: (T | { id: string; label: string })[] = [...options];
  const listed = new Set(options.map((option) => option.id));
  const add = (id: string, label: string): void => {
    if (listed.has(id)) return;
    listed.add(id);
    out.push({ id, label });
  };
  for (const runtime of current.snapshot?.runtimes ?? []) {
    if (runtime.status !== "running") continue;
    for (const model of runtime.models) add(`${runtime.providerSlug}/${model.id}`, model.name);
  }
  for (const model of remembered) if (isLocalModel(model.id)) add(model.id, model.label);
  return out;
}
