import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as httpTransport from "../transport/http";
import * as chatClient from "./chatClient";
import { ProjectChat } from "./ProjectChat";
import { TestDocument, TestNode, findAll, findOne, findOptional, installTestDom } from "./testDom";

/* A Grouped Plan Run's sidebar row: the step count, the chevron that opens its steps and the X each have their
   own place at the right end of the row, and a click on one does only that one's job. Where they sit on screen
   is measured in a real browser by the sidebar checks of `pnpm review:ui`. */

const PROJECT = { key: "project-a", name: "Project A", folder: "C:/Projects/A" };
const DRAFT_PLAN = "Gift cards";
const LIVE_PLAN = "Saved addresses";

function summary(overrides: Partial<chatClient.ChatSessionSummary>): chatClient.ChatSessionSummary {
  return {
    id: "main", title: "Project chat", model: "codex:gpt", provider: "codex", kind: "project-chat",
    branch: null, folder: null, running: false, commits: 0, pr: null, landed: false,
    createdAt: "2026-01-05T10:00:00Z", updatedAt: "2026-01-05T10:00:00Z",
    ...overrides,
  };
}

function plan(state: "idle" | "paused", titles: string[], done = 0): NonNullable<chatClient.ChatSessionSummary["plan"]> {
  return {
    state, currentStepIndex: done,
    steps: titles.map((title, index) => ({
      id: `step-${index + 1}`, title, prompt: `${title}.`, status: index < done ? "done" as const : "pending" as const,
    })),
  };
}

const draftPlan = summary({
  id: "plan-draft", title: DRAFT_PLAN, kind: "task", draft: true, draftPrompt: "Add gift cards.",
  plan: plan("idle", ["Model", "Purchase", "Email", "Redeem", "Balance", "Refunds"]),
});
const livePlan = summary({
  id: "plan-live", title: LIVE_PLAN, kind: "task", branch: "task/saved-addresses", folder: "C:/Tasks/project-a/saved-addresses",
  plan: plan("paused", ["Address book", "Picker", "Default address"], 1),
});

let container: TestNode;
let doc: TestDocument;
let root: Root | null = null;
const storageMap = new Map<string, string>();
let closeSpy: MockInstance<typeof chatClient.closeChatSession>;
let startSpy: MockInstance<typeof chatClient.startDraftSession>;

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

beforeEach(async () => {
  storageMap.clear();
  ({ container, doc } = installTestDom(storageMap));
  vi.spyOn(chatClient, "listChatSessions").mockImplementation(async () => [summary({}), draftPlan, livePlan]);
  closeSpy = vi.spyOn(chatClient, "closeChatSession").mockImplementation(() => new Promise(() => {}));
  startSpy = vi.spyOn(chatClient, "startDraftSession").mockImplementation(() => new Promise(() => {}));
  vi.spyOn(httpTransport, "requestBridge").mockImplementation(async (url) => (
    String(url).endsWith("/projects")
      ? Response.json([PROJECT])
      // Every conversation stream stays open and silent: nothing here depends on a transcript.
      : new Response(new ReadableStream<Uint8Array>({ start: () => {} }))
  ));
  root = createRoot(container as unknown as Element);
  act(() => root!.render(<ProjectChat mode="main" onClose={() => {}} />));
  await flush();
});

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  await flush(2);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const hasClass = (name: string) => (node: TestNode) => (node.getAttribute("class") ?? "").split(" ").includes(name);
const labelled = (label: string) => (node: TestNode) => node.getAttribute("aria-label") === label;
const row = (title: string) => findOne(container, (node) => node.tagName === "LI" && hasClass("project-chat-task")(node) && node.textContent.includes(title));
const rowButton = (title: string) => findOne(row(title), (node) => node.getAttribute("class") === "project-chat-session");
const endSlot = (title: string) => findOne(row(title), hasClass("project-chat-row-end"));
const chip = (title: string) => findOne(row(title), hasClass("project-chat-plan-badge"));
const chevron = (title: string) => findOne(row(title), hasClass("project-chat-plan-toggle"));
const closeButton = (title: string) => findOne(row(title), hasClass("project-chat-session-close"));
const drawer = (title: string) => findOptional(row(title), hasClass("project-chat-plan-drawer"));
const selected = () => findAll(container, (node) => node.getAttribute("aria-current") === "true");
const confirmDialog = () => findOptional(doc.body, (node) => node.getAttribute("role") === "alertdialog");
const editor = () => findOptional(container, labelled("Draft task editor"));
const click = async (node: TestNode) => {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
  await flush();
};

describe.each([
  ["draft", DRAFT_PLAN, "0/6"],
  ["live", LIVE_PLAN, "1/3"],
])("a %s plan's sidebar row", (_kind, title, progress) => {
  it("gives the step count, the chevron and the X each their own place at the row's right end", () => {
    expect(chip(title).textContent).toBe(progress);
    // The count is a label on the row's first line; it is not a button and holds no button.
    expect(findOne(row(title), hasClass("project-chat-row-line1")).contains(chip(title))).toBe(true);
    expect(findAll(chip(title), (node) => node.tagName === "BUTTON")).toHaveLength(0);

    // The chevron and the X are two separate buttons in the row's end slot, which is laid out beside the
    // text: neither is inside the row's own button, and neither is inside the other.
    const slot = endSlot(title);
    expect(findOne(row(title), hasClass("project-chat-session-row")).children).toContain(slot);
    for (const control of [chevron(title), closeButton(title)]) {
      expect(control.tagName).toBe("BUTTON");
      expect(slot.contains(control)).toBe(true);
      expect(rowButton(title).contains(control)).toBe(false);
    }
    expect(chevron(title).contains(closeButton(title))).toBe(false);
    expect(closeButton(title).contains(chevron(title))).toBe(false);
    expect(slot.contains(chip(title))).toBe(false);

    // The X comes before the chevron, so the chevron keeps the outer edge when the X appears on hover.
    const buttons = findAll(slot, (node) => node.tagName === "BUTTON");
    expect(buttons.indexOf(closeButton(title))).toBeLessThan(buttons.indexOf(chevron(title)));
  });

  it("opens and closes the steps from the chevron without selecting, opening or closing the row", async () => {
    const before = selected();
    expect(drawer(title)).toBeUndefined();
    expect(chevron(title).getAttribute("aria-expanded")).toBe("false");

    await click(chevron(title));
    expect(drawer(title)).toBeDefined();
    expect(chevron(title).getAttribute("aria-expanded")).toBe("true");
    expect(findAll(drawer(title)!, (node) => node.tagName === "LI")).toHaveLength(Number(progress.split("/")[1]));

    await click(chevron(title));
    expect(drawer(title)).toBeUndefined();

    expect(selected()).toEqual(before);
    expect(rowButton(title).getAttribute("aria-current")).toBeNull();
    expect(editor()).toBeUndefined();
    expect(confirmDialog()).toBeUndefined();
    expect(closeSpy).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("selects the row from the rest of it, the step count included, without opening the steps", async () => {
    await click(chip(title));
    expect(rowButton(title).getAttribute("aria-current")).toBe("true");
    expect(drawer(title)).toBeUndefined();
    expect(confirmDialog()).toBeUndefined();
    expect(closeSpy).not.toHaveBeenCalled();
  });
});

describe("the X on a plan's sidebar row", () => {
  it("discards a draft plan, as on any draft, without opening its steps or its editor", async () => {
    const before = selected();
    await click(closeButton(DRAFT_PLAN));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith(PROJECT.key, "plan-draft");
    expect(drawer(DRAFT_PLAN)).toBeUndefined();
    expect(editor()).toBeUndefined();
    expect(selected()).toEqual(before);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("asks before closing a live plan, and does not open its steps or select it", async () => {
    const before = selected();
    await click(closeButton(LIVE_PLAN));
    const dialog = confirmDialog()!;
    expect(dialog.textContent).toContain(`Close “${LIVE_PLAN}”?`);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(drawer(LIVE_PLAN)).toBeUndefined();
    expect(selected()).toEqual(before);

    await click(findOne(dialog, hasClass("meridian-confirm-ok")));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy.mock.calls[0]!.slice(0, 2)).toEqual([PROJECT.key, "plan-live"]);
    expect(drawer(LIVE_PLAN)).toBeUndefined();
  });
});
