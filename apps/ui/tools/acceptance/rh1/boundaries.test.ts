import { expect, it } from "vitest";
import { createSequencedTick } from "../../../src/mc/visiblePoll";

it("a stale async response cannot overwrite a newer on-demand result", async () => {
  const pending: (() => void)[] = []; let published = 0;
  const tick = createSequencedTick(async (latest) => { const id = pending.length + 1; await new Promise<void>((resolve) => pending.push(resolve)); if (latest()) published = id; });
  tick.run(); tick.runUnlessInflight(); expect(pending.length).toBe(1);
  tick.run(); expect(pending.length).toBe(1);
  pending[0](); await new Promise((resolve) => setTimeout(resolve, 0)); expect(published).toBe(0);
  expect(pending.length).toBe(2); pending[1](); await new Promise((resolve) => setTimeout(resolve, 0)); expect(published).toBe(2);
});

it("rapid on-demand refreshes bound hanging requests", async () => {
  const pending: (() => void)[] = [];
  const tick = createSequencedTick(() => new Promise<void>((resolve) => pending.push(resolve)));
  try { for (let i = 0; i < 10; i++) tick.run(); expect(pending.length).toBeLessThanOrEqual(1); }
  finally { tick.dispose(); pending.forEach((resolve) => resolve()); await Promise.resolve(); }
});
