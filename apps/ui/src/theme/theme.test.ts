import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function installBrowser(initialTheme?: string) {
  const values = new Map<string, string>();
  if (initialTheme !== undefined) values.set("meridian.theme", initialTheme);

  const storage: Storage = {
    get length() {
      return values.size;
    },
    clear: vi.fn(() => values.clear()),
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    key: vi.fn((index: number) => [...values.keys()][index] ?? null),
    removeItem: vi.fn((key: string) => values.delete(key)),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
  };

  const storageListeners = new Set<(event: StorageEvent) => void>();
  const browserWindow = {
    localStorage: storage,
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      if (type === "storage") storageListeners.add(listener as (event: StorageEvent) => void);
    }),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      if (type === "storage") storageListeners.delete(listener as (event: StorageEvent) => void);
    }),
  } as unknown as Window;
  const properties = new Map<string, string>();
  const root = {
    dataset: {} as DOMStringMap,
    style: {
      colorScheme: "",
      setProperty(name: string, value: string) {
        if (value) properties.set(name, value);
        else properties.delete(name);
      },
    },
  } as unknown as HTMLElement;

  vi.stubGlobal("window", browserWindow);
  vi.stubGlobal("document", { documentElement: root });

  return {
    root,
    properties,
    storage,
    dispatchStorage(newValue: string | null, key = "meridian.theme") {
      const event = { key, newValue, storageArea: storage } as StorageEvent;
      storageListeners.forEach((listener) => listener(event));
    },
    addEventListener: browserWindow.addEventListener as ReturnType<typeof vi.fn>,
    removeEventListener: browserWindow.removeEventListener as ReturnType<typeof vi.fn>,
    storageListenerCount: () => storageListeners.size,
  };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("appearance preferences", () => {
  it("restores all choices before rendering and adapts the accent across theme changes", async () => {
    const browser = installBrowser("celestial");
    const { initializeTheme, setTheme } = await import("./theme");
    const { setAppearance, APPEARANCE_STORAGE_KEY, ACCENTS } = await import("./appearance");
    initializeTheme();
    setAppearance({ density: "Comfortable", accent: "Blue" });
    setAppearance({ font: "Custom", customFont: "  Test Mono 2  " });
    const saved = { density: "Comfortable", accent: "Blue", font: "Custom", customFont: "Test Mono 2" };
    expect(JSON.parse(browser.storage.getItem(APPEARANCE_STORAGE_KEY)!)).toEqual(saved);
    expect(browser.properties.get("--density-offset")).toBe("2px");
    expect(browser.properties.get("--font-mono")).toBe('"Test Mono 2", monospace');
    expect(browser.properties.get("--accent")).toBe(ACCENTS.Blue.light);
    setTheme("dusk");
    expect(browser.properties.get("--accent")).toBe(ACCENTS.Blue.dark);

    browser.properties.clear();
    vi.resetModules();
    (await import("./theme")).initializeTheme();
    const restored = await import("./appearance");
    expect(restored.getAppearance()).toEqual(saved);
    expect(browser.properties.get("--accent")).toBe(ACCENTS.Blue.dark);
    expect(browser.root.dataset.accent).toBe("Blue");
    expect(browser.properties.get("--font-mono")).toBe('"Test Mono 2", monospace');
    expect(browser.properties.get("--density-offset")).toBe("2px");
    browser.dispatchStorage("celestial");
    expect(browser.properties.get("--accent")).toBe(ACCENTS.Blue.light);
    restored.setAppearance({ accent: null, font: "Default", density: "Default" });
    expect(browser.root.dataset.accent).toBeUndefined();
    expect(Object.fromEntries(browser.properties)).toEqual({ "--density-offset": "0px" });
  });

  it("syncs other tabs, rejects invalid fields independently and releases overrides on removal", async () => {
    const browser = installBrowser("night-circuit");
    const { APPEARANCE_STORAGE_KEY, subscribeAppearance, getAppearance } = await import("./appearance");
    (await import("./theme")).initializeTheme();
    const listener = vi.fn();
    const stop = subscribeAppearance(listener);
    const receive = (value: string | null) => browser.dispatchStorage(value, APPEARANCE_STORAGE_KEY);
    receive(JSON.stringify({ density: "Compact", font: "Consolas", accent: "Teal" }));
    expect(browser.properties.get("--font-mono")).toBe('"Consolas", monospace');
    expect(browser.properties.get("--density-offset")).toBe("-1px");
    expect(browser.root.dataset.accent).toBe("Teal");
    receive(JSON.stringify({ density: "Compact", font: "Custom", customFont: 'bad";color:red', accent: "constructor" }));
    expect(Object.fromEntries(browser.properties)).toEqual({ "--density-offset": "-1px" });
    expect(getAppearance().customFont).toBe("");
    receive(JSON.stringify({ density: "__proto__", font: "var(--font)", accent: "#123456" }));
    expect(getAppearance()).toMatchObject({ density: "Default", font: "Default", accent: null });
    receive("{bad");
    receive(null);
    expect(listener).toHaveBeenCalledTimes(5);
    stop();
    receive(null);
    expect(listener).toHaveBeenCalledTimes(5);
    expect(browser.root.dataset.theme).toBe("night-circuit");
  });

  it("applies live choices even when storage is blocked", async () => {
    const browser = installBrowser();
    vi.mocked(browser.storage.setItem).mockImplementation(() => { throw new Error("quota"); });
    (await import("./theme")).initializeTheme();
    const { setAppearance } = await import("./appearance");
    setAppearance({ font: "IBM Plex Mono" });
    expect(browser.properties.get("--font-mono")).toBe('"IBM Plex Mono", monospace');
  });
});

describe("theme state", () => {
  it("keeps a Celestial in-memory theme when browser globals are unavailable", async () => {
    const { getTheme, initializeTheme, setTheme, subscribeTheme } = await import("./theme");
    const listener = vi.fn();
    subscribeTheme(listener);

    expect(() => initializeTheme()).not.toThrow();
    expect(getTheme()).toBe("celestial");

    expect(() => setTheme("night-circuit")).not.toThrow();
    expect(getTheme()).toBe("night-circuit");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("falls back to Celestial when reading localStorage throws", async () => {
    const browser = installBrowser();
    vi.mocked(browser.storage.getItem).mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const { getTheme, initializeTheme } = await import("./theme");

    expect(() => initializeTheme()).not.toThrow();
    expect(getTheme()).toBe("celestial");
    expect(browser.root.dataset.theme).toBe("celestial");
    expect(browser.root.style.colorScheme).toBe("light");
  });

  it("still switches and notifies when persisting to localStorage throws", async () => {
    const browser = installBrowser();
    vi.mocked(browser.storage.setItem).mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    const { getTheme, initializeTheme, setTheme, subscribeTheme } = await import("./theme");
    initializeTheme();
    const listener = vi.fn();
    subscribeTheme(listener);

    expect(() => setTheme("night-circuit")).not.toThrow();
    expect(getTheme()).toBe("night-circuit");
    expect(browser.root.dataset.theme).toBe("night-circuit");
    expect(browser.root.style.colorScheme).toBe("dark");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("accepts only the three supported stored values", async () => {
    installBrowser();
    const { parseTheme } = await import("./theme");

    expect(parseTheme("celestial")).toBe("celestial");
    expect(parseTheme("night-circuit")).toBe("night-circuit");
    expect(parseTheme("dusk")).toBe("dusk");
    expect(parseTheme("midnight")).toBe("celestial");
    expect(parseTheme("")).toBe("celestial");
    expect(parseTheme(null)).toBe("celestial");
  });

  it.each([undefined, "midnight", "NIGHT-CIRCUIT"]) (
    "falls back to Celestial for a missing or invalid stored value (%s)",
    async (storedTheme) => {
      const browser = installBrowser(storedTheme);
      const { getTheme, initializeTheme } = await import("./theme");

      expect(initializeTheme()).toBe("celestial");
      expect(getTheme()).toBe("celestial");
      expect(browser.root.dataset.theme).toBe("celestial");
      expect(browser.root.style.colorScheme).toBe("light");
    },
  );

  it("reads and applies Dusk Glass as a dark theme before rendering", async () => {
    const browser = installBrowser("dusk");
    const { getTheme, initializeTheme } = await import("./theme");

    expect(initializeTheme()).toBe("dusk");
    expect(getTheme()).toBe("dusk");
    expect(browser.root.dataset.theme).toBe("dusk");
    expect(browser.root.style.colorScheme).toBe("dark");
  });

  it("steps through every theme once and returns to the first", async () => {
    installBrowser();
    const { nextTheme, THEMES, THEME_LABELS } = await import("./theme");

    let theme = THEMES[0];
    const visited = THEMES.map(() => (theme = nextTheme(theme)));
    expect(new Set(visited)).toEqual(new Set(THEMES));
    expect(theme).toBe(THEMES[0]);
    expect(Object.keys(THEME_LABELS).sort()).toEqual([...THEMES].sort());
  });

  it("reads and applies Night Circuit before rendering", async () => {
    const browser = installBrowser("night-circuit");
    const { getTheme, initializeTheme } = await import("./theme");

    expect(initializeTheme()).toBe("night-circuit");
    expect(getTheme()).toBe("night-circuit");
    expect(browser.root.dataset.theme).toBe("night-circuit");
    expect(browser.root.style.colorScheme).toBe("dark");
  });

  it("persists and applies a local theme change", async () => {
    const browser = installBrowser();
    const { getTheme, initializeTheme, setTheme } = await import("./theme");
    initializeTheme();

    setTheme("night-circuit");

    expect(browser.storage.setItem).toHaveBeenCalledWith("meridian.theme", "night-circuit");
    expect(getTheme()).toBe("night-circuit");
    expect(browser.root.dataset.theme).toBe("night-circuit");
    expect(browser.root.style.colorScheme).toBe("dark");
  });

  it("notifies same-window subscribers after a local write", async () => {
    installBrowser();
    const { getTheme, initializeTheme, setTheme, subscribeTheme } = await import("./theme");
    initializeTheme();
    const listener = vi.fn();
    subscribeTheme(listener);

    setTheme("night-circuit");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getTheme()).toBe("night-circuit");
  });

  it("applies and publishes a cross-window storage change", async () => {
    const browser = installBrowser();
    const { getTheme, initializeTheme, subscribeTheme } = await import("./theme");
    initializeTheme();
    const listener = vi.fn();
    subscribeTheme(listener);

    browser.dispatchStorage("night-circuit");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getTheme()).toBe("night-circuit");
    expect(browser.root.dataset.theme).toBe("night-circuit");
    expect(browser.root.style.colorScheme).toBe("dark");
  });

  it("installs only one cross-window storage listener", async () => {
    const browser = installBrowser();
    const { initializeTheme } = await import("./theme");

    initializeTheme();
    initializeTheme();

    expect(browser.addEventListener).toHaveBeenCalledTimes(1);
    expect(browser.addEventListener).toHaveBeenCalledWith("storage", expect.any(Function));
  });

  it("replaces the prior module's storage listener after an HMR-style reload", async () => {
    const browser = installBrowser();
    const firstModule = await import("./theme");
    firstModule.initializeTheme();
    const staleSubscriber = vi.fn();
    firstModule.subscribeTheme(staleSubscriber);

    vi.resetModules();
    const reloadedModule = await import("./theme");
    reloadedModule.initializeTheme();
    const currentSubscriber = vi.fn();
    reloadedModule.subscribeTheme(currentSubscriber);

    expect(browser.storageListenerCount()).toBe(1);
    expect(browser.removeEventListener).toHaveBeenCalledWith("storage", expect.any(Function));

    browser.dispatchStorage("night-circuit");
    expect(staleSubscriber).not.toHaveBeenCalled();
    expect(currentSubscriber).toHaveBeenCalledTimes(1);
    expect(reloadedModule.getTheme()).toBe("night-circuit");
  });

  it("stops notifying a subscriber after its cleanup runs", async () => {
    const browser = installBrowser();
    const { initializeTheme, subscribeTheme } = await import("./theme");
    initializeTheme();
    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);

    unsubscribe();
    browser.dispatchStorage("night-circuit");

    expect(listener).not.toHaveBeenCalled();
  });
});
