import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Full-screen panels opened from the title bar must paint above Dockview's
// floating tiles (999 + 2 per tile) and the usage strip (5000), and below the
// tile close menu (20000). They all share one token so a later edit cannot
// drop one of them back under the tiles.

function readCss(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`selector ${selector} not found`);
  return match[1];
}

describe("modal layer", () => {
  it.each(["../designTokens.css", "./nightCircuit.css", "./dusk.css"])(
    "%s defines --layer-modal above the floating tiles and usage strip, below the tile close menu",
    (file) => {
      const values = [...readCss(file).matchAll(/--layer-modal:\s*([^;]+);/g)].map((m) => m[1].trim());
      expect(values).toHaveLength(1);
      expect(values[0]).toMatch(/^\d+$/);
      const layer = Number(values[0]);
      expect(layer).toBeGreaterThan(5000);
      expect(layer).toBeLessThan(20000);
    },
  );

  it("uses the same --layer-modal value in every theme", () => {
    const value = (file: string) => readCss(file).match(/--layer-modal:\s*([^;]+);/)?.[1].trim();
    expect(value("./nightCircuit.css")).toBe(value("../designTokens.css"));
    expect(value("./dusk.css")).toBe(value("../designTokens.css"));
  });

  it.each([
    ["../components/dismissiblePanel.css", ".mc-insight-backdrop"],
    ["../InsightsWorkspace.css", ".insights-workspace-backdrop"],
    ["../settings/account-settings.css", ".account-settings-overlay"],
    ["../settings/settings-window.css", ".settings-overlay"],
  ])("%s %s uses the modal layer", (file, selector) => {
    const body = ruleBody(readCss(file), selector);
    const zIndexes = [...body.matchAll(/z-index:\s*([^;]+);/g)].map((m) => m[1].trim());
    expect(zIndexes).toEqual(["var(--layer-modal)"]);
  });
});
