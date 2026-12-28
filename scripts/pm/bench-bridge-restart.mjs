#!/usr/bin/env node
// Times a Bridge restart from the outside: asks a Bridge to restart (POST /deploy/restart-bridge, the call
// behind the Restart Bridge button and the restart after a Bridge build) and reports, per run, how long
// until a Bridge answers /health again and how long the port was closed.
//
//   node scripts/pm/bench-bridge-restart.mjs --port 18931 --token-file <app data>/daemon-token [--runs 5]
//
// Point it at a scratch Bridge, never at one in use: every run restarts it. A scratch Bridge needs its own
// MERIDIAN_BRIDGE_PORT, MERIDIAN_APP_DATA, MERIDIAN_TASK_HOME, home folder and LOCALAPPDATA, and, to go
// through the service launcher, its own copy of the checkout whose scripts name that port. The default
// port is refused unless --allow-default-port is given.
import { readFileSync } from "node:fs";
import net from "node:net";

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const port = Number(value("port", ""));
const runs = Number(value("runs", "5"));
const tokenFile = value("token-file", "");
if (!Number.isInteger(port) || port <= 0 || !tokenFile || !Number.isInteger(runs) || runs < 1) {
  console.error("usage: bench-bridge-restart.mjs --port <port> --token-file <daemon-token> [--runs 5]");
  process.exit(2);
}
if (port === 8740 && !args.includes("--allow-default-port")) {
  console.error("Port 8740 is the default Bridge. This restarts the Bridge on every run; use a scratch one.");
  process.exit(2);
}
const base = `http://127.0.0.1:${port}`;
const token = readFileSync(tokenFile, "utf8").trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) / 2)];

function portOpen() {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const end = (open) => { socket.destroy(); done(open); };
    socket.setTimeout(250, () => end(false));
    socket.on("connect", () => end(true));
    socket.on("error", () => end(false));
  });
}

async function healthy() {
  try {
    return (await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) })).status === 200;
  } catch {
    return false;
  }
}

async function oneRestart() {
  if (!(await healthy())) throw new Error(`No Bridge answers ${base}/health.`);
  const started = performance.now();
  let closedMs = 0;
  let sawClosed = false;
  let last = started;
  let wasClosed = false;
  let watching = true;
  const watch = (async () => {
    while (watching) {
      const open = await portOpen();
      const now = performance.now();
      if (wasClosed) closedMs += now - last;
      if (!open) sawClosed = true;
      wasClosed = !open;
      last = now;
      await sleep(10);
    }
  })();
  const asked = await fetch(`${base}/deploy/restart-bridge`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (asked.status !== 200) {
    watching = false;
    await watch;
    throw new Error(`The Bridge refused the restart (${asked.status}): ${await asked.text()}`);
  }
  let backMs = null;
  while (performance.now() - started < 180_000) {
    if (sawClosed && await healthy()) { backMs = performance.now() - started; break; }
    await sleep(15);
  }
  watching = false;
  await watch;
  if (backMs === null) throw new Error("The Bridge did not answer /health again within three minutes.");
  return { backS: backMs / 1000, closedS: closedMs / 1000 };
}

const results = [];
for (let run = 1; run <= runs; run++) {
  const result = await oneRestart();
  results.push(result);
  console.log(`run ${run}: answering again after ${result.backS.toFixed(2)} s, port closed for ${result.closedS.toFixed(2)} s`);
  // A restart through the script goes on checking readiness after the Bridge is back; let it finish.
  await sleep(result.backS > 5 ? 12_000 : 3_000);
}
console.log(`median of ${runs}: answering again after ${median(results.map((r) => r.backS)).toFixed(2)} s, port closed for ${median(results.map((r) => r.closedS)).toFixed(2)} s`);
