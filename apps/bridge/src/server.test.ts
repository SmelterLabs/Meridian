import { createServer, type IncomingMessage, type Server } from "node:http";
import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "test-daemon-token-0123456789";
const PM_TOKEN = "test-distinct-pm-token-0123456789";

interface Captured {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type ScriptedStart = { status: number; body: unknown };

async function startFakeRuntime(): Promise<{
  server: Server;
  port: number;
  captured: Captured[];
  scriptedStart: ScriptedStart[];
}> {
  const captured: Captured[] = [];
  const scriptedStart: ScriptedStart[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      captured.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      let status = 200;
      let payload: string;
      if (req.url === "/pty/start" && scriptedStart.length > 0) {
        const scripted = scriptedStart.shift()!;
        status = scripted.status;
        payload = JSON.stringify(scripted.body);
      } else {
        payload = JSON.stringify(req.url === "/pty/list_sessions" ? [{ id: "fixture-worker" }] : { ok: true, echoed: req.url });
      }
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, captured, scriptedStart };
}

describe("Bridge server", () => {
  it("uniformly rejects ordinary JSON and worker reports beyond their limits, including chunked bodies", async () => {
    const send = (path: string, text: string, chunked: boolean) => new Promise<{ status: number; body: any }>((done, reject) => {
      const req = httpRequest(base + path, { method: path === "/profiles" ? "PUT" : "POST",
        headers: { ...auth, "content-type": "application/json", ...(!chunked ? { "content-length": Buffer.byteLength(text) } : {}) } }, (res) => {
        let body = ""; res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => done({ status: res.statusCode!, body: JSON.parse(body) }));
      });
      req.on("error", reject);
      req.write(text.slice(0, 100)); req.end(text.slice(100));
    });
    for (const [path, limit] of [["/profiles", 65536], ["/worker-activity", 8192]] as const) {
      for (const chunked of [false, true]) {
        expect((await send(path, "{}" + " ".repeat(limit - 2), chunked)).status).not.toBe(413);
        const rejected = await send(path, "{}" + " ".repeat(limit - 1), chunked);
        expect(rejected.status).toBe(413);
        expect(rejected.body.error).toContain("exceeds");
      }
    }
  });

  it("reports an honest unstamped build identity", async () => {
    const health = await (await fetch(base + "/health")).json();
    expect(health).toMatchObject({ buildSha: "unstamped", buildDate: "unstamped", dirty: "unstamped" });
  });
  let root: string;
  let runtime: Awaited<ReturnType<typeof startFakeRuntime>>;
  let bridge: BridgeServer;
  let base: string;
  let claudeHome: string;

  beforeEach(async () => {
    const scratch = join(process.env.LOCALAPPDATA ?? tmpdir(), "hermes", "cache", "scratch");
    await mkdir(scratch, { recursive: true });
    root = await mkdtemp(join(scratch, "meridian-bridge-server-"));
    const appDataDir = join(root, "app");
    const uiDir = join(root, "ui");
    const homes = join(root, "homes");
    claudeHome = join(homes, ".claude-work");
    await mkdir(appDataDir, { recursive: true });
    await mkdir(uiDir, { recursive: true });
    await mkdir(claudeHome, { recursive: true });
    await writeFile(join(uiDir, "index.html"), "<html>cockpit</html>", "utf8");
    await writeFile(
      join(appDataDir, "profiles.json"),
      JSON.stringify({
        revision: 1,
        defaultFleet: ["claude"],
        profiles: [
          {
            id: "claude",
            label: "Claude",
            harness: "claude",
            model: "opus[1m]",
            effort: "high",
            accountRef: "claude_work",
            fallbackProfileId: null,
            rank: 1,
            standby: false,
            capabilities: ["code"],
            limits: {},
          },
          {
            id: "grok",
            label: "Grok",
            harness: "grok",
            model: "grok-4.7",
            effort: "high",
            accountRef: null,
            fallbackProfileId: null,
            rank: 2,
            standby: false,
            capabilities: ["code"],
            limits: {},
          },
          {
            id: "opencode",
            label: "OpenCode",
            harness: "opencode",
            model: "llama.cpp/qwen3.8-27b",
            effort: "n/a",
            accountRef: null,
            fallbackProfileId: null,
            rank: 3,
            standby: false,
            capabilities: ["code"],
            limits: {},
          },
          {
            id: "muse",
            label: "Muse",
            harness: "muse",
            model: "subscription-default",
            effort: "n/a",
            accountRef: null,
            fallbackProfileId: null,
            rank: 4,
            standby: false,
            capabilities: ["code"],
            limits: {},
          },
        ],
      }),
      "utf8",
    );
    const registryPath = join(root, "projects.json");
    await writeFile(
      registryPath,
      JSON.stringify([{ key: "atlas", name: "Atlas", folder: "C:\\dev\\Atlas", workers: [] }]),
      "utf8",
    );

    runtime = await startFakeRuntime();
    const profilesStore = new ProfilesStore(appDataDir, { log: () => {} });
    const accountManager = new DurableAccountManager(new AccountStore(appDataDir));
    const accountBindings = createAccountBindingRegistry(
      [{ accountId: "claude_work", home: claudeHome }],
      { allowlistedRoots: [homes] },
    );
    bridge = createBridgeServer({
      pmToken: PM_TOKEN,
      config: { host: "127.0.0.1", port: 0, appDataDir, tokenFile: join(appDataDir, "daemon-token"), maxBodyBytes: 64 * 1024 },
      token: TOKEN,
      accountManager,
      accountBindings,
      profilesStore,
      usageRoster: new UsageRosterService({ bindings: accountBindings, fetch: async () => new Response("{}", { status: 500 }) }),
      modelsCatalog: new ModelsCatalog(appDataDir, {
        listOpencodeModels: async () => [],
        fetchJson: async () => ({ data: [] }),
        readNousKey: async () => undefined,
      }),
      registryPath,
      uiDir,
      termhostOrigin: `http://127.0.0.1:${runtime.port}`,
      log: () => {},
    });
    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await bridge.close();
    await new Promise<void>((resolve) => runtime.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  const auth = { authorization: `Bearer ${TOKEN}` };

  it("serves /health without a token and the UI shell at /", async () => {
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ service: "meridian-bridge", ready: true, ui: { served: true } });
    const shell = await fetch(`${base}/`);
    expect(await shell.text()).toBe("<html>cockpit</html>");
    const deep = await fetch(`${base}/some/client/route`);
    expect(await deep.text()).toBe("<html>cockpit</html>");
  });

  it("hands the token to a same-origin loopback page and refuses everything else", async () => {
    const allowed = await fetch(`${base}/token-bootstrap`, { headers: { origin: "http://127.0.0.1:8740" } });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ token: TOKEN });
    const foreign = await fetch(`${base}/token-bootstrap`, { headers: { origin: "https://evil.example" } });
    expect(foreign.status).toBe(403);
  });

  it("requires the bearer token on every other route", async () => {
    for (const path of ["/profiles", "/usage", "/projects", "/pty/list_tiles", "/models/policy", "/accounts", "/worker-activity"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(401);
    }
  });

  it("injects the account home into POST /pty/start when a profile_id is given", async () => {
    const body = { id: "t1", program: "claude", cwd: "C:\\dev\\Atlas-w1", model: "opus[1m]", profile_id: "claude" };
    const res = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, echoed: "/pty/start" });
    const seen = runtime.captured.at(-1)!;
    expect(seen.method).toBe("POST");
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen.headers["x-meridian-client"]).toBe("cockpit");
    expect(JSON.parse(seen.body)).toEqual({ ...body, account_id: expect.any(String), env: { DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome } });
  });

  it("forwards POST /pty/start without an account (Claude gets only its updater switched off) or for non-account profiles (OpenCode, Grok, Muse)", async () => {
    const plain = { id: "t2", program: "claude", cwd: "C:\\dev\\Atlas-w1" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(plain) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual({ ...plain, env: { DISABLE_AUTOUPDATER: "1" } });

    const deliberateNull = { id: "t2-null", program: "claude", cwd: "C:\\dev\\Atlas-w1", account_id: null };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(deliberateNull) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual({ ...deliberateNull, env: { DISABLE_AUTOUPDATER: "1" } });

    const grok = { id: "t3", program: "grok", cwd: "C:\\dev\\Atlas-w1", profile_id: "grok" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(grok) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(grok);

    const opencode = { id: "t4", program: "opencode", cwd: "C:\\dev\\Atlas-w1", profile_id: "opencode" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(opencode) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(opencode);

    const muse = { id: "t5", program: "muse", cwd: "C:\\dev\\Atlas-w1", profile_id: "muse" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(muse) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(muse);
  });

  it("forwards explicit registered_seat and freeform intents on POST /pty/start untouched", async () => {
    // Registered intent survives account injection: only env/account_id are added.
    const registered = {
      id: "seat-1", program: "claude", cwd: "C:\\dev\\Atlas-w1", profile_id: "claude",
      registered_seat: { project_folder: "C:\\dev\\Atlas", seat_id: "atlas-w1" },
    };
    const injected = await fetch(`${base}/pty/start`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(registered),
    });
    expect(injected.status).toBe(200);
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual({
      ...registered,
      account_id: "claude_work",
      env: { DISABLE_AUTOUPDATER: "1", CLAUDE_CONFIG_DIR: claudeHome },
    });

    // Freeform intent without an account is forwarded byte-identical.
    const freeform = { id: "free-1", program: "cmd", cwd: "C:\\dev\\Atlas-w1", terminal_kind: "freeform" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(freeform) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(freeform);
  });

  it("passes structured registered success and typed admission errors through with injected identity preserved", async () => {
    // The runtime's frozen structured result and typed conflict bodies cross
    // the Bridge verbatim; the Bridge adds no uniqueness or rewriting policy
    // of its own (the shared-supervisor admission is runtime-owned).
    const registeredSuccess = {
      id: "pty-seat-1",
      reused: false,
      generation: "gen-abc-7",
      registered_seat: { project_folder: "C:\\dev\\Atlas", seat_id: "atlas-w1" },
      launch: {
        harness: "cmd", folder: "C:\\dev\\Atlas-w1", model: "", effort: "",
        permissionMode: "", resume: "", fast: false,
        profileId: "claude-work", accountId: "claude_work", seatRole: null,
      },
    };
    runtime.scriptedStart.push(
      { status: 200, body: registeredSuccess },
      { status: 409, body: { error: "another start for this registered seat is still in progress; retry", code: "seat_start_in_progress" } },
    );
    const created = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        id: "seat-a", program: "claude", cwd: "C:\\dev\\Atlas-w1", profile_id: "claude",
        registered_seat: { project_folder: "C:\\dev\\Atlas", seat_id: "atlas-w1" },
      }),
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual(registeredSuccess);
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toMatchObject({
      id: "seat-a",
      registered_seat: { project_folder: "C:\\dev\\Atlas", seat_id: "atlas-w1" },
      account_id: "claude_work",
      env: { CLAUDE_CONFIG_DIR: claudeHome },
    });

    const conflict = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        id: "seat-b", program: "claude", cwd: "C:\\dev\\Atlas-w1", profile_id: "claude",
        registered_seat: { project_folder: "C:\\dev\\Atlas", seat_id: "atlas-w1" },
      }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: "another start for this registered seat is still in progress; retry",
      code: "seat_start_in_progress",
    });
    // The second registered request also crossed untouched with its intent.
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toMatchObject({
      id: "seat-b",
      registered_seat: { project_folder: "C:\\dev\\Atlas", seat_id: "atlas-w1" },
      account_id: "claude_work",
      env: { CLAUDE_CONFIG_DIR: claudeHome },
    });
  });

  it("rejects POST /pty/start with 400 and does not call runtime when account binding cannot be resolved", async () => {
    const capturedBefore = runtime.captured.length;
    const body = { id: "t-fail", program: "claude", cwd: "C:\\dev\\Atlas-w1", account_id: "claude_personal_2" };
    const res = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringMatching(/home unavailable|unknown account binding/i),
      code: "ACCOUNT_RESOLUTION_FAILED",
    });
    // Upstream runtime must NOT have been called
    expect(runtime.captured.length).toBe(capturedBefore);

    // Test non-string account_id type error prevents upstream spawn
    const badType = { id: "t-badtype", program: "claude", cwd: "C:\\dev\\Atlas-w1", account_id: 12345 };
    const badTypeRes = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(badType),
    });
    expect(badTypeRes.status).toBe(400);
    expect(await badTypeRes.json()).toMatchObject({
      error: "account_id is not a string",
      code: "ACCOUNT_RESOLUTION_FAILED",
    });
    expect(runtime.captured.length).toBe(capturedBefore);

    // Also test provider/harness mismatch prevents upstream spawn
    const mismatch = { id: "t-mismatch", program: "grok", cwd: "C:\\dev\\Atlas-w1", profile_id: "claude" };
    const mismatchRes = await fetch(`${base}/pty/start`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(mismatch),
    });
    expect(mismatchRes.status).toBe(400);
    expect(await mismatchRes.json()).toMatchObject({
      code: "ACCOUNT_RESOLUTION_FAILED",
    });
    expect(runtime.captured.length).toBe(capturedBefore);
  });

  it("rejects worker confirmation and permits the distinct PM credential", async () => {
    const post = async (body: unknown, pm = false) => fetch(`${base}/worker-activity`, { method: "POST",
      headers: { ...auth, "content-type": "application/json", ...(pm ? { "x-meridian-pm-token": PM_TOKEN } : {}) }, body: JSON.stringify(body) });
    const begun = await (await post({ op: "begin", sessionId: "fixture-worker" }, true)).json();
    const id = { op: "report", sessionId: "fixture-worker", taskId: begun.taskId, executionId: begun.executionId };
    const submitted = await (await post({ ...id, revision: begun.revision, kind: "ready", evidence: "abcdef1; tests" })).json();
    const confirm = { ...id, revision: submitted.revision, kind: "confirm", evidence: "PM observed stop" };
    expect((await post(confirm)).status).toBe(403);
    const snapshot = await (await fetch(`${base}/worker-activity`, { headers: auth })).json();
    expect(snapshot.activities[0]).toMatchObject({ kind: "unknown", confidence: "unverified" });
    expect((await (await post(confirm, true)).json()).activity).toMatchObject({ kind: "ready", confidence: "pm-confirmed" });
  });

  it("scopes a report token to one execution and refuses it everywhere else", async () => {
    const pm = { ...auth, "content-type": "application/json", "x-meridian-pm-token": PM_TOKEN };
    const begun = await fetch(`${base}/worker-activity`, {
      method: "POST", headers: pm, body: JSON.stringify({ op: "begin", sessionId: "fixture-worker" }),
    });
    expect(begun.status).toBe(200);
    const started = await begun.json() as { reportToken: string; taskId: string; executionId: string; revision: number; activity: { kind: string } };
    expect(started.reportToken).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(started.activity)).not.toContain(started.reportToken);
    const deniedBegin = await fetch(`${base}/worker-activity`, {
      method: "POST", headers: { authorization: `Bearer ${started.reportToken}`, "content-type": "application/json" },
      body: JSON.stringify({ op: "begin", sessionId: "fixture-worker", force: true }),
    });
    expect(deniedBegin.status).toBe(401);
    expect((await deniedBegin.json()).error).toMatch(/report token/i);
    const snapshot = await fetch(`${base}/worker-activity`, { headers: auth });
    expect(JSON.stringify(await snapshot.json())).not.toContain(started.reportToken);
    const report = (token: string, body: unknown) => fetch(`${base}/worker-activity`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const id = { op: "report", sessionId: "fixture-worker", taskId: started.taskId, executionId: started.executionId, revision: started.revision };
    const ready = await report(started.reportToken, { ...id, kind: "ready", evidence: "abcdef1; report token" });
    expect(ready.status).toBe(200);
    const otherRow = await report(started.reportToken, { ...id, taskId: "other-task", kind: "working" });
    expect(otherRow.status).toBe(409);
    const confirm = await report(started.reportToken, { ...id, revision: (await ready.json()).revision, kind: "confirm", evidence: "stolen" });
    expect(confirm.status).toBe(403);
    expect((await confirm.json()).error).toMatch(/report token/i);
    const before = runtime.captured.length;
    const write = await fetch(`${base}/pty/write`, {
      method: "POST", headers: { authorization: `Bearer ${started.reportToken}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "fixture-worker", data: "rm", viewer: "pm-automation" }),
    });
    expect(write.status).toBe(401);
    expect(runtime.captured.length).toBe(before);
    const projects = await fetch(`${base}/projects`, { headers: { authorization: `Bearer ${started.reportToken}` } });
    expect(projects.status).toBe(401);
    const cockpitBegin = await fetch(`${base}/worker-activity`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ op: "begin", sessionId: "fixture-worker" }),
    });
    expect(cockpitBegin.status).toBe(403);
  });

  it("serves /worker-activity itself and refuses begin when the session is not live", async () => {
    const open = await fetch(`${base}/worker-activity`);
    expect(open.status).toBe(401);
    const snap = await fetch(`${base}/worker-activity`, { headers: auth });
    expect(snap.status).toBe(200);
    expect(await snap.json()).toMatchObject({ epoch: expect.any(String), revision: 0, activities: [] });
    const begun = await fetch(`${base}/worker-activity`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", "x-meridian-pm-token": PM_TOKEN },
      body: JSON.stringify({ op: "begin", sessionId: "pty-missing" }),
    });
    expect(begun.status).toBe(409);
    expect(await begun.json()).toEqual({ error: "Session is not live." });
    expect(runtime.captured.some((row) => row.path.startsWith("/worker-activity"))).toBe(false);
    expect(runtime.captured.some((row) => row.path.startsWith("/pty/list_sessions"))).toBe(true);
  });

  it("invalidates an old handoff for external authorized instructions without inventing task attribution", async () => {
    const activity = async (body?: unknown, pm = false) => {
      const response = await fetch(`${base}/worker-activity`, { method: body ? "POST" : "GET",
        headers: { ...auth, "content-type": "application/json", ...(pm ? { "x-meridian-pm-token": PM_TOKEN } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const first = await activity({ op: "begin", sessionId: "fixture-worker" }, true);
    const identity = { op: "report", sessionId: "fixture-worker", taskId: first.taskId, executionId: first.executionId };
    const send = async (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
    const pmNote = { id: "fixture-worker", viewer: "pm-automation", activityNote: true };
    await send("/pty/send_submit", { ...pmNote, text: "Answer to worker question" });
    expect((await activity()).activities[0]).toMatchObject({ kind: "working", revision: first.revision });
    const submitted = await activity({ ...identity, revision: first.revision, kind: "ready", evidence: "46e92af R-B candidate; tests" });
    const confirmed = await activity({ ...identity, kind: "confirm", revision: submitted.revision, evidence: "PM confirmed handoff" }, true);
    await send("/pty/send_submit", { ...pmNote, text: "PM note after confirmation" });
    await send("/pty/write", { ...pmNote, data: "\r" });
    expect((await activity()).activities[0]).toMatchObject({ kind: "ready", revision: confirmed.revision });
    await send("/pty/write", { id: "fixture-worker", data: "\u001b[A" });
    expect((await activity()).activities[0].kind).toBe("ready");
    await send("/pty/send_submit", { id: "fixture-worker", text: "Different work authorized by another PM" });
    const invalidated = (await activity()).activities[0];
    expect(invalidated).toMatchObject({ taskId: first.taskId, kind: "unknown", reason: "Instruction submitted; execution attribution unverified", submission: { evidence: "46e92af R-B candidate; tests" } });
    const conflict = await fetch(`${base}/worker-activity`, { method: "POST",
      headers: { ...auth, "content-type": "application/json", "x-meridian-pm-token": PM_TOKEN },
      body: JSON.stringify({ op: "begin", sessionId: "fixture-worker" }) });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: expect.stringContaining("unacknowledged submission") });
    const next = await activity({ op: "begin", sessionId: "fixture-worker", force: true }, true);
    expect(next.taskId).not.toBe(first.taskId);
    expect(next.activity).toMatchObject({ kind: "working", submission: null, history: [{ taskId: first.taskId, evidence: "46e92af R-B candidate; tests" }] });
    await activity({ op: "report", sessionId: "fixture-worker", taskId: next.taskId, executionId: next.executionId, revision: next.revision, kind: "ready", evidence: "abcdef1 new candidate" });
    await send("/pty/write", { id: "fixture-worker", data: "\r" });
    expect((await activity()).activities[0].kind).toBe("unknown");
  });

  it("proxies runtime prefixes with the query intact and serves GET /projects itself", async () => {
    const res = await fetch(`${base}/tiles/folder-status?folder=C%3A%5Cdev`, { headers: auth });
    expect(await res.json()).toEqual({ ok: true, echoed: "/tiles/folder-status?folder=C%3A%5Cdev" });
    const projects = await fetch(`${base}/projects`, { headers: auth });
    expect(projects.status).toBe(200);
    expect(await projects.json()).toEqual([
      { folder: "C:\\dev\\Atlas", key: "atlas", name: "Atlas", permanent: false, pinned: false, workers: [] },
    ]);
    expect(runtime.captured.some((row) => row.path === "/projects")).toBe(false);
    const reload = await fetch(`${base}/projects/reload`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    expect(reload.status).toBe(200);
    expect(await reload.json()).toEqual({
      ok: true,
      projects: [{ folder: "C:\\dev\\Atlas", key: "atlas", name: "Atlas", permanent: false, pinned: false, workers: [] }],
    });
    expect(runtime.captured.some((row) => row.path.startsWith("/projects"))).toBe(false);
  });

  it("derives /models/policy from the profile document and refuses PUT with the profiles hint", async () => {
    const res = await fetch(`${base}/models/policy`, { headers: auth });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { state: string; revision: number; harnesses: Record<string, Record<string, unknown>>; baseline: Record<string, unknown> };
    expect(doc.state).toBe("active");
    // The fixture holds only the claude profile; the store backfills the other
    // baseline harnesses on first read and bumps the revision once.
    expect(doc.revision).toBe(2);
    expect(doc.harnesses.claude).toMatchObject({
      worker: { model: "opus[1m]", effort: "high" },
      workerFallback: null,
      previousWorker: { model: "opus[1m]", effort: "high" },
    });
    expect(doc.harnesses.claude).not.toHaveProperty("planner");
    expect(Object.keys(doc.baseline)).toContain("codex");
    const put = await fetch(`${base}/models/policy`, {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1, harnesses: {} }),
    });
    expect(put.status).toBe(409);
    expect(await put.json()).toEqual({ error: "policy is derived from profiles; PUT /profiles" });
  });

  it("answers /profiles, /usage and /accounts from the Bridge, never the runtime", async () => {
    const profiles = await fetch(`${base}/profiles`, { headers: auth });
    expect(profiles.status).toBe(200);
    expect((await profiles.json()) as { revision: number }).toMatchObject({ revision: 2 });
    const usage = await fetch(`${base}/usage`, { headers: auth });
    expect(usage.status).toBe(200);
    const roster = (await usage.json()) as { accounts: { accountId: string; status: string }[] };
    expect(roster.accounts.map((row) => row.accountId)).toContain("claude_work");
    const accounts = await fetch(`${base}/accounts`, { headers: auth });
    expect(accounts.status).toBe(200);
    expect((await accounts.json()) as { accounts: unknown[] }).toMatchObject({ accounts: expect.any(Array) });
    expect(runtime.captured).toHaveLength(0);
  });

  it("returns 404 JSON for an unknown API-shaped POST", async () => {
    const res = await fetch(`${base}/nowhere`, { method: "POST", headers: auth });
    expect(res.status).toBe(404);
  });
});
