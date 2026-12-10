import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfirmDialog, useConfirmDialog, type ConfirmOptions } from "./ConfirmDialog";
import { resetModalFocusState } from "./useModalFocus";

// Minimal host nodes for a mounted React test in the repository's Node test environment.
class TestNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = {};
  readonly attributes = new Map<string, string>();
  readonly children: TestNode[] = [];
  nodeValue = "";
  constructor(readonly ownerDocument: object, readonly nodeName: string, readonly nodeType = 1) {}
  get tagName() { return this.nodeName; }
  get textContent(): string {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this.nodeValue;
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.nodeValue = value;
  }
  appendChild(child: TestNode) { this.children.push(child); }
  insertBefore(child: TestNode, before: TestNode) { this.children.splice(this.children.indexOf(before), 0, child); }
  removeChild(child: TestNode) { this.children.splice(this.children.indexOf(child), 1); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener() {}
  removeEventListener() {}
  find(predicate: (node: TestNode) => boolean): TestNode | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
  }
}

let root: Root;
let doc: EventTarget & { body: TestNode };
let container: TestNode;

beforeEach(() => {
  doc = Object.assign(new EventTarget(), {
    nodeType: 9,
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(doc, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(doc, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(doc, "#text", 3), { nodeValue: text }),
  });
  doc.body = new TestNode(doc, "BODY");
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document: doc, HTMLIFrameElement: class {} }));
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = new TestNode(doc, "DIV");
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(() => {
  act(() => root.unmount());
  resetModalFocusState();
  vi.unstubAllGlobals();
});

const alert = () => doc.body.find((node) => node.attributes.get("role") === "alertdialog");
const byClass = (name: string) => (node: TestNode) => node.attributes.get("class") === name;
// React keeps each host node's props on it; calling a handler stands in for the browser event.
function click(node: TestNode, target: TestNode = node) {
  act(() => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
    (node as unknown as Record<string, { onClick: (event: object) => void }>)[key]!.onClick(
      { target, currentTarget: node, preventDefault() {}, stopPropagation() {} });
  });
}
const escape = () => act(() => { doc.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" })); });

const removeSample: ConfirmOptions = {
  title: "Remove “Sample” from Meridian?",
  detail: "Its files on disk are not deleted.",
  path: "C:\\work\\sample",
  confirmLabel: "Remove project",
  tone: "danger",
};

function renderDialog(open: boolean, options: ConfirmOptions = removeSample) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  act(() => root.render(<ConfirmDialog {...options} open={open} onConfirm={onConfirm} onCancel={onCancel} />));
  return { onConfirm, onCancel };
}

it("renders nothing while closed, and a labelled alert dialog on the body with title, detail and path when open", () => {
  renderDialog(false);
  expect(alert()).toBeUndefined();

  renderDialog(true);
  const dialog = alert()!;
  expect(container.children).toHaveLength(0);
  expect(dialog.attributes.get("aria-modal")).toBe("true");
  expect(dialog.attributes.get("class")).toBe("meridian-confirm-dialog is-danger");
  const title = dialog.find(byClass("meridian-confirm-title"))!;
  expect(title.textContent).toBe("Remove “Sample” from Meridian?");
  expect(dialog.attributes.get("aria-labelledby")).toBe(title.attributes.get("id"));
  const body = dialog.find(byClass("meridian-confirm-body"))!;
  expect(dialog.attributes.get("aria-describedby")).toBe(body.attributes.get("id"));
  expect(body.find(byClass("meridian-confirm-detail"))?.textContent).toBe("Its files on disk are not deleted.");
  expect(body.find(byClass("meridian-confirm-path"))?.textContent).toBe("C:\\work\\sample");
  expect(dialog.find(byClass("meridian-confirm-cancel"))?.textContent).toBe("Cancel");
  expect(dialog.find(byClass("meridian-confirm-ok"))?.textContent).toBe("Remove project");
});

it("leaves out the body and its description link when there is no detail or path", () => {
  renderDialog(true, { title: "Start a new conversation?", confirmLabel: "Start new conversation" });
  const dialog = alert()!;
  expect(dialog.attributes.get("class")).toBe("meridian-confirm-dialog");
  expect(dialog.attributes.has("aria-describedby")).toBe(false);
  expect(dialog.find(byClass("meridian-confirm-body"))).toBeUndefined();
});

it("confirms on the confirm button, and cancels on Cancel, a backdrop click and Escape", () => {
  const { onConfirm, onCancel } = renderDialog(true);
  click(alert()!.find(byClass("meridian-confirm-ok"))!);
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onCancel).not.toHaveBeenCalled();

  click(alert()!.find(byClass("meridian-confirm-cancel"))!);
  expect(onCancel).toHaveBeenCalledTimes(1);

  const backdrop = doc.body.find(byClass("meridian-confirm-backdrop"))!;
  // A click that lands on the card bubbles to the backdrop with the card as its target: not a cancel.
  click(backdrop, alert()!);
  expect(onCancel).toHaveBeenCalledTimes(1);
  click(backdrop);
  expect(onCancel).toHaveBeenCalledTimes(2);

  escape();
  expect(onCancel).toHaveBeenCalledTimes(3);
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

it("useConfirmDialog resolves true on confirm and false on cancel or Escape, then closes the dialog", async () => {
  let ask!: (options: ConfirmOptions) => Promise<boolean>;
  function Harness() {
    const { confirm, dialog } = useConfirmDialog();
    ask = confirm;
    return <div>{dialog}</div>;
  }
  act(() => root.render(<Harness />));
  expect(alert()).toBeUndefined();

  let answer!: Promise<boolean>;
  act(() => { answer = ask(removeSample); });
  expect(alert()?.find(byClass("meridian-confirm-title"))?.textContent).toBe("Remove “Sample” from Meridian?");
  click(alert()!.find(byClass("meridian-confirm-ok"))!);
  await expect(answer).resolves.toBe(true);
  expect(alert()).toBeUndefined();

  act(() => { answer = ask(removeSample); });
  click(alert()!.find(byClass("meridian-confirm-cancel"))!);
  await expect(answer).resolves.toBe(false);
  expect(alert()).toBeUndefined();

  act(() => { answer = ask(removeSample); });
  escape();
  await expect(answer).resolves.toBe(false);
  expect(alert()).toBeUndefined();
});

it("useConfirmDialog answers an earlier question no when a new one is asked over it", async () => {
  let ask!: (options: ConfirmOptions) => Promise<boolean>;
  function Harness() {
    const { confirm, dialog } = useConfirmDialog();
    ask = confirm;
    return <div>{dialog}</div>;
  }
  act(() => root.render(<Harness />));
  let first!: Promise<boolean>;
  let second!: Promise<boolean>;
  act(() => { first = ask(removeSample); });
  act(() => { second = ask({ title: "Start a new conversation?", confirmLabel: "Start new conversation" }); });
  await expect(first).resolves.toBe(false);
  expect(alert()?.find(byClass("meridian-confirm-title"))?.textContent).toBe("Start a new conversation?");
  click(alert()!.find(byClass("meridian-confirm-ok"))!);
  await expect(second).resolves.toBe(true);
});
