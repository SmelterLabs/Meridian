import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitHubStatus } from "../../../../shared/contracts/github";
import { GitHubSection } from "./GitHubSettings";

class TestNode extends EventTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName: string;
  readonly ownerDocument: unknown;
  parentNode: TestNode | null = null;
  childNodes: TestNode[] = [];
  attributes = new Map<string, string>();
  nodeValue = "";

  constructor(ownerDocument: unknown, name: string, nodeType = 1) {
    super();
    this.ownerDocument = ownerDocument;
    this.nodeName = name;
    this.tagName = name;
    this.nodeType = nodeType;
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

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountSection(loadStatus: (signal?: AbortSignal) => Promise<GitHubStatus>) {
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
  await act(async () => {
    root!.render(<GitHubSection loadStatus={loadStatus} />);
  });
  await act(async () => {});
  return container;
}

function reactProps(node: TestNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

describe("GitHubSection", () => {
  it("shows Connected as @username via GitHub CLI and rescans on button click", async () => {
    const loadStatus = vi
      .fn<(signal?: AbortSignal) => Promise<GitHubStatus>>()
      .mockResolvedValueOnce({ installed: true, authenticated: true, username: "octocat", host: "github.com" })
      .mockResolvedValueOnce({ installed: true, authenticated: true, username: "octocat-2", host: "github.com" });

    const el = await mountSection(loadStatus);
    expect(el.textContent).toContain("Connected as @octocat via GitHub CLI");
    expect(el.textContent).toContain("github.com");

    const rescan = el.find((node) => node.getAttribute("data-testid") === "github-rescan")!;
    await act(async () => {
      (reactProps(rescan).onClick as () => void)();
    });
    await act(async () => {});
    expect(loadStatus).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain("Connected as @octocat-2 via GitHub CLI");
  });

  it("shows sign-in instructions when gh is installed but not authenticated", async () => {
    const loadStatus = vi.fn(async () => ({
      installed: true,
      authenticated: false,
      error: "Not logged in",
    }));
    const el = await mountSection(loadStatus);
    expect(el.textContent).toContain("Not connected");
    expect(el.textContent).toContain("gh auth login");
  });

  it("shows install instructions when gh CLI is not found", async () => {
    const loadStatus = vi.fn(async () => ({
      installed: false,
      authenticated: false,
      error: "GitHub CLI (gh) was not found on this computer.",
    }));
    const el = await mountSection(loadStatus);
    expect(el.textContent).toContain("CLI not found");
    expect(el.textContent).toContain("cli.github.com");
  });
});
