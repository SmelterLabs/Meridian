// Measures how long the usage strip's request (GET /usage) takes to answer, and how many provider calls it
// costs, against a scratch Bridge on invented accounts. Nothing here touches a running Meridian or a real
// provider: the Bridge it starts has its own port, data folder and home folder, a dead Runtime address, and
// every outbound request is answered by a stand-in inside the Bridge process.
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-usage.mjs
//
// Options (all optional):
//   --accounts N    invented accounts, one in three Codex and the rest Claude (default 6)
//   --latency N     ms the stand-in provider takes to answer each call (default 300)
//   --fail N        1: the stand-in provider fails every call after --latency, like no network;
//                   2: it fails only after the restart, so there is a good reading to keep (default 0)
//   --tabs N        browser tabs asking at the same moment after the restart (default 1)
//   --age-min N     how old the kept reading is when the Bridge restarts, in minutes (default 10)
//   --store MODE    the kept reading at the restart: kept (default), missing, or corrupt
//   --runs N        runs per build; medians are over the runs (default 3)
//   --bridge DIR    a built Bridge folder (has dist/index.js); repeat it to compare builds, run in turn
//
// Each run: start a Bridge with nothing kept and ask once (first ever), ask again (warm), stop it, age the
// kept reading, start it again and ask from every tab at once (after a restart), then ask every 250 ms
// until the answer carries a reading taken after the restart. Reported per build: time to each answer,
// how old the reading in the answer after the restart was, the time until a fresh reading was in place,
// provider calls before each answer and in total (counts do not move with machine load), and the shortest
// gap between two Claude calls (the stagger).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { accounts: 6, latency: 300, fail: 0, tabs: 1, "age-min": 10, store: "kept", runs: 3, bridge: [] };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  if (name === "bridge") opts.bridge.push(resolve(value));
  else if (name === "store") opts.store = value;
  else opts[name] = Number(value);
}
if (!["kept", "missing", "corrupt"].includes(opts.store)) {
  console.error("--store is kept, missing or corrupt");
  process.exit(2);
}
if (!opts.bridge.length) opts.bridge.push(join(repoRoot, "apps", "bridge"));
for (const dir of opts.bridge) {
  if (!existsSync(join(dir, "dist", "index.js"))) {
    console.error(`${dir} has no dist/index.js: build the Bridge first`);
    process.exit(2);
  }
}

const TOKEN = "bench-token-not-a-secret";
const STORE_FILE = "usage-reading.json";
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const round1 = (n) => Math.round(n * 10) / 10;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- invented data -------------------------------------------------------------------------------------
function buildFixture(fixture) {
  const home = join(fixture, "home");
  const data = join(fixture, "data");
  for (const dir of [home, data, join(data, "accounts"), join(fixture, "tasks"), join(fixture, "appdata"), join(home, ".meridian")]) {
    mkdirSync(dir, { recursive: true });
  }
  const codexCount = Math.round(opts.accounts / 3);
  const accounts = Array.from({ length: opts.accounts }, (_, index) => {
    const provider = index < codexCount ? "codex" : "claude";
    const id = `${provider}_${String(index + 1).padStart(32, "0")}`;
    const accountHome = join(home, `.meridian-${id}`);
    mkdirSync(accountHome, { recursive: true });
    // Invented credentials: they only ever reach the stand-in provider inside the scratch Bridge.
    writeFileSync(
      join(accountHome, provider === "claude" ? ".credentials.json" : "auth.json"),
      JSON.stringify(provider === "claude"
        ? { claudeAiOauth: { accessToken: "bench-invented-credential" } }
        : { tokens: { access_token: "bench-invented-credential", account_id: "bench-invented" } }),
    );
    return { id, provider, label: `Invented ${index + 1}` };
  });
  const first = (provider) => accounts.find((account) => account.provider === provider)?.id;
  writeFileSync(join(data, "accounts", "policy.json"), JSON.stringify({
    schemaVersion: 2,
    revision: 3,
    policies: ["codex", "claude"].filter(first).map((provider) => ({
      provider,
      primary: first(provider),
      fallbackOrder: [],
      automaticFallback: false,
    })),
    accounts,
  }));
  writeFileSync(join(home, ".meridian", "projects.json"), "[]");
  writeFileSync(join(data, "daemon-token"), TOKEN);
}

// ---- the stand-in provider, loaded into the Bridge process ------------------------------------------------
const PRELOAD = `
const latency = Number(process.env.BENCH_USAGE_LATENCY_MS || 0);
const fail = process.env.BENCH_USAGE_FAIL === "1";
const realFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async function (input, init) {
  const url = String(typeof input === "string" || input instanceof URL ? input : input.url);
  if (/^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])[:/]/.test(url)) return realFetch(input, init);
  const host = new URL(url).host;
  calls.push({ at: Date.now(), host });
  await new Promise((ok, no) => {
    const timer = setTimeout(ok, latency);
    init?.signal?.addEventListener?.("abort", () => { clearTimeout(timer); no(new DOMException("aborted", "AbortError")); });
  });
  if (fail) throw new TypeError("fetch failed (bench: no network)");
  const inAnHour = Date.now() + 3600e3, inADay = Date.now() + 86400e3;
  const body = /anthropic/.test(host)
    ? { five_hour: { utilization: 12, resets_at: new Date(inAnHour).toISOString() }, seven_day: { utilization: 34, resets_at: new Date(inADay).toISOString() } }
    : /chatgpt/.test(host)
      ? { rate_limit: { primary_window: { used_percent: 10, reset_at: Math.floor(inAnHour / 1000), limit_window_seconds: 18000 }, secondary_window: { used_percent: 20, reset_at: Math.floor(inADay / 1000), limit_window_seconds: 604800 } } }
      : {};
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};
process.on("message", (message) => {
  if (message === "exit") process.exit(0);
  if (message === "calls") process.send({ calls });
});
`;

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

async function startBridge(bridgeDir, fixture, fail) {
  const port = await freePort();
  const preload = join(fixture, "bench-preload.cjs");
  writeFileSync(preload, PRELOAD);
  const nowhere = join(fixture, "no-such-cli.exe");
  const env = {
    ...process.env,
    MERIDIAN_BRIDGE_PORT: String(port), MERIDIAN_APP_DATA: join(fixture, "data"), MERIDIAN_TASK_HOME: join(fixture, "tasks"),
    USERPROFILE: join(fixture, "home"), HOME: join(fixture, "home"), APPDATA: join(fixture, "appdata"), LOCALAPPDATA: join(fixture, "appdata"),
    // No Runtime and no coding CLI: nothing is proxied anywhere and no real sign-in is probed.
    MERIDIAN_TERMHOST_ORIGIN: "http://127.0.0.1:9", MERIDIAN_CLAUDE_CLI: nowhere, MERIDIAN_CODEX_CLI: nowhere,
    BENCH_USAGE_LATENCY_MS: String(opts.latency), BENCH_USAGE_FAIL: fail ? "1" : "0",
  };
  const child = spawn(process.execPath, ["--require", preload, "dist/index.js"], { cwd: bridgeDir, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let log = "";
  const gone = new Promise((ok) => child.once("exit", ok));
  await new Promise((ok, fail) => {
    const onData = (chunk) => { log += chunk; if (log.includes("[bridge] listening")) ok(); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    gone.then((code) => fail(new Error(`Bridge exited ${code}: ${log.slice(-400)}`)));
    setTimeout(() => fail(new Error("Bridge did not start")), 120_000).unref();
  });
  const get = () => new Promise((ok, fail) => {
    const started = performance.now();
    http.get({ host: "127.0.0.1", port, path: "/usage", agent: false, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        if (res.statusCode !== 200) return fail(new Error(`GET /usage answered ${res.statusCode}`));
        ok({ ms: performance.now() - started, bytes: body.length, roster: JSON.parse(body) });
      });
    }).on("error", fail);
  });
  return {
    get,
    calls: () => new Promise((ok) => { child.once("message", (message) => ok(message.calls)); child.send("calls"); }),
    // Stopped by the handle this script started, never by name.
    stop: async () => {
      if (child.exitCode !== null) return;
      if (child.connected) child.send("exit");
      await Promise.race([gone, sleep(5_000)]);
      if (child.exitCode === null) child.kill();
      await gone;
    },
  };
}

const ageSecs = (roster) => (Date.parse(roster.at) - Date.parse(roster.refreshedAt)) / 1000;
const figures = (roster) => roster.accounts.filter((account) => account.weekly || account.fiveHour).length;

async function measure(bridgeDir) {
  const fixture = mkdtempSync(join(tmpdir(), "meridian-bench-usage-"));
  const bridges = [];
  try {
    buildFixture(fixture);
    const storePath = join(fixture, "data", STORE_FILE);
    const out = {};

    let bridge = await startBridge(bridgeDir, fixture, opts.fail === 1);
    bridges.push(bridge);
    const first = await bridge.get();
    out.firstMs = first.ms;
    out.firstCalls = (await bridge.calls()).length;
    out.accounts = first.roster.accounts.length;
    out.bytes = first.bytes;
    out.warmMs = (await bridge.get()).ms;
    out.warmCalls = (await bridge.calls()).length - out.firstCalls;
    await sleep(300); // the kept reading is written behind the answer
    await bridge.stop();

    out.kept = existsSync(storePath);
    if (opts.store === "missing") rmSync(storePath, { force: true });
    else if (opts.store === "corrupt") writeFileSync(storePath, "{ this is not a reading");
    else if (out.kept) {
      const saved = JSON.parse(readFileSync(storePath, "utf8"));
      const then = new Date(Date.now() - opts["age-min"] * 60_000).toISOString();
      saved.roster.refreshedAt = then;
      saved.roster.at = then;
      writeFileSync(storePath, JSON.stringify(saved));
    }

    bridge = await startBridge(bridgeDir, fixture, opts.fail > 0);
    bridges.push(bridge);
    const restartedAt = Date.now();
    const started = performance.now();
    const answers = await Promise.all(Array.from({ length: opts.tabs }, () => bridge.get()));
    out.restartMs = Math.max(...answers.map((answer) => answer.ms));
    out.restartCallsBefore = (await bridge.calls()).filter((call) => call.at <= restartedAt + out.restartMs).length;
    out.restartAgeSecs = ageSecs(answers[0].roster);
    out.restartFigures = figures(answers[0].roster);
    out.restartStatuses = [...new Set(answers[0].roster.accounts.map((account) => account.status))].join(",");
    let latest = answers[0].roster;
    while (Date.parse(latest.refreshedAt) < restartedAt - 1_000) {
      if (performance.now() - started > 300_000) throw new Error("no fresh reading within 5 minutes");
      await sleep(250);
      latest = (await bridge.get()).roster;
    }
    out.freshMs = performance.now() - started;
    out.freshStatuses = [...new Set(latest.accounts.map((account) => account.status))].join(",");
    out.freshFigures = figures(latest);
    // Three more asks from every tab: a reading just taken must not be taken again.
    for (let i = 0; i < 3; i += 1) await Promise.all(Array.from({ length: opts.tabs }, () => bridge.get()));
    await sleep(500);
    const calls = await bridge.calls();
    out.restartCallsTotal = calls.length;
    const claude = calls.filter((call) => /anthropic/.test(call.host)).map((call) => call.at);
    out.claudeGapMs = claude.length > 1 ? Math.min(...claude.slice(1).map((at, index) => at - claude[index])) : null;
    await bridge.stop();
    return out;
  } finally {
    for (const bridge of bridges) await bridge.stop().catch(() => {});
    rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

console.log(`${opts.accounts} invented accounts, stand-in provider ${opts.latency} ms${opts.fail === 1 ? " then failing" : opts.fail === 2 ? ", failing after the restart" : ""}, ${opts.tabs} tab(s), kept reading ${opts.store === "kept" ? `${opts["age-min"]} min old` : opts.store} at the restart, ${opts.runs} run(s) per build`);
for (const dir of opts.bridge) {
  const runs = [];
  for (let i = 0; i < opts.runs; i += 1) runs.push(await measure(dir));
  const mid = (key) => round1(median(runs.map((run) => run[key])));
  const same = (key) => [...new Set(runs.map((run) => String(run[key])))].join(" | ");
  console.log(`\n${dir}`);
  console.log(`  first ever (nothing kept)        ${mid("firstMs")} ms; provider calls before the answer ${same("firstCalls")}; ${same("accounts")} accounts, ${same("bytes")} bytes`);
  console.log(`  warm                             ${mid("warmMs")} ms; provider calls ${same("warmCalls")}`);
  console.log(`  after a restart                  ${mid("restartMs")} ms to answer every tab; provider calls before the answer ${same("restartCallsBefore")}; reading kept across the restart: ${same("kept")}`);
  console.log(`    the answer                     reading ${mid("restartAgeSecs")} s old; accounts with figures ${same("restartFigures")}; states ${same("restartStatuses")}`);
  console.log(`    fresh reading in place after   ${mid("freshMs")} ms; accounts with figures ${same("freshFigures")}; states ${same("freshStatuses")}`);
  console.log(`    provider calls in total        ${same("restartCallsTotal")}; shortest gap between two Claude calls ${same("claudeGapMs")} ms`);
  console.log(`  runs (after a restart, ms)       ${runs.map((run) => round1(run.restartMs)).join(" / ")}`);
}
