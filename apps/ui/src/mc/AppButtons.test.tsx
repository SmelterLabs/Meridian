import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TestDocument, TestNode, findAll, installTestDom } from "../chat/testDom";
import { HttpTransportError } from "../transport/types";

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../transport", () => ({ getTransport: () => ({ call }) }));

import { AppButtons, KNOWN_DESKTOP_APPS, loadInstalledApps } from "./AppButtons";

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const buttons = () => findAll(doc.body, (node) => node.tagName === "BUTTON");
const labels = () => buttons().map((node) => node.textContent);
const alerts = () => findAll(doc.body, (node) => node.getAttribute("role") === "alert").map((node) => node.textContent);
const group = () => findAll(doc.body, (node) => node.getAttribute("aria-label") === "Apps");

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
async function mount() {
  await act(async () => { root!.render(<AppButtons />); });
  await flush();
}
async function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  await flush();
}
/** The Runtime answers the list with `installed`, and every open with `open`. */
function runtime(installed: unknown, open: (app: string) => Promise<unknown> = async () => undefined) {
  call.mockImplementation((command: string, args?: { app?: string }) =>
    command === "list_external_apps"
      ? (installed instanceof Error ? Promise.reject(installed) : Promise.resolve(installed))
      : open(args?.app ?? ""));
}

beforeEach(() => {
  call.mockReset();
  ({ doc, container } = installTestDom(new Map()));
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

it("shows a button for each installed app and none for the rest", async () => {
  runtime([{ id: "cursor", name: "Cursor" }, { id: "codex", name: "Codex" }]);
  await mount();
  expect(labels()).toEqual(["Cursor", "Codex"]);
  expect(buttons().map((node) => node.getAttribute("title"))).toEqual(["Open Cursor", "Open Codex"]);
});

it("draws no row at all when none of the apps is installed", async () => {
  runtime([]);
  await mount();
  expect(group()).toEqual([]);
  expect(buttons()).toEqual([]);
});

it("opens the app by its id and says nothing when that works", async () => {
  runtime([{ id: "cursor", name: "Cursor" }]);
  await mount();
  await click(buttons()[0]!);
  expect(call).toHaveBeenLastCalledWith("open_external_app", { app: "cursor" });
  expect(alerts()).toEqual([]);
});

it("a failed open is said in the row, in the Runtime's words, and cleared by the next try", async () => {
  let fail = true;
  runtime([{ id: "cursor", name: "Cursor" }, { id: "codex", name: "Codex" }], async () => {
    if (fail) throw new HttpTransportError("failed to launch Cursor.exe: Access is denied.", 400);
  });
  await mount();
  await click(buttons()[0]!);
  expect(alerts()).toEqual(["Could not open Cursor: failed to launch Cursor.exe: Access is denied."]);
  // Still there to read until the person acts again.
  expect(labels()).toEqual(["Cursor", "Codex"]);
  fail = false;
  await click(buttons()[1]!);
  expect(alerts()).toEqual([]);
});

it("ignores rows that are not an app", async () => {
  runtime([{ id: "cursor", name: "Cursor" }, null, { id: "", name: "Nameless" }, { id: "x" }, "codex"]);
  await mount();
  expect(labels()).toEqual(["Cursor"]);
});

it("a Runtime from before the list keeps the whole row it always had; any other failure shows none", async () => {
  runtime(new HttpTransportError("Not found", 404));
  expect(await loadInstalledApps()).toEqual([...KNOWN_DESKTOP_APPS]);
  await mount();
  expect(labels()).toEqual(["Antigravity", "Claude", "Codex", "Cursor", "Grok"]);

  for (const failure of [new HttpTransportError("Runtime unavailable", 502), new Error("network"), { apps: "nope" }]) {
    runtime(failure);
    expect(await loadInstalledApps()).toEqual([]);
  }
});
