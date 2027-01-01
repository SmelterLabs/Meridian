import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAccountBindingRegistry } from "./account-auth.js";
import { AccountStore, DurableAccountManager } from "./account-store.js";
import { LIVE_STREAM_ROUTES, LIVE_STREAM_WS_PATH, LiveStreamResponse } from "./live-stream-ws.js";
import { ModelsCatalog } from "./models-catalog.js";
import { ProfilesStore } from "./profiles.js";
import { keepStreamAlive } from "./project-chat/stream-heartbeat.js";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { UsageRosterService } from "./usage/roster.js";

const TOKEN = "live-stream-token";
const FAKE_CLI = fileURLToPath(new URL("./project-chat/fake-cli.mjs", import.meta.url));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A masked client-to-server frame. */
function clientFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] = masked[i]! ^ mask[i % 4]!;
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}

interface Frame { opcode: number; data: Buffer }

/** A WebSocket client small enough to see every byte: the handshake's status, then the frames. */
async function openSocket(port: number, query: Record<string, string>, headers: Record<string, string> = {}, allowHalfOpen = false) {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  const lines = [
    `GET ${LIVE_STREAM_WS_PATH}?${new URLSearchParams(query)} HTTP/1.1`,
    ...Object.entries({ Host: `127.0.0.1:${port}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), "Sec-WebSocket-Version": "13", ...headers })
      .map(([name, value]) => `${name}: ${value}`),
    "", "",
  ];
  let pending = Buffer.alloc(0);
  let closed = false;
  let wake: (() => void) | undefined;
  socket.on("data", (data: Buffer) => { pending = Buffer.concat([pending, data]); wake?.(); });
  socket.on("close", () => { closed = true; wake?.(); });
  socket.on("error", () => {});
  socket.write(lines.join("\r\n"));
  const more = (timeoutMs: number) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { wake = undefined; reject(new Error("Timed out waiting for the Bridge.")); }, timeoutMs);
    wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
  });
  while (!pending.includes("\r\n\r\n")) {
    if (closed) break;
    await more(5_000);
  }
  const headEnd = pending.indexOf("\r\n\r\n");
  const status = Number(pending.subarray(0, 12).toString("latin1").split(" ")[1]);
  pending = headEnd < 0 ? Buffer.alloc(0) : pending.subarray(headEnd + 4);

  async function frame(timeoutMs = 5_000): Promise<Frame | null> {
    for (;;) {
      if (pending.length >= 2) {
        let length = pending[1]! & 0x7f;
        let offset = 2;
        if (length === 126 && pending.length >= 4) { length = pending.readUInt16BE(2); offset = 4; }
        else if (length === 127 && pending.length >= 10) { length = Number(pending.readBigUInt64BE(2)); offset = 10; }
        if (length < 126 || offset > 2) {
          if (pending.length >= offset + length) {
            const out = { opcode: pending[0]! & 0x0f, data: Buffer.from(pending.subarray(offset, offset + length)) };
            pending = pending.subarray(offset + length);
            return out;
          }
        }
      }
      if (closed) return null;
      await more(timeoutMs);
    }
  }
  let text = "";
  /** The next line of the stream, blank keep-alive lines included. */
  async function line(timeoutMs = 5_000): Promise<string> {
    while (!text.includes("\n")) {
      const next = await frame(timeoutMs);
      if (!next || next.opcode === 8) throw new Error("The stream ended.");
      if (next.opcode === 2) text += next.data.toString("utf8");
    }
    const end = text.indexOf("\n");
    const out = text.slice(0, end);
    text = text.slice(end + 1);
    return out;
  }
  async function event(): Promise<Record<string, unknown>> {
    for (;;) {
      const next = await line();
      if (next.trim()) return JSON.parse(next) as Record<string, unknown>;
    }
  }
  /** The Bridge's first frame: the status, and the body of a refusal. */
  async function answer(): Promise<{ status: number; body?: string }> {
    const first = await frame();
    expect(first?.opcode).toBe(1);
    return JSON.parse(first!.data.toString("utf8")) as { status: number; body?: string };
  }
  const ended = () => new Promise<void>((resolve) => { if (closed) resolve(); else socket.once("close", () => resolve()); });
  return { socket, status, frame, line, event, answer, ended, isClosed: () => closed };
}

describe("live streams over a WebSocket", () => {
  let root: string;
  let bridge: BridgeServer;
  let port: number;
  let base: string;
  let closed = false;
  const sockets: Socket[] = [];
  const aborts: AbortController[] = [];
  const auth = { Authorization: `Bearer ${TOKEN}` };

  beforeEach(async () => {
    closed = false;
    root = mkdtempSync(join(tmpdir(), "meridian-live-ws-"));
    const project = join(root, "project");
    const claudeHome = join(root, "claude-home");
    mkdirSync(project); mkdirSync(claudeHome);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
    git("init", "-b", "main"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test");
    writeFileSync(join(project, "README.md"), "# Demo\n");
    git("add", "README.md"); git("commit", "-m", "initial");
    const registryPath = join(root, "registry.json");
    writeFileSync(registryPath, JSON.stringify([{ key: "alpha", folder: project }]));
    await startBridge();
  });

  async function startBridge(hold?: (resume: () => void) => void) {
    const registryPath = join(root, "registry.json");
    const claudeHome = join(root, "claude-home");
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: root, tokenFile: join(root, "unused"), maxBodyBytes: 65536, taskHome: join(root, "tasks") },
      token: TOKEN,
      accountManager: new DurableAccountManager(new AccountStore(root)),
      accountBindings: createAccountBindingRegistry([{ accountId: "claude_personal", home: claudeHome }], { allowlistedRoots: [root] }),
      profilesStore: new ProfilesStore(root),
      usageRoster: new UsageRosterService({ fetch: async () => new Response("{}") }),
      modelsCatalog: new ModelsCatalog(root),
      registryPath,
      uiDir: root,
      termhostOrigin: "http://127.0.0.1:1",
      projectChatSpawn: (req) => {
        const child = spawn(process.execPath, [FAKE_CLI, req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });
        if (hold) {
          child.stdin.cork();
          hold(() => child.stdin.uncork());
        }
        return child;
      },
      findProcessesInFolder: async () => ({ status: "ok" as const, processes: [] }),
    });
    await new Promise<void>((done) => bridge.server.listen(0, "127.0.0.1", done));
    port = (bridge.server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  }

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const abort of aborts.splice(0)) abort.abort();
    if (!closed) await bridge.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* a worktree handle on Windows */ }
  });

  const CHAT = "/project-chat/stream?project=alpha&context=1";
  /** A ticket for one socket, asked for as a page does. */
  async function ticketFor(headers: Record<string, string> = auth): Promise<string> {
    const response = await fetch(`${base}/ws-ticket`, { method: "POST", headers });
    expect(response.status).toBe(200);
    return (await response.json() as { ticket: string }).ticket;
  }
  async function ws(path: string | undefined, over: { ticket?: string | null; headers?: Record<string, string>; query?: Record<string, string> } = {}) {
    const query: Record<string, string> = { ...over.query };
    if (over.ticket !== null) query.ticket = over.ticket ?? await ticketFor();
    if (path !== undefined) query.path = path;
    const client = await openSocket(port, query, over.headers);
    sockets.push(client.socket);
    return client;
  }
  /** The same stream as a plain GET: its status, its body when refused, and its lines. */
  async function get(path: string) {
    const abort = new AbortController();
    aborts.push(abort);
    const response = await fetch(base + path, { headers: auth, signal: abort.signal });
    if (response.status !== 200) return { status: response.status, body: await response.text(), event: async () => ({}) as Record<string, unknown> };
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    async function event(): Promise<Record<string, unknown>> {
      for (;;) {
        while (!text.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("The stream ended.");
          text += decoder.decode(chunk.value, { stream: true });
        }
        const end = text.indexOf("\n");
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        if (line.trim()) return JSON.parse(line) as Record<string, unknown>;
      }
    }
    return { status: 200, body: "", event };
  }
  /** The status a plain GET gets when it carries these headers, however the Bridge ends it. */
  function getStatus(path: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, headers: { ...auth, ...headers } }, (res) => { resolve(res.statusCode ?? 0); res.destroy(); });
      req.on("error", reject);
      req.end();
    });
  }
  const post = (route: string, body: Record<string, unknown>) => fetch(`${base}/project-chat/${route}`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ project: "alpha", ...body }), signal: AbortSignal.timeout(8000),
  });
  async function until(stream: { event(): Promise<Record<string, unknown>> }, done: (event: Record<string, unknown>) => boolean) {
    const seen: Record<string, unknown>[] = [];
    for (;;) {
      const event = await stream.event();
      seen.push(event);
      if (done(event)) return seen;
    }
  }
  const finished = (event: Record<string, unknown>) => event.type === "turn" && event.state === "finished";

  it("carries exactly what the plain stream carries, in the same order", async () => {
    const plain = await get(CHAT);
    const socket = await ws(CHAT);
    expect(socket.status).toBe(101);
    expect(await socket.answer()).toEqual({ status: 200 });
    // Both start with the whole conversation.
    const first = await socket.event();
    expect(first.type).toBe("snapshot");
    expect(first).toEqual(await plain.event());
    // A turn reaches both, event for event.
    expect((await post("send", { text: "[fake:echo-prompt] hello", attachments: [] })).status).toBe(200);
    const [overSocket, overHttp] = await Promise.all([until(socket, finished), until(plain, finished)]);
    expect(overSocket.length).toBeGreaterThan(2);
    expect(overSocket).toEqual(overHttp);
  });

  it.each(["codex", "antigravity"])("opens a saved %s chat with image references over both transports before the handshake", async (provider) => {
    const seed = await get(CHAT);
    const { models } = await seed.event() as { models: { id: string }[] };
    const model = models.find(({ id }) => id.startsWith(provider + ":"))!.id;
    expect((await post("model", { model })).status).toBe(200);
    const bytes = Buffer.alloc(1024, 7);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const image = { name: "photo.png", mediaType: "image/png", base64: bytes.toString("base64") };
    expect((await post("send", { text: "saved", attachments: [image] })).status).toBe(200);
    await until(seed, finished);
    aborts.pop()!.abort();
    await bridge.close();

    // Hold initialize until both readers have the saved transcript and can fetch its image.
    const starts: (() => void)[] = [];
    await startBridge((resume) => starts.push(resume));
    const path = CHAT + "&images=ref";
    const socket = await ws(path);
    expect(await socket.answer()).toEqual({ status: 200 });
    const plain = await get(path);
    try {
      const first = await socket.event();
      expect(first.type).toBe("snapshot");
      expect(first).toEqual(await plain.event());
      const legacy = await get(CHAT);
      expect(JSON.stringify(await legacy.event())).toContain(image.base64);
      expect(JSON.stringify(first)).not.toContain(image.base64);
      const messages = first.messages as { images?: { url: string }[] }[];
      const ref = messages.find((m) => m.images?.length)!.images![0]!;
      expect(ref).toMatchObject({ name: image.name, bytes: bytes.length, url: expect.stringContaining("/project-chat/image?") });
      const response = await fetch(base + ref.url, { headers: auth });
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect((await post("send", { text: "immediate", attachments: [image] })).status).toBe(200);
    } finally {
      for (const resume of starts) resume();
    }
    const [overSocket, overHttp] = await Promise.all([until(socket, finished), until(plain, finished)]);
    expect(starts).toHaveLength(1);
    expect(overSocket).toEqual(overHttp);
    expect(overSocket.some((event) => event.type === "snapshot")).toBe(false);
    expect(JSON.stringify(overSocket)).toContain("/project-chat/image?");
    expect(JSON.stringify(overSocket)).not.toContain(image.base64);
  });

  it("pushes the same scoped task-list hint over a socket and a fetched chat with image references", async () => {
    const path = CHAT + "&list=1&images=ref";
    const plain = await get(path);
    const socket = await ws(path);
    expect(await socket.answer()).toEqual({ status: 200 });
    expect(await socket.event()).toEqual(await plain.event());
    expect((await post("session/create", { title: "List update", draft: true })).status).toBe(200);
    const hint = { type: "list-changed", project: "alpha" };
    expect(await socket.event()).toEqual(hint);
    expect(await plain.event()).toEqual(hint);
  });

  it("carries a task's review stream as the plain stream does", async () => {
    const created = await post("session/create", { title: "A task to review" });
    expect(created.status).toBe(200);
    const { session } = await created.json() as { session: { id: string } };
    const path = `/project-chat/review/stream?project=alpha&session=${session.id}`;
    const plain = await get(path);
    const socket = await ws(path);
    expect(await socket.answer()).toEqual({ status: 200 });
    const first = await socket.event();
    expect(first.type).toBe("snapshot");
    expect(first).toEqual(await plain.event());
  });

  it("refuses a missing, wrong or used ticket before anything else, and the daemon token in the address", async () => {
    const used = await ticketFor();
    expect((await ws(CHAT, { ticket: used })).status).toBe(101);
    for (const ticket of [null, "", "wrong", TOKEN, used]) {
      const refused = await ws(CHAT, { ticket });
      expect(refused.status, String(ticket)).toBe(401);
      await refused.ended();
    }
    expect((await ws(CHAT, { ticket: null, query: { token: TOKEN } })).status).toBe(401);
    // The ticket is checked first: a page from elsewhere with none learns nothing about origins.
    expect((await ws(CHAT, { ticket: "wrong", headers: { Origin: "http://elsewhere.example" } })).status).toBe(401);
  });

  it("admits a page exactly when a plain GET from that page is admitted", async () => {
    const pages: Record<string, string>[] = [
      {},
      { Origin: "http://127.0.0.1:8740" },
      { Origin: "http://localhost:1420" },
      { Origin: "http://elsewhere.example" },
      { Origin: "null" },
      { Origin: `http://127.0.0.1:${port}` },
      { Host: "elsewhere.example" },
      { Host: "elsewhere.example", Origin: "http://elsewhere.example" },
      { Origin: "https://cockpit.example", "X-Forwarded-Host": "cockpit.example" },
    ];
    const outcomes: string[] = [];
    for (const headers of pages) {
      const plain = await getStatus(CHAT, headers);
      const socket = await ws(CHAT, { headers });
      expect([200, 403]).toContain(plain);
      expect(socket.status, JSON.stringify(headers)).toBe(plain === 200 ? 101 : 403);
      outcomes.push(`${plain}`);
      socket.socket.destroy();
    }
    // Both answers occur: the comparison above is not all one way.
    expect(new Set(outcomes)).toEqual(new Set(["200", "403"]));
  });

  it("serves the two stream routes and nothing else", async () => {
    expect(LIVE_STREAM_ROUTES).toEqual(["/project-chat/stream", "/project-chat/review/stream"]);
    const others = [
      undefined, "", "/", "/health", "/token-bootstrap", "/sign-in/code", "/profiles", "/accounts",
      "/project-chat/sessions?project=alpha", "/project-chat/status?project=alpha", "/project-chat/context?project=alpha",
      "/project-chat/review?project=alpha&session=x", "/project-chat/stream/../sessions?project=alpha",
      "/project-chat/stream/", "/project-chat/streams?project=alpha", "/PROJECT-CHAT/STREAM?project=alpha",
      "/termhost-ws", "/diagnostics/token-usage", "http://elsewhere.example/health", "//elsewhere.example/health", "http://[bad",
    ];
    for (const path of others) {
      const refused = await ws(path);
      expect(refused.status, String(path)).toBe(400);
      await refused.ended();
    }
    // A host named in the path is dropped: the route is still this Bridge's own.
    const own = await ws(`http://elsewhere.example${CHAT}`);
    expect(own.status).toBe(101);
    expect(await own.answer()).toEqual({ status: 200 });
  });

  it("tells a page that a socket reaches the Bridge, by the same admission and with no route served", async () => {
    const probe = await ws(undefined, { query: { probe: "1" } });
    expect(probe.status).toBe(101);
    expect(await probe.answer()).toEqual({ status: 204, body: "" });
    expect((await probe.frame())?.opcode).toBe(8);
    await probe.ended();
    // The ticket, then the origin, exactly as for a stream.
    expect((await ws(undefined, { query: { probe: "1" }, ticket: "wrong" })).status).toBe(401);
    expect((await ws(undefined, { query: { probe: "1" }, ticket: null })).status).toBe(401);
    expect((await ws(undefined, { query: { probe: "1" }, headers: { Origin: "http://elsewhere.example" } })).status).toBe(403);
    // It is not a way to name another route, and anything but "1" is not a probe.
    expect((await ws("/health", { query: { probe: "1" } })).status).toBe(400);
    expect((await ws(undefined, { query: { probe: "yes" } })).status).toBe(400);
    // It holds no place among a chat's streams: eight can still be opened after many probes.
    for (let i = 0; i < 12; i++) await (await ws(undefined, { query: { probe: "1" } })).ended();
    for (let i = 0; i < 8; i++) expect(await (await ws(CHAT)).answer()).toEqual({ status: 200 });
  });

  it("gives a route's refusal the status and body the plain GET gives", async () => {
    for (const path of [
      "/project-chat/stream?project=nobody",
      "/project-chat/stream",
      "/project-chat/stream?project=alpha&session=..%2Fx",
      "/project-chat/review/stream?project=alpha&session=00000000-0000-4000-8000-000000000000",
      "/project-chat/review/stream?project=alpha",
    ]) {
      const plain = await get(path);
      expect(plain.status, path).toBeGreaterThanOrEqual(400);
      const socket = await ws(path);
      expect(socket.status).toBe(101);
      expect(await socket.answer(), path).toEqual({ status: plain.status, body: plain.body });
      // Then the Bridge ends it.
      expect((await socket.frame())?.opcode).toBe(8);
      await socket.ended();
    }
  });

  it("counts every stream of a chat against the one cap, whichever way it is carried", async () => {
    const open: Awaited<ReturnType<typeof ws>>[] = [];
    for (let i = 0; i < 4; i++) {
      const socket = await ws(CHAT);
      expect(await socket.answer()).toEqual({ status: 200 });
      open.push(socket);
      expect((await get(CHAT)).status).toBe(200);
    }
    // Eight are open. The ninth is refused with the same sentence either way.
    const plain = await get(CHAT);
    expect(plain.status).toBe(429);
    expect(JSON.parse(plain.body)).toEqual({ error: "Too many project chat streams." });
    const ninth = await ws(CHAT);
    expect(await ninth.answer()).toEqual({ status: 429, body: plain.body });
    // A page that goes away gives its place back.
    open[0]!.socket.write(clientFrame(8));
    await open[0]!.ended();
    let again = await ws(CHAT);
    let answer = await again.answer();
    for (let i = 0; i < 20 && answer.status !== 200; i++) {
      await sleep(25);
      again = await ws(CHAT);
      answer = await again.answer();
    }
    expect(answer).toEqual({ status: 200 });
  });

  it("keeps a turn running when the page goes away: closing is not cancelling", async () => {
    const socket = await ws(CHAT);
    await socket.answer();
    await socket.event();
    expect((await post("send", { text: "wait", attachments: [] })).status).toBe(200);
    await until(socket, (event) => event.type === "message" && String((event.message as { text?: string }).text).startsWith("partial:"));
    socket.socket.write(clientFrame(8));
    await socket.ended();
    await sleep(150);
    const later = await (await get(CHAT)).event();
    expect(later.type).toBe("snapshot");
    expect(later.turnId).toEqual(expect.any(String));
    expect(later.interrupting).toBe(false);
  });

  it.each([false, true])("accepts a close acknowledgment after ending a probe (late ping: %s)", async (ping) => {
    const errors: Error[] = [];
    const closed = new Promise<void>((resolve) => {
      bridge.server.once("upgrade", (_req, socket) => {
        socket.on("error", (error) => errors.push(error));
        socket.once("close", () => resolve());
      });
    });
    // Keep the client writable after the Bridge sends its FIN, until the acknowledgment is received.
    const probe = await openSocket(port, { ticket: await ticketFor(), probe: "1" }, {}, true);
    sockets.push(probe.socket);
    expect(await probe.answer()).toMatchObject({ status: 204 });
    expect((await probe.frame())?.opcode).toBe(8);
    const ack = clientFrame(8);
    probe.socket.write(ping ? Buffer.concat([clientFrame(9), ack]) : ack);
    await closed;
    expect(errors).toEqual([]);
  }, 3_000);

  it("answers a ping and ends on a frame the cockpit would never send", async () => {
    const socket = await ws(CHAT);
    await socket.answer();
    await socket.event();
    socket.socket.write(clientFrame(9, Buffer.from("still there")));
    const pong = await socket.frame();
    expect(pong).toEqual({ opcode: 10, data: Buffer.from("still there") });
    // Unmasked, or larger than anything the page sends.
    socket.socket.write(Buffer.from([0x81, 0x01, 0x41]));
    await socket.ended();
    const second = await ws(CHAT);
    await second.answer();
    second.socket.write(Buffer.concat([Buffer.from([0x82, 0x80 | 126, 0xff, 0xff]), Buffer.alloc(4)]));
    await second.ended();
  });

  it("ends a revoked browser's streams at once, over a socket with 4401 and over HTTP, and nobody else's", async () => {
    const signIn = async () => {
      const { session, cookieValue } = await bridge.browserSessions.create("Chrome on Windows (this computer)");
      return { id: session.id, headers: { Cookie: `meridian_session=${cookieValue}` } };
    };
    const [lost, kept] = [await signIn(), await signIn()];
    const open = async (headers: Record<string, string>) => {
      const socket = await ws(CHAT, { ticket: await ticketFor(headers) });
      expect(await socket.answer()).toEqual({ status: 200 });
      expect((await socket.event()).type).toBe("snapshot");
      return socket;
    };
    const [first, second, other, daemon] = [await open(lost.headers), await open(lost.headers), await open(kept.headers), await open(auth)];
    const fetched = await fetch(base + CHAT, { headers: lost.headers });
    expect(fetched.status).toBe(200);
    const fetchEnded = fetched.text().then(() => "ended", () => "ended");
    const unused = await ticketFor(lost.headers);

    const started = Date.now();
    expect(await bridge.browserSessions.revoke(lost.id)).toBe(true);
    for (const socket of [first, second]) {
      expect(await socket.frame()).toEqual({ opcode: 8, data: Buffer.from([4401 >> 8, 4401 & 0xff]) });
      await socket.ended();
    }
    expect(await fetchEnded).toBe("ended");
    expect(Date.now() - started).toBeLessThan(2_000);

    // It cannot come back: not with a ticket it still had, nor with a new one.
    expect((await ws(CHAT, { ticket: unused })).status).toBe(401);
    expect((await fetch(`${base}/ws-ticket`, { method: "POST", headers: lost.headers })).status).toBe(401);
    expect((await post("send", { text: "[fake:echo-prompt] hello", attachments: [] })).status).toBe(200);
    await Promise.all([until(other, finished), until(daemon, finished)]);
  });

  it("closes a browser's sockets with 4401 when it is signed out by itself or from another", async () => {
    const browsers = await Promise.all([0, 1, 2, 3].map(async () => {
      const { session, cookieValue } = await bridge.browserSessions.create("Chrome on Windows (this computer)");
      const headers = { Cookie: `meridian_session=${cookieValue}` };
      const socket = await ws(CHAT, { ticket: await ticketFor(headers) });
      expect(await socket.answer()).toEqual({ status: 200 });
      expect((await socket.event()).type).toBe("snapshot");
      return { id: session.id, headers, socket };
    }));
    const [pc, phone, tablet, laptop] = browsers as [typeof browsers[0], typeof browsers[0], typeof browsers[0], typeof browsers[0]];
    const ask = (path: string, headers: Record<string, string>, body = "") => fetch(base + path, { method: "POST", headers, body });
    const isOut = async ({ headers, socket }: typeof pc) => {
      expect(await socket.frame()).toEqual({ opcode: 8, data: Buffer.from([4401 >> 8, 4401 & 0xff]) });
      await socket.ended();
      expect((await fetch(`${base}/sessions`, { headers })).status).toBe(401);
    };
    expect((await ask("/sessions/revoke", pc.headers, JSON.stringify({ id: phone.id }))).status).toBe(200);
    await isOut(phone);
    expect([pc, tablet, laptop].map(({ socket }) => socket.isClosed())).toEqual([false, false, false]);
    expect((await ask("/sessions/revoke", pc.headers, '{"allOther":true}')).status).toBe(200);
    await Promise.all([isOut(tablet), isOut(laptop)]);
    expect(pc.socket.isClosed()).toBe(false);
    expect((await ask("/sign-out", pc.headers)).status).toBe(200);
    await isOut(pc);
  });

  it("ends every stream socket when the Bridge closes", async () => {
    const socket = await ws(CHAT);
    await socket.answer();
    await socket.event();
    const waiting = await ws(CHAT);
    await bridge.close();
    await Promise.all([socket.ended(), waiting.ended()]);
    closed = true;
  });
});

describe("the response a stream handler writes to", () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

  /** A connected pair: the Bridge's end wrapped as a stream response, and the page's end. */
  async function pair() {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
    const page = connect((server.address() as AddressInfo).port, "127.0.0.1");
    const bridgeEnd = await accepted;
    cleanup.push(() => { page.destroy(); bridgeEnd.destroy(); server.close(); });
    page.on("error", () => {});
    return { res: new LiveStreamResponse(bridgeEnd), page, bridgeEnd };
  }

  it("shows a reader that has stopped reading as a growing backlog, and cutting it frees the connection", async () => {
    const { res, page, bridgeEnd } = await pair();
    page.pause();
    res.writeHead(200);
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 64; i++) res.write(chunk);
    await sleep(100);
    // What the network has not taken is still counted: the rule that drops a reader too far behind sees it.
    expect(res.writableLength).toBeGreaterThan(32 * 1024 * 1024);
    const closed = new Promise<void>((resolve) => res.once("close", resolve));
    res.destroy();
    await closed;
    expect(res.destroyed).toBe(true);
    expect(bridgeEnd.destroyed).toBe(true);
    // A late write is dropped, not thrown.
    expect(() => res.write("late\n")).not.toThrow();
  });

  it("drains to nothing for a reader that keeps up, and reports the page going away", async () => {
    const { res, page } = await pair();
    let received = 0;
    page.on("data", (data: Buffer) => { received += data.length; });
    res.writeHead(200);
    for (let i = 0; i < 8; i++) res.write(Buffer.alloc(1024 * 1024, 0x62));
    // The sender can drain into the OS before the reader's last data callback runs.
    for (let i = 0; i < 100 && (res.writableLength > 0 || received <= 8 * 1024 * 1024); i++) await sleep(20);
    expect(res.writableLength).toBe(0);
    expect(received).toBeGreaterThan(8 * 1024 * 1024);
    const closed = new Promise<void>((resolve) => res.once("close", resolve));
    page.destroy();
    await closed;
    expect(res.destroyed).toBe(true);
  });

  it("carries a keep-alive line while idle and none while data is still queued", async () => {
    const { res, page } = await pair();
    let text = Buffer.alloc(0);
    page.on("data", (data: Buffer) => { text = Buffer.concat([text, data]); });
    res.writeHead(200);
    keepStreamAlive(res as unknown as import("node:http").ServerResponse, 20);
    await sleep(150);
    // Each keep-alive is one binary frame holding one newline, after the status frame.
    const status = Buffer.from('{"status":200}');
    expect(text.subarray(0, 2 + status.length)).toEqual(Buffer.concat([Buffer.from([0x81, status.length]), status]));
    const beats = text.subarray(2 + status.length);
    expect(beats.length).toBeGreaterThanOrEqual(6);
    for (let i = 0; i + 2 < beats.length; i += 3) expect([...beats.subarray(i, i + 3)]).toEqual([0x82, 0x01, 0x0a]);

    // A reader that has stopped: the backlog stays as it is, with no keep-alives added to it.
    page.pause();
    for (let i = 0; i < 64; i++) res.write(Buffer.alloc(1024 * 1024, 0x63));
    await sleep(60);
    const backlog = res.writableLength;
    expect(backlog).toBeGreaterThan(0);
    await sleep(120);
    expect(res.writableLength).toBe(backlog);
  });

  it("sends a refusal whole: its status and body in one frame, then the end", async () => {
    const { res, page } = await pair();
    let text = Buffer.alloc(0);
    page.on("data", (data: Buffer) => { text = Buffer.concat([text, data]); });
    const ended = new Promise<void>((resolve) => page.once("end", resolve));
    res.writeHead(429);
    res.end('{"error":"Too many project chat streams."}');
    await ended;
    const head = JSON.stringify({ status: 429, body: '{"error":"Too many project chat streams."}' });
    expect(text).toEqual(Buffer.concat([Buffer.from([0x81, head.length]), Buffer.from(head), Buffer.from([0x88, 0x02, 0x03, 0xe8])]));
  });
});
