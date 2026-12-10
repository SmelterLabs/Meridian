import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewSettings } from "../../../../shared/contracts/review";
import type { ModelFleetSnapshot } from "../transport/modelFleet";
import { ReviewSection } from "./ReviewSettings";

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
  return { container, loadSettings, saveSettings, loadFleet };
}

function reactProps(node: TestNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

describe("ReviewSection", () => {
  it("loads settings, adds and reorders models, toggles switches, and saves with unsaved-changes notice", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({
      initial: {
        rankedModels: ["codex:gpt-5.4"],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        instructions: "",
      },
      saveSettings: saveMock,
    });

    expect(container.textContent).toContain("Codex · GPT-5.4");
    expect(container.find((n) => n.getAttribute("data-testid") === "review-unsaved-notice")).toBeUndefined();

    // Add the first unranked model (Claude · Opus 4.6)
    const addBtn = container.find((n) => n.getAttribute("data-testid") === "review-add-button")!;
    await act(async () => {
      (reactProps(addBtn).onClick as () => void)();
    });

    expect(container.find((n) => n.getAttribute("data-testid") === "review-unsaved-notice")).toBeTruthy();
    expect(container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-0")?.getAttribute("data-model-id")).toBe("codex:gpt-5.4");
    expect(container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-1")?.getAttribute("data-model-id")).toBe("claude:claude-opus-4-6");

    // Move row 1 up to row 0
    const moveUpBtn = container.find((n) => n.getAttribute("data-testid") === "review-move-up-1")!;
    await act(async () => {
      (reactProps(moveUpBtn).onClick as () => void)();
    });

    expect(container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-0")?.getAttribute("data-model-id")).toBe("claude:claude-opus-4-6");
    expect(container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-1")?.getAttribute("data-model-id")).toBe("codex:gpt-5.4");

    // Toggle verify UI off and add custom instructions
    const verifySwitch = container.find((n) => n.getAttribute("data-testid") === "review-verify-ui")!;
    await act(async () => {
      (reactProps(verifySwitch).onChange as (e: { currentTarget: { checked: boolean } }) => void)({
        currentTarget: { checked: false },
      });
    });

    const textarea = container.find((n) => n.getAttribute("data-testid") === "review-instructions")!;
    await act(async () => {
      (reactProps(textarea).onChange as (e: { currentTarget: { value: string } }) => void)({
        currentTarget: { value: "Check error states." },
      });
    });

    // Save
    const saveBtn = container.find((n) => n.getAttribute("data-testid") === "review-save")!;
    await act(async () => {
      (reactProps(saveBtn).onClick as () => void)();
    });
    await act(async () => {});

    expect(saveMock).toHaveBeenCalledExactlyOnceWith({
      rankedModels: ["claude:claude-opus-4-6", "codex:gpt-5.4"],
      excludeAuthorProvider: true,
      verifyUiByDefault: false,
      uiVerifyMode: "visible",
      instructions: "Check error states.",
    });
    expect(container.find((n) => n.getAttribute("data-testid") === "review-unsaved-notice")).toBeUndefined();
    expect(container.textContent).toContain("Saved review settings.");
  });

  it("defaults Live UI browser mode to Visible, toggles to Headless, and persists uiVerifyMode", async () => {
    const saveMock = vi.fn(async (next: ReviewSettings) => next);
    const { container } = await mountReviewSection({
      initial: {
        rankedModels: ["codex:gpt-5.4"],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        instructions: "",
      },
      saveSettings: saveMock,
    });

    const headlessBtn = container.find((n) => n.getAttribute("data-testid") === "review-ui-verify-mode-headless")!;
    const visibleBtn = container.find((n) => n.getAttribute("data-testid") === "review-ui-verify-mode-visible")!;
    expect(visibleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(headlessBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      (reactProps(headlessBtn).onClick as () => void)();
    });

    expect(headlessBtn.getAttribute("aria-pressed")).toBe("true");
    expect(visibleBtn.getAttribute("aria-pressed")).toBe("false");
    expect(container.find((n) => n.getAttribute("data-testid") === "review-unsaved-notice")).toBeTruthy();

    const saveBtn = container.find((n) => n.getAttribute("data-testid") === "review-save")!;
    await act(async () => {
      (reactProps(saveBtn).onClick as () => void)();
    });
    await act(async () => {});

    expect(saveMock).toHaveBeenCalledExactlyOnceWith({
      rankedModels: ["codex:gpt-5.4"],
      excludeAuthorProvider: true,
      verifyUiByDefault: true,
      uiVerifyMode: "headless",
      instructions: "",
    });
  });

  it("removes a model and supports discarding unsaved changes", async () => {
    const { container } = await mountReviewSection({
      initial: {
        rankedModels: ["codex:gpt-5.4"],
        excludeAuthorProvider: true,
        verifyUiByDefault: true,
        instructions: "",
      },
    });

    const removeBtn = container.find((n) => n.getAttribute("data-testid") === "review-remove-0")!;
    await act(async () => {
      (reactProps(removeBtn).onClick as () => void)();
    });

    expect(container.find((n) => n.getAttribute("data-testid") === "review-ladder-empty")).toBeTruthy();
    expect(container.find((n) => n.getAttribute("data-testid") === "review-unsaved-notice")).toBeTruthy();

    const discardBtn = container.find((n) => n.getAttribute("data-testid") === "review-discard")!;
    await act(async () => {
      (reactProps(discardBtn).onClick as () => void)();
    });

    expect(container.find((n) => n.getAttribute("data-testid") === "review-ladder-row-0")?.getAttribute("data-model-id")).toBe("codex:gpt-5.4");
    expect(container.find((n) => n.getAttribute("data-testid") === "review-unsaved-notice")).toBeUndefined();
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
