import { useEffect, useState } from "react";
import { harnessLaunchSpec } from "./launchDefaults";
import { CHAT_HARNESS_IDS, type ChatHarness } from "../settings/harnessTypes";
import {
  modelsForHarness,
  type ModelOption,
} from "../models/registry";
import {
  fetchCatalog,
  peekCatalogCache,
  subscribeCatalog,
  type Catalog,
} from "../models/catalogClient";

export type Harness = {
  id: string; // the resolve_program keyword passed to pty_start
  label: string; // rail + picker display
  models: ModelOption[];
  defaultModel: string;
};

/**
 * Rail + picker wordmarks. Deliberately NOT `harnessDisplayName`: this surface
 * has shipped "OpenCode" with its inner capital since the harness landed, while
 * the seat/tab label is "Opencode". Keeping the two apart is intentional —
 * keeping them EXHAUSTIVE is the point: `satisfies Record<ChatHarness, string>`
 * means a harness added to the canonical registry (86akkupvu) has no picker
 * entry until someone writes one, and that is a compile error, not a silently
 * missing button.
 */
const HARNESS_PICKER_LABELS = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  // Muse (86akke6y6): subscription-pinned model, so no options and an empty
  // default — the picker renders no model control and the bridge omits --model.
  muse: "Muse",
} as const satisfies Record<ChatHarness, string>;

// Launch defaults live in launchDefaults; visible choices come from the shared
// model registry so picker labels and tile labels cannot drift. The chat rows come
// from the canonical registry's ids, in its order, so the catalog cannot omit a
// harness the rest of the app believes in.
export const HARNESSES: Harness[] = [
  ...CHAT_HARNESS_IDS.map((id): Harness => ({
    id,
    label: HARNESS_PICKER_LABELS[id],
    models: modelsForHarness(id),
    defaultModel: harnessLaunchSpec(id).model,
  })),
  { id: "cmd", label: "cmd", models: [], defaultModel: "" },
];

export function modelsFor(id: string): ModelOption[] {
  return HARNESSES.find((h) => h.id === id)?.models ?? [];
}

/** Picker default — same model string as a fresh Builder coding spawn. */
export function defaultModelFor(id: string): string {
  return harnessLaunchSpec(id).model;
}

/**
 * The shared model catalog for every mounted picker (spec
 * 2026-09-16-provider-model-catalog, Slice B2). `fetchCatalog` coalesces
 * concurrent callers onto one in-flight request and caches the result, so
 * four mounted surfaces still cause a single network fetch; `subscribeCatalog`
 * re-renders every picker on refresh. Opening a picker requests fresh data;
 * the Bridge bounds rapid repeats. A fetch failure is swallowed on purpose:
 * callers degrade to their static options (a stale list beats an empty one).
 *
 * Pass `enabled: false` when the caller was handed an explicit catalog (tests
 * and previews) so mounts never touch the network.
 */
export function useModelCatalog(enabled = true): Catalog | null {
  const [catalog, setCatalog] = useState<Catalog | null>(() => peekCatalogCache());
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    fetchCatalog({ refresh: true }).then(
      (next) => {
        if (active) setCatalog(next);
      },
      () => {
        // Stay degraded (static options). The Bridge refresh floor and
        // in-flight coalescing live server-side; the client must not fan out
        // retries from every mounted picker.
      },
    );
    const unsubscribe = subscribeCatalog((next) => {
      if (active) setCatalog(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [enabled]);
  return catalog;
}
