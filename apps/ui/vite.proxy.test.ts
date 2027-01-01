import { expect, it } from "vitest";
import { createServer as httpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import config from "./vite.config";
import { httpRouteTable } from "./src/transport/http";
import { BRIDGE_NATIVE_ROUTES } from "../bridge/src/routes-table";

const scratch = tmpdir();
it("proxies every route of the Bridge, because the page asks no other origin", () => {
  const proxy = config.server!.proxy!;
  const paths = [...[...httpRouteTable().values()].map((route) => route.path), ...BRIDGE_NATIVE_ROUTES.map((route) => route.path)];
  for (const path of paths) expect(Object.keys(proxy).some((prefix) => path.startsWith(prefix)), path).toBe(true);
  expect(proxy["/termhost-ws"]).toMatchObject({ ws: true, changeOrigin: true });
  expect(proxy["/live-ws"]).toMatchObject({ ws: true, changeOrigin: true });
});

it("forwards method, synthetic auth/header/body and encoded query to loopback without bypassing auth", async () => {
  const folder = mkdtempSync(join(scratch, "rh1-proxy-"));
  const upstream = httpServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer rh1-fixture") { res.writeHead(401); res.end("denied"); return; }
    let body = ""; for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json"); res.setHeader("x-fixture", "loopback");
    res.end(JSON.stringify({ url: req.url, method: req.method, body, header: req.headers["x-rh1"], host: req.headers.host }));
  });
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const proxy = Object.fromEntries(Object.entries(config.server!.proxy!).map(([key, value]) => [key, { ...(value as object), target: `http://127.0.0.1:${port}` }]));
    vite = await createServer({ configFile: false, root: folder, server: { host: "127.0.0.1", port: 0, proxy }, logLevel: "silent" });
    await vite.listen();
    const origin = `http://127.0.0.1:${(vite.httpServer!.address() as { port: number }).port}`;
    const url = "/usage?account=a1&title=a%20b%2B%E7%95%8C";
    expect((await fetch(origin + url, { signal: AbortSignal.timeout(5000) })).status).toBe(401);
    for (const method of ["GET", "POST"]) {
      const res = await fetch(origin + url, { method, headers: { Authorization: "Bearer rh1-fixture", "x-rh1": "synthetic" }, ...(method === "POST" ? { body: '{"op":"fixture"}' } : {}), signal: AbortSignal.timeout(5000) });
      expect(res.headers.get("x-fixture")).toBe("loopback");
      expect(await res.json()).toEqual({ url, method, body: method === "POST" ? '{"op":"fixture"}' : "", header: "synthetic", host: `127.0.0.1:${port}` });
    }
  } finally {
    await vite?.close();
    await new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); });
    rmSync(folder, { recursive: true, force: true });
  }
}, 15000);
