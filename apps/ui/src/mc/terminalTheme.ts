import type { ITheme } from "@xterm/xterm";
import type { AtlasTheme } from "../theme/theme";

// ANSI foregrounds meet 4.5:1 against the parchment field for ordinary text.
// TerminalTile also enables xterm's dynamic contrast correction because ANSI
// backgrounds and reverse-video cells cannot all be covered by one static palette.
export const celestialTerminalTheme: ITheme = {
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
};

export const nightCircuitTerminalTheme: ITheme = {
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
};

// Dusk Glass: the terminal sits on the same indigo-charcoal as its tile, so a
// tile reads as one surface. Soft pastel ANSI colours, each at 4.5:1 or better
// on the background; brightBlack is the dimmest text a CLI can print and
// still clears 4.5:1.
export const duskTerminalTheme: ITheme = {
  background: "#1B1A26",
  foreground: "#E4E2EE",
  cursor: "#A596FF",
  cursorAccent: "#1B1A26",
  selectionBackground: "#453C78",
  selectionForeground: "#F4F3FA",
  selectionInactiveBackground: "#2E2B45",
  scrollbarSliderBackground: "#3A384C",
  scrollbarSliderHoverBackground: "#4E4B66",
  scrollbarSliderActiveBackground: "#65627F",
  black: "#13121B",
  red: "#F2819A",
  green: "#7BD9A8",
  yellow: "#EBC27A",
  blue: "#8DB4FF",
  magenta: "#C3A6FF",
  cyan: "#7DD3E8",
  white: "#D5D3E2",
  brightBlack: "#8A87A3",
  brightRed: "#FFA3B6",
  brightGreen: "#9CEBC0",
  brightYellow: "#F7D79A",
  brightBlue: "#ADC9FF",
  brightMagenta: "#D8C4FF",
  brightCyan: "#A3E4F3",
  brightWhite: "#F4F3FA",
};

const terminalThemes: Record<AtlasTheme, ITheme> = {
  celestial: celestialTerminalTheme,
  "night-circuit": nightCircuitTerminalTheme,
  dusk: duskTerminalTheme,
};

export function terminalThemeFor(theme: AtlasTheme): ITheme {
  return terminalThemes[theme] ?? celestialTerminalTheme;
}
