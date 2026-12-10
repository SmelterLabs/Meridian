import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { BRIDGE_NATIVE_ROUTES, isTermhostProxyDenied } from "./routes-table.js";
import { SEAT_LAUNCH_PREFS_FILE } from "./seat-launch-prefs.js";
import {
  BRIDGE_SEAT_LAUNCH_RULES,
  createRuntimePtyStarter,
  openSeat,
  parseSeatOpenRequest,
  ptyStartBodyFor,
  SeatOpenError,
} from "./seat-open.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "test-daemon-token-0123456789";
const PROJECT = "C:\\dev\\Atlas";
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const SHARED_JS = resolve(SRC_DIR, "..", "..", "..", "shared", "seat-launch.js");

interface Captured {
  path: string;
  body: Record<string, unknown>;
}

type Scripted = { status: number; body: unknown };

async function startFakeRuntime(): Promise<{ server: Server; port: number; captured: Captured[]; scripted: Scripted[] }> {
  const captured: Captured[] = [];
  const scripted: Scripted[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      captured.push({ path: req.url ?? "", body: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
      const next = scripted.shift() ?? { status: 404, body: { error: "not found" } };
      const payload = JSON.stringify(next.body);
      res.writeHead(next.status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, port: (server.address() as AddressInfo).port, captured, scripted };
}

function profile(id: string, harness: string, model: string, rank: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    label: id,
    harness,
    model,
    effort: null,
    accountRef: null,
    fallbackProfileId: null,
    rank,
    standby: false,
    capabilities: ["code"],
    limits: {},
    ...extra,
  };
}

describe("POST /seats/open and /seats/launch-prefs", () => {
  let root: string;
  let appDataDir: string;
  let runtime: Awaited<ReturnType<typeof startFakeRuntime>>;
  let bridge: BridgeServer;
  let base: string;
  let claudeHome: string;

  beforeEach(async () => {
    const scratch = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
    await mkdir(scratch, { recursive: true });
    root = await mkdtemp(join(scratch, "meridian-seat-open-"));
    appDataDir = join(root, "app");
    const homes = join(root, "homes");
    claudeHome = join(homes, ".claude-work");
    await mkdir(appDataDir, { recursive: true });
    await mkdir(claudeHome, { recursive: true });
    await writeFile(
      join(appDataDir, "profiles.json"),
      JSON.stringify({
        revision: 1,
        defaultFleet: ["claude"],
        profiles: [
          profile("claude", "claude", "claude-opus-5-5", 1, { effort: "high" }),
          profile("codex", "codex", "gpt-6.2-sol", 2),
          profile("grok", "grok", "grok-4.7", 3),
          profile("opencode", "opencode", "llama.cpp/qwen3.8-27b", 4, { effort: "n/a" }),
          profile("muse", "muse", "subscription-default", 5, { effort: "n/a" }),
        ],
      }),
      "utf8",
    );
    const registryPath = join(root, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify([
        {
          key: "atlas",
          name: "Atlas",
          folder: PROJECT,
          workers: [
            { id: "atlas-w1", folder: "C:\\dev\\Atlas\\w1", harness: "claude", model: "claude-opus-5-5", lastProfileId: "claude" },
            { id: "atlas-w2", folder: "C:\\dev\\Atlas\\w2", harness: "grok", model: "grok-4.6", lastProfileId: "grok" },
            { id: "atlas-w3", folder: "C:\\dev\\Atlas\\w3" },
            { id: "atlas-w4", harness: "codex" },
            { id: "shared-id", folder: "C:\\dev\\Atlas\\w5", harness: "grok", model: "grok-4.7" },
          ],
        },
        {
          key: "other",
          name: "Other",
          folder: "C:\\dev\\Other",
          workers: [{ id: "shared-id", folder: "C:\\dev\\Other\\w1", harness: "codex", model: "gpt-6.2-sol" }],
        },
      ]),
      "utf8",
    );

    runtime = await startFakeRuntime();
    const accountBindings = createAccountBindingRegistry([{ accountId: "claude_work", home: claudeHome }], {
      allowlistedRoots: [homes],
    });
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir, tokenFile: join(appDataDir, "daemon-token"), maxBodyBytes: 64 * 1024 },
      token: TOKEN,
      accountManager: new DurableAccountManager(new AccountStore(appDataDir)),
      accountBindings,
      profilesStore: new ProfilesStore(appDataDir, { log: () => {} }),
      usageRoster: new UsageRosterService({ bindings: accountBindings, fetch: async () => new Response("{}", { status: 500 }) }),
      modelsCatalog: new ModelsCatalog(appDataDir, {
        listOpencodeModels: async () => [],
        fetchJson: async () => ({ data: [] }),
        readNousKey: async () => undefined,
      }),
      registryPath,
      uiDir: join(root, "ui"),
      termhostOrigin: `http://127.0.0.1:${runtime.port}`,
      log: () => {},
    });
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await bridge.close();
    await new Promise<void>((done) => runtime.server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });

  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  const put = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "PUT", headers: auth, body: JSON.stringify(body) });

  it("a dry run resolves the launch identity and starts nothing", async () => {
    const res = await post("/seats/open", { seatId: "atlas-w1", dryRun: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      dryRun: true,
      seat: { projectFolder: PROJECT, seatId: "atlas-w1", folder: "C:\\dev\\Atlas\\w1" },
      launch: {
        harness: "claude",
        model: "claude-opus-5-5",
        effort: "high",
        profileId: "claude",
        accountId: "claude_personal",
        // A fresh account store has routing off: the house default.
        accountSource: "harness-default",
        fast: false,
      },
      resume: "",
    });
    expect(runtime.captured).toEqual([]);
  });

  it("upgrades a retired row model through the shared legacy table", async () => {
    const body = await (await post("/seats/open", { seatId: "atlas-w2", dryRun: true })).json();
    expect(body.launch).toMatchObject({ harness: "grok", model: "grok-4.7", profileId: "grok", effort: "high", accountId: null });
  });

  it("the seat's saved account and fast lane (PUT /seats/launch-prefs) reach the next Open", async () => {
    const saved = await put("/seats/launch-prefs", {
      seats: { "C:/dev/Atlas/w1": { accountId: "claude_work" } },
      fast: { claude: true },
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ revision: 1, seats: { "c:\\dev\\atlas\\w1": { accountId: "claude_work" } }, fast: { claude: true } });
    const read = await fetch(`${base}/seats/launch-prefs`, { headers: auth });
    expect(await read.json()).toMatchObject({ revision: 1, fast: { claude: true } });
    expect(JSON.parse(readFileSync(join(appDataDir, SEAT_LAUNCH_PREFS_FILE), "utf8"))).toMatchObject({ revision: 1 });

    const opened = await (await post("/seats/open", { seatId: "atlas-w1", dryRun: true })).json();
    expect(opened.launch).toMatchObject({ accountId: "claude_work", accountSource: "seat-choice", fast: true });
  });

  it("overrides replace single fields after resolution", async () => {
    const body = await (
      await post("/seats/open", {
        seatId: "atlas-w1",
        dryRun: true,
        overrides: { profileId: "codex", effort: "xhigh", fast: true, accountId: "codex_work_1" },
      })
    ).json();
    expect(body.launch).toEqual({
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      profileId: "codex",
      accountId: "codex_work_1",
      accountSource: "override",
      fast: true,
    });
  });

  it("starts the seat through the registered /pty/start path, with the cockpit's account injection", async () => {
    await put("/seats/launch-prefs", { seats: { "C:\\dev\\Atlas\\w1": { accountId: "claude_work" } } });
    runtime.scripted.push({ status: 200, body: { id: "runtime-session-1", reused: false, generation: "g1" } });
    const res = await post("/seats/open", { seatId: "atlas-w1", resume: "latest" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ dryRun: false, sessionId: "runtime-session-1", reused: false, generation: "g1", resume: "latest" });

    expect(runtime.captured).toHaveLength(1);
    const start = runtime.captured[0]!;
    expect(start.path).toBe("/pty/start");
    expect(start.body).toMatchObject({
      program: "claude",
      cwd: "C:\\dev\\Atlas\\w1",
      model: "claude-opus-5-5",
      effort: "high",
      permission_mode: "",
      resume: "latest",
      profile_id: "claude",
      account_id: "claude_work",
      fast: false,
      rows: 24,
      cols: 80,
      kickoff: "",
      registered_seat: { project_folder: PROJECT, seat_id: "atlas-w1" },
      env: { CLAUDE_CONFIG_DIR: claudeHome },
    });
    expect(typeof start.body.id).toBe("string");
  });

  it("an already running seat answers reused, and a Runtime refusal keeps its status and code", async () => {
    runtime.scripted.push({ status: 200, body: { id: "existing", reused: true, generation: "g0" } });
    const reused = await (await post("/seats/open", { seatId: "atlas-w2" })).json();
    expect(reused).toMatchObject({ sessionId: "existing", reused: true });

    runtime.scripted.push({ status: 409, body: { error: "seat is closing", code: "seat_closing" } });
    const refused = await post("/seats/open", { seatId: "atlas-w2" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "seat is closing", code: "seat_closing" });
  });

  it("an account that cannot be injected never reaches the Runtime", async () => {
    // claude_personal has no bound home in this fixture.
    const res = await post("/seats/open", { seatId: "atlas-w1" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("ACCOUNT_RESOLUTION_FAILED");
    expect(runtime.captured).toEqual([]);
  });

  it("says why a seat cannot open, in the cockpit's words", async () => {
    const cases: Array<[unknown, number, string]> = [
      [{ seatId: "nope", dryRun: true }, 404, "seat_not_found"],
      [{ seatId: "shared-id", dryRun: true }, 409, "seat_ambiguous"],
      [{ seatId: "atlas-w3", dryRun: true }, 409, "seat_not_openable"],
      [{ seatId: "atlas-w4", dryRun: true }, 409, "seat_has_no_folder"],
      [{ seatId: "atlas-w1", dryRun: true, overrides: { profileId: "ghost" } }, 400, "unknown_profile"],
      [{ dryRun: true }, 400, "bad_request"],
      [{ seatId: "atlas-w1", surprise: 1 }, 400, "bad_request"],
      [{ seatId: "atlas-w1", overrides: { harness: "grok" } }, 400, "bad_request"],
    ];
    for (const [body, status, code] of cases) {
      const res = await post("/seats/open", body);
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect((await res.json()).code, JSON.stringify(body)).toBe(code);
    }
    const noHarness = await (await post("/seats/open", { seatId: "atlas-w3", dryRun: true })).json();
    expect(noHarness.error).toBe("This seat has no harness on its row, so there is nothing to open it as.");
    const disambiguated = await post("/seats/open", { seatId: "shared-id", projectFolder: "c:/dev/other", dryRun: true });
    expect((await disambiguated.json()).launch).toMatchObject({ harness: "codex", accountId: "codex_personal" });
    expect(runtime.captured).toEqual([]);
  });

  it("is Bridge-native: token required, never proxied, unknown methods refused", async () => {
    expect((await fetch(`${base}/seats/open`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(`${base}/seats/launch-prefs`)).status).toBe(401);
    expect((await fetch(`${base}/seats/open`, { headers: auth })).status).toBe(405);
    expect((await fetch(`${base}/seats/launch-prefs`, { method: "POST", headers: auth, body: "{}" })).status).toBe(405);
    expect(runtime.captured).toEqual([]);
    for (const path of ["/seats/open", "/seats/launch-prefs"]) {
      expect(BRIDGE_NATIVE_ROUTES.find((route) => route.path === path)?.proxyDenied, path).toBe(true);
      expect(isTermhostProxyDenied(path), path).toBe(true);
    }
  });

  it("a corrupt prefs file is a 503, never a guess", async () => {
    await writeFile(join(appDataDir, SEAT_LAUNCH_PREFS_FILE), "{oops", "utf8");
    const open = await post("/seats/open", { seatId: "atlas-w1", dryRun: true });
    expect(open.status).toBe(503);
    expect((await open.json()).code).toBe("seat_launch_prefs_unavailable");
    expect((await put("/seats/launch-prefs", { fast: { codex: true } })).status).toBe(503);
    expect(readFileSync(join(appDataDir, SEAT_LAUNCH_PREFS_FILE), "utf8")).toBe("{oops");
  });
});

describe("openSeat and the server-side start", () => {
  const registry = [
    { folder: "C:\\p", workers: [{ id: "p-w1", folder: "C:\\p\\w1", harness: "codex", model: "gpt-6.2-sol" }] },
  ];
  const deps = (startPty = vi.fn()) => ({
    readRegistry: async () => registry,
    loadProfiles: async () => [{ id: "codex", label: "Codex", harness: "codex", model: "gpt-6.2-sol", effort: null }],
    loadAccounts: async () => [{ id: "codex_personal", provider: "codex" }],
    loadAccountPolicy: async () => null,
    loadPrefs: async () => ({ seats: {}, fast: { codex: true } }),
    startPty,
    newSessionId: () => "fresh-id",
  });

  it("builds the same registered start body a cockpit tile sends", async () => {
    const startPty = vi.fn(async (_body: Record<string, unknown>) => ({ status: 200, body: { id: "fresh-id", reused: false } }));
    const result = await openSeat(parseSeatOpenRequest({ seatId: "p-w1" }), deps(startPty));
    expect(result.sessionId).toBe("fresh-id");
    expect(startPty).toHaveBeenCalledWith(
      ptyStartBodyFor("fresh-id", { projectFolder: "C:\\p", seatId: "p-w1", folder: "C:\\p\\w1" }, result.launch, ""),
    );
    expect(startPty.mock.calls[0]![0]).toMatchObject({ program: "codex", model: "gpt-6.2-sol", effort: "medium", fast: true, account_id: "codex_personal" });
  });

  it("a Runtime refusal becomes a SeatOpenError with the Runtime's code", async () => {
    const startPty = vi.fn(async () => ({ status: 503, body: { error: "CLI update is in progress.", code: "cli_update_in_progress" } }));
    await expect(openSeat(parseSeatOpenRequest({ seatId: "p-w1" }), deps(startPty))).rejects.toMatchObject({
      status: 503,
      code: "cli_update_in_progress",
    });
    await expect(openSeat(parseSeatOpenRequest({ seatId: "p-w1" }), deps(startPty))).rejects.toBeInstanceOf(SeatOpenError);
  });

  it("the server-side starter honours the CLI-update guard and marks an uncertain start", async () => {
    const guard = {
      isUpdateRunning: vi.fn(() => false),
      incrementInFlightStarts: vi.fn(),
      decrementInFlightStarts: vi.fn(),
      markUncertainStart: vi.fn(),
    };
    const injectAccount = vi.fn(async (body: Buffer) => body);
    const fetchImpl = vi.fn(async (_url: URL, _init: RequestInit) => new Response("upstream down", { status: 502 }));
    const start = createRuntimePtyStarter({
      termhostOrigin: "http://127.0.0.1:1",
      token: "t",
      guard,
      injectAccount,
      accountRefusal: () => null,
      clientHeader: "cockpit",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const reply = await start({ id: "x", program: "grok", model: "grok-4.7" });
    expect(reply.status).toBe(502);
    expect(guard.incrementInFlightStarts).toHaveBeenCalledTimes(1);
    expect(guard.decrementInFlightStarts).toHaveBeenCalledTimes(1);
    expect(guard.markUncertainStart).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0]![1];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer t");

    guard.isUpdateRunning.mockReturnValue(true);
    expect(await start({ id: "y", program: "grok" })).toEqual({
      status: 503,
      body: { error: "CLI update is in progress.", code: "cli_update_in_progress" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(injectAccount).toHaveBeenCalledTimes(1);
  });

  it("the Bridge's rules come from the shared tables", () => {
    expect(BRIDGE_SEAT_LAUNCH_RULES.isOpenableHarness("muse")).toBe(true);
    expect(BRIDGE_SEAT_LAUNCH_RULES.isOpenableHarness("w")).toBe(false);
    expect(BRIDGE_SEAT_LAUNCH_RULES.normalizeModel("grok", "grok-4.6")).toBe("grok-4.7");
    expect(BRIDGE_SEAT_LAUNCH_RULES.normalizeModel(null, "grok-4.6")).toBe("grok-4.7");
    expect(BRIDGE_SEAT_LAUNCH_RULES.defaultEffort("muse")).toBe("n/a");
    expect(BRIDGE_SEAT_LAUNCH_RULES.defaultEffort("codex")).toBe("medium");
  });
});

describe("shared/seat-launch.js (plain JavaScript, no build step)", () => {
  it("resolves from apps/bridge/dist exactly as from apps/bridge/src", () => {
    // seat-open.ts imports "../../../shared/seat-launch.js"; tsc emits it to
    // dist/seat-open.js unchanged, one folder beside src/.
    const specifier = "../../../shared/seat-launch.js";
    const fromSrc = fileURLToPath(new URL(specifier, pathToFileURL(join(SRC_DIR, "seat-open.ts"))));
    const fromDist = fileURLToPath(new URL(specifier, pathToFileURL(join(SRC_DIR, "..", "dist", "seat-open.js"))));
    expect(fromDist).toBe(fromSrc);
    expect(fromSrc).toBe(SHARED_JS);
    expect(existsSync(fromDist)).toBe(true);
    expect(readFileSync(join(SRC_DIR, "seat-open.ts"), "utf8")).toContain(`from "${specifier}"`);
  });

  it("its hand-written .d.ts declares exactly the .js file's exports", async () => {
    const runtimeExports = Object.keys(await import(pathToFileURL(SHARED_JS).href)).sort();
    const declarations = readFileSync(SHARED_JS.replace(/\.js$/, ".d.ts"), "utf8");
    const declared = [...declarations.matchAll(/^export declare (?:function|const) (\w+)/gm)].map((match) => match[1]!).sort();
    expect(declared).toEqual(runtimeExports);
  });
});
