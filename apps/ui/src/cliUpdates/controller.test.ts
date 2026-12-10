import { afterEach, describe, expect, it, vi } from "vitest";
import { CliUpdatesController, type CliUpdatesClient } from "./controller";
import { CLI_IDS, type CliUpdatesSnapshot } from "../transport/cliUpdates";

const snapshot = (running = false): CliUpdatesSnapshot => ({ schema: "meridian-cli-updates/v1", checkedAt: null, running, jobId: null, startedAt: null, finishedAt: null, error: null,
  rows: CLI_IDS.map((id) => ({ id, name: id, version: "1", previousVersion: null, installation: "C:/cli", state: "ready", detail: "Available", canUpdate: true, activeSessions: 0 })) });
function deferred<T>() { let resolve!: (v: T) => void; let reject!: (e: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const settle = async () => { for (let i = 0; i < 8; ++i) await Promise.resolve(); };
function setup() {
  const client = { get: vi.fn<CliUpdatesClient["get"]>().mockResolvedValue(snapshot()), refresh: vi.fn<CliUpdatesClient["refresh"]>().mockResolvedValue(snapshot()), run: vi.fn<CliUpdatesClient["run"]>().mockResolvedValue(snapshot()) };
  return { client, controller: new CliUpdatesController(client) };
}
afterEach(() => vi.useRealTimers());
describe("CLI updates lifecycle", () => {
  it("does no mount or idle polling, opens via GET, and never auto-posts", async () => {
    vi.useFakeTimers(); const { client, controller } = setup(); const unsubscribe = controller.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(5000); expect(client.get).not.toHaveBeenCalled();
    controller.open(); await settle(); await vi.advanceTimersByTimeAsync(5000);
    expect(client.get).toHaveBeenCalledTimes(1); expect(client.run).not.toHaveBeenCalled();
    unsubscribe(); expect(controller.getSnapshot().open).toBe(false);
  });
  it("disables duplicate submissions and preserves partial outcomes", async () => {
    const { client, controller } = setup(); const post = deferred<CliUpdatesSnapshot>(); client.run.mockReturnValue(post.promise);
    controller.open(); await settle(); controller.run(["codex"]); controller.run(); controller.refresh(); await settle();
    expect(client.run).toHaveBeenCalledExactlyOnceWith(["codex"], expect.any(AbortSignal)); expect(client.refresh).not.toHaveBeenCalled();
    const data = snapshot(); post.resolve({ ...data, rows: data.rows.map((row) => ({ ...row, state: row.id === "codex" ? "failed" : "updated", detail: row.id === "codex" ? "Locked binary" : "Installed" })) }); await settle();
    expect(controller.getSnapshot().data?.rows[1].state).toBe("failed"); expect(controller.getSnapshot().data?.rows[0].state).toBe("updated");
  });
  it("blocks unknown safety, no eligible rows, running jobs and untrusted cached data", async () => {
    const { client, controller } = setup(); const data = snapshot();
    client.get.mockResolvedValue({ ...data, error: "Runtime safety unavailable", rows: data.rows.map((row) => ({ ...row, activeSessions: null, canUpdate: false })) });
    controller.open(); await settle(); controller.run(); expect(client.run).not.toHaveBeenCalled();
    client.get.mockResolvedValue({ ...data, rows: data.rows.map((row) => ({ ...row, canUpdate: false })) }); controller.reconcile(); await settle(); controller.run(); expect(client.run).not.toHaveBeenCalled();
    client.get.mockResolvedValue(snapshot(true)); controller.reconcile(); await settle(); controller.run(); controller.refresh(); expect(client.run).not.toHaveBeenCalled(); expect(client.refresh).not.toHaveBeenCalled(); controller.close();
  });
  it("fences older and close/reopen reads even if abort is ignored", async () => {
    const { client, controller } = setup(); const old = deferred<CliUpdatesSnapshot>(); client.get.mockReturnValueOnce(old.promise);
    controller.open(); await settle(); const signal = client.get.mock.calls[0][0]; controller.close(); expect(signal.aborted).toBe(true);
    controller.open(); await settle(); const current = controller.getSnapshot().data;
    old.resolve({ ...snapshot(true), error: "stale" }); await settle(); expect(controller.getSnapshot().data).toBe(current);
    const older = deferred<CliUpdatesSnapshot>(); client.get.mockReturnValueOnce(older.promise); controller.reconcile(); await settle(); controller.reconcile(); await settle(); older.resolve({ ...snapshot(), error: "older" }); await settle(); expect(controller.getSnapshot().error).toBeNull(); controller.close();
  });
  it.each(["resolve", "reject"] as const)("pending POST close/reopen holds admission until %s then GET reconciles", async (outcome) => {
    const { client, controller } = setup(); const post = deferred<CliUpdatesSnapshot>(); client.run.mockReturnValue(post.promise);
    controller.open(); await settle(); controller.run(); await settle(); controller.close(); controller.open(); await settle(); controller.run();
    expect(client.run.mock.calls[0][1].aborted).toBe(true);
    expect(client.run).toHaveBeenCalledTimes(1); expect(controller.canRun()).toBe(false); expect(client.get).toHaveBeenCalledTimes(2);
    if (outcome === "resolve") post.resolve({ ...snapshot(), error: "stale POST" }); else post.reject(new Error("lost response"));
    await settle(); expect(client.get).toHaveBeenCalledTimes(3); expect(controller.getSnapshot().error).toBeNull(); expect(controller.canRun()).toBe(true); controller.close();
  });
  it("uncertain POST failure requires explicit GET reconciliation, never automatically retries", async () => {
    const { client, controller } = setup(); client.run.mockRejectedValue(new Error("lost response")); controller.open(); await settle();
    controller.run(); await settle(); controller.run(); expect(client.run).toHaveBeenCalledTimes(1); expect(controller.getSnapshot().error).toContain("uncertain");
    controller.reconcile(); await settle(); expect(client.get).toHaveBeenCalledTimes(2); expect(controller.canRun()).toBe(true);
  });
  it("failed refresh keeps outcomes visible but disables stale eligibility until a new GET", async () => {
    const { client, controller } = setup(); controller.open(); await settle(); const data = controller.getSnapshot().data;
    client.refresh.mockRejectedValue(new Error("HTTP failure")); controller.refresh(); await settle(); expect(controller.getSnapshot().data).toBe(data); expect(controller.canRun()).toBe(false);
    controller.run(); expect(client.run).not.toHaveBeenCalled(); controller.reconcile(); await settle(); expect(controller.canRun()).toBe(true);
  });
  it("chains one poll after each completed GET, stops on idle/error/close/unmount", async () => {
    vi.useFakeTimers(); const { client, controller } = setup(); client.get.mockResolvedValue(snapshot(true)); const unsubscribe = controller.subscribe(() => {});
    controller.open(); await settle(); expect(vi.getTimerCount()).toBe(1);
    const pending = deferred<CliUpdatesSnapshot>(); client.get.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(1000); await vi.advanceTimersByTimeAsync(5000); expect(client.get).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
    pending.resolve(snapshot()); await settle(); await vi.advanceTimersByTimeAsync(5000); expect(client.get).toHaveBeenCalledTimes(2);
    controller.reconcile(); await settle(); expect(vi.getTimerCount()).toBe(1); controller.close(); expect(vi.getTimerCount()).toBe(0);
    controller.open(); await settle(); unsubscribe(); expect(vi.getTimerCount()).toBe(0); expect(client.get.mock.calls.at(-1)?.[0].aborted).toBe(false);
    client.get.mockRejectedValue(new Error("poll failed")); controller.open(); await settle(); expect(vi.getTimerCount()).toBe(0); expect(controller.canRun()).toBe(false); controller.close();
  });
  it("aborts an outstanding GET when the last subscriber unmounts", async () => {
    const { client, controller } = setup(); client.get.mockReturnValue(deferred<CliUpdatesSnapshot>().promise); const unsubscribe = controller.subscribe(() => {});
    controller.open(); await settle(); unsubscribe(); expect(client.get.mock.calls[0][0].aborted).toBe(true); expect(controller.getSnapshot().open).toBe(false);
  });
  it("aborts a pending POST on unmount, retains uncertainty, and reopens with GET only", async () => {
    const { client, controller } = setup();
    client.run.mockImplementation((_ids, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })));
    const unsubscribe = controller.subscribe(() => {}); controller.open(); await settle(); controller.run(); await settle(); unsubscribe(); await settle();
    expect(client.run.mock.calls[0][1].aborted).toBe(true); expect(controller.getSnapshot().trusted).toBe(false);
    controller.open(); await settle(); expect(client.get).toHaveBeenCalledTimes(2); expect(client.run).toHaveBeenCalledTimes(1); controller.close();
  });
});
