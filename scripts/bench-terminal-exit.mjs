// Measures what a terminal tile sees when the program in it ends by itself: the time from typing `exit`
// to the Runtime's `exit` frame, whether a "[terminal output truncated]" notice was printed, and whether
// the last output arrived (a marker, and a count of the bytes a flood printed just before exiting).
//
// It drives a Runtime you start for the purpose, never one in use. The Runtime's ports are fixed in its
// source, so build a measurement copy on other ports first (change the two port numbers in
// apps/runtime/src/termhost/mod.rs, `cargo build --release`, copy the exe aside, and undo the edit):
//
//   node scripts/bench-terminal-exit.mjs --exe before.exe --exe after.exe --http 18793 --ws 18893
//
// Options:
//   --exe FILE     a Runtime executable; repeat it to compare builds (they run in turn, interleaved)
//   --http N       the HTTP port that build listens on        --ws N   its WebSocket port
//   --runs N       exits per scenario per build (default 6)
//   --only a,b     scenarios to run (default: all that can run here)
//
// Scenarios: cmd, pwsh, powershell, bash (a small last line, then a 300 KB burst, alternating);
// flood (5 MB printed, then exit); slow-viewer (a viewer that never acknowledges); no-viewer (nobody
// watching, the output read back afterwards); neighbour (a terminal started later stays open);
// twenty (20 terminals exiting together); loaded (every CPU
// core busy); outlive and outlive-bash (a background program still printing after the shell exits);
// outlive-wrapper (the same, started through a wrapper that has already ended); detached (a program with
// no console is running when the shell exits).
// The data folders live in a temp folder that is removed at the end. Every process is stopped by its id.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const opts = { exe: [], http: 18793, ws: 18893, runs: 6, only: "" };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  if (name === "exe") opts.exe.push(resolve(value));
  else if (name === "only") opts.only = value;
  else opts[name] = Number(value);
}
if (!opts.exe.length) {
  console.error("give at least one --exe FILE (a Runtime built on the --http and --ws ports)");
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "terminal-exit-bench-"));
for (const dir of ["home", "appdata", "localappdata", "work"]) mkdirSync(join(root, dir));
const work = join(root, "work");
const floodJs = join(work, "flood.js");
const bgJs = join(work, "bg.js");
// Prints `n` bytes as 100-byte lines of '#', then a marker, with blocking writes, and exits.
writeFileSync(floodJs, `const fs=require("fs");let left=Number(process.argv[2]);const line="#".repeat(99)+"\\n";
while(left>0){const lines=Math.min(left/100,640);fs.writeSync(1,line.repeat(lines));left-=lines*100;}
fs.writeSync(1,"END_"+"MARK\\n");`);
// Outlives the shell: records its process id, then prints a line every 20 ms for 4 seconds.
writeFileSync(bgJs, `require("fs").writeFileSync(process.argv[2],String(process.pid));let i=0;
const t=setInterval(()=>{console.log("BG_TICK_"+(i++));if(i>Number(process.argv[3]||200)){clearInterval(t);}},20);`);
// Starts the program above with no console of its own or anyone else's, for 14 seconds, and exits at once.
const detachJs = join(work, "detach.js");
writeFileSync(detachJs, `require("child_process").spawn(process.execPath,[process.argv[2],process.argv[3],"700"],
{detached:true,stdio:"ignore",windowsHide:true}).unref();`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const agent = new http.Agent({ keepAlive: true });
let token = "";

function req(method, path, body) {
  return new Promise((done, fail) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const r = http.request({
      host: "127.0.0.1", port: opts.http, path, method, agent,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "content-length": Buffer.byteLength(data), "x-meridian-client": "cockpit" },
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
    });
    r.on("error", fail);
    r.end(data);
  });
}

async function startRuntime(exe) {
  const env = { ...process.env, USERPROFILE: join(root, "home"), HOME: join(root, "home"), APPDATA: join(root, "appdata"), LOCALAPPDATA: join(root, "localappdata") };
  const child = spawn(exe, [], { env, stdio: "ignore", windowsHide: true });
  let up = false;
  for (let i = 0; i < 1500 && !up; i++) {
    try { up = (await req("GET", "/health")).status === 200; } catch { await sleep(10); }
  }
  if (!up) { child.kill(); throw new Error(`${exe} did not answer on port ${opts.http}`); }
  token = readFileSync(join(root, "appdata", "com.smelterlabs.meridian", "daemon-token"), "utf8").trim();
  return async () => { child.kill(); await sleep(300); };
}

const write = (id, data) => req("POST", "/pty/write", { id, data, viewer: "bench", viewer_version: 1 });
const closeSession = (id) => req("POST", "/pty/close", { id });
async function startSession(id, program) {
  const r = await req("POST", "/pty/start", { id, program, cwd: work, model: "", effort: "", permission_mode: "", resume: "", rows: 40, cols: 120, kickoff: "", viewer: "bench", viewer_version: 1 });
  if (r.status !== 200) throw new Error(`start ${program} failed: ${r.status} ${r.text}`);
}

/** A WebSocket client for text frames that sends each one at once (TCP_NODELAY), as a browser does. */
class TextSocket {
  constructor(port, path) {
    this.readyState = 0;
    this.pending = Buffer.alloc(0);
    this.parts = [];
    let upgraded = false;
    const sock = (this.sock = net.connect({ host: "127.0.0.1", port }));
    sock.setNoDelay(true);
    sock.on("connect", () => sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    sock.on("data", (chunk) => {
      this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
      if (!upgraded) {
        const end = this.pending.indexOf("\r\n\r\n");
        if (end < 0) return;
        const accepted = this.pending.subarray(0, 12).toString() === "HTTP/1.1 101";
        this.pending = this.pending.subarray(end + 4);
        if (!accepted) { sock.destroy(); this.onerror?.(); return; }
        upgraded = true;
        this.readyState = 1;
        this.onopen?.();
      }
      this.read();
    });
    sock.on("error", () => this.onerror?.());
    sock.on("close", () => { this.readyState = 3; });
  }
  read() {
    for (;;) {
      const b = this.pending;
      if (b.length < 2) return;
      let len = b[1] & 0x7f, at = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); at = 10; }
      if (b.length < at + len) return;
      const body = b.subarray(at, at + len), op = b[0] & 0x0f, last = (b[0] & 0x80) !== 0;
      this.pending = b.subarray(at + len);
      if (op === 8) { this.sock.end(); return; }
      if (op === 9) { this.frame(10, body); continue; }
      if (op > 1) continue;
      this.parts.push(body);
      if (last) { const text = Buffer.concat(this.parts).toString("utf8"); this.parts = []; this.onmessage?.({ data: text }); }
    }
  }
  frame(op, body) {
    let head;
    if (body.length < 126) { head = Buffer.alloc(6); head[1] = 0x80 | body.length; }
    else { head = Buffer.alloc(8); head[1] = 0x80 | 126; head.writeUInt16BE(body.length, 2); }
    head[0] = 0x80 | op; // a zero mask key leaves the payload as it is
    this.sock.write(Buffer.concat([head, body]));
  }
  send(text) { this.frame(1, Buffer.from(text, "utf8")); }
  close() { try { this.frame(8, Buffer.alloc(0)); } catch {} this.sock.end(); }
}

/** One viewer connection. `ack` false is a viewer that never acknowledges output. */
function openViewer(ids, { ack = true } = {}) {
  const ws = new TextSocket(opts.ws, `/termhost-ws?token=${token}`);
  const v = { ws, s: new Map(), lastData: now() };
  const state = (id) => {
    if (!v.s.has(id)) v.s.set(id, { text: "", hashes: 0, ticks: 0, exitAt: 0, dataAfterExit: 0, truncated: false });
    return v.s.get(id);
  };
  v.state = state;
  v.sub = (list) => ws.send(JSON.stringify({ kind: "sub", ids: list, flowVersion: 1 }));
  v.open = new Promise((done, fail) => {
    ws.onopen = () => { v.sub(ids); done(); };
    ws.onerror = () => fail(new Error("viewer connection failed"));
  });
  ws.onmessage = (ev) => {
    const f = JSON.parse(ev.data);
    if (f.kind === "exit") { const st = state(f.id); if (!st.exitAt) st.exitAt = now(); return; }
    if (f.kind !== "data") return;
    const st = state(f.id);
    const bytes = Buffer.from(f.b64, "base64");
    v.lastData = now();
    if (st.exitAt && !f.replay) st.dataAfterExit++;
    // A viewer attached while the console starts answers its cursor query, as the tile's terminal does.
    if (bytes.includes("\x1b[6n")) write(f.id, "\x1b[1;1R").catch(() => {});
    for (const b of bytes) if (b === 35) st.hashes++;
    st.text = (st.text + bytes.toString("latin1")).slice(-6000);
    if (st.text.includes("output truncated")) st.truncated = true;
    if (ack && bytes.length && f.end != null && ws.readyState === 1) {
      ws.send(JSON.stringify({ kind: "ack", id: f.id, end: f.end, flowVersion: 1, generation: f.generation, subscription: f.subscription }));
    }
  };
  return v;
}

/** Wait until the shell has printed its prompt and gone quiet. */
async function settle(viewer, quietMs = 500, maxMs = 20000) {
  const t = now();
  viewer.lastData = now();
  while (now() - t < maxMs && now() - viewer.lastData < quietMs) await sleep(25);
}
async function waitExit(st, maxMs = 15000) {
  const t = now();
  while (!st.exitAt && now() - t < maxMs) await sleep(2);
}

const unixPath = (p) => p.replace(/\\/g, "/");
const lines = {
  cmd: { small: "echo TAIL_^MARK& exit\r", burst: (n) => `node "${floodJs}" ${n} & exit\r` },
  pwsh: { small: "'TAIL_'+'MARK'; exit\r", burst: (n) => `node '${floodJs}' ${n}; exit\r` },
  powershell: { small: "'TAIL_'+'MARK'; exit\r", burst: (n) => `node '${floodJs}' ${n}; exit\r` },
  bash: { small: 'echo TAIL_""MARK; exit\r', burst: (n) => `node '${unixPath(floodJs)}' ${n}; exit\r` },
};

function newResult() {
  return { ms: [], smallMs: [], burstMs: [], truncated: 0, tailArrived: 0, bytesExpected: 0, bytesArrived: 0, dataAfterExit: 0, extra: {} };
}
function record(res, st, t0, burstBytes) {
  const ms = st.exitAt ? Math.round(st.exitAt - t0) : -1;
  res.ms.push(ms);
  (burstBytes ? res.burstMs : res.smallMs).push(ms);
  if (st.truncated) res.truncated++;
  if (st.text.includes(burstBytes ? "END_MARK" : "TAIL_MARK")) res.tailArrived++;
  res.bytesExpected += burstBytes * 0.99;
  res.bytesArrived += st.hashes;
  res.dataAfterExit += st.dataAfterExit;
}

/** One exit in `shell`. burstBytes 0 prints one short last line instead. */
async function oneExit(res, id, shell, burstBytes, { ack = true } = {}) {
  const viewer = openViewer([id], { ack });
  await viewer.open;
  await startSession(id, shell);
  await settle(viewer);
  const st = viewer.state(id);
  st.hashes = 0;
  const t0 = now();
  await write(id, burstBytes ? lines[shell].burst(burstBytes) : lines[shell].small);
  await waitExit(st);
  await sleep(200);
  record(res, st, t0, burstBytes);
  await closeSession(id);
  viewer.ws.close();
}

const scenarios = {
  async shell(res, tag, shell) {
    for (let i = 0; i < opts.runs; i++) await oneExit(res, `${tag}-${i}`, shell, i % 2 ? 300000 : 0);
  },
  async flood(res, tag) {
    for (let i = 0; i < opts.runs; i++) await oneExit(res, `${tag}-${i}`, "cmd", 5000000);
  },
  async "slow-viewer"(res, tag) {
    for (let i = 0; i < opts.runs; i++) await oneExit(res, `${tag}-${i}`, "cmd", 300000, { ack: false });
  },
  async "no-viewer"(res, tag) {
    for (let i = 0; i < opts.runs; i++) {
      const id = `${tag}-${i}`;
      // Subscribed to another id: exit frames still arrive, and nobody is viewing this terminal.
      const viewer = openViewer(["nobody"]);
      await viewer.open;
      await startSession(id, "cmd");
      await sleep(1500);
      const st = viewer.state(id);
      const t0 = now();
      await write(id, lines.cmd.burst(100000));
      await waitExit(st);
      await sleep(200);
      const liveFramesAfterExit = st.dataAfterExit;
      viewer.sub([id]); // reattach to the exited terminal and read its output back
      await sleep(400);
      st.dataAfterExit = liveFramesAfterExit; // what the reattach replays is not live output
      record(res, st, t0, 100000);
      await closeSession(id);
      viewer.ws.close();
    }
  },
  async neighbour(res, tag) {
    // Another terminal, started after the one that exits, stays open throughout.
    for (let i = 0; i < opts.runs; i++) {
      const id = `${tag}-${i}`, other = `${tag}-${i}-open`;
      const viewer = openViewer([id, other]);
      await viewer.open;
      await startSession(id, "cmd");
      await startSession(other, "cmd");
      await settle(viewer);
      const st = viewer.state(id);
      st.hashes = 0;
      const t0 = now();
      await write(id, i % 2 ? lines.cmd.burst(300000) : lines.cmd.small);
      await waitExit(st);
      await sleep(200);
      record(res, st, t0, i % 2 ? 300000 : 0);
      await closeSession(id);
      await closeSession(other);
      viewer.ws.close();
    }
  },
  async twenty(res, tag) {
    const rounds = Math.max(1, Math.round(opts.runs / 3));
    for (let r = 0; r < rounds; r++) {
      const ids = Array.from({ length: 20 }, (_, i) => `${tag}-${r}-${i}`);
      const viewer = openViewer(ids);
      await viewer.open;
      for (const id of ids) await startSession(id, "cmd");
      await settle(viewer, 800);
      const starts = new Map();
      await Promise.all(ids.map((id) => { starts.set(id, now()); return write(id, lines.cmd.small); }));
      for (const id of ids) await waitExit(viewer.state(id));
      await sleep(200);
      for (const id of ids) record(res, viewer.state(id), starts.get(id), 0);
      for (const id of ids) await closeSession(id);
      viewer.ws.close();
    }
  },
  async loaded(res, tag) {
    const burners = cpus().map(() => spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore", windowsHide: true }));
    try {
      await sleep(500);
      for (let i = 0; i < opts.runs; i++) await oneExit(res, `${tag}-${i}`, "cmd", i % 2 ? 300000 : 0);
    } finally {
      for (const b of burners) b.kill();
    }
  },
  async outlive(res, tag, kind = "cmd") {
    const shell = kind === "bash" ? "bash" : "cmd";
    res.extra = { ticksSeen: [], aliveAfterExit: 0, aliveAfterClose: 0 };
    for (let i = 0; i < opts.runs; i++) {
      const id = `${tag}-${i}`;
      const pidFile = join(work, `${id}.pid`);
      const viewer = openViewer([id]);
      await viewer.open;
      await startSession(id, shell);
      await settle(viewer);
      const st = viewer.state(id);
      const t0 = now();
      await write(id, {
        cmd: `start /b node "${bgJs}" "${pidFile}" & exit\r`,
        bash: `node '${unixPath(bgJs)}' '${unixPath(pidFile)}' & exit\r`,
        // The inner shell starts the program and ends at once, so nothing links the program to the shell that exits.
        wrapper: `start /b cmd /c start /b node "${bgJs}" "${pidFile}" & exit\r`,
        // A program with no console, started five seconds before the exit (the exit time includes that wait).
        detached: `node "${detachJs}" "${bgJs}" "${pidFile}" & ping -n 6 127.0.0.1 >nul & exit\r`,
      }[kind]);
      await waitExit(st);
      await sleep(300);
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      res.ms.push(st.exitAt ? Math.round(st.exitAt - t0) : -1);
      if (st.truncated) res.truncated++;
      res.dataAfterExit += st.dataAfterExit;
      res.extra.ticksSeen.push((st.text.match(/BG_TICK_/g) || []).length);
      if (pid && alive()) res.extra.aliveAfterExit++;
      await closeSession(id);
      await sleep(700);
      if (pid && alive()) { res.extra.aliveAfterClose++; try { process.kill(pid); } catch {} }
      viewer.ws.close();
    }
  },
};

const haveShell = (shell) => spawnSync("where", [shell === "bash" ? "git" : shell], { stdio: "ignore" }).status === 0;
const plan = [];
for (const shell of ["cmd", "pwsh", "powershell", "bash"]) {
  if (haveShell(shell)) plan.push([shell, (res, tag) => scenarios.shell(res, tag, shell)]);
}
for (const name of ["flood", "slow-viewer", "no-viewer", "neighbour", "twenty", "loaded", "outlive"]) plan.push([name, scenarios[name]]);
if (haveShell("bash")) plan.push(["outlive-bash", (res, tag) => scenarios.outlive(res, tag, "bash")]);
plan.push(["outlive-wrapper", (res, tag) => scenarios.outlive(res, tag, "wrapper")]);
plan.push(["detached", (res, tag) => scenarios.outlive(res, tag, "detached")]);
const only = opts.only ? opts.only.split(",") : null;
const chosen = plan.filter(([name]) => !only || only.includes(name));

const results = new Map(); // scenario -> build index -> result
let failed = false;
try {
  for (const [name, run] of chosen) {
    results.set(name, opts.exe.map(() => newResult()));
    for (let b = 0; b < opts.exe.length; b++) {
      const stop = await startRuntime(opts.exe[b]);
      try {
        await run(results.get(name)[b], `${name}-${b}`);
      } catch (e) {
        failed = true;
        console.error(`${name} on build ${b + 1}: ${e.message}`);
      } finally {
        await stop();
      }
    }
    opts.exe.forEach((_, b) => {
      const r = results.get(name)[b];
      console.log(JSON.stringify({
        scenario: name, build: b + 1, exits: r.ms.length, exitMsMedian: median(r.ms), exitMsMin: Math.min(...r.ms), exitMsMax: Math.max(...r.ms),
        ...(r.smallMs.length && r.burstMs.length ? { shortLineMs: r.smallMs, burstMs: r.burstMs } : {}),
        truncatedNotices: r.truncated, lastOutputArrived: r.tailArrived, burstBytesExpected: r.bytesExpected, burstBytesArrived: r.bytesArrived,
        dataFramesAfterExit: r.dataAfterExit, ...r.extra,
      }));
    });
  }
} finally {
  await sleep(300);
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
process.exit(failed ? 1 : 0);
