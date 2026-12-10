/**
 * I-WIRE-U Vite URL coverage for /project-overlaps: the literal proxy prefix
 * inventory, the loaded dev config, a real dev-server proxy proof against an
 * ISOLATED fake Bridge target (never production port 8740), and the URL
 * resolution the transport client uses (loopback direct-Bridge, explicit
 * same-origin, remote /chat construction).
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import http from "node:http";
import type { AddressInfo } from "node:net";
// @ts-expect-error the app tsconfig does not emit the root config file; the runtime import under vitest is what is under test
import { BRIDGE_PROXY_PREFIXES, devProxy, default as viteConfig } from "../../vite.config";
import { resolveBridgeUrl, DEFAULT_BRIDGE_URL } from "../settings/bridgeClient";
import { getProjectOverlaps } from "./projectOverlaps";

describe("vite proxy inventory for /project-overlaps", () => {
  it("the literal prefix list completes /project-overlaps and /insights", () => {
    expect(BRIDGE_PROXY_PREFIXES).toContain("/project-overlaps");
    expect(BRIDGE_PROXY_PREFIXES).toContain("/insights");
  });

  it("the loaded dev config proxies the new prefixes to the Bridge origin", () => {
    const config = viteConfig as {
      server?: { proxy?: Record<string, { target?: string }> };
    };
    const overlaps = config.server?.proxy?.["/project-overlaps"];
    expect(overlaps?.target).toBe("http://127.0.0.1:8740");
    expect(config.server?.proxy?.["/insights"]?.target).toBe("http://127.0.0.1:8740");
  });

  it("devProxy accepts an isolated target so the test never touches production", () => {
    const proxy = devProxy("http://127.0.0.1:9") as Record<string, { target: string }>;
    expect(proxy["/project-overlaps"].target).toBe("http://127.0.0.1:9");
    expect(proxy["/worker-activity"].target).toBe("http://127.0.0.1:9");
    // The default inventory remains the production Bridge origin.
    const production = devProxy() as Record<string, { target: string }>;
    expect(production["/project-overlaps"].target).toBe("http://127.0.0.1:8740");
  });
});

describe("real dev-server proxy proof against an isolated fake Bridge", () => {
  let fake: http.Server | null = null;
  let fakePort = 0;
  let vite: ViteDevServer | null = null;
  let vitePort = 0;

  afterAll(async () => {
    await vite?.close();
    await new Promise<void>((resolve) => fake?.close(() => resolve()));
  });

  it("proxies /project-overlaps to the fake target instead of serving SPA HTML", async () => {
    const MARKER = { proxied: true, service: "fake-bridge" };
    fake = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...MARKER, path: req.url }));
    });
    await new Promise<void>((resolve) => fake!.listen(0, "127.0.0.1", resolve));
    fakePort = (fake.address() as AddressInfo).port;

    // Vite treats port 0 as unset; reserve an ephemeral port explicitly.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const reservedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    vite = await createServer({
      configFile: false,
      root: __dirname,
      logLevel: "silent",
      server: {
        host: "127.0.0.1",
        port: reservedPort,
        strictPort: true,
        proxy: devProxy(`http://127.0.0.1:${fakePort}`),
      },
    });
    await vite.listen();
    vitePort = (vite.httpServer!.address() as AddressInfo).port;

    const res = await fetch(`http://127.0.0.1:${vitePort}/project-overlaps?project=atlas`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.proxied).toBe(true);
    expect(body.path).toBe("/project-overlaps?project=atlas");
  }, 20000);
});

describe("transport URL resolution for /project-overlaps", () => {
  it("a loopback browser calls the Bridge directly (bypassing any Vite origin)", () => {
    expect(resolveBridgeUrl(undefined, { hostname: "127.0.0.1", origin: "http://127.0.0.1:1420", pathname: "/" })).toBe(
      DEFAULT_BRIDGE_URL,
    );
  });

  it("explicit same-origin routing uses the mount origin", () => {
    expect(resolveBridgeUrl(undefined, { hostname: "example.com", origin: "https://example.com", pathname: "/" })).toBe(
      "https://example.com",
    );
  });

  it("a remote /chat mount constructs /chat URLs, and the client appends the scan path", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ schema: "meridian-project-overlaps/v1" }), { status: 200 }),
    );
    // The parse will reject this stub body; only the URL is under test.
    await getProjectOverlaps(
      { fetchImpl: fetchImpl as unknown as typeof fetch, token: null, location: { hostname: "example.com", origin: "https://example.com", pathname: "/chat/index.html" } },
      { projectKey: "atlas" },
    ).catch(() => undefined);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toBe("https://example.com/chat/project-overlaps?project=atlas");
  });

  it("a loopback client through the client builds the direct Bridge scan URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ schema: "meridian-project-overlaps/v1" }), { status: 200 }),
    );
    await getProjectOverlaps(
      { fetchImpl: fetchImpl as unknown as typeof fetch, token: null, location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:1420", pathname: "/" } },
      { projectKey: "atlas" },
    ).catch(() => undefined);
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toBe("http://127.0.0.1:8740/project-overlaps?project=atlas");
  });
});
