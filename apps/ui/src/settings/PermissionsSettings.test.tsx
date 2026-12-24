import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TestDocument, TestNode, findAll, findOne, installTestDom } from "../chat/testDom";
import * as transport from "../transport/toolSettings";
import type { ToolSettings } from "../transport/toolSettings";
import { PermissionsSection } from "./PermissionsSettings";

let doc: TestDocument;
let container: TestNode;
let root: Root | null = null;

const ASK_ALL: ToolSettings = {
  approvals: { claude: "ask", codex: "ask", antigravity: "ask", grok: "ask", opencode: "ask", muse: "ask" },
  passApiKeys: false,
};
const AUTO_ALL: ToolSettings = {
  approvals: { claude: "auto", codex: "auto", antigravity: "auto", grok: "auto", opencode: "auto", muse: "auto" },
  passApiKeys: false,
};

const selects = () => findAll(doc.body, (node) => node.tagName === "SELECT");
const select = (tool: string) => findOne(doc.body, (node) => node.tagName === "SELECT" && node.getAttribute("aria-label") === `Approval prompts for ${tool}`);
const toggle = (id: string) => findOne(doc.body, (node) => node.getAttribute("data-testid") === id);
const alerts = () => findAll(doc.body, (node) => node.getAttribute("role") === "alert").map((node) => node.textContent);
const status = () => findAll(doc.body, (node) => node.getAttribute("role") === "status").map((node) => node.textContent).join(" ");

type Handlers = Record<"onChange", (event: Record<string, unknown>) => void>;
function reactProps(node: TestNode): Handlers {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
  return (node as unknown as Record<string, Handlers>)[key]!;
}
async function flush(ticks = 10) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}
async function choose(tool: string, value: string) {
  const node = select(tool);
  node.value = value;
  act(() => reactProps(node).onChange({ target: node, currentTarget: node }));
  await flush();
}
async function flip(id: string, checked: boolean) {
  const node = toggle(id);
  (node as unknown as { checked: boolean }).checked = checked;
  act(() => reactProps(node).onChange({ target: node, currentTarget: node }));
  await flush();
}
async function mount() {
  await act(async () => { root!.render(<PermissionsSection />); });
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

it("a new install shows every tool asking and keys removed", async () => {
  vi.spyOn(transport, "getToolSettings").mockResolvedValue(ASK_ALL);
  await mount();
  expect(selects().map((node) => node.getAttribute("aria-label"))).toEqual([
    "Approval prompts for Claude Code", "Approval prompts for Codex", "Approval prompts for Antigravity",
    "Approval prompts for Grok", "Approval prompts for OpenCode", "Approval prompts for Muse",
  ]);
  expect(selects().map((node) => node.value)).toEqual(["ask", "ask", "ask", "ask", "ask", "ask"]);
  expect((toggle("settings-pass-api-keys") as unknown as { checked: boolean }).checked).toBe(false);
  // The page says what "automatic" means and what is removed, in words.
  expect(doc.body.textContent).toContain("runs commands and edits files on this computer without asking");
  expect(doc.body.textContent).toContain("OPENAI_API_KEY");
  expect(doc.body.textContent).toContain("A terminal uses the permission mode Claude Code starts in");
  expect(status()).toContain("Changes save as you make them.");
});

it("an install that kept its earlier behaviour shows automatic approval for every tool", async () => {
  vi.spyOn(transport, "getToolSettings").mockResolvedValue(AUTO_ALL);
  await mount();
  expect(selects().map((node) => node.value)).toEqual(["auto", "auto", "auto", "auto", "auto", "auto"]);
});

it("saves one tool's choice the moment it changes, and only that", async () => {
  vi.spyOn(transport, "getToolSettings").mockResolvedValue(ASK_ALL);
  const save = vi.spyOn(transport, "saveToolSettings")
    .mockResolvedValue({ ...ASK_ALL, approvals: { ...ASK_ALL.approvals, codex: "auto" } });
  await mount();
  await choose("Codex", "auto");
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ approvals: { codex: "auto" } });
  expect(select("Codex").value).toBe("auto");
  expect(select("Claude Code").value).toBe("ask");
  expect(status()).toContain("Codex is approved for automatically");
});

it("saves the switch for keys", async () => {
  vi.spyOn(transport, "getToolSettings").mockResolvedValue(ASK_ALL);
  const save = vi.spyOn(transport, "saveToolSettings")
    .mockResolvedValueOnce({ ...ASK_ALL, passApiKeys: true });
  await mount();
  await flip("settings-pass-api-keys", true);
  expect(save).toHaveBeenLastCalledWith({ passApiKeys: true });
  expect(status()).toContain("Keys and tokens are passed");
});

it("a refused save puts the control back to what is really saved and says so", async () => {
  const read = vi.spyOn(transport, "getToolSettings").mockResolvedValue(ASK_ALL);
  vi.spyOn(transport, "saveToolSettings").mockRejectedValue(new Error("The settings could not be saved."));
  await mount();
  await choose("Grok", "auto");
  expect(select("Grok").value).toBe("ask");
  expect(alerts()).toEqual(["Not saved: The settings could not be saved."]);
  // The saved state was read again, not guessed.
  expect(read).toHaveBeenCalledTimes(2);

  // With the Bridge gone altogether, the one control is still put back.
  read.mockRejectedValue(new Error("unreachable"));
  await flip("settings-pass-api-keys", true);
  expect((toggle("settings-pass-api-keys") as unknown as { checked: boolean }).checked).toBe(false);
});

it("says so when the settings cannot be read, and offers no controls to guess with", async () => {
  vi.spyOn(transport, "getToolSettings").mockRejectedValue(new Error("Tool settings are unavailable."));
  await mount();
  expect(alerts()).toEqual(["The permission settings could not be read. Tool settings are unavailable."]);
  expect(selects()).toEqual([]);
});

it("shows the code a new browser signs in with, when asked", async () => {
  vi.spyOn(transport, "getToolSettings").mockResolvedValue(ASK_ALL);
  const code = vi.spyOn(transport, "getSignInCode").mockResolvedValueOnce("ABCD-EFGH").mockRejectedValueOnce(new Error("unreachable"));
  await mount();
  expect(code).not.toHaveBeenCalled();
  expect(doc.body.textContent).not.toContain("ABCD-EFGH");
  const press = async () => {
    act(() => (reactProps(toggle("settings-sign-in-show")) as unknown as { onClick: () => void }).onClick());
    await flush();
  };
  await press();
  expect(toggle("settings-sign-in-code").textContent).toBe("ABCD-EFGH");
  await press();
  expect(alerts()).toEqual(["unreachable"]);
});
