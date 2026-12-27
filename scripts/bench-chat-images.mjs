// Measures what a chat that carries images costs to open, reopen and send into, against a scratch Bridge
// on invented data. Nothing here touches a running Meridian: the Bridge it starts has its own port, data
// folder, home folder and task home, a dead Runtime address, and a stand-in for the coding CLI that only
// records what it was given (so a run also proves the CLI received every image byte for byte).
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-chat-images.mjs
//
// Options (all optional):
//   --bridge DIR   a built Bridge folder (has dist/index.js); repeat it to compare builds, run in turn
//   --runs N       timed repeats per measurement; medians are reported (default 3)
//   --only LIST    comma-separated scenario names (open, photo, shots, tabs, budget, drop, reader)
//   --quick 1      skip the slow-link rows
//
// The script stands in for the page. It asks each Bridge for images by reference (`images=ref`); a Bridge
// that answers with references is read the way its own page reads it (each image fetched once from its
// address and then kept, the sender's own image never fetched), and a Bridge that answers inline is read
// the way its page did. Slow links are a relay in this process that limits both directions and adds delay.
// Byte and request counts do not move with machine load; times do.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const opts = { bridge: [], runs: 3, only: "", quick: 0 };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, "");
  const value = process.argv[i + 1];
  if (!(name in opts) || value === undefined) {
    console.error(`unknown or incomplete option ${process.argv[i]}`);
    process.exit(2);
  }
  if (name === "bridge") opts.bridge.push(resolve(value));
  else if (name === "only") opts.only = value;
  else opts[name] = Number(value);
}
if (!opts.bridge.length) opts.bridge.push(join(repoRoot, "apps", "bridge"));
for (const dir of opts.bridge) {
  if (!existsSync(join(dir, "dist", "index.js"))) {
    console.error(`${dir} has no dist/index.js: build the Bridge first`);
    process.exit(2);
  }
}
const wanted = (name) => !opts.only || opts.only.split(",").includes(name);

const TOKEN = "bench-token-not-a-secret";
const LINKS = {
  "4g": { label: "4G phone (3 Mbit up, 9 down, 85 ms)", up: 3000, down: 9000, rtt: 85 },
  slow: { label: "slow phone (1 Mbit up, 1.6 down, 150 ms)", up: 1000, down: 1600, rtt: 150 },
};
const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const kb = (n) => Math.round(n / 1024);
const secs = (ms) => Math.round(ms / 100) / 10;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ---- invented images: real PNG files of noise, which compress as badly as a photo does -------------------
let seed = 20261;
const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const byte of buf) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function png(side) {
  const raw = Buffer.alloc(side * (side * 3 + 1));
  for (let i = 0; i < raw.length; i++) raw[i] = i % (side * 3 + 1) === 0 ? 0 : rnd() & 0xff;
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}
const attachment = (name, bytes) => ({ name, bytes, sha: sha(bytes), att: { name, mediaType: "image/png", base64: bytes.toString("base64") } });
/** About 300 KB each, like a screenshot. */
const SHOTS = Array.from({ length: 30 }, (_, i) => attachment(`shot-${String(i).padStart(2, "0")}.png`, png(318)));
/** Just under the 4 MiB a single attachment may be, like a phone photo. */
const PHOTO = attachment("photo.png", png(1156));

// ---- the stand-in CLI and the Bridge preload that starts it instead of a real one ------------------------
const FAKE_CLI = `
const { appendFileSync } = require("fs");
const { createHash } = require("crypto");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const session = process.argv[2] || "bench-" + process.pid;
let active = false, turn = 0;
require("readline").createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request && msg.request.subtype === "interrupt") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
    return;
  }
  if (msg.type !== "user" || active) return;
  const content = msg.message && msg.message.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  const images = blocks.filter((b) => b.type === "image").map((b) => createHash("sha256").update(Buffer.from(b.source.data, "base64")).digest("hex"));
  appendFileSync(process.env.BENCH_CLI_LOG, JSON.stringify({ images }) + "\\n");
  active = true; turn++;
  out({ type: "system", subtype: "init", session_id: session, cwd: process.cwd() });
  for (let i = 0; i < 20; i++) out({ type: "stream_event", api_message_id: "m" + turn, event: { type: "content_block_delta", delta: { type: "text_delta", text: "word" + i + " " } } });
  active = false;
  out({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: session });
});
`;
const PRELOAD = `
const cp = require("child_process");
const { basename } = require("path");
const CLI = /^(claude|codex|opencode|grok|agy|antigravity|muse|muse-bin.*|gemini)(\\.exe|\\.cmd|\\.com|\\.js)?$/i;
const isCli = (file, args) => [String(file), ...(Array.isArray(args) ? args.map(String) : [])].some((part) => CLI.test(basename(part)));
const spawn = cp.spawn;
cp.spawn = function (file, args, options) {
  if (!Array.isArray(args)) { options = args; args = []; }
  if (/^claude(\\.exe)?$/i.test(basename(String(file))) && args.includes("stream-json")) {
    const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "";
    return spawn.call(this, process.execPath, [process.env.BENCH_FAKE_CLI, resume], options);
  }
  // No real coding CLI is ever started from the scratch Bridge.
  if (isCli(file, args)) return spawn.call(this, "bench-no-such-program", [], options);
  return spawn.call(this, file, args, options);
};
for (const name of ["execFile", "exec", "execFileSync", "execSync", "spawnSync", "fork"]) {
  const original = cp[name];
  cp[name] = function (file, args, ...rest) {
    if (isCli(file, args)) { file = "bench-no-such-program"; if (Array.isArray(args)) args = []; }
    return original.call(this, file, args, ...rest);
  };
}
require("module").syncBuiltinESMExports();
process.on("message", (message) => { if (message === "exit") process.exit(0); });
`;

// ---- a link that is slow in both directions ---------------------------------------------------------------
function relay(target, { up, down, rtt }) {
  const totals = { up: 0, down: 0 };
  const sockets = new Set();
  const timers = [];
  const bucket = (kbps) => {
    const rate = kbps * 1000 / 8;
    const queue = [];
    let tokens = 0, last = performance.now();
    timers.push(setInterval(() => {
      const now = performance.now();
      tokens = Math.min(rate * 0.05, tokens + rate * (now - last) / 1000); last = now;
      while (queue.length && tokens >= 1) {
        const item = queue[0];
        const n = Math.min(item.chunk.length, Math.floor(tokens)); tokens -= n;
        if (!item.to.destroyed) item.to.write(item.chunk.subarray(0, n));
        if (n === item.chunk.length) { queue.shift(); item.done(); } else item.chunk = item.chunk.subarray(n);
      }
    }, 5));
    return (chunk, to, done) => queue.push({ chunk, to, done });
  };
  const sendUp = bucket(up), sendDown = bucket(down);
  const server = net.createServer((client) => {
    const upstream = net.connect(target, "127.0.0.1");
    sockets.add(client); sockets.add(upstream);
    client.setNoDelay(true); upstream.setNoDelay(true);
    const pipe = (from, to, send, key) => {
      let pending = 0, ended = false;
      const settle = () => { if (pending < 32) from.resume(); if (ended && pending === 0 && !to.destroyed) to.end(); };
      from.on("data", (chunk) => {
        totals[key] += chunk.length; pending++;
        if (pending >= 32) from.pause();
        setTimeout(() => send(chunk, to, () => { pending--; settle(); }), rtt / 2);
      });
      from.on("end", () => { ended = true; settle(); });
      from.on("error", () => to.destroy());
      from.on("close", () => { sockets.delete(from); if (!ended) to.destroy(); });
    };
    pipe(client, upstream, sendUp, "up"); pipe(upstream, client, sendDown, "down");
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({
    port: server.address().port, totals,
    /** The connection drops: every open request on the link dies at once. */
    cut: () => { for (const socket of sockets) socket.destroy(); },
    close: () => { for (const timer of timers) clearInterval(timer); for (const socket of sockets) socket.destroy(); server.close(); },
  })));
}

// ---- the page's side of the protocol ----------------------------------------------------------------------
function request(port, method, path, body) {
  return new Promise((ok, fail) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const started = performance.now();
    const req = http.request({ host: "127.0.0.1", port, path, method, agent: false, headers: { authorization: `Bearer ${TOKEN}`, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), ms: performance.now() - started, sent: data?.length ?? 0 }));
      res.on("error", fail);
    });
    req.on("error", fail);
    req.end(data ?? undefined);
  });
}
/** One open chat stream; every event is stamped as its line completes. */
function openStream(port, project) {
  const events = [], waiters = [];
  let tail = Buffer.alloc(0), bytes = 0, failed = null;
  const started = performance.now();
  const req = http.request({ host: "127.0.0.1", port, path: `/project-chat/stream?project=${project}&images=ref`, agent: false, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
    res.on("data", (chunk) => {
      bytes += chunk.length;
      tail = Buffer.concat([tail, chunk]);
      for (let at; (at = tail.indexOf(10)) >= 0;) {
        const line = tail.subarray(0, at).toString(); tail = tail.subarray(at + 1);
        if (!line.trim()) continue;
        const event = { at: performance.now() - started, stamp: performance.now(), lineBytes: at + 1, ...JSON.parse(line) };
        events.push(event);
        for (const waiter of [...waiters]) if (waiter.test(event)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.ok(event); }
      }
    });
    res.on("error", () => {});
    res.on("close", () => { failed = new Error("stream closed"); for (const waiter of waiters.splice(0)) waiter.fail(failed); });
  });
  req.on("error", (error) => { failed = error; for (const waiter of waiters.splice(0)) waiter.fail(error); });
  req.end();
  const waitFor = (test) => new Promise((ok, fail) => {
    const hit = events.find(test);
    if (hit) ok(hit); else if (failed) fail(failed); else waiters.push({ test, ok, fail });
  });
  return { events, waitFor, bytes: () => bytes, close: () => req.destroy() };
}
const imagesOf = (snapshot) => snapshot.messages.flatMap((message) => message.images ?? []);

/** A browser profile: what it has already fetched stays fetched, as its cache keeps it. */
function device() {
  const kept = new Set();
  return {
    kept,
    /** Opens the chat and shows it: the transcript, then every image not already held. */
    async open(port, project) {
      const started = performance.now();
      const stream = openStream(port, project);
      try {
        const snapshot = await stream.waitFor((event) => event.type === "snapshot");
        const textMs = performance.now() - started;
        const images = imagesOf(snapshot);
        const refs = images.filter((image) => image.url && !kept.has(image.id));
        let imageBytes = 0, requests = 0;
        const queue = [...refs];
        await Promise.all(Array.from({ length: 5 }, async () => {
          for (let image; (image = queue.shift());) {
            const answer = await request(port, "GET", image.url);
            if (answer.status !== 200) throw new Error(`image answered ${answer.status}`);
            if (sha(answer.body) !== image.id) throw new Error("image bytes do not match their id");
            imageBytes += answer.body.length; requests++;
            kept.add(image.id);
          }
        }));
        return { textMs, shownMs: performance.now() - started, streamBytes: stream.bytes(), imageBytes, requests, images: images.length, byRef: images.some((image) => image.url), snapshot };
      } finally {
        stream.close();
      }
    },
  };
}

// ---- one Bridge -------------------------------------------------------------------------------------------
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

async function measure(bridgeDir) {
  const fixture = mkdtempSync(join(tmpdir(), "meridian-bench-images-"));
  const port = await freePort();
  const home = join(fixture, "home");
  const cliLog = join(fixture, "cli.jsonl");
  for (const dir of [join(fixture, "data"), join(home, ".meridian"), join(fixture, "tasks"), join(fixture, "appdata")]) mkdirSync(dir, { recursive: true });
  const projects = ["empty", "one", "five", "twenty", "budget", "photo4g", "photoslow", "tabs"];
  writeFileSync(join(home, ".meridian", "projects.json"), JSON.stringify(projects.map((key, order) => {
    const folder = join(fixture, "projects", key);
    mkdirSync(folder, { recursive: true });
    return { key, name: key, folder, created_at: "2026-01-01T00:00:00.000Z", last_active_at: "2026-01-01T00:00:00.000Z", permanent: true, order, layout: "", hidden: false };
  })));
  writeFileSync(join(fixture, "data", "daemon-token"), TOKEN);
  writeFileSync(join(fixture, "fake-cli.cjs"), FAKE_CLI);
  writeFileSync(join(fixture, "preload.cjs"), PRELOAD);
  writeFileSync(cliLog, "");
  const env = {
    ...process.env,
    MERIDIAN_BRIDGE_PORT: String(port), MERIDIAN_APP_DATA: join(fixture, "data"), MERIDIAN_TASK_HOME: join(fixture, "tasks"),
    USERPROFILE: home, HOME: home, APPDATA: join(fixture, "appdata"), LOCALAPPDATA: join(fixture, "appdata"),
    // No Runtime: nothing is proxied anywhere.
    MERIDIAN_TERMHOST_ORIGIN: "http://127.0.0.1:9",
    BENCH_FAKE_CLI: join(fixture, "fake-cli.cjs"), BENCH_CLI_LOG: cliLog,
  };
  const child = spawn(process.execPath, ["--require", join(fixture, "preload.cjs"), "dist/index.js"], { cwd: bridgeDir, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let log = "";
  const gone = new Promise((ok) => child.once("exit", ok));
  const sentHashes = [];
  /** One turn that carries `attachments`, sent on `sendPort`; resolves when the turn has finished. */
  const turn = async (project, attachments, sendPort = port, watch) => {
    const stream = watch ?? openStream(port, project);
    await stream.waitFor((event) => event.type === "snapshot");
    const from = performance.now();
    for (const item of attachments) sentHashes.push(item.sha);
    const posted = await request(sendPort, "POST", "/project-chat/send", { project, text: "Look at this.", attachments: attachments.map((item) => item.att) });
    if (posted.status >= 400) throw new Error(`send answered ${posted.status}: ${posted.body.toString().slice(0, 200)}`);
    await stream.waitFor((event) => event.type === "turn" && event.stamp >= from && event.state !== "running" && event.state !== "interrupting");
    if (!watch) stream.close();
    return { posted, from };
  };
  const out = {};
  try {
    await new Promise((ok, fail) => {
      const onData = (chunk) => { log += chunk; if (log.includes("[bridge] listening")) ok(); };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      gone.then((code) => fail(new Error(`Bridge exited ${code}`)));
      setTimeout(() => fail(new Error("Bridge did not start")), 120_000).unref();
    });
    const timed = async (work) => { const rows = []; for (let i = 0; i < opts.runs; i++) rows.push(await work()); return rows; };

    // Conversations with 0, 1, 5 and 20 screenshots: what opening each one carries.
    if (wanted("open") || wanted("shots") || wanted("drop")) {
      for (const [project, count] of [["empty", 0], ["one", 1], ["five", 5], ["twenty", 20]]) {
        await turn(project, []);
        for (let i = 0; i < count; i++) await turn(project, [SHOTS[i]]);
        if (!wanted("open")) continue;
        const seen = device();
        const first = await seen.open(port, project);
        out.byReference = out.byReference || first.byRef;
        const again = await timed(() => seen.open(port, project));
        out[`open ${count} screenshots: stream KB`] = kb(first.streamBytes);
        out[`open ${count} screenshots: ms on loopback`] = Math.round(median(again.map((row) => row.textMs)) * 10) / 10;
        out[`open ${count} screenshots: images shown`] = first.images;
        out[`open ${count} screenshots: first visit, all bytes KB`] = kb(first.streamBytes + first.imageBytes);
        out[`open ${count} screenshots: later visit, all bytes KB`] = kb(again[0].streamBytes + again[0].imageBytes);
      }
    }

    // One 4 MB photo sent from a phone, then the chat opened again (a reconnect, a task switch, a reload).
    for (const [name, project] of [["4g", "photo4g"], ["slow", "photoslow"]]) {
      if (!wanted("photo") || (name === "slow" && opts.quick)) continue;
      await turn(project, []);
      const link = await relay(port, LINKS[name]);
      try {
        const sender = device();
        const stream = openStream(link.port, project);
        await stream.waitFor((event) => event.type === "snapshot");
        await sleep(400);
        const before = { ...link.totals };
        const { posted, from } = await turn(project, [PHOTO], link.port, stream);
        const mine = await stream.waitFor((event) => event.type === "message" && event.message.role === "user" && event.stamp >= from);
        // The page that sent a file already holds it, so it never asks for its own image.
        if (mine.message.images?.[0]?.url) sender.kept.add(PHOTO.sha);
        await sleep(600);
        stream.close();
        const label = LINKS[name].label;
        out[`send 4 MB photo, ${label}: upload done s`] = secs(posted.ms);
        out[`send 4 MB photo, ${label}: own message shown s`] = secs(mine.stamp - from);
        out[`send 4 MB photo, ${label}: KB down during the turn`] = kb(link.totals.down - before.down);
        const reopen = await timed(() => sender.open(link.port, project));
        out[`reopen after 4 MB photo, ${label}: KB`] = kb(reopen[0].streamBytes + reopen[0].imageBytes);
        out[`reopen after 4 MB photo, ${label}: s`] = secs(median(reopen.map((row) => row.shownMs)));
        const fresh = await device().open(link.port, project);
        out[`first open on another device, ${label}: KB`] = kb(fresh.streamBytes + fresh.imageBytes);
        out[`first open on another device, ${label}: text shown s`] = secs(fresh.textMs);
        out[`first open on another device, ${label}: photo shown s`] = secs(fresh.shownMs);
      } finally {
        link.close();
      }
    }

    // Back to a chat with 20 screenshots on a phone link.
    for (const name of ["4g", "slow"]) {
      if (!wanted("shots") || (name === "slow" && opts.quick)) continue;
      const link = await relay(port, LINKS[name]);
      try {
        const phone = device();
        const first = await phone.open(link.port, "twenty");
        const back = await timed(() => phone.open(link.port, "twenty"));
        const label = LINKS[name].label;
        out[`back to 20 screenshots, ${label}: KB`] = kb(back[0].streamBytes + back[0].imageBytes);
        out[`back to 20 screenshots, ${label}: s`] = secs(median(back.map((row) => row.shownMs)));
        out[`back to 20 screenshots, ${label}: image requests`] = back[0].requests;
        out[`first open of 20 screenshots, ${label}: text shown s`] = secs(first.textMs);
        out[`first open of 20 screenshots, ${label}: all images shown s`] = secs(first.shownMs);
        out[`first open of 20 screenshots, ${label}: KB`] = kb(first.streamBytes + first.imageBytes);
      } finally {
        link.close();
      }
    }

    // Three tabs on one chat: what one new screenshot sends to them all.
    if (wanted("tabs")) {
      await turn("tabs", []);
      const tabs = [openStream(port, "tabs"), openStream(port, "tabs"), openStream(port, "tabs")];
      for (const tab of tabs) await tab.waitFor((event) => event.type === "snapshot");
      const start = tabs.map((tab) => tab.bytes());
      const { from } = await turn("tabs", [SHOTS[0]], port, tabs[0]);
      const messages = await Promise.all(tabs.map((tab) => tab.waitFor((event) => event.type === "message" && event.message.role === "user" && event.stamp >= from)));
      await sleep(300);
      let total = tabs.reduce((sum, tab, i) => sum + tab.bytes() - start[i], 0);
      // The two tabs that did not send it read the image once each (one browser would read it once in all).
      if (messages[1].message.images[0].url) for (const _ of [1, 2]) total += (await request(port, "GET", messages[1].message.images[0].url)).body.length;
      out["3 tabs, one new screenshot: KB to all tabs"] = kb(total);
      out["3 tabs, one new screenshot: tabs that showed it"] = messages.filter((event) => event.message.images?.length === 1).length;
      for (const tab of tabs) tab.close();
    }

    // Past the conversation's image budget: the oldest images are dropped, the rest must all still be there.
    if (wanted("budget")) {
      await turn("budget", []);
      for (let i = 0; i < 30; i++) await turn("budget", [SHOTS[i]]);
      const opened = await device().open(port, "budget");
      const images = imagesOf(opened.snapshot);
      out["at the image budget (30 sent): images kept"] = images.length;
      out["at the image budget (30 sent): stream KB"] = kb(opened.streamBytes);
      out["at the image budget (30 sent): kept images that load"] = images.some((image) => image.url) ? opened.requests : images.filter((image) => image.base64).length;
      if (images.some((image) => image.url)) {
        const dropped = await request(port, "GET", images[0].url.replace(images[0].id, SHOTS[0].sha));
        out["at the image budget (30 sent): a dropped image answers"] = dropped.status;
      }
    }

    // The connection drops while a first visit is still loading 20 screenshots, then comes back.
    if (wanted("drop")) {
      const link = await relay(port, LINKS["4g"]);
      try {
        const phone = device();
        const started = performance.now();
        setTimeout(() => link.cut(), 3000).unref();
        let attempts = 0, shown;
        for (;;) {
          attempts++;
          try { shown = await phone.open(link.port, "twenty"); break; } catch { await sleep(500); }
          if (attempts > 5) throw new Error("the chat never opened after the drop");
        }
        out["connection dropped at 3 s of a first open of 20 screenshots (4G): total KB down"] = kb(link.totals.down);
        out["connection dropped at 3 s of a first open of 20 screenshots (4G): all shown s"] = secs(performance.now() - started);
        out["connection dropped at 3 s of a first open of 20 screenshots (4G): images shown"] = shown.images;
      } finally {
        link.close();
      }
    }

    // What the CLI was given, against what was sent.
    const given = readFileSync(cliLog, "utf8").split("\n").filter(Boolean).flatMap((line) => JSON.parse(line).images);
    out["images sent"] = sentHashes.length;
    out["images the CLI received byte for byte"] = given.length === sentHashes.length ? given.filter((hash, i) => hash === sentHashes[i]).length : `${given.length} received`;
    return out;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.stack : error}\nBridge output:\n${log.slice(-3000)}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.connected) child.send("exit");
      const force = setTimeout(() => child.kill(), 8000);
      force.unref();
      await gone;
      clearTimeout(force);
    }
    // A stand-in CLI that is still exiting can hold the folder for a moment: a measurement is not lost to that.
    try {
      rmSync(fixture, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch {
      console.error(`could not remove ${fixture}; delete it by hand`);
    }
  }
}

// ---- the page's stream reader: one line arriving in 16 KB pieces -------------------------------------------
// Both loops are written out here so the two can be timed side by side on any checkout: `rescan` joins and
// splits everything received so far on every piece, `tail` looks for the line end only in the new piece.
function readerBench() {
  const out = {};
  for (const [label, size] of [["1.9 MB line (a long text chat)", 1.9e6], ["8 MB line (20 screenshots inline)", 8.05e6]]) {
    const line = Buffer.from(JSON.stringify({ type: "snapshot", pad: "A".repeat(size) }) + "\n");
    const pieces = [];
    for (let i = 0; i < line.length; i += 16384) pieces.push(line.subarray(i, i + 16384));
    const rescan = () => {
      const decoder = new TextDecoder(); let tail = "", lines = 0;
      for (const piece of pieces) { tail += decoder.decode(piece, { stream: true }); const split = tail.split("\n"); tail = split.pop(); for (const one of split) if (one.trim()) { JSON.parse(one); lines++; } }
      return lines;
    };
    const tailOnly = () => {
      const decoder = new TextDecoder(); const held = []; let lines = 0;
      for (const piece of pieces) {
        let text = decoder.decode(piece, { stream: true });
        for (let at; (at = text.indexOf("\n")) >= 0;) { held.push(text.slice(0, at)); const one = held.join(""); held.length = 0; text = text.slice(at + 1); if (one.trim()) { JSON.parse(one); lines++; } }
        if (text) held.push(text);
      }
      return lines;
    };
    const time = (work) => median(Array.from({ length: 7 }, () => { const at = performance.now(); if (work() !== 1) throw new Error("lost the line"); return performance.now() - at; }));
    out[`${label}: rescan everything per piece, ms`] = Math.round(time(rescan) * 10) / 10;
    out[`${label}: look only in the new piece, ms`] = Math.round(time(tailOnly) * 10) / 10;
  }
  return out;
}

// ---- run --------------------------------------------------------------------------------------------------
const report = [];
for (const bridge of opts.bridge) report.push({ bridge, runs: opts.runs, ...(await measure(bridge)) });
if (wanted("reader")) report.push({ reader: "the page's stream reader", ...readerBench() });
console.log(JSON.stringify(report, null, 1));
process.exit(0);
