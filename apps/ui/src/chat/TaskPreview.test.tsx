import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskPreviewStatus } from "../../../../shared/contracts/preview";
import * as previewTransport from "../transport/preview";
import { TaskPreviewControl, notifyTaskPreviewChanged, previewFailureMessage } from "./TaskPreview";
import { TestNode, findOne, findOptional, installTestDom } from "./testDom";

const STOPPED: TaskPreviewStatus = {
  state: "stopped", url: null, port: null, command: null, commandSource: null, startedAt: null, detail: null, log: "",
};
const STARTING: TaskPreviewStatus = {
  ...STOPPED, state: "starting", port: 41000, command: "pnpm run dev --port 41000", commandSource: "package.json",
  startedAt: "2026-01-01T00:00:00.000Z", log: "building\n",
};
const READY: TaskPreviewStatus = { ...STARTING, state: "ready", url: "http://localhost:41000/" };

let container: TestNode;
let root: Root | null = null;

const byTestId = (id: string) => findOne(container, (node) => node.getAttribute("data-testid") === id);
const maybe = (id: string) => findOptional(container, (node) => node.getAttribute("data-testid") === id);

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
}

function mount(sessionId = "sess-1") {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(<TaskPreviewControl projectKey="alpha" sessionId={sessionId} />));
}

beforeEach(() => {
  ({ container } = installTestDom(new Map()));
});

afterEach(async () => {
  if (root) act(() => root?.unmount());
  root = null;
  await flush(2);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("offers Preview, never starts one unasked, and links to the server once a click has brought it up", async () => {
  const read = vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue(STOPPED);
  const start = vi.spyOn(previewTransport, "startTaskPreview").mockResolvedValue(STARTING);
  mount();
  await flush();
  expect(byTestId("task-preview").getAttribute("data-state")).toBe("stopped");
  expect(byTestId("task-preview-start").textContent).toBe("Preview");
  expect(maybe("task-preview-pill")).toBeUndefined();
  expect(start).not.toHaveBeenCalled();

  read.mockResolvedValue(READY);
  click(byTestId("task-preview-start"));
  await flush();
  expect(start).toHaveBeenCalledWith("alpha", "sess-1");
  const pill = byTestId("task-preview-pill");
  expect(pill.tagName).toBe("A");
  expect(pill.getAttribute("href")).toBe("http://localhost:41000/");
  expect(pill.getAttribute("target")).toBe("_blank");
  expect(pill.textContent).toBe("localhost:41000");
  expect(byTestId("task-preview-stop").textContent).toBe("Stop preview");
});

it("shows the port while starting and follows the server until it is up", async () => {
  vi.useFakeTimers();
  const read = vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue(STARTING);
  mount();
  await flush();
  expect(byTestId("task-preview-pill").textContent).toBe("Starting on port 41000…");
  expect(byTestId("task-preview-log").textContent).toBe("building\n");

  read.mockResolvedValue(READY);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  await flush();
  expect(byTestId("task-preview-pill").getAttribute("data-state")).toBe("ready");
  expect(maybe("task-preview-log")).toBeUndefined();
});

it("keeps polling after a status read fails, so a brief outage does not freeze the pill", async () => {
  vi.useFakeTimers();
  const read = vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue(STARTING);
  mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(byTestId("task-preview-pill").textContent).toContain("Starting on port 41000");

  read.mockRejectedValueOnce(new Error("Bridge away"));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(byTestId("task-preview-pill").textContent).toContain("Starting on port 41000");

  read.mockResolvedValue(READY);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(byTestId("task-preview-pill").textContent).toContain("localhost:41000");
});

it("stops on click and says why a preview failed, with its output", async () => {
  const read = vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue(READY);
  const stop = vi.spyOn(previewTransport, "stopTaskPreview").mockResolvedValue({ ...STARTING, state: "stopped" });
  mount();
  await flush();
  read.mockResolvedValue({ ...STARTING, state: "stopped" });
  click(byTestId("task-preview-stop"));
  await flush();
  expect(stop).toHaveBeenCalledWith("alpha", "sess-1");
  expect(byTestId("task-preview-start")).toBeDefined();
  expect(maybe("task-preview-pill")).toBeUndefined();

  read.mockResolvedValue({
    ...STARTING, state: "failed", detail: "The preview command ended before a server was listening (exit code 1).", log: "ERR missing script\n",
  });
  vi.spyOn(previewTransport, "startTaskPreview").mockRejectedValue(new Error("No preview command. Set one for this project in Settings → Projects."));
  click(byTestId("task-preview-start"));
  await flush();
  expect(byTestId("task-preview-error").textContent).toContain("No preview command");
  expect(byTestId("task-preview-pill").textContent).toBe("Preview failed");
  expect(byTestId("task-preview-detail").textContent).toContain("exit code 1");
  expect(byTestId("task-preview-log").textContent).toBe("ERR missing script\n");
});

it("does not show one task's preview on another task", async () => {
  vi.spyOn(previewTransport, "fetchTaskPreview").mockImplementation(async (_project, session) =>
    session === "sess-1" ? READY : new Promise<TaskPreviewStatus>(() => {}));
  mount("sess-1");
  await flush();
  expect(byTestId("task-preview-pill").getAttribute("data-state")).toBe("ready");
  mount("sess-2");
  await flush();
  expect(maybe("task-preview-pill")).toBeUndefined();
  expect(byTestId("task-preview-start")).toBeDefined();
});

it("reads the state again when a preview is started from somewhere else, and starts nothing itself", async () => {
  const read = vi.spyOn(previewTransport, "fetchTaskPreview").mockResolvedValue(STOPPED);
  const start = vi.spyOn(previewTransport, "startTaskPreview").mockResolvedValue(STARTING);
  mount();
  await flush();
  expect(byTestId("task-preview").getAttribute("data-state")).toBe("stopped");

  // The task's sidebar menu made the start call; the control is only told that something changed.
  read.mockResolvedValue(READY);
  act(() => notifyTaskPreviewChanged());
  await flush();
  expect(byTestId("task-preview").getAttribute("data-state")).toBe("ready");
  expect(start).not.toHaveBeenCalled();
});

it("words a refused start or stop, keeping what the Bridge said", () => {
  expect(previewFailureMessage(new Error("No preview command for this project."), "start")).toBe("No preview command for this project.");
  expect(previewFailureMessage(new Error("Daemon HTTP 500"), "start")).toBe("Couldn’t start the preview.");
  expect(previewFailureMessage(undefined, "stop")).toBe("Couldn’t stop the preview.");
});
