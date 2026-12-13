import { APPEARANCE_STORAGE_KEY, applyAppearance, restoreAppearance } from "./appearance";

export type AtlasTheme = "celestial" | "night-circuit" | "dusk";

/** Every theme, in the order the title-bar toggle steps through them. */
export const THEMES: readonly AtlasTheme[] = ["celestial", "night-circuit", "dusk"];

export const THEME_LABELS: Record<AtlasTheme, string> = {
  celestial: "Celestial Light",
  "night-circuit": "Night Circuit",
  dusk: "Dusk to Morning Glass",
};

/** Dark themes report a dark colour scheme to the browser and to the CLIs. */
export function isDarkTheme(theme: AtlasTheme): boolean {
  return theme !== "celestial";
}

export function nextTheme(theme: AtlasTheme): AtlasTheme {
  return THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
}

export const THEME_STORAGE_KEY = "meridian.theme";
export const DEFAULT_THEME: AtlasTheme = "celestial";

const subscribers = new Set<() => void>();
let currentTheme: AtlasTheme = DEFAULT_THEME;
const STORAGE_LISTENER_OWNER = Symbol.for("meridian.theme.storage-listener");

export function parseTheme(value: string | null | undefined): AtlasTheme {
  return THEMES.includes(value as AtlasTheme) ? (value as AtlasTheme) : DEFAULT_THEME;
}

const THEME_CHROME_COLORS: Record<AtlasTheme, string> = {
  celestial: "#fbf8f0",
  "night-circuit": "#040b0f",
  dusk: "#1c1b27",
};

function applyTheme(theme: AtlasTheme) {
  try {
    if (typeof document === "undefined" || !document.documentElement) return;
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = isDarkTheme(theme) ? "dark" : "light";
    applyAppearance();
    const meta = document.querySelector?.('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", THEME_CHROME_COLORS[theme]);
  } catch {
    // Theme state must remain usable even before a document exists.
  }
}

function publishTheme(theme: AtlasTheme) {
  const changed = theme !== currentTheme;
  currentTheme = theme;
  applyTheme(theme);
  if (changed) subscribers.forEach((subscriber) => subscriber());
}

function handleStorage(event: Event) {
  const storageEvent = event as StorageEvent;
  if (storageEvent.key === THEME_STORAGE_KEY) publishTheme(parseTheme(storageEvent.newValue));
  if (storageEvent.key === APPEARANCE_STORAGE_KEY || storageEvent.key === null) restoreAppearance(storageEvent.newValue);
}

function getBrowserWindow(): Window | null {
  try {
    return typeof window === "undefined" ? null : window;
  } catch {
    return null;
  }
}

function installStorageListener(browserWindow: Window | null) {
  if (!browserWindow) return;
  try {
    const owner = browserWindow as unknown as Record<symbol, EventListener | undefined>;
    const existingListener = owner[STORAGE_LISTENER_OWNER];
    if (existingListener === handleStorage) return;
    if (existingListener) browserWindow.removeEventListener("storage", existingListener);
    browserWindow.addEventListener("storage", handleStorage);
    owner[STORAGE_LISTENER_OWNER] = handleStorage;
  } catch {
    // Cross-window sync is optional when the host does not expose browser events.
  }
}

export function initializeTheme(): AtlasTheme {
  const browserWindow = getBrowserWindow();
  try {
    currentTheme = parseTheme(browserWindow?.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    currentTheme = DEFAULT_THEME;
  }
  applyTheme(currentTheme);
  let appearance = null;
  try {
    appearance = browserWindow?.localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? null;
  } catch {
    // Use the defaults when storage is disabled.
  }
  restoreAppearance(appearance);
  installStorageListener(browserWindow);
  return currentTheme;
}

export function getTheme(): AtlasTheme {
  return currentTheme;
}

export function setTheme(theme: AtlasTheme) {
  const chosen = parseTheme(theme);
  try {
    getBrowserWindow()?.localStorage.setItem(THEME_STORAGE_KEY, chosen);
  } catch {
    // Persistence failure must not block the live in-memory theme switch.
  }
  publishTheme(chosen);
}

export function subscribeTheme(subscriber: () => void): () => void {
  subscribers.add(subscriber);
  return () => subscribers.delete(subscriber);
}
