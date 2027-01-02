import { createServer, type IncomingMessage, type Server } from "node:http";
import { request as httpRequest } from "node:http";
import { existsSync } from "node:fs";
import { readFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDiscoveringAccountBindingRegistry } from "./account-auth.js";
import { defaultAccountHomeBindings } from "./account-enrollment.js";
import { DEFAULT_ACCOUNT_POLICY, type AccountId, type AccountPolicyDocument } from "./account-types.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "test-daemon-token-0123456789";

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
      } else if (req.url === "/health") {
        payload = JSON.stringify({ service: "meridian-runtime", version: "0.3.0" });
      } else if (req.url === "/pty/list_sessions") {
        payload = JSON.stringify([
          { id: "fixture-terminal", harness: "cmd", alive: true, folder: "private-folder" },
          { id: "finished", harness: "codex", alive: false },
        ]);
      } else {
        payload = JSON.stringify({ ok: true, echoed: req.url });
      }
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, captured, scriptedStart };
}

describe("Bridge server", () => {
  it("uniformly rejects oversized profile JSON, including chunked bodies", async () => {
    const send = (path: string, text: string, chunked: boolean) => new Promise<{ status: number; body: any }>((done, reject) => {
      const req = httpRequest(base + path, { method: path === "/profiles" ? "PUT" : "POST",
        headers: { ...auth, "content-type": "application/json", ...(!chunked ? { "content-length": Buffer.byteLength(text) } : {}) } }, (res) => {
        let body = ""; res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => done({ status: res.statusCode!, body: JSON.parse(body) }));
      });
      req.on("error", reject);
      req.write(text.slice(0, 100)); req.end(text.slice(100));
    });
    // A profiles file is bounded by its own route, at 1 MiB, and not by the general limit before it.
    for (const [path, limit] of [["/profiles", 1024 * 1024]] as const) {
      for (const chunked of [false, true]) {
        expect((await send(path, "{}" + " ".repeat(65536), chunked)).status).not.toBe(413);
        expect((await send(path, "{}" + " ".repeat(limit - 2), chunked)).status).not.toBe(413);
        const rejected = await send(path, "{}" + " ".repeat(limit - 1), chunked);
        expect(rejected.status).toBe(413);
        expect(rejected.body.error).toContain("exceeds");
      }
    }
    // The account routes read through the same step and keep the general limit.
    for (const chunked of [false, true]) {
      const rejected = await send("/accounts/policy", "{}" + " ".repeat(65536 - 1), chunked);
      expect(rejected.status).toBe(413);
      expect(rejected.body.error).toContain("exceeds");
    }
  });

  it("reports an honest unstamped build identity", async () => {
    const health = await (await fetch(base + "/health", { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    expect(health).toMatchObject({ buildSha: "unstamped", buildDate: "unstamped", dirty: "unstamped" });
  });
  let root: string;
  let runtime: Awaited<ReturnType<typeof startFakeRuntime>>;
  let bridge: BridgeServer;
  let base: string;
  let claudeHome: string;
  let store: AccountStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-bridge-server-"));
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
        profiles: [
          {
            id: "claude",
            label: "Claude",
            harness: "claude",
            model: "claude-opus-5-6",
            effort: "high",
            accountRef: "claude_work",
            fallbackProfileId: null,
            rank: 1,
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
            capabilities: ["code"],
            limits: {},
          },
          {
            id: "opencode",
            label: "OpenCode",
            harness: "opencode",
            model: "example-local/qwen9.9-11b",
            effort: "n/a",
            accountRef: null,
            fallbackProfileId: null,
            rank: 3,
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
      JSON.stringify([{ key: "arbor", name: "Arbor", folder: "C:\\dev\\Arbor" }]),
      "utf8",
    );

    runtime = await startFakeRuntime();
    const profilesStore = new ProfilesStore(appDataDir, { log: () => {} });
    store = new AccountStore(appDataDir);
    await mkdir(join(appDataDir, "accounts"));
    await writeFile(store.policyFilePath, JSON.stringify({ ...DEFAULT_ACCOUNT_POLICY, enabled: false }));
    const accountManager = new DurableAccountManager(store);
    await accountManager.getPolicy();
    const accountBindings = createDiscoveringAccountBindingRegistry({
      discover: () => defaultAccountHomeBindings(
        { USERPROFILE: homes }, undefined, store.registeredAccounts.map((row) => row.id),
      ).bindings,
      allowlistedRoots: [homes],
    });
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir, tokenFile: join(appDataDir, "daemon-token"), maxBodyBytes: 64 * 1024 },
      token: TOKEN,
      accountManager,
      accountBindings,
      profilesStore,
      usageRoster: new UsageRosterService({
        loadAccounts: () => store.registeredAccounts,
        loadPolicy: () => store.getPolicy(),
        bindings: accountBindings,
        fetch: async () => new Response("{}", { status: 500 }),
      }),
      modelsCatalog: new ModelsCatalog(appDataDir, {
        listOpencodeModels: async () => [],
        fetchJson: async () => ({ data: [] }),
        readNousKey: async () => undefined,
      }),
      registryPath,
      uiDir,
      diagnosticsProbeRuntimeWs: async () => ({ state: "ok", detail: null }),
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

  it("reports only live terminals and real launch failures, excluding both from exports", async () => {
    expect((await fetch(base + "/diagnostics")).status).toBe(401);
    const read = async (query = "") => (await fetch(base + "/diagnostics" + query, { headers: auth })).json();
    expect((await read()).operations).toMatchObject({
      terminals: [{ id: "fixture-terminal", harness: "cmd" }], previews: [], recentErrors: [],
    });
    expect(runtime.captured.find(({ path }) => path === "/pty/list_sessions")?.headers.authorization).toBe(auth.authorization);
    runtime.scriptedStart.push({ status: 500, body: { error: "private-launch-detail" } });
    const start = await fetch(base + "/pty/start", {
      method: "POST", headers: auth, body: JSON.stringify({ id: "t2", program: "cmd" }),
    });
    expect(start.status).toBe(500);
    const local = await read();
    expect(local.operations.recentErrors).toEqual([
      { at: expect.any(String), kind: "Runtime", message: "Terminal launch failed (HTTP 500)." },
    ]);
    expect(JSON.stringify(local)).not.toMatch(/private-folder|finished|private-launch-detail/);
    const exported = await read("?export=1");
    expect(exported).not.toHaveProperty("operations");
    expect(JSON.stringify(exported)).not.toMatch(/fixture-terminal|private-launch-detail/);
    expect(runtime.captured.filter(({ path }) => path === "/pty/list_sessions")).toHaveLength(2);
  });

  it("hands a terminal's numbered writes to the Runtime in the order they were typed", async () => {
    const write = (data: string, seq: number, oldest: number) => fetch(`${base}/pty/write`, {
      method: "POST", headers: { ...auth, "content-type": "application/json", "x-meridian-client": "cockpit" },
      body: JSON.stringify({ id: "t1", data, viewer: "v1", viewer_version: 1, order_stream: "s1", order_seq: seq, order_base: oldest }),
    });
    // The second key overtakes the first on the way here, as it does on a link whose delay varies.
    const second = write("b", 1, 0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const first = write("a", 0, 0);
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const writes = runtime.captured.filter(({ path }) => path === "/pty/write").map(({ body }) => JSON.parse(body));
    expect(writes.map(({ data }) => data)).toEqual(["a", "b"]);
    // What the Runtime is sent is what the page sent, byte for byte.
    expect(writes[0]).toEqual({ id: "t1", data: "a", viewer: "v1", viewer_version: 1, order_stream: "s1", order_seq: 0, order_base: 0 });
    // A request the browser sent again after a cut connection is answered, and not typed a second time.
    const again = await write("b", 1, 0);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect(runtime.captured.filter(({ path }) => path === "/pty/write")).toHaveLength(2);
  });

  it("serves /health without a token and the UI shell at /", async () => {
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    // Nothing about where it is installed, which build it is or what it is doing.
    expect(Object.keys(await health.json() as object).sort()).toEqual(["ready", "service", "version"]);
    const known = await (await fetch(`${base}/health`, { headers: auth })).json();
    expect(known).toMatchObject({ service: "meridian-bridge", ready: true, chatTurns: 0, ui: { served: true, dir: expect.any(String) } });
    expect((await fetch(`${base}/health`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/health`, { headers: { origin: "https://other.invalid" } })).status).toBe(403);
    const shell = await fetch(`${base}/`);
    expect(await shell.text()).toBe("<html>cockpit</html>");
    const deep = await fetch(`${base}/some/client/route`);
    expect(await deep.text()).toBe("<html>cockpit</html>");
  });

  it("hands the request's own headers to the static files: a page already held is a 304 with its framing rules", async () => {
    const first = await fetch(`${base}/`);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    const again = await fetch(`${base}/`, { headers: { "if-none-match": etag! } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    for (const answer of [first, again]) {
      expect(answer.headers.get("cache-control")).toBe("no-cache");
      expect(answer.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(answer.headers.get("x-frame-options")).toBe("DENY");
    }
    // Saying the page is already held changes nothing about who may ask for it.
    const foreign = await fetch(`${base}/`, { headers: { origin: "https://other.invalid" } });
    const foreignHeld = await fetch(`${base}/`, { headers: { origin: "https://other.invalid", "if-none-match": etag! } });
    expect(foreignHeld.status).toBe(foreign.status === 200 ? 304 : foreign.status);
    const missing = await fetch(`${base}/assets/index-AbCd1234.js`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps image authentication and the live stream upgrade path ahead of static validation", async () => {
    const shell = await fetch(`${base}/`);
    const headers = { "if-none-match": shell.headers.get("etag")!, "accept-encoding": "br, gzip" };
    for (const [path, status] of [["/project-chat/image", 401], ["/live-ws", 404]] as const) {
      const response = await fetch(base + path, { headers });
      expect(response.status, path).toBe(status);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.has("etag")).toBe(false);
      expect(response.headers.has("content-encoding")).toBe(false);
    }
  });

  /** Signs a browser in as its page would, and returns the answer with the cookie the browser would send back. */
  async function signInBrowser(headers: Record<string, string> = {}) {
    const code = (await readFile(join(root, "app", "sign-in-code.txt"), "utf8")).split("\n")[0]!;
    const res = await fetch(`${base}/sign-in`, {
      method: "POST", body: JSON.stringify({ code }),
      headers: { origin: "http://127.0.0.1:8740", "content-type": "application/json", ...headers },
    });
    const setCookie = res.headers.get("set-cookie") ?? "";
    return { res, setCookie, cookie: setCookie.split(";")[0]!, text: await res.text() };
  }

  it("signs a browser in with a cookie, and never gives it the daemon token", async () => {
    const { res, setCookie, cookie, text } = await signInBrowser({ "user-agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36" });
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ ok: true, session: {
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), label: "Chrome on Windows (this computer)", createdAt: expect.any(String),
    } });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(cookie.split(".")[1]!);
    expect(setCookie).toMatch(/^meridian_session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict$/);

    // The cookie alone opens the Bridge's own routes, the build details in /health and the Runtime behind it.
    for (const path of ["/profiles", "/sign-in/code", "/pty/list_sessions"]) {
      expect((await fetch(base + path, { headers: { cookie } })).status, path).toBe(200);
    }
    expect(await (await fetch(`${base}/health`, { headers: { cookie } })).json()).toHaveProperty("buildSha");
    const upstream = runtime.captured.at(-1)!;
    expect(upstream.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(upstream.headers.cookie).toBeUndefined();
    // So do the routes whose body is read before they are reached, and a write that the Bridge passes on.
    expect((await fetch(`${base}/accounts/policy`, { method: "PUT", headers: { cookie, "content-type": "application/json" }, body: "{}" })).status).toBe(400);
    expect((await fetch(`${base}/pty/write`, { method: "POST", headers: { cookie }, body: '{"id":"t1","data":"a"}' })).status).toBe(200);

    // The same origin rules hold as for the token.
    expect((await fetch(`${base}/profiles`, { headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(`${base}/profiles`, { headers: { cookie, "sec-fetch-site": "same-site" } })).status).toBe(403);
  });

  it("refuses an ended, unknown or altered cookie, and keeps taking the daemon token", async () => {
    const { cookie, text } = await signInBrowser();
    const other = (await signInBrowser()).cookie;
    expect(await bridge.browserSessions.revoke(JSON.parse(text).session.id)).toBe(true);
    for (const bad of [cookie, `${other.slice(0, -4)}AAAA`, "meridian_session=x", `meridian_session=${TOKEN}`]) {
      for (const path of ["/profiles", "/pty/list_sessions", "/health"]) {
        expect((await fetch(base + path, { headers: { cookie: bad } })).status, `${path} ${bad}`).toBe(401);
      }
      expect((await fetch(`${base}/profiles`, { headers: { cookie: bad, ...auth } })).status).toBe(200);
    }
    expect((await fetch(`${base}/profiles`, { headers: { cookie: other } })).status).toBe(200);
    // The cockpit's files and the question whether the Bridge is up stay open to all.
    expect((await fetch(`${base}/`, { headers: { cookie } })).status).toBe(200);
  });

  it("gives a WebSocket ticket to a signed-in browser or the daemon token, and to nobody else", async () => {
    const { cookie } = await signInBrowser();
    const ask = (headers: Record<string, string>, method = "POST") => fetch(`${base}/ws-ticket`, { method, headers });
    const tickets = new Set<string>();
    for (const headers of [{ cookie }, { cookie, origin: "http://127.0.0.1:8740" }, auth]) {
      const res = await ask(headers as Record<string, string>);
      expect(res.status).toBe(200);
      const body = await res.json() as { ticket: string };
      expect(body).toEqual({ ticket: expect.stringMatching(/^[\w-]{43}$/), expiresInMs: 30_000 });
      tickets.add(body.ticket);
    }
    expect(tickets.size).toBe(3);
    expect((await ask({})).status).toBe(401);
    expect((await ask({ cookie: "meridian_session=x" })).status).toBe(401);
    expect((await ask({ cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await ask({ cookie, "sec-fetch-site": "same-site" })).status).toBe(403);
    // Never by a GET, which a link can make a browser send.
    expect((await ask({ cookie }, "GET")).status).toBe(404);
    const preflight = await ask({ origin: "http://localhost:1420" }, "OPTIONS");
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST");
  });

  describe("signed-in browsers", () => {
    const CLEARED = "meridian_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict";
    type Listed = { sessions: { id: string; label: string; current: boolean }[] };
    async function browser(userAgent: string) {
      const { cookie, text } = await signInBrowser({ "user-agent": userAgent });
      return { cookie, id: (JSON.parse(text) as { session: { id: string } }).session.id };
    }
    const list = (headers: Record<string, string>) => fetch(`${base}/sessions`, { headers });
    const revoke = (headers: Record<string, string>, body: unknown) => fetch(`${base}/sessions/revoke`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const rows = async (res: Response) => Object.fromEntries(((await res.json()) as Listed).sessions.map(({ id, current }) => [id, current]));
    const opens = async (cookie: string) => (await fetch(`${base}/profiles`, { headers: { cookie } })).status;

    it("lists them, marks the one that asks, and shows no secret or hash", async () => {
      const pc = await browser("Mozilla/5.0 (Windows NT 10.0) Chrome/143.0 Safari/537.36");
      const phone = await browser("Mozilla/5.0 (iPhone) Version/18.5 Safari/604.1");
      const res = await list({ cookie: pc.cookie });
      expect(res.status).toBe(200);
      const text = await res.text();
      const { sessions } = JSON.parse(text) as Listed;
      expect(sessions).toHaveLength(2);
      const time = expect.stringMatching(/^\d{4}-.*Z$/);
      expect(sessions).toContainEqual({ id: pc.id, label: "Chrome on Windows (this computer)", createdAt: time, lastSeenAt: time, current: true });
      expect(sessions).toContainEqual({ id: phone.id, label: "Safari on iPhone (this computer)", createdAt: time, lastSeenAt: time, current: false });
      const stored = JSON.parse(await readFile(join(root, "app", "browser-sessions.json"), "utf8")) as { sessions: { secretHash: string }[] };
      for (const secret of [...stored.sessions.map(({ secretHash }) => secretHash), pc.cookie.split(".")[1]!]) expect(text).not.toContain(secret);

      // A script with the daemon token is no browser. A page that sends the token beside its cookie is still itself.
      expect(await rows(await list(auth))).toEqual({ [pc.id]: false, [phone.id]: false });
      expect(await rows(await list({ ...auth, cookie: phone.cookie }))).toEqual({ [pc.id]: false, [phone.id]: true });
    });

    it("signs one browser out at once from another", async () => {
      const [pc, phone] = [await browser("Chrome/1"), await browser("Firefox/1")];
      const res = await revoke({ cookie: pc.cookie }, { id: phone.id });
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await rows(res)).toEqual({ [pc.id]: true });
      expect(await opens(phone.cookie)).toBe(401);
      expect(await opens(pc.cookie)).toBe(200);
      // One that is already gone is no error.
      expect(await rows(await revoke({ cookie: pc.cookie }, { id: phone.id }))).toEqual({ [pc.id]: true });
      // Its own, by id: signed out like any other, and its cookie goes.
      const own = await revoke({ cookie: pc.cookie }, { id: pc.id });
      expect(own.headers.get("set-cookie")).toBe(CLEARED);
      expect(await rows(own)).toEqual({});
      expect(await opens(pc.cookie)).toBe(401);
    });

    it("signs out every browser but the one that asks", async () => {
      const [pc, phone, tablet] = [await browser("Chrome/1"), await browser("Firefox/1"), await browser("Safari/1")];
      // With the daemon token beside the cookie too: the page's own browser stays.
      expect(await rows(await revoke({ ...auth, cookie: pc.cookie }, { allOther: true }))).toEqual({ [pc.id]: true });
      expect([await opens(pc.cookie), await opens(phone.cookie), await opens(tablet.cookie)]).toEqual([200, 401, 401]);
      // For a script, which has no browser of its own, every browser is another one.
      expect(await rows(await revoke(auth, { allOther: true }))).toEqual({});
      expect(await opens(pc.cookie)).toBe(401);
    });

    it("signs this browser out and takes its cookie away", async () => {
      const [pc, phone] = [await browser("Chrome/1"), await browser("Firefox/1")];
      const signOut = (headers: Record<string, string>) => fetch(`${base}/sign-out`, { method: "POST", headers });
      const res = await signOut({ cookie: pc.cookie });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(res.headers.get("set-cookie")).toBe(CLEARED);
      expect(await opens(pc.cookie)).toBe(401);
      expect((await signOut({ cookie: pc.cookie })).status).toBe(401);
      // The daemon token alone signs nobody out.
      expect((await signOut(auth)).status).toBe(200);
      expect(await rows(await list({ cookie: phone.cookie }))).toEqual({ [phone.id]: true });
    });

    it("refuses strangers, other origins and unclear requests, and ends nothing for them", async () => {
      const { cookie, id } = await browser("Chrome/1");
      const evil = { cookie, origin: "https://evil.example" };
      for (const [path, method] of [["/sessions", "GET"], ["/sessions/revoke", "POST"], ["/sign-out", "POST"]] as const) {
        expect((await fetch(base + path, { method })).status, path).toBe(401);
        const foreign = await fetch(base + path, { method, headers: evil });
        expect(foreign.status, path).toBe(403);
        expect(foreign.headers.get("set-cookie")).toBeNull();
        expect((await fetch(base + path, { method: method === "GET" ? "POST" : "GET", headers: { cookie } })).status, path).toBe(404);
      }
      for (const body of ["", "not json", "null", "[]", {}, { id: "" }, { id: 7 }, { allOther: false }, { allOther: "true" }, { id, allOther: true }]) {
        expect((await revoke({ cookie }, body)).status, JSON.stringify(body)).toBe(400);
      }
      expect((await revoke({ cookie }, { id, padding: "x".repeat(2000) })).status).toBe(413);
      expect(await rows(await list({ cookie }))).toEqual({ [id]: true });
    });
  });

  it("lists a browser once when it signs in again", async () => {
    const first = await signInBrowser();
    const second = await signInBrowser({ cookie: first.cookie });
    expect(bridge.browserSessions.list().map(({ id }) => id)).toEqual([JSON.parse(second.text).session.id]);
    expect((await fetch(`${base}/profiles`, { headers: { cookie: first.cookie } })).status).toBe(401);
    expect((await fetch(`${base}/profiles`, { headers: { cookie: second.cookie } })).status).toBe(200);
  });

  it("signs a browser in only for the code, once, from a page of its own", async () => {
    const page = { origin: "http://127.0.0.1:8740", "content-type": "application/json" };
    // What a browser would send is no proof: any program can send it.
    const asked = await fetch(`${base}/token-bootstrap`, { headers: page });
    expect(asked.status).toBe(401);
    expect(await asked.json()).toEqual({ error: expect.any(String), signIn: true });
    expect((await fetch(`${base}/token-bootstrap`, { headers: { origin: "https://evil.example" } })).status).toBe(403);

    const code = (await readFile(join(root, "app", "sign-in-code.txt"), "utf8")).split("\n")[0]!;
    const signIn = (given: unknown, headers: Record<string, string> = page) => fetch(`${base}/sign-in`, { method: "POST", headers, body: JSON.stringify({ code: given }) });
    expect((await signIn(code, { ...page, origin: "https://evil.example" })).status).toBe(403);
    expect((await signIn("AAAA-AAAA")).status).toBe(403);
    expect((await fetch(`${base}/sign-in`, { method: "POST", headers: page, body: "not json" })).status).toBe(403);
    const done = await signIn(code.toLowerCase());
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ ok: true });
    expect((await signIn(code)).status).toBe(403);

    // A browser that is signed in can show the next one.
    expect((await fetch(`${base}/sign-in/code`)).status).toBe(401);
    const next = await (await fetch(`${base}/sign-in/code`, { headers: auth })).json() as { code: string };
    expect(next.code).not.toBe(code);
    expect((await signIn(next.code)).status).toBe(200);
  });

  it("keeps the sign-in code usable if saving the session fails, and gives one session on concurrent sign-ins", async () => {
    const page = { origin: "http://127.0.0.1:8740", "content-type": "application/json" };
    const signIn = (given: string) => fetch(`${base}/sign-in`, { method: "POST", headers: page, body: JSON.stringify({ code: given }) });
    const code = (await readFile(join(root, "app", "sign-in-code.txt"), "utf8")).split("\n")[0]!;

    // Block saving browser-sessions.json by placing a directory in its path.
    const sessionsPath = join(root, "app", "browser-sessions.json");
    await mkdir(sessionsPath, { recursive: true });
    const failed = await signIn(code);
    expect(failed.status).toBe(503);
    expect(bridge.browserSessions.list()).toEqual([]);

    // Once the file can be written again, the same code still works — and two concurrent requests yield one session.
    await rm(sessionsPath, { recursive: true, force: true });
    const [a, b] = await Promise.all([signIn(code), signIn(code)]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 403]);
    expect(bridge.browserSessions.list()).toHaveLength(1);
    // And the used code cannot be used again.
    expect((await signIn(code)).status).toBe(403);
  });

  it("waits 30 seconds for a request's headers, and never cuts a connection for being quiet", () => {
    expect(bridge.server.headersTimeout).toBe(30_000);
    expect(bridge.server.timeout).toBe(0);
  });

  it("requires the bearer token on every other route", async () => {
    for (const path of ["/profiles", "/usage", "/projects", "/pty/list_sessions", "/models/policy", "/accounts"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(401);
    }
  });

  it("injects the account home into POST /pty/start when a profile_id is given", async () => {
    const body = { id: "t1", program: "claude", cwd: "C:\\dev\\Arbor", model: "claude-opus-5-6", profile_id: "claude" };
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
    const plain = { id: "t2", program: "claude", cwd: "C:\\dev\\Arbor" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(plain) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual({ ...plain, env: { DISABLE_AUTOUPDATER: "1" } });

    const deliberateNull = { id: "t2-null", program: "claude", cwd: "C:\\dev\\Arbor", account_id: null };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(deliberateNull) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual({ ...deliberateNull, env: { DISABLE_AUTOUPDATER: "1" } });

    const grok = { id: "t3", program: "grok", cwd: "C:\\dev\\Arbor", profile_id: "grok" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(grok) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(grok);

    const opencode = { id: "t4", program: "opencode", cwd: "C:\\dev\\Arbor", profile_id: "opencode" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(opencode) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(opencode);

    const muse = { id: "t5", program: "muse", cwd: "C:\\dev\\Arbor", profile_id: "muse" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(muse) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(muse);
  });

  it("forwards freeform terminal intent unchanged", async () => {
    const freeform = { id: "free-1", program: "cmd", cwd: "C:\\dev\\Arbor", terminal_kind: "freeform" };
    await fetch(`${base}/pty/start`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(freeform) });
    expect(JSON.parse(runtime.captured.at(-1)!.body)).toEqual(freeform);
  });

  it("rejects POST /pty/start with 400 and does not call runtime when account binding cannot be resolved", async () => {
    const capturedBefore = runtime.captured.length;
    const body = { id: "t-fail", program: "claude", cwd: "C:\\dev\\Arbor", account_id: "claude_personal_2" };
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
    const badType = { id: "t-badtype", program: "claude", cwd: "C:\\dev\\Arbor", account_id: 12345 };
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
    const mismatch = { id: "t-mismatch", program: "grok", cwd: "C:\\dev\\Arbor", profile_id: "claude" };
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

  it("does not proxy retired seat or tiles routes to the Runtime", async () => {
    for (const path of ["/seats/resume", "/seats/open", "/tiles/send", "/tiles/read"]) {
      expect((await fetch(base + path, { method: "POST", headers: auth })).status).toBe(404);
    }
    expect(runtime.captured.some((row) => row.path.startsWith("/seats/") || row.path.startsWith("/tiles/"))).toBe(false);
  });

  it("keeps unknown project routes away from the Runtime", async () => {
    const response = await fetch(`${base}/projects/unknown`, { method: "POST", headers: auth });
    expect(response.status).toBe(404);
    expect(runtime.captured.some((row) => row.path === "/projects/unknown")).toBe(false);
  });

  describe("GET /projects/recent-sessions", () => {
    const recent = (query: string, init: RequestInit = {}) =>
      fetch(`${base}/projects/recent-sessions${query}`, { headers: auth, ...init });
    const forwarded = () => runtime.captured.filter((row) => row.path.startsWith("/projects/recent-sessions"));
    const registered = "/projects/recent-sessions?folder=C%3A%5Cdev%5CArbor";

    it("passes a registered project's folder on to the Runtime", async () => {
      const res = await recent("?folder=C%3A%5Cdev%5CArbor&limit=5");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, echoed: `${registered}&limit=5` });
    });

    it.runIf(process.platform === "win32")("ignores letter case and the kind of slash on Windows", async () => {
      const res = await recent(`?folder=${encodeURIComponent("c:/DEV/arbor/")}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, echoed: registered });
    });

    it("refuses a request without a folder", async () => {
      for (const query of ["", "?limit=5", "?folder=", "?folder"]) {
        expect((await recent(query)).status, query).toBe(400);
      }
      expect(forwarded()).toEqual([]);
    });

    it("refuses a folder that is not a registered project", async () => {
      for (const folder of ["C:\\dev", "C:\\dev\\Arbor\\src", "C:\\dev\\Arbor\\..\\Other", "C:\\dev\\Arbor2", "\\\\host\\share", "/etc"]) {
        expect((await recent(`?folder=${encodeURIComponent(folder)}`)).status, folder).toBe(403);
      }
      expect(forwarded()).toEqual([]);
    });

    it("sends the Runtime only the folder it checked", async () => {
      await recent("?folder=C%3A%5Cdev%5CArbor&folder=C%3A%5Cother&limit=5%26folder%3DC%3A%5Cother&x=1");
      expect(forwarded().map((row) => row.path)).toEqual([`${registered}&limit=5%26folder%3DC%3A%5Cother`]);
      expect((await recent("?folder=C%3A%5Cother&folder=C%3A%5Cdev%5CArbor")).status).toBe(403);
    });

    it("needs the token, is read only, and refuses when the project list cannot be read", async () => {
      const query = "?folder=C%3A%5Cdev%5CArbor";
      expect((await recent(query, { headers: {} })).status).toBe(401);
      expect((await recent(query, { method: "POST" })).status).toBe(404);
      await writeFile(join(root, "projects.json"), "not json", "utf8");
      expect((await recent(query)).status).toBe(503);
      expect(forwarded()).toEqual([]);
    });
  });

  it("proxies runtime prefixes with the query intact and serves GET /projects itself", async () => {
    const res = await fetch(`${base}/pty/size?id=tile-1`, { headers: auth });
    expect(await res.json()).toEqual({ ok: true, echoed: "/pty/size?id=tile-1" });
    const projects = await fetch(`${base}/projects`, { headers: auth });
    expect(projects.status).toBe(200);
    expect(await projects.json()).toEqual([
      { folder: "C:\\dev\\Arbor", key: "arbor", name: "Arbor", permanent: false, pinned: false },
    ]);
    expect(runtime.captured.some((row) => row.path === "/projects")).toBe(false);
    const reload = await fetch(`${base}/projects/reload`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    expect(reload.status).toBe(200);
    expect(await reload.json()).toEqual({
      ok: true,
      projects: [{ folder: "C:\\dev\\Arbor", key: "arbor", name: "Arbor", permanent: false, pinned: false }],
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
      primary: { model: "claude-opus-5-6", effort: "high" },
      fallback: null,
      previousPrimary: { model: "claude-opus-5-6", effort: "high" },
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

  it("keeps a referenced account and its fallback position until the last terminal profile releases it", async () => {
    const policy = await store.getPolicy();
    policy.policies.find((row) => row.provider === "claude")!.fallbackOrder = ["claude_work"];
    const before = await store.savePolicy(policy, policy.revision);
    const remove = (expectedRevision = before.revision) => fetch(base + "/accounts/remove", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ id: "claude_work", expectedRevision }),
    });
    const profiles = new ProfilesStore(join(root, "app"), { log: () => {} });
    const doc = await profiles.tryLoad();
    const first = doc!.profiles[0]!;
    const both = await profiles.save([...doc!.profiles, {
      ...first, id: "second", label: "Private label", accountRef: " claude_work ", rank: 10,
    }], doc!.revision);
    expect((await remove(policy.revision)).status).toBe(409);
    const blocked = await remove();
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toEqual({
      code: "account_in_use", profileIds: ["claude", "second"], error: expect.stringMatching(/terminal profile/i),
    });
    const one = await profiles.save(both.profiles.filter((p) => p.id !== first.id), both.revision);
    expect((await remove()).status).toBe(400);
    expect(await store.getPolicy()).toEqual(before);
    expect(store.registeredAccounts.some((row) => row.id === "claude_work")).toBe(true);
    await profiles.save(one.profiles.map((p) => ({ ...p, accountRef: null })), one.revision);
    expect((await remove()).status).toBe(200);
  });

  it("does not remove an account when the terminal profiles cannot be read", async () => {
    await writeFile(join(root, "app", "profiles.json"), "{");
    const res = await fetch(base + "/accounts/remove", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ id: "claude_work", expectedRevision: 1 }),
    });
    expect(res.status).toBe(500);
    expect((await store.getPolicy()).revision).toBe(1);
  });

  it.each(["claude", "codex"] as const)("manages a new %s login, policy and usage through native routes", async (provider) => {
    const change = (path: string, body: unknown) => fetch(base + "/accounts/" + path, {
      method: path === "policy" ? "PUT" : "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const usage = async () => (await (await fetch(base + "/usage", { headers: auth })).json() as {
      accounts: { accountId: string; label: string }[];
    }).accounts;
    const initial = await usage();
    const added = await change("add", { provider, label: "Additional", expectedRevision: 1 });
    expect(added.status).toBe(200);
    const { id, policy } = await added.json() as { id: AccountId; policy: AccountPolicyDocument };
    expect(id).toMatch(new RegExp("^" + provider + "_[a-f0-9]{32}$"));
    expect(policy.revision).toBe(2);
    expect((await change("rename", { id, label: "Stale", expectedRevision: 1 })).status).toBe(409);
    expect((await change("rename", { id, label: "New name", expectedRevision: 2 })).status).toBe(200);
    expect(await usage()).toContainEqual(expect.objectContaining({ accountId: id, label: "New name" }));
    const verify = await change("verify", { id });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toMatchObject({ account: { id, state: "login_required", identityVerified: false } });

    const next = await store.getPolicy();
    delete next.enabled;
    const row = next.policies.find((p) => p.provider === provider)!;
    const old = row.primary;
    row.primary = id;
    row.fallbackOrder = [old];
    const save = () => change("policy", { expectedRevision: next.revision, policy: next });
    expect((await save()).status).toBe(409);
    const home = join(root, "homes", ".meridian-" + id);
    await mkdir(home);
    await store.updateAccountHealth(id, { state: "ready", identityVerified: true });
    expect((await save()).status).toBe(200);
    expect((await change("remove", { id, expectedRevision: 4 })).status).toBe(400);
    expect((await change("remove", { id: old, expectedRevision: 4 })).status).toBe(200);
    const after = await store.getPolicy();
    expect(after.policies.find((p) => p.provider === provider)).toMatchObject({ primary: id, fallbackOrder: [] });
    expect(await usage()).toHaveLength(initial.length);
    expect((await change("sign-in", { id: old })).status).toBe(400);
    expect(runtime.captured).toHaveLength(0);
  });

  it("restricts edits to the authenticated multi-login roster and rejects path or secret input", async () => {
    const path = base + "/accounts/add";
    expect((await fetch(path, { method: "POST" })).status).toBe(401);
    expect((await fetch(path, { headers: auth })).status).toBe(405);
    for (const fields of [
      { provider: "grok" }, { label: "  " }, { label: "sk-synthetic-secret" },
      { label: "../folder" }, { home: "private" }, { id: "claude_work" },
    ]) {
      const res = await fetch(path, {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: 1, provider: "claude", label: "Extra", ...fields }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toMatch(/synthetic|private|folder/);
    }
    expect((await store.getPolicy()).revision).toBe(1);
    const snapshot = await (await fetch(base + "/accounts", { headers: auth })).json() as {
      singleLoginProviders: { provider: string }[];
    };
    expect(snapshot.singleLoginProviders.map((row) => row.provider)).toEqual(["opencode", "grok", "antigravity", "muse"]);
  });

  it("returns 404 JSON for an unknown API-shaped POST", async () => {
    const res = await fetch(`${base}/nowhere`, { method: "POST", headers: auth });
    expect(res.status).toBe(404);
  });

  it("does not serve retired Insights routes or create an insights folder on start", async () => {
    const collect = await fetch(`${base}/insights/collect`, { method: "POST", headers: auth });
    expect(collect.status).toBe(404);
    expect(existsSync(join(root, "app", "insights"))).toBe(false);
  });

  it("exposes ETag and allows If-None-Match across loopback origins for the session list while keeping sign-in plain", async () => {
    const projectDir = join(root, "project-alpha");
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(root, "projects.json"),
      JSON.stringify([{ key: "alpha", name: "Alpha", folder: projectDir }]),
      "utf8",
    );
    const devOrigin = "http://localhost:1420";
    const preflight = await fetch(`${base}/project-chat/sessions?project=alpha`, {
      method: "OPTIONS",
      headers: { origin: devOrigin },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(devOrigin);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("if-none-match");

    const first = await fetch(`${base}/project-chat/sessions?project=alpha`, {
      headers: { ...auth, origin: devOrigin },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("vary")).toBe("Accept-Encoding");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[\w-]+"$/);

    const second = await fetch(`${base}/project-chat/sessions?project=alpha`, {
      headers: { ...auth, origin: devOrigin, "if-none-match": etag! },
    });
    expect(second.status).toBe(304);
    expect(second.headers.get("access-control-allow-origin")).toBe(devOrigin);
    expect(second.headers.get("access-control-expose-headers")).toBe("ETag");
    expect(second.headers.get("etag")).toBe(etag);
    expect(await second.text()).toBe("");

    // Sign-in, token-bootstrap, health, and other JSON routes stay on plain sendJson (no ETag, no 304, no compression).
    const probeHeaders = { "accept-encoding": "br, gzip", "if-none-match": "*" };
    const bootstrap = await fetch(`${base}/token-bootstrap`, {
      headers: { origin: devOrigin, ...probeHeaders },
    });
    expect(bootstrap.status).toBe(401);
    expect(bootstrap.headers.get("etag")).toBeNull();
    expect(bootstrap.headers.get("content-encoding")).toBeNull();
    expect(bootstrap.headers.get("cache-control")).toBeNull();

    const codeRes = await fetch(`${base}/sign-in/code`, {
      headers: { ...auth, ...probeHeaders },
    });
    expect(codeRes.status).toBe(200);
    expect(codeRes.headers.get("etag")).toBeNull();
    expect(codeRes.headers.get("content-encoding")).toBeNull();
    const { code } = (await codeRes.json()) as { code: string };

    const signedIn = await fetch(`${base}/sign-in`, {
      method: "POST",
      headers: { origin: devOrigin, "content-type": "application/json", ...probeHeaders },
      body: JSON.stringify({ code }),
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get("etag")).toBeNull();
    expect(signedIn.headers.get("content-encoding")).toBeNull();
    expect(await signedIn.json()).toMatchObject({ ok: true });

    for (const plainPath of ["/health", "/project-chat/status?project=alpha"]) {
      const plain = await fetch(`${base}${plainPath}`, {
        headers: { ...auth, origin: devOrigin, ...probeHeaders },
      });
      expect(plain.status).toBe(200);
      expect(plain.headers.get("etag")).toBeNull();
      expect(plain.headers.get("content-encoding")).toBeNull();
    }
  });
});
