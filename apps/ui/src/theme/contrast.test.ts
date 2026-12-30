import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCENTS } from "./appearance";
import { isDarkTheme, THEMES } from "./theme";

const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const designTokensCss = readFileSync(new URL("../designTokens.css", import.meta.url), "utf8");
const nightCircuitCss = readFileSync(new URL("./nightCircuit.css", import.meta.url), "utf8");
const celestialRootCss = tokensCss.match(/:root\s*\{[\s\S]*?\n\}/u)?.[0] ?? "";
const celestialCss = `${celestialRootCss}\n${designTokensCss}`;

function tokenValues(source: string) {
  return new Map(Array.from(
    source.matchAll(
      /(^|[;{])\s*(--[\w-]+)\s*:\s*(#[0-9a-f]{6}|rgba?\([^)]*\))\s*(?:;|$)/gimu,
    ),
    (match) => [match[2], match[3]]),
  );
}

const celestialValues = tokenValues(celestialCss);
const nightValues = tokenValues(nightCircuitCss);

type Rgba = { red: number; green: number; blue: number; alpha: number };

function parseColor(value: string): Rgba {
  if (/^#[0-9a-f]{6}$/iu.test(value)) {
    const [red, green, blue] = value.slice(1).match(/../gu)!
      .map((pair) => Number.parseInt(pair, 16));
    return { red, green, blue, alpha: 1 };
  }
  const parts = value.match(/^rgba?\(([^)]*)\)$/iu)?.[1]
    .split(",")
    .map((part) => Number.parseFloat(part.trim()));
  if (!parts || parts.length < 3 || parts.some(Number.isNaN)) {
    throw new Error(`Unsupported CSS color: ${value}`);
  }
  return { red: parts[0], green: parts[1], blue: parts[2], alpha: parts[3] ?? 1 };
}

function composite(foreground: Rgba, background: Rgba): Rgba {
  const alpha = foreground.alpha + background.alpha * (1 - foreground.alpha);
  const blend = (fg: number, bg: number) =>
    (fg * foreground.alpha + bg * background.alpha * (1 - foreground.alpha)) / alpha;
  return {
    red: blend(foreground.red, background.red),
    green: blend(foreground.green, background.green),
    blue: blend(foreground.blue, background.blue),
    alpha,
  };
}

function luminance(color: Rgba) {
  const [red, green, blue] = [color.red, color.green, color.blue].map((channel) =>
    channel / 255,
  ).map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function ratio(foreground: string, background: string) {
  const fg = composite(parseColor(foreground), parseColor(background));
  const bg = parseColor(background);
  const lighter = Math.max(luminance(fg), luminance(bg));
  const darker = Math.min(luminance(fg), luminance(bg));
  return (lighter + 0.05) / (darker + 0.05);
}

function rgbDistance(left: string, right: string) {
  const { red: leftRed, green: leftGreen, blue: leftBlue } = parseColor(left);
  const { red: rightRed, green: rightGreen, blue: rightBlue } = parseColor(right);
  return Math.hypot(leftRed - rightRed, leftGreen - rightGreen, leftBlue - rightBlue);
}

function expectPair(
  values: Map<string, string>,
  foreground: string,
  background: string,
  minimum: number,
) {
  const fg = values.get(foreground);
  const bg = values.get(background);
  expect(fg, `${foreground} must be a supported color token`).toBeDefined();
  expect(bg, `${background} must be a supported color token`).toBeDefined();
  expect(ratio(fg!, bg!), `${foreground} on ${background}`).toBeGreaterThanOrEqual(minimum);
}

describe("appearance swatches", () => {
  const themes = {
    celestial: celestialValues,
    "night-circuit": nightValues,
    dusk: tokenValues(readFileSync(new URL("./dusk.css", import.meta.url), "utf8")),
  };
  it.each(THEMES)("keeps all six accents readable as text, focus and fills in %s", (theme) => {
    const values = themes[theme];
    const colors = Object.values(ACCENTS);
    expect(colors).toHaveLength(6);
    for (const pair of colors) {
      const accent = pair[isDarkTheme(theme) ? "dark" : "light"];
      for (const field of ["--bg", "--panel", "--panel-subtle", "--chrome-bg", "--control-hover"]) {
        expect(ratio(accent, values.get(field)!), `${accent} on ${field}`).toBeGreaterThanOrEqual(4.5);
      }
      // Active chrome text sits on a 12% accent wash over the panel.
      const { red, green, blue } = composite({ ...parseColor(accent), alpha: 0.12 }, parseColor(values.get("--panel")!));
      expect(ratio(accent, `rgb(${red},${green},${blue})`)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(values.get("--panel")!, accent)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("filled controls", () => {
  it.each([
    ["celestial", celestialValues],
    ["night-circuit", nightValues],
    ["dusk", tokenValues(readFileSync(new URL("./dusk.css", import.meta.url), "utf8"))],
  ])("keep their label at 4.5:1, at rest, under the pointer and held down, in %s", (_theme, values) => {
    expectPair(values, "--glass-on-fill", "--glass-fill", 4.5);
    expectPair(values, "--glass-on-fill", "--glass-fill-hover", 4.5);
    // Held down, the title bar's update button is 74% fill and 26% text colour.
    const { red, green, blue } = composite({ ...parseColor(values.get("--glass-fill")!), alpha: 0.74 }, parseColor(values.get("--text")!));
    expect(ratio(values.get("--glass-on-fill")!, `rgb(${red},${green},${blue})`)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("Celestial contrast", () => {
  it("keeps normal shell text at 4.5:1 and active/focus signals at 3:1", () => {
    expectPair(celestialValues, "--text", "--bg", 4.5);
    expectPair(celestialValues, "--ink", "--panel", 4.5);
    expectPair(celestialValues, "--chrome-text", "--chrome-bg", 4.5);
    expectPair(celestialValues, "--chrome-text-dim", "--chrome-bg", 4.5);
    expectPair(celestialValues, "--chrome-active-text", "--chrome-active-bg", 4.5);
    expectPair(celestialValues, "--chrome-focus-ring", "--chrome-bg", 3);
  });

  it("keeps semantic status text readable on its actual wash", () => {
    expectPair(celestialValues, "--ok-text", "--ok-soft", 4.5);
    expectPair(celestialValues, "--warn-text", "--warn-soft", 4.5);
    expectPair(celestialValues, "--err-text", "--err-soft", 4.5);
  });

  it("keeps normal ink readable across all four light agent atmospheres", () => {
    for (const wash of [
      "--agent-claude-soft", "--agent-codex-soft", "--agent-antigravity-soft", "--agent-grok-soft",
    ]) {
      expectPair(celestialValues, "--ink", wash, 4.5);
    }
  });

  it("keeps code text readable and diff signals distinguishable", () => {
    expectPair(celestialValues, "--dt-text", "--dt-code-surface", 4.5);
    expectPair(celestialValues, "--dt-code-keyword", "--dt-code-surface", 4.5);
    expectPair(celestialValues, "--dt-code-diff-add", "--dt-code-surface", 3);
    expectPair(celestialValues, "--dt-code-diff-del", "--dt-code-surface", 3);

    const add = celestialValues.get("--dt-code-diff-add")!;
    const del = celestialValues.get("--dt-code-diff-del")!;
    // WCAG contrast applies each foreground to its background, not two sibling
    // signals to each other. Require both a clear channel-distance and a small
    // luminance separation so add/delete are not merely different spellings of
    // the same visual signal.
    expect(rgbDistance(add, del), "add/delete diff colors need visibly separate hues")
      .toBeGreaterThanOrEqual(100);
    expect(ratio(add, del), "add/delete diff colors need some luminance separation")
      .toBeGreaterThanOrEqual(1.15);
  });
});

describe("Night Circuit contrast", () => {
  it("keeps body and chrome text readable on their actual dark fields", () => {
    for (const foreground of ["--text", "--text-dim", "--ink"]) {
      expectPair(nightValues, foreground, "--bg", 4.5);
      expectPair(nightValues, foreground, "--panel", 4.5);
    }
    expectPair(nightValues, "--chrome-text", "--chrome-bg", 4.5);
    expectPair(nightValues, "--chrome-text-dim", "--chrome-bg", 4.5);
    expectPair(nightValues, "--chrome-active-text", "--chrome-active-bg", 4.5);
    expectPair(nightValues, "--chrome-focus-ring", "--chrome-bg", 3);
  });

  it("keeps structural lines and scrollbar controls visible on their fields", () => {
    expectPair(nightValues, "--panel-border", "--panel", 3);
    expectPair(nightValues, "--chrome-border", "--chrome-bg", 3);
    expectPair(nightValues, "--chrome-tag-border", "--chrome-bg", 3);
    expectPair(nightValues, "--scrollbar-thumb", "--bg", 3);
    expectPair(nightValues, "--chrome-tag-border", "--chrome-panel", 3);
    expectPair(nightValues, "--chrome-border", "--chrome-muted", 3);
    for (const field of [
      "--dt-surface-0", "--dt-surface-1", "--dt-surface-2", "--dt-surface-4",
      "--dt-code-surface",
    ]) {
      expectPair(nightValues, "--dt-border-strong", field, 3);
    }
  });

  it("keeps status text readable on each semantic wash", () => {
    expectPair(nightValues, "--ok-text", "--ok-soft", 4.5);
    expectPair(nightValues, "--warn-text", "--warn-soft", 4.5);
    expectPair(nightValues, "--err-text", "--err-soft", 4.5);
    expectPair(nightValues, "--dt-success", "--dt-success-wash", 4.5);
  });

  it("preserves readable identity accents across all four agent atmospheres", () => {
    for (const agent of ["claude", "codex", "grok", "antigravity"]) {
      expectPair(nightValues, `--agent-${agent}-accent`, `--agent-${agent}-soft`, 4.5);
      expectPair(nightValues, `--agent-${agent}-secondary`, `--agent-${agent}-soft`, 4.5);
    }
  });

  it("keeps code, status, and primary control signals distinct", () => {
    expectPair(nightValues, "--dt-text", "--dt-code-surface", 4.5);
    expectPair(nightValues, "--dt-text-dim", "--dt-surface-1", 4.5);
    expectPair(nightValues, "--dt-code-keyword", "--dt-code-surface", 4.5);
    expectPair(nightValues, "--dt-code-string", "--dt-code-surface", 4.5);
    expectPair(nightValues, "--dt-code-diff-add", "--dt-code-surface", 3);
    expectPair(nightValues, "--dt-code-diff-del", "--dt-code-surface", 3);
    expectPair(nightValues, "--accent", "--bg", 3);
    expectPair(nightValues, "--focus-ring", "--panel", 3);
    expectPair(nightValues, "--panel", "--accent", 4.5);
    expectPair(nightValues, "--panel", "--kb-approve", 4.5);
    expectPair(nightValues, "--panel", "--kb-reject", 4.5);
    expectPair(nightValues, "--panel", "--kb-route", 4.5);
  });
});
