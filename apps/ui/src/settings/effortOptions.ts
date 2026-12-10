import { getLiveCodexModels } from "../models/codexModelsClient";
import {
  canonicalModelId,
  codexBaseModelId,
  modelsForHarness,
} from "../models/registry";
import { SHARED_MODELS } from "../models/sharedModels";

const CONFIGURABLE_HARNESSES = new Set(["claude", "codex"]);

/** Default effort for every configurable harness (matches shared policy). */
export const DEFAULT_CHAT_EFFORT = "high";

export type EffortOption = { id: string; label: string };

/** Labels for effort ids (the shared table and the live Codex list); unknown ids are title-cased. */
const EFFORT_LABELS: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};

export function effortLabel(id: string): string {
  return EFFORT_LABELS[id] ?? (id.charAt(0).toUpperCase() + id.slice(1));
}

function labelled(ids: readonly string[]): EffortOption[] {
  return ids.map((id) => ({ id, label: effortLabel(id) }));
}

/**
 * Effort tiers a harness accepts, from `shared/models.json` (the Bridge
 * validates saves against the same table). Codex takes
 * model_reasoning_effort, so its harness tiers stop at xhigh; models that
 * accept max/ultra list their own tiers.
 */
function harnessEffortOptions(harness: string): EffortOption[] {
  return labelled(SHARED_MODELS.harnesses[harness]?.efforts ?? []);
}

/** A model's own tiers when they differ from its harness's, keyed by canonical id. */
function modelEffortOptions(harness: string, canonical: string): EffortOption[] | undefined {
  const efforts = SHARED_MODELS.harnesses[harness]?.models.find(
    (model) => model.id === canonical,
  )?.efforts;
  return efforts ? labelled(efforts) : undefined;
}

/**
 * The live Codex efforts for a canonical id (a `-900k` variant uses its base
 * model's), or undefined when there is no live list or it has no efforts.
 */
function liveCodexEffortOptions(canonical: string): EffortOption[] | undefined {
  const baseId = codexBaseModelId(canonical).toLowerCase();
  const live = getLiveCodexModels()?.find(
    (model) => model.id.toLowerCase() === baseId,
  );
  if (!live || live.efforts.length === 0) return undefined;
  return labelled(live.efforts);
}

export function supportsChatEffortPicker(harness: string): boolean {
  return CONFIGURABLE_HARNESSES.has(harness);
}

export function chatEffortOptions(harness: string, model?: string): EffortOption[] {
  if (!supportsChatEffortPicker(harness)) return [];
  const canonical = model ? canonicalModelId(model) : undefined;
  if (canonical) {
    const modelOptions =
      (harness === "codex" ? liveCodexEffortOptions(canonical) : undefined) ??
      modelEffortOptions(harness, canonical);
    if (
      modelOptions &&
      modelsForHarness(harness).some((option) => option.id === canonical)
    ) {
      return [...modelOptions];
    }
  }
  return harnessEffortOptions(harness);
}
