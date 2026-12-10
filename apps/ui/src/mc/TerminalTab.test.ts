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

import { isSeatTile, reviewerRoleForTile, RETIRE_SEAT_EVENT, TerminalTab } from "./TerminalTab";
import { publishSeatRoster, resetSeatRosterForTesting } from "./seatPresentation";
import { WorkerActivityBadge } from "./WorkerActivityBadge";
import { WorkerDetailsToggle } from "./WorkerDetails";
import { SliceStrip } from "./SliceStrip";
import { applyBridgeActivitySnapshot, getWorkerActivity, _resetWorkerActivityForTests } from "./workerActivity";
import { parseActivitySnapshot, publishActivityFreshness } from "../transport/workerActivity";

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

function byTestId(tree: ReactNode, id: string) {
  return findNode(tree, (node: any) => node.props?.["data-testid"] === id);
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(textContent).join("");
  return textContent((node as any).props?.children);
}

const noopEvent = { stopPropagation() {}, preventDefault() {} };

const WORKERS = [
  { id: "atlas-w1", folder: "C:\\dev\\Atlas-w1", label: "Atlas W1", number: 1, harness: "claude", model: "opus[1m]" },
  { id: "atlas-w2", folder: "C:\\dev\\Atlas-w2", label: "Atlas W2", number: 2, harness: "codex", model: "gpt-6" },
  { id: "atlas-nofolder", folder: null, label: "No folder", number: 3 },
];

describe("isSeatTile", () => {
  it("is true when the folder is a registered worker's worktree, however it is spelled", () => {
    expect(isSeatTile("C:\\dev\\Atlas-w1", WORKERS)).toBe(true);
    expect(isSeatTile("c:/dev/atlas-w1", WORKERS)).toBe(true);
    expect(isSeatTile("C:/DEV/Atlas-W1/", WORKERS)).toBe(true);
    expect(isSeatTile("c:\\dev\\atlas-w2\\", WORKERS)).toBe(true);
  });

  it("is false for a folder no worker owns — the project root, a sibling, or a parent", () => {
    expect(isSeatTile("C:\\dev\\Atlas", WORKERS)).toBe(false);
    expect(isSeatTile("C:\\dev\\Atlas-w3", WORKERS)).toBe(false);
    expect(isSeatTile("C:\\dev", WORKERS)).toBe(false);
    expect(isSeatTile("C:\\dev\\Atlas-w1\\src", WORKERS)).toBe(false);
  });

  it("is false for an empty or missing folder, and never matches a worker with no folder", () => {
    expect(isSeatTile("", WORKERS)).toBe(false);
    expect(isSeatTile(null, WORKERS)).toBe(false);
    expect(isSeatTile(undefined, WORKERS)).toBe(false);
    expect(isSeatTile("", [{ folder: "" }])).toBe(false);
    expect(isSeatTile("C:\\dev\\Atlas-w1", [])).toBe(false);
  });
});

describe("reviewer tile badge", () => {
  const REVIEW_WORKERS = [
    { id: "atlas-w1", folder: "C:\\dev\\Atlas-w1", label: "Atlas W1", number: 1, harness: "claude", model: "opus[1m]", reviewer: "primary" },
    { id: "atlas-w2", folder: "C:\\dev\\Atlas-w2", label: "Atlas W2", number: 2, harness: "codex", model: "gpt-6", reviewer: "backup" },
    { id: "atlas-w3", folder: "C:\\dev\\Atlas-w3", label: "Atlas W3", number: 3, harness: "grok", model: "grok-4" },
  ] as any;

  it("matches the role to the seat by folder, however it is spelled", () => {
    expect(reviewerRoleForTile("C:\\dev\\Atlas-w1", REVIEW_WORKERS)).toBe("primary");
    expect(reviewerRoleForTile("c:/dev/atlas-w2/", REVIEW_WORKERS)).toBe("backup");
    expect(reviewerRoleForTile("C:\\dev\\Atlas-w3", REVIEW_WORKERS)).toBeNull();
    expect(reviewerRoleForTile("C:\\dev\\Atlas", REVIEW_WORKERS)).toBeNull();
    expect(reviewerRoleForTile(null, REVIEW_WORKERS)).toBeNull();
  });

  it("shows a Reviewer badge on the primary tile and a Backup reviewer badge on the backup tile", () => {
    resetSeatRosterForTesting();
    publishSeatRoster({ workers: REVIEW_WORKERS, profiles: [] });
    (globalThis as any).window = new EventTarget();
    try {
      let tree: any = TerminalTab({
        params: { sessionId: "rev-1", harness: "claude", folder: "C:\\dev\\Atlas-w1" },
        api: { title: "", close: vi.fn(), containerApi: { getPanel: () => null } },
        containerApi: { getPanel: () => null },
      } as any);
      let badge = findNode(tree, (n) => n.props?.className?.includes("mc-tab-review-badge"));
      expect(badge).toBeTruthy();
      expect(textContent(badge)).toBe("Reviewer");
      expect(badge.props.title).toBe("Reviews every finished slice. Takes no coding work.");

      tree = TerminalTab({
        params: { sessionId: "rev-2", harness: "codex", folder: "c:/dev/atlas-w2" },
        api: { title: "", close: vi.fn(), containerApi: { getPanel: () => null } },
        containerApi: { getPanel: () => null },
      } as any);
      badge = findNode(tree, (n) => n.props?.className?.includes("mc-tab-review-badge"));
      expect(badge).toBeTruthy();
      expect(textContent(badge)).toBe("Backup reviewer");
      expect(badge.props.className).toContain("mc-fleet-review-badge--backup");

      tree = TerminalTab({
        params: { sessionId: "rev-3", harness: "grok", folder: "C:\\dev\\Atlas-w3" },
        api: { title: "", close: vi.fn(), containerApi: { getPanel: () => null } },
        containerApi: { getPanel: () => null },
      } as any);
      expect(findNode(tree, (n) => n.props?.className?.includes("mc-tab-review-badge"))).toBeUndefined();
    } finally {
      delete (globalThis as any).window;
      resetSeatRosterForTesting();
    }
  });
});

describe("TerminalTab ✕", () => {
  it("binds the header badge tooltip to its current execution observation", () => {
    const rows = parseActivitySnapshot({ bridgeTime: "2026-10-03T12:01:00Z", activities: [{ sessionId: "header", taskId: "task",
      executionId: "exec", revision: 1, kind: "unknown", reason: "Submitted · activity unverified", at: "2026-10-03T12:00:00Z",
      observedAt: "2026-10-03T12:00:00Z", freshness: "stale",
      submission: { evidence: "4cd587d; tests passed", at: "2026-10-03T12:00:00Z", executionId: "exec" } }] });
    try {
      publishActivityFreshness(rows);
      applyBridgeActivitySnapshot(rows);
      const { tree } = mount({ sessionId: "header", folder: "C:/fixture", harness: "codex" });
      const badge = findNode(tree, (node) => node.type === WorkerActivityBadge);
      // The slice strip is a full-width row in TerminalPanel, not a header slot.
      expect(findNode(tree, (node) => node.type === SliceStrip)).toBeUndefined();
      expect(badge.props.details).toBe(getWorkerActivity("header"));
      const rendered = WorkerActivityBadge(badge.props) as any;
      expect(rendered.props.title).toContain("Execution exec");
      expect(rendered.props.title).toContain("Observation stale");
      expect(rendered.props.title).toContain("Age 60s (Bridge clock)");
      expect(rendered.props.title).toContain("4cd587d; tests passed");
    } finally { _resetWorkerActivityForTests(); }
  });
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
    resetSeatRosterForTesting();
    publishSeatRoster({ workers: WORKERS as any, profiles: [] });
    // The retire event goes out on window; node has none.
    (globalThis as any).window = new EventTarget();
  });

  afterEach(() => {
    delete (globalThis as any).window;
    resetSeatRosterForTesting();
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

  it("does not request retirement after a failed termination", async () => {
    invokeMock.mockRejectedValueOnce(new Error("offline"));
    const params = { sessionId: "retire-failed", harness: "codex", folder: "C:/dev/Atlas-w2" };
    const { tree, api } = mount(params);
    const retire = vi.fn();
    window.addEventListener(RETIRE_SEAT_EVENT, retire);
    byTestId(tree, "mc-tab-close-retire-failed-trigger").props.onClick(noopEvent);
    byTestId(rerender(params, api), "mc-tab-close-retire-failed-retire").props.onClick(noopEvent);
    await vi.waitFor(() => expect(textContent(rerender(params, api))).toContain("offline"));
    expect(api.close).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
  });

  it("requests retirement once only after a slow termination succeeds", async () => {
    let resolve!: () => void;
    invokeMock.mockReturnValueOnce(new Promise<void>((done) => { resolve = done; }));
    const params = { sessionId: "retire-slow", harness: "codex", folder: "C:/dev/Atlas-w2" };
    const { tree, api } = mount(params);
    const retire = vi.fn();
    window.addEventListener(RETIRE_SEAT_EVENT, retire);
    byTestId(tree, "mc-tab-close-retire-slow-trigger").props.onClick(noopEvent);
    const action = byTestId(rerender(params, api), "mc-tab-close-retire-slow-retire");
    action.props.onClick(noopEvent);
    action.props.onClick(noopEvent);
    expect(api.close).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    resolve();
    await vi.waitFor(() => expect(retire).toHaveBeenCalledTimes(1));
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it.each(["claude", "codex", "grok", "antigravity", "opencode", "muse"])("uses a large colored %s mark", (harness) => {
    const { tree } = mount({ sessionId: "mark-test", harness, folder: "C:/dev/Atlas-w1" });
    const mark = findNode(tree, (node) => node.props?.className === "mc-tab-mark");
    expect(mark.props.size).toBe(28);
    expect(mark.props.colored).toBe(true);
    expect(mark.props.harness).toBe(harness);
  });

  it("passes the live tile model to its mark, including after a model change", () => {
    const params = { sessionId: "model-mark", harness: "opencode", model: "llama.cpp/qwen3.8-27b", folder: "C:/dev/Atlas-w1" };
    const { tree, api } = mount(params);
    expect(findNode(tree, (node) => node.props?.className === "mc-tab-mark").props.model).toBe(params.model);
    const updated = rerender({ ...params, model: "openrouter/nvidia/nemotron-3.5-lightning:free" }, api);
    expect(findNode(updated, (node) => node.props?.className === "mc-tab-mark").props.model)
      .toBe("openrouter/nvidia/nemotron-3.5-lightning:free");
  });

  it("on a seat tile is a two-item menu: Close keeps the worktree, Retire ends the tile then asks the rail to retire the seat", async () => {
    const params = { sessionId: "pty-1", harness: "claude", folder: "c:/dev/atlas-w1" };
    const { tree, api } = mount(params);

    // No plain close button; the ✕ is the menu's trigger, styled as the ✕ was.
    expect(findNode(tree, (n) => n.type === "button" && n.props?.title === "Close terminal")).toBeFalsy();
    const trigger = byTestId(tree, "mc-tab-close-pty-1-trigger");
    expect(trigger).toBeTruthy();
    expect(trigger.props.className).toBe("mc-tab-close");
    expect(textContent(trigger)).toBe("✕");
    expect(trigger.props.title).toBe("Close or retire this worker");
    expect(trigger.props["aria-haspopup"]).toBe("menu");
    expect(trigger.props["aria-label"]).toBe("Close or retire this worker");
    expect(byTestId(tree, "mc-tab-close-pty-1-menu")).toBeFalsy();

    trigger.props.onClick(noopEvent);
    const opened = rerender(params, api);
    const menu = byTestId(opened, "mc-tab-close-pty-1-menu");
    expect(menu.props.role).toBe("menu");
    const labelOf = (key: string) =>
      textContent(
        findNode(byTestId(opened, `mc-tab-close-pty-1-${key}`), (n) => n.props?.className === "mc-overflow-item-label"),
      );
    expect(labelOf("close")).toBe("Close — keeps the worktree");
    expect(labelOf("retire")).toBe("Retire worker — deletes the seat");
    expect(byTestId(opened, "mc-tab-close-pty-1-retire").props.className).toContain("danger");

    // Close: end the pty, close the panel, tell nobody to retire anything.
    const retireEvents: Array<{ folder?: string }> = [];
    window.addEventListener(RETIRE_SEAT_EVENT, (event) => {
      retireEvents.push((event as CustomEvent<{ folder?: string }>).detail);
    });
    byTestId(opened, "mc-tab-close-pty-1-close").props.onClick(noopEvent);
    await vi.waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith("pty_close", { id: "pty-1" });
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(retireEvents).toEqual([]);
    const closed = rerender(params, api);
    expect(byTestId(closed, "mc-tab-close-pty-1-menu")).toBeFalsy();

    // Retire: the same close, then the event the rail's confirmation listens for.
    invokeMock.mockClear();
    byTestId(closed, "mc-tab-close-pty-1-trigger").props.onClick(noopEvent);
    byTestId(rerender(params, api), "mc-tab-close-pty-1-retire").props.onClick(noopEvent);
    await vi.waitFor(() => expect(retireEvents).toHaveLength(1));
    expect(invokeMock).toHaveBeenCalledWith("pty_close", { id: "pty-1" });
    expect(api.close).toHaveBeenCalledTimes(2);
    expect(retireEvents).toEqual([{ folder: "c:/dev/atlas-w1" }]);
    // Nothing here deletes a seat: that is the rail's guarded confirm.
    expect(invokeMock).not.toHaveBeenCalledWith("remove_worker", expect.anything());
  });

  it("on a persistent seat tile, Close and Retire close the panel without ending the pty", async () => {
    const params = { sessionId: "pty-2", harness: "codex", folder: "C:\\dev\\Atlas-w2", persistent: true };
    const { tree, api } = mount(params);
    byTestId(tree, "mc-tab-close-pty-2-trigger").props.onClick(noopEvent);
    byTestId(rerender(params, api), "mc-tab-close-pty-2-retire").props.onClick(noopEvent);
    await vi.waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
    expect(invokeMock).not.toHaveBeenCalledWith("pty_close", expect.anything());
    expect(api.close).toHaveBeenCalledTimes(1);
  });

  it("on a tile outside every seat stays the plain ✕ button that closes the terminal", async () => {
    const params = { sessionId: "pty-3", harness: "claude", folder: "C:\\dev\\Atlas" };
    const { tree, api } = mount(params);
    expect(byTestId(tree, "mc-tab-close-pty-3-trigger")).toBeFalsy();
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

  it("mounts worker details in the header beside the badge", () => {
    const { tree } = mount({ sessionId: "details", harness: "codex", folder: "C:/other", model: "gpt-6" });
    const toggle = findNode(tree, (node) => node.type === WorkerDetailsToggle);
    expect(toggle).toBeTruthy();
    expect(toggle.props.sessionId).toBe("details");
    expect(toggle.props.params).toMatchObject({ harness: "codex", model: "gpt-6" });
    expect(findNode(tree, (node) => node.type === WorkerActivityBadge)).toBeTruthy();
  });
});
