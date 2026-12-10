import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { celestialTerminalTheme } from "../mc/terminalTheme";

const css = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const glassCss = css("./glass.css");
const tokensCss = css("./tokens.css");
const designTokensCss = css("../designTokens.css");
const duskCss = css("./dusk.css");
const nightCss = css("./nightCircuit.css");

const rules = glassCss.replace(/\/\*[\s\S]*?\*\//gu, "");
const scope = ':root:is([data-theme="dusk"], [data-theme="celestial"])';

function declarations(source: string) {
  return new Set(Array.from(source.matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/gmu), (match) => match[1]));
}

const glassRoles = new Set(Array.from(rules.matchAll(/var\(\s*(--glass[\w-]*)/gu), (match) => match[1]));

const celestial = new Map(Array.from(
  `${tokensCss}\n${designTokensCss}`.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6}|rgba?\([^)]*\))\s*;/gimu),
  (match) => [match[1], match[2]] as const,
));

type Rgba = [number, number, number, number];

function parse(value: string): Rgba {
  if (value.startsWith("#")) {
    const [red, green, blue] = value.slice(1).match(/../gu)!.map((pair) => Number.parseInt(pair, 16));
    return [red, green, blue, 1];
  }
  const parts = value.match(/\(([^)]*)\)/u)![1].split(",").map((part) => Number.parseFloat(part));
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

function luminance([red, green, blue]: Rgba) {
  const [r, g, b] = [red, green, blue].map((channel) => channel / 255)
    .map((channel) => channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const over = (top: Rgba, under: Rgba): Rgba =>
  [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1) as unknown as Rgba;

/** Contrast of Celestial text on a wash, with the wash itself laid over the field beneath it. */
function ratio(foreground: string, wash: string, field = wash) {
  const base = parse(celestial.get(field)!);
  const background = wash === field ? base : over(parse(celestial.get(wash)!), base);
  const text = over(parse(celestial.get(foreground)!), background);
  const [lighter, darker] = [luminance(text), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("glass: the shape shared by Dusk Glass and Celestial Light", () => {
  it("scopes every rule to those two themes, so Night Circuit is untouched", () => {
    // Mark the scope, drop bracketed arguments (their commas are not selector
    // breaks), then every selector in every list must begin with the mark.
    const selectors = Array.from(rules.split(scope).join("§").matchAll(/(?:^|\})\s*([^{}@]+)\{/gu), (match) => match[1])
      .flatMap((list) => list.replace(/\([^()]*\)/gu, "").split(","))
      .map((selector) => selector.trim())
      .filter(Boolean);
    const unscoped = selectors.filter((selector) => !selector.startsWith("§"));

    expect(selectors.length).toBeGreaterThan(200);
    expect(unscoped).toEqual([]);
    expect(rules).not.toContain("night-circuit");
  });

  it("writes no colour of its own: every colour is a role a theme supplies", () => {
    expect(rules.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/giu) ?? []).toEqual([]);
  });

  it("finds every glass role it reads declared by all three themes", () => {
    expect(glassRoles.size).toBeGreaterThan(12);
    for (const [name, source] of [["Celestial", tokensCss], ["Dusk Glass", duskCss], ["Night Circuit", nightCss]] as const) {
      const defined = declarations(source);
      expect([...glassRoles].filter((role) => !defined.has(role)), name).toEqual([]);
    }
  });

  it("keeps blur off live terminal panes and the usage strip", () => {
    const blurred = Array.from(rules.matchAll(/([^{}]+)\{[^{}]*backdrop-filter[^{}]*\}/gu), (match) => match[1])
      .join(",");

    expect(blurred).not.toBe("");
    for (const stageSurface of [".mc-dock", ".dv-groupview", ".xterm", ".mc-usage-strip"]) {
      expect(blurred).not.toContain(stageSurface);
    }
  });
});

describe("Celestial Light in the glass shape", () => {
  it("keeps text readable on each wash it is laid over", () => {
    for (const wash of ["--glass", "--glass-hover", "--glass-active", "--glass-selected"]) {
      for (const field of ["--bg", "--panel", "--chrome-bg", "--glass-tile"]) {
        expect(ratio("--text", wash, field), `--text on ${wash} over ${field}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // Secondary text rests on the plain card wash; hover and selected rows switch to full-strength text.
    for (const field of ["--bg", "--panel", "--chrome-bg", "--glass-tile"]) {
      expect(ratio("--text-dim", "--glass", field), `--text-dim on --glass over ${field}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio("--ink", "--glass-bubble")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--chrome-active-text", "--glass-selected", "--chrome-bg")).toBeGreaterThanOrEqual(4.5);
  });

  it("uses a filled button its label can be read on", () => {
    expect(ratio("--glass-on-fill", "--glass-fill")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--glass-on-fill", "--glass-fill-hover")).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps a working or waiting worker's edge visible on the tile", () => {
    for (const edge of ["--glass-frame-working", "--glass-frame-needs", "--glass-frame-reviewing"]) {
      expect(ratio(edge, "--glass-tile"), edge).toBeGreaterThanOrEqual(3);
    }
  });

  it("draws the terminal on the tile's own surface and uses one sans face", () => {
    expect(celestialTerminalTheme.background!.toLowerCase()).toBe(celestial.get("--glass-tile"));
    expect(tokensCss).toMatch(/--font-display:\s*"Inter"/u);
  });
});
