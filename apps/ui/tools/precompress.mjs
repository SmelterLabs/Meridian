// The last step of the UI build (called from vite.config.ts once every file is on disk). It leaves a
// record in `<dist>/.meridian-static/` that the Bridge reads when it serves the UI
// (apps/bridge/src/static-ui.ts):
//
//   <sha256 of a file>.br / .gz   that file compressed at the highest setting, named by the content
//                                 it was made from, so a copy can never be paired with other content
//   manifest.json                 { "immutable": { "assets/<name>": "<sha256>" } }: the files the
//                                 bundler named by a hash of their content, with the content each had
//
// Brotli at its highest setting takes several seconds for the app's script, which is why it is done
// here once and not on each request. Every file is written under a temporary name and renamed, and
// the manifest is written last, so the Bridge never reads a half-written copy and never treats a
// file as final before the build has finished.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export const STATIC_RECORD_DIR = ".meridian-static";

/** Text formats worth compressing; fonts and images already are. Keep in step with the Bridge's list. */
const COMPRESSIBLE_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg"]);
/** Below this a compressed copy saves less than its own headers cost. */
const MIN_COMPRESS_BYTES = 1024;
/** `assets/<name>-<8 character hash>.<ext>`: the bundler's content-hashed names. Keep in step with the Bridge's rule. */
const HASHED_ASSET = /^assets\/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;

function writeWhole(file, content) {
  const partial = `${file}.${process.pid}.partial`;
  writeFileSync(partial, content);
  renameSync(partial, file);
}

function filesUnder(root, folder = "") {
  const found = [];
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const relative = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (relative !== STATIC_RECORD_DIR) found.push(...filesUnder(root, relative));
    } else if (entry.isFile()) {
      found.push(relative);
    }
  }
  return found;
}

/**
 * @param {string} distDir the finished build
 * @param {Iterable<string>} bundledFiles paths, relative to `distDir` with forward slashes, that the
 *   bundler itself wrote. Only these can be listed as immutable: a file copied in from `public/`
 *   keeps the name it was given, whatever that name looks like.
 * @returns {{ compressed: number, immutable: number, sourceBytes: number, brotliBytes: number, gzipBytes: number }}
 */
export function precompressDist(distDir, bundledFiles) {
  const recordDir = join(distDir, STATIC_RECORD_DIR);
  rmSync(recordDir, { recursive: true, force: true });
  mkdirSync(recordDir, { recursive: true });

  const bundled = new Set(bundledFiles);
  const immutable = {};
  const totals = { compressed: 0, immutable: 0, sourceBytes: 0, brotliBytes: 0, gzipBytes: 0 };

  for (const relative of filesUnder(distDir)) {
    const source = readFileSync(join(distDir, relative));
    const sha = createHash("sha256").update(source).digest("hex");
    if (bundled.has(relative) && HASHED_ASSET.test(relative)) {
      immutable[relative] = sha;
      totals.immutable += 1;
    }
    if (!COMPRESSIBLE_EXTENSIONS.has(extname(relative).toLowerCase()) || source.length < MIN_COMPRESS_BYTES) continue;
    const brotli = brotliCompressSync(source, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    });
    const gzip = gzipSync(source, { level: 9 });
    if (brotli.length < source.length) writeWhole(join(recordDir, `${sha}.br`), brotli);
    if (gzip.length < source.length) writeWhole(join(recordDir, `${sha}.gz`), gzip);
    totals.compressed += 1;
    totals.sourceBytes += source.length;
    totals.brotliBytes += brotli.length;
    totals.gzipBytes += gzip.length;
  }

  // Last: until this exists, no file of the build is treated as final.
  writeWhole(join(recordDir, "manifest.json"), `${JSON.stringify({ version: 1, immutable }, null, 2)}\n`);
  return totals;
}
