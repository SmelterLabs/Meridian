import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewSettings } from "../../../../shared/contracts/review";
import type { ModelFleetSnapshot } from "../transport/modelFleet";
import { ReviewSection } from "./ReviewSettings";
import { closeSettings, getSettingsState, openSettings, settingsStoreForTests, showSettingsSection } from "./settingsStore";

const ROW_HEIGHT = 40;

class TestNode extends EventTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName: string;
  readonly ownerDocument: unknown;
  parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  attributes = new Map<string, string>();
  nodeValue = "";
  value = "";
  checked = false;
  disabled = false;
  selected = false;
  defaultSelected = false;
  style: Record<string, string> = {};

  constructor(ownerDocument: unknown, name: string, nodeType = 1) {
    super();
    this.ownerDocument = ownerDocument;
    this.nodeName = name;
    this.tagName = name;
    this.nodeType = nodeType;
  }

  get options(): TestNode[] {
    return this.children.filter((n) => n.tagName === "OPTION");
  }

  get firstChild(): TestNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): TestNode | null {
    if (!this.parentNode) return null;
    return this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) this.appendChild(Object.assign(new TestNode(this.ownerDocument, "#text", 3), { nodeValue: value }));
  }

  appendChild(child: TestNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: TestNode, ref: TestNode | null) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }

  removeChild(child: TestNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  /** Rows are laid out as a plain stack: each child 40px tall, one under the other. */
  getBoundingClientRect() {
    const index = this.parentNode ? this.parentNode.children.indexOf(this) : 0;
    return { top: index * ROW_HEIGHT, height: ROW_HEIGHT, bottom: (index + 1) * ROW_HEIGHT };
  }

  contains(node: TestNode | null): boolean {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }

  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  getAttribute(key: string) { return this.attributes.get(key) ?? null; }

  find(predicate: (node: TestNode) => boolean): TestNode | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
    return undefined;
  }
}

const SAMPLE_FLEET: ModelFleetSnapshot = {
  schema: "meridian-model-fleet/v1",
  refreshedAt: "2026-12-08T00:00:00Z",
  harnesses: {
    claude: {
      source: "static",
      error: null,
      models: [
        { id: "claude-opus-4-6", label: "Opus 4.6", efforts: ["high"] },
        { id: "claude-sonnet-4-6", label: "Sonnet 4.6", efforts: ["medium"] },
      ],
    },
    codex: {
      source: "live",
      error: null,
      models: [{ id: "gpt-5.4", label: "GPT-5.4", efforts: ["high"] }],
    },
    grok: { source: "live", error: null, models: [] },
    antigravity: {
      source: "live",
      error: null,
      models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: null }],
    },
    opencode: { source: "static", error: null, models: [] },
    muse: { source: "static", error: null, models: [] },
  },
  defaults: {
    claude: { model: "claude-opus-4-6", effort: "high" },
    codex: { model: "gpt-5.4", effort: "high" },
    grok: { model: "grok-4", effort: "high" },
    antigravity: { model: "gemini-2.5-pro", effort: "high" },
    opencode: { model: "glm-5", effort: "high" },
    muse: { model: "subscription-default", effort: "high" },
  },
  lastChanges: [],
};

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  settingsStoreForTests.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountReviewSection(opts: {
  initial: ReviewSettings;
  saveSettings?: (settings: ReviewSettings) => Promise<ReviewSettings>;
}) {
  const doc = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(doc, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(doc, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(doc, "#text", 3), { nodeValue: text }),
  });
  doc.body = new TestNode(doc, "BODY");
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {} }));
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  root = createRoot(container as unknown as HTMLElement);
  const loadSettings = vi.fn(async () => opts.initial);
  const saveSettings = opts.saveSettings ?? vi.fn(async (s: ReviewSettings) => s);
  const loadFleet = vi.fn(async () => SAMPLE_FLEET);

  await act(async () => {
    root!.render(
      <ReviewSection
        loadSettings={loadSettings}
        saveSettings={saveSettings}
        loadFleet={loadFleet}
      />,
    );
  });
  await act(async () => {});
  return { container, body: doc.body, loadSettings, saveSettings, loadFleet };
}

function reactProps(node: TestNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

const THREE = ["codex:gpt-5.4", "claude:claude-opus-4-6", "antigravity:gemini-2.5-pro"];

function settings(overrides: Partial<ReviewSettings> = {}): ReviewSettings {
  return { rankedModels: [...THREE], excludeAuthorProvider: true, verifyUiByDefault: true, instructions: "", ...overrides };
}

const byTestId = (root: TestNode, id: string) => root.find((n) => n.getAttribute("data-testid") === id);
const ladder = (root: TestNode) =>
  [0, 1, 2, 3].map((i) => byTestId(root, `review-ladder-row-${i}`)?.getAttribute("data-model-id")).filter(Boolean);

async function fire(node: TestNode, handler: string, event: Record<string, unknown> = {}) {
  await act(async () => {
    (reactProps(node)[handler] as (e: unknown) => void)({
      currentTarget: node, preventDefault() {}, stopPropagation() {}, ...event,
    });
  });
  await act(async () => {});
}

const pointer = (clientY: number) => ({ pointerId: 1, pointerType: "mouse", button: 0, clientY });

describe("ReviewSection", () => {
  it("explains the global scope, repository rules and project precedence", async () => {
    const { container } = await mountReviewSection({ initial: settings() });
    expect(container.textContent).toMatch(/apply globally.*REVIEW\.md and \.meridian\/review-rules\.md.*append.*override/);
    // The reviewer is not given AGENTS.md as review rules.
    expect(container.textContent).not.toContain("AGENTS.md");
  });

  it("has no arrow buttons and no Save button while nothing is unsaved", async () => {
    const { container } = await mountReviewSection({ initial: settings() });
    expect(byTestId(container, "review-move-up-1")).toBeUndefined();
    expect(byTestId(container, "review-move-down-0")).toBeUndefined();
    expect(byTestId(container, "review-save")).toBeUndefined();
    expect(byTestId(container, "review-drag-handle-0")?.getAttribute("aria-label")).toBe("Reorder Codex · GPT-5.4, position 1 of 3");
    expect(byTestId(container, "review-save-status")?.textContent).toBe("Changes save as you make them.");
  });

  it("drags a tile to a new place with the pointer and saves that order at once", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });

    // The third tile (rows are 40px each), dragged to above the middle of the first.
    const handle = byTestId(container, "review-drag-handle-2")!;
    await fire(handle, "onPointerDown", pointer(100));
    await fire(handle, "onPointerMove", pointer(10));

    const dragged = byTestId(container, "review-ladder-row-2")!;
    expect(dragged.getAttribute("data-dragging")).toBe("pointer");
    expect(dragged.style.transform).toBe("translateY(-90px)");
    // The two tiles it passed step down one row each to open its place.
    expect(byTestId(container, "review-ladder-row-0")!.style.transform).toBe("translateY(40px)");
    expect(byTestId(container, "review-ladder-row-1")!.style.transform).toBe("translateY(40px)");
    // Rank numbers already read as they would after the drop.
    const rankOf = (row: number) =>
      byTestId(container, `review-ladder-row-${row}`)!.find((n) => n.getAttribute("class") === "settings-review-rank")?.textContent;
    expect([rankOf(0), rankOf(1), rankOf(2)]).toEqual(["2", "3", "1"]);
    expect(byTestId(container, "review-ladder-row-0")!.getAttribute("data-drop-position")).toBe("before");
    expect(saveMock).not.toHaveBeenCalled();

    await fire(handle, "onPointerUp", pointer(10));

    expect(saveMock).toHaveBeenCalledExactlyOnceWith({
      rankedModels: ["antigravity:gemini-2.5-pro", "codex:gpt-5.4", "claude:claude-opus-4-6"],
      excludeAuthorProvider: true,
      verifyUiByDefault: true,
      uiVerifyMode: "visible",
      instructions: "",
    });
    expect(ladder(container)).toEqual(["antigravity:gemini-2.5-pro", "codex:gpt-5.4", "claude:claude-opus-4-6"]);
    expect(byTestId(container, "review-ladder-row-0")!.getAttribute("data-dragging")).toBeNull();
    expect(byTestId(container, "review-saved-notice")?.textContent).toBe("Saved");
    expect(byTestId(container, "review-ladder-announcer")?.textContent).toBe("Antigravity · Gemini 2.5 Pro moved to position 1 of 3.");
  });

  it("drags downwards, and a drag that ends where it began saves nothing", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });

    const first = byTestId(container, "review-drag-handle-0")!;
    await fire(first, "onPointerDown", pointer(20));
    await fire(first, "onPointerMove", pointer(26));
    await fire(first, "onPointerUp", pointer(26));
    expect(saveMock).not.toHaveBeenCalled();

    // Past the middle of the second tile, short of the middle of the third: lands second.
    await fire(first, "onPointerDown", pointer(20));
    await fire(first, "onPointerMove", pointer(75));
    expect(byTestId(container, "review-ladder-row-2")!.getAttribute("data-drop-position")).toBe("before");
    await fire(first, "onPointerUp", pointer(75));
    expect(saveMock.mock.calls[0]![0].rankedModels).toEqual(["claude:claude-opus-4-6", "codex:gpt-5.4", "antigravity:gemini-2.5-pro"]);

    // A pointer the browser takes away mid-drag (a touch turned into a scroll) moves nothing.
    const again = byTestId(container, "review-drag-handle-0")!;
    await fire(again, "onPointerDown", pointer(20));
    await fire(again, "onPointerMove", pointer(110));
    await fire(again, "onPointerCancel", pointer(110));
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(byTestId(container, "review-ladder-row-0")!.getAttribute("data-dragging")).toBeNull();

    // Capture lost with no pointer-up or cancel (the window lost focus mid-drag) also ends the drag,
    // and the next drag works.
    await fire(again, "onPointerDown", pointer(20));
    await fire(again, "onPointerMove", pointer(110));
    await fire(again, "onLostPointerCapture", pointer(110));
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(byTestId(container, "review-ladder-row-0")!.getAttribute("data-dragging")).toBeNull();
    expect(byTestId(container, "review-ladder-row-1")!.style.transform ?? "").toBe("");

    // The capture a browser releases after an ordinary drop does not undo or announce anything.
    await fire(again, "onPointerDown", pointer(20));
    await fire(again, "onPointerMove", pointer(75));
    await fire(again, "onPointerUp", pointer(75));
    await fire(again, "onLostPointerCapture", pointer(75));
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].rankedModels).toEqual(THREE);
    expect(byTestId(container, "review-ladder-announcer")?.textContent).toBe("Claude · Opus 4.6 moved to position 2 of 3.");
  });

  it("moves a tile with the keyboard, announces each step, and saves on the drop only", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });
    const announcer = () => byTestId(container, "review-ladder-announcer")?.textContent;

    // Space or Enter on the handle reaches it as a click with no pointer behind it.
    const handle = byTestId(container, "review-drag-handle-0")!;
    await fire(handle, "onClick", { detail: 0 });
    expect(handle.getAttribute("aria-pressed")).toBe("true");
    expect(announcer()).toBe("Picked up Codex · GPT-5.4, position 1 of 3. Use the arrow keys to move, Space to drop, Escape to cancel.");

    await fire(handle, "onKeyDown", { key: "ArrowDown" });
    expect(announcer()).toBe("Codex · GPT-5.4, position 2 of 3.");
    await fire(handle, "onKeyDown", { key: "ArrowDown" });
    await fire(handle, "onKeyDown", { key: "ArrowDown" });
    expect(announcer()).toBe("Codex · GPT-5.4, position 3 of 3.");
    expect(byTestId(container, "review-ladder-row-2")!.getAttribute("data-drop-position")).toBe("after");
    // The held tile shows at its new place and the two it passed move up, before anything is saved.
    expect(byTestId(container, "review-ladder-row-0")!.style.transform).toBe("translateY(80px)");
    expect(byTestId(container, "review-ladder-row-1")!.style.transform).toBe("translateY(-40px)");
    expect(byTestId(container, "review-ladder-row-2")!.style.transform).toBe("translateY(-40px)");
    expect(saveMock).not.toHaveBeenCalled();

    await fire(handle, "onClick", { detail: 0 });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]![0].rankedModels).toEqual(["claude:claude-opus-4-6", "antigravity:gemini-2.5-pro", "codex:gpt-5.4"]);
    expect(announcer()).toBe("Codex · GPT-5.4 moved to position 3 of 3.");
    expect(ladder(container)).toEqual(["claude:claude-opus-4-6", "antigravity:gemini-2.5-pro", "codex:gpt-5.4"]);
  });

  it("cancels a keyboard move on Escape or on leaving the handle, and a mouse click picks nothing up", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });
    const handle = byTestId(container, "review-drag-handle-1")!;

    await fire(handle, "onClick", { detail: 1 });
    expect(handle.getAttribute("aria-pressed")).toBe("false");

    await fire(handle, "onClick", { detail: 0 });
    await fire(handle, "onKeyDown", { key: "ArrowUp" });
    // Escape is taken at the window, ahead of the Settings dialog, so it cancels the move and closes nothing.
    const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    await act(async () => { window.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(handle.getAttribute("aria-pressed")).toBe("false");
    expect(byTestId(container, "review-ladder-announcer")?.textContent).toBe("Move cancelled. Claude · Opus 4.6 stays at position 2 of 3.");

    await fire(handle, "onClick", { detail: 0 });
    await fire(handle, "onKeyDown", { key: "Home" });
    await fire(handle, "onBlur");
    expect(handle.getAttribute("aria-pressed")).toBe("false");

    expect(saveMock).not.toHaveBeenCalled();
    expect(ladder(container)).toEqual(THREE);
  });

  it("saves a switch, the browser mode, an added and a removed model as each changes", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({
      initial: settings({ rankedModels: ["codex:gpt-5.4"] }),
      saveSettings: saveMock,
    });
    const visibleBtn = byTestId(container, "review-ui-verify-mode-visible")!;
    const headlessBtn = byTestId(container, "review-ui-verify-mode-headless")!;
    expect(visibleBtn.getAttribute("aria-pressed")).toBe("true");

    await fire(byTestId(container, "review-verify-ui")!, "onChange", { currentTarget: { checked: false } });
    expect(saveMock).toHaveBeenLastCalledWith({
      rankedModels: ["codex:gpt-5.4"], excludeAuthorProvider: true, verifyUiByDefault: false, uiVerifyMode: "visible", instructions: "",
    });

    await fire(headlessBtn, "onClick");
    expect(headlessBtn.getAttribute("aria-pressed")).toBe("true");
    expect(saveMock.mock.calls[1]![0].uiVerifyMode).toBe("headless");
    await fire(headlessBtn, "onClick");
    expect(saveMock).toHaveBeenCalledTimes(2);

    await fire(byTestId(container, "review-add-button")!, "onClick");
    expect(saveMock.mock.calls[2]![0].rankedModels).toEqual(["codex:gpt-5.4", "claude:claude-opus-4-6"]);

    await fire(byTestId(container, "review-remove-0")!, "onClick");
    expect(saveMock.mock.calls[3]![0].rankedModels).toEqual(["claude:claude-opus-4-6"]);
    await fire(byTestId(container, "review-remove-0")!, "onClick");
    expect(saveMock.mock.calls[4]![0].rankedModels).toEqual([]);
    expect(byTestId(container, "review-ladder-empty")).toBeTruthy();
    expect(byTestId(container, "review-saved-notice")).toBeTruthy();
  });

  it("puts the previous value back and says so when a save is refused", async () => {
    const saveMock = vi.fn(async (_next: ReviewSettings): Promise<ReviewSettings> => {
      throw new Error("The settings file could not be written.");
    });
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });

    const handle = byTestId(container, "review-drag-handle-0")!;
    await fire(handle, "onPointerDown", pointer(20));
    await fire(handle, "onPointerMove", pointer(119));
    await fire(handle, "onPointerUp", pointer(119));

    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(ladder(container)).toEqual(THREE);
    expect(byTestId(container, "review-save-error")?.textContent).toBe(
      "Could not save: The settings file could not be written. Your change was undone.",
    );
    expect(byTestId(container, "review-saved-notice")).toBeUndefined();

    const toggle = byTestId(container, "review-exclude-author-provider")!;
    await fire(toggle, "onChange", { currentTarget: { checked: false } });
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(reactProps(toggle).checked).toBe(true);
  });

  it("ends a drag cleanly when a refused save takes the held tile out of the list", async () => {
    let refuse: (() => void) | null = null;
    const saveMock = vi.fn((next: ReviewSettings) => new Promise<ReviewSettings>((done, fail) => {
      if (refuse) done(next);
      else refuse = () => fail(new Error("Bridge offline."));
    }));
    const { container } = await mountReviewSection({
      initial: settings({ rankedModels: THREE.slice(0, 2) }),
      saveSettings: saveMock,
    });

    // The added tile shows at once, while its save is still on the way; it is picked up and dragged to the top.
    await fire(byTestId(container, "review-add-button")!, "onClick");
    expect(ladder(container)).toHaveLength(3);
    const handle = byTestId(container, "review-drag-handle-2")!;
    await fire(handle, "onPointerDown", pointer(100));
    await fire(handle, "onPointerMove", pointer(10));
    expect(byTestId(container, "review-ladder-row-0")!.style.transform).toBe("translateY(40px)");

    await act(async () => refuse!());
    await act(async () => {});

    // The tile is gone, and nothing it left behind is still shifted, marked or held.
    expect(ladder(container)).toEqual(THREE.slice(0, 2));
    for (const row of [0, 1]) {
      const tile = byTestId(container, `review-ladder-row-${row}`)!;
      expect(tile.style.transform ?? "").toBe("");
      expect(tile.getAttribute("data-drop-position")).toBeNull();
    }
    expect(byTestId(container, "review-ladder-list")!.getAttribute("class")).toBe("settings-review-list");
    expect(byTestId(container, "review-ladder-announcer")?.textContent).toBe("Move cancelled. That item is no longer in the list.");

    // The next drag is not blocked by the one that was cut short.
    const first = byTestId(container, "review-drag-handle-0")!;
    await fire(first, "onPointerDown", pointer(20));
    await fire(first, "onPointerMove", pointer(75));
    await fire(first, "onPointerUp", pointer(75));
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0].rankedModels).toEqual([THREE[1], THREE[0]]);
  });

  it("sends changes one at a time, in the order they were made", async () => {
    const release: Array<() => void> = [];
    const saveMock = vi.fn((next: ReviewSettings) => new Promise<ReviewSettings>((done) => release.push(() => done(next))));
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });

    await fire(byTestId(container, "review-verify-ui")!, "onChange", { currentTarget: { checked: false } });
    await fire(byTestId(container, "review-remove-2")!, "onClick");
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(byTestId(container, "review-save-status")?.textContent).toBe("Saving…");

    await act(async () => release[0]!());
    await act(async () => {});
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(saveMock.mock.calls[1]![0]).toMatchObject({ verifyUiByDefault: false, rankedModels: THREE.slice(0, 2) });
    await act(async () => release[1]!());
    await act(async () => {});
    expect(byTestId(container, "review-saved-notice")).toBeTruthy();
    expect(ladder(container)).toEqual(THREE.slice(0, 2));
  });

  it("keeps typed instructions behind a pinned Save and Discard bar", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({ initial: settings({ instructions: "Old rule." }), saveSettings: saveMock });
    const textarea = byTestId(container, "review-instructions")!;
    const bar = byTestId(container, "review-save-bar")!;
    expect(bar.getAttribute("data-state")).toBe("idle");

    await fire(textarea, "onChange", { currentTarget: { value: "Check error states." } });
    expect(saveMock).not.toHaveBeenCalled();
    expect(bar.getAttribute("data-state")).toBe("unsaved");
    expect(byTestId(container, "review-unsaved-notice")?.textContent).toBe("Unsaved changes to the review instructions.");

    // A change that saves at once does not take the half-written text with it.
    await fire(byTestId(container, "review-verify-ui")!, "onChange", { currentTarget: { checked: false } });
    expect(saveMock.mock.calls[0]![0]).toMatchObject({ verifyUiByDefault: false, instructions: "Old rule." });
    expect(reactProps(textarea).value).toBe("Check error states.");
    expect(byTestId(container, "review-unsaved-notice")).toBeTruthy();

    await fire(byTestId(container, "review-discard")!, "onClick");
    expect(reactProps(textarea).value).toBe("Old rule.");
    expect(byTestId(container, "review-save")).toBeUndefined();

    await fire(textarea, "onChange", { currentTarget: { value: "Check error states." } });
    await fire(byTestId(container, "review-save")!, "onClick");
    expect(saveMock.mock.calls[1]![0]).toMatchObject({ verifyUiByDefault: false, instructions: "Check error states." });
    expect(byTestId(container, "review-save")).toBeUndefined();
    expect(byTestId(container, "review-saved-notice")).toBeTruthy();
  });

  it("keeps the typed instructions when their save is refused", async () => {
    const saveMock = vi.fn(async (_next: ReviewSettings): Promise<ReviewSettings> => { throw new Error("Bridge offline."); });
    const { container } = await mountReviewSection({ initial: settings(), saveSettings: saveMock });
    const textarea = byTestId(container, "review-instructions")!;

    await fire(textarea, "onChange", { currentTarget: { value: "Check error states." } });
    await fire(byTestId(container, "review-save")!, "onClick");

    expect(reactProps(textarea).value).toBe("Check error states.");
    expect(byTestId(container, "review-save")).toBeTruthy();
    expect(byTestId(container, "review-save-error")?.textContent).toBe(
      "Could not save: Bridge offline. Your instructions are still here, unsaved.",
    );
  });

  it("asks before Settings closes or changes section with unsaved instructions", async () => {
    const { container, body } = await mountReviewSection({ initial: settings() });
    await act(async () => openSettings("review"));

    // Nothing unsaved: leaving is not held.
    await act(async () => showSettingsSection("appearance"));
    expect(getSettingsState().section).toBe("appearance");
    await act(async () => showSettingsSection("review"));

    const textarea = byTestId(container, "review-instructions")!;
    await fire(textarea, "onChange", { currentTarget: { value: "Half a thought" } });

    await act(async () => closeSettings());
    expect(getSettingsState()).toEqual({ open: true, section: "review" });
    expect(body.textContent).toContain("Leave without saving the review instructions?");

    const button = (label: string) => body.find((n) => n.tagName === "BUTTON" && n.textContent === label)!;
    await fire(button("Keep editing"), "onClick");
    expect(getSettingsState().open).toBe(true);
    expect(reactProps(textarea).value).toBe("Half a thought");

    await act(async () => showSettingsSection("appearance"));
    expect(getSettingsState().section).toBe("review");
    await fire(button("Discard changes"), "onClick");
    expect(getSettingsState()).toEqual({ open: true, section: "appearance" });
    expect(reactProps(textarea).value).toBe("");
  });

  it("displays human-readable names for raw fleet and unavailable ranked model IDs without duplicating provider prefixes", async () => {
    const { container } = await mountReviewSection({
      initial: {
        rankedModels: [
          "claude:claude-opus-5-5",
          "antigravity:gemini-4-neon-medium",
          "grok:grok-4.7",
          "codex:gpt-5.6-terra-900k",
        ],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        instructions: "",
      },
    });

    const row0 = container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-0");
    const row1 = container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-1");
    const row2 = container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-2");
    const row3 = container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-3");
    expect(row0?.textContent).toContain("Claude · Opus 5.5");
    expect(row0?.textContent).not.toContain("claude-opus-5-5");
    expect(row1?.textContent).toContain("Antigravity · Gemini 4 Neon (Medium)");
    expect(row1?.textContent).not.toContain("gemini-4-neon-medium");
    expect(row2?.textContent).toContain("Grok 4.7");
    expect(row2?.textContent).not.toContain("Grok · Grok");
    expect(row3?.textContent).toContain("Codex · GPT-5.6 Terra · 900K");
    expect(row3?.textContent).not.toContain("GPT-5.6 Sol");
  });
});
