import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatModelPicker, ProviderIcon } from "./ChatModelPicker";
import { matchingRows, modelRows, pickerPosition, rowChoice } from "./modelPicker";

const models = [
  { id: "claude:claude-opus-5-5", label: "Claude · claude-opus-5-5", efforts: ["low", "medium", "high"] },
  { id: "claude:opus[1m]", label: "Opus 5 · 1M", efforts: ["medium", "high"] },
  { id: "codex:gpt-7.0-nova", label: "Codex · GPT-7.0 Nova", efforts: ["medium", "ultra"] },
  { id: "codex:gpt-7.0-nova-900k", label: "Codex · GPT-7.0 Nova · 900K", efforts: ["medium", "ultra"] },
  ...["high", "xhigh", "low", "medium"].map((variantEffort) => ({
    id: `antigravity:gemini-4-neon-${variantEffort}`, label: "", variantEffort,
  })),
  ...["Neon", "Carbon", "Argon"].map((variant) => ({
    id: `antigravity:orchestrator-${variant.toLowerCase()}`, label: `Orchestrator (${variant})`,
  })),
  { id: "opencode:zai/glm-5.3", label: "GLM 5.3", efforts: ["low", "high", "max", "default"] },
  { id: "muse:subscription-default", label: "Muse" },
];

const rows = modelRows(models);

it("keeps a priority choice on one row with its context and effort visible", () => {
  const base = models[3]!;
  const fast = { ...base, id: base.id + "@fast", label: base.label + " · Fast", fastOf: base.id };
  expect(modelRows([base, fast])).toHaveLength(1);
  const trigger = renderToStaticMarkup(<ChatModelPicker models={[base, fast]} model={fast.id} disabled={false}
    effort="ultra" onSelect={vi.fn()} />);
  expect(trigger).toContain("900K · Fast · Ultra");
  expect(trigger).not.toContain("@fast");
});

it("keeps named and context variants directly selectable and groups only reasoning variants", () => {
  expect(rows.slice(0, 8).map((row) => row.name)).toEqual([
    "Opus 5.5", "Opus 5 · 1M", "GPT-7.0 Nova", "GPT-7.0 Nova · 900K", "Gemini 4 Neon",
    "Orchestrator (Neon)", "Orchestrator (Carbon)", "Orchestrator (Argon)",
  ]);
  expect(rows[4]!.levels).toEqual(["low", "medium", "high", "xhigh"]);
  expect(rowChoice(rows[4]!)).toEqual({ model: "antigravity:gemini-4-neon-medium", effort: "medium" });
  expect(rowChoice(rows[4]!, "xhigh").model).toBe("antigravity:gemini-4-neon-xhigh");
  expect(rowChoice(rows[3]!, "ultra")).toEqual({ model: models[3]!.id, effort: "ultra" });
});

it("carries only compatible effort and respects opaque defaults and unsupported models", () => {
  expect(rowChoice(rows[0]!, "high").effort).toBe("high");
  expect(rowChoice(rows[0]!, "ultra").effort).toBe("medium");
  expect(rowChoice(rows[8]!, "medium").effort).toBe("default");
  expect(rowChoice(rows[9]!, "high").effort).toBeUndefined();
});

it("searches across providers and ranks favorites once, including matches by raw id", () => {
  expect(matchingRows(rows, "CODEX", [rows[3]!.key])).toEqual([rows[3], rows[2]]);
  expect(matchingRows(rows, "4-neon-xhigh", [])).toEqual([rows[4]]);
  expect(matchingRows(rows, "Opus", [])).toHaveLength(2);
});

it("shows the effective effort on the trigger, with unavailable controls disabled", () => {
  const trigger = (i: number, effort?: string, disabled = false) => renderToStaticMarkup(
    <ChatModelPicker models={models} model={models[i]!.id} effort={effort} disabled={disabled} onSelect={vi.fn()} />,
  );
  expect(trigger(0)).toContain("Opus 5.5 · Medium");
  expect(trigger(3, "ultra")).toContain("900K · Ultra");
  expect(trigger(4)).toContain("Neon · High");
  expect(trigger(11)).toContain("GLM 5.3 · Default");
  expect(trigger(12)).toContain("Provider default");
  expect(trigger(0, undefined, true)).toContain("disabled");
  expect(renderToStaticMarkup(<ChatModelPicker models={[]} model="" disabled={false} onSelect={vi.fn()} />)).toContain("disabled");
});

it("anchors in the visible part of a zoomed viewport", () => {
  const position = pickerPosition({ left: 340, bottom: 745, top: 710 } as DOMRect, false,
    { left: 100, top: 200, width: 360, height: 600 }, 900);
  expect(position).toMatchObject({ width: 344, left: 108, bottom: 196, maxHeight: 496 });
});

it("flips and clamps the popover on narrow windows", () => {
  const position = pickerPosition({ left: 240, bottom: 545, top: 510 } as DOMRect, false,
    { left: 0, top: 0, width: 360, height: 600 }, 600);
  expect(position).toMatchObject({ width: 344, left: 8, bottom: 96, maxHeight: 496 });
});

it("gives Muse its real icon, not the generic fallback", () => {
  const icon = ProviderIcon({ model: "muse:muse-wonder-1.0" }) as ReactElement<{ [prop: string]: unknown }>;
  expect(icon.props["data-provider"]).toBe("muse");
  expect(JSON.stringify(icon.props.style)).toContain("M5.91");
  expect(JSON.stringify(icon.props.style)).toContain("0082FB");
  const fallback = ProviderIcon({ model: "unknown:model" }) as ReactElement<{ [prop: string]: unknown }>;
  expect(fallback.props["data-provider"]).toBe("unknown");
});
