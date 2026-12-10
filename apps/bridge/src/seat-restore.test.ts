import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createSeatRestoreFeature } from "./features/seat-restore.js";
import { sendJson } from "./http-util.js";
import { CliUpdatesManager } from "./cli-updates.js";
import type { FeatureContext } from "./features/context.js";
import type { SeatOpenDeps } from "./seat-open.js";
import { createSeatRestoreRuntime, SeatRestore, type SeatRestoreDeps } from "./seat-restore.js";
import { createWorkerActivityStore } from "./worker-activity.js";
import { normSeatFolder } from "../../../shared/seat-launch.js";

const projectFolder = "C:\\projects\\demo";
const folder = (id: string) => projectFolder + "\\" + id;
const seat = (id: string, extra: Record<string, unknown> = {}) => ({
  id: "old-" + id,
  folder: folder(id),
  harness: "codex",
  registered_seat: { project_folder: projectFolder, seat_id: id },
  ...extra,
});
const stateDirs: string[] = [];
afterEach(async () => {
  await Promise.all(stateDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const stateDir = await fs.mkdtemp(join(tmpdir(), "meridian-seat-restore-"));
  stateDirs.push(stateDir);
  const state = {
    ready: true,
    identity: "runtime-1",
    manifest: [seat("w3"), seat("w1"), seat("w2")] as unknown[],
  };
  const runtime = {
    readyIdentity: vi.fn(async () => state.ready ? state.identity : null),
    readManifest: vi.fn(async () => state.manifest),
  };
  let id = 0;
  const startPty = vi.fn<SeatOpenDeps["startPty"]>(async (body) =>
    ({ status: 200, body: { id: body.id, reused: false } }));
  const seatOpen: SeatOpenDeps = {
    readRegistry: async () => [{
      folder: projectFolder,
      key: "demo",
      seat_eligibility: [{ id: "w2" }, { id: "w1" }, { id: "w3" }],
      workers: ["w1", "w2", "w3"].map((id) => ({ id, folder: folder(id), harness: "codex", model: "gpt-5.4" })),
    }],
    loadProfiles: async () => [],
    loadAccounts: async () => [{ id: "codex_default", provider: "codex" }, { id: "codex_second", provider: "codex" }],
    loadAccountPolicy: async () => null,
    loadPrefs: async () => ({ seats: { [normSeatFolder(folder("w2"))]: { accountId: "codex_second" } }, fast: {} }),
    newSessionId: () => "session-" + ++id,
    startPty,
  };
  const reserveSeat = vi.fn<SeatRestoreDeps["reserveSeat"]>(async () => () => {});
  const deps = { stateDir, runtime, seatOpen, reserveSeat, now: () => new Date("2026-11-21T00:00:00Z") };
  return { state, runtime, startPty, seatOpen, reserveSeat, deps, restore: new SeatRestore(deps) };
}

it("waits for readiness, restores once in eligibility order, and carries resume and account choice", async () => {
  const { state, runtime, startPty, restore } = await fixture();
  state.ready = false;
  await restore.tick();
  expect(runtime.readManifest).not.toHaveBeenCalled();
  state.ready = true;
  await restore.tick(); // Establish the observed identity without restoring an already-running Runtime.
  state.identity = "runtime-2";
  state.ready = false;
  await restore.tick();
  expect(runtime.readManifest).not.toHaveBeenCalled();
  state.manifest[2] = seat("w2", { launch: { resume: "transcript-w2" } });
  state.ready = true;
  await Promise.all([restore.tick(), restore.tick()]);
  await restore.tick();
  expect(runtime.readManifest).toHaveBeenCalledTimes(1);
  expect(startPty.mock.calls.map(([body]) => body.cwd)).toEqual([folder("w2"), folder("w1"), folder("w3")]);
  expect(startPty.mock.calls[0]![0]).toMatchObject({ resume: "transcript-w2", account_id: "codex_second" });
  expect(startPty.mock.calls[1]![0]).toMatchObject({ resume: "latest" });
  expect(await restore.status()).toMatchObject({
    settings: { enabled: true },
    lastRestore: { runtimeId: "runtime-2", finishedAt: "2026-11-21T00:00:00.000Z",
      entries: ["w2", "w1", "w3"].map((seatId) => ({ seatId, outcome: "restored" })) },
  });
});

it("limits concurrency to two, records a failed start, and completes later seats", async () => {
  const { state, startPty, restore } = await fixture();
  await restore.tick();
  state.identity = "runtime-2";
  const firstPair: (() => void)[] = [];
  let notifyPair!: () => void;
  const pairStarted = new Promise<void>((resolve) => { notifyPair = resolve; });
  startPty.mockImplementation(async (body) => {
    if (body.cwd !== folder("w3")) {
      await new Promise<void>((resolve) => {
        firstPair.push(resolve);
        if (firstPair.length === 2) notifyPair();
      });
    }
    return body.cwd === folder("w2")
      ? { status: 409, body: { code: "binding_unavailable" } }
      : { status: 200, body: { id: body.id } };
  });
  const pending = restore.tick();
  await pairStarted;
  expect(startPty).toHaveBeenCalledTimes(2);
  for (const resume of firstPair) resume();
  await pending;
  expect(startPty).toHaveBeenCalledTimes(3);
  expect((await restore.status()).lastRestore?.entries).toMatchObject([
    { seatId: "w2", outcome: "failed", reason: "binding_unavailable" },
    { seatId: "w1", outcome: "restored" },
    { seatId: "w3", outcome: "restored" },
  ]);
});

it("skips free-form, legacy, and job-reserved seats and does not retry after a Bridge restart", async () => {
  const { state, restore, deps, reserveSeat, runtime, startPty } = await fixture();
  await restore.tick();
  state.identity = "runtime-2";
  state.manifest.push(
    { id: "free", folder: folder("w1"), terminal_kind: "freeform" },
    { id: "legacy", folder: folder("w3") },
    seat("w0"),
  );
  reserveSeat.mockImplementation(async ({ seatId }) => seatId === "w2" ? null : () => {});
  await restore.tick();
  const relaunchedBridge = new SeatRestore(deps);
  await relaunchedBridge.tick();
  expect(runtime.readManifest).toHaveBeenCalledTimes(1);
  expect(startPty).toHaveBeenCalledTimes(2);
  expect((await relaunchedBridge.status()).lastRestore?.entries).toMatchObject([
    { seatId: "w2", outcome: "skipped", reason: "seat_reserved_or_job_active" },
    { seatId: "w1", outcome: "restored" },
    { seatId: "w3", outcome: "restored" },
    { manifestId: "free", outcome: "skipped", reason: "freeform" },
    { manifestId: "legacy", outcome: "skipped", reason: "legacy_without_registered_intent" },
    { manifestId: "old-w0", outcome: "skipped", reason: "seat_no_longer_registered" },
  ]);
});

it("persists the off setting and records the skipped boot", async () => {
  const { state, restore, deps, startPty } = await fixture();
  await restore.tick();
  await restore.setEnabled(false);
  state.identity = "runtime-2";
  const next = new SeatRestore(deps);
  await next.tick();
  expect(startPty).not.toHaveBeenCalled();
  await next.setEnabled(true);
  await next.tick();
  expect(startPty).not.toHaveBeenCalled();
  expect((await next.status()).lastRestore?.entries.map((entry) => entry.reason)).toEqual([
    "disabled", "disabled", "disabled",
  ]);
});

it("deduplicates concurrent Bridge and browser registered starts through the Runtime seat key", async () => {
  const { state, restore, seatOpen, startPty } = await fixture();
  await restore.tick();
  state.identity = "runtime-2";
  state.manifest = [seat("w1")];
  const live = new Map<string, string>();
  let arrive!: () => void;
  const browserArrived = new Promise<void>((resolve) => { arrive = resolve; });
  let release!: () => void;
  const openTogether = new Promise<void>((resolve) => { release = resolve; });
  startPty.mockImplementation(async (body) => {
    if (startPty.mock.calls.length === 1) arrive();
    else release();
    await openTogether;
    const key = JSON.stringify(body.registered_seat);
    const prior = live.get(key);
    if (!prior) live.set(key, String(body.id));
    return { status: 200, body: { id: prior ?? body.id, reused: prior !== undefined } };
  });
  // The cockpit sends a registered /pty/start directly with its own tile ID.
  const browser = seatOpen.startPty({
    id: "browser-tile",
    cwd: folder("w1"),
    program: "codex",
    registered_seat: { project_folder: projectFolder, seat_id: "w1" },
  });
  await browserArrived;
  await restore.tick();
  const browserResult = await browser;
  expect(live.size).toBe(1);
  expect(startPty).toHaveBeenCalledTimes(2);
  expect(browserResult.body).toMatchObject({ id: [...live.values()][0] });
  expect((await restore.status()).lastRestore?.entries[0]?.sessionId).toBe([...live.values()][0]);
});

it("will not submit a start to a different Runtime when a boot is replaced mid-restore", async () => {
  const { state, reserveSeat, restore, startPty } = await fixture();
  await restore.tick();
  state.identity = "runtime-2";
  reserveSeat.mockImplementation(async () => {
    state.identity = "runtime-3";
    return () => {};
  });
  await restore.tick();
  expect(startPty).not.toHaveBeenCalled();
  expect((await restore.status()).lastRestore?.entries.map((entry) => entry.reason))
    .toEqual(["runtime_changed", "runtime_changed", "runtime_changed"]);
});

it("identifies a ready Runtime from its startup files even when the next health response has the same build", async () => {
  const { deps: { stateDir } } = await fixture();
  const manifest = [seat("w1")];
  const fetch = vi.fn(async (url: URL) => Response.json(url.pathname === "/health"
    ? { service: "meridian-runtime", buildSha: "same-build" }
    : manifest));
  vi.stubGlobal("fetch", fetch);
  try {
    const runtime = createSeatRestoreRuntime("http://127.0.0.1:19770", "fixture", stateDir);
    const lock = join(stateDir, "termhost.lock");
    const discovery = join(stateDir, "fleet-bus.json");
    expect(await runtime.readyIdentity()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    await fs.writeFile(lock, "101");
    await fs.writeFile(discovery, JSON.stringify({ host: "127.0.0.1", port: 19770 }));
    const first = await runtime.readyIdentity();
    expect(first).toMatch(/^101:/);
    expect(await runtime.readManifest()).toEqual(manifest);
    await fs.writeFile(lock, "102");
    await fs.writeFile(discovery, JSON.stringify({ host: "127.0.0.1", port: 19770 }));
    expect(await runtime.readyIdentity()).toMatch(/^102:/);
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(["/health", "/fleet/manifest", "/health"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("serves the restore status and persists settings through authenticated feature handlers", async () => {
  const { deps, runtime, seatOpen } = await fixture();
  const feature = createSeatRestoreFeature({
    config: { appDataDir: deps.stateDir },
    termhostOrigin: "http://127.0.0.1:19770",
    token: "fixture",
    log() {},
    isClosing: () => false,
    requireAuth(req, res) {
      if (req.headers.authorization === "Bearer fixture") return true;
      sendJson(res, 401, { error: "Unauthorized" });
      return false;
    },
  }, seatOpen, runtime);
  async function request(method: string, path: string, body?: unknown, authorized = true) {
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      headers: { authorization: authorized ? "Bearer fixture" : undefined },
    }) as unknown as IncomingMessage;
    const response = { status: 0, body: undefined as unknown };
    const res = {
      setHeader: vi.fn(),
      writeHead(status: number) { response.status = status; },
      end(text: string) { response.body = JSON.parse(text); },
    } as unknown as ServerResponse;
    expect(await feature.handle(req, res, {
      method, path, url: new URL(path, "http://fixture.test"),
    })).toBe(true);
    return response;
  }
  await expect(request("GET", "/seats/restore", undefined, false)).resolves.toMatchObject({ status: 401 });
  await expect(request("GET", "/seats/restore")).resolves.toEqual({
    status: 200, body: { settings: { enabled: true }, lastRestore: null },
  });
  await expect(request("GET", "/seats/restore/settings")).resolves.toMatchObject({ status: 405 });
  await expect(request("PUT", "/seats/restore/settings", { enabled: "false" })).resolves.toMatchObject({ status: 400 });
  await expect(request("PUT", "/seats/restore/settings", { enabled: false })).resolves.toEqual({
    status: 200, body: { enabled: false },
  });
  await expect(request("GET", "/seats/restore")).resolves.toEqual({
    status: 200, body: { settings: { enabled: false }, lastRestore: null },
  });
});
