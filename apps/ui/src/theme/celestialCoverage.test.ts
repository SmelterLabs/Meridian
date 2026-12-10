import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  celestialTerminalTheme,
  duskTerminalTheme,
  nightCircuitTerminalTheme,
  terminalThemeFor,
} from "../mc/terminalTheme";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));

type ThemeSource = { path: string; source: string };

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const activeThemeSources: ThemeSource[] = walk(sourceRoot)
  .filter((path) => /\.(?:css|tsx)$/u.test(path))
  .filter((path) => !/\.(?:test|spec)\.tsx$/u.test(path))
  .map((path) => ({
    path: relative(sourceRoot, path).replace(/\\/gu, "/"),
    source: readFileSync(path, "utf8"),
  }));

function source(path: string): string {
  const match = activeThemeSources.find((entry) => entry.path === path);
  if (!match) throw new Error(`Theme audit source is missing: ${path}`);
  return match.source;
}

const tokensCss = source("theme/tokens.css");
const designTokensCss = source("designTokens.css");
const nightCircuitCss = source("theme/nightCircuit.css");
const duskCss = source("theme/dusk.css");
const celestialAuthorities = `${tokensCss}\n${designTokensCss}`;

function declarations(input: string): string[] {
  return Array.from(input.matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/gmu), (match) => match[1]);
}

function references(input: string): string[] {
  return Array.from(input.matchAll(/var\(\s*(--[\w-]+)/gmu), (match) => match[1]);
}

// The mail/chat runtime bindings (--mail-account, --tile-agent,
// --tile-surface) left with their deleted night-circuit surfaces in the
// Stage 0 cleanup; no local runtime variables remain to allowlist.
const localRuntimeVariables = new Map<string, string>([
]);

const libraryVariablePrefixes = ["--dv-", "--gs-", "--gridstack-"];

function isDocumentedLocalOrLibraryVariable(token: string): boolean {
  return localRuntimeVariables.has(token) || libraryVariablePrefixes.some((prefix) => token.startsWith(prefix));
}

function lineNumber(input: string, index: number): number {
  return input.slice(0, index).split("\n").length;
}

function normalizeColor(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, "");
}

// Immutable regression list from the retired .theme-midnight authority. These
// colors remain forbidden as active fallbacks even though that authority is gone.
const retiredMidnightLiterals = Object.freeze([
  "#0d0e12", "#16181f", "#262932", "#1d2028", "#d3d6dd", "#7e8493",
  "#f1f2f5", "#7c6cff", "#21232c", "#34d1c4", "#3ecf8e", "#e0a64d",
  "#ff6b6b", "#000", "#16181d", "#1e2029", "#2b2e3a", "#8a8d98",
  "#c42b1c", "#ffffff", "#0b0c10", "#1b1d27", "#13141a", "#2c7a4b",
  "#7a2c2c", "#3b629b", "#ffd700", "#da70d6", "#f4f5f7", "#22c55e",
  "#f59e0b", "#ef4444",
].map(normalizeColor));

const legacyBuilderDarkLiterals = [
  "#0a0a0c", "#131317", "#191a1f", "#202128", "#292a33",
  "#e4e5eb", "#9296a3", "#5d616e", "#c792ea", "#a8d279",
  "#f3a36c", "#73798a", "#3ecf8e", "#ff6b6b", "#ea4335",
  "#f2c14e", "rgba(13,14,18,0.9)", "rgba(62,207,142,0.12)",
  "rgba(255,107,107,0.12)", "rgba(255,255,255,0.07)",
  "rgba(255,255,255,0.14)", "rgba(0,0,0,0.22)",
  "rgba(0,0,0,0.3)", "rgba(0,0,0,0.35)", "rgba(0,0,0,0.4)",
  "rgba(0,0,0,0.5)", "rgba(0,0,0,0.6)",
].map(normalizeColor);

const knownDarkFallbacks = new Set([...retiredMidnightLiterals, ...legacyBuilderDarkLiterals]);

const terminalThemeKeys = [
  "background", "foreground", "cursor", "cursorAccent",
  "selectionBackground", "selectionForeground", "selectionInactiveBackground",
  "scrollbarSliderBackground", "scrollbarSliderHoverBackground",
  "scrollbarSliderActiveBackground", "black", "red", "green", "yellow", "blue",
  "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen",
  "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

describe("whole-app theme coverage", () => {

  it("resolves every production CSS/TSX token independently in every theme authority", () => {
    // A theme file may use roles only it declares (Dusk's --dusk-*), so the
    // two override themes are checked against themselves, not against Celestial.
    const productionSources = activeThemeSources
      .filter((entry) => entry.path !== "theme/nightCircuit.css" && entry.path !== "theme/dusk.css");
    const unresolvedFor = (authority: string) => {
      const defined = new Set(declarations(authority));
      return productionSources.flatMap((entry) =>
      [...new Set(references(entry.source))]
        .filter((token) => !defined.has(token))
        .filter((token) => !isDocumentedLocalOrLibraryVariable(token))
        .map((token) => `${entry.path}: ${token}`),
      );
    };
    const celestialUnresolved = unresolvedFor(celestialAuthorities);
    const nightUnresolved = unresolvedFor(nightCircuitCss);
    const duskUnresolved = unresolvedFor(duskCss);
    const unusedExactAllowlist = [...localRuntimeVariables.keys()].filter((token) =>
      !activeThemeSources.some((entry) => references(entry.source).includes(token)),
    );

    expect(declarations(celestialAuthorities).length).toBeGreaterThan(100);
    expect(declarations(nightCircuitCss).length).toBeGreaterThan(100);
    expect(celestialUnresolved).toEqual([]);
    expect(nightUnresolved).toEqual([]);
    expect(declarations(duskCss).length).toBeGreaterThan(100);
    expect(duskUnresolved).toEqual([]);
    expect(unusedExactAllowlist).toEqual([]);
  });

  it("rejects known retired dark literals as active custom-property fallbacks", () => {
    const offenders = activeThemeSources
      .filter((entry) => entry.path !== "theme/nightCircuit.css")
      .flatMap((entry) => Array.from(
        entry.source.matchAll(/var\(\s*(--[\w-]+)\s*,\s*(#[\da-f]{3,8}|rgba?\([^)]*\))/giu),
        (match) => ({ token: match[1], literal: match[2], index: match.index }),
      )
        .filter((match) => knownDarkFallbacks.has(normalizeColor(match.literal)))
        .map((match) => `${entry.path}:${lineNumber(entry.source, match.index)} ${match.token} -> ${match.literal}`));

    expect(offenders).toEqual([]);
  });

  it("keeps the retired Midnight palette as an immutable fallback regression list", () => {
    expect(Object.isFrozen(retiredMidnightLiterals)).toBe(true);
    expect(retiredMidnightLiterals).toEqual([
      "#0d0e12", "#16181f", "#262932", "#1d2028", "#d3d6dd", "#7e8493",
      "#f1f2f5", "#7c6cff", "#21232c", "#34d1c4", "#3ecf8e", "#e0a64d",
      "#ff6b6b", "#000", "#16181d", "#1e2029", "#2b2e3a", "#8a8d98",
      "#c42b1c", "#ffffff", "#0b0c10", "#1b1d27", "#13141a", "#2c7a4b",
      "#7a2c2c", "#3b629b", "#ffd700", "#da70d6", "#f4f5f7", "#22c55e",
      "#f59e0b", "#ef4444",
    ]);
  });

  it("declares every Celestial agent role exactly once and overrides it in Night Circuit", () => {
    const roles = ["claude", "codex", "grok", "antigravity"] as const;
    const variants = ["", "-accent", "-secondary", "-soft"] as const;
    const expected = roles.flatMap((role) => variants.map((variant) => `--agent-${role}${variant}`));
    const celestialCounts = declarations(celestialAuthorities).reduce<Map<string, number>>((result, token) => {
      result.set(token, (result.get(token) ?? 0) + 1);
      return result;
    }, new Map());
    const nightDefined = new Set(declarations(nightCircuitCss));
    const duskDefined = new Set(declarations(duskCss));

    expect(expected.map((token) => [token, celestialCounts.get(token) ?? 0]))
      .toEqual(expected.map((token) => [token, 1]));
    expect(expected.filter((token) => !nightDefined.has(token))).toEqual([]);
    expect(expected.filter((token) => !duskDefined.has(token))).toEqual([]);
  });

  it("wires complete dual xterm palettes through the current-theme resolver", () => {
    // The TerminalTile wiring itself is asserted behaviourally in
    // TerminalTile.themeLifecycle.test.tsx (S0-J); this contract test keeps
    // only the palette/resolver half.
    const themes = [celestialTerminalTheme, nightCircuitTerminalTheme, duskTerminalTheme];

    for (const theme of themes) {
      expect(Object.keys(theme).sort()).toEqual([...terminalThemeKeys].sort());
      expect(terminalThemeKeys.every((key) => /^#[\da-f]{6}$/iu.test(theme[key]!))).toBe(true);
    }
    expect(celestialTerminalTheme.background).toBe("#F7F1E4");
    expect(celestialTerminalTheme.foreground).toBe("#2B2A2E");
    expect(nightCircuitTerminalTheme.background).toBe("#03070B");
    expect(nightCircuitTerminalTheme.foreground).toBe("#D8F5F7");
    expect(terminalThemeFor("celestial")).toBe(celestialTerminalTheme);
    expect(terminalThemeFor("night-circuit")).toBe(nightCircuitTerminalTheme);
    expect(terminalThemeFor("dusk")).toBe(duskTerminalTheme);
  });
});
