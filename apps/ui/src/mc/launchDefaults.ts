/**
 * The one source of truth for a *fresh* coding process on a worker seat.
 * Reattach/pop/redock preserve the already-live model —
 * only call this when creating a new CLI process.
 *
 * Account-level CLI configs (e.g. Codex Terra/medium) must not leak into
 * Builder: always pass these explicit values at the spawn boundary.
 *
 * The values are `shared/coding-model-policy.json`, the file the Bridge and
 * the Runtime read too. Antigravity encodes effort in the model name but still
 * gets one for adapters that honor it; OpenCode has no reasoning-effort flag,
 * so its effort is the "n/a" sentinel.
 */
import { SHARED_LAUNCH_DEFAULTS } from "../models/sharedModels";

export type LaunchSpec = {
  model: string;
  opts: { effort?: string };
};

const CODING_DEFAULTS: Record<string, LaunchSpec> = {
  ...Object.fromEntries(
    Object.entries(SHARED_LAUNCH_DEFAULTS).map(([harness, { model, effort }]) => [
      harness,
      { model, opts: { effort } },
    ]),
  ),
  // Muse (86akke6y6): the browser-signed-in subscription pins the model
  // server-side, so the default is empty and the bridge omits `--model`.
  // "n/a" effort: the CLI default reasoning effort stands, unselected.
  muse: { model: "", opts: { effort: "n/a" } },
};

/** Resolve model + launch opts for a fresh Builder coding seat. Unknown/literal → empty. */
export function harnessLaunchSpec(harness: string): LaunchSpec {
  return CODING_DEFAULTS[harness] ?? { model: "", opts: {} };
}

/** Empty bus/CLI model means "use Builder default"; an explicit override wins. */
export function resolveBuilderFleetSpawn(
  harness: string,
  model?: string,
): LaunchSpec {
  const policy = harnessLaunchSpec(harness);
  return {
    model: model?.trim() ? model : policy.model,
    opts: policy.opts,
  };
}
