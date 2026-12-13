import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof";
import * as http from "../transport/http";
import * as transport from "../transport/visualProof";
import * as visibility from "../visibility";
import type { ShownImage } from "./chatShared";
import { VisualProofStrip, hasCurrentVisualProof, useTaskVisualProof } from "./VisualProof";
import { TestNode, findOne, findOptional, installTestDom } from "./testDom";

const NONE: TaskVisualProofStatus = { capture: null };
const CAPTURED: TaskVisualProofStatus = {
  capture: {
    commitSha: "9d2f4a6c8e0b1d3f", capturedAt: "2026-01-01T00:00:00.000Z", stale: false,
    shots: [
      { name: "01-sidebar-hover.png", caption: "Sidebar hover", bytes: 10 },
      { name: "02-narrow.png", caption: "Narrow", bytes: 10 },
    ],
  },
};

let container: TestNode;
let root: Root | null = null;
let opened: ShownImage[];

const byTestId = (id: string) => findOne(container, (node) => node.getAttribute("data-testid") === id);
const maybe = (id: string) => findOptional(container, (node) => node.getAttribute("data-testid") === id);

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) await act(async () => { await Promise.resolve(); });
}

function click(node: TestNode) {
  act(() => { node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); });
}

function Harness({ sessionId, refreshKey, lane }: { sessionId: string; refreshKey: string; lane?: "fast" | "standard" }) {
  const proof = useTaskVisualProof("alpha", sessionId, { enabled: true, refreshKey });
  return <VisualProofStrip proof={proof} lane={lane} onOpenImage={(image) => opened.push(image)} />;
}

function mount(props: { sessionId?: string; refreshKey?: string; lane?: "fast" | "standard" } = {}) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(<Harness sessionId={props.sessionId ?? "sess-1"} refreshKey={props.refreshKey ?? "head-1"} lane={props.lane} />));
}

beforeEach(() => {
  ({ container } = installTestDom(new Map()));
  opened = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => `blob:${(blob as Blob).size}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(transport, "fetchVisualProofImage").mockImplementation(async (_project, _session, name) => new Blob([name]));
});

afterEach(async () => {
  if (root) act(() => root?.unmount());
  root = null;
  await flush(2);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("shows nothing at all for a task without screenshots: no placeholder and no button", async () => {
  vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(NONE);
  mount();
  await flush();
  expect(maybe("visual-proof")).toBeUndefined();
  expect(container.textContent).toBe("");
});

it("shows the kept screenshots with their commit, and opens one full size", async () => {
  vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(CAPTURED);
  mount();
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("current");
  expect(byTestId("visual-proof-meta").textContent).toBe("2 screenshots · commit 9d2f4a6");
  expect(maybe("visual-proof-fast-note")).toBeUndefined();
  expect(maybe("visual-proof-stale")).toBeUndefined();
  expect(byTestId("visual-proof-shot-1").textContent).toBe("Narrow");
  // Each image is fetched with the bearer token and shown from an object URL.
  expect(vi.mocked(transport.fetchVisualProofImage).mock.calls.map((call) => call[2])).toEqual(["01-sidebar-hover.png", "02-narrow.png"]);
  click(byTestId("visual-proof-shot-0"));
  expect(opened).toEqual([{ src: `blob:${"01-sidebar-hover.png".length}`, name: "Sidebar hover" }]);
  // Nothing to run and nothing running: the screenshots are whatever the task's session saved.
  expect(maybe("visual-proof-capture")).toBeUndefined();
  expect(maybe("visual-proof-log")).toBeUndefined();
  expect(byTestId("visual-proof").textContent).not.toMatch(/Captur|review:ui/);
});

it("says on the Fast lane that the screenshots stand in for a review, only while they are current", async () => {
  const read = vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(CAPTURED);
  mount({ lane: "fast" });
  await flush();
  expect(byTestId("visual-proof-fast-note").textContent).toContain("Run Review is still one click away");

  read.mockResolvedValue({ capture: { ...CAPTURED.capture!, stale: true } });
  mount({ lane: "fast", refreshKey: "head-2" });
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("stale");
  expect(byTestId("visual-proof-stale").textContent).toBe("Older commit");
  expect(maybe("visual-proof-fast-note")).toBeUndefined();
});

it("reads again when the task commits or its turn ends, once more a moment later, and never polls", async () => {
  vi.useFakeTimers();
  const read = vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(NONE);
  mount();
  await flush();
  expect(read).toHaveBeenCalledTimes(1);
  expect(maybe("visual-proof")).toBeUndefined();

  // The Bridge takes the screenshots in just after the turn ends: the follow-up read finds them.
  read.mockResolvedValue(CAPTURED);
  await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("current");

  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  await flush();
  expect(read).toHaveBeenCalledTimes(2);

  mount({ refreshKey: "head-2" });
  await flush();
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
  await flush();
  expect(read).toHaveBeenCalledTimes(4);
});

it("reads again when the page is looked at again", async () => {
  const read = vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(NONE);
  let resume: Parameters<typeof visibility.onPageResume>[0] | undefined;
  vi.spyOn(visibility, "onPageResume").mockImplementation((callback) => { resume = callback; return () => {}; });
  mount();
  await flush();
  const before = read.mock.calls.length;
  read.mockResolvedValue(CAPTURED);
  act(() => resume?.({} as never));
  await flush();
  expect(read.mock.calls.length).toBe(before + 1);
  expect(byTestId("visual-proof-meta").textContent).toContain("2 screenshots");
});

it("does not show one task's screenshots on another", async () => {
  const read = vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(CAPTURED);
  mount();
  await flush();
  expect(maybe("visual-proof")).toBeDefined();
  read.mockReturnValue(new Promise(() => {}));
  mount({ sessionId: "sess-2" });
  await flush();
  expect(maybe("visual-proof")).toBeUndefined();
});

it("counts only screenshots of the current commit as proof", () => {
  expect(hasCurrentVisualProof(CAPTURED)).toBe(true);
  expect(hasCurrentVisualProof(NONE)).toBe(false);
  expect(hasCurrentVisualProof({ capture: { ...CAPTURED.capture!, stale: true } })).toBe(false);
  expect(hasCurrentVisualProof({ capture: { ...CAPTURED.capture!, shots: [] } })).toBe(false);
  expect(hasCurrentVisualProof(null)).toBe(false);
});

it("reads status with a GET and fetches an image by name; there is no capture call", async () => {
  vi.restoreAllMocks();
  const request = vi.spyOn(http, "requestBridge").mockImplementation(async () => new Response(JSON.stringify({ ok: true, ...CAPTURED })));
  expect((await transport.fetchVisualProof("alpha", "sess 1")).capture?.shots).toHaveLength(2);
  expect(String(request.mock.calls[0]![0])).toMatch(/\/project-chat\/visual-proof\?project=alpha&session=sess\+1$/);
  expect(request.mock.calls[0]![1]).not.toHaveProperty("method");
  await transport.fetchVisualProofImage("alpha", "s", "01-a.png");
  expect(String(request.mock.calls[1]![0])).toMatch(/\/visual-proof\/image\?project=alpha&session=s&name=01-a\.png$/);
  expect(Object.keys(transport)).not.toContain("captureVisualProof");

  request.mockResolvedValue(new Response(JSON.stringify({ ok: true, capture: null })));
  expect(await transport.fetchVisualProof("alpha", "s")).toMatchObject({ capture: null });
  request.mockResolvedValue(new Response(JSON.stringify({ ok: true })));
  await expect(transport.fetchVisualProof("alpha", "s")).rejects.toThrow("Invalid visual proof response");
});
