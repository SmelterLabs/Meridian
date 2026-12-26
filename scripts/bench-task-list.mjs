// Measures the task-list poll (GET /project-chat/sessions for every project, as each open tab does every
// 4 seconds) against a scratch Bridge on invented data. Nothing here touches a running Meridian: the
// Bridge it starts has its own port, data folder, home folder and task home, and a dead Runtime address.
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-task-list.mjs --tasks 700
//
// Options (all optional):
//   --tasks N          tasks across three projects (default 700); four in five have a review history
//   --review-kb N      size of each review history file in KB (default 190)
//   --tabs N           browser tabs polling at the same moment (default 1)
//   --slow-read-ms N   hold every read of a review file N ms, like a slow disk or a virus scanner (default 0)
//   --runs N           Bridge starts per build; medians are over the runs (default 3)
//   --clear-sidecar 1  delete task-review-summaries.json before each start to measure an upgrade cold start (default 0)
//   --bridge DIR       a built Bridge folder (has dist/index.js); repeat it to compare builds, run in turn
//   --fixture DIR      keep the invented data in DIR and reuse it next time (default: a temp folder, removed)
//
// Reported per build: time to the first poll after a start, steady poll time, how long a request to another
// route (/health) waits while a poll is in flight, review files read and bytes read per poll (these do not
// move with machine load), heap after a collection, and a hash of the list so two builds can be compared.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { tasks: 700, "review-kb": 190, tabs: 1, "slow-read-ms": 0, runs: 3, "clear-sidecar": 0, bridge: [], fixture: "" };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  if (name === "bridge") opts.bridge.push(resolve(value));
  else if (name === "fixture") opts.fixture = resolve(value);
  else opts[name] = Number(value);
}
if (!opts.bridge.length) opts.bridge.push(join(repoRoot, "apps", "bridge"));
for (const dir of opts.bridge) {
  if (!existsSync(join(dir, "dist", "index.js"))) {
    console.error(`${dir} has no dist/index.js: build the Bridge first`);
    process.exit(2);
  }
}

const PROJECTS = ["alpha", "beta", "gamma"];
const TOKEN = "bench-token-not-a-secret";
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const round1 = (n) => Math.round(n * 10) / 10;

// ---- invented data -------------------------------------------------------------------------------------
let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const WORDS = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima function return const await value result error".split(" ");
let pool = "";
while (pool.length < 400_000) pool += WORDS[(rnd() * WORDS.length) | 0] + (rnd() < 0.08 ? "\n" : " ");
const text = (chars) => {
  const start = (rnd() * (pool.length - chars - 1)) | 0;
  return pool.slice(start, start + chars);
};
const hex = (n) => createHash("sha256").update(String(rnd())).digest("hex").slice(0, n);
const iso = (daysAgo) => new Date(Date.UTC(2026, 0, 20) - daysAgo * 86_400_000 - ((rnd() * 86_400_000) | 0)).toISOString();

/** The Bridge's own file name for a task's review history. */
function reviewFileName(key) {
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
  const safe = key.replace(/\u0000/g, "__").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 64) || "session";
  return `${safe}-${hash}.json`;
}

/** Two review rounds; the reviewer's tool transcript is the bulk of the file, as in real histories. */
function reviewRuns(bytes) {
  const run = (round, chars) => ({
    id: randomUUID(), revision: 1, round, commitSha: hex(40), diffHash: hex(64), model: "codex:model-r", authorModel: "claude:model-a",
    status: "completed", verdict: "approve", summary: text(700), findings: [], effort: "deep", lane: "deep", screenshots: [],
    messages: Array.from({ length: 30 }, () => ({ id: randomUUID(), role: "tool", title: text(100), status: "completed", text: text(Math.min(60_000, Math.floor(chars / 30))) })),
    startedAt: iso(3), finishedAt: iso(3), riskLevel: "low", recommendation: { action: "merge", reason: text(100) },
  });
  return [run(2, bytes * 0.3), run(1, bytes * 0.7)];
}

function makeFixture(dir) {
  const marker = join(dir, `fixture-${opts.tasks}-${opts["review-kb"]}.done`);
  const data = join(dir, "data");
  if (existsSync(marker)) return;
  rmSync(dir, { recursive: true, force: true });
  const home = join(dir, "home");
  for (const d of [join(data, "task-reviews"), join(home, ".meridian"), join(dir, "tasks"), join(dir, "appdata")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".meridian", "projects.json"), JSON.stringify(PROJECTS.map((key, order) => {
    const folder = join(dir, "projects", key);
    mkdirSync(folder, { recursive: true });
    return { key, name: key, folder, created_at: iso(200), last_active_at: iso(1), permanent: true, order, layout: "", hidden: false };
  })));
  const index = {};
  for (const p of PROJECTS) index[p] = { provider: "claude", model: "claude:model-a", sessionId: randomUUID(), messageCount: 120, updatedAt: iso(1) };
  let reviewFiles = 0;
  let reviewBytes = 0;
  for (let i = 0; i < opts.tasks; i++) {
    const project = PROJECTS[i % 9 < 4 ? 0 : i % 9 < 8 ? 1 : 2];
    const session = randomUUID();
    const key = `${project}\u0000${session}`;
    const age = (i / opts.tasks) * 90;
    // Merged tasks: the list needs no git read for them, so the review summaries are what is measured.
    index[key] = {
      provider: "claude", model: "claude:model-a", sessionId: randomUUID(), messageCount: 200, project, session, kind: "task",
      title: text(60).replace(/\n/g, " "), createdAt: iso(age + 1), updatedAt: iso(age), lastTurnAt: iso(age),
      root: join(dir, "projects", project), folder: join(dir, "tasks", project, `t-${session.slice(0, 8)}`),
      branch: `task/bench-${i}`, briefed: hex(38), lastCommitModel: "claude:model-a", lastTurn: { outcome: "finished", at: iso(age) },
      base: hex(40), lastCommitSha: hex(40), commits: 3, landed: true, done: true, doneAt: iso(age),
      pr: { number: 100 + i, url: `https://example.invalid/pull/${100 + i}`, state: "merged", base: "main", headSha: hex(40), mergedAt: iso(age), mergeCommitSha: hex(40) },
    };
    if (i % 5 !== 4) {
      const json = JSON.stringify(reviewRuns(opts["review-kb"] * 1024));
      writeFileSync(join(data, "task-reviews", reviewFileName(key)), json);
      reviewFiles++;
      reviewBytes += json.length;
    }
  }
  writeFileSync(join(data, "project-chat.json"), JSON.stringify(index));
  writeFileSync(join(data, "daemon-token"), TOKEN);
  writeFileSync(marker, JSON.stringify({ tasks: opts.tasks, reviewFiles, reviewBytes }));
  console.error(`fixture: ${opts.tasks} tasks, ${reviewFiles} review files, ${round1(reviewBytes / 1048576)} MB`);
}

// Loaded into the scratch Bridge: counts review-file reads, can hold each one, and answers over the IPC channel.
const PRELOAD = `
const fs = require("fs");
const slow = Number(process.env.BENCH_SLOW_READ_MS || 0);
const cell = new Int32Array(new SharedArrayBuffer(4));
let reads = 0, bytes = 0;
const isReviewFile = (file) => typeof file === "string" && (file.includes("task-reviews") || file.includes("task-review-summaries"));
const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const review = isReviewFile(file);
  if (review && slow) Atomics.wait(cell, 0, 0, slow);
  const out = read.call(this, file, ...rest);
  if (review) { reads++; bytes += out.length; }
  return out;
};
const readAsync = fs.promises.readFile;
fs.promises.readFile = async function (file, ...rest) {
  const review = isReviewFile(file);
  if (review && slow) await new Promise((ok) => setTimeout(ok, slow));
  const out = await readAsync.call(this, file, ...rest);
  if (review) { reads++; bytes += out.length; }
  return out;
};
require("module").syncBuiltinESMExports();
process.on("message", (message) => {
  if (message === "exit") process.exit(0);
  if (message !== "stats") return;
  if (global.gc) global.gc();
  const memory = process.memoryUsage();
  process.send({ reads, bytes, heapUsed: memory.heapUsed, rss: memory.rss });
});
`;

// ---- one Bridge start ----------------------------------------------------------------------------------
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

async function measure(bridgeDir, fixture) {
  if (opts["clear-sidecar"]) {
    rmSync(join(fixture, "data", "task-review-summaries.json"), { force: true });
  }
  const port = await freePort();
  const preload = join(fixture, "bench-preload.cjs");
  writeFileSync(preload, PRELOAD);
  const env = {
    ...process.env,
    MERIDIAN_BRIDGE_PORT: String(port), MERIDIAN_APP_DATA: join(fixture, "data"), MERIDIAN_TASK_HOME: join(fixture, "tasks"),
    USERPROFILE: join(fixture, "home"), HOME: join(fixture, "home"), APPDATA: join(fixture, "appdata"), LOCALAPPDATA: join(fixture, "appdata"),
    // No Runtime: nothing is proxied anywhere.
    MERIDIAN_TERMHOST_ORIGIN: "http://127.0.0.1:9", BENCH_SLOW_READ_MS: String(opts["slow-read-ms"]),
  };
  const get = (path, headers = {}) => new Promise((ok, fail) => {
    const started = performance.now();
    http.get({ host: "127.0.0.1", port, path, agent: false, headers: { authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => ok({ status: res.statusCode, ms: performance.now() - started, body: Buffer.concat(chunks), etag: res.headers.etag }));
    }).on("error", fail);
  });
  const started = performance.now();
  const child = spawn(process.execPath, ["--expose-gc", "--require", preload, "dist/index.js"], { cwd: bridgeDir, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let log = "";
  // A Bridge that dies mid-run fails the run with its output, instead of leaving a question unanswered.
  const gone = new Promise((ok) => child.once("exit", ok));
  const orGone = (answer) => Promise.race([answer, gone.then((code) => { throw new Error(`Bridge exited ${code}`); })]);
  const stats = () => orGone(new Promise((ok) => { child.once("message", ok); child.send("stats"); }));
  try {
    await new Promise((ok, fail) => {
      const onData = (chunk) => { log += chunk; if (log.includes("[bridge] listening")) ok(); };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      gone.then((code) => fail(new Error(`Bridge exited ${code}`)));
      setTimeout(() => fail(new Error("Bridge did not start")), 120_000).unref();
    });
    const out = { startMs: performance.now() - started };
    const etags = new Map();
    /** One moment at which every tab asks for every project, while another route is asked serially:
     *  the longest any probe waited is how long the poll held everything else up, without flooding
     *  the listen backlog during multi-second stalls. */
    const poll = async () => {
      const at = performance.now();
      let polling = true;
      const waits = [];
      const other = (async () => {
        await new Promise((ok) => setTimeout(ok, 2));
        do {
          try {
            waits.push((await get("/health")).ms);
          } catch (err) {
            if (!polling) break;
            return { error: err };
          }
          if (polling) await new Promise((ok) => setTimeout(ok, 25));
        } while (polling);
        return { max: waits.length ? Math.max(...waits) : 0 };
      })();
      let answers;
      try {
        answers = await Promise.all(Array.from({ length: opts.tabs }, () => PROJECTS.map(async (project) => {
          const tag = etags.get(project);
          const answer = await get(`/project-chat/sessions?project=${project}`, tag ? { "if-none-match": tag } : {});
          if (answer.etag) etags.set(project, answer.etag);
          return answer;
        })).flat());
      } catch (err) {
        polling = false;
        await other.catch(() => {});
        throw err;
      }
      polling = false;
      const ms = performance.now() - at;
      const probe = await other;
      if (probe.error) throw new Error(`health probe failed during poll: ${probe.error instanceof Error ? probe.error.message : probe.error}`);
      return { ms, stallMs: probe.max, answers };
    };
    const first = await poll();
    if (first.answers.some((answer) => answer.status !== 200)) throw new Error(`first poll answered ${first.answers.map((a) => a.status)}`);
    out.firstPollMs = first.ms;
    out.firstPollStallMs = first.stallMs;
    out.tasksListed = first.answers.slice(0, PROJECTS.length).reduce((n, answer) => n + JSON.parse(answer.body).sessions.length - 1, 0);
    const afterFirst = await stats();
    out.firstPollReads = afterFirst.reads;
    out.firstPollMb = afterFirst.bytes / 1048576;
    const polls = [];
    for (let i = 0; i < 12; i++) polls.push(await poll());
    const afterSteady = await stats();
    out.pollMs = median(polls.map((p) => p.ms));
    out.pollMaxMs = Math.max(...polls.map((p) => p.ms));
    out.stallMs = median(polls.map((p) => p.stallMs));
    out.stallMaxMs = Math.max(...polls.map((p) => p.stallMs));
    out.readsPerPoll = (afterSteady.reads - afterFirst.reads) / polls.length;
    out.mbReadPerPoll = (afterSteady.bytes - afterFirst.bytes) / polls.length / 1048576;
    out.heapMb = afterSteady.heapUsed / 1048576;
    out.rssMb = afterSteady.rss / 1048576;
    const hash = createHash("sha256");
    for (const project of PROJECTS) hash.update((await get(`/project-chat/sessions?project=${project}`)).body);
    out.listHash = hash.digest("hex").slice(0, 12);
    return out;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}\nBridge output:\n${log.slice(-4000)}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.connected) child.send("exit");
      const force = setTimeout(() => child.kill(), 8000);
      force.unref();
      await gone;
      clearTimeout(force);
    }
  }
}

// ---- run -----------------------------------------------------------------------------------------------
const fixture = opts.fixture || mkdtempSync(join(tmpdir(), "meridian-bench-"));
try {
  makeFixture(fixture);
  const runs = opts.bridge.map(() => []);
  for (let run = 0; run < opts.runs; run++) {
    for (let b = 0; b < opts.bridge.length; b++) runs[b].push(await measure(opts.bridge[b], fixture));
  }
  const report = opts.bridge.map((bridge, b) => {
    const of = (field) => runs[b].map((run) => run[field]);
    return {
      bridge,
      tasks: opts.tasks, tasksListed: runs[b][0].tasksListed, reviewKb: opts["review-kb"], tabs: opts.tabs, slowReadMs: opts["slow-read-ms"], runs: opts.runs,
      firstPollMs: round1(median(of("firstPollMs"))),
      firstPollStallMs: round1(median(of("firstPollStallMs"))),
      firstPollReads: median(of("firstPollReads")),
      firstPollMb: round1(median(of("firstPollMb"))),
      pollMs: round1(median(of("pollMs"))),
      pollMaxMs: round1(Math.max(...of("pollMaxMs"))),
      otherRequestStallMs: round1(median(of("stallMs"))),
      otherRequestStallMaxMs: round1(Math.max(...of("stallMaxMs"))),
      reviewFilesReadPerPoll: round1(median(of("readsPerPoll"))),
      mbReadPerPoll: round1(median(of("mbReadPerPoll"))),
      heapMb: round1(median(of("heapMb"))),
      rssMb: round1(median(of("rssMb"))),
      listHash: [...new Set(of("listHash"))].join(","),
    };
  });
  console.log(JSON.stringify(report, null, 1));
} finally {
  if (!opts.fixture) rmSync(fixture, { recursive: true, force: true });
}
