import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { duskTerminalTheme } from "../mc/terminalTheme";

const duskCss = readFileSync(new URL("./dusk.css", import.meta.url), "utf8");
const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const designTokensCss = readFileSync(new URL("../designTokens.css", import.meta.url), "utf8");

const rootRule = duskCss.match(/:root\[data-theme="dusk"\]\s*\{([\s\S]*?)\n\}/u)?.[1] ?? "";

function declarations(source: string) {
  return new Set(Array.from(source.matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/gmu), (match) => match[1]));
}

function references(source: string) {
  return new Set(Array.from(source.matchAll(/var\(\s*(--[\w-]+)/gmu), (match) => match[1]));
}

const values = new Map(Array.from(
  rootRule.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6}|rgba?\([^)]*\))\s*;/gimu),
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

/** Contrast of a token on a token; a translucent foreground is laid over the field first. */
function ratio(foreground: string, background: string) {
  const fg = parse(values.get(foreground) ?? foreground);
  const bg = parse(values.get(background) ?? background);
  const laid: Rgba = [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])) as unknown as Rgba;
  const [lighter, darker] = [luminance(laid), luminance(bg)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Dusk Glass theme authority", () => {
  it("overrides every shared and design token from the Celestial authorities", () => {
    const required = new Set([...declarations(tokensCss), ...declarations(designTokensCss)]);
    const defined = declarations(rootRule);

    expect(required.size).toBeGreaterThan(100);
    expect([...required].filter((token) => !defined.has(token)).sort()).toEqual([]);
  });

  it("resolves every custom-property reference from its own root rule", () => {
    const defined = declarations(rootRule);
    const libraryVariable = (token: string) => token.startsWith("--dv-");

    expect([...references(duskCss)].filter((token) => !defined.has(token) && !libraryVariable(token)).sort())
      .toEqual([]);
  });

  it("scopes every rule of its own to the dusk root", () => {
    const withoutComments = duskCss.replace(/\/\*[\s\S]*?\*\//gu, "");
    const selectors = Array.from(withoutComments.matchAll(/(?:^|\})\s*([^{}@]+)\{/gu), (match) => match[1])
      // Drop bracketed arguments first: the comma in :is(:hover, :active) is not a selector break.
      .flatMap((list) => list.replace(/\([^()]*\)/gu, "").split(","))
      .map((selector) => selector.trim())
      .filter(Boolean);

    expect(selectors.length).toBeGreaterThan(0);
    expect(selectors.filter((selector) => !selector.startsWith(':root[data-theme="dusk"]'))).toEqual([]);
  });

  it("uses one sans face for display and body, with no serif and no instrument font", () => {
    expect(rootRule).toMatch(/--font-display:\s*"Inter"/u);
    expect(rootRule).toMatch(/--font:\s*"Inter"/u);
    expect(rootRule).not.toContain('"Fraunces"');
    expect(rootRule).not.toContain('"Bahnschrift"');
  });
});

describe("Dusk Glass contrast", () => {
  it("keeps body and chrome text readable on every field it sits on", () => {
    for (const foreground of ["--text", "--text-dim", "--ink"]) {
      for (const field of ["--bg", "--panel", "--panel-subtle", "--control-hover", "--accent-soft"]) {
        expect(ratio(foreground, field), `${foreground} on ${field}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(ratio("--chrome-text", "--chrome-bg")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--chrome-text-dim", "--chrome-bg")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--chrome-active-text", "--chrome-active-bg")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--chrome-focus-ring", "--chrome-bg")).toBeGreaterThanOrEqual(3);
    expect(ratio("--focus-ring", "--panel")).toBeGreaterThanOrEqual(3);
  });

  it("keeps tile and code text readable, down to the faintest label", () => {
    for (const field of ["--dt-surface-0", "--dt-surface-1", "--dt-surface-2", "--dt-surface-4", "--dt-code-surface"]) {
      expect(ratio("--dt-text", field), `--dt-text on ${field}`).toBeGreaterThanOrEqual(4.5);
      expect(ratio("--dt-text-dim", field), `--dt-text-dim on ${field}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio("--dt-text-faint", "--dt-surface-1")).toBeGreaterThanOrEqual(4.5);
    for (const code of ["--dt-code-keyword", "--dt-code-string", "--dt-code-number", "--dt-code-comment"]) {
      expect(ratio(code, "--dt-code-surface"), code).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps status text readable on its wash and on the user bubble", () => {
    expect(ratio("--ok-text", "--ok-soft")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--warn-text", "--warn-soft")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--err-text", "--err-soft")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--dt-success", "--dt-success-wash")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--ink", "--glass-bubble")).toBeGreaterThanOrEqual(4.5);
    // Filled buttons: dark text on the accent.
    expect(ratio("--glass-on-fill", "--glass-fill")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("--glass-on-fill", "--glass-fill-hover")).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps every agent's identity text readable on its own wash", () => {
    for (const agent of ["claude", "codex", "grok", "antigravity", "opencode"]) {
      expect(ratio(`--agent-${agent}-accent`, `--agent-${agent}-soft`), agent).toBeGreaterThanOrEqual(4.5);
      expect(ratio(`--agent-${agent}-secondary`, `--agent-${agent}-soft`), agent).toBeGreaterThanOrEqual(4.5);
    }
  });

  // Dusk separates surfaces by shade, so its lines are deliberately faint and
  // are not held to 3:1. What must stay findable is anything a person aims at.
  it("keeps the things a person aims at visible: the scrollbar and the active tile edge", () => {
    expect(ratio("--scrollbar-thumb-hover", "--bg")).toBeGreaterThanOrEqual(2.2);
    expect(ratio("--dt-border-strong", "--dt-surface-1")).toBeGreaterThan(ratio("--dt-border", "--dt-surface-1"));
    expect(ratio("--panel-border", "--panel")).toBeLessThan(3);
  });

  it("draws the terminal on the tile's own surface", () => {
    expect(duskTerminalTheme.background!.toLowerCase()).toBe(values.get("--dt-surface-1"));
    expect(duskTerminalTheme.background!.toLowerCase()).toBe(values.get("--glass-tile"));
  });
});
