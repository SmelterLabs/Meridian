import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectChatContextUsage } from "../../../../shared/contracts/project-chat";
import { ContextRing, type ContextRingClearing } from "./ContextRing";
import { TestDocument, TestNode, findOne, findOptional, installTestDom } from "./testDom";

const models = [
  { id: "claude:claude-opus-5-5", label: "Claude · claude-opus-5-5", efforts: ["low", "medium", "high"] },
  { id: "muse:subscription-default", label: "Muse" },
];
const reading = (patch: Partial<ProjectChatContextUsage> = {}): ProjectChatContextUsage => ({
  used: 76_800, window: 200_000, basis: "request", input: 800, cacheRead: 70_000, cacheWrite: 6_000,
  model: "claude:claude-opus-5-5", at: "2026-01-01T00:00:00.000Z", ...patch,
});

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const byTestId = (id: string) => (node: TestNode) => node.getAttribute("data-testid") === id;
const ring = () => findOne(container, byTestId("context-ring"));
/** The popover is rendered on the body, outside the composer, so no pane can clip it. */
const panel = () => findOptional(doc.body, byTestId("context-ring-panel"));
const arc = () => findOne(ring(), (node) => node.getAttribute("class") === "context-ring-arc");

function mount(
  context: ProjectChatContextUsage | null | undefined,
  props: { model?: string; running?: boolean; clearing?: ContextRingClearing } = {},
) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(
    <ContextRing context={context} model={props.model ?? "claude:claude-opus-5-5"} models={models} running={props.running} clearing={props.clearing} />,
  ));
}

function fire(target: EventTarget, type: string, init: Record<string, unknown> = {}) {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), init);
  act(() => { target.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

it("draws the share in use, coloured by level, and names itself with the figures", () => {
  mount(reading());
  expect(ring().getAttribute("data-level")).toBe("ok");
  expect(ring().getAttribute("data-percent")).toBe("38");
  expect(arc().getAttribute("stroke-dasharray")).toBe("38 100");
  expect(ring().getAttribute("aria-label")).toBe("Context window: 38% used, 76.8k of 200k tokens, 123k remaining, Opus 5.5");

  mount(reading({ used: 110_000 }));
  expect(ring().getAttribute("data-level")).toBe("warn");
  mount(reading({ used: 170_000 }));
  expect(ring().getAttribute("data-level")).toBe("danger");
  expect(arc().getAttribute("stroke-dasharray")).toBe("85 100");
});

it("is an empty grey ring that says why when nothing has been reported, never 0%", () => {
  mount(null);
  expect(ring().getAttribute("data-level")).toBe("unknown");
  expect(ring().getAttribute("data-percent")).toBe("");
  expect(arc().getAttribute("stroke-dasharray")).toBe("0 100");
  expect(ring().getAttribute("aria-label")).toContain("usage is not available yet");
  expect(ring().getAttribute("aria-label")).toContain("Shown once Claude reports");
});

it("says a CLI that reports nothing does not report it", () => {
  mount(null, { model: "othercli:model-x" });
  fire(ring(), "click");
  expect(panel()!.textContent).toContain("Usage is not reported");
  expect(panel()!.textContent).toContain("does not report context usage");
});

it("shows the tokens without a share when the window is unknown", () => {
  mount(reading({ window: null }));
  expect(ring().getAttribute("data-level")).toBe("unknown");
  expect(arc().getAttribute("stroke-dasharray")).toBe("0 100");
  fire(ring(), "click");
  expect(panel()!.textContent).toContain("Window size is not known");
  expect(panel()!.textContent).toContain("76.8k tokens");
});

it("has no popover until asked, then pins it open on a click with the detail", () => {
  mount(reading(), { running: true });
  expect(panel()).toBeUndefined();
  expect(ring().getAttribute("aria-expanded")).toBe("false");

  fire(ring(), "click");
  const shown = panel()!;
  expect(ring().getAttribute("aria-expanded")).toBe("true");
  expect(ring().getAttribute("aria-controls")).toBe(shown.getAttribute("id"));
  expect(shown.getAttribute("data-pinned")).toBe("true");
  expect(shown.getAttribute("data-level")).toBe("ok");
  expect(findOne(shown, byTestId("context-ring-headline")).textContent).toBe("38% used");
  expect(shown.textContent).toContain("In context76.8k of 200k tokens");
  expect(shown.textContent).toContain("Remaining123k tokens");
  expect(shown.textContent).toContain("Window ofOpus 5.5");
  expect(shown.textContent).toContain("new input 800 · cache read 70,000 · cache write 6,000");
  expect(shown.textContent).toContain("Updating during this reply.");
  // The exact figures sit behind the shortened ones.
  expect(findOne(shown, (node) => node.tagName === "DD").getAttribute("title")).toBe("76,800 of 200,000 tokens");
});

it("offers Clear chat beside the figures in a Project Chat, and closes for the question it asks", () => {
  const onClear = vi.fn();
  mount(reading({ used: 166_000 }), { clearing: { kind: "project", onClear, disabled: false } });
  fire(ring(), "click");
  const button = findOne(panel()!, byTestId("context-ring-clear"));
  expect(button.textContent).toBe("Clear chat");
  expect(button.hasAttribute("disabled")).toBe(false);
  // Beside the number: the two share one row.
  expect(button.parentNode).toBe(findOne(panel()!, byTestId("context-ring-headline")).parentNode);
  expect(findOptional(panel()!, byTestId("context-ring-clear-when"))).toBeUndefined();
  expect(findOptional(panel()!, byTestId("context-ring-task-note"))).toBeUndefined();
  // A press inside the pinned detail does not close it before the click lands.
  fire(button, "pointerdown");
  expect(panel()).toBeDefined();
  fire(button, "click");
  expect(onClear).toHaveBeenCalledTimes(1);
  expect(panel()).toBeUndefined();
});

it("says when Clear chat comes back while a reply runs, on the detail itself", () => {
  const onClear = vi.fn();
  mount(reading(), { running: true, clearing: { kind: "project", onClear, disabled: true, when: "after this reply" } });
  fire(ring(), "click");
  expect(findOne(panel()!, byTestId("context-ring-clear")).hasAttribute("disabled")).toBe(true);
  expect(findOne(panel()!, byTestId("context-ring-clear-when")).textContent).toBe("Clear chat is available after this reply.");
});

it("has no Clear chat in a task: one line says how a task gets a fresh session", () => {
  mount(reading({ used: 166_000 }), { clearing: { kind: "task" } });
  fire(ring(), "click");
  expect(findOptional(panel()!, byTestId("context-ring-clear"))).toBeUndefined();
  expect(findOne(panel()!, byTestId("context-ring-task-note")).textContent)
    .toBe("A task keeps one conversation. For a fresh session, change its model.");
  // Without the prop (a caller that offers nothing) the detail is the figures alone.
  mount(reading({ used: 166_000 }));
  expect(findOptional(panel()!, byTestId("context-ring-task-note"))).toBeUndefined();
});

it("closes a pinned popover on a second click, on Escape and on a press outside", () => {
  mount(reading());
  fire(ring(), "click");
  fire(ring(), "click");
  expect(panel()).toBeUndefined();

  fire(ring(), "click");
  const escape = fire(window, "keydown", { key: "Escape" });
  expect(panel()).toBeUndefined();
  // The key is the popover's: it must not also stop the running turn.
  expect(escape.defaultPrevented).toBe(true);

  fire(ring(), "click");
  fire(panel()!, "pointerdown");
  expect(panel()).toBeDefined();
  fire(container, "pointerdown");
  expect(panel()).toBeUndefined();
});

it("shows on keyboard focus for as long as the focus stays, without pinning", () => {
  mount(reading());
  fire(ring(), "focusin");
  expect(panel()!.getAttribute("data-pinned")).toBe("false");
  expect(ring().getAttribute("aria-expanded")).toBe("false");
  // A passing popover steps aside on Escape and leaves the key to whatever else wants it.
  const escape = fire(window, "keydown", { key: "Escape" });
  expect(panel()).toBeUndefined();
  expect(escape.defaultPrevented).toBe(false);

  fire(ring(), "focusout");
  fire(ring(), "focusin");
  expect(panel()).toBeDefined();
  fire(ring(), "focusout");
  expect(panel()).toBeUndefined();
});

it("follows a new reading while it is open", () => {
  mount(reading());
  fire(ring(), "click");
  mount(reading({ used: 164_000 }));
  expect(findOne(panel()!, byTestId("context-ring-headline")).textContent).toBe("82% used");
  expect(panel()!.getAttribute("data-level")).toBe("danger");
});
