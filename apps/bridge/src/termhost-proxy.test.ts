import { createServer, type IncomingMessage, type Server } from "node:http";

import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_TERMHOST_ORIGIN,
  TERMHOST_CLIENT_HEADER_VALUE,
  TERMHOST_PICK_FOLDER_PATH,
  TERMHOST_PICK_FOLDER_TIMEOUT_MS,
  TERMHOST_PROXY_DENIED_PATHS,
  TERMHOST_PROXY_MAX_BODY_BYTES,
  TERMHOST_PROXY_TIMEOUT_MS,
  createTermhostProxy,
  isTermhostProxyDenied,
  isTermhostProxyPath,
  resolveTermhostOrigin,
  TERMHOST_ORIGIN_ENV,
} from "./termhost-proxy.js";

class FakeRes {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  private headers: Record<string, string> = {};
  private readonly chunks: Buffer[] = [];

  writeHead(status: number, headers?: Record<string, string | number>): void {
    this.headersSent = true;
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers ?? {})) {
      this.headers[k] = String(v);
    }
  }

  write(chunk: Buffer | string): boolean {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }

  end(chunk?: Buffer | string): boolean {
    this.writableEnded = true;
    if (chunk !== undefined) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return true;
  }

  removeAllListeners(): void {}

  get status(): number {
    return this.statusCode;
  }

  get responseHeaders(): Record<string, string> {
    return { ...this.headers };
  }

  get body(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function makeFakeReq(
  token: string | null,
  method = "GET",
  body = "",
  extraHeaders: Record<string, string> = {},
): IncomingMessage {
  const headers: Record<string, string> = {
    host: "127.0.0.1:8740",
    "user-agent": "test",
    ...extraHeaders,
  };
  if (token !== null) {
    headers["authorization"] = `Bearer ${token}`;
  }
  let bodyBuf = Buffer.from(body);
  let idx = 0;
  let ended = false;

  const fake = {
    method,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    on(event: string, cb: (...args: unknown[]) => void) {
      if (event === "data") {
        if (bodyBuf.length > 0) {
          cb(bodyBuf);
          bodyBuf = Buffer.alloc(0);
        }
      }
      if (event === "end") {
        if (!ended) {
          ended = true;
          cb();
        }
      }
      return fake;
    },
    removeListener() { return fake; },
    resume() { return fake; },
    pipe() { return fake; },
  } as unknown as IncomingMessage;

  return fake;
}

describe("termhost-proxy: isTermhostProxyPath", () => {
  it("matches exact prefix", () => {
    expect(isTermhostProxyPath("/projects")).toBe(true);
    expect(isTermhostProxyPath("/pty")).toBe(true);
    expect(isTermhostProxyPath("/opencode")).toBe(true);
    expect(isTermhostProxyPath("/dialog")).toBe(true);
    expect(isTermhostProxyPath("/external-apps")).toBe(true);
  });

  it("rejects retired proxy prefixes", () => {
    for (const retired of ["/kanban", "/desk", "/dashboard", "/mc", "/artifacts", "/vault", "/daemon", "/gpus", "/tiles", "/seats"]) {
      expect(isTermhostProxyPath(retired), retired).toBe(false);
      expect(isTermhostProxyPath(`${retired}/sub`), `${retired}/sub`).toBe(false);
    }
  });

  it("matches subpaths", () => {
    expect(isTermhostProxyPath("/projects/meridian")).toBe(true);
    expect(isTermhostProxyPath("/pty/3")).toBe(true);
    expect(isTermhostProxyPath("/dialog/pick-folder")).toBe(true);
  });

  it("does not match unrelated paths", () => {
    expect(isTermhostProxyPath("/health")).toBe(false);
    expect(isTermhostProxyPath("/chat")).toBe(false);
    expect(isTermhostProxyPath("/assets/app.js")).toBe(false);
    expect(isTermhostProxyPath("/project")).toBe(false);
  });
});

describe("termhost-proxy: resolveTermhostOrigin", () => {
  it("returns default when env is empty", () => {
    expect(resolveTermhostOrigin({})).toBe(DEFAULT_TERMHOST_ORIGIN);
  });

  it("uses MERIDIAN_TERMHOST_ORIGIN when set", () => {
    expect(resolveTermhostOrigin({ [TERMHOST_ORIGIN_ENV]: "http://10.0.0.1:9000" })).toBe("http://10.0.0.1:9000");
  });
});

describe("termhost-proxy: auth", () => {
  let upstream: Server;
  let upstreamPort: number;
  const DAEMON_TOKEN = "test-daemon-token-abc123";

  beforeEach(async () => {
    upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => {
        upstream.off("error", reject);
        resolve();
      });
    });
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;
  });

  afterEach(() => {
    upstream.close();
  });

  it("returns 401 without a token", async () => {
    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq(null);
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects");
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "Unauthorized" });
  });

  it("returns 401 with wrong token", async () => {
    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq("wrong-token");
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects");
    expect(res.status).toBe(401);
  });

  it("injects daemon token and strips origin/cookie", async () => {
    let receivedHeaders: Record<string, string | string[]> = {};
    upstream.close();
    upstream = createServer((req, res) => {
      receivedHeaders = req.headers as Record<string, string | string[]>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq(DAEMON_TOKEN, "GET", "", {
      origin: "http://127.0.0.1:8740",
      cookie: "session=abc",
    });
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects/recent-sessions?key=meridian");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
    expect(receivedHeaders["authorization"]).toBe(`Bearer ${DAEMON_TOKEN}`);
    expect(receivedHeaders["x-meridian-client"]).toBe(TERMHOST_CLIENT_HEADER_VALUE);
    expect(receivedHeaders["origin"]).toBe(`http://127.0.0.1:${upstreamPort}`);
    expect(receivedHeaders["cookie"]).toBeUndefined();
  });

  it("serves whoever the Bridge's own rule admits, with the daemon token and never the browser's cookie", async () => {
    const received: IncomingMessage["headers"][] = [];
    upstream.close();
    upstream = createServer((req, res) => { received.push(req.headers); res.end("ok"); });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`, token: DAEMON_TOKEN, authorize: (req) => req.headers.cookie === "meridian_session=good",
    });
    const send = async (cookie: string) => {
      const res = new FakeRes() as any;
      await proxy(makeFakeReq(null, "GET", "", { cookie }), res, "/pty/list_sessions");
      return res.status;
    };
    expect(await send("meridian_session=bad")).toBe(401);
    expect(await send("meridian_session=good")).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]!.authorization).toBe(`Bearer ${DAEMON_TOKEN}`);
    expect(received[0]!.cookie).toBeUndefined();
  });

  it("forwards method, query, and body", async () => {
    let receivedMethod = "";
    let receivedPath = "";
    let receivedBody = "";
    upstream.close();
    upstream = createServer((req, res) => {
      receivedMethod = req.method ?? "";
      receivedPath = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq(DAEMON_TOKEN, "POST", '{"name":"test"}');
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects/add?folder=C:\\dev\\Test");
    expect(res.status).toBe(200);
    expect(receivedMethod).toBe("POST");
    expect(receivedPath).toBe("/projects/add?folder=C:\\dev\\Test");
    expect(receivedBody).toBe('{"name":"test"}');
  });

  it("forwards a body of 1 MiB and refuses a larger one before the Runtime sees it", async () => {
    expect(TERMHOST_PROXY_MAX_BODY_BYTES).toBe(1024 * 1024);
    const received: number[] = [];
    upstream.close();
    upstream = createServer((req, res) => {
      let size = 0;
      req.on("data", (c: Buffer) => { size += c.length; });
      req.on("end", () => { received.push(size); res.end("ok"); });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
    const proxy = createTermhostProxy({ origin: `http://127.0.0.1:${upstreamPort}`, token: DAEMON_TOKEN });
    const send = async (size: number, headers: Record<string, string> = {}) => {
      const res = new FakeRes() as any;
      await proxy(makeFakeReq(DAEMON_TOKEN, "POST", "x".repeat(size), headers), res, "/pty/write");
      return res;
    };
    expect((await send(1024 * 1024)).status).toBe(200);
    // Refused by what arrives, and by the length it declares before anything is read.
    for (const headers of [{}, { "content-length": String(1024 * 1024 + 1) }]) {
      const refused = await send(1024 * 1024 + 1, headers);
      expect(refused.status).toBe(413);
      expect(JSON.parse(refused.body)).toEqual({ error: "Request body exceeds 1048576 bytes." });
    }
    expect(received).toEqual([1024 * 1024]);
  });

  it("returns upstream status and body unchanged", async () => {
    upstream.close();
    upstream = createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":"not found"}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq(DAEMON_TOKEN);
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects/nonexistent");
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not found" });
  });

  it("keeps the folder picker open past the default budget and still times out other paths", async () => {
    const defaultBudgetMs = 200;
    const upstreamDelayMs = 500;
    expect(TERMHOST_PICK_FOLDER_PATH).toBe("/dialog/pick-folder");
    expect(TERMHOST_PICK_FOLDER_TIMEOUT_MS).toBe(10 * 60 * 1000);
    expect(TERMHOST_PICK_FOLDER_TIMEOUT_MS).toBeGreaterThan(TERMHOST_PROXY_TIMEOUT_MS);
    expect(upstreamDelayMs).toBeGreaterThan(defaultBudgetMs);
    expect(upstreamDelayMs).toBeLessThan(TERMHOST_PICK_FOLDER_TIMEOUT_MS);

    upstream.close();
    upstream = createServer((_req, res) => {
      const timer = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ folder: "C:\\dev\\Arbor" }));
      }, upstreamDelayMs);
      res.on("close", () => clearTimeout(timer));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: defaultBudgetMs,
    });

    const otherReq = makeFakeReq(DAEMON_TOKEN, "POST", "{}");
    const otherRes = new FakeRes() as any;
    await proxy(otherReq, otherRes, "/projects/recent-sessions");
    expect(otherRes.status).toBe(504);
    expect(JSON.parse(otherRes.body)).toEqual({ error: "Upstream timed out." });

    const pickReq = makeFakeReq(DAEMON_TOKEN, "POST", "{}");
    const pickRes = new FakeRes() as any;
    await proxy(pickReq, pickRes, "/dialog/pick-folder");
    expect(pickRes.status).toBe(200);
    expect(JSON.parse(pickRes.body)).toEqual({ folder: "C:\\dev\\Arbor" });
  });

  it("returns 504 on upstream timeout", async () => {
    upstream.close();
    upstream = createServer((_req, _res) => {
      // Never respond — simulate a hanging upstream
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 200,
    });
    const req = makeFakeReq(DAEMON_TOKEN);
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects/recent-sessions");
    expect(res.status).toBe(504);
    expect(JSON.parse(res.body)).toEqual({ error: "Upstream timed out." });
  });

  it("replaces hostile browser Origin with configured termhost origin and sets X-Meridian-Client: cockpit", async () => {
    let receivedHeaders: Record<string, string | string[]> = {};
    upstream.close();
    upstream = createServer((req, res) => {
      receivedHeaders = req.headers as Record<string, string | string[]>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq(DAEMON_TOKEN, "GET", "", {
      origin: "https://evil.example",
      cookie: "session=hijack",
    });
    const res = new FakeRes() as any;
    await proxy(req, res, "/pty/list_sessions?projectFolder=test");
    expect(res.status).toBe(200);
    expect(receivedHeaders["origin"]).toBe(`http://127.0.0.1:${upstreamPort}`);
    expect(receivedHeaders["x-meridian-client"]).toBe("cockpit");
    expect(receivedHeaders["cookie"]).toBeUndefined();
  });

  it("returns 502 when upstream is unreachable", async () => {
    upstream.close();
    // Use a port that is almost certainly not listening
    const proxy = createTermhostProxy({
      origin: "http://127.0.0.1:1",
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });
    const req = makeFakeReq(DAEMON_TOKEN);
    const res = new FakeRes() as any;
    await proxy(req, res, "/projects/recent-sessions");
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ error: "Upstream unavailable." });
  });

  it("returns 404 for Bridge-native paths (defense in depth)", async () => {
    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });

    const deniedPaths = [
      "/projects",
      "/projects/scaffold",
      "/projects/delete",
      "/projects/pinned",
      "/projects/order",
      "/projects/touch",
      "/projects/preview-command",
      "/projects/fleet",
      "/projects/upsert",
    ];

    for (const deniedPath of deniedPaths) {
      const req = makeFakeReq(DAEMON_TOKEN, "POST", '{"test":true}');
      const res = new FakeRes() as any;
      await proxy(req, res, deniedPath);
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: "route is served by the Bridge" });
    }
  });

  it("still proxies non-denied /projects/* paths", async () => {
    const proxy = createTermhostProxy({
      origin: `http://127.0.0.1:${upstreamPort}`,
      token: DAEMON_TOKEN,
      timeoutMs: 2000,
    });

    const allowedPaths = [
      "/projects/recent-sessions",
    ];

    for (const allowedPath of allowedPaths) {
      const req = makeFakeReq(DAEMON_TOKEN);
      const res = new FakeRes() as any;
      await proxy(req, res, allowedPath);
      expect(res.status).toBe(200);
    }
  });
});

describe("termhost-proxy: isTermhostProxyDenied", () => {
  it("matches the Bridge-native paths", () => {
    expect(isTermhostProxyDenied("/projects")).toBe(true);
  });

  it("does not match other /projects paths", () => {
    expect(isTermhostProxyDenied("/projects/recent-sessions")).toBe(false);
  });

  it("keeps the registry prefix and forwards recent sessions", () => {
    expect(isTermhostProxyPath("/projects")).toBe(true);
    for (const stillProxied of [
      "/projects/recent-sessions",
    ]) {
      expect(isTermhostProxyPath(stillProxied), stillProxied).toBe(true);
      expect(isTermhostProxyDenied(stillProxied), stillProxied).toBe(false);
    }
  });

  it("does not match unrelated paths", () => {
    expect(isTermhostProxyDenied("/chat")).toBe(false);
    expect(isTermhostProxyDenied("/health")).toBe(false);
    expect(isTermhostProxyDenied("/pty/start")).toBe(false);
  });
});
