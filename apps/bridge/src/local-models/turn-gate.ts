/**
 * Puts the lifecycle engine in front of every turn a CLI runs on a local model.
 *
 * `gateLocalTurns` wraps a chat driver. Each prompt first asks the engine to
 * admit the turn, which loads the model when it is not in memory, and tells the
 * engine when the turn has ended. Chats, tasks, plan steps and reviews all send
 * their prompts through a driver, so one wrapper covers them all. A driver for
 * a CLI or a model that is not local is returned as it is.
 */
import type { LocalModelProgress } from "../../../../shared/contracts/local-model-lifecycle.js";
import type { LocalRuntime } from "../../../../shared/contracts/local-models.js";
import type { ChatDriver } from "../project-chat/cli-drivers.js";
import { LocalModelLifecycleError, type LocalModelLifecycle } from "./lifecycle.js";
import type { LocalModelsService } from "./service.js";

/** The CLI that runs local models. */
const LOCAL_MODEL_CLI = "opencode";

export interface LocalModelRef {
  readonly endpointId: string;
  readonly model: string;
}

/**
 * The OpenCode provider ids a server's models may be configured under: the
 * runtime's kind for a server on a default port, and `local-<id>` for any row.
 */
export function localProviderSlugs(runtime: Pick<LocalRuntime, "id" | "kind" | "source">): string[] {
  const byId = `local-${runtime.id.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return runtime.source === "default" && runtime.kind !== null ? [runtime.kind, byId] : [byId];
}

/** Which server and model a CLI model id (`<provider>/<model>`) means. Null when it is not a local model. */
export type LocalModelResolver = (modelId: string) => Promise<LocalModelRef | null>;

export function localModelResolver(service: Pick<LocalModelsService, "snapshot">): LocalModelResolver {
  return async (modelId) => {
    const slash = modelId.indexOf("/");
    if (slash <= 0 || slash === modelId.length - 1) return null;
    const provider = modelId.slice(0, slash);
    const { runtimes } = await service.snapshot();
    const runtime = runtimes.find((candidate) => localProviderSlugs(candidate).includes(provider));
    return runtime ? { endpointId: runtime.id, model: modelId.slice(slash + 1) } : null;
  };
}

/** What the gate needs from the Bridge: the engine, and the way a CLI model id is matched to a server. */
export interface LocalTurnGate {
  readonly lifecycle: Pick<LocalModelLifecycle, "admitTurn">;
  readonly resolve: LocalModelResolver;
}

export interface GatedTurnOptions {
  /** The model the driver was started with, without the CLI prefix. */
  readonly modelId: string;
  /** What the driver's turns belong to, in words. Read when a turn starts: a task's title can change. */
  readonly label: () => string;
  /**
   * One line for the chat. Lines with the same `id` replace each other, so a
   * swap is one line that changes as it goes.
   */
  readonly notice: (line: { id: string; text: string; failed: boolean }) => void;
}

/** The text of a swap's line in the chat. */
export function progressText(progress: LocalModelProgress): string {
  switch (progress.phase) {
    case "unloading": return `${progress.endpointName}: unloading ${progress.model}…`;
    case "loading": return `${progress.endpointName}: loading ${progress.model}…`;
    case "ready": return `${progress.endpointName}: ${progress.model ?? "the model"} is ready.`;
    case "failed": return `${progress.endpointName}: ${progress.cancelled ? "the model change was cancelled." : progress.message}`;
  }
}

export function gateLocalTurns(driver: ChatDriver, gate: LocalTurnGate | undefined, options: GatedTurnOptions): ChatDriver {
  if (!gate || driver.provider !== LOCAL_MODEL_CLI) return driver;
  let modelId = options.modelId;
  let admitting: AbortController | null = null;
  return {
    provider: driver.provider,
    exited: driver.exited,
    async send(text, attachments) {
      const ref = await gate.resolve(modelId);
      if (!ref) return driver.send(text, attachments);
      const abort = new AbortController();
      admitting = abort;
      let release: () => void;
      try {
        release = await gate.lifecycle.admitTurn({
          ...ref,
          label: options.label(),
          signal: abort.signal,
          onProgress: (progress) => options.notice({
            id: `local-model-${progress.operationId}`, text: progressText(progress), failed: progress.phase === "failed",
          }),
          onWait: () => options.notice({
            id: `local-model-wait-${ref.endpointId}`, text: "Waiting for the model server to finish changing models…", failed: false,
          }),
        });
      } catch (error) {
        if (abort.signal.aborted) return "interrupted";
        // The words are already the user's; anything else is not shown raw.
        throw error instanceof LocalModelLifecycleError ? new Error(error.message) : error;
      } finally {
        admitting = null;
      }
      try {
        return await driver.send(text, attachments);
      } finally {
        release();
      }
    },
    steer: (text) => driver.steer(text),
    cancel() {
      // While the model is being made ready the CLI has been asked nothing, so there is nothing of its to stop.
      if (admitting) admitting.abort();
      else driver.cancel();
    },
    async setModel(next, effort) {
      await driver.setModel(next, effort);
      modelId = next;
    },
    close() {
      admitting?.abort();
      driver.close();
    },
  };
}
