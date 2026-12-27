// Measures opening a reviewed task with the Details panel showing: the time until the Review section shows
// its findings, and what the page downloads to get there, in a headless browser. Two ways to serve the page:
//
// - a real Bridge (`--bridge`), started for the run on a free port with its own data, home and task folders,
//   no Runtime, one invented project with two real Git task copies, and an invented review history file of
//   the asked size. The browser reaches it the way a phone does: by a name that is not this computer's.
// - without `--bridge`, a stand-in Bridge that answers from the review-UI fixtures. It can also do what a
//   real one cannot be asked to: lose a connection halfway, ignore the short form, keep a review running.
//
// Nothing here touches a running Meridian: every request to another address is blocked.
//
//   pnpm build
//   node scripts/bench-review-open.mjs --bridge apps/bridge --shape p90 --net slow
//   node scripts/bench-review-open.mjs --shape p90 --net slow --transcript 1 --drop 1
//
// Options (all optional):
//   --bridge DIR      a built Bridge folder (has dist/index.js). It serves its own tree's apps/ui/dist unless
//                     --dist is given; run once per tree to compare two builds
//   --dist DIR        a built UI folder (default apps/ui/dist); run once per build to compare two builds
//   --shape NAME      median (2 runs, 32 messages, 166 KB), p90 (4, 88, 526 KB) or largest (5, 423, 4460 KB)
//   --net NAME        none, fast (10 Mbit/s, 40 ms) or slow (1.6 Mbit/s, 150 ms)
//   --cpu N           CPU slowdown (default 1; 6 is an old device)
//   --phone 1         a 384x832 touch screen
//   --transcript 1    also open the newest run's transcript and time it
//   --drop N          with --transcript: the first N reads for a transcript lose their connection halfway
//                     (1 or 2: the page asks for the transcript again; 3: it falls back to the whole history;
//                     4: that read is lost as well, so the page says so and Try again is pressed)
//   --running 1       the newest run is still running, and five more messages arrive after the panel opens
//   --switch 1        open the task, another task, and the task again within 100 ms
//   --full-server 1   the server ignores a request for the short form, as an older Bridge does
//   --runs N          page loads; medians are over the runs (default 3)
//   --shots DIR       save a picture of the section, and of the transcript loading and loaded, from the last run
//   --serve PORT      measure nothing: keep the stand-in Bridge up on PORT (see --host) to open by hand
//   --host ADDRESS    the address --serve listens on (default 127.0.0.1)
//
// --drop, --running, --full-server and --serve are the stand-in's; they cannot be combined with --bridge.
//
// One JSON line is printed. `reviewKb` and the request counts are what the server was asked for and
// answered with up to 1.5 s after the section showed, so they move little with machine load; `receivedKb` is
// how much of that had reached the page by then (on a slow link, less), and the times move. `shown` is a
// hash of what the section and the opened transcript read, so two builds can be compared for showing the
// same thing.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { Cdp } from "../apps/ui/tools/rendererCpu/cdp.mjs";
import { answerRequest, FIXTURE_STORAGE, PHONE_TAB } from "./review-ui-fixtures.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { dist: join(REPO, "apps", "ui", "dist"), shape: "p90", net: "none", cpu: 1, phone: 0, transcript: 0, drop: 0, running: 0, switch: 0, "full-server": 0, runs: 3, shots: "", serve: 0, host: "127.0.0.1", bridge: "" };
const distGiven = process.argv.includes("--dist");
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  opts[name] = typeof opts[name] === "number" ? Number(value) : name === "dist" || name === "shots" || name === "bridge" ? resolve(value) : value;
}
const SHAPES = { median: [2, 32, 166], p90: [4, 88, 526], largest: [5, 423, 4460] };
const NETS = {
  fast: { downloadThroughput: 10e6 / 8, uploadThroughput: 2e6 / 8, latency: 40 },
  slow: { downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8, latency: 150 },
};
if (!SHAPES[opts.shape] || (opts.net !== "none" && !NETS[opts.net]) || ((!opts.bridge || distGiven) && !existsSync(join(opts.dist, "index.html")))) {
  console.error(`unknown --shape or --net, or ${opts.dist} has no index.html: build the UI first`);
  process.exit(2);
}
if (opts.bridge && (!existsSync(join(opts.bridge, "dist", "index.js")) || opts.drop || opts.running || opts["full-server"] || opts.serve)) {
  console.error(`${opts.bridge} has no dist/index.js (build the Bridge first), or --bridge was combined with --drop, --running, --full-server or --serve`);
  process.exit(2);
}
// The short form of a snapshot, as the Bridge makes it. A tree from before it existed has no such file.
const lazy = await import(pathToFileURL(join(REPO, "shared", "review-transcript.js")).href).catch(() => null);

const PROJECT = "orchard";
const REVIEWED = opts.bridge ? "t-reviewed" : "task-cart-api";
const OTHER = opts.bridge ? "t-other" : "task-summary";
// Not a loopback name: on one, a page off port 8740 would ask the Bridge of a running Meridian.
const HOST = "meridian.test";
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const round1 = (n) => Math.round(n * 10) / 10;

// ---- an invented review history ------------------------------------------------------------------------
let seed = 4242;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const WORDS = "cart total shipping panel summary invoice parcel voucher basket checkout receipt refund stock label region tax estimate coupon order tracking address balance price format".split(" ");
const words = (n) => Array.from({ length: n }, () => WORDS[(rnd() * WORDS.length) | 0]).join(" ");
function toolText(chars) {
  const lines = ["$ pnpm test src/checkout"];
  for (let size = 0; size < chars;) {
    const line = ` PASS  src/${words(1)}/${words(1)}.test.ts > ${words(6)} (${(rnd() * 900) | 0} ms)`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n").slice(0, chars);
}
/** Mostly tool output, as real reviewer transcripts are: one reply, four tool rows, and a closing reply. */
function runMessages(run, count, bytes) {
  const toolRows = Math.max(1, Math.round(count * 0.8));
  const each = Math.max(200, Math.floor((bytes - count * 220) / toolRows));
  const out = [];
  for (let i = 0; i < count; i++) {
    const reply = i % 5 === 0 || i === count - 1;
    out.push(reply
      ? { id: `rv-${run}-${i}`, role: "assistant", model: "codex:model-r", text: `${words(14)}. See \`src/checkout/${words(1)}.ts\`.` }
      : { id: `rv-${run}-${i}`, role: "tool", title: `${i % 2 ? "Bash: pnpm test src/" : "Read: /work/orchard/src/"}${words(1)}`, text: toolText(each), status: "completed", durationMs: (rnd() * 20000) | 0 });
  }
  return out;
}
const [RUNS, MESSAGES, KB] = SHAPES[opts.shape];
const FOLLOW_UP = [
  { id: "rv-ask-1", role: "user", text: "Is the rounding finding still there if the discount is applied per line?" },
  { id: "rv-answer-1", role: "assistant", model: "codex:model-r", text: "Yes. Per-line rounding still differs from rounding the order once; the test in `cart/totals.test.ts` shows a cent of drift with three discounted lines." },
];
let history = null;
function scaledHistory(snapshot) {
  if (history) return history;
  const per = Math.max(1, Math.round(MESSAGES / RUNS));
  history = Array.from({ length: RUNS }, (_, i) => {
    const base = snapshot.history[i] ?? snapshot.history.at(-1);
    const messages = runMessages(i, per, (KB * 1024) / RUNS);
    const run = { ...base, id: i === 0 ? base.id : `${base.id}-h${i}`, round: RUNS - i, messages: i === 0 && !opts.running ? [...messages, ...FOLLOW_UP] : messages };
    return i === 0 && opts.running ? { ...run, status: "running", verdict: null, summary: "", findings: [], finishedAt: null } : run;
  });
  return history;
}
function reviewSnapshot(snapshot, short) {
  if (!snapshot?.latest) return snapshot;
  const runs = scaledHistory(snapshot);
  const full = { ...snapshot, latest: runs[0], history: runs };
  return short && lazy && !opts["full-server"] ? lazy.lazyTranscriptSnapshot(full) : full;
}

// ---- a real Bridge on invented data (--bridge) ---------------------------------------------------------
const TOKEN = "bench-token-not-a-secret";
/** The Bridge's own file name for a task's review history. */
function reviewFileName(key) {
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
  const safe = key.replace(/\u0000/g, "__").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 64) || "task";
  return `${safe}-${hash}.json`;
}
/** A review history of the asked shape for a task whose copy is on `head`: the newest round asks for changes. */
function storedHistory(head) {
  const per = Math.max(1, Math.round(MESSAGES / RUNS));
  const at = (minutes) => new Date(Date.UTC(2026, 0, 15, 12) - minutes * 60_000).toISOString();
  return Array.from({ length: RUNS }, (_, i) => ({
    id: `bench-review-${RUNS - i}`, revision: 1, round: RUNS - i, commitSha: i === 0 ? head : String(i).repeat(40), diffHash: String(i).repeat(64),
    model: "codex:model-r", authorModel: "claude:model-a", status: "completed", verdict: i === 0 ? "changes_requested" : "approve",
    summary: i === 0 ? "The cart total is rounded before the discount is applied." : "The change does what the task asked.",
    findings: i === 0 ? [0, 1, 2].map((k) => ({ severity: k === 0 ? "blocker" : "warning", file: `api/cart/module${k}.ts`, line: 10 + k, title: `Finding ${k}: the total is rounded before the discount is applied`, detail: "The rounding happens per line and again on the order. Round once, on the order." })) : [],
    effort: "standard", lane: "standard", screenshots: [], messages: i === 0 ? [...runMessages(i, per, (KB * 1024) / RUNS), ...FOLLOW_UP] : runMessages(i, per, (KB * 1024) / RUNS),
    startedAt: at(60 * (i + 1)), finishedAt: at(60 * (i + 1) - 4),
  }));
}
function freePort() {
  return new Promise((ok, fail) => {
    const tryNext = (left) => {
      const port = 18800 + ((Math.random() * 1000) | 0);
      const probe = net.createServer();
      probe.once("error", () => (left ? tryNext(left - 1) : fail(new Error("no free port"))));
      probe.listen(port, "127.0.0.1", () => probe.close(() => ok(port)));
    };
    tryNext(20);
  });
}
/** Builds the invented data in `dir` and starts the Bridge on it. Returns its port and a stop function. */
async function startBridge(dir) {
  const [data, home, appdata, tasks, project] = [join(dir, "data"), join(dir, "home"), join(dir, "appdata"), join(dir, "tasks"), join(dir, "projects", PROJECT)];
  for (const folder of [join(data, "task-reviews"), join(home, ".meridian"), appdata, join(tasks, PROJECT), project, join(dir, "no-hooks")]) mkdirSync(folder, { recursive: true });
  // Git run by a hook hands its own repository to its children: these commands are for the invented one only.
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  // One date for every commit, so each run makes the same commits and two builds are shown the same ids.
  const commitEnv = { ...gitEnv, GIT_AUTHOR_DATE: "2026-01-15T09:00:00Z", GIT_COMMITTER_DATE: "2026-01-15T09:00:00Z" };
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(dir, "no-hooks")}`, ...args], { cwd, env: commitEnv, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  git(project, "init", "-q", "-b", "main");
  writeFileSync(join(project, "README.md"), "# Orchard\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "Start");
  const index = { [PROJECT]: { provider: "claude", model: "claude:model-a", sessionId: "bench-main", messageCount: 0, updatedAt: "2026-01-15T11:00:00.000Z" } };
  let head = "";
  for (const [id, title] of [[REVIEWED, "Reviewed task"], [OTHER, "Other task"]]) {
    const folder = join(tasks, PROJECT, id);
    git(project, "worktree", "add", "-q", "-b", `task/${id}`, folder);
    writeFileSync(join(folder, `${id}.txt`), `${title}\n`);
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", title);
    const sha = git(folder, "rev-parse", "HEAD");
    if (id === REVIEWED) head = sha;
    index[`${PROJECT}\u0000${id}`] = {
      provider: "claude", model: "claude:model-a", sessionId: `bench-${id}`, messageCount: 0, lastAssistantMessageId: null, project: PROJECT, session: id, kind: "task",
      title, createdAt: "2026-01-15T09:00:00.000Z", updatedAt: "2026-01-15T10:00:00.000Z", lastTurnAt: "2026-01-15T10:00:00.000Z",
      root: project, folder, branch: `task/${id}`, base: "main", lastCommitModel: "claude:model-a", lastCommitSha: sha, commits: 1,
    };
  }
  writeFileSync(join(home, ".meridian", "projects.json"), JSON.stringify([{ key: PROJECT, name: "Orchard", folder: project, created_at: "2026-01-01T00:00:00.000Z", last_active_at: "2026-01-15T10:00:00.000Z", permanent: true, order: 0, layout: "", hidden: false }]));
  writeFileSync(join(data, "project-chat.json"), JSON.stringify(index));
  writeFileSync(join(data, "daemon-token"), TOKEN);
  writeFileSync(join(data, "task-reviews", reviewFileName(`${PROJECT}\u0000${REVIEWED}`)), JSON.stringify(storedHistory(head)));
  const port = await freePort();
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: opts.bridge, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...gitEnv, MERIDIAN_BRIDGE_PORT: String(port), MERIDIAN_APP_DATA: data, MERIDIAN_TASK_HOME: tasks, USERPROFILE: home, HOME: home, APPDATA: appdata, LOCALAPPDATA: appdata,
      // No Runtime: nothing is proxied anywhere. The page comes in by a name of its own, as through a served address.
      MERIDIAN_TERMHOST_ORIGIN: "http://127.0.0.1:9", MERIDIAN_BRIDGE_SERVED_ORIGIN: `http://${HOST}:${port}`, ...(distGiven ? { MERIDIAN_UI_DIR: opts.dist } : {}),
    },
  });
  let log = "";
  await new Promise((ok, fail) => {
    const onData = (chunk) => { log = (log + chunk).slice(-4000); if (log.includes("[bridge] listening")) ok(); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => fail(new Error(`The Bridge exited ${code}.\n${log}`)));
    setTimeout(() => fail(new Error(`The Bridge did not start.\n${log}`)), 120_000).unref();
  });
  if (!/ui served from/.test(log)) throw new Error(`The Bridge has no built UI to serve.\n${log}`);
  return { port, stop: () => child.kill() };
}
/** How many bytes the Bridge answers each of `urls` with (a stream: its first line), asked for once each. */
const answerSizes = new Map();
async function answeredBytes(urls, port) {
  let total = 0;
  for (const url of urls) {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    if (!answerSizes.has(path)) {
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: controller.signal });
      let size = 0;
      if (path.includes("/review/stream")) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const end = value.indexOf(10);
          if (end >= 0) { size += end + 1; break; }
          size += value.length;
        }
        controller.abort();
      } else size = (await response.arrayBuffer()).byteLength;
      answerSizes.set(path, size);
    }
    total += answerSizes.get(path);
  }
  return total;
}

// Terminal sockets go nowhere, and each page starts from saved settings: the fixtures', or ones for the invented project.
const STORAGE = opts.bridge
  ? { "meridian.daemon.token": TOKEN, "meridian.theme": "celestial", "meridian.selectedTask": JSON.stringify({ projectKey: PROJECT, sessionId: OTHER }), "meridian.taskDetailsOpen": "1", "meridian.projectChat.detailsWidth": "480" }
  : FIXTURE_STORAGE;
const INIT = `(() => {
  class Inert extends EventTarget { constructor(url) { super(); this.url = String(url); this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob"; this.protocol = ""; this.extensions = ""; } send() {} close() { this.readyState = 3; } }
  window.WebSocket = function (url) { return new Inert(url); };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.__errors = [];
  window.addEventListener("error", (event) => window.__errors.push(String(event.message)));
  window.addEventListener("unhandledrejection", (event) => window.__errors.push(String(event.reason)));
  try { if (!sessionStorage.getItem("bench")) { localStorage.clear(); for (const [k, v] of Object.entries(${JSON.stringify(STORAGE)})) localStorage.setItem(k, v); sessionStorage.setItem("bench", "1"); } } catch {}
})();`;

// ---- the stand-in Bridge -------------------------------------------------------------------------------
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const files = new Map();
const sent = { bytes: 0, snapshots: 0, streams: 0, transcripts: 0, short: 0 };
const reviewStreams = new Set();
let dropsLeft = 0;
/** Sends half of `text` and cuts the connection. */
function dropHalfway(res, text) {
  dropsLeft--;
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.write(text.slice(0, text.length >> 1));
  setTimeout(() => res.destroy(), 50);
}
function staticFile(path, req, res) {
  const file = join(opts.dist, path === "/" ? "index.html" : path);
  if (!file.startsWith(opts.dist) || !existsSync(file) || !statSync(file).isFile()) return false;
  if (!files.has(file)) {
    // Opened by hand there is no harness to set the page up, so the page does it itself.
    const raw = opts.serve && file.endsWith("index.html") ? Buffer.from(readFileSync(file, "utf8").replace("<head>", `<head><script>${INIT}</script>`)) : readFileSync(file);
    files.set(file, { raw, gz: /\.(js|css|html|json|svg)$/.test(file) ? gzipSync(raw) : null });
  }
  const entry = files.get(file);
  const gz = entry.gz && /gzip/.test(req.headers["accept-encoding"] || "");
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Cache-Control": "no-store", ...(gz ? { "Content-Encoding": "gzip" } : {}) });
  res.end(gz ? entry.gz : entry.raw);
  return true;
}
/** A stream is held open after its lines, as the Bridge holds it, with the Bridge's keep-alive. */
function holdOpen(res, body, set) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
  res.write(body);
  const beat = setInterval(() => res.write("\n"), 5000);
  set?.add(res);
  res.on("close", () => { clearInterval(beat); set?.delete(res); });
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const path = url.pathname.replace(/^\/chat(?=\/)/, "");
  if (path.endsWith("/sw.js")) { res.writeHead(404); return res.end(); }
  if (req.method === "GET" && staticFile(path, req, res)) return;
  let body = "";
  for await (const chunk of req) body += chunk;
  const json = (status, value) => {
    const text = JSON.stringify(value);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(text);
    return text.length;
  };
  const reviewed = url.searchParams.get("project") === PROJECT && url.searchParams.get("session") === REVIEWED;
  const short = url.searchParams.get("transcript") === "lazy";
  if (short && reviewed) sent.short++;
  if (req.method === "GET" && path === "/project-chat/review/transcript" && reviewed) {
    const run = history?.find((item) => item.id === url.searchParams.get("review"));
    if (!run) return void json(404, { error: "Unknown review." });
    sent.transcripts++;
    const text = JSON.stringify({ reviewId: run.id, messages: run.messages });
    sent.bytes += text.length;
    if (dropsLeft > 0) return void dropHalfway(res, text);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return void res.end(text);
  }
  // The fixtures are asked for the whole history: it is scaled up here, and then cut as the page asked.
  const whole = new URL(url);
  whole.searchParams.delete("transcript");
  const answer = answerRequest(req.method, whole, body);
  if (!answer) return void json(404, { error: "Not in the fixtures." });
  if (req.method === "GET" && path === "/project-chat/review" && reviewed) {
    sent.snapshots++;
    // The whole history read once a transcript is being opened is the page's fallback for it.
    if (!short && dropsLeft > 0 && sent.transcripts > 0) return void dropHalfway(res, JSON.stringify(reviewSnapshot(answer.body, short)));
    sent.bytes += json(200, reviewSnapshot(answer.body, short));
    return;
  }
  if (req.method === "GET" && path === "/project-chat/review/stream" && reviewed) {
    const first = JSON.parse(String(answer.body).split("\n")[0]);
    const line = JSON.stringify({ ...first, snapshot: reviewSnapshot(first.snapshot, short) }) + "\n";
    sent.streams++;
    sent.bytes += line.length;
    return holdOpen(res, line, reviewStreams);
  }
  if (req.method === "GET" && (path === "/project-chat/stream" || path === "/project-chat/review/stream")) return holdOpen(res, String(answer.body));
  if (Buffer.isBuffer(answer.body) || typeof answer.body === "string") {
    res.writeHead(answer.status ?? 200, { "Content-Type": answer.contentType || "application/json; charset=utf-8", "Cache-Control": "no-store" });
    return void res.end(answer.body);
  }
  json(answer.status ?? 200, answer.body);
});
if (opts.serve) {
  await new Promise((ok) => server.listen(opts.serve, opts.host, ok));
  console.log(`The stand-in Bridge is on port ${opts.serve} of ${opts.host}. Open it by a name that is not loopback (on one, the page asks port 8740 instead). Ctrl+C stops it.`);
  await new Promise(() => {});
}
const scratch = opts.bridge ? mkdtempSync(join(tmpdir(), "meridian-bench-bridge-")) : "";
const bridge = opts.bridge ? await startBridge(scratch).catch((error) => { rmSync(scratch, { recursive: true, force: true }); console.error(String(error?.message ?? error)); process.exit(1); }) : null;
if (!bridge) await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const ORIGIN = `http://${HOST}:${bridge ? bridge.port : server.address().port}`;

// ---- the browser ---------------------------------------------------------------------------------------
function findBrowser() {
  const named = process.env.MERIDIAN_REVIEW_BROWSER;
  if (named) return existsSync(named) ? named : null;
  const env = process.env;
  const candidates = process.platform === "win32"
    ? [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean).flatMap((root) => [
      join(root, "Google", "Chrome", "Application", "chrome.exe"),
      join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    ])
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  return candidates.find((path) => existsSync(path)) ?? null;
}
const executable = findBrowser();
if (!executable) {
  console.error("No Chrome or Edge found; name one in MERIDIAN_REVIEW_BROWSER.");
  process.exit(2);
}
const [width, height] = opts.phone ? [384, 832] : [1440, 900];
const profile = mkdtempSync(join(tmpdir(), "meridian-bench-review-"));
const browser = spawn(executable, [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
  `--host-resolver-rules=MAP ${HOST} 127.0.0.1`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
  "--disable-background-networking", "--disable-component-update", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
  "--hide-scrollbars", "--mute-audio", "about:blank",
], { stdio: "ignore", windowsHide: true });
function stop() {
  browser.kill();
  bridge?.stop();
  server.close();
  server.closeAllConnections();
  for (let attempt = 0; attempt < 10; attempt++) {
    try { rmSync(profile, { recursive: true, force: true }); if (scratch) rmSync(scratch, { recursive: true, force: true }); return; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); }
  }
}
async function debugPort() {
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300; i++) {
    if (existsSync(portFile) && readFileSync(portFile, "utf8").trim().split("\n").length >= 2) return Number(readFileSync(portFile, "utf8").trim().split("\n")[0]);
    await sleep(100);
  }
  throw new Error("The browser did not open its DevTools port.");
}

const HASH = `((text) => { let h = 5381; for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0; return text.length + ":" + h.toString(16); })`;
/** Resolves with the milliseconds since `window.__t0` once `condition` holds and two frames have been drawn. */
const WHEN = (condition, seconds) => `new Promise((done, fail) => {
  const timer = setTimeout(() => fail(new Error("not shown in ${seconds} s: ${condition.replace(/"/g, "'")}")), ${seconds * 1000});
  const check = () => { if (${condition}) { clearTimeout(timer); requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now() - window.__t0))); } else requestAnimationFrame(check); };
  check();
})`;
// A row is found by the title the sidebar shows for it.
const TITLES = opts.bridge ? { [REVIEWED]: "Reviewed task", [OTHER]: "Other task" } : { [REVIEWED]: "Checkout: Cart API", [OTHER]: "Checkout: Order summary panel" };
const ROW = (id) => `[...document.querySelectorAll(".project-chat-session")].find((el) => el.querySelector(".project-chat-session-title")?.textContent?.trim() === ${JSON.stringify(TITLES[id])})`;

async function onePage(port, last) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  const evaluate = async (expression, timeoutMs = 200_000) => {
    const out = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, { timeoutMs });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text);
    return out.result.value;
  };
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  // What the page has received of the review routes' answers, as the browser counts it.
  const reviewRequests = new Set();
  const asked = [];
  let received = 0;
  cdp.on("Network.requestWillBeSent", (event) => {
    if (!/\/project-chat\/review(?:\/stream|\/transcript)?\?/.test(event.request.url) || !event.request.url.includes(`session=${REVIEWED}`)) return;
    reviewRequests.add(event.requestId);
    asked.push(event.request.url);
  });
  /** What was asked of the review routes and how much they answered: the stand-in counts it itself, a real Bridge is asked again. */
  const tally = async () => {
    if (!bridge) return { ...sent };
    const count = (pattern) => asked.filter((url) => pattern.test(url)).length;
    return { bytes: await answeredBytes(asked, bridge.port), snapshots: count(/\/review\?/), streams: count(/\/review\/stream\?/), transcripts: count(/\/review\/transcript\?/), short: count(/transcript=lazy/) };
  };
  cdp.on("Network.dataReceived", (event) => { if (reviewRequests.has(event.requestId)) received += event.dataLength; });
  // Only the stand-in Bridge answers.
  await cdp.send("Network.setBlockedURLs", { urls: ["*://127.0.0.1:*", "*://localhost:*", "*://[::1]:*"] });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: opts.phone ? 2 : 1, mobile: Boolean(opts.phone) });
  if (opts.phone) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: INIT });
  if (opts.cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: opts.cpu });
  await cdp.send("Page.navigate", { url: `${ORIGIN}/` });
  await evaluate(`(window.__t0 = performance.now(), ${WHEN(`document.querySelector(".project-chat-session") && document.querySelector("textarea[aria-label='Message']")`, 120)})`);
  await sleep(1500);
  if (NETS[opts.net]) await cdp.send("Network.emulateNetworkConditions", { offline: false, ...NETS[opts.net] });
  Object.assign(sent, { bytes: 0, snapshots: 0, streams: 0, transcripts: 0, short: 0 });
  dropsLeft = opts.drop;
  received = 0;
  asked.length = 0;
  const tab = (label) => (opts.phone ? `${PHONE_TAB}(${JSON.stringify(label)})?.click();` : "");
  const openTask = (id) => `${tab("Tasks")} (${ROW(id)}).click();`;
  if (opts.switch) {
    await evaluate(openTask(REVIEWED));
    await sleep(50);
    await evaluate(openTask(OTHER));
    await sleep(50);
  }
  await evaluate(`window.__t0 = performance.now(); ${openTask(REVIEWED)}`);
  if (opts.phone) await evaluate(`new Promise((done) => requestAnimationFrame(() => { ${tab("Details")} done(1); }))`);
  const section = opts.running ? `document.querySelector('[data-testid="review-live-stream"] .task-review-feed')?.children.length > 1` : `document.querySelector(".task-review-finding-item")`;
  const ms = await evaluate(WHEN(section, 180));
  await sleep(1500);
  const opened = await tally();
  const row = { ms, snapshots: opened.snapshots, streams: opened.streams, kb: opened.bytes / 1024, receivedKb: received / 1024, short: opened.short > 0 };
  /** A picture of the Details column with `selector` scrolled into view. */
  const shot = async (name, selector) => {
    if (!opts.shots || !last) return;
    mkdirSync(opts.shots, { recursive: true });
    const box = await evaluate(`(() => { document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" }); const r = document.querySelector(".task-review-panel").getBoundingClientRect(); return { x: Math.max(0, r.x - 12), y: 0, width: Math.min(r.width + 24, innerWidth), height: innerHeight }; })()`);
    await sleep(300);
    const png = await cdp.send("Page.captureScreenshot", { format: "png", clip: { ...box, scale: 1 } });
    writeFileSync(join(opts.shots, `${name}.png`), Buffer.from(png.data, "base64"));
  };
  await shot("section", ".task-review-finding-item, [data-testid='review-live-stream']");
  const read = `(${HASH})([...document.querySelectorAll(".task-review-finding-item, [data-testid='review-followup-thread'], [data-testid='review-transcript-toggle'], [data-testid='review-history-select'], [data-testid='review-live-stream'] .task-review-feed")].map((el) => el.innerText).join("|"))`;
  row.shown = await evaluate(read);
  row.label = await evaluate(`document.querySelector("[data-testid='review-transcript-toggle']")?.innerText ?? ""`);
  if (opts.running) {
    const before = await evaluate(`document.querySelector('[data-testid="review-live-stream"] .task-review-feed').innerText.length`);
    for (let i = 0; i < 5; i++) {
      const event = { type: "message", reviewId: history[0].id, mode: "replace", message: { id: `rv-live-${i}`, role: "assistant", model: "codex:model-r", text: `Live line ${i}: checking the next file.` } };
      for (const res of reviewStreams) res.write(JSON.stringify(event) + "\n");
    }
    await evaluate(`(window.__t0 = performance.now(), ${WHEN(`document.querySelector('[data-testid="review-live-stream"] .task-review-feed').innerText.includes("Live line 4")`, 60)})`);
    row.liveArrived = (await evaluate(`document.querySelector('[data-testid="review-live-stream"] .task-review-feed').innerText.length`)) > before;
    row.shown = await evaluate(read);
  }
  if (opts.transcript) {
    const at = opened.bytes;
    if (opts.shots && last && opts.drop < 4) {
      // Hold the transcript's answer long enough to picture the wait.
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 1500, downloadThroughput: -1, uploadThroughput: -1 });
      await evaluate(`document.querySelector("[data-testid='review-transcript-toggle']").click(), new Promise((done) => setTimeout(done, 300))`);
      await shot("transcript-loading", ".task-review-transcript");
      await evaluate(`document.querySelector("[data-testid='review-transcript-toggle']").click(), new Promise((done) => setTimeout(done, 2500))`);
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, ...(NETS[opts.net] ?? {}) });
    }
    if (opts.drop > 3) {
      await evaluate(`(window.__t0 = performance.now(), document.querySelector("[data-testid='review-transcript-toggle']").click(), ${WHEN(`document.querySelector("[data-testid='review-transcript-retry']")`, 180)})`);
      await shot("transcript-error", ".task-review-transcript");
    }
    const press = opts.drop > 3 ? "review-transcript-retry" : "review-transcript-toggle";
    row.transcriptMs = await evaluate(`(${opts.drop > 3 ? "0" : "window.__t0 = performance.now()"}, document.querySelector("[data-testid='${press}']").click(), ${WHEN(`document.querySelector("[data-testid='review-transcript-body'] .project-chat-message, [data-testid='review-transcript-body'] .project-chat-activity")`, 180)})`);
    await sleep(500);
    const after = await tally();
    row.transcriptKb = (after.bytes - at) / 1024;
    row.transcriptGets = after.transcripts;
    row.wholeReadsForTranscript = after.snapshots - opened.snapshots;
    row.transcriptShown = await evaluate(`(${HASH})(document.querySelector("[data-testid='review-transcript-body']").innerText)`);
    await shot("transcript", ".task-review-transcript");
  }
  row.errors = (await evaluate("window.__errors")).length;
  await cdp.send("Target.closeTarget", { targetId: target.id }).catch(() => {});
  return row;
}

try {
  const port = await debugPort();
  const rows = [];
  for (let i = 0; i < opts.runs; i++) rows.push(await onePage(port, i === opts.runs - 1));
  const med = (key) => round1(median(rows.map((row) => row[key])));
  const same = (key) => (new Set(rows.map((row) => row[key])).size === 1 ? rows[0][key] : rows.map((row) => row[key]));
  console.log(JSON.stringify({
    bench: "review-open", server: bridge ? "bridge" : "stand-in", shape: opts.shape, net: opts.net, cpu: opts.cpu, phone: Boolean(opts.phone), running: Boolean(opts.running), switched: Boolean(opts.switch),
    shortFormAsked: rows.every((row) => row.short), ...(bridge ? {} : { shortFormServed: Boolean(lazy) && !opts["full-server"] && rows.every((row) => row.short) }), runs: opts.runs,
    msToSection: med("ms"), all: rows.map((row) => round1(row.ms)), reviewKb: med("kb"), receivedKb: med("receivedKb"), snapshotGets: med("snapshots"), streamOpens: med("streams"),
    shown: same("shown"), transcriptLabel: same("label"),
    ...(opts.running ? { liveArrived: rows.every((row) => row.liveArrived) } : {}),
    ...(opts.transcript ? { msToTranscript: med("transcriptMs"), transcriptKb: med("transcriptKb"), transcriptGets: med("transcriptGets"), wholeReadsForTranscript: med("wholeReadsForTranscript"), transcriptShown: same("transcriptShown") } : {}),
    pageErrors: rows.reduce((sum, row) => sum + row.errors, 0),
  }));
} catch (error) {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
} finally {
  stop();
  // A command the closed browser never answered would otherwise hold the process until it timed out.
  process.exit();
}
