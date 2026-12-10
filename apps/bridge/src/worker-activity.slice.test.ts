import { expect, it } from "vitest";
import { createWorkerActivityStore } from "./worker-activity.js";

it("validates slice strings before mutating the execution", () => {
  const store = createWorkerActivityStore();
  for (const slice of [null, "R-G2", {}, { id: 2, title: "Title" }, { id: "R-G2", title: "x".repeat(201) },
    { id: "x".repeat(25), title: "Title" }, { id: "R-G2", title: "bad\ntext" }, { id: "", title: "Title" }]) {
    expect(store.begin("s", { slice } as any).status).toBe(400);
  }
  expect(store.snapshot().activities).toEqual([]);
});

it("bounds non-BMP slice text in UTF-16 units, matching the PM helper", () => {
  const store = createWorkerActivityStore();
  const emoji = "\u{1f600}";
  expect(store.begin("at-limit", { slice: { id: emoji.repeat(12), title: emoji.repeat(100) } }).status).toBe(200);
  expect(store.begin("long-id", { slice: { id: emoji.repeat(13), title: "Title" } }).status).toBe(400);
  expect(store.begin("long-title", { slice: { id: "F-S", title: emoji.repeat(101) } }).status).toBe(400);
});

it("preserves the slice through correction/report transitions, then clears it on new assignment or respawn", () => {
  const store = createWorkerActivityStore();
  const slice = { id: "R-G2", title: "Runtime build identity" };
  const first = store.begin("s", { slice } as any).body;
  expect(first.activity).toMatchObject({ slice });
  const fix = store.begin("s", { taskId: first.taskId, executionId: first.executionId, revision: first.revision, kind: "fixing" }).body;
  expect(fix.activity).toMatchObject({ slice });
  const id = { sessionId: "s", taskId: fix.taskId, executionId: fix.executionId };
  for (const report of [{ kind: "needs-input", reason: "Decision required" }, { kind: "ready", evidence: "9ec97b9; gates" }, { kind: "reviewing" }]) {
    expect(store.report({ ...id, ...report, revision: store.snapshot().activities[0]!.revision },
      report.kind === "reviewing" ? { pmAuthorized: true } : undefined).body).toMatchObject({ activity: { slice } });
  }
  expect(store.begin("s", { force: true }).body.activity).toMatchObject({ slice: null });
  expect(store.begin("respawn").body.activity).toMatchObject({ slice: null });
});
