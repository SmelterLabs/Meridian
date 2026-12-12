import { afterEach, expect, it, vi } from "vitest";
import * as http from "./http";
import { fetchTaskPreview, startTaskPreview, stopTaskPreview } from "./preview";

const READY = {
  ok: true, state: "ready", url: "http://localhost:41000/", port: 41000, command: "pnpm dev", commandSource: "settings",
  startedAt: "2026-01-01T00:00:00.000Z", detail: null, log: "",
};

afterEach(() => vi.restoreAllMocks());

it("reads status with a GET and starts and stops with a POST naming the task", async () => {
  const request = vi.spyOn(http, "requestBridge").mockImplementation(async () => new Response(JSON.stringify(READY)));
  expect((await fetchTaskPreview("alpha", "sess 1")).url).toBe("http://localhost:41000/");
  expect(String(request.mock.calls[0]![0])).toMatch(/\/project-chat\/preview\/status\?project=alpha&session=sess\+1$/);
  expect(request.mock.calls[0]![1].method).toBeUndefined();

  await startTaskPreview("alpha", "s");
  await stopTaskPreview("alpha", "s");
  expect(request.mock.calls.slice(1).map(([url, init]) => [String(url).split("/").pop(), init.method, init.body])).toEqual([
    ["start", "POST", JSON.stringify({ project: "alpha", session: "s" })],
    ["stop", "POST", JSON.stringify({ project: "alpha", session: "s" })],
  ]);
});

it("rejects an answer that is not a preview status", async () => {
  vi.spyOn(http, "requestBridge").mockResolvedValue(new Response(JSON.stringify({ ok: true, state: "warming" })));
  await expect(fetchTaskPreview("alpha", "s")).rejects.toThrow("Invalid preview response");
});
