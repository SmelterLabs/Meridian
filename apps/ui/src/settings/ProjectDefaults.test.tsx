import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectSettings } from "../../../../shared/contracts/project-settings";
import { findAll, findOne, installTestDom, type TestNode } from "../chat/testDom";
import * as chatClient from "../chat/chatClient";
import * as http from "../transport/http";
import { ProjectDefaults } from "./ProjectDefaults";
import { settingsStoreForTests, type SettingsLeaveGuard } from "./settingsStore";

let root: Root;
afterEach(() => {
  act(() => root.unmount());
  settingsStoreForTests.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(initial: ProjectSettings, inventory?: unknown, hasStoredOverrides = false, review: () => unknown = () => ({ instructions: "Check migrations." })) {
  const { container } = installTestDom(new Map());
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (!inventory) throw new Error("No account inventory");
    return Response.json(inventory);
  }));
  const patch = vi.fn(async (_body: unknown) => initial);
  const leaveGuard: { current: SettingsLeaveGuard | null } = { current: null };
  const onSaved = vi.fn();
  vi.spyOn(http, "requestBridge").mockImplementation(async (url, init) => {
    if (url.endsWith("/projects/settings?project=orchard")) {
      return Response.json(init.method === "PATCH" ? await patch(JSON.parse(String(init.body))) : initial);
    }
    if (url.endsWith("/review/settings")) return Response.json(await review());
    throw new Error("No live inventory");
  });
  root = createRoot(container as unknown as Element);
  await act(async () => root.render(<ProjectDefaults projectKey="orchard" hasStoredOverrides={hasStoredOverrides} leaveGuard={leaveGuard} onSaved={onSaved} />));
  const field = (name: string, index = 0) => findAll(container, node => node.getAttribute("aria-label") === name)[index]!;
  const button = (name: string) => findOne(container, node => node.tagName === "BUTTON" && node.textContent === name);
  async function fire(node: TestNode, handler: string, value = "") {
    const key = Object.keys(node).find(k => k.startsWith("__reactProps$"))!;
    const props = (node as unknown as Record<string, Record<string, (event: unknown) => void>>)[key];
    await act(async () => props[handler]({ currentTarget: { value }, preventDefault() {} }));
  }
  return { container, patch, leaveGuard, onSaved, field, button,
    click: (name: string) => fire(button(name), "onClick"),
    change: (name: string, value: string, index = 0) => fire(field(name, index), "onChange", value),
    save: () => fire(field("Project settings"), "onSubmit"),
  };
}

it("shows inherited values, protects edits across sections and submits only changed fields", async () => {
  const ui = await mount({ baseBranch: "main", reviewLane: "deep" });
  expect(ui.container.textContent).toContain("Check migrations.");
  expect(ui.container.textContent).toContain("Inherited");
  expect(ui.container.textContent).toContain("Override");
  await ui.change("Default review lane", "");
  await ui.change("Custom review instructions", "append");
  await ui.change("Project instructions", "Check rollbacks.");
  await ui.click("Workspace");
  await ui.change("Preview command", "pnpm dev --port {port}");
  await ui.change("Verification command", "pnpm test");
  await ui.change("Terminal shell", "pwsh");
  expect(ui.leaveGuard.current).toBeTypeOf("function");
  expect(ui.patch).not.toHaveBeenCalled();
  await ui.save();
  expect(ui.patch).toHaveBeenCalledWith({
    reviewLane: null, reviewInstructions: { mode: "append", text: "Check rollbacks." },
    gateCommand: "pnpm test", previewCommand: "pnpm dev --port {port}", terminalShell: "pwsh",
  });
  expect(ui.onSaved).toHaveBeenCalledOnce();
  expect(ui.leaveGuard.current).toBeNull();
});

it("clears incompatible task picks while keeping the independent chat settings", async () => {
  const ui = await mount({ task: { cli: "claude", model: "claude:old", effort: "max" }, projectChat: { cli: "codex" } });
  await ui.click("Models");
  await ui.change("CLI", "grok");
  await ui.change("Effort", "medium", 1);
  await ui.save();
  expect(ui.patch).toHaveBeenCalledWith({
    task: { cli: "grok", model: null, effort: null }, projectChat: { effort: "medium" },
  });
});

it("offers no account for a project and keeps a refused save's edits", async () => {
  // Settings read from a Bridge of an earlier version may still carry the retired key.
  const ui = await mount({ accounts: { claude: "removed" }, reviewLane: "deep" } as ProjectSettings);
  expect(findAll(ui.container, node => node.tagName === "BUTTON").map(node => node.textContent)).not.toContain("Accounts");
  await ui.click("Models");
  expect(ui.container.textContent).toContain("Every project runs on the account chosen in Settings → Accounts.");
  await ui.click("Review");
  await ui.change("Default review lane", "fast");
  ui.patch.mockRejectedValueOnce(new Error("Write failed"));
  await ui.save();
  expect(ui.container.textContent).toContain("Write failed");
  expect(ui.leaveGuard.current).toBeTruthy();
  expect(ui.onSaved).not.toHaveBeenCalled();
  await ui.save();
  expect(ui.patch).toHaveBeenLastCalledWith({ reviewLane: "fast" });
});

it("clears whitespace-only commands without turning a blank inherited command into an override", async () => {
  const ui = await mount({ gateCommand: "pnpm test", previewCommand: "pnpm dev" });
  await ui.click("Workspace");
  await ui.change("Verification command", "  ");
  await ui.change("Preview command", " \t ");
  ui.patch.mockResolvedValueOnce({});
  await ui.save();
  expect(ui.patch).toHaveBeenCalledWith({ gateCommand: null, previewCommand: null });
  await ui.change("Verification command", "  ");
  expect(ui.button("Save changes").disabled).toBe(true);
});

it("allows Reset even when none of the stored preferences could be recovered", async () => {
  const ui = await mount({}, undefined, true);
  expect(ui.button("Reset to global").disabled).toBe(false);
  await ui.click("Reset to global");
  expect(ui.patch).toHaveBeenCalledOnce();
});

it("resets every category immediately and shows the inherited result", async () => {
  const ui = await mount({ reviewInstructions: { mode: "override", text: "Local" } });
  ui.patch.mockResolvedValueOnce({});
  await ui.click("Reset to global");
  expect(ui.patch).toHaveBeenCalledWith({
    automation: null, task: null, projectChat: null, reviewLane: null, reviewInstructions: null,
    baseBranch: null, gateCommand: null, previewCommand: null, terminalShell: null,
  });
  expect(ui.container.textContent).toContain("Check migrations.");
  expect(ui.button("Reset to global").disabled).toBe(true);
});

it("opens on the category asked for, and says how many of this project's drafts stay when starting them is turned on", async () => {
  const ui = await mount({});
  const ready = { id: "next", title: "Next", kind: "task", draft: true, draftDependency: "Ready to start", draftStart: { able: true, hold: false, holdBy: "title", state: "ready" } };
  const list = vi.spyOn(chatClient, "listChatSessions").mockResolvedValue([ready] as never);
  await act(async () => root.render(<ProjectDefaults key="again" projectKey="orchard" initialSection="Automation" leaveGuard={ui.leaveGuard} onSaved={ui.onSaved} />));
  const byId = (id: string) => findOne(ui.container, node => node.getAttribute("data-testid") === id);
  const select = byId("automation-autoStartDrafts");
  select.value = "on";
  const key = Object.keys(select).find(k => k.startsWith("__reactProps$"))!;
  await act(async () => (select as unknown as Record<string, { onChange(event: unknown): void }>)[key]!.onChange({ target: select, currentTarget: select }));
  expect(byId("automation-ready-drafts").textContent).toBe("Drafts that are already ready stay for you to start. There is 1 now.");
  expect(list.mock.calls).toEqual([["orchard"]]);
  await ui.save();
  expect(ui.patch).toHaveBeenCalledWith({ automation: { autoStartDrafts: "on" } });
});

it("offers a merge without checks as a plain Off or On, off unless the project says so, and clears it when it goes back to Off", async () => {
  const ui = await mount({});
  const byId = (id: string) => findOne(ui.container, node => node.getAttribute("data-testid") === id);
  const pick = async (value: string) => {
    const select = byId("automation-mergeWithoutChecks");
    select.value = value;
    const key = Object.keys(select).find(k => k.startsWith("__reactProps$"))!;
    await act(async () => (select as unknown as Record<string, { onChange(event: unknown): void }>)[key]!.onChange({ target: select, currentTarget: select }));
  };
  await ui.click("Automation");
  // Shown although Merge automatically is off: it also decides for Ship & Merge. There is no default to follow.
  expect(byId("automation-mergeWithoutChecks").textContent).toBe("OffOn");
  await pick("on");
  ui.patch.mockResolvedValueOnce({ automation: { mergeWithoutChecks: "on" } });
  await ui.save();
  expect(ui.patch).toHaveBeenLastCalledWith({ automation: { mergeWithoutChecks: "on" } });
  await pick("off");
  await ui.save();
  expect(ui.patch).toHaveBeenLastCalledWith({ automation: { mergeWithoutChecks: null } });
});

it("says nothing of ready drafts when the install's values arrive after the project's, only when starting them is chosen", async () => {
  let arrive!: (settings: unknown) => void;
  const late = new Promise(resolve => { arrive = resolve; });
  const ui = await mount({}, undefined, false, () => late);
  const list = vi.spyOn(chatClient, "listChatSessions").mockResolvedValue([]);
  await ui.click("Automation");
  const byId = (id: string) => findAll(ui.container, node => node.getAttribute("data-testid") === id)[0];
  const pick = async (value: string) => {
    const select = byId("automation-autoStartDrafts")!;
    select.value = value;
    const key = Object.keys(select).find(k => k.startsWith("__reactProps$"))!;
    await act(async () => (select as unknown as Record<string, { onChange(event: unknown): void }>)[key]!.onChange({ target: select, currentTarget: select }));
  };
  await act(async () => { arrive({ instructions: "", automation: { autoStartDrafts: "on" } }); await late; });
  expect(byId("automation-autoStartDrafts")!.textContent).toContain("Use default · On");
  expect(byId("automation-ready-drafts")).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
  // Off and back to the install's "on" is the person turning it on.
  await pick("off");
  expect(byId("automation-ready-drafts")).toBeUndefined();
  await pick("");
  expect(byId("automation-ready-drafts")!.textContent).toContain("Drafts that are already ready stay for you to start.");
  expect(list.mock.calls).toEqual([["orchard"]]);
});
