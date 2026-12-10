import { expect, it, vi } from "vitest";
import { createWorkerActivityStore } from "./worker-activity.js";

it("computes report observation freshness from the Bridge clock without renewing it on polls", () => {
  let clock = new Date("2026-10-03T12:00:00Z");
  const store = createWorkerActivityStore({ now: () => clock });
  const first = store.begin("seat").body;
  store.report({ sessionId: "seat", taskId: first.taskId, executionId: first.executionId, revision: first.revision,
    kind: "ready", evidence: "9ec97b9; tests passed" });
  expect(store.snapshot().activities[0]).toMatchObject({ observedAt: clock.toISOString(), freshness: "fresh" });
  clock = new Date("2026-10-03T12:00:30Z");
  expect(store.snapshot().bridgeTime).toBe(clock.toISOString());
  expect(store.snapshot().activities[0]).toMatchObject({ observedAt: "2026-10-03T12:00:00.000Z", freshness: "stale",
    submission: { evidence: "9ec97b9; tests passed" } });
});
it("keeps a confirmed handoff and its revision stable as freshness ages without writes", () => {
  let clock = new Date("2026-10-03T12:00:00Z");
  const writeFileSync = vi.fn();
  const store = createWorkerActivityStore({ now: () => clock, stateFilePath: "fixture.json",
    fs: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync, renameSync: vi.fn() } });
  const begun = store.begin("s").body;
  const id = { sessionId: "s", taskId: begun.taskId, executionId: begun.executionId };
  store.report({ ...id, revision: begun.revision, kind: "ready", evidence: "9ec97b9; tests" });
  const confirm = { ...id, revision: store.snapshot().activities[0]!.revision, kind: "confirm", evidence: "PM observed stop" };
  const confirmed = store.report(confirm, { pmAuthorized: true });
  expect(store.report(confirm).status).toBe(403);
  const writes = writeFileSync.mock.calls.length;
  clock = new Date("2026-10-03T12:00:31Z");
  expect(store.snapshot()).toMatchObject({ revision: confirmed.body.revision, activities: [{ kind: "ready",
    confidence: "pm-confirmed", freshness: "stale", observedAt: "2026-10-03T12:00:00.000Z" }] });
  expect(writeFileSync).toHaveBeenCalledTimes(writes);
  expect(store.report({ ...id, revision: confirmed.body.revision, kind: "reviewing" }, { pmAuthorized: true }).status).toBe(200);
});
