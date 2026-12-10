import { describe, expect, it } from "vitest";
import {
  celestialTerminalTheme,
  duskTerminalTheme,
  nightCircuitTerminalTheme,
  terminalThemeFor,
} from "./terminalTheme";

const ANSI_COLORS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;

const ANSI_PAIRS = [
  ["black", "brightBlack"],
  ["red", "brightRed"],
  ["green", "brightGreen"],
  ["yellow", "brightYellow"],
  ["blue", "brightBlue"],
  ["magenta", "brightMagenta"],
  ["cyan", "brightCyan"],
  ["white", "brightWhite"],
] as const;

const TEXT_INTENDED_ANSI_COLORS = ANSI_COLORS.filter(
  (color) => color !== "black" && color !== "brightBlack",
);

const TERMINAL_THEME_KEYS = [
  "background",
  "foreground",
  "cursor",
  "cursorAccent",
  "selectionBackground",
  "selectionForeground",
  "selectionInactiveBackground",
  "scrollbarSliderBackground",
  "scrollbarSliderHoverBackground",
  "scrollbarSliderActiveBackground",
  ...ANSI_COLORS,
] as const;

const THEMES = [
  ["Celestial", celestialTerminalTheme],
  ["Night Circuit", nightCircuitTerminalTheme],
  ["Dusk Glass", duskTerminalTheme],
] as const;

function relativeLuminance(color: string): number {
  const channels = color
    .slice(1)
    .match(/.{2}/g)!
    .map((hex) => parseInt(hex, 16) / 255)
    .map((channel) =>
      channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4,
    );

  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(foreground: string, background: string): number {
  const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeColor(foreground: string, background: string, alpha: number): string {
  const channels = [foreground, background].map((color) =>
    color.slice(1).match(/.{2}/g)!.map((hex) => parseInt(hex, 16))
  );
  return `#${channels[0]
    .map((channel, index) => Math.round(channel * alpha + channels[1][index] * (1 - alpha)))
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
}

function labColor(color: string): [number, number, number] {
  const [red, green, blue] = color
    .slice(1)
    .match(/.{2}/g)!
    .map((hex) => parseInt(hex, 16) / 255)
    .map((channel) =>
      channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4,
    );
  const transform = (value: number) =>
    value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
  const x = transform((red * 0.4124 + green * 0.3576 + blue * 0.1805) / 0.95047);
  const y = transform(red * 0.2126 + green * 0.7152 + blue * 0.0722);
  const z = transform((red * 0.0193 + green * 0.1192 + blue * 0.9505) / 1.08883);

  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function deltaE76(first: string, second: string): number {
  const a = labColor(first);
  const b = labColor(second);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

describe("celestialTerminalTheme", () => {
  it("defines the complete Celestial light terminal palette", () => {
    expect(celestialTerminalTheme).toEqual({
      background: "#F7F1E4",
      foreground: "#2B2A2E",
      cursor: "#315D8A",
      cursorAccent: "#F7F1E4",
      selectionBackground: "#C9D8EA",
      selectionForeground: "#1F2933",
      selectionInactiveBackground: "#DED5C6",
      scrollbarSliderBackground: "#B8AD9E",
      scrollbarSliderHoverBackground: "#968A7A",
      scrollbarSliderActiveBackground: "#746A60",
      black: "#2B2A2E",
      red: "#8C2F3F",
      green: "#2F6846",
      yellow: "#76570B",
      blue: "#315D8A",
      magenta: "#74406F",
      cyan: "#28666F",
      white: "#555159",
      brightBlack: "#5C5963",
      brightRed: "#A13B49",
      brightGreen: "#45754F",
      brightYellow: "#886414",
      brightBlue: "#416A96",
      brightMagenta: "#875080",
      brightCyan: "#39737B",
      brightWhite: "#68636D",
    });
  });
});

describe("nightCircuitTerminalTheme", () => {
  it("defines the complete Night Circuit terminal palette", () => {
    expect(nightCircuitTerminalTheme).toEqual({
      background: "#03070B",
      foreground: "#D8F5F7",
      cursor: "#00DDF2",
      cursorAccent: "#03070B",
      selectionBackground: "#1A6574",
      selectionForeground: "#F1FCFF",
      selectionInactiveBackground: "#0D2530",
      scrollbarSliderBackground: "#34636D",
      scrollbarSliderHoverBackground: "#4F7E88",
      scrollbarSliderActiveBackground: "#789DA6",
      black: "#010406",
      red: "#FF718A",
      green: "#A9F66A",
      yellow: "#FFC061",
      blue: "#7AB9FF",
      magenta: "#FF78C0",
      cyan: "#00DDF2",
      white: "#D8F5F7",
      brightBlack: "#304B55",
      brightRed: "#FF9AAE",
      brightGreen: "#C8FF91",
      brightYellow: "#FFD890",
      brightBlue: "#A7D2FF",
      brightMagenta: "#FFA1D4",
      brightCyan: "#7AF1FB",
      brightWhite: "#F1FCFF",
    });
  });
});

describe("terminalThemeFor", () => {
  it("resolves each Meridian theme deterministically", () => {
    expect(terminalThemeFor("celestial")).toBe(celestialTerminalTheme);
    expect(terminalThemeFor("night-circuit")).toBe(nightCircuitTerminalTheme);
    expect(terminalThemeFor("dusk")).toBe(duskTerminalTheme);
  });
});

describe("terminal palette accessibility", () => {
  it("uses the same complete required key set for both themes", () => {
    for (const [name, theme] of THEMES) {
      expect(Object.keys(theme).sort(), `${name} keys`)
        .toEqual([...TERMINAL_THEME_KEYS].sort());
    }
  });

  it("keeps foreground and text-intended ANSI colors readable on each actual background", () => {
    for (const [name, theme] of THEMES) {
      expect(
        contrastRatio(theme.foreground!, theme.background!),
        `${name} foreground contrast`,
      ).toBeGreaterThanOrEqual(4.5);

      for (const colorName of TEXT_INTENDED_ANSI_COLORS) {
        expect(
          contrastRatio(theme[colorName]!, theme.background!),
          `${name} ${colorName} contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps Night Circuit ANSI black semantic for background and reverse-video roles", () => {
    expect(relativeLuminance(nightCircuitTerminalTheme.black!))
      .toBeLessThanOrEqual(relativeLuminance(nightCircuitTerminalTheme.background!));
    expect(relativeLuminance(nightCircuitTerminalTheme.brightBlack!))
      .toBeGreaterThan(relativeLuminance(nightCircuitTerminalTheme.black!));
    expect(contrastRatio(
      nightCircuitTerminalTheme.brightBlack!,
      nightCircuitTerminalTheme.background!,
    )).toBeLessThan(4.5);
    expect(deltaE76(
      nightCircuitTerminalTheme.black!,
      nightCircuitTerminalTheme.brightBlack!,
    )).toBeGreaterThanOrEqual(15);
  });

  it("keeps cursor and selection states readable on each rendered field", () => {
    for (const [name, theme] of THEMES) {
      expect(
        contrastRatio(theme.cursor!, theme.background!),
        `${name} cursor against terminal background`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        contrastRatio(theme.cursorAccent!, theme.cursor!),
        `${name} cursor text contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      const activeSelectionField = compositeColor(
        theme.selectionBackground!,
        theme.background!,
        0.3,
      );
      const inactiveSelectionField = compositeColor(
        theme.selectionInactiveBackground!,
        theme.background!,
        0.3,
      );
      expect(
        contrastRatio(theme.selectionForeground!, activeSelectionField),
        `${name} active selection text contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(theme.foreground!, inactiveSelectionField),
        `${name} inactive selection text contrast`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps normal and bright ANSI entries perceptually distinct in both themes", () => {
    for (const [name, theme] of THEMES) {
      for (const [normal, bright] of ANSI_PAIRS) {
        expect.soft(
          deltaE76(theme[normal]!, theme[bright]!),
          `${name} ${normal}/${bright} DeltaE76`,
        ).toBeGreaterThanOrEqual(5);
      }
    }
  });
});
