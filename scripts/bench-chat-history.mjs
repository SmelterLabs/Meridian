// What one turn costs the Bridge once a chat's live history is long: how much it streams to each open
// browser tab, how many whole-transcript snapshots that includes, its CPU time, and whether a tab that
// reads slowly is cut off. It drives the built ProjectChat with an invented CLI, in a scratch folder
// under the system's temporary folder; no real Bridge, project or chat is read or changed.
//
//   pnpm --filter @meridian/bridge build
//   node scripts/bench-chat-history.mjs [bridge dist folder] [--runs N] [--only name,name] [--record prefix]
//   pnpm --filter @meridian/ui build
//   node scripts/bench-chat-history.mjs [bridge dist folder] --only browser [--runs N] [--pace ms]
//
// The dist folder defaults to apps/bridge/dist; pass another build's to compare the two. Counts and bytes
// do not depend on how busy the computer is; the times do, so each state is run N times (default 3) and
// the medians are printed. `--only browser` (or `--browser`) replays six turns at the text ceiling into the
// built UI in a headless Chromium browser at 6x CPU throttle and checks that the rendered DOM matches the
// Bridge's history, including for tabs that attach mid-turn before and after a trim.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);

// ---- The invented CLI: this file run with --cli speaks enough of Claude Code's stream-json to hold a turn.
// A message "work <rounds> <chars> [pace=<ms>] [say=<chars>] [wide]" answers with <rounds> rounds of a line
// of prose (of `say` characters), a tool call, and its output of <chars> characters; `wide` writes the
// output in characters that take three bytes each.
if (process.argv[2] === "--cli") {
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const sessionId = process.argv[5] || "bench-" + process.pid;
  let n = 0;
  const filler = (chars, wide) => {
    let s = "";
    while (s.length < chars) s += (wide ? "構築の出力 第" : "line of build output number ") + (n++) + (wide ? "行 良好\n" : " ok\n");
    return s.slice(0, chars);
  };
  createInterface({ input: process.stdin }).on("line", async (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === "control_request") return out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
    if (msg.type !== "user") return;
    const content = msg.message?.content;
    const raw = typeof content === "string" ? content : (content.find((b) => b.type === "text")?.text ?? "");
    const m = /work (\d+) (\d+)(?: pace=(\d+))?(?: say=(\d+))?( wide)?\s*$/.exec(raw);
    out({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd() });
    if (m) {
      const [rounds, chars, pace, say, wide] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0), Boolean(m[5])];
      for (let i = 0; i < rounds; i++) {
        const id = "t" + process.pid + "-" + (n++);
        const prose = "Step " + i + ": running the next command and reading what it prints. " + (say ? filler(say, wide) : "");
        out({ type: "assistant", message: { id: "a" + id, content: [{ type: "text", text: prose }] } });
        out({ type: "assistant", message: { id: "b" + id, content: [{ type: "tool_use", id, name: "Bash", input: { command: "run step " + i } }] } });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: filler(chars, wide) }] } });
        if (pace) await new Promise((r) => setTimeout(r, pace));
      }
    }
    out({ type: "assistant", message: { id: "end" + (n++), content: [{ type: "text", text: "Done." }] } });
    out({ type: "result", subtype: "success", stop_reason: "end_turn", session_id: sessionId });
  });
  await new Promise(() => {});
}

// ---- The benchmark.
const args = process.argv.slice(2);
const hasFlag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const browserFlag = hasFlag("--browser");
const runs = Number(flag("--runs") ?? 3);
const paceMs = Number(flag("--pace") ?? 10);
const only = flag("--only")?.split(",");
const recordTo = flag("--record");
const REPO = resolve(dirname(SELF), "..");
const dist = resolve(args[0] ?? join(REPO, "apps", "bridge", "dist"));

const HOST_ENV = { ...process.env };
const scratch = mkdtempSync(join(tmpdir(), "meridian-bench-chat-"));
// Nothing the Bridge code reads from the home or data folders may be the real one.
for (const name of ["USERPROFILE", "HOME", "MERIDIAN_APP_DATA", "MERIDIAN_TASK_HOME", "APPDATA", "LOCALAPPDATA"]) process.env[name] = scratch;
const { ProjectChat } = await import(pathToFileURL(join(dist, "project-chat.js")).href);

const MB = 1024 * 1024;
const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
const turnEnded = (line) => line.startsWith('{"type":"turn"') && !/"state":"(running|interrupting)"/.test(line);

/** What the page does with the stream (apps/ui/src/chat/chatClient.ts): a snapshot replaces the list, a
 *  message event adds a row, replaces it or appends to its text. */
function applyLine(tab, line) {
  if (!line.trim()) return;
  const event = JSON.parse(line);
  if (event.type === "snapshot") {
    tab.messages = [...new Map(event.messages.map((row) => [row.id, { id: row.id, text: row.text }])).values()];
    tab.hasSnapshot = true;
  } else if (!tab.hasSnapshot) {
    tab.faults.push("an event arrived before the first snapshot");
  } else if (event.type === "message") {
    const row = tab.messages.find((item) => item.id === event.message.id);
    if (!row) tab.messages.push({ id: event.message.id, text: event.message.text });
    else row.text = event.mode === "append" ? row.text + event.message.text : event.message.text;
  }
}

/** One browser tab, as the Bridge sees it. `parse` keeps the page's copy of the transcript; `stall` never
 *  drains what is written until `drain()`; `lines` keeps every line. */
function openTab({ parse = false, stall = false, lines = null } = {}) {
  const res = new EventEmitter();
  const tab = { res, bytes: 0, snapshots: 0, snapshotBytes: 0, cutOff: false, peakBacklog: 0, messages: [], hasSnapshot: false, faults: [], onLine: null };
  Object.assign(res, {
    destroyed: false, writableEnded: false, writableLength: 0, socket: { setNoDelay() {} },
    flushHeaders() {}, writeHead: () => res, end() {},
    destroy() { if (!res.destroyed) { res.destroyed = true; tab.cutOff = true; res.emit("close"); } },
    write(chunk) {
      const size = Buffer.byteLength(chunk);
      tab.bytes += size;
      if (chunk.startsWith('{"type":"snapshot"')) { tab.snapshots++; tab.snapshotBytes += size; }
      if (stall) { res.writableLength += size; tab.peakBacklog = Math.max(tab.peakBacklog, res.writableLength); }
      if (parse) applyLine(tab, chunk);
      lines?.push(chunk);
      tab.onLine?.(chunk);
      return true;
    },
  });
  tab.drain = () => { res.writableLength = 0; };
  tab.leave = () => { if (!res.destroyed) { res.destroyed = true; res.emit("close"); } };
  return tab;
}

async function withChat(run) {
  const work = mkdtempSync(join(scratch, "chat-"));
  const folder = join(work, "project");
  mkdirSync(join(work, "data"), { recursive: true });
  mkdirSync(folder, { recursive: true });
  const spawnCli = (req) => spawn(process.execPath, [SELF, "--cli", req.provider, req.modelId, req.resumeId ?? ""], { stdio: "pipe", cwd: req.cwd, env: req.env });
  const chat = new ProjectChat(join(work, "data"), { spawnCli, taskHome: join(work, "tasks"), findProcessesInFolder: async () => ({ status: "ok", processes: [] }) });
  const project = { key: "bench", folder };
  // A tab that only watches for the end of each turn; it is not one of the measured tabs.
  const watcher = openTab();
  await chat.stream(project, watcher.res);
  const history = () => chat.projects.get("bench")?.conversation?.messages ?? [];
  const turn = async (text, during) => {
    const loop = monitorEventLoopDelay({ resolution: 1 });
    const done = new Promise((ok) => {
      let seen = 0;
      watcher.onLine = (line) => { seen++; during?.(seen); if (turnEnded(line)) ok(); };
    });
    loop.enable();
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    chat.send(project, text, []);
    await done;
    await new Promise((r) => setTimeout(r, 30));
    loop.disable();
    const cpu = process.cpuUsage(cpu0);
    return { wallMs: performance.now() - t0, cpuMs: (cpu.user + cpu.system) / 1000, stallMs: loop.max / 1e6 };
  };
  /** Runs the turn until the history has had to drop its oldest message: the chat is then at a ceiling. */
  const fill = async (text) => {
    for (let i = 0; i < 40; i++) {
      const first = history()[0]?.id;
      await turn(text);
      if (first && history()[0]?.id !== first) return;
    }
    throw new Error("The history never reached a ceiling.");
  };
  try {
    return await run({ chat, project, turn, fill, history });
  } finally {
    await chat.dispose?.();
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** `turns` turns with `tabs` tabs open, after filling the chat to its ceiling unless `young`. */
function measured({ text, turns = 6, tabs = 1, young = false, stall = false }) {
  return () => withChat(async ({ chat, project, turn, fill, history }) => {
    if (!young) await fill(text);
    const open = [];
    for (let i = 0; i < tabs; i++) { const tab = openTab({ stall }); await chat.stream(project, tab.res); open.push(tab); }
    for (const tab of open) Object.assign(tab, { bytes: 0, snapshots: 0, snapshotBytes: 0, peakBacklog: 0 });
    const total = { cpuMs: 0, wallMs: 0, stallMs: 0 };
    for (let i = 0; i < turns; i++) {
      const cost = await turn(text);
      total.cpuMs += cost.cpuMs; total.wallMs += cost.wallMs; total.stallMs = Math.max(total.stallMs, cost.stallMs);
      // A slow tab catches up between turns, so only what one turn piles up counts against it.
      for (const tab of open) tab.drain();
    }
    const saved = chat.chatStore.getMessages("bench");
    return {
      turns, tabs,
      streamedMB: open.reduce((n, tab) => n + tab.bytes, 0) / MB,
      snapshots: open.reduce((n, tab) => n + tab.snapshots, 0),
      snapshotMB: open.reduce((n, tab) => n + tab.snapshotBytes, 0) / MB,
      ...(stall ? { tabsCutOff: open.filter((tab) => tab.cutOff).length, peakBacklogMB: Math.max(...open.map((tab) => tab.peakBacklog)) / MB } : {}),
      bridgeCpuMs: total.cpuMs, wallMs: total.wallMs, longestStallMs: total.stallMs,
      historyMessages: history().length, historyChars: history().reduce((n, m) => n + m.text.length, 0),
      savedMessages: saved.length,
      savedTextHash: createHash("sha256").update(saved.map((m) => m.role + "\n" + m.text).join("\n\u0000")).digest("hex").slice(0, 12),
    };
  });
}

/** Tabs that keep the page's copy of the transcript: one open throughout, one that opens in the middle of a
 *  turn, and one that loses its stream in the middle of a turn and opens a new one. After every turn each
 *  must hold exactly the Bridge's history. */
function consistency(text) {
  return () => withChat(async ({ chat, project, turn, fill, history }) => {
    await fill(text.replace(/ pace=\d+/, ""));
    const steady = openTab({ parse: true });
    await chat.stream(project, steady.res);
    const leaving = openTab({ parse: true });
    await chat.stream(project, leaving.res);
    const late = openTab({ parse: true });
    const resumed = openTab({ parse: true });
    const opening = [];
    const mismatches = [];
    let snapshots = 0;
    for (let i = 0; i < 4; i++) {
      await turn(text, (seen) => {
        if (i === 0 && seen === 40) opening.push(chat.stream(project, late.res));
        if (i === 1 && seen === 30) leaving.leave();
        if (i === 1 && seen === 90) opening.push(chat.stream(project, resumed.res));
      });
      await Promise.all(opening);
      const truth = JSON.stringify(history().map((m) => ({ id: m.id, text: m.text })));
      for (const [name, tab] of Object.entries({ steady, late, resumed })) {
        if (!tab.hasSnapshot) continue;
        if (JSON.stringify(tab.messages) !== truth) mismatches.push(`turn ${i + 1}: the ${name} tab holds ${tab.messages.length} messages, the Bridge ${history().length}`);
        mismatches.push(...tab.faults.splice(0));
      }
    }
    snapshots = steady.snapshots;
    return { tabsChecked: 3, turns: 4, mismatches: mismatches.length, firstMismatch: mismatches[0] ?? null, snapshotsToSteadyTab: snapshots, historyMessages: history().length };
  });
}

const NORMAL = "work 60 6000";
const SCENARIOS = {
  youngChat: measured({ text: NORMAL, turns: 1, young: true }),
  // 122 messages and about 365,000 characters a turn: the 2 MiB text ceiling comes first, near 700 messages.
  textCeiling: measured({ text: NORMAL }),
  // Short output: the 800-message ceiling comes first.
  messageCeiling: measured({ text: "work 60 2000" }),
  // Tool output at the 16,000-character cap: under 300 messages fit, so the saved last 200 are most of them.
  textCeilingLongOutput: measured({ text: "work 60 16000" }),
  // Long replies as well: fewer than 200 messages fit under the text ceiling.
  textCeilingFewMessages: measured({ text: "work 40 16000 say=30000" }),
  // Characters of three bytes each: the trim counts characters, the stream sends bytes.
  textCeilingWide: measured({ text: NORMAL + " wide" }),
  threeTabs: measured({ text: NORMAL, tabs: 3 }),
  // A tab that reads nothing during a turn and catches up between turns.
  slowTab: measured({ text: NORMAL, stall: true }),
  slowTabWide: measured({ text: NORMAL + " wide", stall: true }),
  tabsStayInStepText: consistency(NORMAL + " pace=2"),
  tabsStayInStepMessages: consistency("work 60 2000 pace=2"),
  tabsStayInStepWide: consistency("work 40 16000 pace=2 say=30000 wide"),
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function findBrowser() {
  const named = HOST_ENV.MERIDIAN_REVIEW_BROWSER;
  if (named) return existsSync(named) ? named : null;
  const candidates = process.platform === "win32"
    ? [HOST_ENV.ProgramFiles, HOST_ENV["ProgramFiles(x86)"], HOST_ENV.LOCALAPPDATA].filter(Boolean).flatMap((root) => [
      join(root, "Google", "Chrome", "Application", "chrome.exe"),
      join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    ])
    : process.platform === "darwin"
      ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
      ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = join(HOST_ENV.SystemRoot || "\\Windows", "System32", "taskkill.exe");
    try { spawnSync(killer, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* gone */ }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
}

/** Records six consecutive turns at the text ceiling on one continuously open tab (plus two mid-turn
 *  attachments during a turn that trims: one attached before the trim, one after), then replays them into
 *  the built UI in a headless Chromium browser at 6x CPU throttle and checks DOM parity. */
async function measureBrowserOnce() {
  const uiDist = join(REPO, "apps", "ui", "dist");
  if (!existsSync(join(uiDist, "index.html"))) {
    throw new Error("apps/ui/dist/index.html is missing; run `pnpm --filter @meridian/ui build` first.");
  }
  const executable = findBrowser();
  if (!executable) throw new Error("No Chromium-family browser found.");
  const { Cdp, httpJson } = await import("../apps/ui/tools/rendererCpu/cdp.mjs");
  const { answerRequest, FIXTURE_STORAGE } = await import("./review-ui-fixtures.mjs");

  const recording = await withChat(async ({ chat, project, turn, fill, history }) => {
    await fill(NORMAL);
    const liveLines = [];
    const tab = openTab({ lines: liveLines });
    await chat.stream(project, tab.res);
    const initialLine = liveLines.find((l) => l.trim()) ?? "";
    const initialIds = history().filter((m) => m.role === "user" || m.role === "assistant").map((m) => m.id);
    const initialCount = history().length;
    const turns = [];
    let midBeforeTrim = null;
    let midAfterTrim = null;
    for (let i = 0; i < 6; i++) {
      liveLines.length = 0;
      const earlyLines = [];
      const lateLines = [];
      let earlyTab = null;
      let lateTab = null;
      const opening = [];
      await turn(NORMAL, (seen) => {
        if (seen === 12) { earlyTab = openTab({ lines: earlyLines }); opening.push(chat.stream(project, earlyTab.res)); }
        if (seen === 90) { lateTab = openTab({ lines: lateLines }); opening.push(chat.stream(project, lateTab.res)); }
      });
      await Promise.all(opening);
      earlyTab?.leave();
      lateTab?.leave();
      const lines = liveLines.filter((l) => l.trim());
      const snapshots = lines.filter((l) => l.startsWith('{"type":"snapshot"')).length;
      const expectedIds = history().filter((m) => m.role === "user" || m.role === "assistant").map((m) => m.id);
      const expectedCount = history().length;
      turns.push({
        lines,
        bytes: lines.reduce((n, l) => n + Buffer.byteLength(l), 0),
        snapshots,
        lastId: expectedIds.at(-1),
        expectedCount,
        expectedIds,
      });
      if (snapshots > 0 && !midBeforeTrim && earlyLines.length && lateLines.length) {
        midBeforeTrim = { lines: earlyLines.filter((l) => l.trim()), lastId: expectedIds.at(-1), expectedCount, expectedIds };
        midAfterTrim = { lines: lateLines.filter((l) => l.trim()), lastId: expectedIds.at(-1), expectedCount, expectedIds };
      }
    }
    tab.leave();
    return { initialLine, initialLastId: initialIds.at(-1), initialCount, initialIds, turns, midBeforeTrim, midAfterTrim };
  });

  let streamWaiter = null;
  const nextStream = () => new Promise((ok) => { streamWaiter = ok; });
  const staticAssets = new Map();
  for (const entry of readdirSync(uiDist, { recursive: true })) {
    const rel = String(entry).replace(/\\/g, "/");
    const full = join(uiDist, rel);
    if (statSync(full).isFile()) {
      staticAssets.set("/" + rel, {
        type: MIME[extname(rel).toLowerCase()] ?? "application/octet-stream",
        bytes: readFileSync(full),
      });
    }
  }
  const indexAsset = staticAssets.get("/index.html");
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/project-chat/stream") {
      res.socket?.setNoDelay(true);
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      res.flushHeaders();
      streamWaiter?.(res);
      streamWaiter = null;
      return;
    }
    if (url.pathname === "/sw.js") { res.writeHead(404).end(""); return; }
    if (req.method === "GET") {
      const asset = staticAssets.get(url.pathname === "/" ? "/index.html" : url.pathname);
      if (asset) {
        res.writeHead(200, { "Content-Type": asset.type, "Cache-Control": "no-store" });
        res.end(asset.bytes);
        return;
      }
    }
    let body = "";
    req.on("data", (c) => { body += c.toString("utf8"); });
    req.on("end", () => {
      const ans = answerRequest(req.method ?? "GET", url, body || undefined);
      if (ans) {
        res.writeHead(ans.status ?? 200, { "Content-Type": ans.contentType ?? "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(Buffer.isBuffer(ans.body) ? ans.body : typeof ans.body === "string" ? ans.body : JSON.stringify(ans.body));
        return;
      }
      if (req.method === "GET" && indexAsset && String(req.headers.accept ?? "").includes("text/html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(indexAsset.bytes);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"not found"}');
    });
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const appUrl = `http://127.0.0.1:${server.address().port}/`;

  const profile = mkdtempSync(join(tmpdir(), "meridian-bench-browser-"));
  const child = spawn(executable, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--window-size=1440,900",
    "--force-device-scale-factor=1",
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--disable-background-networking", "--disable-component-update", "--hide-scrollbars", "--mute-audio",
    "--disable-features=Translate,MediaRouter,CalculateNativeWinOcclusion",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
    "about:blank",
  ], { stdio: "ignore", windowsHide: true, env: HOST_ENV });

  let cdp = null;
  const activeStreams = new Set();
  try {
    const portFile = join(profile, "DevToolsActivePort");
    const portDeadline = Date.now() + 30_000;
    while (!existsSync(portFile) || readFileSync(portFile, "utf8").trim().split("\n").length < 2) {
      if (child.exitCode !== null) throw new Error(`Browser exited (${child.exitCode}).`);
      if (Date.now() > portDeadline) throw new Error("Browser did not open DevToolsActivePort.");
      await sleep(100);
    }
    const debugPort = Number(readFileSync(portFile, "utf8").trim().split("\n")[0]);
    const targets = await httpJson(`http://127.0.0.1:${debugPort}/json/list`);
    const target = targets.find((t) => t.type === "page");
    if (!target) throw new Error("No browser page target.");
    cdp = await Cdp.connect(target.webSocketDebuggerUrl);

    // Block any accidental request to a live Bridge on 8740; answer from fixtures instead.
    cdp.on("Fetch.requestPaused", (event) => {
      const url = new URL(event.request.url);
      const ans = answerRequest(event.request.method, url, event.request.postData);
      const payload = ans ? (typeof ans.body === "string" ? ans.body : JSON.stringify(ans.body)) : '{"models":[]}';
      void cdp.trySend("Fetch.fulfillRequest", {
        requestId: event.requestId,
        responseCode: ans?.status ?? 200,
        responseHeaders: [
          { name: "Content-Type", value: ans?.contentType ?? "application/json; charset=utf-8" },
          { name: "Access-Control-Allow-Origin", value: new URL(appUrl).origin },
          { name: "Access-Control-Allow-Credentials", value: "true" },
        ],
        body: Buffer.from(payload).toString("base64"),
      });
    });

    const send = (method, params = {}) => cdp.send(method, params, { timeoutMs: 180_000 });
    const evaluate = async (expression) => {
      const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "eval failed");
      }
      return res.result?.value;
    };

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Performance.enable");
    await send("Fetch.enable", { patterns: [{ urlPattern: "http://127.0.0.1:8740/*" }, { urlPattern: "http://localhost:8740/*" }] });
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    const storage = {
      ...FIXTURE_STORAGE,
      "meridian.selectedTask": JSON.stringify({ projectKey: "orchard", sessionId: "task-summary" }),
      "meridian.taskDetailsOpen": "0",
    };
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        try { localStorage.clear(); for (const [k, v] of Object.entries(${JSON.stringify(storage)})) localStorage.setItem(k, v); } catch {}
        class InertSocket extends EventTarget {
          constructor(u) {
            super(); this.url = String(u); this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob"; this.protocol = ""; this.extensions = "";
            // A live stream's socket is refused at once, so the page fetches the stream from this server.
            if (new URL(this.url).pathname.endsWith("/live-ws")) setTimeout(() => { this.readyState = 3; this.onclose?.({ wasClean: false, code: 1006 }); }, 0);
          }
          send() {}
          close() { this.readyState = 3; }
        }
        for (const [k, v] of [["CONNECTING", 0], ["OPEN", 1], ["CLOSING", 2], ["CLOSED", 3]]) { InertSocket[k] = v; InertSocket.prototype[k] = v; }
        window.WebSocket = InertSocket;
        window.__bench = {
          longTasks: 0, longTaskMs: 0, maxLongTaskMs: 0,
          reset() { this.longTasks = 0; this.longTaskMs = 0; this.maxLongTaskMs = 0; },
        };
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              window.__bench.longTasks++;
              window.__bench.longTaskMs += e.duration;
              if (e.duration > window.__bench.maxLongTaskMs) window.__bench.maxLongTaskMs = e.duration;
            }
          }).observe({ type: "longtask", buffered: false });
        } catch {}
        window.__domTranscript = () => {
          const ids = [...document.querySelectorAll(".project-chat-reading > .project-chat-message[data-message-id]")].map((el) => el.getAttribute("data-message-id"));
          const notices = document.querySelectorAll(".project-chat-reading > .project-chat-record, .project-chat-reading > .project-chat-model-switch, .project-chat-reading > .project-chat-interrupted").length;
          let tools = 0;
          for (const el of document.querySelectorAll(".project-chat-reading > .project-chat-activity > .project-chat-activity-window")) {
            const m = /Tool activity, (\\d+) call/.exec(el.getAttribute("aria-label") || "");
            if (m) tools += Number(m[1]);
          }
          return { ids, total: ids.length + notices + tools, working: Boolean(document.querySelector(".project-chat-working")) };
        };
      })();`,
    });

    const writeLine = async (stream, raw) => {
      const line = raw.endsWith("\n") ? raw : raw + "\n";
      if (!stream.destroyed && !stream.write(line)) await once(stream, "drain");
    };
    const waitRendered = async (lastId) => {
      const deadline = Date.now() + 180_000;
      const check = `(() => {
        const d = window.__domTranscript();
        return !d.working && Boolean(document.querySelector('[data-message-id=' + ${JSON.stringify(JSON.stringify(lastId))} + ']'));
      })()`;
      while (!(await evaluate(check))) {
        if (Date.now() > deadline) throw new Error(`Browser did not finish rendering ${lastId} within 180s.`);
        await sleep(25);
      }
      await evaluate(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))`);
    };
    const readMetrics = async () => {
      const { metrics } = await send("Performance.getMetrics");
      const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
      return {
        taskMs: (map.TaskDuration ?? 0) * 1000,
        scriptMs: (map.ScriptDuration ?? 0) * 1000,
        layoutMs: ((map.LayoutDuration ?? 0) + (map.RecalcStyleDuration ?? 0)) * 1000,
        heapMB: (map.JSHeapUsedSize ?? 0) / MB,
      };
    };

    const streamReady = nextStream();
    await send("Page.navigate", { url: appUrl });
    const stream = await streamReady;
    activeStreams.add(stream);
    await writeLine(stream, recording.initialLine);
    await waitRendered(recording.initialLastId);
    await sleep(150);
    const initialDom = await evaluate("window.__domTranscript()");
    const domMismatches = [];
    if (initialDom.total !== recording.initialCount || JSON.stringify(initialDom.ids) !== JSON.stringify(recording.initialIds)) {
      domMismatches.push(`initial: DOM ${initialDom.total} vs Bridge ${recording.initialCount}`);
    }

    await send("Emulation.setCPUThrottlingRate", { rate: 6 });
    const perTurn = [];
    for (let i = 0; i < recording.turns.length; i++) {
      const t = recording.turns[i];
      await evaluate("window.__bench.reset()");
      const m0 = await readMetrics();
      const t0 = performance.now();
      for (let j = 0; j < t.lines.length; j++) {
        await writeLine(stream, t.lines[j]);
        if (paceMs > 0 && (j + 1) % 3 === 0) await sleep(paceMs);
      }
      await waitRendered(t.lastId);
      const wallMs = performance.now() - t0;
      const m1 = await readMetrics();
      const long = await evaluate("({ longTasks: window.__bench.longTasks, longTaskMs: window.__bench.longTaskMs, maxLongTaskMs: window.__bench.maxLongTaskMs })");
      const dom = await evaluate("window.__domTranscript()");
      if (dom.total !== t.expectedCount || JSON.stringify(dom.ids) !== JSON.stringify(t.expectedIds)) {
        domMismatches.push(`turn ${i + 1}: DOM ${dom.total} (${dom.ids.length} prose) vs Bridge ${t.expectedCount} (${t.expectedIds.length} prose)`);
      }
      perTurn.push({
        turn: i + 1,
        snapshots: t.snapshots,
        streamedMB: t.bytes / MB,
        mainThreadMs: m1.taskMs - m0.taskMs,
        scriptMs: m1.scriptMs - m0.scriptMs,
        layoutMs: m1.layoutMs - m0.layoutMs,
        longTasks: long.longTasks,
        longTaskMs: long.longTaskMs,
        maxLongTaskMs: long.maxLongTaskMs,
        wallMs,
        heapMB: m1.heapMB,
      });
    }
    await send("Emulation.setCPUThrottlingRate", { rate: 1 });

    // Check mid-turn browser tabs (attached before and after a trim) in the real UI DOM.
    let midTurnTabsChecked = 0;
    for (const [label, mid] of [["midBeforeTrim", recording.midBeforeTrim], ["midAfterTrim", recording.midAfterTrim]]) {
      if (!mid) continue;
      for (const s of activeStreams) { try { s.end(); } catch {} }
      activeStreams.clear();
      await send("Page.navigate", { url: "about:blank" });
      await sleep(80);
      const midReady = nextStream();
      await send("Page.navigate", { url: appUrl });
      const midStream = await midReady;
      activeStreams.add(midStream);
      for (const line of mid.lines) await writeLine(midStream, line);
      await waitRendered(mid.lastId);
      const dom = await evaluate("window.__domTranscript()");
      midTurnTabsChecked++;
      if (dom.total !== mid.expectedCount || JSON.stringify(dom.ids) !== JSON.stringify(mid.expectedIds)) {
        domMismatches.push(`${label}: DOM ${dom.total} vs Bridge ${mid.expectedCount}`);
      }
    }

    const sum = (key) => perTurn.reduce((n, r) => n + r[key], 0);
    return {
      cpuThrottle: 6,
      paceMs,
      turns: perTurn.length,
      streamedMB: sum("streamedMB"),
      snapshots: sum("snapshots"),
      sixTurnsMainThreadMs: sum("mainThreadMs"),
      sixTurnsScriptMs: sum("scriptMs"),
      sixTurnsLayoutMs: sum("layoutMs"),
      sixTurnsLongTasks: sum("longTasks"),
      sixTurnsLongTaskMs: sum("longTaskMs"),
      sixTurnsWallMs: sum("wallMs"),
      perTurnMeanMainThreadMs: sum("mainThreadMs") / perTurn.length,
      perTurnMeanScriptMs: sum("scriptMs") / perTurn.length,
      maxLongTaskMs: Math.max(...perTurn.map((r) => r.maxLongTaskMs)),
      peakHeapMB: Math.max(...perTurn.map((r) => r.heapMB)),
      domMismatches: domMismatches.length,
      firstDomMismatch: domMismatches[0] ?? null,
      midTurnTabsChecked,
    };
  } finally {
    for (const s of activeStreams) { try { s.destroy(); } catch {} }
    cdp?.close();
    killTree(child.pid);
    await new Promise((ok) => server.close(ok));
    for (let attempt = 0; attempt < 10; attempt++) {
      try { rmSync(profile, { recursive: true, force: true }); break; }
      catch { await sleep(200); }
    }
  }
}

const out = { dist, runs, results: {} };
try {
  for (const [name, run] of Object.entries(SCENARIOS)) {
    if (only && !only.includes(name)) continue;
    const samples = [];
    for (let i = 0; i < runs; i++) samples.push(await run());
    const row = {};
    for (const key of Object.keys(samples[0])) {
      const values = samples.map((sample) => sample[key]);
      row[key] = typeof values[0] !== "number" ? values[0]
        : /Ms$/.test(key) ? Math.round(median(values))
        : Math.round(median(values) * 100) / 100;
      // Counts and bytes are expected to be the same every run; say so when they are not.
      if (typeof values[0] === "number" && !/Ms$/.test(key) && new Set(values).size > 1) row[key + "Range"] = [Math.min(...values), Math.max(...values)].map((v) => Math.round(v * 100) / 100);
      if (typeof values[0] !== "number" && new Set(values.map(String)).size > 1) row[key + "Varies"] = true;
    }
    out.results[name] = row;
    console.error(`${name}: ${JSON.stringify(row)}`);
  }
  if (browserFlag || only?.includes("browser")) {
    const samples = [];
    for (let i = 0; i < runs; i++) samples.push(await measureBrowserOnce());
    const row = {};
    for (const key of Object.keys(samples[0])) {
      const values = samples.map((sample) => sample[key]);
      row[key] = typeof values[0] !== "number" ? values[0]
        : /Ms$/.test(key) ? Math.round(median(values))
        : Math.round(median(values) * 100) / 100;
    }
    out.results.browser = row;
    console.error(`browser: ${JSON.stringify(row)}`);
  }
  if (recordTo) {
    await withChat(async ({ chat, project, turn, fill }) => {
      await fill(NORMAL);
      out.recorded = [];
      for (let i = 1; i <= 6; i++) {
        const lines = [];
        const tab = openTab({ lines });
        await chat.stream(project, tab.res);
        await turn(NORMAL);
        tab.leave();
        const file = resolve(`${recordTo}-${i}.ndjson`);
        writeFileSync(file, lines.filter((line) => line.trim()).join(""));
        // The first snapshot is the one a tab is sent when it opens; the rest came during the turn.
        out.recorded.push({ file, lines: lines.length, snapshotsDuringTurn: tab.snapshots - 1, MB: Math.round(tab.bytes / MB * 100) / 100 });
      }
    });
  }
} finally {
  for (let attempt = 0; attempt < 10; attempt++) {
    try { rmSync(scratch, { recursive: true, force: true }); break; }
    catch { await sleep(200); }
  }
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
