/**
 * Shared setup for the McRail test files (McRail.<subject>.test.tsx): the
 * transport, profiles, accounts, AttentionSummary and React hook mocks, the
 * recorded hook state, and the tree helpers. Import it FIRST in a test file,
 * before anything that loads McRail, so the mocks are registered in time.
 * The .fixture name keeps it test code (vitest does not run it; pnpm tidy
 * does not count it as an orphan module).
 */
import { vi } from "vitest";
import type { ReactNode } from "react";

export const invokeMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../transport", () => ({
  getTransport: () => ({
    call: (...args: unknown[]) => invokeMock(...args),
  }),
}));

vi.mock("../transport/profiles", () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
}));

vi.mock("../transport/accounts", () => ({
  loadAccountOptions: vi.fn(async () => []),
}));

// Capture the props the rail feeds the attention summary; the summary's own
// rendering is covered by AttentionSummary.test.tsx. Props are read from the
// rendered element tree (this harness never invokes function components).
vi.mock("./AttentionSummary", () => ({
  AttentionSummary: (props: any) => ({ type: "AttentionSummaryMock", props }),
}));

export let stateCursor = 0;
export let states: unknown[] = [];
export let refCursor = 0;
export let refs: unknown[] = [];
// Effects are recorded, never run, so a render stays a pure function of props
// and state; `runEffects` mounts the latest render on demand.
export let effects: Array<() => void | (() => void)> = [];

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useEffect: (effect: () => void | (() => void)) => {
      effects.push(effect);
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
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useRef: (initial: unknown) => {
      const idx = refCursor++;
      if (refs.length <= idx) refs[idx] = { current: initial };
      return refs[idx];
    },
  };
});

import { McRail } from "./McRail";
import { resetPendingOrdersForTesting, WorkerEligibility } from "./WorkerEligibility";
import { getCachedSeatRoster } from "./seatPresentation";

export function resetHooks() {
  stateCursor = 0;
  states = [];
  refCursor = 0;
  refs = [];
  effects = [];
  resetPendingOrdersForTesting();
}

export function walk(node: ReactNode, visit: (node: any) => void, throughPortals = true) {
  if (node == null || typeof node === "boolean") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit, throughPortals));
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  walk((node as any).props?.children, visit, throughPortals);
  // React portals (createPortal) stash their children outside props — descend
  // into them so a portaled menu stays findable by the same helpers.
  // throughPortals=false models the real DOM instead: portaled content is NOT
  // a descendant of the row whose tree holds the portal object.
  if (!throughPortals) return;
  const maybePortal = node as any;
  if (maybePortal && maybePortal.containerInfo && "children" in maybePortal) {
    walk(maybePortal.children, visit, throughPortals);
  }
}

export function textOf(node: any): string {
  const children = node.props?.children;
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map((child) => (typeof child === "string" ? child : "")).join("");
  return "";
}

export function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (!node || typeof node !== "object") return "";
  const children = (node as any).props?.children;
  if (Array.isArray(children)) return children.map(textContent).join("");
  return textContent(children);
}

/**
 * Render the rail's Worker eligibility list in place: the tests read its rows
 * from the tree, and this harness never runs child components. Its hooks take
 * the slots after the rail's. Other child components stay elements.
 */
function renderEligibility(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(renderEligibility);
  if (!node || typeof node !== "object" || !("props" in node)) return node;
  const element = node as any;
  if (element.type === WorkerEligibility) return renderEligibility(WorkerEligibility(element.props));
  if (element.props?.children === undefined) return node;
  return { ...element, props: { ...element.props, children: renderEligibility(element.props.children) } };
}

export function renderRail(overrides: Partial<Parameters<typeof McRail>[0]> = {}) {
  resetHooks();
  return rerenderRail(overrides);
}

export function rerenderRail(overrides: Partial<Parameters<typeof McRail>[0]> = {}) {
  stateCursor = 0;
  effects = [];
  return renderEligibility(McRail({
    rows: [],
    activeId: null,
    onFocus: vi.fn(),
    onClose: vi.fn(),
    onTidy: vi.fn(),
    onSpawnAll: vi.fn(),
    ...overrides,
  }));
}

/**
 * Render the full Worker eligibility list (the settings window's, with its
 * drag, Role menu and standby switch) through the same hook harness, from the
 * rail-style props these tests already use: `fleetProject` is the project, and
 * the accounts are the ones the rail would hand it.
 */
export function renderList(overrides: Partial<Parameters<typeof McRail>[0]> = {}) {
  resetHooks();
  return rerenderList(overrides);
}

export function rerenderList(overrides: Partial<Parameters<typeof McRail>[0]> = {}) {
  stateCursor = 0;
  effects = [];
  return WorkerEligibility({
    project: overrides.fleetProject!,
    rows: overrides.rows ?? [],
    profiles: overrides.profiles ?? [],
    accounts: [...(getCachedSeatRoster().accounts ?? [])],
    onSeatEligibilityChange: overrides.onSeatEligibilityChange ?? vi.fn(),
    ...(overrides.onOpenWorker ? { onOpenWorker: overrides.onOpenWorker } : {}),
  });
}

/**
 * Mount the latest render: run every effect it queued, in order, and hand back
 * the matching unmount (its cleanups, in order).
 */
export function runEffects(): () => void {
  const cleanups = effects
    .map((effect) => effect())
    .filter((cleanup): cleanup is () => void => typeof cleanup === "function");
  return () => cleanups.forEach((cleanup) => cleanup());
}

export function findNode(tree: ReactNode, predicate: (node: any) => boolean) {
  let match: any;
  walk(tree, (node) => {
    if (!match && predicate(node)) match = node;
  });
  return match;
}

export function findNodes(tree: ReactNode, predicate: (node: any) => boolean) {
  const matches: any[] = [];
  walk(tree, (node) => {
    if (predicate(node)) matches.push(node);
  });
  return matches;
}

export function railChildren(tree: ReactNode): any[] {
  const rail = findNode(tree, (node) => node.props?.className === "mc-rail");
  const raw = rail?.props?.children;
  const list = Array.isArray(raw) ? raw : [raw];
  return list.flat(Infinity).filter(Boolean);
}

// Four registered seats whose ids double as their labels, so the row names read
// Claude / Codex / Grok / Antigravity and drag payloads are the seat ids.
export const fleetProject = {
  name: "Atlas",
  folder: "C:\\dev\\Atlas",
  createdAt: "",
  lastActiveAt: "",
  workers: [
    { id: "claude", harness: "claude", folder: "C:\\dev\\Atlas-claude", label: "Claude" },
    { id: "codex", harness: "codex", folder: "C:\\dev\\Atlas-codex", label: "Codex" },
    { id: "grok", harness: "grok", folder: "C:\\dev\\Atlas-grok", label: "Grok" },
    {
      id: "antigravity",
      harness: "antigravity",
      folder: "C:\\dev\\Atlas-antigravity",
      label: "Antigravity",
    },
  ],
  seat_eligibility: [
    { id: "claude", standby: false },
    { id: "codex", standby: false },
    { id: "grok", standby: true },
    { id: "antigravity", standby: false },
  ],
} as any;

/** The per-seat persist payload for an ordered id list plus the standby set. */
export function seatList(
  order: string[],
  standby: string[],
  reviewers: Record<string, "primary" | "backup"> = {},
) {
  return order.map((id) => ({
    id,
    standby: standby.includes(id),
    reviewer: reviewers[id] ?? null,
  }));
}
