import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TaskVisualProofStatus } from "../../../../shared/contracts/visual-proof";
import * as http from "../transport/http";
import * as transport from "../transport/visualProof";
import type { ShownImage } from "./chatShared";
import { VisualProofStrip, hasCurrentVisualProof, useTaskVisualProof } from "./VisualProof";
import { TestNode, findOne, findOptional, installTestDom } from "./testDom";

const NONE: TaskVisualProofStatus = { eligible: true, skipReason: null, capturing: false, capture: null };
const CAPTURED: TaskVisualProofStatus = {
  ...NONE,
  capture: {
    commitSha: "9d2f4a6c8e0b1d3f", capturedAt: "2026-01-01T00:00:00.000Z", ok: true, stale: false, detail: null, log: "",
    shots: [
      { name: "01-order-summary.png", caption: "Order summary", bytes: 10 },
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

function Harness({ sessionId, refreshKey, lane, readOnly }: { sessionId: string; refreshKey: string; lane?: "fast" | "standard"; readOnly?: boolean }) {
  const proof = useTaskVisualProof("alpha", sessionId, { enabled: true, refreshKey });
  return <VisualProofStrip proof={proof} lane={lane} readOnly={readOnly} onOpenImage={(image) => opened.push(image)} />;
}

function mount(props: { sessionId?: string; refreshKey?: string; lane?: "fast" | "standard"; readOnly?: boolean } = {}) {
  root ??= createRoot(container as unknown as Element);
  act(() => root!.render(<Harness sessionId={props.sessionId ?? "sess-1"} refreshKey={props.refreshKey ?? "head-1"} lane={props.lane} readOnly={props.readOnly} />));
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

it("shows nothing for a task that has no screenshots and is not due any", async () => {
  vi.spyOn(transport, "fetchVisualProof").mockResolvedValue({ eligible: false, skipReason: "no-script", capturing: false, capture: null });
  mount();
  await flush();
  expect(maybe("visual-proof")).toBeUndefined();
});

it("shows the kept screenshots with their commit, and opens one full size", async () => {
  vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(CAPTURED);
  mount();
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("current");
  expect(byTestId("visual-proof-meta").textContent).toBe("2 screenshots · commit 9d2f4a6");
  expect(maybe("visual-proof-fast-note")).toBeUndefined();
  expect(byTestId("visual-proof-shot-1").textContent).toBe("Narrow");
  // Each image is fetched with the bearer token and shown from an object URL.
  expect(vi.mocked(transport.fetchVisualProofImage).mock.calls.map((call) => call[2])).toEqual(["01-order-summary.png", "02-narrow.png"]);
  click(byTestId("visual-proof-shot-0"));
  expect(opened).toEqual([{ src: `blob:${"01-order-summary.png".length}`, name: "Order summary" }]);
});

it("says on the Fast lane that the screenshots stand in for a review, only while they are current", async () => {
  const read = vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(CAPTURED);
  mount({ lane: "fast" });
  await flush();
  expect(byTestId("visual-proof-fast-note").textContent).toContain("Run Review is still one click away");

  read.mockResolvedValue({ ...CAPTURED, capture: { ...CAPTURED.capture!, stale: true } });
  mount({ lane: "fast", refreshKey: "head-2" });
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("stale");
  expect(byTestId("visual-proof-stale").textContent).toBe("Older commit");
  expect(maybe("visual-proof-fast-note")).toBeUndefined();
});

it("follows a capture while it runs and reads again when the task commits", async () => {
  vi.useFakeTimers();
  const read = vi.spyOn(transport, "fetchVisualProof").mockResolvedValue({ ...NONE, capturing: true });
  mount();
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("capturing");
  expect(byTestId("visual-proof-meta").textContent).toBe("Capturing…");
  expect(maybe("visual-proof-capture")).toBeUndefined();

  read.mockResolvedValue(CAPTURED);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("current");

  const before = read.mock.calls.length;
  mount({ refreshKey: "head-2" });
  await flush();
  expect(read.mock.calls.length).toBeGreaterThan(before);
});

it("captures again on a click and reports a refusal", async () => {
  vi.spyOn(transport, "fetchVisualProof").mockResolvedValue(NONE);
  const capture = vi.spyOn(transport, "captureVisualProof").mockResolvedValue({ ...NONE, capturing: true });
  mount();
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("none");
  expect(byTestId("visual-proof-capture").textContent).toBe("Capture");
  click(byTestId("visual-proof-capture"));
  await flush();
  expect(capture).toHaveBeenCalledWith("alpha", "sess-1");

  capture.mockRejectedValue(new Error("The task's copy cannot be reached right now."));
  vi.mocked(transport.fetchVisualProof).mockResolvedValue(CAPTURED);
  mount({ refreshKey: "head-2" });
  await flush();
  click(byTestId("visual-proof-capture"));
  await flush();
  expect(byTestId("visual-proof-error").textContent).toBe("The task's copy cannot be reached right now.");
});

it("shows why a capture failed, with the script's output, and takes no new capture on a merged task", async () => {
  vi.spyOn(transport, "fetchVisualProof").mockResolvedValue({
    ...NONE,
    capture: { commitSha: "9d2f4a6c8e0b", capturedAt: "2026-01-01T00:00:00.000Z", ok: false, stale: false, detail: "The review:ui script ended with exit code 1.", log: "No Chrome or Edge was found.", shots: [] },
  });
  mount({ readOnly: true });
  await flush();
  expect(byTestId("visual-proof").getAttribute("data-state")).toBe("failed");
  expect(byTestId("visual-proof-detail").textContent).toBe("The review:ui script ended with exit code 1.");
  expect(byTestId("visual-proof-log").textContent).toBe("No Chrome or Edge was found.");
  expect(maybe("visual-proof-capture")).toBeUndefined();
});

it("counts only a clean capture of the current commit as proof", () => {
  expect(hasCurrentVisualProof(CAPTURED)).toBe(true);
  expect(hasCurrentVisualProof(NONE)).toBe(false);
  expect(hasCurrentVisualProof({ ...CAPTURED, capture: { ...CAPTURED.capture!, stale: true } })).toBe(false);
  expect(hasCurrentVisualProof({ ...CAPTURED, capture: { ...CAPTURED.capture!, ok: false } })).toBe(false);
  expect(hasCurrentVisualProof(null)).toBe(false);
});

it("reads status with a GET, captures with a POST naming the task, and fetches an image by name", async () => {
  vi.restoreAllMocks();
  const request = vi.spyOn(http, "requestBridge").mockImplementation(async () => new Response(JSON.stringify({ ok: true, ...CAPTURED })));
  expect((await transport.fetchVisualProof("alpha", "sess 1")).capture?.shots).toHaveLength(2);
  expect(String(request.mock.calls[0]![0])).toMatch(/\/project-chat\/visual-proof\?project=alpha&session=sess\+1$/);
  await transport.captureVisualProof("alpha", "s");
  expect(String(request.mock.calls[1]![0])).toMatch(/\/project-chat\/visual-proof\/capture$/);
  expect(request.mock.calls[1]![1]).toMatchObject({ method: "POST", body: JSON.stringify({ project: "alpha", session: "s" }) });
  await transport.fetchVisualProofImage("alpha", "s", "01-a.png");
  expect(String(request.mock.calls[2]![0])).toMatch(/\/visual-proof\/image\?project=alpha&session=s&name=01-a\.png$/);

  request.mockResolvedValue(new Response(JSON.stringify({ ok: true })));
  await expect(transport.fetchVisualProof("alpha", "s")).rejects.toThrow("Invalid visual proof response");
});
