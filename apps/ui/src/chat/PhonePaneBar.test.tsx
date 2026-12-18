import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PhonePaneBar, type PhonePane } from "./PhonePaneBar";
import { TestNode, findAll, installTestDom } from "./testDom";

let container: TestNode;
let root: Root | null = null;

const tabs = () => findAll(container, (node) => node.getAttribute("class") === "phone-pane-tab");
const tab = (label: string) => tabs().find((node) => node.textContent === label)!;
const press = (label: string) => act(() => { tab(label).dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });

function mount(props: { pane: PhonePane; detailsAvailable?: boolean; onSelect?: (pane: PhonePane) => void; onQuickTask?: () => void }) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(
    <PhonePaneBar pane={props.pane} detailsAvailable={props.detailsAvailable ?? true}
      onSelect={props.onSelect ?? (() => {})} onQuickTask={props.onQuickTask} />,
  ));
}

beforeEach(() => {
  ({ container } = installTestDom(new Map()));
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

it("marks the pane on screen and asks for the one pressed", () => {
  const onSelect = vi.fn();
  mount({ pane: "chat", onSelect });
  expect(tabs().map((node) => node.textContent)).toEqual(["Tasks", "Chat", "Details", "Quick Task"]);
  expect(tabs().filter((node) => node.getAttribute("aria-current") === "page").map((node) => node.textContent)).toEqual(["Chat"]);
  press("Tasks");
  press("Details");
  expect(onSelect.mock.calls).toEqual([["tasks"], ["details"]]);
});

it("offers Details and Quick Task only where they can open", () => {
  const onSelect = vi.fn();
  mount({ pane: "chat", detailsAvailable: false, onSelect });
  expect(tab("Details").disabled).toBe(true);
  expect(tab("Quick Task").disabled).toBe(true);
  press("Details");
  expect(onSelect).not.toHaveBeenCalled();

  const onQuickTask = vi.fn();
  mount({ pane: "chat", onQuickTask });
  press("Quick Task");
  expect(onQuickTask).toHaveBeenCalledTimes(1);
});
