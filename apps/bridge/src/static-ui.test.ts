import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { strict as assert } from "node:assert";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MERIDIAN_UI_DIR_ENV,
  STATIC_RECORD_DIR,
  acceptedEncoding,
  createStaticUiHandler,
  isBridgeApiPath,
  isUiServed,
  resolveUiDir,
  type StaticUiResponse,
} from "./static-ui.js";

class FakeRes implements StaticUiResponse {
  status = 0;
  headers: Record<string, string> = {};
  private readonly chunks: Buffer[] = [];

  writeHead(status: number, headers?: Record<string, string>): void {
    this.status = status;
    for (const [k, v] of Object.entries(headers ?? {})) {
      this.headers[k.toLowerCase()] = v;
    }
  }

  write(chunk: Buffer): void {
    this.chunks.push(chunk);
  }

  end(chunk?: Buffer): void {
    if (chunk !== undefined) {
      this.chunks.push(chunk);
    }
  }

  get raw(): Buffer {
    return Buffer.concat(this.chunks);
  }

  get body(): string {
    return this.raw.toString("utf8");
  }
}

const INDEX_HTML = "<!doctype html><html><head><title>Meridian</title></head><body>stage</body></html>\n";

let uiDir: string;

beforeEach(async () => {
  uiDir = await mkdtemp(join(tmpdir(), "meridian-ui-"));
  await writeFile(join(uiDir, "index.html"), INDEX_HTML, "utf8");
  await mkdir(join(uiDir, "assets"), { recursive: true });
  await writeFile(join(uiDir, "assets", "app.js"), "console.log('app');", "utf8");
  await writeFile(join(uiDir, "assets", "worker.mjs"), "export default 1;", "utf8");
  await writeFile(join(uiDir, "assets", "styles.css"), "body { color: red; }", "utf8");
  await writeFile(join(uiDir, "assets", "data.json"), "{}", "utf8");
  await writeFile(join(uiDir, "assets", "logo.svg"), "<svg/>", "utf8");
  await writeFile(join(uiDir, "assets", "icon.png"), "PNG", "utf8");
  await writeFile(join(uiDir, "assets", "font.woff2"), "WOF2", "utf8");
  await writeFile(join(uiDir, "assets", "favicon.ico"), "ICO", "utf8");
  // A file whose name collides with a reserved API route: reservation must win.
  await writeFile(join(uiDir, "health"), "NOT the health endpoint", "utf8");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(uiDir, { recursive: true, force: true });
});

describe("static-ui: what is never served", () => {
  let outside: string;
  beforeEach(async () => {
    outside = await mkdtemp(join(tmpdir(), "meridian-outside-"));
    await writeFile(join(outside, "secret.json"), '{"secret":true}', "utf8");
    await writeFile(join(outside, "index.html"), "another page", "utf8");
    await mkdir(join(uiDir, STATIC_RECORD_DIR));
    await writeFile(join(uiDir, STATIC_RECORD_DIR, "manifest.json"), '{"immutable":{}}', "utf8");
    await writeFile(join(uiDir, ".env"), "KEY=value", "utf8");
  });
  afterEach(() => rm(outside, { recursive: true, force: true }));

  const get = async (path: string, dir = uiDir): Promise<FakeRes> => {
    const res = new FakeRes();
    await createStaticUiHandler(dir)(res, path);
    return res;
  };

  it("answers 404 for the build's record and every hidden file", async () => {
    for (const path of [
      "/.meridian-static/manifest.json", "/%2Emeridian-static/manifest.json", "/.meridian-static",
      "/.env", "/assets/.hidden", "/.not-there",
    ]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe('{"error":"Not found"}');
    }
  });

  // A junction needs no special rights on Windows; elsewhere the type is ignored.
  it("answers 404 for a link that leads out of the UI directory", async () => {
    await symlink(outside, join(uiDir, "linked"), "junction");
    await symlink(outside, join(uiDir, "assets", "linked"), "junction");
    for (const path of ["/linked/secret.json", "/assets/linked/secret.json", "/linked"]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe('{"error":"Not found"}');
    }
  });

  it("answers 404 for hidden files reached under another name", async () => {
    await symlink(join(uiDir, STATIC_RECORD_DIR), join(uiDir, "record"), "junction");
    expect((await get("/record/manifest.json")).status).toBe(404);
  });

  it("still serves links that stay inside, and a UI directory that is itself a link", async () => {
    await symlink(join(uiDir, "assets"), join(uiDir, "static"), "junction");
    expect((await get("/static/app.js")).body).toBe("console.log('app');");
    const linkedRoot = join(outside, "ui");
    await symlink(uiDir, linkedRoot, "junction");
    expect((await get("/assets/app.js", linkedRoot)).body).toBe("console.log('app');");
    expect((await get("/", linkedRoot)).body).toBe(INDEX_HTML);
  });
});

describe("static-ui: SPA serving", () => {
  it("serves index.html for /", async () => {
    const handler = createStaticUiHandler(uiDir);
    const res = new FakeRes();
    await handler(res, "/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.body).toBe(INDEX_HTML);
  });

  it("serves index.html for any unknown deep route", async () => {
    const handler = createStaticUiHandler(uiDir);
    const res = new FakeRes();
    await handler(res, "/some/deep/route");
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
  });

  it("serves real files with the correct MIME types", async () => {
    const handler = createStaticUiHandler(uiDir);
    const cases: Array<[string, string, string]> = [
      ["assets/app.js", "text/javascript; charset=utf-8", "console.log('app');"],
      ["assets/worker.mjs", "text/javascript; charset=utf-8", "export default 1;"],
      ["assets/styles.css", "text/css; charset=utf-8", "body { color: red; }"],
      ["assets/data.json", "application/json; charset=utf-8", "{}"],
      ["assets/logo.svg", "image/svg+xml", "<svg/>"],
      ["assets/icon.png", "image/png", "PNG"],
      ["assets/font.woff2", "font/woff2", "WOF2"],
      ["assets/favicon.ico", "image/x-icon", "ICO"],
    ];
    for (const [file, mime, content] of cases) {
      const res = new FakeRes();
      await handler(res, `/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers["content-type"], file).toBe(mime);
      expect(res.body, file).toBe(content);
    }
  });

  it("marks HTML no-cache but lets assets be cached", async () => {
    const handler = createStaticUiHandler(uiDir);
    const html = new FakeRes();
    await handler(html, "/");
    expect(html.headers["cache-control"]).toBe("no-cache");
    const asset = new FakeRes();
    await handler(asset, "/assets/app.js");
    expect(asset.headers["cache-control"]).toMatch(/^public, max-age=\d+$/);
  });

  it("forbids framing on every HTML response, the SPA fallback included", async () => {
    await writeFile(join(uiDir, "assets", "page.html"), "<!doctype html>", "utf8");
    const handler = createStaticUiHandler(uiDir);
    for (const path of ["/", "/index.html", "/assets/page.html", "/some/deep/route", "/missing.js"]) {
      const res = new FakeRes();
      await handler(res, path);
      expect(res.status, path).toBe(200);
      expect(res.headers["content-type"], path).toBe("text/html; charset=utf-8");
      expect(res.headers["content-security-policy"], path).toBe("frame-ancestors 'none'");
      expect(res.headers["x-frame-options"], path).toBe("DENY");
    }
  });

  it("serves the service worker and the manifest so an installed app can use them", async () => {
    await writeFile(join(uiDir, "sw.js"), "self.addEventListener('fetch', () => {});", "utf8");
    await writeFile(join(uiDir, "manifest.json"), '{"name":"Meridian"}', "utf8");
    const handler = createStaticUiHandler(uiDir);

    // At the UI root, so its scope is the whole app; a mount such as /chat/ is stripped before this handler.
    const worker = new FakeRes();
    await handler(worker, "/sw.js");
    expect(worker.status).toBe(200);
    expect(worker.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(worker.headers["cache-control"]).toBe("no-cache");
    expect(worker.body).toContain("addEventListener");

    const manifest = new FakeRes();
    await handler(manifest, "/manifest.json");
    expect(manifest.status).toBe(200);
    expect(manifest.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(manifest.headers["cache-control"]).toBe("no-cache");

    // Only the worker: every other script keeps its day-long cache.
    const script = new FakeRes();
    await handler(script, "/assets/app.js");
    expect(script.headers["cache-control"]).toBe("public, max-age=86400");
  });

  it("falls back to index.html when the file does not exist", async () => {
    const handler = createStaticUiHandler(uiDir);
    const res = new FakeRes();
    await handler(res, "/missing.js");
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
  });

  it("answers a missing file under /assets/ with a 404 that is never stored, not with the page", async () => {
    const handler = createStaticUiHandler(uiDir);
    // A hashed name from a build that is gone, a plain name, a folder, an odd spelling.
    for (const path of ["/assets/index-AbCd1234.js", "/assets/missing.css", "/assets/", "/assets/gone/x.js", "/Assets/missing.js", "//assets/missing.js"]) {
      const res = new FakeRes();
      await handler(res, path, { "accept-encoding": "br, gzip", "if-none-match": 'W/"anything"' });
      expect(res.status, path).toBe(404);
      expect(res.headers["content-type"], path).toBe("application/json; charset=utf-8");
      expect(res.headers["cache-control"], path).toBe("no-store");
      expect(JSON.parse(res.body), path).toEqual({ error: "Not found" });
    }
  });
});

const sha256 = (content: Buffer): string => createHash("sha256").update(content).digest("hex");

/** Some text that compresses, different for each seed and at least a few kilobytes long. */
function sourceText(seed: string): Buffer {
  return Buffer.from(Array.from({ length: 200 }, (_, line) => `const ${seed}_${line} = "${seed} line ${line}";`).join("\n"), "utf8");
}

/** What the UI build leaves: compressed copies named by their source's sha256, and the list of hashed files. */
async function writeBuildRecord(
  dir: string,
  options: { copiesOf?: string[]; immutable?: string[]; immutableAs?: Record<string, string> } = {},
): Promise<void> {
  const recordDir = join(dir, STATIC_RECORD_DIR);
  await mkdir(recordDir, { recursive: true });
  for (const file of options.copiesOf ?? []) {
    const content = await readFile(join(dir, file));
    await writeFile(join(recordDir, `${sha256(content)}.br`), brotliCompressSync(content));
    await writeFile(join(recordDir, `${sha256(content)}.gz`), gzipSync(content));
  }
  const immutable: Record<string, string> = { ...options.immutableAs };
  for (const file of options.immutable ?? []) immutable[file] = sha256(await readFile(join(dir, file)));
  await writeFile(join(recordDir, "manifest.json"), JSON.stringify({ version: 1, immutable }), "utf8");
}

const HASHED_JS = "assets/index-Dw9ppxKU.js";
const IMMUTABLE = "public, max-age=31536000, immutable";
const DAY = "public, max-age=86400";

describe("static-ui: compressed copies", () => {
  let source: Buffer;

  beforeEach(async () => {
    source = sourceText("compressed");
    await writeFile(join(uiDir, HASHED_JS), source);
    await writeBuildRecord(uiDir, { copiesOf: [HASHED_JS], immutable: [HASHED_JS] });
  });

  it("sends the brotli copy to a client that accepts it and the gzip copy to one that only accepts gzip", async () => {
    const handler = createStaticUiHandler(uiDir);
    const brotli = new FakeRes();
    await handler(brotli, `/${HASHED_JS}`, { "accept-encoding": "gzip, deflate, br, zstd" });
    expect(brotli.status).toBe(200);
    expect(brotli.headers["content-encoding"]).toBe("br");
    expect(brotli.headers["vary"]).toBe("Accept-Encoding");
    expect(brotli.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(brotli.headers["content-length"]).toBe(String(brotli.raw.length));
    expect(brotli.raw.length).toBeLessThan(source.length);
    expect(brotliDecompressSync(brotli.raw).equals(source)).toBe(true);

    // What a browser offers over plain loopback http.
    const gzip = new FakeRes();
    await handler(gzip, `/${HASHED_JS}`, { "accept-encoding": "gzip, deflate" });
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(gzip.headers["vary"]).toBe("Accept-Encoding");
    expect(gzip.headers["content-length"]).toBe(String(gzip.raw.length));
    expect(gunzipSync(gzip.raw).equals(source)).toBe(true);
    // One validator for one content, however it travelled.
    expect(gzip.headers["etag"]).toBe(brotli.headers["etag"]);
  });

  it("sends the file itself to a client that accepts no compression", async () => {
    const handler = createStaticUiHandler(uiDir);
    for (const headers of [undefined, {}, { "accept-encoding": "identity" }, { "accept-encoding": "br;q=0, gzip;q=0" }, { "accept-encoding": "deflate, zstd" }]) {
      const res = new FakeRes();
      await handler(res, `/${HASHED_JS}`, headers);
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.headers["content-length"]).toBe(String(source.length));
      expect(res.headers["vary"]).toBe("Accept-Encoding");
      expect(res.raw.equals(source)).toBe(true);
    }
  });

  it("reads the client's preferences as the header means them", () => {
    expect(acceptedEncoding("gzip, deflate, br, zstd")).toBe("br");
    expect(acceptedEncoding("GZIP")).toBe("gzip");
    expect(acceptedEncoding(["gzip", "br"])).toBe("br");
    expect(acceptedEncoding("br;q=0, gzip;q=0.5")).toBe("gzip");
    expect(acceptedEncoding("br;q=0.000")).toBeNull();
    expect(acceptedEncoding("*;q=0.5, br;q=0")).toBe("gzip");
    expect(acceptedEncoding("*;q=0")).toBeNull();
    expect(acceptedEncoding("identity")).toBeNull();
    expect(acceptedEncoding("")).toBeNull();
    expect(acceptedEncoding(undefined)).toBeNull();
  });

  it("falls back to the file itself when the copy is missing", async () => {
    await rm(join(uiDir, STATIC_RECORD_DIR, `${sha256(source)}.br`));
    const handler = createStaticUiHandler(uiDir);
    const res = new FakeRes();
    await handler(res, `/${HASHED_JS}`, { "accept-encoding": "br" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.raw.equals(source)).toBe(true);
    // The gzip copy is still there for a client that takes it.
    const gzip = new FakeRes();
    await handler(gzip, `/${HASHED_JS}`, { "accept-encoding": "gzip" });
    expect(gzip.headers["content-encoding"]).toBe("gzip");
  });

  it("answers as it did before the build record existed when there is none", async () => {
    await rm(join(uiDir, STATIC_RECORD_DIR), { recursive: true });
    const handler = createStaticUiHandler(uiDir);
    const res = new FakeRes();
    await handler(res, `/${HASHED_JS}`, { "accept-encoding": "br, gzip" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe(DAY);
    expect(res.headers["content-length"]).toBe(String(source.length));
    expect(res.raw.equals(source)).toBe(true);
  });

  it("never pairs a copy with other content: a file replaced at the same size and time gets its own bytes", async () => {
    // What a copy of a newer build over an older one can leave behind on Windows: the same path, the
    // same size, the same modification time, the older build's copies still on disk.
    const before = await stat(join(uiDir, HASHED_JS));
    const replaced = Buffer.from(source.toString("utf8").replace(/compressed/g, "COMPRESSED"), "utf8");
    expect(replaced.length).toBe(source.length);
    const handler = createStaticUiHandler(uiDir);
    const old = new FakeRes();
    await handler(old, `/${HASHED_JS}`, { "accept-encoding": "br" });
    expect(old.headers["content-encoding"]).toBe("br");

    await writeFile(join(uiDir, HASHED_JS), replaced);
    await utimes(join(uiDir, HASHED_JS), before.atime, before.mtime);
    const res = new FakeRes();
    await handler(res, `/${HASHED_JS}`, { "accept-encoding": "br", "if-none-match": old.headers["etag"] });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.raw.equals(replaced)).toBe(true);
    expect(res.headers["etag"]).not.toBe(old.headers["etag"]);
    // The manifest recorded the old content, so the new bytes are not final either.
    expect(res.headers["cache-control"]).toBe(DAY);
  });

  it("rechecks the manifest even when the bundle bytes match the previous request", async () => {
    const handler = createStaticUiHandler(uiDir);
    const old = new FakeRes();
    await handler(old, `/${HASHED_JS}`, { "accept-encoding": "gzip" });
    expect(old.headers["cache-control"]).toBe(IMMUTABLE);

    const manifest = join(uiDir, STATIC_RECORD_DIR, "manifest.json");
    const before = await stat(manifest);
    await writeBuildRecord(uiDir, { immutableAs: { [HASHED_JS]: sha256(sourceText("different")) } });
    expect((await stat(manifest)).size).toBe(before.size);
    await utimes(manifest, before.atime, before.mtime);
    const res = new FakeRes();
    await handler(res, `/${HASHED_JS}`, { "if-none-match": old.headers["etag"] });
    expect(res.status).toBe(304);
    expect(res.headers["cache-control"]).toBe(DAY);
  });

  it("never sends a copy that does not decompress to the file: wrong content, cut short, or not compressed at all", async () => {
    const copy = join(uiDir, STATIC_RECORD_DIR, `${sha256(source)}.br`);
    const whole = brotliCompressSync(source);
    const wrong = [
      brotliCompressSync(sourceText("another")),
      whole.subarray(0, Math.floor(whole.length / 2)),
      Buffer.from("not brotli"),
      brotliCompressSync(Buffer.concat([source, source])),
    ];
    for (const content of wrong) {
      await writeFile(copy, content);
      const res = new FakeRes();
      await createStaticUiHandler(uiDir)(res, `/${HASHED_JS}`, { "accept-encoding": "br" });
      expect(res.status).toBe(200);
      expect(res.headers["content-encoding"]).toBeUndefined();
      expect(res.raw.equals(source)).toBe(true);
    }
  });

  it("answers a request for part of a file with the whole file, uncompressed, as before", async () => {
    const handler = createStaticUiHandler(uiDir);
    const res = new FakeRes();
    await handler(res, `/${HASHED_JS}`, { "accept-encoding": "br, gzip", range: "bytes=0-99" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["content-range"]).toBeUndefined();
    expect(res.headers["accept-ranges"]).toBeUndefined();
    expect(res.headers["content-length"]).toBe(String(source.length));
    expect(res.raw.equals(source)).toBe(true);
  });

  it("does not compress fonts and images, and names no Vary for them", async () => {
    await writeFile(join(uiDir, "assets", "inter-Dx4kXJAl.woff2"), sourceText("font"));
    await writeBuildRecord(uiDir, { copiesOf: ["assets/inter-Dx4kXJAl.woff2"], immutable: ["assets/inter-Dx4kXJAl.woff2"] });
    const res = new FakeRes();
    await createStaticUiHandler(uiDir)(res, "/assets/inter-Dx4kXJAl.woff2", { "accept-encoding": "br, gzip" });
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers["vary"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe(IMMUTABLE);
  });

  it("serves what the real UI build step writes", async () => {
    const tool = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "ui", "tools", "precompress.mjs");
    const { precompressDist } = (await import(pathToFileURL(tool).href)) as {
      precompressDist: (dist: string, bundled: string[]) => { compressed: number; immutable: number };
    };
    const page = Buffer.from(`<!doctype html><title>Meridian</title>${"<p>stage</p>".repeat(200)}`, "utf8");
    await writeFile(join(uiDir, "index.html"), page);
    await writeFile(join(uiDir, "sw.js"), sourceText("worker"));
    await writeFile(join(uiDir, "assets", "icon-material.png"), sourceText("public"));
    // The bundler wrote the page and the hashed script; the rest came from public/.
    const made = precompressDist(uiDir, ["index.html", HASHED_JS]);
    expect(made.immutable).toBe(1);

    const handler = createStaticUiHandler(uiDir);
    const script = new FakeRes();
    await handler(script, `/${HASHED_JS}`, { "accept-encoding": "br" });
    expect(script.headers["content-encoding"]).toBe("br");
    expect(script.headers["cache-control"]).toBe(IMMUTABLE);
    expect(brotliDecompressSync(script.raw).equals(source)).toBe(true);

    const html = new FakeRes();
    await handler(html, "/", { "accept-encoding": "gzip" });
    expect(html.headers["content-encoding"]).toBe("gzip");
    expect(html.headers["cache-control"]).toBe("no-cache");
    expect(html.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(html.headers["x-frame-options"]).toBe("DENY");
    expect(gunzipSync(html.raw).equals(page)).toBe(true);

    const worker = new FakeRes();
    await handler(worker, "/sw.js", { "accept-encoding": "br" });
    expect(worker.headers["content-encoding"]).toBe("br");
    expect(worker.headers["cache-control"]).toBe("no-cache");

    // A file from public/ whose name only looks hashed is not the bundler's, so it is not final.
    const lookalike = new FakeRes();
    await handler(lookalike, "/assets/icon-material.png");
    expect(lookalike.headers["cache-control"]).toBe(DAY);

    // The record itself is left alone by a second run and holds nothing half-written.
    precompressDist(uiDir, ["index.html", HASHED_JS]);
    const again = new FakeRes();
    await createStaticUiHandler(uiDir)(again, `/${HASHED_JS}`, { "accept-encoding": "gzip" });
    expect(gunzipSync(again.raw).equals(source)).toBe(true);
  });
});

describe("static-ui: files kept for a year", () => {
  it("marks a file immutable only when its name is hashed and the build recorded that path with that content", async () => {
    const content = sourceText("hashed");
    await writeFile(join(uiDir, HASHED_JS), content);
    await writeFile(join(uiDir, "assets", "font-DihXLNYH.woff2"), "WOF2");
    await writeFile(join(uiDir, "assets", "icon-material.png"), "PNG");
    await writeFile(join(uiDir, "assets", "page-Dw9ppxKU.html"), "<!doctype html>");
    await writeFile(join(uiDir, "assets", "data-Dw9ppxKU.json"), "{}");
    await mkdir(join(uiDir, "assets", "deep"), { recursive: true });
    await writeFile(join(uiDir, "assets", "deep", "chunk-Dw9ppxKU.js"), "1");
    await writeFile(join(uiDir, "index-Dw9ppxKU.js"), "1");
    await writeBuildRecord(uiDir, {
      immutable: [
        HASHED_JS,
        "assets/font-DihXLNYH.woff2",
        // Listed, but none of these may ever be final: no hash in the name, a page, a manifest, the wrong folder.
        "assets/app.js",
        "assets/page-Dw9ppxKU.html",
        "assets/data-Dw9ppxKU.json",
        "assets/deep/chunk-Dw9ppxKU.js",
        "index-Dw9ppxKU.js",
      ],
    });
    const handler = createStaticUiHandler(uiDir);
    const cacheControl = async (path: string): Promise<string | undefined> => {
      const res = new FakeRes();
      await handler(res, path);
      expect(res.status, path).toBe(200);
      return res.headers["cache-control"];
    };
    expect(await cacheControl(`/${HASHED_JS}`)).toBe(IMMUTABLE);
    expect(await cacheControl("/assets/font-DihXLNYH.woff2")).toBe(IMMUTABLE);
    // The shape of a hashed name, but the build did not record it.
    expect(await cacheControl("/assets/icon-material.png")).toBe(DAY);
    expect(await cacheControl("/assets/app.js")).toBe(DAY);
    expect(await cacheControl("/assets/deep/chunk-Dw9ppxKU.js")).toBe(DAY);
    expect(await cacheControl("/index-Dw9ppxKU.js")).toBe(DAY);
    // The fixed rules for pages and manifests come first.
    expect(await cacheControl("/assets/page-Dw9ppxKU.html")).toBe("no-cache");
    expect(await cacheControl("/assets/data-Dw9ppxKU.json")).toBe("no-cache");
    // Another spelling of the same file is not the recorded path.
    expect(await cacheControl(`/${HASHED_JS}`.replace("/assets/", "/assets//"))).toBe(DAY);
    expect(await cacheControl("/assets/%69ndex-Dw9ppxKU.js")).toBe(IMMUTABLE);
  });

  it("never marks a file that is still being written, or one the record does not match", async () => {
    const whole = sourceText("written");
    await writeFile(join(uiDir, HASHED_JS), whole);
    await writeBuildRecord(uiDir, { copiesOf: [HASHED_JS], immutable: [HASHED_JS] });
    const handler = createStaticUiHandler(uiDir);
    const complete = new FakeRes();
    await handler(complete, `/${HASHED_JS}`);
    expect(complete.headers["cache-control"]).toBe(IMMUTABLE);

    // The next build has written half of the file under the same name.
    const half = whole.subarray(0, Math.floor(whole.length / 2));
    await writeFile(join(uiDir, HASHED_JS), half);
    const partial = new FakeRes();
    await handler(partial, `/${HASHED_JS}`, { "accept-encoding": "br" });
    expect(partial.headers["cache-control"]).toBe(DAY);
    expect(partial.headers["content-encoding"]).toBeUndefined();
    expect(partial.raw.equals(half)).toBe(true);

    // Whole again, but the record is gone (a build empties the folder first), unreadable, or not a record.
    await writeFile(join(uiDir, HASHED_JS), whole);
    const manifest = join(uiDir, STATIC_RECORD_DIR, "manifest.json");
    for (const text of [null, "{ not json", "null", "[]", '{"immutable":null}', '{"immutable":[]}', JSON.stringify({ immutable: { [HASHED_JS]: true } }), JSON.stringify({ immutable: { [HASHED_JS]: sha256(half) } })]) {
      if (text === null) await rm(manifest);
      else await writeFile(manifest, text, "utf8");
      const res = new FakeRes();
      await handler(res, `/${HASHED_JS}`);
      expect(res.status, String(text)).toBe(200);
      expect(res.headers["cache-control"], String(text)).toBe(DAY);
    }
  });
});

describe("static-ui: validators", () => {
  it("gives every file a validator made from its content, so two pages of one size and time differ", async () => {
    const handler = createStaticUiHandler(uiDir);
    // A whole second, which every file system keeps exactly.
    const when = new Date(1_700_000_000_000);
    await utimes(join(uiDir, "index.html"), when, when);
    const first = new FakeRes();
    await handler(first, "/");
    expect(first.headers["etag"]).toMatch(/^W\/"[0-9a-f]{32}"$/);

    const info = await stat(join(uiDir, "index.html"));
    await writeFile(join(uiDir, "index.html"), INDEX_HTML.replace("stage", "STAGE"), "utf8");
    await utimes(join(uiDir, "index.html"), when, when);
    const after = await stat(join(uiDir, "index.html"));
    expect(after.size).toBe(info.size);
    expect(after.mtimeMs).toBe(info.mtimeMs);

    const second = new FakeRes();
    await handler(second, "/", { "if-none-match": first.headers["etag"] });
    expect(second.status).toBe(200);
    expect(second.body).toContain("STAGE");
    expect(second.headers["etag"]).not.toBe(first.headers["etag"]);
  });

  it("answers 304 with no body and every header of the 200 when the client already holds the file", async () => {
    await writeFile(join(uiDir, "sw.js"), "self.addEventListener('fetch', () => {});", "utf8");
    await writeFile(join(uiDir, "manifest.json"), '{"name":"Meridian"}', "utf8");
    await mkdir(join(uiDir, "fonts"), { recursive: true });
    await writeFile(join(uiDir, "fonts", "inter.woff2"), "WOF2", "utf8");
    await writeFile(join(uiDir, "meridian-192.png"), "PNG", "utf8");
    const handler = createStaticUiHandler(uiDir);
    for (const path of ["/", "/index.html", "/some/deep/route", "/sw.js", "/manifest.json", "/fonts/inter.woff2", "/meridian-192.png", "/assets/app.js", "/assets/logo.svg"]) {
      const full = new FakeRes();
      await handler(full, path, { "accept-encoding": "br, gzip" });
      expect(full.status, path).toBe(200);
      const held = new FakeRes();
      await handler(held, path, { "accept-encoding": "br, gzip", "if-none-match": full.headers["etag"] });
      expect(held.status, path).toBe(304);
      expect(held.raw.length, path).toBe(0);
      const { "content-length": _length, ...expected } = full.headers;
      expect(held.headers, path).toEqual(expected);
    }
    // The page's own: nothing a 200 carries is lost on the short answer.
    const page = new FakeRes();
    await handler(page, "/");
    const held = new FakeRes();
    await handler(held, "/", { "if-none-match": page.headers["etag"] });
    expect(held.headers).toMatchObject({
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      "content-security-policy": "frame-ancestors 'none'",
      "x-frame-options": "DENY",
      vary: "Accept-Encoding",
    });
  });

  it("matches a validator in any form a client or a proxy may send it, and nothing else", async () => {
    const handler = createStaticUiHandler(uiDir);
    const full = new FakeRes();
    await handler(full, "/");
    const etag = full.headers["etag"]!;
    const strong = etag.replace(/^W\//, "");
    const statusFor = async (value: string | string[]): Promise<number> => {
      const res = new FakeRes();
      await handler(res, "/", { "if-none-match": value });
      return res.status;
    };
    expect(await statusFor(etag)).toBe(304);
    expect(await statusFor(strong)).toBe(304);
    expect(await statusFor("*")).toBe(304);
    expect(await statusFor(`"other", ${etag}`)).toBe(304);
    expect(await statusFor(['"other"', strong])).toBe(304);
    expect(await statusFor('"other"')).toBe(200);
    expect(await statusFor("")).toBe(200);
    expect(await statusFor(strong.slice(1, -1))).toBe(200);
  });

  it("keeps the rules that come before the file: a reserved path and an unsafe path are still 404", async () => {
    const handler = createStaticUiHandler(uiDir);
    const page = new FakeRes();
    await handler(page, "/");
    for (const path of ["/health", "/projects/meridian", "/%2e%2e%2fassets%2fapp.js", "/../assets/app.js", "/assets\\app.js", "/C:/Windows/win.ini", `/${STATIC_RECORD_DIR}/../../index.html`]) {
      const res = new FakeRes();
      await handler(res, path, { "accept-encoding": "br, gzip", "if-none-match": page.headers["etag"] });
      expect(res.status, path).toBe(404);
      expect(res.headers["content-encoding"], path).toBeUndefined();
    }
  });
});

describe("static-ui: traversal rejection", () => {
  const handler = (uiDir: string) => createStaticUiHandler(uiDir);

  it("rejects dotdot segments (percent-encoded)", async () => {
    const res = new FakeRes();
    await handler(uiDir)(res, "/%2e%2e%2fassets%2fapp.js");
    expect(res.status).toBe(404);
  });

  it("rejects dotdot segments (decoded)", async () => {
    const res = new FakeRes();
    await handler(uiDir)(res, "/../assets/app.js");
    expect(res.status).toBe(404);
  });

  it("rejects backslashes", async () => {
    const res = new FakeRes();
    await handler(uiDir)(res, "/assets\\app.js");
    expect(res.status).toBe(404);
  });

  it("rejects absolute (drive-letter) paths", async () => {
    const res = new FakeRes();
    await handler(uiDir)(res, "/C:/Windows/win.ini");
    expect(res.status).toBe(404);
  });

  it("returns JSON 404, not the SPA shell, for rejected paths", async () => {
    const res = new FakeRes();
    await handler(uiDir)(res, "/%2e%2e%2fassets%2fapp.js");
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
  });
});

describe("static-ui: missing directory", () => {
  it("returns 503 JSON for / when the directory is absent", async () => {
    const missing = join(uiDir, "does-not-exist");
    const res = new FakeRes();
    await createStaticUiHandler(missing)(res, "/");
    expect(res.status).toBe(503);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.body)).toEqual({ error: "Meridian UI not built" });
  });

  it("returns 503 for deep routes when the directory is absent", async () => {
    const missing = join(uiDir, "does-not-exist");
    const res = new FakeRes();
    await createStaticUiHandler(missing)(res, "/some/deep/route");
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "Meridian UI not built" });
  });

  it("returns 503 when the directory exists but index.html is missing", async () => {
    const bare = await mkdtemp(join(tmpdir(), "meridian-ui-bare-"));
    try {
      await writeFile(join(bare, "assets.js"), "x", "utf8");
      const res = new FakeRes();
      await createStaticUiHandler(bare)(res, "/");
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body)).toEqual({ error: "Meridian UI not built" });
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  it("isUiServed reflects a servable directory", async () => {
    expect(isUiServed(uiDir)).toBe(true);
    expect(isUiServed(join(uiDir, "nope"))).toBe(false);
  });
});

describe("static-ui: reserved routes are never SPA-fallback", () => {
  it("refuses index.html for reserved Bridge API paths even when a colliding file exists", async () => {
    const handler = createStaticUiHandler(uiDir);
    for (const reserved of ["/health", "/projects", "/models/policy", "/models/catalog", "/models/codex", "/models/inventory", "/models/inventory/refresh", "/models/defaults", "/models/new", "/models/new/seen", "/token-bootstrap", "/accounts", "/accounts/policy", "/profiles", "/usage", "/usage/refresh", "/diagnostics", "/diagnostics/x", "/cli-updates"]) {
      const res = new FakeRes();
      await handler(res, reserved);
      expect(res.status, reserved).toBe(404);
      expect(res.body, reserved).not.toBe(INDEX_HTML);
    }
  });

  it("refuses index.html for proxied prefixes", async () => {
    const handler = createStaticUiHandler(uiDir);
    for (const reserved of ["/projects/meridian", "/pty/3", "/opencode/models", "/dialog/d1", "/external-apps/a"]) {
      const res = new FakeRes();
      await handler(res, reserved);
      expect(res.status, reserved).toBe(404);
      expect(res.body, reserved).not.toBe(INDEX_HTML);
    }
  });
});

describe("static-ui: isBridgeApiPath", () => {
  it("matches exact API routes and their subpaths", () => {
    for (const p of ["/health", "/projects", "/accounts", "/accounts/policy", "/token-bootstrap", "/models/policy", "/models/catalog", "/models/inventory", "/models/inventory/refresh", "/models/defaults", "/profiles", "/usage", "/usage/refresh"]) {
      expect(isBridgeApiPath(p), p).toBe(true);
    }
    for (const p of ["/", "/stage", "/assets/app.js", "/projectsx", "/chat", "/session/new", "/turns"]) {
      expect(isBridgeApiPath(p), p).toBe(false);
    }
  });
});

describe("static-ui: resolveUiDir", () => {
  it("prefers the MERIDIAN_UI_DIR env override", () => {
    vi.stubEnv(MERIDIAN_UI_DIR_ENV, "C:\\custom\\ui\\dist");
    expect(resolveUiDir()).toBe("C:\\custom\\ui\\dist");
  });

  it("defaults to <repo>/apps/ui/dist resolved from the module location", () => {
    vi.stubEnv(MERIDIAN_UI_DIR_ENV, "");
    const dir = resolveUiDir();
    assert.ok(dir.endsWith(join("apps", "ui", "dist")), dir);
  });
});
