// Measures GET /accounts (asked at page start, on every poll of a visible tab, by Settings → Accounts and by
// the New terminal account picker) against a scratch Bridge with invented accounts and a stand-in for the
// Claude and Codex CLIs that answers the sign-in status command after a set delay. No real CLI is started
// and no provider is asked. Nothing here touches a running Meridian: the Bridge it starts has its own port,
// data folder, home folder and task home, and a dead Runtime address.
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-account-checks.mjs
//
// Options (all optional):
//   --runs N       Bridge starts per case; times are medians over the runs (default 3)
//   --cases LIST   comma-separated; default normal,slow,crash,signedout,twelve,tabs
//                  also available for slower runs: hang, hang12, idle
//   --bridge DIR   a built Bridge folder (has dist/index.js); repeat it to compare builds, run in turn
//
// Cases (six accounts unless said; every case starts a Bridge with no sign-in check on record):
//   normal     the stand-in answers in 300 ms
//   slow       the stand-in answers in 3 s (a slow CLI, or a slow or busy computer)
//   crash      the stand-in exits with an error at once
//   signedout  every account is signed out
//   twelve     twelve accounts, 300 ms
//   tabs       three callers ask at the same moment, 300 ms
//   hang       the stand-in never answers within the Bridge's 20 s limit
//   hang12     twelve hanging commands, to catch children left running into the second wave
//   idle       one account of six signed out; one caller asks every 5 s for two minutes, as a visible tab does
//
// Reported per case: how long the first read took, how long a second read straight after took, how many
// stand-in CLIs each started and the most running at once (counts do not move with machine load), and the
// account states the first read answered with, so two builds can be compared.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { runs: 3, cases: "normal,slow,crash,signedout,twelve,tabs", bridge: [] };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  if (name === "bridge") opts.bridge.push(resolve(value));
  else if (name === "cases") opts.cases = value;
  else opts[name] = Number(value);
}
if (!opts.bridge.length) opts.bridge.push(join(repoRoot, "apps", "bridge"));
for (const dir of opts.bridge) {
  if (!existsSync(join(dir, "dist", "index.js"))) {
    console.error(`${dir} has no dist/index.js: build the Bridge first`);
    process.exit(2);
  }
}

const CASES = {
  normal: { accounts: 6, delayMs: 300 },
  slow: { accounts: 6, delayMs: 3000 },
  crash: { accounts: 6, delayMs: 0, mode: "crash" },
  signedout: { accounts: 6, delayMs: 300, mode: "signedout" },
  twelve: { accounts: 12, delayMs: 300 },
  tabs: { accounts: 6, delayMs: 300, callers: 3 },
  hang: { accounts: 6, delayMs: 25_000 },
  hang12: { accounts: 12, delayMs: 25_000 },
  idle: { accounts: 6, delayMs: 300, signedOutFirst: true, pollSeconds: 120 },
};
const wanted = opts.cases.split(",").map((name) => name.trim()).filter(Boolean);
for (const name of wanted) {
  if (!CASES[name]) {
    console.error(`unknown case ${name}`);
    process.exit(2);
  }
}

const TOKEN = "bench-token-not-a-secret";
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- the stand-in CLI -----------------------------------------------------------------------------------
// Logs its start and counts live peers, waits, then answers the status command.
const STAND_IN = String.raw`
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const [name, ...args] = process.argv.slice(2);
const ctl = JSON.parse(readFileSync(join(__dirname, "ctl.json"), "utf8"));
const log = join(__dirname, "starts.log");
const home = (process.env.CLAUDE_CONFIG_DIR || process.env.CODEX_HOME || "").replace(/\\/g, "/");
const signedOut = ctl.mode === "signedout" || (ctl.signedOutHome && home.endsWith(ctl.signedOutHome));
// A killed stand-in cannot log an end. Sample live PIDs at each start instead.
const started = Date.now();
appendFileSync(log, "S " + started + " " + process.pid + "\n");
const peers = new Set(readFileSync(log, "utf8").split("\n").filter(line => line.startsWith("S ")).map(line => Number(line.split(" ")[2])));
let live = 0;
for (const pid of peers) {
  if (!Number.isInteger(pid) || pid <= 0) continue;
  try { process.kill(pid, 0); live++; } catch { /* exited */ }
}
appendFileSync(log, "L " + started + " " + live + "\n");
setTimeout(() => {
  if (ctl.mode === "crash") { console.error("stand-in crashed"); process.exit(3); }
  if (name === "claude" && args.join(" ") === "auth status") {
    console.log(JSON.stringify({ loggedIn: !signedOut, authMethod: "stand-in", email: "person@example.invalid" }));
  } else if (name === "codex" && args.join(" ") === "login status") {
    console.log(signedOut ? "Not logged in" : "Logged in using a stand-in");
  } else process.exit(1);
}, ctl.delayMs);
`;

function makeFixture(dir, accountCount) {
  const home = join(dir, "home");
  const data = join(dir, "data");
  const bin = join(dir, "bin");
  for (const path of [home, join(data, "accounts"), join(dir, "tasks"), join(dir, "appdata"), bin, join(home, ".meridian")]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(home, ".meridian", "projects.json"), "[]");
  writeFileSync(join(data, "daemon-token"), TOKEN);
  const accounts = Array.from({ length: accountCount }, (_, i) => {
    const provider = i % 2 ? "codex" : "claude";
    return { id: `${provider}_${String(i).padStart(32, "0")}`, provider, label: `Invented ${i + 1}` };
  });
  // Each account has its own home folder; an empty one is enough for a stand-in that reads nothing.
  for (const account of accounts) mkdirSync(join(home, `.meridian-${account.id}`), { recursive: true });
  const of = (provider) => accounts.filter((account) => account.provider === provider).map((account) => account.id);
  writeFileSync(join(data, "accounts", "policy.json"), JSON.stringify({
    schemaVersion: 2, revision: 1, accounts,
    policies: ["codex", "claude"].map((provider) => ({
      provider, primary: of(provider)[0], fallbackOrder: of(provider).slice(1), automaticFallback: true,
    })),
  }));
  writeFileSync(join(bin, "stand-in.cjs"), STAND_IN);
  const commands = {};
  for (const name of ["claude", "codex"]) {
    if (process.platform === "win32") {
      commands[name] = join(bin, `${name}.cmd`);
      writeFileSync(commands[name], `@"${process.execPath}" "${join(bin, "stand-in.cjs")}" ${name} %*\r\n`);
    } else {
      commands[name] = join(bin, name);
      writeFileSync(commands[name], `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "stand-in.cjs")}" ${name} "$@"\n`);
      chmodSync(commands[name], 0o755);
    }
  }
  return { dir, home, data, bin, commands, lastHome: `.meridian-${accounts[accounts.length - 1].id}` };
}

/** Stand-in CLIs started at or after `since`: how many, and the most that were running at once. */
function starts(fixture, since) {
  let text = "";
  try { text = readFileSync(join(fixture.bin, "starts.log"), "utf8"); } catch { /* none started */ }
  let count = 0;
  let most = 0;
  for (const line of text.split("\n")) {
    const [mark, at, value] = line.split(" ");
    if (Number(at) < since) continue;
    if (mark === "S") count++;
    if (mark === "L") most = Math.max(most, Number(value));
  }
  return { count, most };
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

// ---- one Bridge start, one case -------------------------------------------------------------------------
async function measure(bridgeDir, spec) {
  const fixture = makeFixture(mkdtempSync(join(tmpdir(), "bench-accounts-")), spec.accounts);
  writeFileSync(join(fixture.bin, "ctl.json"), JSON.stringify({
    delayMs: spec.delayMs, mode: spec.mode ?? "ok", signedOutHome: spec.signedOutFirst ? fixture.lastHome : "",
  }));
  const port = await freePort();
  const env = {
    ...process.env,
    MERIDIAN_BRIDGE_PORT: String(port), MERIDIAN_APP_DATA: fixture.data, MERIDIAN_TASK_HOME: join(fixture.dir, "tasks"),
    USERPROFILE: fixture.home, HOME: fixture.home, APPDATA: join(fixture.dir, "appdata"), LOCALAPPDATA: join(fixture.dir, "appdata"),
    MERIDIAN_CLAUDE_CLI: fixture.commands.claude, MERIDIAN_CODEX_CLI: fixture.commands.codex,
    // No Runtime: nothing is proxied anywhere.
    MERIDIAN_TERMHOST_ORIGIN: "http://127.0.0.1:9",
  };
  const get = (path) => new Promise((ok, fail) => {
    const started = performance.now();
    http.get({ host: "127.0.0.1", port, path, agent: false, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => ok({ status: res.statusCode, ms: performance.now() - started, body: Buffer.concat(chunks).toString("utf8") }));
    }).on("error", fail);
  });
  const states = (answer) => {
    const tally = new Map();
    for (const account of JSON.parse(answer.body).accounts) {
      const key = `${account.state}${account.identityVerified ? "+verified" : ""}`;
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    return [...tally].sort().map(([key, n]) => `${n} ${key}`).join(", ");
  };
  const child = spawn(process.execPath, ["dist/index.js"], { cwd: bridgeDir, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const gone = new Promise((ok) => child.once("exit", ok));
  try {
    await new Promise((ok, fail) => {
      const onData = (chunk) => { log += chunk; if (log.includes("[bridge] listening")) ok(); };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      gone.then((code) => fail(new Error(`Bridge exited ${code}: ${log.slice(-400)}`)));
      setTimeout(() => fail(new Error("Bridge did not start")), 120_000).unref();
    });
    const out = {};
    let since = Date.now();
    if (spec.pollSeconds) {
      // Let the first round land, then watch what a tab left alone costs.
      await get("/accounts");
      await sleep(1000);
      since = Date.now();
      const times = [];
      const until = since + spec.pollSeconds * 1000;
      while (Date.now() < until) {
        times.push((await get("/accounts")).ms);
        await sleep(5000);
      }
      const seen = starts(fixture, since);
      return { ...out, firstMs: median(times), firstStarts: seen.count, most: seen.most, polls: times.length, worstMs: Math.max(...times) };
    }
    const first = await Promise.all(Array.from({ length: spec.callers ?? 1 }, () => get("/accounts")));
    if (first.some((answer) => answer.status !== 200)) throw new Error(`GET /accounts answered ${first.map((a) => a.status)}`);
    out.firstMs = Math.max(...first.map((answer) => answer.ms));
    out.states = states(first[0]);
    const seen = starts(fixture, since);
    out.firstStarts = seen.count;
    out.most = seen.most;
    since = Date.now();
    const second = await get("/accounts");
    out.secondMs = second.ms;
    out.secondStarts = starts(fixture, since).count;
    out.secondStates = states(second);
    return out;
  } finally {
    child.kill();
    await gone;
    // A stand-in still waiting out its delay holds the folder open; it is gone within the delay.
    for (let attempt = 0; attempt < 60; attempt++) {
      try { rmSync(fixture.dir, { recursive: true, force: true }); break; } catch { await sleep(500); }
    }
  }
}

const fmt = (ms) => (ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
for (const bridgeDir of opts.bridge) {
  console.log(`\nBridge build: ${bridgeDir}  (${opts.runs} runs per case, median times)`);
  for (const name of wanted) {
    const spec = CASES[name];
    const runs = [];
    for (let run = 0; run < opts.runs; run++) runs.push(await measure(bridgeDir, spec));
    const mid = (key) => median(runs.map((run) => run[key]));
    if (spec.pollSeconds) {
      console.log(`  ${name.padEnd(10)} ${mid("polls")} reads in ${spec.pollSeconds} s: median ${fmt(mid("firstMs"))}, worst ${fmt(mid("worstMs"))}, ` +
        `${mid("firstStarts")} CLI starts`);
      continue;
    }
    console.log(`  ${name.padEnd(10)} first read ${fmt(mid("firstMs")).padStart(8)}, ${String(mid("firstStarts")).padStart(2)} CLI starts (most at once ${mid("most")})` +
      ` | read again ${fmt(mid("secondMs")).padStart(8)}, ${String(mid("secondStarts")).padStart(2)} CLI starts | ${runs[0].states}` +
      (runs[0].secondStates === runs[0].states ? "" : ` -> ${runs[0].secondStates}`));
  }
}
