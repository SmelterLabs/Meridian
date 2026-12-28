import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { sendRevalidatedJson } from "./http-util.js";

let server: Server | undefined;
let body: Record<string, unknown> = {};

afterEach(async () => {
  await new Promise((done) => (server ? server.close(done) : done(undefined)));
  server = undefined;
});

async function listen(): Promise<number> {
  server = createServer((req, res) => void sendRevalidatedJson(req, res, body));
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

function get(port: number, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("a JSON answer that is asked for again and again", () => {
  const large = { sessions: Array.from({ length: 200 }, (_, index) => ({ id: `task-${index}`, title: "the same words in every row" })) };

  it("sends the body with a validator, kept out of every cache", async () => {
    body = large;
    const port = await listen();
    const reply = await get(port, {});
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.raw.toString("utf8"))).toEqual(large);
    expect(reply.headers.etag).toMatch(/^W\/"[\w-]+"$/);
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers.vary).toBe("Accept-Encoding");
    expect(reply.headers["content-encoding"]).toBeUndefined();
    expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("answers 304 with no body to a request that names the validator it holds, and 200 again once the body changes", async () => {
    body = large;
    const port = await listen();
    const etag = (await get(port, {})).headers.etag!;
    const again = await get(port, { "If-None-Match": etag, "Accept-Encoding": "br" });
    expect(again.status).toBe(304);
    expect(again.raw.length).toBe(0);
    expect(again.headers.etag).toBe(etag);
    expect(again.headers["cache-control"]).toBe("no-store");
    // A list of validators, and the strong form of the same one, match too.
    expect((await get(port, { "If-None-Match": `"other", ${etag.slice(2)}` })).status).toBe(304);
    body = { sessions: [...large.sessions, { id: "new" }] };
    const changed = await get(port, { "If-None-Match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
  });

  it("compresses with brotli when offered, else gzip, and keeps one validator across encodings", async () => {
    body = large;
    const port = await listen();
    const plain = await get(port, {});
    const br = await get(port, { "Accept-Encoding": "gzip, deflate, br" });
    expect(br.headers["content-encoding"]).toBe("br");
    expect(Number(br.headers["content-length"])).toBe(br.raw.length);
    expect(br.raw.length).toBeLessThan(plain.raw.length / 4);
    expect(JSON.parse(brotliDecompressSync(br.raw).toString("utf8"))).toEqual(large);
    const gz = await get(port, { "Accept-Encoding": "gzip, br;q=0" });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(gunzipSync(gz.raw).toString("utf8"))).toEqual(large);
    const wildcardGz = await get(port, { "Accept-Encoding": "*;q=0.5, br;q=0" });
    expect(wildcardGz.headers["content-encoding"]).toBe("gzip");
    const wildcardOff = await get(port, { "Accept-Encoding": "*;q=0" });
    expect(wildcardOff.headers["content-encoding"]).toBeUndefined();
    expect(br.headers.etag).toBe(plain.headers.etag);
    expect(gz.headers.etag).toBe(plain.headers.etag);
  });

  it("leaves a small body as it is", async () => {
    body = { sessions: [] };
    const port = await listen();
    const reply = await get(port, { "Accept-Encoding": "br, gzip" });
    expect(reply.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(reply.raw.toString("utf8"))).toEqual({ sessions: [] });
  });
});
