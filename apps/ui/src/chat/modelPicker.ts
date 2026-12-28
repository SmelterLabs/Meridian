import { useState } from "react";
import type { ProjectChatModel } from "../../../../shared/contracts/project-chat";
import { chatEffort } from "../../../../shared/chat-effort.js";
import { formatModelDisplayName, providerDisplayName } from "../mc/modelDisplayName";

export type ModelRow = {
  key: string;
  name: string;
  provider: string;
  variants: ProjectChatModel[];
  levels: readonly string[];
};

const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function levelName(level?: string) {
  if (!level) return "Provider default";
  if (level === "xhigh") return "XHigh";
  if (level === "none") return "Off";
  return level[0]!.toUpperCase() + level.slice(1);
}

/** Collapse only explicit, level-bearing model ids. Context windows and named variants stay rows. */
export function modelRows(models: readonly ProjectChatModel[]): ModelRow[] {
  const rows = new Map<string, ModelRow>();
  for (const model of models) {
    if (model.fastOf) continue;
    const provider = model.id.split(":")[0]!;
    const key = model.variantEffort ? model.id.slice(0, -model.variantEffort.length - 1) : model.id;
    let row = rows.get(key);
    if (!row) {
      const label = formatModelDisplayName(model.id, {
        provider, preferredLabel: model.label, includeFamilyPrefix: false,
      });
      const name = model.variantEffort ? label.replace(/\s+\([^()]+\)$/, "") : label;
      row = { key, provider, name, variants: [], levels: model.efforts ?? [] };
      rows.set(key, row);
    }
    row.variants.push(model);
    if (model.variantEffort) {
      row.levels = row.variants.map((v) => v.variantEffort!).sort((a, b) => order.indexOf(a) - order.indexOf(b));
    }
  }
  return [...rows.values()];
}

export function rowChoice(row: ModelRow, wanted?: string) {
  const effort = chatEffort({ id: row.key, label: row.name, efforts: row.levels }, wanted);
  const variant = row.variants.find((v) => v.variantEffort === effort) ?? row.variants[0]!;
  return { model: variant.id, effort: variant.variantEffort ?? effort };
}

export function matchingRows(rows: ModelRow[], query: string, favorites: string[]) {
  const matches = rows.filter((row) => [row.name, providerDisplayName(row.provider), ...row.variants.map((v) => v.id)]
    .some((value) => value.toLowerCase().includes(query.toLowerCase())));
  return matches.sort((a, b) => Number(favorites.includes(b.key)) - Number(favorites.includes(a.key)));
}

export function pickerPosition(rect: DOMRect, up: boolean, view: { left: number; top: number; width: number; height: number },
  layoutHeight: number, panel = { width: 448, room: 320, least: 168, most: 560 }) {
  // `panel`: its width, the room it wants before flipping to the other side, the least height it is left
  // with, and the most it grows to.
  const { left: x, top: y, width, height } = view;
  const above = rect.top - y - 14;
  const below = y + height - rect.bottom - 14;
  const flip = (up ? above : below) < panel.room && (up ? below > above : above > below);
  const topSide = flip ? !up : up;
  const panelWidth = Math.min(panel.width, width - 16);
  const offset = Math.max(8, Math.min(height - panel.least,topSide ? y + height - rect.top + 6 : rect.bottom - y + 6));
  return {
    width: panelWidth,
    left: Math.max(x + 8, Math.min(rect.left, x + width - panelWidth - 8)),
    top: topSide ? undefined : y + offset,
    bottom: topSide ? layoutHeight - y - height + offset : undefined,
    maxHeight: Math.min(panel.most, height - offset - 8),
  };
}

/** An unsent composer inherits until it has a choice of its own. Keep the pair together
 * across reloads in this tab, separate from the conversation and other composers. */
export function useComposerModel(key: string, models: readonly ProjectChatModel[], model: string, effort?: string, project?: string) {
  const storageKey = "meridian.composerModel." + key;
  const [saved, setSaved] = useState(() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
      if (typeof value?.model === "string") {
        return {
          project: typeof value.project === "string" ? String(value.project) : undefined,
          model: String(value.model),
          effort: typeof value.effort === "string" ? String(value.effort) : undefined,
        };
      }
    } catch { /* Storage may be disabled. */ }
    return undefined;
  });
  const selected = saved && saved.project === project ? models.find((entry) => entry.id === saved.model) : undefined;
  function select(next = "", level?: string) {
    const choice = next ? { project, model: next, effort: level } : undefined;
    setSaved(choice);
    try {
      if (choice) sessionStorage.setItem(storageKey, JSON.stringify(choice));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Keep the in-memory choice. */ }
  }
  return {
    model: selected?.id ?? model,
    effort: selected ? chatEffort(selected, saved?.effort) : effort,
    select,
  };
}
