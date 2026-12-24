import { expectBridgeRetry } from "./auth.fixture";
import { describe, expect, it, vi } from "vitest";
import { CLI_IDS, cancelCliUpdates, getCliUpdates, parseCliUpdatesSnapshot, refreshCliUpdates, runCliUpdates, type CliUpdatesSnapshot } from "./cliUpdates";

function snapshot(): CliUpdatesSnapshot {
  return { schema: "meridian-cli-updates/v1", checkedAt: null, running: false, jobId: null, startedAt: null, finishedAt: null, error: null,
    rows: CLI_IDS.map((id) => ({ id, name: id, version: "1", previousVersion: null, installation: "C:/cli", state: "ready", detail: "Available", canUpdate: true, activeSessions: 0 })) };
}
describe("CLI updates transport", () => {
  it.each([
    [{ hostname: "meridian.example", origin: "https://meridian.example", pathname: "/chat/" }, "https://meridian.example/chat"],
    [{ hostname: "meridian.example", origin: "https://meridian.example", pathname: "/" }, "https://meridian.example"],
    [{ hostname: "localhost", origin: "http://localhost:5173", pathname: "/" }, "http://127.0.0.1:8740"],
    [{ hostname: "127.0.0.1", origin: "http://127.0.0.1:5173", pathname: "/chat/" }, "http://127.0.0.1:8740/chat"],
  ])("uses the Bridge mount and authenticated methods for %j", async (location, base) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(snapshot())));
    const controller = new AbortController();
    const options = { fetchImpl, token: "fixture-token", location, signal: controller.signal };
    await getCliUpdates(options);
    await refreshCliUpdates(options);
    await runCliUpdates(options);
    await runCliUpdates(options, ["codex"]);
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [`${base}/cli-updates`, "GET", undefined], [`${base}/cli-updates/refresh`, "POST", "{}"],
      [`${base}/cli-updates/run`, "POST", "{}"], [`${base}/cli-updates/run`, "POST", '{"ids":["codex"]}'],
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.headers).toMatchObject({ Authorization: "Bearer fixture-token" });
      expect(init?.signal).toBe(controller.signal);
    }
    expect(fetchImpl.mock.calls[1][1]?.headers).toMatchObject({ "Content-Type": "application/json" });
  });
  it("respects explicit base and omits absent authentication", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(snapshot())));
    await getCliUpdates({ fetchImpl, baseUrl: "http://fixture:9999/chat/", token: "" });
    expect(fetchImpl).toHaveBeenCalledWith("http://fixture:9999/chat/cli-updates", expect.objectContaining({ headers: {} }));
  });
  it("never retries an uncertain POST", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network"));
    await expect(runCliUpdates({ fetchImpl, token: "" })).rejects.toThrow("Reconcile");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each([404, 409, 503])("reports actionable HTTP %i", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: "Busy fixture", code: "busy" }), { status }));
    await expect(getCliUpdates({ fetchImpl })).rejects.toThrow(status === 404 ? "activate the updated Bridge" : "Busy fixture");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects invalid JSON", async () => {
    await expect(getCliUpdates({ fetchImpl: async () => new Response("broken") })).rejects.toThrow("invalid JSON");
  });
  it("accepts exact six rows, nulls and every frozen state", () => {
    for (const state of ["ready", "missing", "unsupported", "busy", "queued", "running", "updated", "current", "failed"] as const) {
      const data = snapshot();
      expect(parseCliUpdatesSnapshot({ ...data, rows: data.rows.map((row) => ({ ...row, state, version: null, installation: null, activeSessions: null })) }).rows).toHaveLength(6);
    }
  });
  it.each(["schema", "checkedAt", "running", "jobId", "startedAt", "finishedAt", "rows", "error"])("requires snapshot field %s", (field) => {
    const data: Record<string, unknown> = { ...snapshot() }; delete data[field];
    expect(() => parseCliUpdatesSnapshot(data)).toThrow("invalid response");
  });
  it.each(["id", "name", "version", "previousVersion", "installation", "state", "detail", "canUpdate", "activeSessions"])("requires row field %s", (field) => {
    const data = snapshot(); const row: Record<string, unknown> = { ...data.rows[0] }; delete row[field];
    expect(() => parseCliUpdatesSnapshot({ ...data, rows: [row, ...data.rows.slice(1)] })).toThrow();
  });
  it.each([
    { id: "unknown" }, { state: "latest" }, { version: 1 }, { name: null }, { previousVersion: false },
    { latestVersion: 42 }, { updateAvailable: "yes" },
    { installation: [] }, { detail: {} }, { canUpdate: "yes" }, { activeSessions: -1 }, { activeSessions: 0.5 },
    { activeSessions: Infinity }, { activeSessions: NaN },
  ])("rejects bad row types %j", (patch) => {
    const data = snapshot();
    expect(() => parseCliUpdatesSnapshot({ ...data, rows: [{ ...data.rows[0], ...patch }, ...data.rows.slice(1)] })).toThrow();
  });
  it("accepts optional latestVersion and updateAvailable fields on rows", () => {
    const data = snapshot();
    const parsed = parseCliUpdatesSnapshot({
      ...data,
      rows: [
        { ...data.rows[0], version: "1.0.0", latestVersion: "1.2.0", updateAvailable: true },
        { ...data.rows[1], latestVersion: null, updateAvailable: false },
        ...data.rows.slice(2),
      ],
    });
    expect(parsed.rows[0]?.latestVersion).toBe("1.2.0");
    expect(parsed.rows[0]?.updateAvailable).toBe(true);
    expect(parsed.rows[1]?.latestVersion).toBeNull();
    expect(parsed.rows[1]?.updateAvailable).toBe(false);
  });
  it("rejects missing and duplicate IDs and wrong snapshot types", () => {
    const data = snapshot();
    for (const rows of [data.rows.slice(1), [data.rows[0], ...data.rows.slice(0, 5)]]) expect(() => parseCliUpdatesSnapshot({ ...data, rows })).toThrow();
    for (const patch of [{ running: 1 }, { checkedAt: 1 }, { error: false }, { jobId: {} }, { startedAt: [] }, { finishedAt: 1 }]) expect(() => parseCliUpdatesSnapshot({ ...data, ...patch })).toThrow();
  });
  it("accepts a waiting row, a blocker and whenFree, and rejects malformed ones", () => {
    const data = snapshot();
    const withRow = (patch: Record<string, unknown>) => ({ ...data, rows: [{ ...data.rows[0], ...patch }, ...data.rows.slice(1)] });
    const parsed = parseCliUpdatesSnapshot(withRow({ state: "waiting", whenFree: true, blocker: { kind: "outside", program: "node.exe", pid: 4321 } }));
    expect(parsed.rows[0]).toMatchObject({ state: "waiting", whenFree: true, blocker: { kind: "outside", program: "node.exe", pid: 4321 } });
    for (const patch of [{ whenFree: "yes" }, { blocker: { kind: "external" } }, { blocker: { kind: "outside", pid: "4321" } }, { blocker: "tile" }]) {
      expect(() => parseCliUpdatesSnapshot(withRow(patch))).toThrow();
    }
  });
  it("posts a cancel for the named CLIs and refuses unsafe selections", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(snapshot())));
    await cancelCliUpdates({ fetchImpl, baseUrl: "http://fixture", token: "" }, ["claude"]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect([url, init?.method, init?.body]).toEqual(["http://fixture/cli-updates/cancel", "POST", JSON.stringify({ ids: ["claude"] })]);
    for (const ids of [[], ["codex", "codex"], ["evil"]]) expect(() => cancelCliUpdates({ fetchImpl }, ids as any)).toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("rejects unsafe client selections before any POST", () => {
    const fetchImpl = vi.fn<typeof fetch>();
    for (const ids of [[], ["codex", "codex"], ["evil"]]) expect(() => runCliUpdates({ fetchImpl }, ids as any)).toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it("retries cliUpdates with the refreshed browser token", async () => {
  await expectBridgeRetry(snapshot(), (options) => runCliUpdates(options));
});
