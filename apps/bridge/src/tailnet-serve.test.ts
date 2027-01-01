import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

/**
 * The tailnet page reaches the Bridge through Tailscale Serve, which (per
 * tailscale ipn/ipnlocal/serve.go) dials the loopback upstream, strips the
 * mount prefix (`/chat/x` → `/x`), keeps the browser's Host, sets
 * X-Forwarded-Host/Proto/For, and replaces any client-sent Tailscale-User-*
 * with its own identity headers. The fixture below reproduces exactly that.
 */

const TOKEN = "tailnet-fixture-token-0123456789";
const SERVED_ORIGIN = "https://cockpit.example.ts.net";
const SERVED_HOST = "cockpit.example.ts.net";
const MOUNTS = ["/chat", "/"] as const;

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(
  port: number,
  path: string,
  headers: Record<string, string>,
  method = "GET",
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function hasToken(reply: Reply): boolean {
  try {
    return (JSON.parse(reply.body) as { token?: unknown }).token === TOKEN;
  } catch {
    return false;
  }
}

/** Tailscale Serve stand-in on loopback; `funnel` marks the request as public-internet. */
async function startServeFixture(upstreamPort: number, opts: { funnel?: boolean; login?: string | null } = {}): Promise<Server> {
  const server = createServer((req, res) => {
    const rawPath = req.url ?? "/";
    const pathname = rawPath.split("?", 1)[0] ?? "/";
    const mount = MOUNTS.find((m) => m === "/" || pathname === m || pathname.startsWith(`${m}/`)) ?? "/";
    const stripped = mount === "/" || pathname === "/" ? rawPath : rawPath.slice(mount.length) || "/";
    const headers: IncomingHttpHeaders = { ...req.headers };
    for (const name of Object.keys(headers)) {
      if (name.startsWith("tailscale-")) delete headers[name];
    }
    headers["x-forwarded-host"] = req.headers.host;
    headers["x-forwarded-proto"] = "https";
    headers["x-forwarded-for"] = "100.101.102.103";
    if (opts.funnel) {
      headers["tailscale-funnel-request"] = "?1";
    } else {
      // A tagged device has no person, so Serve names none.
      if (opts.login !== null) headers["tailscale-user-login"] = opts.login ?? "someone@example.com";
      headers["tailscale-user-name"] = "Someone";
      headers["tailscale-headers-info"] = "https://tailscale.com/s/serve-headers";
    }
    const upstream = httpRequest(
      { host: "127.0.0.1", port: upstreamPort, path: stripped, method: req.method, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

function portOf(server: Server): number {
  return (server.address() as AddressInfo).port;
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("tailnet served-origin bootstrap and API admission", () => {
  let root: string;
  let runtime: Server;
  const bridges: BridgeServer[] = [];
  const fixtures: Server[] = [];

  async function startBridge(servedOrigin: string | undefined): Promise<number> {
    const appDataDir = join(root, `app-${bridges.length}`);
    const uiDir = join(root, "ui");
    const homes = join(root, "homes");
    await mkdir(appDataDir, { recursive: true });
    await mkdir(join(homes, ".claude-work"), { recursive: true });
    await writeFile(
      join(appDataDir, "profiles.json"),
      JSON.stringify({ revision: 1, profiles: [] }),
      "utf8",
    );
    const accountBindings = createAccountBindingRegistry(
      [{ accountId: "claude_work", home: join(homes, ".claude-work") }],
      { allowlistedRoots: [homes] },
    );
    const bridge = createBridgeServer({
      config: {
        host: "127.0.0.1",
        port: 0,
        appDataDir,
        tokenFile: join(appDataDir, "daemon-token"),
        maxBodyBytes: 64 * 1024,
        ...(servedOrigin !== undefined ? { servedOrigin } : {}),
      },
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
      registryPath: join(root, "projects.json"),
      uiDir,
      termhostOrigin: `http://127.0.0.1:${portOf(runtime)}`,
      log: () => {},
    });
    bridges.push(bridge);
    await new Promise<void>((resolve) => bridge.server.listen(0, "127.0.0.1", resolve));
    return portOf(bridge.server);
  }

  async function serve(bridgePort: number, opts: { funnel?: boolean; login?: string | null } = {}): Promise<number> {
    const fixture = await startServeFixture(bridgePort, opts);
    fixtures.push(fixture);
    return portOf(fixture);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "meridian-tailnet-serve-"));
    await mkdir(join(root, "ui"), { recursive: true });
    await writeFile(join(root, "ui", "index.html"), "<html>cockpit</html>", "utf8");
    await writeFile(join(root, "projects.json"), "[]", "utf8");
    runtime = createServer((req, res) => {
      req.resume();
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
    });
    await new Promise<void>((resolve) => runtime.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    for (const fixture of fixtures.splice(0)) await closeServer(fixture);
    for (const bridge of bridges.splice(0)) await bridge.close();
    await closeServer(runtime);
    await rm(root, { recursive: true, force: true });
  });

  const served = { host: SERVED_HOST };
  const sameOriginFetch = { ...served, "sec-fetch-site": "same-origin" };
  const bearer = { authorization: `Bearer ${TOKEN}` };

  it("asks a fresh client for the sign-in code through both mounts, with or without Origin", async () => {
    const port = await serve(await startBridge(SERVED_ORIGIN));
    for (const path of ["/chat/token-bootstrap", "/token-bootstrap"]) {
      const noOrigin = await send(port, path, sameOriginFetch);
      expect(noOrigin.status, `${path} same-origin fetch`).toBe(401);
      expect(hasToken(noOrigin), path).toBe(false);
      const withOrigin = await send(port, path, { ...served, origin: SERVED_ORIGIN });
      expect(withOrigin.status, `${path} with Origin`).toBe(401);
      expect(hasToken(withOrigin), path).toBe(false);
    }
    // Explicit default port names the same served host.
    expect((await send(port, "/chat/token-bootstrap", { ...sameOriginFetch, host: `${SERVED_HOST}:443` })).status).toBe(401);
  });

  it("marks the cookie Secure on the served origin only, and takes it on either mount", async () => {
    const bridgePort = await startBridge(SERVED_ORIGIN);
    const port = await serve(bridgePort);
    const signIn = async (to: number, headers: Record<string, string>) => {
      const code = (await readFile(join(root, "app-0", "sign-in-code.txt"), "utf8")).split("\n")[0]!;
      const reply = await send(to, "/sign-in", headers, "POST", JSON.stringify({ code }));
      expect(reply.status).toBe(200);
      expect(reply.body).not.toContain(TOKEN);
      return { setCookie: reply.headers["set-cookie"]![0]!, label: JSON.parse(reply.body).session.label as string };
    };
    const remote = await signIn(port, { ...served, origin: SERVED_ORIGIN });
    expect(remote.setCookie).toMatch(/; HttpOnly; SameSite=Strict; Secure$/);
    expect(remote.label).toBe("Browser (remote)");
    for (const host of ["127.0.0.1", "localhost"]) {
      // A header that claims HTTPS does not make the direct listener HTTPS.
      const local = await signIn(bridgePort, { host: `${host}:${bridgePort}`, origin: `http://${host}:8740`, "x-forwarded-proto": "https" });
      expect(local.setCookie, host).toMatch(/; HttpOnly; SameSite=Strict$/);
    }

    const cookie = remote.setCookie.split(";")[0]!;
    for (const mount of ["/chat", ""]) {
      expect((await send(port, `${mount}/accounts`, { ...sameOriginFetch, cookie })).status).toBe(200);
      expect((await send(port, `${mount}/pty/list_sessions`, { ...sameOriginFetch, cookie })).status).toBe(200);
      expect((await send(port, `${mount}/accounts`, { ...served, cookie, origin: "https://evil.example" })).status).toBe(403);
    }
    const signedOut = await send(port, "/chat/sign-out", { ...served, cookie: (await signIn(port, { ...served, origin: SERVED_ORIGIN })).setCookie.split(";")[0]!, origin: SERVED_ORIGIN }, "POST");
    expect(signedOut.status).toBe(200);
    expect(signedOut.headers["set-cookie"]).toEqual(["meridian_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure"]);
    // Public internet traffic is refused even with a session.
    const funnelPort = await serve(bridgePort, { funnel: true });
    expect((await send(funnelPort, "/chat/accounts", { ...sameOriginFetch, cookie })).status).toBe(403);
  });

  it("counts wrong sign-in codes apart for this computer and for each person on other devices", async () => {
    const bridgePort = await startBridge(SERVED_ORIGIN);
    const first = await serve(bridgePort);
    const second = await serve(bridgePort, { login: "other@example.com" });
    const nameless = await serve(bridgePort, { login: null });
    const code = async () => (await readFile(join(root, "app-0", "sign-in-code.txt"), "utf8")).split("\n")[0]!;
    const signIn = async (port: number, given: string, extra: Record<string, string> = {}) => (await send(port, "/sign-in", port === bridgePort
      ? { host: `127.0.0.1:${bridgePort}`, origin: "http://127.0.0.1:8740" }
      : { ...served, origin: SERVED_ORIGIN, ...extra }, "POST", JSON.stringify({ code: given }))).status;
    const lockOut = async (port: number) => {
      for (let i = 0; i < 10; i++) expect(await signIn(port, "WRONG")).toBe(403);
      expect(await signIn(port, await code())).toBe(429);
    };

    await lockOut(first);
    // Another name sent by the client is replaced by Serve, so it does not end the wait.
    expect(await signIn(first, await code(), { "tailscale-user-login": "made-up@example.com" })).toBe(429);
    expect(await signIn(second, await code())).toBe(200);
    expect(await signIn(nameless, await code())).toBe(200);
    expect(await signIn(bridgePort, await code())).toBe(200);

    await lockOut(bridgePort);
    expect(await signIn(second, await code())).toBe(200);
  });

  it("denies bootstrap to hostile origins, wrong hosts or ports, cross-site fetches and Funnel", async () => {
    const bridgePort = await startBridge(SERVED_ORIGIN);
    const port = await serve(bridgePort);
    const denied: Array<[string, Record<string, string>]> = [
      ["hostile Origin", { ...served, origin: "https://evil.example" }],
      ["hostile Origin with same-origin marker", { ...sameOriginFetch, origin: "https://evil.example" }],
      ["opaque Origin", { ...served, origin: "null" }],
      ["served Origin on plain http", { ...served, origin: "http://cockpit.example.ts.net" }],
      ["cross-site fetch", { ...served, "sec-fetch-site": "cross-site" }],
      ["no Origin and no fetch marker", { ...served }],
      ["wrong port", { ...sameOriginFetch, host: `${SERVED_HOST}:8443` }],
      ["look-alike host", { ...sameOriginFetch, host: `${SERVED_HOST}.evil.example` }],
      ["other host", { ...sameOriginFetch, host: "evil.example" }],
    ];
    for (const [label, headers] of denied) {
      const reply = await send(port, "/chat/token-bootstrap", headers);
      expect(reply.status, label).toBe(403);
      expect(hasToken(reply), label).toBe(false);
    }
    // Funnel (public internet) never receives the token, even with the served Origin.
    const funnelPort = await serve(bridgePort, { funnel: true });
    expect((await send(funnelPort, "/chat/token-bootstrap", { ...served, origin: SERVED_ORIGIN })).status).toBe(403);
  });

  it("fails closed when no served origin is configured", async () => {
    const port = await serve(await startBridge(undefined));
    expect((await send(port, "/chat/token-bootstrap", sameOriginFetch)).status).toBe(403);
    expect((await send(port, "/chat/accounts", { ...served, ...bearer })).status).toBe(403);
  });

  it("does not let request-supplied forwarding or identity headers grant access on the direct listener", async () => {
    const bridgePort = await startBridge(SERVED_ORIGIN);
    // Loopback Host claiming to be forwarded for the served host, with the served Origin.
    const forwarded = await send(bridgePort, "/token-bootstrap", {
      host: `127.0.0.1:${bridgePort}`,
      origin: SERVED_ORIGIN,
      "x-forwarded-host": SERVED_HOST,
      "x-forwarded-proto": "https",
    });
    expect(forwarded.status).toBe(403);
    // Spoofed identity header on the direct loopback path.
    const spoofed = await send(bridgePort, "/token-bootstrap", {
      host: `127.0.0.1:${bridgePort}`,
      "sec-fetch-site": "same-origin",
      "tailscale-user-login": "someone@example.com",
    });
    expect(spoofed.status).toBe(403);
    // The direct loopback cockpit is asked for the code as well.
    const local = await send(bridgePort, "/token-bootstrap", { host: `127.0.0.1:${bridgePort}`, origin: "http://127.0.0.1:8740" });
    expect(local.status).toBe(401);
    expect(hasToken(local)).toBe(false);
  });

  it("admits the served page to the authenticated API through either mount", async () => {
    const port = await serve(await startBridge(SERVED_ORIGIN));
    for (const mount of ["/chat", ""]) {
      for (const path of ["/accounts", "/profiles", "/models/policy", "/models/catalog", "/models/inventory", "/usage", "/projects", "/pty/list_sessions"]) {
        // Same-origin GET: browsers omit Origin.
        const get = await send(port, `${mount}${path}`, { ...served, ...bearer });
        expect(get.status, `${mount}${path}`).not.toBe(403);
        expect(get.status, `${mount}${path}`).not.toBe(401);
        expect(get.status, `${mount}${path}`).toBeLessThan(500);
      }
      // Same-origin PUT carries the served Origin; an invalid body proves the guard
      // passed (400 from validation) without mutating anything.
      const put = await send(
        port,
        `${mount}/accounts/policy`,
        { ...served, ...bearer, origin: SERVED_ORIGIN, "content-type": "application/json" },
        "PUT",
        "{}",
      );
      expect(put.status, `${mount}/accounts/policy`).toBe(400);
    }
  });

  it("keeps bearer and origin requirements on the served API", async () => {
    const bridgePort = await startBridge(SERVED_ORIGIN);
    const port = await serve(bridgePort);
    for (const path of ["/chat/accounts", "/chat/profiles", "/chat/usage", "/chat/pty/list_sessions"]) {
      expect((await send(port, path, served)).status, `${path} no bearer`).toBe(401);
      expect((await send(port, path, { ...served, authorization: "Bearer wrong-token" })).status, `${path} wrong bearer`).toBe(401);
      expect((await send(port, path, { ...served, ...bearer, origin: "https://evil.example" })).status, `${path} hostile`).toBe(403);
      expect((await send(port, path, { ...served, ...bearer, host: `${SERVED_HOST}:8443` })).status, `${path} wrong port`).toBe(403);
    }
    // The served Origin is not a loopback origin: it cannot ride the direct listener.
    const direct = await send(bridgePort, "/accounts", { host: `127.0.0.1:${bridgePort}`, ...bearer, origin: SERVED_ORIGIN });
    expect(direct.status).toBe(403);
    // Direct loopback API is unchanged.
    expect((await send(bridgePort, "/accounts", { host: `127.0.0.1:${bridgePort}`, ...bearer })).status).toBe(200);
  });
});
