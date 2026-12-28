import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";

import { STATIC_RECORD_DIR, precompressDist } from "./precompress.mjs";

const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const text = (seed) => Buffer.from(Array.from({ length: 200 }, (_, line) => `const ${seed}_${line} = "${seed}";`).join("\n"));

let dist;

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), "meridian-precompress-"));
  mkdirSync(join(dist, "assets"));
  writeFileSync(join(dist, "index.html"), "<!doctype html>");
  writeFileSync(join(dist, "sw.js"), text("worker"));
  writeFileSync(join(dist, "assets", "index-Dw9ppxKU.js"), text("app"));
  writeFileSync(join(dist, "assets", "inter-Dx4kXJAl.woff2"), text("font"));
  writeFileSync(join(dist, "assets", "icon-material.png"), text("public"));
});

afterEach(() => {
  rmSync(dist, { recursive: true, force: true });
});

it("leaves a brotli and a gzip copy of each text file, named by the content it was made from", () => {
  const made = precompressDist(dist, ["index.html", "assets/index-Dw9ppxKU.js", "assets/inter-Dx4kXJAl.woff2"]);
  const record = join(dist, STATIC_RECORD_DIR);
  for (const file of ["sw.js", "assets/index-Dw9ppxKU.js"]) {
    const source = readFileSync(join(dist, file));
    expect(brotliDecompressSync(readFileSync(join(record, `${sha256(source)}.br`))).equals(source), file).toBe(true);
    expect(gunzipSync(readFileSync(join(record, `${sha256(source)}.gz`))).equals(source), file).toBe(true);
  }
  // Two text files, two copies each, and the manifest: nothing for the small page, the font or the image,
  // and no file left under a temporary name.
  expect(readdirSync(record).sort()).toEqual(
    [
      `${sha256(text("worker"))}.br`,
      `${sha256(text("worker"))}.gz`,
      `${sha256(text("app"))}.br`,
      `${sha256(text("app"))}.gz`,
      "manifest.json",
    ].sort(),
  );
  expect(made).toMatchObject({ compressed: 2, immutable: 2 });
});

it("lists as immutable only the bundler's own content-hashed files, with their content", () => {
  precompressDist(dist, ["index.html", "assets/index-Dw9ppxKU.js", "assets/inter-Dx4kXJAl.woff2", "assets/missing-Dw9ppxKU.js"]);
  const manifest = JSON.parse(readFileSync(join(dist, STATIC_RECORD_DIR, "manifest.json"), "utf8"));
  // Not the page, not the worker, and not the file from public/ whose name only looks hashed.
  expect(manifest).toEqual({
    version: 1,
    immutable: {
      "assets/index-Dw9ppxKU.js": sha256(text("app")),
      "assets/inter-Dx4kXJAl.woff2": sha256(text("font")),
    },
  });
});

it("replaces the record of an earlier build and never compresses its own copies", () => {
  precompressDist(dist, ["assets/index-Dw9ppxKU.js"]);
  writeFileSync(join(dist, "assets", "index-Dw9ppxKU.js"), text("next"));
  precompressDist(dist, ["assets/index-Dw9ppxKU.js"]);
  const names = readdirSync(join(dist, STATIC_RECORD_DIR));
  expect(names).toHaveLength(5);
  expect(names).toContain(`${sha256(text("next"))}.br`);
  expect(names).not.toContain(`${sha256(text("app"))}.br`);
});
