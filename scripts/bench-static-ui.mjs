// Counts what a browser downloads to load the app's own files (the page, its script and stylesheet, the
// fonts the stylesheet names, the service worker and the manifest) from a built Bridge and a built UI.
// It starts nothing and touches no running Meridian: it calls the Bridge's static-file handler directly.
//
//   pnpm --filter @meridian/bridge build
//   pnpm --filter @meridian/ui build
//   node scripts/bench-static-ui.mjs
//
// Options (all optional):
//   --bridge DIR   a built Bridge folder (has dist/static-ui.js); repeat it to compare builds
//   --ui DIR       a built UI folder (default apps/ui/dist)
//   --kbps N       the link the download times are worked out for (default 1500, a slow phone link)
//
// Reported per build and per `Accept-Encoding` (brotli over https, gzip over plain loopback http, none):
// bytes and full downloads for a first visit, for a visit the same day, and for a visit after the files'
// freshness has run out, following the browser's rules: a file still fresh is not asked for, a file with a
// validator is asked about and costs no body when unchanged, a file with neither is downloaded again.
// Bytes and counts do not move with machine load. The last column is the handler's own time for the
// script, the median of 30 answers, to show what hashing and compression cost the computer serving it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const values = (name) => process.argv.flatMap((arg, i) => (arg === name && process.argv[i + 1] ? [process.argv[i + 1]] : []));
const bridges = values("--bridge").length ? values("--bridge") : [join(repoRoot, "apps", "bridge")];
const uiDir = resolve(values("--ui")[0] ?? join(repoRoot, "apps", "ui", "dist"));
const kbps = Number(values("--kbps")[0] ?? 1500);

if (!existsSync(join(uiDir, "index.html"))) {
  throw new Error(`${uiDir} has no index.html; run \`pnpm --filter @meridian/ui build\` first.`);
}

/** The files one page load asks for: the page, what it names under assets/, the fonts its stylesheet names, the worker and the manifest. */
function pageFiles() {
  const html = readFileSync(join(uiDir, "index.html"), "utf8");
  const named = [...html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+)"/g)].map((match) => match[1]);
  const fonts = named
    .filter((file) => file.endsWith(".css"))
    .flatMap((file) => [...readFileSync(join(uiDir, file), "utf8").matchAll(/url\(\.?\/?([^)"']+\.woff2)\)/g)].map((match) => `assets/${match[1]}`));
  return ["", ...new Set([...named, ...fonts]), "sw.js", "manifest.json"].filter((file) => file === "" || existsSync(join(uiDir, file)));
}

async function ask(handler, file, headers) {
  const answer = { status: 0, headers: {}, bytes: 0 };
  const res = {
    writeHead(status, given = {}) {
      answer.status = status;
      for (const [name, value] of Object.entries(given)) answer.headers[name.toLowerCase()] = value;
    },
    write(chunk) {
      answer.bytes += chunk.length;
    },
    end(chunk) {
      if (chunk) answer.bytes += chunk.length;
    },
  };
  await handler(res, `/${file}`, headers);
  return answer;
}

const freshFor = (cacheControl) => Number(/max-age=(\d+)/.exec(cacheControl ?? "")?.[1] ?? 0);

async function measure(bridgeDir, acceptEncoding) {
  const { createStaticUiHandler } = await import(pathToFileURL(join(resolve(bridgeDir), "dist", "static-ui.js")).href);
  const handler = createStaticUiHandler(uiDir);
  const headers = acceptEncoding ? { "accept-encoding": acceptEncoding } : {};
  const visits = { first: { bytes: 0, downloads: 0 }, sameDay: { bytes: 0, downloads: 0 }, expired: { bytes: 0, downloads: 0 } };
  let immutable = 0;
  for (const file of pageFiles()) {
    const first = await ask(handler, file, headers);
    visits.first.bytes += first.bytes;
    visits.first.downloads += 1;
    const cacheControl = first.headers["cache-control"] ?? "";
    if (cacheControl.includes("immutable")) immutable += 1;
    const again = first.headers.etag
      ? await ask(handler, file, { ...headers, "if-none-match": first.headers.etag })
      : first;
    const cost = (visit) => {
      visit.bytes += again.bytes;
      if (again.status === 200) visit.downloads += 1;
    };
    // The same day: only what the server said to ask about every time.
    if (freshFor(cacheControl) === 0) cost(visits.sameDay);
    // More than a day later: everything but the files kept for longer than that.
    if (freshFor(cacheControl) <= 86400) cost(visits.expired);
  }
  const script = pageFiles().find((file) => file.endsWith(".js") && file.startsWith("assets/"));
  const times = [];
  for (let i = 0; script && i < 30; i++) {
    const started = performance.now();
    await ask(handler, script, headers);
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return { visits, immutable, scriptMs: times[Math.floor(times.length / 2)] ?? 0 };
}

const kb = (bytes) => `${(bytes / 1024).toFixed(0)} KB`;
const seconds = (bytes) => `${((bytes * 8) / (kbps * 1000)).toFixed(1)} s`;
console.log(`UI ${uiDir}: ${pageFiles().length} files in a page load; download times are for ${kbps} kbit/s and leave out round trips`);
for (const bridge of bridges) {
  console.log(`\nBridge ${resolve(bridge)}`);
  console.log(`accepts  | ${"first visit".padEnd(26)} | ${"same day".padEnd(26)} | ${"files over a day old".padEnd(26)} | kept for a year | handler, script`);
  for (const [label, accept] of [["brotli", "gzip, deflate, br, zstd"], ["gzip", "gzip, deflate"], ["none", ""]]) {
    const { visits, immutable, scriptMs } = await measure(bridge, accept);
    const cell = (visit) => `${kb(visit.bytes)}, ${visit.downloads} files, ${seconds(visit.bytes)}`.padEnd(26);
    console.log(`${label.padEnd(8)} | ${cell(visits.first)} | ${cell(visits.sameDay)} | ${cell(visits.expired)} | ${String(immutable).padEnd(15)} | ${scriptMs.toFixed(1)} ms`);
  }
}
