import type { IDisposable, Terminal } from "@xterm/xterm";
import { isDarkTheme, type AtlasTheme } from "../theme/theme";

/**
 * Colour-scheme updates (DEC private mode 2031), which xterm.js does not
 * implement. A CLI that turns the mode on is told "the terminal is now dark
 * or light" by `CSI ? 997 ; 1 n` (dark) or `CSI ? 997 ; 2 n` (light), and then
 * asks for the colours again.
 *
 * Why Meridian needs it: OpenCode asks for the background colour (OSC 11) at
 * startup and gives up after 250 ms, assuming dark. A fresh or restarted tile
 * holds terminal replies until its ownership claim confirms (see
 * heldTerminalReplies.ts), which is later than that, so OpenCode always came
 * up black under the light theme (the maintainer, 2026-11-20). Telling it the scheme
 * once the tile owns the session, and again whenever the Meridian theme
 * changes, makes it re-ask while the tile can answer.
 */
export const COLOR_SCHEME_MODE = 2031;

export function colorSchemeReport(theme: AtlasTheme): string {
  return isDarkTheme(theme) ?"\x1b[?997;1n" : "\x1b[?997;2n";
}

/**
 * Calls `onChange(enabled)` when the program sets or resets mode 2031. The
 * handlers return false, so xterm still processes every sequence itself.
 */
export function watchColorSchemeMode(term: Terminal, onChange: (enabled: boolean) => void): IDisposable {
  const watch = (enabled: boolean) => (params: (number | number[])[]): boolean => {
    if (params.some((param) => param === COLOR_SCHEME_MODE)) onChange(enabled);
    return false;
  };
  if (!term.parser?.registerCsiHandler) return { dispose: () => {} };
  const set = term.parser.registerCsiHandler({ prefix: "?", final: "h" }, watch(true));
  const reset = term.parser.registerCsiHandler({ prefix: "?", final: "l" }, watch(false));
  return {
    dispose: () => {
      set.dispose();
      reset.dispose();
    },
  };
}
