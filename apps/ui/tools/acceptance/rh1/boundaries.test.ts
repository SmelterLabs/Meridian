import { expect, it } from "vitest";
import { createSequencedTick } from "../../../src/mc/visiblePoll";
import { proveFreshRetirement } from "../../../src/mc/seatPresentation";
import { getWorkerActivitySnapshot } from "../../../src/transport/workerActivity";

it("a stale async response cannot overwrite a newer on-demand result", async () => {
  const pending: (() => void)[] = []; let published = 0;
  const tick = createSequencedTick(async (latest) => { const id = pending.length + 1; await new Promise<void>((resolve) => pending.push(resolve)); if (latest()) published = id; });
  tick.run(); tick.runUnlessInflight(); expect(pending.length).toBe(1);
  tick.run(); expect(pending.length).toBe(1);
  pending[0](); await new Promise((resolve) => setTimeout(resolve, 0)); expect(published).toBe(0);
  expect(pending.length).toBe(2); pending[1](); await new Promise((resolve) => setTimeout(resolve, 0)); expect(published).toBe(2);
});

it("activity HTTP rejects malformed top-level data and preserves authoritative empty semantics", async () => {
  for (const body of [null, {}, { activities: {} }]) {
    await expect(getWorkerActivitySnapshot({ baseUrl: "http://127.0.0.1:1", token: "synthetic", fetchImpl: async () => new Response(JSON.stringify(body)) })).rejects.toThrow("Malformed");
  }
  expect(await getWorkerActivitySnapshot({ baseUrl: "http://127.0.0.1:1", token: "synthetic", fetchImpl: async () => new Response('{"activities":[]}') })).toEqual([]);
});

it("retirement read rejection fails closed and valid empty is allowed", () => {
  expect(proveFreshRetirement({ seat: { id: "w2" }, ptySessions: { status: "rejected", reason: "fixture" } }).ok).toBe(false);
  expect(proveFreshRetirement({ seat: { id: "w2", folder: "C:/fixture/w2" }, ptySessions: { status: "fulfilled", value: [] } })).toEqual({ ok: true, blocked: false });
});

it("malformed PTY elements must not prove safe retirement", () => {
  expect(proveFreshRetirement({ seat: { id: "w2", folder: "C:/fixture/w2" }, ptySessions: { status: "fulfilled", value: [null, { id: 42 }] } }).ok).toBe(false);
});

it("rapid on-demand refreshes bound hanging requests", async () => {
  const pending: (() => void)[] = [];
  const tick = createSequencedTick(() => new Promise<void>((resolve) => pending.push(resolve)));
  try { for (let i = 0; i < 10; i++) tick.run(); expect(pending.length).toBeLessThanOrEqual(1); }
  finally { tick.dispose(); pending.forEach((resolve) => resolve()); await Promise.resolve(); }
});
