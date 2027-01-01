import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TestDocument, TestNode, findAll, findOne, installTestDom } from "../chat/testDom";
import * as sessions from "../transport/browserSessions";
import type { BrowserSession } from "../transport/browserSessions";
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

const device = (id: string, label: string, minutesAgo: number, current = false): BrowserSession => ({
  id, label, current, createdAt: "2026-01-01T00:00:00.000Z", lastSeenAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});
const THIS_PC = device("pc", "Chrome on Windows (this computer)", 0, true);
const PHONE = device("phone", "Safari on iPhone (remote)", 125);
const TABLET = device("tablet", "Firefox on Android (remote)", 60 * 24 * 3);
const devices = () => findAll(doc.body, (node) => node.getAttribute("data-testid") === "settings-device").map((node) => node.textContent);
const button = (name: string) => findOne(doc.body, (node) => node.tagName === "BUTTON" && (node.getAttribute("aria-label") ?? node.textContent) === name);
async function click(node: TestNode) {
  act(() => (reactProps(node) as unknown as { onClick: () => void }).onClick());
  await flush();
}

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
  vi.spyOn(sessions, "getBrowserSessions").mockResolvedValue([THIS_PC]);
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

describe("the signed-in devices", () => {
  beforeEach(() => {
    vi.spyOn(transport, "getToolSettings").mockResolvedValue(ASK_ALL);
    vi.mocked(sessions.getBrowserSessions).mockResolvedValue([THIS_PC, PHONE, TABLET]);
  });

  it("lists each with when it was last active, and marks this browser", async () => {
    await mount();
    expect(devices()).toEqual([
      "Chrome on Windows (this computer)This browserLast active just nowSign out",
      "Safari on iPhone (remote)Last active 2 hours agoSign out",
      "Firefox on Android (remote)Last active 3 days agoSign out",
    ]);
  });

  it("signs one out at once and shows who is left", async () => {
    const revoke = vi.spyOn(sessions, "revokeBrowserSessions").mockResolvedValue([THIS_PC, TABLET]);
    await mount();
    await click(button("Sign out Safari on iPhone (remote)"));
    expect(revoke.mock.calls).toEqual([[{ id: "phone" }]]);
    expect(devices()).toHaveLength(2);
    expect(doc.body.textContent).not.toContain("iPhone");
  });

  it("signs out all the others, and offers that only while there are others", async () => {
    const revoke = vi.spyOn(sessions, "revokeBrowserSessions").mockResolvedValue([THIS_PC]);
    await mount();
    await click(button("Sign out all other devices"));
    expect(revoke.mock.calls).toEqual([[{ allOther: true }]]);
    expect(devices()).toHaveLength(1);
    expect(doc.body.textContent).not.toContain("Sign out all other devices");
  });

  it("asks before it signs this browser out, and then starts the page again", async () => {
    const revoke = vi.spyOn(sessions, "revokeBrowserSessions").mockResolvedValue([PHONE, TABLET]);
    const reload = vi.fn();
    (window as unknown as { location: unknown }).location = { reload };
    await mount();
    const own = "Sign out Chrome on Windows (this computer), this browser";
    await click(button(own));
    expect(doc.body.textContent).toContain("Sign out this browser?");
    await click(button("Cancel"));
    expect(revoke).not.toHaveBeenCalled();
    await click(button(own));
    await click(findAll(doc.body, (node) => node.tagName === "BUTTON" && node.textContent === "Sign out" && !node.getAttribute("aria-label")).at(-1)!);
    expect(revoke.mock.calls).toEqual([[{ id: "pc" }]]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("says so when a sign-out failed, and shows the list as it is then", async () => {
    vi.spyOn(sessions, "revokeBrowserSessions").mockRejectedValue(new Error("Signed out now, but Meridian could not save that."));
    await mount();
    vi.mocked(sessions.getBrowserSessions).mockResolvedValue([THIS_PC, TABLET]);
    await click(button("Sign out Safari on iPhone (remote)"));
    expect(alerts()).toEqual(["Signed out now, but Meridian could not save that."]);
    expect(devices()).toHaveLength(2);
  });

  it("does not let a list read before a sign-out bring the device back", async () => {
    let answer!: (list: BrowserSession[]) => void;
    vi.mocked(sessions.getBrowserSessions).mockResolvedValueOnce([THIS_PC, PHONE]);
    await mount();
    vi.mocked(sessions.getBrowserSessions).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    act(() => doc.dispatchEvent(new Event("visibilitychange")));
    vi.spyOn(sessions, "revokeBrowserSessions").mockResolvedValue([THIS_PC]);
    await click(button("Sign out Safari on iPhone (remote)"));
    answer([THIS_PC, PHONE]);
    await flush();
    expect(devices()).toHaveLength(1);
  });

  it("says so when the list cannot be read, and keeps the other settings", async () => {
    vi.mocked(sessions.getBrowserSessions).mockRejectedValue(new Error("The Bridge is away."));
    await mount();
    expect(alerts()).toEqual(["The signed-in devices could not be read: The Bridge is away."]);
    expect(selects()).toHaveLength(6);
  });
});
