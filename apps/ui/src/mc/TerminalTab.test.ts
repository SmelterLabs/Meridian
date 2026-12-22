import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const invokeMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...args: unknown[]) => invokeMock(...args),
  }),
}));

// The same element-walking fake-React harness McRail.test.tsx uses: the tab
// is called as a function, its hooks are a state array, and a re-render is
// another call with the cursor reset.
let stateCursor = 0;
let states: unknown[] = [];

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useEffect: () => undefined,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useRef: (initial: unknown) => {
      const idx = stateCursor++;
      if (states.length <= idx) states[idx] = { current: initial };
      return states[idx];
    },
    useState: (initial: unknown) => {
      const idx = stateCursor++;
      if (states.length <= idx) {
        states[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: unknown) => unknown)(states[idx]) : next;
      };
      return [states[idx], setState];
    },
  };
});

import { TerminalTab } from "./TerminalTab";
import { resetLaunchRosterForTesting } from "./launchRoster";

function walk(node: ReactNode, visit: (node: any) => void) {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  walk((node as any).props?.children, visit);
  const maybePortal = node as any;
  if (maybePortal && maybePortal.containerInfo && "children" in maybePortal) {
    walk(maybePortal.children, visit);
  }
}

function findNode(tree: ReactNode, predicate: (node: any) => boolean) {
  let match: any;
  walk(tree, (node) => {
    if (!match && predicate(node)) match = node;
  });
  return match;
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(textContent).join("");
  return textContent((node as any).props?.children);
}

const noopEvent = { stopPropagation() {}, preventDefault() {} };

describe("TerminalTab ✕", () => {
  function mount(params: Record<string, unknown>, api = { title: "", close: vi.fn() }) {
    stateCursor = 0;
    states = [];
    const panel = { params, api };
    (api as any).containerApi = { getPanel: () => panel };
    return { tree: TerminalTab({ params, api, containerApi: (api as any).containerApi } as any), api };
  }
  function rerender(params: Record<string, unknown>, api: { title: string; close: ReturnType<typeof vi.fn> }) {
    stateCursor = 0;
    return TerminalTab({ params, api, containerApi: (api as any).containerApi } as any);
  }

  beforeEach(() => {
    invokeMock.mockClear();
    resetLaunchRosterForTesting();
    // The restart event goes out on window; node has none.
    (globalThis as any).window = new EventTarget();
  });

  afterEach(() => {
    delete (globalThis as any).window;
    resetLaunchRosterForTesting();
  });

  it("keeps the panel and exposes a rejected close for retry", async () => {
    invokeMock.mockRejectedValueOnce(new Error("runtime refused close"));
    const params = { sessionId: "rejected", harness: "codex", folder: "C:/other" };
    const { tree, api } = mount(params);
    const close = findNode(tree, (n) => n.type === "button" && n.props?.title === "Close terminal");
    close.props.onClick(noopEvent);
    await vi.waitFor(() => {
      expect(api.close).not.toHaveBeenCalled();
      expect(textContent(rerender(params, api))).toContain("runtime refused close");
    });
  });

  it("waits on a slow double click and ignores a replacement panel", async () => {
    let resolve!: () => void;
    invokeMock.mockReturnValueOnce(new Promise<void>((done) => { resolve = done; }));
    const params = { sessionId: "slow", harness: "codex", folder: "C:/other" };
    const { tree, api } = mount(params);
    const close = findNode(tree, (n) => n.type === "button" && n.props?.title === "Close terminal");
    close.props.onClick(noopEvent);
    close.props.onClick(noopEvent);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(api.close).not.toHaveBeenCalled();
    const replacement = { params: { ...params, sessionId: "replacement" }, api: { close: vi.fn() } };
    (api as any).containerApi.getPanel = () => replacement;
    resolve();
    await new Promise((done) => setTimeout(done, 0));
    expect(api.close).not.toHaveBeenCalled();
    expect(replacement.api.close).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex", "grok", "antigravity", "opencode", "muse"])("uses a large colored %s mark", (harness) => {
    const { tree } = mount({ sessionId: "mark-test", harness, folder: "C:/dev/Arbor" });
    const mark = findNode(tree, (node) => node.props?.className === "mc-tab-mark");
    expect(mark.props.size).toBe(28);
    expect(mark.props.colored).toBe(true);
    expect(mark.props.harness).toBe(harness);
  });

  it("passes the live tile model to its mark, including after a model change", () => {
    const params = { sessionId: "model-mark", harness: "opencode", model: "example-local/qwen9.9-11b", folder: "C:/dev/Arbor" };
    const { tree, api } = mount(params);
    expect(findNode(tree, (node) => node.props?.className === "mc-tab-mark").props.model).toBe(params.model);
    const updated = rerender({ ...params, model: "openrouter/nvidia/nemotron-3.5-lightning:free" }, api);
    expect(findNode(updated, (node) => node.props?.className === "mc-tab-mark").props.model)
      .toBe("openrouter/nvidia/nemotron-3.5-lightning:free");
  });

  it("is a plain ✕ button that ends the terminal and closes its panel", async () => {
    const params = { sessionId: "pty-3", harness: "claude", folder: "C:\\dev\\Arbor" };
    const { tree, api } = mount(params);
    expect(findNode(tree, (n) => n.props?.["aria-haspopup"] === "menu")).toBeFalsy();
    const close = findNode(tree, (n) => n.type === "button" && n.props?.title === "Close terminal");
    expect(close).toBeTruthy();
    expect(close.props.className).toBe("mc-tab-close");
    expect(textContent(close)).toBe("✕");

    close.props.onClick(noopEvent);
    await vi.waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith("pty_close", { id: "pty-3" });
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it("on a persistent tile closes the panel without ending the pty", async () => {
    const params = { sessionId: "pty-2", harness: "codex", folder: "C:\\dev\\Arbor", persistent: true };
    const { tree, api } = mount(params);
    findNode(tree, (n) => n.type === "button" && n.props?.title === "Close terminal").props.onClick(noopEvent);
    await vi.waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
    expect(invokeMock).not.toHaveBeenCalledWith("pty_close", expect.anything());
  });

  it("Restart asks the stage to restart this tile's session", () => {
    const { tree } = mount({ sessionId: "pty-4", harness: "codex", folder: "C:/dev/Arbor" });
    const restarts: unknown[] = [];
    window.addEventListener("meridian:restart-terminal", (event) => {
      restarts.push((event as CustomEvent).detail);
    });
    findNode(tree, (n) => n.type === "button" && n.props?.className === "mc-tab-restart").props.onClick(noopEvent);
    expect(restarts).toEqual([{ sessionId: "pty-4" }]);
  });

  it("carries nothing in the header but the mark, the title, Restart and Close", () => {
    const { tree } = mount({ sessionId: "bare", harness: "codex", folder: "C:/other", model: "gpt-6" });
    const buttons: string[] = [];
    walk(tree, (node) => {
      if (node.type === "button") buttons.push(node.props.className);
    });
    expect(buttons).toEqual(["mc-tab-restart", "mc-tab-close"]);
  });
});
