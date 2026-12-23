import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectSettings } from "../../../../shared/contracts/project-settings";
import { findAll, findOne, installTestDom, type TestNode } from "../chat/testDom";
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

async function mount(initial: ProjectSettings, inventory?: unknown, hasStoredOverrides = false) {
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
    if (url.endsWith("/review/settings")) return Response.json({ instructions: "Check migrations." });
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

it("shows the policy primary, filters disabled accounts and sends the chosen public ID", async () => {
  const policies = ["claude", "codex"].map(provider => ({
    provider, primary: provider + "_personal", fallbackOrder: [], automaticFallback: false,
  }));
  const ui = await mount({}, {
    policy: { schemaVersion: 1, revision: 1, enabled: true, policies },
    accounts: [
      { id: "claude_personal", label: "Primary login", state: "ready" },
      { id: "claude_work", label: "Team login", state: "ready" },
      { id: "claude_work_2", label: "Disabled login", state: "disabled" },
    ].map(row => ({ ...row, provider: "claude", checkedAt: null, resetAt: null, identityVerified: true })),
  });
  await ui.click("Accounts");
  expect(ui.field("Claude").textContent).toContain("Inherit · Primary login");
  expect(ui.field("Claude").textContent).toContain("Team login");
  expect(ui.field("Claude").textContent).not.toContain("Disabled login");
  await ui.change("Claude", "claude_work");
  await ui.save();
  expect(ui.patch).toHaveBeenCalledWith({ accounts: { claude: "claude_work" } });
});

it("can clear a stale provider independently and keeps edits on a refused save", async () => {
  const ui = await mount({ accounts: { claude: "removed", codex: "another" } });
  await ui.click("Accounts");
  expect(ui.container.textContent).toContain("Unavailable · removed");
  await ui.change("Claude", "");
  ui.patch.mockRejectedValueOnce(new Error("Write failed"));
  await ui.save();
  expect(ui.container.textContent).toContain("Write failed");
  expect(ui.leaveGuard.current).toBeTruthy();
  expect(ui.onSaved).not.toHaveBeenCalled();
  await ui.save();
  expect(ui.patch).toHaveBeenLastCalledWith({ accounts: { claude: null } });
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
  const ui = await mount({ reviewInstructions: { mode: "override", text: "Local" }, accounts: { codex: "old" } });
  ui.patch.mockResolvedValueOnce({});
  await ui.click("Reset to global");
  expect(ui.patch).toHaveBeenCalledWith({
    accounts: null, automation: null, task: null, projectChat: null, reviewLane: null, reviewInstructions: null,
    baseBranch: null, gateCommand: null, previewCommand: null, terminalShell: null,
  });
  expect(ui.container.textContent).toContain("Check migrations.");
  expect(ui.button("Reset to global").disabled).toBe(true);
});
