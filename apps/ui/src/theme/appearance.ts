export const APPEARANCE_STORAGE_KEY = "meridian.appearance";
export const DENSITIES = { Compact: -1, Default: 0, Comfortable: 2 };
export const MONO_FONTS = ["Default", "IBM Plex Mono", "Cascadia Mono", "Consolas", "Courier New", "Custom"] as const;
export const ACCENTS = {
  Amber: { light: "#754506", dark: "#ffc568" },
  Rose: { light: "#922449", dark: "#ff9cb7" },
  Violet: { light: "#5933a2", dark: "#c2afff" },
  Blue: { light: "#174f98", dark: "#91caff" },
  Teal: { light: "#005b58", dark: "#64dfce" },
  Green: { light: "#265b25", dark: "#9ddb88" },
};

export type Appearance = {
  density: keyof typeof DENSITIES;
  font: typeof MONO_FONTS[number];
  customFont: string;
  accent: keyof typeof ACCENTS | null;
};
export const densityChoices = Object.keys(DENSITIES) as Array<Appearance["density"]>;
export const accentChoices = Object.keys(ACCENTS) as Array<keyof typeof ACCENTS>;

const defaults: Appearance = { density: "Default", font: "Default", customFont: "", accent: null };
let current = defaults;
const subscribers = new Set<() => void>();

// Accept one local family name, never a CSS expression or a list of fallbacks.
export function validFontName(name: string) {
  return /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+'()-]{0,79}$/u.test(name.trim());
}

function normalize(value: Partial<Appearance>): Appearance {
  const { density, font, customFont, accent } = value;
  return {
    density: density && densityChoices.includes(density) ? density : defaults.density,
    font: font && MONO_FONTS.includes(font) ? font : defaults.font,
    customFont: typeof customFont === "string" && validFontName(customFont) ? customFont.trim() : "",
    accent: accent && accentChoices.includes(accent) ? accent : null,
  };
}

export function getAppearance() {
  return current;
}

export function subscribeAppearance(listener: () => void) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

export function monoFamily({ font, customFont }: Appearance) {
  const family = font === "Custom" ? customFont : font === "Default" ? "" : font;
  return family ? `"${family}", monospace` : "";
}

/** Empty inline values release the original theme declarations back to the cascade. */
export function applyAppearance() {
  const root = typeof document !== "undefined" && document.documentElement;
  if (!root || !root.style?.setProperty) return;
  const { accent, density } = current;
  root.style.setProperty("--density-offset", `${DENSITIES[density]}px`);
  root.style.setProperty("--font-mono", monoFamily(current));
  root.style.setProperty("--accent", accent ? ACCENTS[accent][root.style.colorScheme === "dark" ? "dark" : "light"] : "");
  if (accent) root.dataset.accent = accent;
  else delete root.dataset.accent;
}

function publish(next: Appearance) {
  current = next;
  applyAppearance();
  subscribers.forEach((listener) => listener());
}

export function restoreAppearance(raw: string | null) {
  let next = defaults;
  try {
    if (raw) next = normalize(JSON.parse(raw));
  } catch {
    // An unreadable record must not affect the separate theme choice.
  }
  publish(next);
}

export function setAppearance(change: Partial<Appearance>) {
  const next = normalize({ ...current, ...change });
  try {
    window.localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Keep the live choice even when storage is unavailable.
  }
  publish(next);
}
