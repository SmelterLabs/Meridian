import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const tokensCss = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
const designTokensCss = readFileSync(new URL("../designTokens.css", import.meta.url), "utf8");
const nightCircuitCss = readFileSync(new URL("./nightCircuit.css", import.meta.url), "utf8");
const stylesCss = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

const celestialAuthorities = `${tokensCss}\n${designTokensCss}`;
const nightAuthorities = `${celestialAuthorities}\n${nightCircuitCss}`;

function declarations(source: string) {
  return new Set(Array.from(source.matchAll(/(^|[;{])\s*(--[\w-]+)\s*:/gmu), (match) => match[2]));
}

function references(source: string) {
  return new Set(Array.from(source.matchAll(/var\(\s*(--[\w-]+)/gmu), (match) => match[1]));
}

describe("whole-app theme contract", () => {
  it("defines the shared, shell, state, and agent roles the foundation consumes", () => {
    const defined = declarations(celestialAuthorities);
    const required = [
      "--bg", "--panel", "--panel-subtle", "--panel-border", "--line",
      "--text", "--text-dim", "--ink", "--accent", "--accent-soft", "--indigo",
      "--ok", "--ok-soft", "--warn", "--warn-soft", "--err", "--err-soft",
      "--focus-ring", "--control-hover", "--control-active", "--overlay",
      "--scrollbar-thumb", "--scrollbar-thumb-hover",
      "--chrome-bg", "--chrome-panel", "--chrome-border", "--chrome-text",
      "--chrome-text-dim", "--chrome-control-hover", "--chrome-control-active",
      "--chrome-active-bg", "--chrome-active-text", "--chrome-active-line",
      "--chrome-focus-ring", "--chrome-close", "--chrome-close-text",
      "--dt-surface-0", "--dt-text", "--dt-code-surface", "--dt-code-diff-add",
      "--agent-claude", "--agent-codex", "--agent-antigravity", "--agent-grok",
      "--agent-claude-soft", "--agent-codex-soft", "--agent-antigravity-soft", "--agent-grok-soft",
    ];

    expect(required.filter((token) => !defined.has(token))).toEqual([]);
  });

  it("resolves every global-shell custom property against a theme authority", () => {
    const defined = declarations(nightAuthorities);
    const missing = [...references(stylesCss)].filter((token) => !defined.has(token)).sort();

    expect(missing).toEqual([]);
  });

  it("paints the root crash alert with semantic error tokens", () => {
    expect(stylesCss).toMatch(/\.meridian-crash-fallback\s*\{[\s\S]*?var\(--err-soft\)/u);
    expect(stylesCss).toMatch(/\.meridian-crash-fallback\s*\{[\s\S]*?var\(--err\)/u);
  });

  it("keeps stacking numbers out of the shared token authority", () => {
    expect(tokensCss).not.toMatch(/z-index|--layer|--z-/);
  });

});
