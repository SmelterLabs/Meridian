import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "../chat/testDom";
import * as transport from "../transport/projectsFolder";
import { ProjectsFolderField } from "./ProjectsFolderField";

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const HOME_DEFAULT = "D:\\Users\\dev\\Projects";
const input = () => findOne(doc.body, (node) => node.tagName === "INPUT");
const button = (label: string) =>
  findOptional(doc.body, (node) => node.tagName === "BUTTON" && node.textContent.startsWith(label));
const alerts = () => findAll(doc.body, (node) => node.getAttribute("role") === "alert").map((node) => node.textContent);
const text = () => doc.body.textContent;

type Handlers = Record<"onChange" | "onSubmit", (event: Record<string, unknown>) => void>;
function reactProps(node: TestNode): Handlers {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, Handlers>)[key]!;
}
async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
function type(value: string) {
  const field = input();
  field.value = value;
  act(() => reactProps(field).onChange({ target: field, currentTarget: field }));
}
async function submit() {
  const form = findOne(doc.body, (node) => node.tagName === "FORM");
  act(() => reactProps(form).onSubmit({ preventDefault() {} }));
  await flush();
}
async function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  await flush();
}
async function mount() {
  await act(async () => { root!.render(<ProjectsFolderField />); });
  await flush();
}

beforeEach(() => {
  ({ doc, container } = installTestDom(new Map()));
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the folder in use, and offers no reset while it is the default", async () => {
  vi.spyOn(transport, "getProjectsFolder").mockResolvedValue({ folder: HOME_DEFAULT, defaultFolder: HOME_DEFAULT, saved: false });
  await mount();
  expect(input().value).toBe(HOME_DEFAULT);
  expect(button("Save")!.disabled).toBe(true);
  expect(button("Use the default")).toBeUndefined();
  expect(text()).toContain("The folder is made when it does not exist");
});

it("saves a typed folder and shows what the Bridge made of it", async () => {
  vi.spyOn(transport, "getProjectsFolder").mockResolvedValue({ folder: HOME_DEFAULT, defaultFolder: HOME_DEFAULT, saved: false });
  const save = vi.spyOn(transport, "saveProjectsFolder")
    .mockResolvedValue({ folder: "E:\\code", defaultFolder: HOME_DEFAULT, saved: true });
  await mount();

  type("  E:\\code\\  ");
  expect(button("Save")!.disabled).toBe(false);
  expect(button("Discard")).toBeDefined();
  await submit();

  expect(save).toHaveBeenCalledWith("E:\\code\\");
  expect(input().value).toBe("E:\\code");
  expect(text()).toContain("existing projects stay where they are");
  expect(button("Use the default")!.textContent).toContain(HOME_DEFAULT);
});

it("goes back to the default with one click", async () => {
  vi.spyOn(transport, "getProjectsFolder").mockResolvedValue({ folder: "E:\\code", defaultFolder: HOME_DEFAULT, saved: true });
  const save = vi.spyOn(transport, "saveProjectsFolder")
    .mockResolvedValue({ folder: HOME_DEFAULT, defaultFolder: HOME_DEFAULT, saved: false });
  await mount();
  await click(button("Use the default")!);
  expect(save).toHaveBeenCalledWith(null);
  expect(input().value).toBe(HOME_DEFAULT);
  expect(button("Use the default")).toBeUndefined();
});

it("a refused folder shows the Bridge's sentence and keeps what was typed", async () => {
  vi.spyOn(transport, "getProjectsFolder").mockResolvedValue({ folder: HOME_DEFAULT, defaultFolder: HOME_DEFAULT, saved: false });
  vi.spyOn(transport, "saveProjectsFolder")
    .mockRejectedValue(new Error("Enter the full path of the folder, starting from the drive."));
  await mount();
  type("projects");
  await submit();
  expect(alerts()).toEqual(["Enter the full path of the folder, starting from the drive."]);
  expect(input().value).toBe("projects");

  await click(button("Discard")!);
  expect(input().value).toBe(HOME_DEFAULT);
  expect(alerts()).toEqual([]);
});

it("an empty field cannot be saved, and a failed read says so", async () => {
  vi.spyOn(transport, "getProjectsFolder").mockRejectedValue(new Error("The Bridge is not reachable."));
  const save = vi.spyOn(transport, "saveProjectsFolder");
  await mount();
  expect(alerts()).toEqual(["The Bridge is not reachable."]);
  expect(button("Save")!.disabled).toBe(true);
  await submit();
  expect(save).not.toHaveBeenCalled();
});

it("waits for the folder before taking input", async () => {
  vi.spyOn(transport, "getProjectsFolder").mockReturnValue(new Promise(() => {}));
  await mount();
  expect(input().disabled).toBe(true);
  expect(input().getAttribute("placeholder")).toBe("Loading…");
});

it("with no folder saved and no home folder to default to, one can still be entered and saved", async () => {
  const sentence = "No projects folder is set and no home folder was found. Choose one in Settings → Projects.";
  vi.spyOn(transport, "getProjectsFolder").mockRejectedValue(new Error(sentence));
  const save = vi.spyOn(transport, "saveProjectsFolder").mockResolvedValue({ folder: "E:\\code", defaultFolder: null, saved: true });
  await mount();
  expect(alerts()).toEqual([sentence]);
  expect(input().disabled).toBe(false);
  expect(input().value).toBe("");
  expect(input().getAttribute("placeholder")).toBe("Full path of a folder");

  type("E:\\code");
  await submit();
  expect(save).toHaveBeenCalledWith("E:\\code");
  expect(input().value).toBe("E:\\code");
  expect(alerts()).toEqual([]);
  // Nothing to go back to: there is no default folder on this computer.
  expect(button("Use the default")).toBeUndefined();
});

it("builds a project's folder with the separator the parent uses", () => {
  expect(transport.childFolder("D:\\Users\\dev\\Projects", "Nova")).toBe("D:\\Users\\dev\\Projects\\Nova");
  expect(transport.childFolder("D:\\Users\\dev\\Projects\\", "Nova")).toBe("D:\\Users\\dev\\Projects\\Nova");
  expect(transport.childFolder("/home/dev/Projects/", "Nova")).toBe("/home/dev/Projects/Nova");
  expect(transport.childFolder("D:/mixed\\Projects", "Nova")).toBe("D:/mixed\\Projects\\Nova");
});
