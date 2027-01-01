import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./ErrorBoundary";

/**
 * Behavioural replacement for the old source-text boot guard (S0-J):
 * main.tsx must find out whether this browser is signed in before React
 * renders, so the Shell never starts with every call it makes refused. The
 * boot module is imported for real, with its side-effecting neighbours
 * mocked, and the render is held behind a bootstrap promise we control.
 */
const boot = vi.hoisted(() => ({
  order: [] as string[],
  resolveBootstrap: null as null | (() => void),
  createRoot: vi.fn(),
  render: vi.fn(),
}));

vi.mock("./theme/tokens.css", () => {
  boot.order.push("base tokens");
  return {};
});
vi.mock("./designTokens.css", () => {
  boot.order.push("design tokens");
  return {};
});
vi.mock("./theme/nightCircuit.css", () => {
  boot.order.push("night override");
  return {};
});

vi.mock("react-dom/client", () => ({
  default: {
    createRoot: (...args: unknown[]) => {
      boot.order.push("createRoot");
      boot.createRoot(...args);
      return { render: boot.render };
    },
  },
  createRoot: (...args: unknown[]) => {
    boot.order.push("createRoot");
    boot.createRoot(...args);
    return { render: boot.render };
  },
}));

vi.mock("./transport", () => ({
  bootstrapSession: () => {
    boot.order.push("bootstrapSession");
    return new Promise<void>((resolve) => {
      boot.resolveBootstrap = resolve;
    });
  },
  detectEnvironment: () => "browser",
  isSignedOut: () => false,
}));
vi.mock("./SignIn", () => ({ SignIn: () => null, SignedOutPrompt: () => null }));

vi.mock("./Shell", () => ({ Shell: () => null }));
vi.mock("./bootChrome", () => ({
  installExternalLinkGuard: vi.fn(),
  installZoomChrome: vi.fn(),
}));
vi.mock("./buildTag", () => ({ initTabTitle: vi.fn() }));
vi.mock("./theme/theme", () => ({ initializeTheme: vi.fn() }));
vi.mock("./models/codexModelsClient", () => ({ primeCodexModels: vi.fn() }));
vi.mock("./models/fleetInventoryClient", () => ({ primeFleetInventory: vi.fn() }));
vi.mock("./notifications/deviceNotifications", () => ({ startDeviceNotifications: vi.fn() }));

describe("main.tsx boot order", () => {
  beforeEach(() => {
    vi.resetModules();
    boot.order.length = 0;
    boot.resolveBootstrap = null;
    boot.createRoot.mockClear();
    boot.render.mockClear();
    vi.stubGlobal("window", {
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { origin: "http://localhost" },
    });
    vi.stubGlobal("document", { getElementById: () => ({}) });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function finishBoot() {
    const imported = import("./main");
    // Importing the whole app can take over a second when the suite runs beside other work.
    await vi.waitFor(() => expect(boot.resolveBootstrap).toBeTypeOf("function"), { timeout: 4_000 });
    expect(boot.createRoot).not.toHaveBeenCalled();
    boot.resolveBootstrap?.();
    await imported;
  }

  it("loads the base tokens, design tokens and Night Circuit override before rendering", async () => {
    await finishBoot();
    expect(boot.order).toEqual([
      "base tokens", "design tokens", "night override", "bootstrapSession", "createRoot",
    ]);
    expect(boot.createRoot).toHaveBeenCalledTimes(1);
    expect(boot.render).toHaveBeenCalledTimes(1);
  });

  it("uses the themed alert with reload guidance when the root boundary catches a crash", async () => {
    await finishBoot();
    const root = boot.render.mock.calls[0][0] as ReactElement<{ children: ReactElement }>;
    const mounted = root.props.children as ReactElement<{ children: ReactNode; fallback: ReactNode }>;
    expect((mounted.type as typeof ErrorBoundary).getDerivedStateFromError).toBeTypeOf("function");
    const Boundary = mounted.type as typeof ErrorBoundary;
    const boundary = new Boundary(mounted.props);
    boundary.state = Boundary.getDerivedStateFromError();
    const alert = boundary.render();
    expect(isValidElement(alert)).toBe(true);
    expect((alert as ReactElement).props).toMatchObject({
      role: "alert", className: "meridian-crash-fallback",
    });
    expect((alert as ReactElement<{ children: ReactElement<{children: string}>[] }>).props.children
      .map((child) => child.props.children).join("")).toContain("reload this window");
  });
});
