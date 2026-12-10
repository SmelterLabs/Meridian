/** WorkerEligibility mounted on its own (effects run), for projects that are not the active workspace. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetPendingOrdersForTesting, WorkerEligibility } from "./WorkerEligibility";
import { writeFastMode } from "./fastMode";

class TestNode {
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  readonly style = {};
  readonly attributes = new Map<string, string>();
  readonly children: TestNode[] = [];
  parentNode: TestNode | null = null;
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
  // React moves a keyed row by inserting it again: take it out of its old place first.
  appendChild(child: TestNode) { child.parentNode?.removeChild(child); this.children.push(child); child.parentNode = this; }
  insertBefore(child: TestNode, before: TestNode) {
    child.parentNode?.removeChild(child);
    this.children.splice(this.children.indexOf(before), 0, child);
    child.parentNode = this;
  }
  removeChild(child: TestNode) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener() {}
  removeEventListener() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  all(predicate: (node: TestNode) => boolean): TestNode[] {
    return [...(predicate(this) ? [this] : []), ...this.children.flatMap((child) => child.all(predicate))];
  }
}

// Two projects; neither is ever handed over as an active workspace.
const seats = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-w${index + 1}`, number: index + 1, harness: "codex", folder: `C:\\dev\\${prefix}\\w${index + 1}`,
  }));
const project = (name: string, workers: object[], eligibility: object[]) =>
  ({ name, folder: `C:\\dev\\${name}`, createdAt: "", lastActiveAt: "", workers, seat_eligibility: eligibility }) as any;
const sampleapp = project("SampleApp", seats("sampleapp", 4), [
  { id: "sampleapp-w4", standby: false, reviewer: "primary" },
  { id: "sampleapp-w2", standby: false },
  { id: "sampleapp-w1", standby: true },
  { id: "sampleapp-w3", standby: false },
]);
const atlas = project("Atlas", seats("atlas", 2), [
  { id: "atlas-w2", standby: false },
  { id: "atlas-w1", standby: false },
]);

let root: Root | undefined;
let container: TestNode;
let document: TestNode & { body: TestNode };

beforeEach(() => {
  document = Object.assign(new TestNode({}, "#document", 9), {
    body: undefined as unknown as TestNode,
    createElement: (tag: string) => new TestNode(document, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) => new TestNode(document, tag.toUpperCase()),
    createTextNode: (text: string) => Object.assign(new TestNode(document, "#text", 3), { nodeValue: text }),
  });
  document.body = new TestNode(document, "BODY");
  container = new TestNode(document, "DIV");
  vi.stubGlobal("window", Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {}, confirm: () => true }));
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", TestNode);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  resetPendingOrdersForTesting();
  vi.unstubAllGlobals();
});

const render = (shown: object, onSeatEligibilityChange: (seats: unknown[]) => unknown) =>
  act(() => root!.render(
    <WorkerEligibility project={shown as any} rows={[]} profiles={[]} accounts={[]}
      onSeatEligibilityChange={onSeatEligibilityChange as any} />,
  ));
const names = () => container.all((node) => node.attributes.get("class") === "mc-fleet-name").map((node) => node.textContent);
const find = (predicate: (node: TestNode) => boolean) => [...container.all(predicate), ...document.body.all(predicate)][0]!;
// React keeps each host node's props on it; calling a handler stands in for the browser event.
const fire = (node: TestNode, handler: string, event: object = {}) => act(() => {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  (node as any)[key][handler]({ target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...event });
});
const standbySwitch = (name: string) =>
  find((node) => node.nodeName === "INPUT" && (node.attributes.get("aria-label") ?? "").startsWith(name));
const moveUp = (name: string) => {
  const row = find((node) => node.attributes.get("role") === "listitem" && (node.attributes.get("title") ?? "").startsWith(name));
  fire(row, "onKeyDown", { ctrlKey: true, shiftKey: true, altKey: false, key: "ArrowUp" });
};
/** A save the test settles by hand. */
function heldSave() {
  let settle!: () => void;
  const save = vi.fn((_seats: unknown[]) => new Promise<void>((resolve) => { settle = resolve; }));
  return { save, settle: () => act(async () => settle()) };
}

it("lists the project's workers in eligibility order with the reviewer pinned last", () => {
  render(sampleapp, vi.fn());
  expect(names()).toEqual(["Worker 2", "Worker 1", "Worker 3", "Worker 4"]);
  expect(find((node) => node.attributes.get("class") === "mc-fleet-reviewer-note").textContent).toBe("Worker 4 reviews.");
});

it("a standby switch saves every seat, with its standby and role, reviewer last", () => {
  const save = vi.fn();
  render(sampleapp, save);
  fire(standbySwitch("Worker 3"), "onChange");
  expect(save).toHaveBeenCalledWith([
    { id: "sampleapp-w2", standby: false, reviewer: null },
    { id: "sampleapp-w1", standby: true, reviewer: null },
    { id: "sampleapp-w3", standby: true, reviewer: null },
    { id: "sampleapp-w4", standby: false, reviewer: "primary" },
  ]);
});

it("a role change saves every seat, the new reviewer last and the old one an ordinary seat", () => {
  const save = vi.fn();
  render(sampleapp, save);
  fire(find((node) => node.attributes.get("data-testid") === "mc-fleet-review-sampleapp-w2-trigger"), "onClick");
  fire(find((node) => node.attributes.get("data-testid") === "mc-fleet-review-sampleapp-w2-primary"), "onClick");
  expect(save).toHaveBeenCalledWith([
    { id: "sampleapp-w1", standby: true, reviewer: null },
    { id: "sampleapp-w3", standby: false, reviewer: null },
    { id: "sampleapp-w4", standby: false, reviewer: null },
    { id: "sampleapp-w2", standby: false, reviewer: "primary" },
  ]);
  expect(names()).toEqual(["Worker 1", "Worker 3", "Worker 4", "Worker 2"]);
});

it("a save still open for one project never shows or is sent under another", () => {
  const held = heldSave();
  render(sampleapp, held.save);
  moveUp("Worker 1");
  expect(names()).toEqual(["Worker 1", "Worker 2", "Worker 3", "Worker 4"]);

  const atlasSave = vi.fn();
  render(atlas, atlasSave);
  expect(names()).toEqual(["Worker 2", "Worker 1"]);
  fire(standbySwitch("Worker 1"), "onChange");
  expect(atlasSave).toHaveBeenCalledWith([
    { id: "atlas-w2", standby: false, reviewer: null },
    { id: "atlas-w1", standby: true, reviewer: null },
  ]);
  // Back on SampleApp, its own save is still the one shown.
  render(sampleapp, held.save);
  expect(names()).toEqual(["Worker 1", "Worker 2", "Worker 3", "Worker 4"]);
});

it("a pending save outlives a remount and clears once the registry catches up", async () => {
  const held = heldSave();
  render(sampleapp, held.save);
  moveUp("Worker 1");
  act(() => root!.unmount());
  root = createRoot(container as unknown as Element);
  render(sampleapp, held.save);
  expect(names()).toEqual(["Worker 1", "Worker 2", "Worker 3", "Worker 4"]);

  await held.settle();
  const refreshed = { ...sampleapp, seat_eligibility: held.save.mock.calls[0]![0] };
  render(refreshed, held.save);
  expect(names()).toEqual(["Worker 1", "Worker 2", "Worker 3", "Worker 4"]);
  // The entry is gone: the project prop alone now decides the order.
  render(sampleapp, held.save);
  expect(names()).toEqual(["Worker 2", "Worker 1", "Worker 3", "Worker 4"]);
});

// SampleApp with worker 5 added, eligibility as given; the original four keep their numbers.
const clydeWith = (eligibility: object[]) => ({ ...sampleapp, workers: seats("sampleapp", 5), seat_eligibility: eligibility });

it("a worker added while a save is pending is shown above the reviewer and sent with every seat", () => {
  const held = heldSave();
  render(sampleapp, held.save);
  moveUp("Worker 1");
  const save = vi.fn();
  render(clydeWith([...sampleapp.seat_eligibility, { id: "sampleapp-w5", standby: false }]), save);
  expect(names()).toEqual(["Worker 1", "Worker 2", "Worker 3", "Worker 5", "Worker 4"]);
  fire(standbySwitch("Worker 5"), "onChange");
  expect(save).toHaveBeenCalledWith([
    { id: "sampleapp-w1", standby: true, reviewer: null },
    { id: "sampleapp-w2", standby: false, reviewer: null },
    { id: "sampleapp-w3", standby: false, reviewer: null },
    { id: "sampleapp-w5", standby: true, reviewer: null },
    { id: "sampleapp-w4", standby: false, reviewer: "primary" },
  ]);
});

it("a worker removed while a save is pending is neither shown nor sent", () => {
  const held = heldSave();
  render(sampleapp, held.save);
  moveUp("Worker 1");
  const save = vi.fn();
  const without2 = {
    ...sampleapp,
    workers: sampleapp.workers.filter((worker: { id: string }) => worker.id !== "sampleapp-w2"),
    seat_eligibility: sampleapp.seat_eligibility.filter((seat: { id: string }) => seat.id !== "sampleapp-w2"),
  };
  render(without2, save);
  expect(names()).toEqual(["Worker 1", "Worker 3", "Worker 4"]);
  fire(standbySwitch("Worker 3"), "onChange");
  expect(save).toHaveBeenCalledWith([
    { id: "sampleapp-w1", standby: true, reviewer: null },
    { id: "sampleapp-w3", standby: true, reviewer: null },
    { id: "sampleapp-w4", standby: false, reviewer: "primary" },
  ]);
});

it("a settled save clears when the refreshed roster agrees on the seats both know, even with a worker added", async () => {
  const held = heldSave();
  render(sampleapp, held.save);
  moveUp("Worker 1");
  await held.settle();
  const saved = held.save.mock.calls[0]![0] as { id: string }[];
  // The refresh carries the save plus a worker added meanwhile (before the reviewer).
  render(clydeWith([...saved.slice(0, 3), { id: "sampleapp-w5", standby: false }, saved[3]!]), held.save);
  expect(names()).toEqual(["Worker 1", "Worker 2", "Worker 3", "Worker 5", "Worker 4"]);
  // The entry is gone: a later project order is shown as it is.
  render(clydeWith([...sampleapp.seat_eligibility, { id: "sampleapp-w5", standby: false }]), held.save);
  expect(names()).toEqual(["Worker 2", "Worker 1", "Worker 3", "Worker 5", "Worker 4"]);
});

it("the plain list (the rail's) has no controls and shows a Fast badge as soon as writeFastMode turns the lane on", () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  act(() => root!.render(
    <WorkerEligibility controls={false} project={sampleapp} rows={[]} profiles={[]} accounts={[]} />,
  ));
  const badges = () => container.all((node) => (node.attributes.get("class") ?? "").startsWith("mc-rail-fast-badge"));
  expect(names()).toEqual(["Worker 2", "Worker 1", "Worker 3", "Worker 4"]);
  expect(container.all((node) => node.nodeName === "INPUT")).toHaveLength(0);
  expect(badges()).toHaveLength(0);
  // Nothing outside re-renders the list: the Fast subscription does.
  act(() => writeFastMode("codex", true));
  expect(badges()).toHaveLength(4);
  act(() => writeFastMode("codex", false));
  expect(badges()).toHaveLength(0);
});
