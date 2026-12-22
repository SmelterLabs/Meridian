import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TestDocument, TestNode, findAll, findOne, installTestDom } from "../chat/testDom";
import * as transport from "../transport/clockSettings";
import { ClockZonesField } from "./ClockZonesField";

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const rows = () => findAll(doc.body, (node) => node.tagName === "LI").map((node) => node.textContent);
const input = () => findOne(doc.body, (node) => node.tagName === "INPUT");
const button = (label: string) => findOne(doc.body, (node) => node.tagName === "BUTTON" && (node.getAttribute("aria-label") ?? node.textContent) === label);
const alerts = () => findAll(doc.body, (node) => node.getAttribute("role") === "alert").map((node) => node.textContent);

type Handlers = Record<"onChange" | "onClick" | "onSubmit", (event: Record<string, unknown>) => void>;
function reactProps(node: TestNode): Handlers {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, Handlers>)[key]!;
}
async function flush(ticks = 10) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
async function type(value: string) {
  const node = input();
  node.value = value;
  act(() => reactProps(node).onChange({ target: node, currentTarget: node }));
  await flush();
}
async function add() {
  const form = findOne(doc.body, (node) => node.tagName === "FORM");
  act(() => reactProps(form).onSubmit({ preventDefault() {} }));
  await flush();
}
async function mount(zones: readonly string[]) {
  transport.resetClockZonesForTests(zones);
  await act(async () => { root!.render(<ClockZonesField />); });
  await flush();
}

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
  root = createRoot(container as unknown as Element);
  // The first subscribe asks the Bridge; here it has nothing to say, so the zones each test sets stand.
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no Bridge in this test"); }));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  transport.resetClockZonesForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("with no extra zones, says the title bar shows this computer's time and lists nothing", async () => {
  await mount([]);
  expect(doc.body.textContent).toContain("The title bar shows this computer's time");
  expect(rows()).toEqual([]);
  expect((button("Add") as unknown as { disabled: boolean }).disabled).toBe(true);
});

it("adds a typed zone under its proper name and saves the whole list", async () => {
  const save = vi.spyOn(transport, "saveClockZones").mockImplementation(async (next) => {
    transport.resetClockZonesForTests(next);
    return next;
  });
  await mount(["UTC"]);
  await type("europe/paris");
  await add();
  expect(save).toHaveBeenCalledWith(["UTC", "Europe/Paris"]);
  expect(alerts()).toEqual([]);
});

it("refuses a name that is not a zone, and one already shown, without asking the Bridge", async () => {
  const save = vi.spyOn(transport, "saveClockZones");
  await mount(["UTC"]);
  await type("Paris");
  await add();
  expect(alerts()).toEqual(['"Paris" is not a time zone. Use a name such as UTC or Europe/Paris.']);
  await type("utc");
  expect(alerts()).toEqual([]);
  await add();
  expect(alerts()).toEqual(["UTC is already shown."]);
  expect(save).not.toHaveBeenCalled();
});

it("removes a zone, and shows the Bridge's own sentence when a save is refused", async () => {
  const save = vi.spyOn(transport, "saveClockZones").mockRejectedValue(new Error("The settings could not be saved."));
  await mount(["UTC", "Asia/Tokyo"]);
  expect(rows()).toHaveLength(2);
  act(() => reactProps(button("Remove Asia/Tokyo")).onClick({}));
  await flush();
  expect(save).toHaveBeenCalledWith(["UTC"]);
  expect(alerts()).toEqual(["The settings could not be saved."]);
  expect(rows()).toHaveLength(2);
});

it("stops taking zones at the limit", async () => {
  await mount(["UTC", "Asia/Tokyo", "Europe/Paris", "America/Lima"]);
  expect((input() as unknown as { disabled: boolean }).disabled).toBe(true);
  expect(input().getAttribute("placeholder")).toBe("Remove one to add another");
});
