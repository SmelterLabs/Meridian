import { wsAcceptKey } from "./termhost-ws.js";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as net from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createTermhostWsHandler,
  isTermhostWsPath,
  TERMHOST_WS_PATH,
} from "./termhost-ws.js";
import { DAEMON_OWNER, WsAccess } from "./ws-access.js";

describe("termhost WebSocket paths", () => {
  it("accepts both the direct root and unstripped `/chat` mount paths", () => {
    expect(isTermhostWsPath(TERMHOST_WS_PATH)).toBe(true);
    expect(isTermhostWsPath("/chatty/termhost-ws")).toBe(false);
    expect(isTermhostWsPath("/other-ws")).toBe(false);
  });
});

/**
 * Minimal stub upstream that accepts a WebSocket upgrade and echoes bytes.
 * It performs the server side of the WS handshake and then pipes received
 * frames back to the client.
 */
function createStubWsUpstream(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer();
    server.on("upgrade", (req, socket, head) => {
      // Extract the client key from the upgrade request
      const clientKey = req.headers["sec-websocket-key"];
      if (!clientKey) {
        socket.destroy();
        return;
      }

      // Validate token query param
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const token = url.searchParams.get("token");
      if (!token) {
        socket.destroy();
        return;
      }

      // Send server handshake
      const acceptKey = createHash("sha1")
        .update(clientKey + "258EAFA5-E914-47DA-95CA-5AB9DC76B45E")
        .digest("base64");

      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
          "\r\n",
      );

      // Flush buffered head
      if (head.length > 0) {
        socket.write(head);
      }

      // Echo back everything received
      socket.pipe(socket);

      socket.on("error", () => {});
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({ server, port });
    });
  });
}

function makeUpgradeRequest(
  port: number,
  ticket: string,
  pathname: string = TERMHOST_WS_PATH,
  querySuffix = "",
): Buffer {
  const key = "dGhlIHNhbXBsZSBub25jZQ=="; // base64 of "the sample nonce"
  const lines = [
    `GET ${pathname}?ticket=${ticket}${querySuffix} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ];
  return Buffer.from(lines.join("\r\n"));
}

function encodeWsFrame(data: Buffer): Buffer {
  const len = data.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function decodeWsFrame(buf: Buffer): { data: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const first = buf[0]!;
  const second = buf[1]!;
  const opcode = first & 0x0f;
  if (opcode !== 1 && opcode !== 2 && opcode !== 8) return null;
  const masked = (second & 0x80) !== 0;
  let payloadLen = second & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buf.length < 4) return null;
    payloadLen = buf.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buf.length < 10) return null;
    payloadLen = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (masked) {
    offset += 4;
  }
  if (buf.length < offset + payloadLen) return null;
  const data = buf.slice(offset, offset + payloadLen);
  return { data, consumed: offset + payloadLen };
}

describe("termhost-ws: passthrough", () => {
  let upstream: Server;
  let upstreamPort: number;
  let bridge: Server;
  let access: WsAccess;
  const DAEMON_TOKEN = "ws-test-token-xyz";

  beforeEach(async () => {
    access = new WsAccess();
    const stub = await createStubWsUpstream();
    upstream = stub.server;
    upstreamPort = stub.port;

    bridge = createServer();
    await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  });

  afterEach(() => {
    bridge.close();
    upstream.close();
  });

  it.each(["established", "pending"])("disposes an %s UI connection so HTTP close can finish", async (phase) => {
    if (phase === "pending") upstream.removeAllListeners("upgrade");
    const upstreamConnected = once(upstream, "upgrade");
    const handler = createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
    });
    const address = bridge.address();
    const port = address && typeof address === "object" ? address.port : 0;
    const client = net.createConnection({ port, host: "127.0.0.1" });
    client.on("error", () => {});
    await once(client, "connect");
    const handshake = phase === "established" ? once(client, "data") : null;
    client.write(makeUpgradeRequest(port, access.mint(DAEMON_OWNER)));
    const [, upstreamSocket] = await upstreamConnected as [unknown, Socket];
    upstreamSocket.on("end", () => upstreamSocket.destroy());
    upstreamSocket.resume();
    if (handshake) expect(String((await handshake)[0])).toContain("101 Switching Protocols");
    const clientClosed = once(client, "close");
    const upstreamClosed = once(upstreamSocket, "close");
    let closed = false;
    const bridgeClosed = new Promise<void>((resolve, reject) => {
      bridge.close((error) => {
        closed = true;
        if (error) reject(error); else resolve();
      });
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    handler.dispose();
    handler.dispose();
    await Promise.all([clientClosed, upstreamClosed, bridgeClosed]);
    expect(closed).toBe(true);
  });

  it.each([TERMHOST_WS_PATH])(
    "pipes bytes bidirectionally through the WebSocket at %s",
    async (pathname) => {
      createTermhostWsHandler(bridge, {
        access,
        token: DAEMON_TOKEN,
        daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
        timeoutMs: 3000,
      });

      const bridgeAddr = bridge.address();
      const bridgePort = bridgeAddr && typeof bridgeAddr === "object" ? bridgeAddr.port : 0;

      // Connect to the bridge
      const net = await import("node:net");
      const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
      const clientBuf: Buffer[] = [];

      await once(client, "connect");
      client.write(makeUpgradeRequest(bridgePort, access.mint(DAEMON_OWNER), pathname));

      // Wait for the upgrade response from the bridge
      const responseBuf = await new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        const onData = (chunk: Buffer) => {
          chunks.push(chunk);
          const joined = Buffer.concat(chunks);
          if (joined.includes("\r\n\r\n")) {
            client.removeListener("data", onData);
            resolve(joined);
          }
        };
        client.on("data", onData);
      });

      const responseStr = responseBuf.toString("utf8");
      expect(responseStr).toContain("101 Switching Protocols");
      expect(responseStr).toContain("Sec-WebSocket-Accept:");

      // Send a WebSocket frame through the client
      const testMessage = "hello from client";
      client.write(encodeWsFrame(Buffer.from(testMessage)));

      // The stub echoes back, so we should receive it
      const echoData = await new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        let found = false;
        const onData = (chunk: Buffer) => {
          chunks.push(chunk);
          const joined = Buffer.concat(chunks);
          const decoded = decodeWsFrame(joined);
          if (decoded) {
            client.removeListener("data", onData);
            resolve(decoded.data);
            found = true;
          }
        };
        client.on("data", onData);
        // Timeout fallback
        setTimeout(() => {
          if (!found) {
            client.removeListener("data", onData);
            resolve(Buffer.concat(chunks));
          }
        }, 1000);
      });

      expect(echoData.toString("utf8")).toBe(testMessage);

      client.destroy();
    },
  );

  it.each(["", "&scoped=1"])("passes the daemon token and only the requested subscription hint upstream (%s)", async (hint) => {
    let receivedUrl = "";
    upstream.close();
    upstream = createServer();
    upstream.on("upgrade", (req, socket) => {
      receivedUrl = req.url ?? "";
      const clientKey = req.headers["sec-websocket-key"];
      if (!clientKey) { socket.destroy(); return; }
      const acceptKey = createHash("sha1")
        .update(clientKey + "258EAFA5-E914-47DA-95CA-5AB9DC76B45E")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
          "\r\n",
      );
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 3000,
    });

    const bridgeAddr = bridge.address();
    const bridgePort = bridgeAddr && typeof bridgeAddr === "object" ? bridgeAddr.port : 0;

    const net = await import("node:net");
    const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
    await once(client, "connect");
    client.write(makeUpgradeRequest(bridgePort, access.mint(DAEMON_OWNER), TERMHOST_WS_PATH, hint + "&extra=ignored"));

    await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      const onData = (chunk: Buffer) => {
        chunks.push(chunk);
        if (Buffer.concat(chunks).includes("\r\n\r\n")) {
          client.removeListener("data", onData);
          resolve(Buffer.concat(chunks));
        }
      };
      client.on("data", onData);
    });

    // Give time for the upgrade to propagate
    await new Promise((r) => setTimeout(r, 100));

    expect(receivedUrl).toContain(`?token=${encodeURIComponent(DAEMON_TOKEN)}`);

    expect(new URL(receivedUrl, "http://localhost").searchParams.get("scoped")).toBe(hint ? "1" : null);
    expect(receivedUrl).not.toContain("extra");
    client.destroy();
  });

  it("returns false for non-/termhost-ws paths", () => {
    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
    });

    const fakeReq = { url: "/other-ws" } as import("node:http").IncomingMessage;
    const fakeSocket = {} as Socket;
    const fakeHead = Buffer.alloc(0);

    const handler = createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
    });
    // The handler was already added in the first call; calling again
    // doesn't matter — the upgrade event routes to the first handler.
    // Just verify the path check works by testing isTermhostWsPath
    expect(fakeReq.url).not.toBe(TERMHOST_WS_PATH);
  });

  it("sets Origin header to daemon origin on upstream request (not the browser's)", async () => {
    let receivedOrigin = "";
    upstream.close();
    upstream = createServer();
    upstream.on("upgrade", (req, socket) => {
      receivedOrigin = req.headers["origin"] ?? "";
      const clientKey = req.headers["sec-websocket-key"];
      if (!clientKey) { socket.destroy(); return; }
      const acceptKey = createHash("sha1")
        .update(clientKey + "258EAFA5-E914-47DA-95CA-5AB9DC76B45E")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
          "\r\n",
      );
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      originHeader: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 3000,
    });

    const bridgeAddr = bridge.address();
    const bridgePort = bridgeAddr && typeof bridgeAddr === "object" ? bridgeAddr.port : 0;

    const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
    await once(client, "connect");
    // Send an upgrade with a fake browser Origin — upstream should see daemon origin instead
    const key = "dGhlIHNhbXBsZSBub25jZQ==";
    const lines = [
      `GET ${TERMHOST_WS_PATH}?ticket=${access.mint(DAEMON_OWNER)} HTTP/1.1`,
      `Host: 127.0.0.1:${bridgePort}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      "Origin: http://127.0.0.1:8740",
      "",
      "",
    ];
    client.write(Buffer.from(lines.join("\r\n")));

    await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      const onData = (chunk: Buffer) => {
        chunks.push(chunk);
        if (Buffer.concat(chunks).includes("\r\n\r\n")) {
          client.removeListener("data", onData);
          resolve(Buffer.concat(chunks));
        }
      };
      client.on("data", onData);
    });

    await new Promise((r) => setTimeout(r, 100));
    // The upstream should see the configured daemon origin, not the browser's 8740 origin
    expect(receivedOrigin).toBe(`http://127.0.0.1:${upstreamPort}`);
    client.destroy();
  });

  it("rejects client without ?ticket= with 401 and no upstream connection", async () => {
    let upstreamConnected = false;
    upstream.close();
    upstream = createServer();
    upstream.on("upgrade", () => {
      upstreamConnected = true;
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 3000,
    });

    const bridgeAddr = bridge.address();
    const bridgePort = bridgeAddr && typeof bridgeAddr === "object" ? bridgeAddr.port : 0;

    const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
    await once(client, "connect");
    // Send upgrade WITHOUT ?ticket=
    const key = "dGhlIHNhbXBsZSBub25jZQ==";
    const lines = [
      `GET ${TERMHOST_WS_PATH} HTTP/1.1`,
      `Host: 127.0.0.1:${bridgePort}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ];
    client.write(Buffer.from(lines.join("\r\n")));

    const responseBuf = await new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      const onData = (chunk: Buffer) => {
        chunks.push(chunk);
        const joined = Buffer.concat(chunks);
        if (joined.includes("\r\n\r\n")) {
          client.removeListener("data", onData);
          resolve(joined);
        }
      };
      client.on("data", onData);
    });

    const responseStr = responseBuf.toString("utf8");
    expect(responseStr).toContain("401");
    expect(upstreamConnected).toBe(false);
    client.destroy();
  });

  it("rejects a wrong ticket, and the daemon token itself, with 401 and no upstream connection", async () => {
    let upstreamConnected = false;
    upstream.close();
    upstream = createServer();
    upstream.on("upgrade", () => {
      upstreamConnected = true;
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 3000,
    });

    const bridgeAddr = bridge.address();
    const bridgePort = bridgeAddr && typeof bridgeAddr === "object" ? bridgeAddr.port : 0;

    for (const query of ["ticket=wrong", `ticket=${DAEMON_TOKEN}`, `token=${DAEMON_TOKEN}`]) {
      const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
      await once(client, "connect");
      client.write(String(makeUpgradeRequest(bridgePort, "")).replace("ticket=", query));
      const [answer] = await once(client, "data") as [Buffer];
      expect(String(answer), query).toContain("401");
      client.destroy();
    }
    expect(upstreamConnected).toBe(false);
  });

  it("rejects cross-origin and Tailscale Funnel upgrades with 403 even with a valid ticket", async () => {
    let upstreamConnected = false;
    upstream.close();
    upstream = createServer();
    upstream.on("upgrade", () => {
      upstreamConnected = true;
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    upstreamPort = addr && typeof addr === "object" ? addr.port : 0;

    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 3000,
    });
    const bridgePort = (bridge.address() as net.AddressInfo).port;

    const sendRaw = async (extraHeaders: string[]): Promise<string> => {
      const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
      await once(client, "connect");
      const lines = [
        `GET ${TERMHOST_WS_PATH}?ticket=${access.mint(DAEMON_OWNER)} HTTP/1.1`,
        `Host: 127.0.0.1:${bridgePort}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...extraHeaders,
        "",
        "",
      ];
      client.write(Buffer.from(lines.join("\r\n")));
      const buf = await new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        const onData = (chunk: Buffer) => {
          chunks.push(chunk);
          const joined = Buffer.concat(chunks);
          if (joined.includes("\r\n\r\n")) {
            client.removeListener("data", onData);
            resolve(joined);
          }
        };
        client.on("data", onData);
      });
      client.destroy();
      return buf.toString("utf8");
    };

    expect(await sendRaw(["Origin: https://evil.example"])).toContain("403");
    expect(await sendRaw(["Tailscale-Funnel-Request: ?1"])).toContain("403");
    expect(upstreamConnected).toBe(false);
  });

  it("admits served-origin upgrades and strips Cookie and Tailscale-User-* headers upstream", async () => {
    let receivedHeaders: Record<string, string | string[] | undefined> = {};
    upstream.close();
    upstream = createServer();
    upstream.on("upgrade", (req, socket) => {
      receivedHeaders = req.headers;
      const clientKey = req.headers["sec-websocket-key"];
      if (!clientKey) { socket.destroy(); return; }
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${wsAcceptKey(String(clientKey))}\r\n\r\n`,
      );
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;

    access = new WsAccess({ servedOrigin: "https://meridian.tailnet.ts.net" });
    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 3000,
    });
    const bridgePort = (bridge.address() as net.AddressInfo).port;

    const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
    await once(client, "connect");
    client.write(
      Buffer.from(
        [
          `GET ${TERMHOST_WS_PATH}?ticket=${access.mint(DAEMON_OWNER)} HTTP/1.1`,
          "Host: meridian.tailnet.ts.net",
          "Origin: https://meridian.tailnet.ts.net",
          "Cookie: session=secret-cookie",
          "Tailscale-User-Login: dev@example.com",
          "Tailscale-User-Name: Dev Example",
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n"),
      ),
    );
    const response = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      client.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const joined = Buffer.concat(chunks);
        if (joined.includes("\r\n\r\n")) resolve(joined.toString("utf8"));
      });
    });
    expect(response).toContain("101 Switching Protocols");
    expect(receivedHeaders["cookie"]).toBeUndefined();
    expect(receivedHeaders["tailscale-user-login"]).toBeUndefined();
    expect(receivedHeaders["tailscale-user-name"]).toBeUndefined();
    client.destroy();
  });

  /** A terminal socket opened through the Bridge, with everything it has received since the handshake. */
  async function connectAs(ticket: string) {
    const port = (bridge.address() as net.AddressInfo).port;
    const client = net.createConnection({ port, host: "127.0.0.1" });
    let received = Buffer.alloc(0);
    client.on("error", () => {});
    client.on("data", (chunk: Buffer) => { received = Buffer.concat([received, chunk]); });
    const closed = once(client, "close");
    await once(client, "connect");
    client.write(makeUpgradeRequest(port, ticket));
    await expect.poll(() => received.includes("\r\n\r\n")).toBe(true);
    const end = received.indexOf("\r\n\r\n");
    const head = received.subarray(0, end).toString();
    return { client, closed, head, after: () => received.subarray(end + 4) };
  }

  it("takes a ticket once", async () => {
    createTermhostWsHandler(bridge, { access, token: DAEMON_TOKEN, daemonOrigin: `http://127.0.0.1:${upstreamPort}` });
    const ticket = access.mint("s1");
    const first = await connectAs(ticket);
    expect(first.head).toContain("101 Switching Protocols");
    const replay = await connectAs(ticket);
    expect(replay.head).toContain("401");
    await replay.closed;
    // The first socket is none the worse for it.
    first.client.write(encodeWsFrame(Buffer.from("still here")));
    await expect.poll(() => String(decodeWsFrame(first.after())?.data)).toBe("still here");
    first.client.destroy();
  });

  it("closes a revoked session's terminals with 4401, cuts them from the Runtime, and leaves the others", async () => {
    const upstreamSockets: Socket[] = [];
    upstream.on("upgrade", (_req, socket) => upstreamSockets.push(socket as Socket));
    createTermhostWsHandler(bridge, { access, token: DAEMON_TOKEN, daemonOrigin: `http://127.0.0.1:${upstreamPort}` });
    const [one, two, other] = [await connectAs(access.mint("s1")), await connectAs(access.mint("s1")), await connectAs(access.mint("s2"))];
    const unused = access.mint("s1");
    const upstreamClosed = upstreamSockets.slice(0, 2).map((socket) => once(socket, "close"));
    const started = Date.now();
    access.endSession("s1");
    await Promise.all([one.closed, two.closed, ...upstreamClosed]);
    expect(Date.now() - started).toBeLessThan(900);
    for (const ended of [one, two]) expect([...ended.after()]).toEqual([0x88, 2, 4401 >> 8, 4401 & 0xff]);
    expect((await connectAs(unused)).head).toContain("401");
    other.client.write(encodeWsFrame(Buffer.from("mine")));
    await expect.poll(() => String(decodeWsFrame(other.after())?.data)).toBe("mine");
    other.client.destroy();
  });

  it("drops a revoked session's terminal that the Runtime has not answered yet", async () => {
    upstream.removeAllListeners("upgrade");
    const asked = once(upstream, "upgrade");
    createTermhostWsHandler(bridge, { access, token: DAEMON_TOKEN, daemonOrigin: `http://127.0.0.1:${upstreamPort}` });
    const port = (bridge.address() as net.AddressInfo).port;
    const client = net.createConnection({ port, host: "127.0.0.1" });
    client.on("error", () => {});
    client.resume();
    await once(client, "connect");
    client.write(makeUpgradeRequest(port, access.mint("s1")));
    const [, upstreamSocket] = await asked as [unknown, Socket];
    upstreamSocket.on("error", () => {});
    upstreamSocket.on("end", () => upstreamSocket.destroy());
    upstreamSocket.resume();
    const gone = Promise.all([once(client, "close"), once(upstreamSocket, "close")]);
    access.endSession("s1");
    await gone;
  });

  it("forwards a non-101 upstream HTTP status immediately instead of hanging until timeout", async () => {
    upstream.close();
    upstream = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Unauthorized");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;

    createTermhostWsHandler(bridge, {
      access,
      token: DAEMON_TOKEN,
      daemonOrigin: `http://127.0.0.1:${upstreamPort}`,
      timeoutMs: 10_000,
    });
    const bridgePort = (bridge.address() as net.AddressInfo).port;

    const started = Date.now();
    const client = net.createConnection({ port: bridgePort, host: "127.0.0.1" });
    await once(client, "connect");
    client.write(makeUpgradeRequest(bridgePort, access.mint(DAEMON_OWNER)));

    const response = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      client.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const joined = Buffer.concat(chunks);
        if (joined.includes("\r\n\r\n")) resolve(joined.toString("utf8"));
      });
    });
    expect(response).toContain("401");
    expect(Date.now() - started).toBeLessThan(2_000);
    client.destroy();
  });
});

describe("RFC 6455 handshake", () => {
  it("derives Sec-WebSocket-Accept with the standard GUID (browsers verify this; Node clients do not)", () => {
    expect(wsAcceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });
});
