// Measures how a terminal's viewer changes how fast the PROGRAM in that terminal runs: a program prints
// a known amount of text while a viewer acknowledges at once, once per screen refresh, on a hidden tab's
// timer, slowly, over a slow link, or not at all (a frozen page that still holds its connection).
//
// Nothing here touches a running Meridian. It starts a scratch Runtime with its own data and home folders.
// The Runtime's two ports are fixed in its source, so the scratch Runtime must be a measurement build with
// other ports: copy apps/runtime somewhere, change the two port numbers in src/termhost/mod.rs (and the one
// in src/fleet_bus/mod.rs), `cargo build --release`, and never commit that copy.
//
//   node scripts/bench-frozen-viewer.mjs --exe <measurement runtime> --http 18766 --ws 18866
//
// Options:
//   --exe PATH        a measurement Runtime; repeat it to compare builds, run in turn (required)
//   --http N --ws N   the ports that build listens on (required; 8750 and 8850 are refused)
//   --cases a,b,...   default: none,instant,frame,hidden,ack300,ack600,never,frozen
//                     also: wake (freezes after 1 MiB, wakes --wake-s later), link<N> (a healthy viewer
//                     over an N Mbit/s link: link5, link1, link0.25), twenty (twenty terminals, one with a
//                     frozen viewer; key echo on the others), memory (--memory-mb through a terminal with
//                     --frozen-viewers frozen viewers)
//   --mb N            megabytes the program prints (default 5)
//   --runs N          runs per case and build; times are medians over the runs (default 3)
//   --limit-s N       give up on a program after N seconds and report how far it got (default 30)
//   --wake-mb N  --wake-s N         the wake case (defaults 600 and 30)
//   --memory-mb N  --frozen-viewers N   the memory case (defaults 1024 and 1)
//
// Reported per case: whether the program finished and in how long, the bytes the Runtime had read from it
// (a count, which machine load does not change), what the viewer received, how often it was resynchronised
// from the replay ring, whether its stream had a gap, the longest it went between two acknowledgements that
// moved its cursor, its largest frame, and the Runtime's peak memory.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const opts = { exe: [], http: 0, ws: 0, cases: "none,instant,frame,hidden,ack300,ack600,never,frozen", mb: 5, runs: 3, "limit-s": 30, "wake-mb": 600, "wake-s": 30, "memory-mb": 1024, "frozen-viewers": 1 };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  if (name === "exe") opts.exe.push(value);
  else if (name === "cases") opts.cases = value;
  else opts[name] = Number(value);
}
if (!opts.exe.length || !opts.http || !opts.ws) {
  console.error("--exe, --http and --ws are required (see the top of this file)");
  process.exit(2);
}
if (opts.http === 8750 || opts.ws === 8850) {
  console.error("those are the ports of a Runtime in use: build a measurement copy on other ports");
  process.exit(2);
}

const MARK = "FLOOD_DONE_MARK";
const SHELL = process.platform === "win32" ? "cmd" : "sh";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const now = () => performance.now();
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const percentile = (list, p) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))];
const agent = new http.Agent({ keepAlive: true });

const scratch = mkdtempSync(join(tmpdir(), "bench-frozen-viewer-"));
const floodScript = join(scratch, "flood.js");
writeFileSync(
  floodScript,
  `const fs = require("fs");
const total = Number(process.argv[2]) * 1048576, out = process.argv[3];
const chunk = Buffer.from(("abcdefghijklmnopqrstuvwxyz0123456789 ".repeat(3).slice(0, 99) + "\\n").repeat(160));
const t0 = Date.now(); let sent = 0;
while (sent < total) { let off = 0; while (off < chunk.length) { try { off += fs.writeSync(1, chunk, off); } catch (e) { if (e.code !== "EAGAIN") throw e; } } sent += chunk.length; }
const ms = Date.now() - t0;
fs.writeSync(1, "\\n${MARK}\\n");
fs.writeFileSync(out, JSON.stringify({ bytes: sent, ms }));
`,
);

// ---- scratch Runtime ----------------------------------------------------------------------------------
function request(rt, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port: opts.http, path, method, agent, headers: { authorization: `Bearer ${rt?.token ?? ""}`, "content-type": "application/json", "content-length": Buffer.byteLength(data), "x-meridian-client": "cockpit" } },
      (res) => {
        const parts = [];
        res.on("data", (part) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString() }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

async function startRuntime(exe) {
  const home = mkdtempSync(join(scratch, "rt-"));
  for (const dir of ["home", "appdata", "localappdata"]) mkdirSync(join(home, dir));
  const env = { ...process.env, USERPROFILE: join(home, "home"), HOME: join(home, "home"), APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata") };
  const child = spawn(exe, [], { env, stdio: "ignore", windowsHide: true });
  const rt = { child, home, token: "" };
  let up = false;
  for (let i = 0; i < 500 && !up; i++) {
    try {
      up = (await request(rt, "GET", "/health")).status === 200;
    } catch {
      await sleep(10);
    }
  }
  if (!up) {
    child.kill();
    throw new Error(`${exe} did not answer on port ${opts.http}`);
  }
  rt.token = readFileSync(join(home, "appdata", "com.smelterlabs.meridian", "daemon-token"), "utf8").trim();
  return rt;
}

function peakMemoryMb(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).PeakWorkingSet64`], { encoding: "utf8" });
      return Math.round(Number(out.trim()) / 1048576);
    }
    return Math.round(Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024);
  } catch {
    return null;
  }
}

async function stopRuntime(rt) {
  try {
    await request(rt, "POST", "/daemon/shutdown?force=1", {});
  } catch {}
  await sleep(300);
  try {
    rt.child.kill();
  } catch {}
  await sleep(200);
  try {
    rmSync(rt.home, { recursive: true, force: true });
  } catch {}
}

async function startTerminal(rt, id) {
  const res = await request(rt, "POST", "/pty/start", { id, program: SHELL, cwd: scratch, model: "", effort: "", permission_mode: "", resume: "", rows: 40, cols: 120, kickoff: "", viewer: "bench", viewer_version: 1 });
  if (res.status !== 200) throw new Error(`start failed ${res.status} ${res.text}`);
}
const type = (rt, id, data) => request(rt, "POST", "/pty/write", { id, data, viewer: "bench", viewer_version: 1 });

// ---- a viewer -----------------------------------------------------------------------------------------
// A WebSocket text client on a plain socket, so a viewer can stop reading (a frozen page) and start again.
class Socket {
  constructor(port, path) {
    this.open = false;
    this.buf = Buffer.alloc(0);
    this.parts = [];
    this.onmessage = () => {};
    this.sock = net.connect({ host: "127.0.0.1", port });
    this.sock.setNoDelay(true);
    this.sock.on("error", () => {});
    this.ready = new Promise((resolve, reject) => {
      this.sock.on("connect", () => this.sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
      this.sock.on("data", (data) => {
        this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
        if (!this.open) {
          const head = this.buf.indexOf("\r\n\r\n");
          if (head < 0) return;
          if (!this.buf.subarray(0, 12).toString().startsWith("HTTP/1.1 101")) return reject(new Error("the terminal socket refused the connection"));
          this.buf = this.buf.subarray(head + 4);
          this.open = true;
          resolve();
        }
        this.parse();
      });
    });
  }
  parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        off = 10;
      }
      if (b.length < off + len) return;
      const payload = b.subarray(off, off + len);
      this.buf = b.subarray(off + len);
      const op = b[0] & 0x0f;
      if (op === 8) return void this.sock.end();
      if (op === 9) this.frame(10, payload);
      if (op === 1 || op === 0) {
        this.parts.push(payload);
        if (b[0] & 0x80) {
          const text = Buffer.concat(this.parts).toString("utf8");
          this.parts = [];
          this.onmessage(text);
        }
      }
    }
  }
  frame(op, payload) {
    if (this.sock.destroyed) return;
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.alloc(6);
      head[1] = 0x80 | len;
    } else {
      head = Buffer.alloc(8);
      head[1] = 0x80 | 126;
      head.writeUInt16BE(len, 2);
    }
    head[0] = 0x80 | op; // the mask key is left as zeros, which sends the payload unchanged
    this.sock.write(Buffer.concat([head, payload]));
  }
  send(value) {
    this.frame(1, Buffer.from(JSON.stringify(value), "utf8"));
  }
}

/** ack: instant | frame (next screen refresh) | hidden (64 KiB or a 250 ms timer, as the page's write
 * batching does) | never | a number of milliseconds between acknowledgements. */
async function openViewer(rt, ids, ack, port = opts.ws) {
  const socket = new Socket(port, `/termhost-ws?token=${rt.token}`);
  const v = { socket, liveBytes: 0, replayBytes: 0, frames: 0, resyncs: 0, gaps: 0, lastAckAt: 0, lastAckEnd: 0, longestAckGapMs: 0, largestFrame: 0, cursor: new Map(), tail: new Map(), onData: null, timer: null };
  const sendAck = (f) => {
    if (!f || f.end == null) return;
    const at = now();
    if (v.lastAckAt && f.end > v.lastAckEnd) v.longestAckGapMs = Math.max(v.longestAckGapMs, at - v.lastAckAt);
    if (f.end > v.lastAckEnd) {
      v.lastAckAt = at;
      v.lastAckEnd = f.end;
    }
    socket.send({ kind: "ack", id: f.id, end: f.end, flowVersion: 1, generation: f.generation, subscription: f.subscription });
  };
  let queued = 0;
  let last = null;
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    queued = 0;
    sendAck(last);
    last = null;
  };
  if (typeof ack === "number") v.timer = setInterval(flush, ack);
  socket.onmessage = (text) => {
    const f = JSON.parse(text);
    if (f.kind === "resync") return void v.resyncs++;
    if (f.kind !== "data") return;
    const bytes = Buffer.from(f.b64, "base64");
    if (f.end != null) {
      const at = v.cursor.get(f.id);
      if (f.replay) v.replayBytes += bytes.length;
      else {
        v.liveBytes += bytes.length;
        v.frames++;
        v.largestFrame = Math.max(v.largestFrame, bytes.length);
        if (at !== undefined && f.end - bytes.length > at) v.gaps++;
      }
      v.cursor.set(f.id, f.end);
    }
    v.tail.set(f.id, Buffer.concat([v.tail.get(f.id) ?? Buffer.alloc(0), bytes]).subarray(-4096));
    // A viewer attached while the console starts must answer its cursor query, as a terminal does.
    if (bytes.includes("\x1b[6n")) type(rt, f.id, "\x1b[1;1R").catch(() => {});
    v.onData?.(f.id, bytes, f);
    if (!bytes.length || ack === "never") return;
    if (ack === "instant") return sendAck(f);
    last = f;
    if (typeof ack === "number") return;
    queued += bytes.length;
    if (queued >= 65536) return flush();
    if (scheduled) return;
    scheduled = true;
    setTimeout(flush, ack === "frame" ? 16 : 250);
  };
  v.freeze = () => socket.sock.pause();
  v.wake = () => socket.sock.resume();
  v.close = () => {
    clearInterval(v.timer);
    socket.sock.destroy();
  };
  await socket.ready;
  socket.send({ kind: "sub", ids, flowVersion: 1 });
  await sleep(300);
  return v;
}

/** How many bytes the Runtime has read from the terminal's program. */
async function outputCursor(rt, id) {
  const probe = await openViewer(rt, [id], "never");
  await sleep(300);
  probe.close();
  return probe.cursor.get(id) ?? 0;
}

/** A forwarder that lets `mbit` megabits a second through in each direction. */
function slowLink(mbit, target) {
  const bytesPerMs = (mbit * 125000) / 1000;
  const server = net.createServer((a) => {
    const b = net.connect({ host: "127.0.0.1", port: target });
    const pipe = (from, to) => {
      let queue = Buffer.alloc(0);
      let ended = false;
      // Paid out by the clock, not by the tick, so a late timer does not make the link slower than asked.
      let last = performance.now();
      let allowance = 0;
      const tick = setInterval(() => {
        const at = performance.now();
        allowance = queue.length ? Math.min(allowance + (at - last) * bytesPerMs, 65536) : 0;
        last = at;
        const send = Math.floor(allowance);
        if (queue.length && send > 0) {
          to.write(queue.subarray(0, send));
          allowance -= Math.min(send, queue.length);
          queue = queue.subarray(send);
          if (queue.length < 4096) from.resume();
        } else if (!queue.length && ended) {
          clearInterval(tick);
          to.end();
        }
      }, 10);
      from.on("data", (data) => {
        queue = Buffer.concat([queue, data]);
        if (queue.length >= 4096) from.pause();
      });
      from.on("end", () => (ended = true));
      from.on("error", () => to.destroy());
      from.on("close", () => {
        clearInterval(tick);
        to.destroy();
      });
    };
    a.setNoDelay(true);
    b.setNoDelay(true);
    b.on("error", () => a.destroy());
    pipe(a, b);
    pipe(b, a);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, close: () => server.close() })));
}

// ---- cases --------------------------------------------------------------------------------------------
let serial = 0;
async function flood(rt, id, mb, limitMs) {
  const out = join(scratch, `flood-${++serial}.json`);
  const t0 = now();
  await type(rt, id, `node "${floodScript}" ${mb} "${out}"\r`);
  return {
    t0,
    done: async () => {
      while (!existsSync(out) && now() - t0 < limitMs) await sleep(25);
      if (!existsSync(out)) return null;
      await sleep(100);
      return JSON.parse(readFileSync(out, "utf8")).ms;
    },
  };
}

async function runCase(exe, name) {
  const rt = await startRuntime(exe);
  const limitMs = opts["limit-s"] * 1000;
  const id = `bench-${name}`;
  const row = {};
  let link = null;
  const viewers = [];
  try {
    await startTerminal(rt, id);
    await sleep(1200);
    if (name === "twenty") return await twenty(rt, id, row, viewers, limitMs);
    const ack = name.startsWith("link") ? "frame" : { none: null, instant: "instant", frame: "frame", hidden: "hidden", ack300: 300, ack600: 600, never: "never", frozen: "never", wake: "instant", memory: "never" }[name];
    if (ack === undefined) throw new Error(`unknown case ${name}`);
    if (name.startsWith("link")) link = await slowLink(Number(name.slice(4)), opts.ws);
    const count = name === "memory" ? opts["frozen-viewers"] : ack === null ? 0 : 1;
    for (let i = 0; i < count; i++) viewers.push(await openViewer(rt, [id], ack, link?.port));
    const viewer = viewers[0];
    if (name === "frozen" || name === "memory") for (const each of viewers) each.freeze();
    const mb = name === "wake" ? opts["wake-mb"] : name === "memory" ? opts["memory-mb"] : opts.mb;
    let wokeAt = 0;
    let resyncAt = 0;
    let settled = null;
    if (name === "wake") {
      viewer.onData = () => {
        if (wokeAt && !resyncAt && viewer.resyncs) resyncAt = now();
        if (wokeAt || viewer.liveBytes < 1048576 || viewer.frozenAt) return;
        viewer.frozenAt = now();
        viewer.freeze();
        setTimeout(() => {
          wokeAt = now();
          viewer.wake();
          setTimeout(() => (settled = { resyncs: viewer.resyncs, gaps: viewer.gaps }), 3000);
        }, opts["wake-s"] * 1000);
      };
    }
    const run = await flood(rt, id, mb, name === "wake" ? Math.max(limitMs, 600000) : limitMs);
    const ms = await run.done();
    const waited = now() - run.t0;
    row.finished = ms !== null;
    row.programMs = ms;
    if (name === "wake") {
      while (!settled) await sleep(100);
      await sleep(500);
      const end = await outputCursor(rt, id);
      row.resyncsOnWaking = settled.resyncs;
      row.msFromWakeToResync = resyncAt ? Math.round(resyncAt - wokeAt) : null;
      row.resyncsAfterSettling = viewer.resyncs - settled.resyncs;
      row.gapsAfterSettling = viewer.gaps - settled.gaps;
      row.screenAtEnd = viewer.cursor.get(id) === end && viewer.tail.get(id).includes(MARK) ? "current" : "STALE";
    } else {
      const end = await outputCursor(rt, id);
      row.runtimeReadKB = Math.round(end / 1024);
      if (!row.finished) row.kbPerSecond = Math.round(end / 1024 / (waited / 1000));
      if (viewer) {
        if (name.startsWith("link")) {
          // How long after the program started the viewer has the end of its output.
          const until = now() + limitMs;
          while ((viewer.cursor.get(id) ?? 0) < end && now() < until) await sleep(100);
          row.viewerCurrentAfterMs = (viewer.cursor.get(id) ?? 0) >= end ? Math.round(now() - run.t0) : null;
        }
        await sleep(300);
        row.viewerLiveKB = Math.round(viewer.liveBytes / 1024);
        row.resyncs = viewer.resyncs;
        row.gaps = viewer.gaps;
        row.longestAckGapMs = Math.round(viewer.longestAckGapMs);
        row.largestFrameKB = Math.round(viewer.largestFrame / 1024);
      }
    }
    row.peakMemoryMB = peakMemoryMb(rt.child.pid);
    return row;
  } finally {
    for (const each of viewers) each.close();
    link?.close();
    await stopRuntime(rt);
  }
}

// Twenty terminals: one floods under a frozen viewer, a live viewer watches the rest. Typed keys go to
// the others in turn; the time until the viewer sees each one echoed is what a person would feel.
async function twenty(rt, floodId, row, viewers, limitMs) {
  const others = [];
  for (let i = 0; i < 19; i++) {
    others.push(`bench-other-${i}`);
    await startTerminal(rt, others[i]);
  }
  await sleep(1500);
  const live = await openViewer(rt, others, "instant");
  const frozen = await openViewer(rt, [floodId], "never");
  viewers.push(live, frozen);
  frozen.freeze();
  let waiting = null;
  live.onData = (id, bytes) => {
    if (waiting && id === waiting.id && bytes.includes(waiting.token)) waiting.seen(now());
  };
  const echoes = [];
  const run = await flood(rt, floodId, opts.mb, limitMs);
  let finished = null;
  run.done().then((ms) => (finished = { ms }));
  const until = now() + Math.min(limitMs, 8000);
  for (let n = 0; now() < until; n++) {
    const id = others[n % others.length];
    const token = `k${n}q`;
    const seen = new Promise((resolve) => (waiting = { id, token, seen: resolve }));
    const sent = now();
    await type(rt, id, token);
    const at = await Promise.race([seen, sleep(5000).then(() => null)]);
    echoes.push(at === null ? 5000 : at - sent);
    await sleep(40);
  }
  while (!finished) await sleep(50);
  row.finished = finished.ms !== null;
  row.programMs = finished.ms;
  row.runtimeReadKB = Math.round((await outputCursor(rt, floodId)) / 1024);
  row.keysEchoed = echoes.length;
  row.echoMedianMs = Math.round(median(echoes) * 10) / 10;
  row.echoP95Ms = Math.round(percentile(echoes, 0.95) * 10) / 10;
  row.echoMaxMs = Math.round(Math.max(...echoes) * 10) / 10;
  return row;
}

const table = [];
try {
  for (const name of opts.cases.split(",")) {
    for (const [build, exe] of opts.exe.entries()) {
      const rows = [];
      for (let i = 0; i < opts.runs; i++) rows.push(await runCase(exe, name));
      const times = rows.map((row) => row.programMs).filter((ms) => ms !== null);
      const summary = { case: name, build: build + 1, finished: `${times.length}/${rows.length}`, programMs: times.length ? median(times) : null, allMs: rows.map((row) => row.programMs ?? "unfinished").join(" ") };
      for (const key of Object.keys(rows[0])) if (!(key in summary)) summary[key] = typeof rows[0][key] === "number" ? median(rows.map((row) => row[key]).filter((value) => value != null)) : rows.map((row) => row[key]).join(" ");
      table.push(summary);
      console.log(JSON.stringify(summary));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.table(table);
process.exit(0);
