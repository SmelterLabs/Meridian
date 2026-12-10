import { afterEach, expect, it, vi } from "vitest";
import { applyBridgeActivitySnapshot, dispatchWorkerActivity, getWorkerActivity, _resetWorkerActivityForTests } from "./workerActivity";

afterEach(() => { _resetWorkerActivityForTests(); vi.useRealTimers(); });

it("SampleApp w3: an old working report cannot resurrect a stopped worker on every poll", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-28T02:00:00Z"));
  const rows = Object.assign([{ sessionId: "sampleapp-w3", taskId: "task", executionId: "exec", revision: 1, kind: "working" as const, evidence: null, reportedAt: "2026-09-27T02:38:36Z" }], { epoch: "epoch", snapshotRevision: 1 });
  applyBridgeActivitySnapshot(rows);
  expect(getWorkerActivity("sampleapp-w3").phase).toBe("working");
  dispatchWorkerActivity("sampleapp-w3", { type: "process-dead" });
  expect(getWorkerActivity("sampleapp-w3").phase).toBe("unknown");
  dispatchWorkerActivity("sampleapp-w3", { type: "output" });
  expect(getWorkerActivity("sampleapp-w3").phase).toBe("unknown");
  dispatchWorkerActivity("sampleapp-w3", { type: "silence" });
  applyBridgeActivitySnapshot(rows);
  expect(getWorkerActivity("sampleapp-w3").phase).toBe("unknown");
});

it("an aging working report stays Working; age is observation metadata, never a silence timer", () => {
  // Workers report at kickoff, ready and needs-input only. A busy worker goes
  // minutes without a new report, so demoting Working on age alone would call
  // every busy seat Unknown (docs/specs/2026-10-03-worker-status-truth.md: no
  // silence timer). The observation age is shown beside the badge instead.
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-28T02:00:00Z"));
  const rows = [{ sessionId: "seat", taskId: "task", kind: "working" as const, evidence: null, reportedAt: new Date().toISOString() }];
  applyBridgeActivitySnapshot(rows);
  expect(getWorkerActivity("seat").phase).toBe("working");
  vi.advanceTimersByTime(31000);
  applyBridgeActivitySnapshot(rows);
  expect(getWorkerActivity("seat")).toMatchObject({ phase: "working", explicitWorking: true, readyEvidence: null });
  vi.advanceTimersByTime(10 * 60_000);
  applyBridgeActivitySnapshot(rows);
  expect(getWorkerActivity("seat").phase).toBe("working");
  // Inactivity still never becomes completion.
  expect(getWorkerActivity("seat").readyEvidence).toBeNull();
});
