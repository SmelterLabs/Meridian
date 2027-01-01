import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PHONE_QUERY, TOUCH_QUERY } from "../smallScreen";
import { AttachmentPicker } from "./ChatComposer";
import { attachmentError, readAttachments } from "./chatShared";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

/* The paperclip: straight to the file picker on a desktop; Gallery, Camera and Files on a phone or a touch
   screen, each through a file input of its own. */

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;
let onAdd: ReturnType<typeof vi.fn<(files: File[]) => void>>;

const source = (name: string) => (node: TestNode) => node.getAttribute("data-attach-source") === name;
const trigger = () => findOne(container, (node) => node.getAttribute("aria-label") === "Attach files");
const menu = () => findOptional(doc.body, (node) => node.getAttribute("role") === "menu");
const items = () => findAll(menu()!, (node) => node.getAttribute("role") === "menuitem");
/** The hidden file input of one source, with the browser's `click()` replaced by a spy. */
const input = (name: string) => findOne(container, (node) => node.tagName === "INPUT" && source(name)(node)) as TestNode & { click: ReturnType<typeof vi.fn> };

function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
}

function key(target: EventTarget, name: string) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: name });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function screen(...matching: string[]) {
  Object.assign(window, { matchMedia: (query: string) => ({ matches: matching.includes(query) }) });
}

function mount(disabled = false) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(<AttachmentPicker input={createRef<HTMLInputElement>()} disabled={disabled} onAdd={onAdd} />));
  for (const name of ["files", "gallery", "camera"]) input(name).click ??= vi.fn();
}

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
  onAdd = vi.fn<(files: File[]) => void>();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
});

it("opens the file picker directly on a desktop", () => {
  mount();
  click(trigger());
  expect(menu()).toBeUndefined();
  expect(input("files").click).toHaveBeenCalledTimes(1);
  expect(input("gallery").click).not.toHaveBeenCalled();
  expect(input("camera").click).not.toHaveBeenCalled();
});

it("gives each source a file input of its own", () => {
  mount();
  // Anything, several at once: the general picker.
  expect(input("files").getAttribute("accept")).toBeNull();
  expect(input("files").hasAttribute("capture")).toBe(false);
  expect(Boolean((input("files") as { multiple?: boolean }).multiple)).toBe(true);
  // Only images, no capture: Android opens its photo picker. Every type listed is one a message can carry.
  expect(input("gallery").getAttribute("accept")).toBe("image/png,image/jpeg,image/gif,image/webp");
  expect(input("gallery").hasAttribute("capture")).toBe(false);
  expect(Boolean((input("gallery") as { multiple?: boolean }).multiple)).toBe(true);
  for (const type of input("gallery").getAttribute("accept")!.split(",")) {
    expect(attachmentError([new File(["x"], "shot", { type })])).toBeNull();
  }
  // One photo from the rear camera.
  expect(input("camera").getAttribute("accept")).toBe("image/*");
  expect(input("camera").getAttribute("capture")).toBe("environment");
  expect(Boolean((input("camera") as { multiple?: boolean }).multiple)).toBe(false);
});

for (const [name, queries] of [["a phone", [PHONE_QUERY, TOUCH_QUERY]], ["a tablet", [TOUCH_QUERY]], ["a phone-width window", [PHONE_QUERY]]] as const) {
  it(`offers Gallery, Camera and Files on ${name}`, () => {
    screen(...queries);
    mount();
    click(trigger());
    expect(items().map((item) => item.textContent)).toEqual(["Gallery", "Camera", "Files"]);
    expect(items().every((item) => findAll(item, (node) => node.tagName === "SVG").length === 1)).toBe(true);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(doc.activeElement).toBe(items()[0]);
    // Nothing is asked of the device until a source is chosen.
    for (const kind of ["files", "gallery", "camera"]) expect(input(kind).click).not.toHaveBeenCalled();
  });
}

it("opens only the chosen source's input and closes", () => {
  screen(PHONE_QUERY, TOUCH_QUERY);
  mount();
  for (const kind of ["gallery", "camera", "files"]) {
    click(trigger());
    click(findOne(menu()!, source(kind)));
    expect(menu()).toBeUndefined();
    expect(input(kind).click).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(trigger());
  }
  for (const kind of ["gallery", "camera", "files"]) expect(input(kind).click).toHaveBeenCalledTimes(1);
});

it("adds what a source returns and clears the input so the same file can be chosen again", () => {
  mount();
  for (const kind of ["gallery", "camera", "files"]) {
    const file = new File(["x"], `${kind}.png`, { type: "image/png" });
    const node = Object.assign(input(kind), { files: [file] });
    node.value = "C:\\fakepath\\" + file.name;
    act(() => { node.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onAdd).toHaveBeenLastCalledWith([file]);
    expect(node.value).toBe("");
  }
  expect(onAdd).toHaveBeenCalledTimes(3);
});

it("closes on Escape without passing the key on, on a press outside, and on the paperclip again", () => {
  screen(PHONE_QUERY, TOUCH_QUERY);
  mount();
  click(trigger());
  const escape = key(window, "Escape");
  expect(menu()).toBeUndefined();
  expect(escape.defaultPrevented).toBe(true);
  expect(doc.activeElement).toBe(trigger());

  click(trigger());
  act(() => { doc.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  expect(menu()).toBeUndefined();

  click(trigger());
  click(trigger());
  expect(menu()).toBeUndefined();
  for (const kind of ["files", "gallery", "camera"]) expect(input(kind).click).not.toHaveBeenCalled();
});

it("moves through the sources with the arrow keys", () => {
  screen(PHONE_QUERY, TOUCH_QUERY);
  mount();
  click(trigger());
  const [gallery, camera, files] = items();
  key(gallery!, "ArrowDown");
  expect(doc.activeElement).toBe(camera);
  key(camera!, "End");
  expect(doc.activeElement).toBe(files);
  key(files!, "ArrowDown");
  expect(doc.activeElement).toBe(gallery);
  key(gallery!, "ArrowUp");
  expect(doc.activeElement).toBe(files);
});

it("is shut while the composer is reading or sending, and stays shut afterwards", () => {
  screen(PHONE_QUERY, TOUCH_QUERY);
  mount();
  click(trigger());
  expect(menu()).toBeDefined();
  mount(true);
  expect(menu()).toBeUndefined();
  expect(trigger().disabled).toBe(true);
  for (const kind of ["files", "gallery", "camera"]) expect(input(kind).disabled).toBe(true);
  mount(false);
  expect(menu()).toBeUndefined();
});

it("sends a picture as what it is, whatever its extension made the browser call it", async () => {
  const jpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])], "photo.png", { type: "image/png" });
  const unknown = new File(["not a picture"], "odd.png", { type: "image/png" });
  const text = new File([new Uint8Array([0xff, 0xd8, 0xff])], "notes.bin", { type: "" });
  const sent = await readAttachments([jpeg, unknown, text]);
  expect(sent.map(({ name, mediaType }) => [name, mediaType])).toEqual([
    ["photo.png", "image/jpeg"], ["odd.png", "image/png"], ["notes.bin", "application/octet-stream"],
  ]);
});
