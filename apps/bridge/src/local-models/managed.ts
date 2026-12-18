/**
 * Planning a change for models started and stopped by saved commands.
 *
 * A server of this kind serves one model per process, so what it "has loaded"
 * is whatever its single model list entry says, and the server being off means
 * nothing of it is loaded. Models saved in one group share hardware: at most
 * one of them may run at a time, wherever (on whichever port) it runs.
 *
 * Everything here is pure: the lifecycle engine reads the servers, hands the
 * readings in, and runs the commands the plan names.
 */
import { createHash } from "node:crypto";

import type { LocalModelPlan, LocalModelPlanRequest, LocalModelTurn } from "../../../../shared/contracts/local-model-lifecycle.js";
import type { LocalModelCommand, LocalRuntime } from "../../../../shared/contracts/local-models.js";

/** What one server is doing, as far as a one-model server can be read. */
export type ServedState =
  /** Nothing listens: the connection was refused. */
  | { readonly kind: "down" }
  /** It answers with exactly one model. */
  | { readonly kind: "serving"; readonly model: string }
  /** It answers, but not with one model (still starting, or not a model server), or it could not be reached. */
  | { readonly kind: "unknown" };

/** Reads a server's answer as a one-model server's state. */
export function servedState(runtime: LocalRuntime): ServedState {
  if (runtime.status === "not_running") return { kind: "down" };
  if (runtime.status === "running" && runtime.models.length === 1) return { kind: "serving", model: runtime.models[0]!.id };
  return { kind: "unknown" };
}

export interface ManagedReadings {
  /** The state of each server a model of the group is saved on, by row id. */
  readonly served: ReadonlyMap<string, ServedState>;
  /** Each of those servers' names as its row shows them. */
  readonly names: ReadonlyMap<string, string>;
  /** Whether the target's conflict port is in use; undefined when it was not asked. */
  readonly conflictInUse?: boolean | null | undefined;
}

/** A plan that cannot be made: a 409 with a sentence for the user. */
export interface ManagedRefusal {
  readonly code: string;
  readonly message: string;
}

export interface ManagedPlan {
  readonly plan: LocalModelPlan;
  /** The group's model that is running now, or null. */
  readonly current: LocalModelCommand | null;
  readonly target: LocalModelCommand;
}

function list(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The models of `target`'s group, `target` among them. */
export function groupOf(target: LocalModelCommand, commands: readonly LocalModelCommand[]): LocalModelCommand[] {
  return commands.filter((entry) => entry.group === target.group);
}

/** Every server row the group's models are saved on, once each, the target's first. */
export function groupEndpoints(target: LocalModelCommand, commands: readonly LocalModelCommand[]): string[] {
  return [...new Set([target.endpointId, ...groupOf(target, commands).map((entry) => entry.endpointId)])];
}

/** The lock a change to `target` takes: the whole group's, since its models share hardware. */
export function managedLockKey(target: LocalModelCommand): string {
  return `group:${target.group}`;
}

/** What `request` would do, given what the group's servers are doing. Throws nothing; a refusal is returned. */
export function computeManagedPlan(
  request: LocalModelPlanRequest,
  target: LocalModelCommand,
  commands: readonly LocalModelCommand[],
  readings: ManagedReadings,
  turns: readonly LocalModelTurn[],
): ManagedPlan | ManagedRefusal {
  const group = groupOf(target, commands);
  const name = (endpointId: string): string => readings.names.get(endpointId) ?? endpointId;
  const running: LocalModelCommand[] = [];
  for (const endpointId of groupEndpoints(target, commands)) {
    const state = readings.served.get(endpointId) ?? { kind: "unknown" };
    if (state.kind === "unknown") {
      return {
        code: "server_unknown",
        message: `Could not tell what ${name(endpointId)} is serving. If it is starting, wait a moment and try again.`,
      };
    }
    if (state.kind === "down") continue;
    const owner = group.find((entry) => entry.endpointId === endpointId && entry.model === state.model);
    if (!owner) {
      return {
        code: "unknown_model_running",
        message: `${name(endpointId)} is serving ${state.model}, which has no commands saved in the group "${target.group}". ` +
          "Stop it, or save its commands, then try again.",
      };
    }
    running.push(owner);
  }
  if (running.length > 1) {
    return {
      code: "group_conflict",
      message: `More than one model of the group "${target.group}" is running (${list(running.map((entry) => entry.model))}). ` +
        "Stop all but one, then try again.",
    };
  }
  const current = running[0] ?? null;
  const ready = current !== null && current.endpointId === target.endpointId && current.model === target.model;
  const { model } = request;
  const endpointName = name(target.endpointId);
  const base = { endpointId: target.endpointId, endpointName, model, loaded: current ? [current.model] : [] };
  const settled = (action: "none" | "unavailable", message: string): ManagedPlan => ({
    current, target,
    plan: { ...base, token: null, action, unload: [], load: null, activeTurns: [], needsAllowActiveTurns: false, blocked: null, message },
  });

  let unload: string[];
  let load: string | null;
  if (request.unload) {
    if (!ready) return settled("none", `${model} is not running.`);
    if (!target.stop) return settled("unavailable", `No stop command is saved for ${model}.`);
    unload = [model];
    load = null;
  } else {
    if (ready) return settled("none", `${model} is already running.`);
    if (!target.start) return settled("unavailable", `No start command is saved for ${model}, so Meridian cannot start it.`);
    if (current && !current.stop) {
      return settled("unavailable", `${current.model} is running on ${name(current.endpointId)} and has no stop command, so ${model} cannot be started.`);
    }
    unload = current ? [current.model] : [];
    load = model;
  }

  let conflictPort: number | null = null;
  if (load !== null && target.conflictPort !== null) {
    if (readings.conflictInUse === null || readings.conflictInUse === undefined) {
      return { code: "conflict_unknown", message: `Could not tell whether port ${target.conflictPort} is in use. Try again.` };
    }
    if (readings.conflictInUse) conflictPort = target.conflictPort;
  }

  // A turn runs on a model of the group: on what is running now.
  const stopping = current && unload.length > 0 ? current : null;
  const activeTurns = stopping
    ? turns.filter((turn) => turn.endpointId === stopping.endpointId && turn.model === stopping.model)
    : [];
  const action = request.unload ? "unload" : unload.length > 0 ? "swap" : "load";
  const blocked = action !== "unload" && activeTurns.length > 0
    ? {
      code: "turn_running",
      message: `${endpointName} cannot switch to ${model}: ${list(activeTurns.map((turn) => `"${turn.label}"`))} ` +
        `${activeTurns.length === 1 ? "is" : "are"} running on ${stopping!.model}, which would be stopped. ` +
        "Wait for it to finish or stop it, then try again.",
    }
    : null;
  const steps = [
    ...(unload.length > 0 ? [`stop ${list(unload)}`] : []),
    ...(load !== null ? [`start ${load}`] : []),
  ].join(", then ");
  const served = [...readings.served.entries()].sort(([a], [b]) => a.localeCompare(b));
  const token = createHash("sha256").update(JSON.stringify([
    "managed", group, served, target.endpointId, model, request.unload === true, unload, load, conflictPort,
  ])).digest("hex");
  return {
    current, target,
    plan: {
      ...base, token, action, unload, load, activeTurns,
      needsAllowActiveTurns: action === "unload" && activeTurns.length > 0,
      blocked,
      message: `Meridian will ${steps}.${conflictPort !== null ? ` Port ${conflictPort} is in use by another program.` : ""}`,
      conflictPort,
    },
  };
}

/** True for what `computeManagedPlan` returns when no plan can be made. */
export function isRefusal(value: ManagedPlan | ManagedRefusal): value is ManagedRefusal {
  return "code" in value;
}
