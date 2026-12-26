import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MERIDIAN_UI_DIR_ENV,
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

  get body(): string {
    return Buffer.concat(this.chunks).toString("utf8");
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
    for (const path of ["/", "/index.html", "/assets/page.html", "/some/deep/route", "/assets/missing.js"]) {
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
    await handler(res, "/assets/missing.js");
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX_HTML);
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
