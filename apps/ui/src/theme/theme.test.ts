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
  const root = {
    dataset: {} as DOMStringMap,
    style: { colorScheme: "" },
  } as unknown as HTMLElement;

  vi.stubGlobal("window", browserWindow);
  vi.stubGlobal("document", { documentElement: root });

  return {
    root,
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
