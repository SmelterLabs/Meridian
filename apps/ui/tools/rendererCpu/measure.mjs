// Served-Chrome renderer CPU measurement for card 86akke62k.
//
//   node apps/ui/tools/rendererCpu/measure.mjs --seconds 20 \
//     --series none,no-animations,hide-parked,no-animations+hide-parked \
//     --out C:/tmp/run.json --label before
//
// Launches its OWN Chrome against the Bridge-served UI (never the maintainer's window),
// drives it into Focus mode on one streaming worker, and reports per stage:
//   * renderer CPU as a percentage of ONE core, sampled two independent ways
//   * scripting / layout / paint / compositing attribution from a real trace
//   * whether the visible deltas were genuine transcript text
//   * whether Focus-mode PARKED tiles still mutate while off-screen
//   * hover + wheel frame cadence during the same stream
//
// Every stage runs in ONE Chrome session against ONE page, so the stages
// differ only by the ablation under test. A CDP command that does not answer
// is recorded as a finding, never fatal: acceptance for this card recorded a
// renderer too busy to answer CDP within 15 s, and reproducing that is data.

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Cdp, httpJson } from "./cdp.mjs";
import { attributeTrace, bucketShare } from "./traceAttribution.mjs";
import { PROBE_SOURCE, OBSERVER_PATCH_SOURCE } from "./pageProbe.mjs";

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

/** Each ablation is a stylesheet injected into the running served app. */
const ABLATIONS = {
  "no-animations": "*,*::before,*::after{animation:none !important;}",
  "hide-parked": ".mc-worker-offscreen{content-visibility:hidden !important;}",
  "no-tile-glow": ".chat-tile--working::after{animation:none !important;}",
  "no-activity-breathe": ".chat-current-activity{animation:none !important;}",
  "no-working-dot": ".chat-working-dot{animation:none !important;}",
  "no-busy-dots": ".chat-busy-dot,.chat-action-dot--pulse{animation:none !important;}",
  "no-typewriter-cursor": ".chat-typewriter-reveal::after{animation:none !important;}",
  "no-rail-pulses":
    ".mc-project-dot.working,.mc-attempts-row--active,.mc-tile-attention::after{animation:none !important;}",
  // Does FORCING the animations onto their own compositor layer buy what
  // removing them buys? If it does, the defect is main-thread animation
  // ticking and the fix is promotion, not deletion.
  "promote-animated":
    ".chat-tile--working::after,.chat-current-activity,.chat-working-dot,.chat-busy-dot,"
    + ".chat-action-dot--pulse,.chat-typewriter-reveal::after,.mc-project-dot.working,"
    + ".mc-attempts-row--active,.mc-tile-attention::after{will-change:opacity,transform !important;}",
  // Focus mode parks non-focused workers at left:-12000px / 1x1 / overflow
  // hidden. Blink clips them away, decides their animations cannot change
  // anything visible (compositeFailed = kAnimationHasNoVisibleChange), declines
  // to accelerate them - and then ticks them on the MAIN thread at 60 Hz. These
  // two stages are the lever that finding implies: stop running an animation
  // nobody can see. `pause` is the candidate fix (it matches the
  // `[data-stage-hidden]` idiom already in missionControl.css); `none` is the
  // ceiling of the same lever, and the gap between them says whether a paused
  // animation still costs.
  "pause-parked-animations":
    ".mc-worker-offscreen,.mc-worker-offscreen *,.mc-worker-offscreen *::before,"
    + ".mc-worker-offscreen *::after{animation-play-state:paused !important;}",
  "no-parked-animations":
    ".mc-worker-offscreen,.mc-worker-offscreen *,.mc-worker-offscreen *::before,"
    + ".mc-worker-offscreen *::after{animation:none !important;}",
  // THE SHIPPED FIX, byte-identical to the rule added to missionControl.css.
  // The running Bridge serves the MAIN checkout's apps/ui/dist, so a worktree
  // build cannot be measured by rebuilding; the after-number is produced the
  // same way every other number on this card was - by putting the exact rule
  // in front of the served build and measuring. `npm run build:publish` proves
  // the rule reaches dist; this stage proves what it costs.
  "fix-shipped":
    ".mc-worker-offscreen,.mc-worker-offscreen *,.mc-worker-offscreen *::before,"
    + ".mc-worker-offscreen *::after{animation-play-state:paused !important;}",
  // Answers "does cost grow with transcript length?" without touching the
  // app: keep only the last eight transcript rows laid out and painted.
  "short-transcript":
    '[data-testid="chat-transcript"] > *:not(:nth-last-child(-n+8)){display:none !important;}',
};

const TRACE_CATEGORIES = [
  // No "toplevel": its ThreadControllerImpl::RunTask wrappers are message-pump
  // waits, and in the first trial of this harness they booked 12.2 s of "self
  // time" on Chrome_ChildIOThread over a 20 s window.
  // No "cc" or "v8.execute" either: between them they emitted enough events
  // over 20 s to stall the collector for minutes.
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing",
];

function args() {
  const out = {
    seconds: 20, mode: "focus", url: "http://127.0.0.1:8740/chat/", port: 0,
    label: "run", out: "", keepOpen: false, worker: "", trace: true,
    settleMs: 12000, hover: true, project: "Meridian",
    deltaWaitMs: 90000, minDeltaChars: 300, attempts: 3, minWindowChars: 400,
    series: ["none"], instrumentObservers: false,
  };
  const argv = process.argv.slice(2);
  const num = (v) => Number(v);
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--seconds") { out.seconds = num(v); i += 1; }
    else if (k === "--settle") { out.settleMs = num(v); i += 1; }
    else if (k === "--mode") { out.mode = v; i += 1; }
    else if (k === "--url") { out.url = v; i += 1; }
    else if (k === "--port") { out.port = num(v); i += 1; }
    else if (k === "--label") { out.label = v; i += 1; }
    else if (k === "--out") { out.out = v; i += 1; }
    else if (k === "--worker") { out.worker = v; i += 1; }
    else if (k === "--project") { out.project = v; i += 1; }
    else if (k === "--delta-wait") { out.deltaWaitMs = num(v); i += 1; }
    else if (k === "--min-delta-chars") { out.minDeltaChars = num(v); i += 1; }
    else if (k === "--attempts") { out.attempts = num(v); i += 1; }
    else if (k === "--min-window-chars") { out.minWindowChars = num(v); i += 1; }
    else if (k === "--series") { out.series = v.split(",").map((x) => x.trim()).filter(Boolean); i += 1; }
    else if (k === "--keep-open") out.keepOpen = true;
    else if (k === "--no-trace") out.trace = false;
    else if (k === "--no-hover") out.hover = false;
    else if (k === "--instrument-observers") out.instrumentObservers = true;
  }
  if (!out.port) out.port = 9500 + Math.floor(Math.random() * 400);
  return out;
}

/** psutil delta over `seconds` — the acceptance's own method, reproduced. */
function sampleOsCpu(pid, seconds) {
  const code = [
    "import psutil,sys,time,json",
    "p=psutil.Process(int(sys.argv[1]))",
    "p.cpu_percent()",
    "t0=time.time()",
    "time.sleep(float(sys.argv[2]))",
    "pct=p.cpu_percent()",
    "print(json.dumps({'pid':p.pid,'duration_s':round(time.time()-t0,3),'cpu_pct_one_core':round(pct,3),'rss_mb':round(p.memory_info().rss/1048576,1),'num_threads':p.num_threads()}))",
  ].join("\n");
  return new Promise((resolve) => {
    const child = spawn("python", ["-c", code, String(pid), String(seconds)], { windowsHide: true });
    let buf = "";
    let err = "";
    child.stdout.on("data", (d) => { buf += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", () => {
      try { resolve(JSON.parse(buf.trim().split("\n").pop())); }
      catch { resolve({ error: err.trim() || "psutil sample failed", raw: buf.trim() }); }
    });
  });
}

// "Visible" must mean INTERSECTS THE VIEWPORT, not merely "not parked".
// Mission Control keeps every project's stage mounted and slides the inactive
// ones ~200 000 px left; an earlier trial counted four of those as on-screen.
const LAYOUT_SNAPSHOT = `(() => {
  const tiles = Array.from(document.querySelectorAll('[data-testid="chat-tile"]'));
  const onScreen = (r) => r.width > 1 && r.height > 1 &&
    r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  const shot = tiles.map(t => { const r = t.getBoundingClientRect(); return {
    parked: Boolean(t.closest('.mc-worker-offscreen')),
    onScreen: onScreen(r),
    w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x),
    chars: (t.textContent||'').length, els: t.getElementsByTagName('*').length,
    scrollerChildren: (t.querySelector('[data-testid="chat-transcript"]')?.children.length) ?? 0,
    working: Boolean(t.querySelector('[data-testid="chat-working"]')) }; });
  return JSON.stringify({
    stageClass: document.querySelector('.mc-stage')?.className || null,
    chatTiles: shot.length,
    onScreenTiles: shot.filter(s => s.onScreen).length,
    offViewportTiles: shot.filter(s => !s.onScreen && !s.parked).length,
    parkedTiles: shot.filter(s => s.parked).length,
    workingTiles: shot.filter(s => s.working).length,
    visibleWorkingTiles: shot.filter(s => s.working && s.onScreen).length,
    parkedWorkingTiles: shot.filter(s => s.working && s.parked).length,
    visibleChars: shot.filter(s => s.onScreen).reduce((a, s) => a + s.chars, 0),
    visibleElements: shot.filter(s => s.onScreen).reduce((a, s) => a + s.els, 0),
    parkedChars: shot.filter(s => s.parked).reduce((a, s) => a + s.chars, 0),
    parkedElements: shot.filter(s => s.parked).reduce((a, s) => a + s.els, 0),
    tiles: shot,
    terminals: document.querySelectorAll('.xterm').length,
    hidden: document.hidden, visibilityState: document.visibilityState,
    dpr: devicePixelRatio, innerWidth, innerHeight });
})()`;

const VISIBLE_CHARS = `(() => {
  const onScreen = (r) => r.width > 1 && r.height > 1 &&
    r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  let chars = 0, working = 0;
  for (const t of document.querySelectorAll('[data-testid="chat-tile"]')) {
    if (!onScreen(t.getBoundingClientRect())) continue;
    chars += (t.textContent || '').length;
    if (t.querySelector('[data-testid="chat-working"]')) working += 1;
  }
  return JSON.stringify({ chars, working });
})()`;

const CLICK_A_WORKING_SEAT = '(() => {'
  + ' const btns = Array.from(document.querySelectorAll(".mc-worker-tile"));'
  + ' const working = btns.filter(b => b.classList.contains("is-working"));'
  + ' if (working.length && !working.some(b => b.classList.contains("is-selected"))) { working[0].click(); return 1; }'
  + ' return 0; })()';

const CLEAR_ABLATIONS =
  '(() => { for (const el of document.querySelectorAll(\'style[id^="meridian-ablation-"]\')) el.remove(); return 1; })()';

function metricMap(m) {
  return m.ok ? Object.fromEntries(m.value.metrics.map((x) => [x.name, x.value])) : null;
}

function cpuOf(procInfo, pid) {
  const hit = procInfo?.value?.processInfo?.find((x) => x.id === pid);
  return hit ? (hit.cpuTime ?? 0) : null;
}

async function main() {
  const opts = args();
  const profileDir = mkdtempSync(join(tmpdir(), `meridian-86akke62k-${opts.label}-`));
  const notes = [];
  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${opts.port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter,CalculateNativeWinOcclusion",
    // The first trial of this harness measured 0.5% of a core and zero rAF
    // callbacks: Chrome had backgrounded the window, so nothing rendered at
    // all. The card is about a VISIBLE tile, so the renderer must be visible.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--start-maximized",
    "--new-window",
    opts.url,
  ], { detached: false, stdio: "ignore", windowsHide: false });

  const cleanup = () => { if (!opts.keepOpen) { try { chrome.kill(); } catch { /* gone */ } } };
  process.on("exit", cleanup);

  // --- attach ------------------------------------------------------------
  let version = null;
  for (let i = 0; i < 60 && !version; i += 1) {
    try { version = await httpJson(`http://127.0.0.1:${opts.port}/json/version`, 2000); }
    catch { await sleep(500); }
  }
  if (!version) throw new Error(`Chrome never opened a debugging port on ${opts.port}`);

  const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
  let page = null;
  for (let i = 0; i < 40 && !page; i += 1) {
    const { targetInfos } = await cdp.send("Target.getTargets");
    page = targetInfos.find((t) => t.type === "page" && t.url.includes("/chat"));
    if (!page) await sleep(500);
  }
  if (!page) throw new Error("no /chat page target appeared");
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
  const S = { sessionId };
  await cdp.send("Runtime.enable", {}, S);
  await cdp.send("Page.enable", {}, S);
  await cdp.trySend("Performance.enable", { timeDomain: "threadTicks" }, S);
  await cdp.trySend("Page.bringToFront", {}, { ...S, timeoutMs: 10000 });

  // Optional diagnostic pass: patch ResizeObserver / IntersectionObserver and
  // the layout-reading accessors BEFORE any app script runs, then reload so
  // the patches see the observers ChatTile builds on mount. The patches add
  // per-call overhead, so a run with this on reports behaviour, not CPU.
  if (opts.instrumentObservers) {
    const added = await cdp.trySend("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVER_PATCH_SOURCE }, { ...S, timeoutMs: 10000 });
    if (!added.ok) notes.push(`observer instrumentation failed to install: ${added.error}`);
    else {
      await cdp.trySend("Page.reload", { ignoreCache: false }, { ...S, timeoutMs: 15000 });
      await sleep(6000);
    }
  }

  const evaluate = async (expression, timeoutMs = 15000) => {
    const r = await cdp.trySend("Runtime.evaluate", { expression, returnByValue: true }, { ...S, timeoutMs });
    if (!r.ok) return { ok: false, error: r.error, timedOut: r.timedOut };
    if (r.value.exceptionDetails) {
      return { ok: false, error: r.value.exceptionDetails.exception?.description ?? "exception" };
    }
    return { ok: true, value: r.value.result?.value };
  };
  const json = async (expression) => {
    const r = await evaluate(expression);
    return r.ok && r.value ? JSON.parse(r.value) : { error: r.error ?? "no value" };
  };

  // --- pick the project whose seats are actually working -----------------
  // A fresh Chrome profile has no stage preference, so it lands on whichever
  // project the registry lists first. The card is about Meridian's own fleet.
  const projectPick = { requested: opts.project };
  for (let i = 0; i < 40; i += 1) {
    const rows = await json(`JSON.stringify(Array.from(document.querySelectorAll('.mc-project-row')).map(r => ({
      name: (r.querySelector('.mc-project-name')?.textContent || '').trim(),
      active: r.classList.contains('active') })))`);
    if (Array.isArray(rows) && rows.length) { projectPick.rows = rows; break; }
    await sleep(500);
  }
  if (opts.project && projectPick.rows) {
    projectPick.result = await json(`(() => {
      const want = ${JSON.stringify(opts.project)}.toLowerCase();
      const row = Array.from(document.querySelectorAll('.mc-project-row'))
        .find(r => (r.querySelector('.mc-project-name')?.textContent || '').trim().toLowerCase() === want);
      if (!row) return JSON.stringify({ clicked: false });
      const already = row.classList.contains('active');
      if (!already) row.click();
      return JSON.stringify({ clicked: true, alreadyActive: already });
    })()`);
    await sleep(4000);
  }

  // --- wait for the stage, then drive the layout -------------------------
  let staged = null;
  for (let i = 0; i < 60; i += 1) {
    const r = await json(`JSON.stringify({
      tiles: document.querySelectorAll('[data-testid="chat-tile"]').length,
      toggle: Boolean(document.querySelector('[data-testid="mc-layout-focus"]')),
      workers: Array.from(document.querySelectorAll('.mc-worker-tile')).map(b => ({
        label: (b.textContent||'').trim(), folder: b.getAttribute('data-folder'),
        working: b.classList.contains('is-working'), selected: b.classList.contains('is-selected') })) })`);
    if (!r.error) { staged = r; if (r.toggle && r.tiles > 0) break; }
    await sleep(1000);
  }
  if (!staged?.toggle) notes.push("the page never reported a stage layout toggle; measurement continued against whatever rendered");

  await evaluate(`(document.querySelector('[data-testid="mc-layout-${opts.mode === "all" ? "all" : "focus"}"]')?.click(), 1)`);
  await sleep(2000);

  const selection = await json(`(() => {
    const btns = Array.from(document.querySelectorAll('.mc-worker-tile'));
    const want = ${JSON.stringify(opts.worker)};
    const byName = want ? btns.find(b => (b.textContent||'').toLowerCase().includes(want.toLowerCase())) : null;
    const working = btns.filter(b => b.classList.contains('is-working'));
    const target = byName || working[0] || btns[0];
    if (!target) return JSON.stringify({ picked: null, workingCount: 0, total: btns.length });
    const out = { picked: (target.textContent||'').trim(), folder: target.getAttribute('data-folder'),
      wasWorking: target.classList.contains('is-working'), workingCount: working.length, total: btns.length,
      workingLabels: working.map(b => (b.textContent||'').trim()) };
    target.click();
    return JSON.stringify(out);
  })()`);

  await sleep(opts.settleMs);
  const layoutBefore = await json(LAYOUT_SNAPSHOT);

  // --- hold until the visible tile is genuinely streaming -----------------
  // The card's ceiling is "during genuine visible transcript deltas". A tile
  // that has gone quiet measures the idle case and proves nothing.
  const deltaWatch = { samples: [], satisfied: false, repicks: 0 };
  {
    const deadline = Date.now() + opts.deltaWaitMs;
    let last = null;
    while (Date.now() < deadline) {
      const now = await json(VISIBLE_CHARS);
      if (!now.error) {
        const stamped = { at: Date.now(), ...now };
        if (last) deltaWatch.samples.push({ dtMs: stamped.at - last.at, dChars: stamped.chars - last.chars, working: stamped.working });
        last = stamped;
        const recent = deltaWatch.samples.slice(-3);
        const grown = recent.reduce((a, x) => a + Math.max(0, x.dChars), 0);
        if (recent.length >= 3 && grown >= opts.minDeltaChars) { deltaWatch.satisfied = true; break; }
      }
      if (deltaWatch.samples.length >= 4 && deltaWatch.samples.slice(-4).every((x) => x.dChars <= 0)) {
        deltaWatch.repicks += 1;
        await evaluate(CLICK_A_WORKING_SEAT);
        deltaWatch.samples.length = 0;
        last = null;
        await sleep(3000);
      }
      await sleep(2000);
    }
    if (!deltaWatch.satisfied) {
      notes.push(`no visible tile grew by ${opts.minDeltaChars} chars within ${opts.deltaWaitMs} ms before the first stage`);
    }
  }

  // --- identify the renderer process -------------------------------------
  // SystemInfo.getProcessInfo lists every renderer but never says which hosts
  // this page, and Chrome keeps spares alive. Pin it by burning a known
  // ~700 ms inside the page: guessing "the first renderer" measured a spare
  // process at 0.001 s in the first trial of this harness.
  const pinBefore = await cdp.trySend("SystemInfo.getProcessInfo", {}, { timeoutMs: 10000 });
  await evaluate(`(() => { const t = performance.now(); let n = 0; while (performance.now() - t < 700) n += Math.sqrt(n + 1); return n; })()`);
  const pinAfter = await cdp.trySend("SystemInfo.getProcessInfo", {}, { timeoutMs: 10000 });
  let pinDelta = null;
  let measuredPid = null;
  if (pinBefore.ok && pinAfter.ok) {
    pinDelta = pinAfter.value.processInfo
      .filter((p) => p.type === "renderer")
      .map((p) => ({ pid: p.id, cpuSeconds: Math.round(((p.cpuTime ?? 0) - (cpuOf(pinBefore, p.id) ?? 0)) * 1000) / 1000 }))
      .sort((a, b) => b.cpuSeconds - a.cpuSeconds);
    if (pinDelta.length && pinDelta[0].cpuSeconds >= 0.3) measuredPid = pinDelta[0].pid;
    else notes.push(`renderer pin was inconclusive: ${JSON.stringify(pinDelta)}`);
  }
  if (!measuredPid && pinAfter.ok) {
    measuredPid = pinAfter.value.processInfo.find((p) => p.type === "renderer")?.id ?? null;
  }

  // --- one measurement window --------------------------------------------
  const traceEvents = [];
  if (opts.trace) cdp.on("Tracing.dataCollected", (p) => { if (p.value) traceEvents.push(...p.value); });

  const runWindow = async () => {
    traceEvents.length = 0;
    const probeStart = await evaluate(PROBE_SOURCE);
    if (!probeStart.ok) notes.push(`page probe failed to install: ${probeStart.error}`);
    const observerBefore = opts.instrumentObservers
      ? await json(`JSON.stringify(globalThis.__meridianObserverCounts ?? null)`)
      : null;
    const metricsBefore = await cdp.trySend("Performance.getMetrics", {}, { ...S, timeoutMs: 15000 });
    const procBefore = await cdp.trySend("SystemInfo.getProcessInfo", {}, { timeoutMs: 10000 });

    let tracingOn = false;
    if (opts.trace) {
      const started = await cdp.trySend("Tracing.start", {
        transferMode: "ReportEvents",
        traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: TRACE_CATEGORIES },
      }, { timeoutMs: 15000 });
      tracingOn = started.ok;
      if (!started.ok) notes.push(`Tracing.start failed: ${started.error}`);
    }

    const osSample = measuredPid
      ? sampleOsCpu(measuredPid, opts.seconds)
      : Promise.resolve({ error: "no renderer pid from SystemInfo.getProcessInfo" });

    await sleep(opts.seconds * 1000);

    let trace = null;
    if (tracingOn) {
      const done = new Promise((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), 60000);
        cdp.on("Tracing.tracingComplete", () => { clearTimeout(timer); resolve("complete"); });
      });
      await cdp.trySend("Tracing.end", {}, { timeoutMs: 15000 });
      if (await done === "timeout") notes.push("Tracing.tracingComplete never arrived; the trace may be partial");
      // The RENDERER process only: the card's ceiling is renderer CPU, and a
      // whole-trace sum folds in the browser and GPU processes.
      trace = attributeTrace(traceEvents, { pidFilter: measuredPid });
    }

    const metricsAfter = await cdp.trySend("Performance.getMetrics", {}, { ...S, timeoutMs: 15000 });
    const probe = await json(`JSON.stringify(globalThis.__meridianCpuProbe.report())`);
    const observerAfter = opts.instrumentObservers
      ? await json(`JSON.stringify(globalThis.__meridianObserverCounts ?? null)`)
      : null;
    const os = await osSample;
    const procAfter = await cdp.trySend("SystemInfo.getProcessInfo", {}, { timeoutMs: 10000 });
    const layout = await json(LAYOUT_SNAPSHOT);
    const animations = await json(`(() => {
      const list = document.getAnimations().map((a) => {
        const t = a.effect && a.effect.target;
        const kf = (() => { try { return a.effect.getKeyframes(); } catch { return []; } })();
        return {
          name: a.animationName || (a.constructor && a.constructor.name) || "?",
          playState: a.playState,
          pseudo: (a.effect && a.effect.pseudoElement) || null,
          target: t ? (t.tagName.toLowerCase() + (t.className && typeof t.className === "string" ? "." + t.className.trim().split(/\s+/).join(".") : "")) : null,
          keyframeOffsets: kf.map((k) => k.offset),
          properties: [...new Set(kf.flatMap((k) => Object.keys(k).filter((p) => p !== "offset" && p !== "computedOffset" && p !== "easing" && p !== "composite")))],
        };
      });
      const byName = {};
      for (const a of list) {
        const key = a.name + (a.pseudo || "");
        byName[key] = byName[key] || { count: 0, running: 0, properties: a.properties, keyframeOffsets: a.keyframeOffsets, sample: a.target, pseudo: a.pseudo };
        byName[key].count += 1;
        if (a.playState === "running") byName[key].running += 1;
      }
      return JSON.stringify({ total: list.length, running: list.filter((a) => a.playState === "running").length, byName });
    })()`);

    const mb = metricMap(metricsBefore);
    const ma = metricMap(metricsAfter);
    const metricDelta = mb && ma
      ? Object.fromEntries(Object.keys(ma).filter((k) => typeof ma[k] === "number")
          .map((k) => [k, Math.round((ma[k] - (mb[k] ?? 0)) * 1e4) / 1e4]))
      : null;

    const cpuSeconds = (cpuOf(procAfter, measuredPid) ?? 0) - (cpuOf(procBefore, measuredPid) ?? 0);
    const processes = procBefore.ok && procAfter.ok
      ? procAfter.value.processInfo.map((p) => ({
          pid: p.id, type: p.type,
          cpuSeconds: Math.round(((p.cpuTime ?? 0) - (cpuOf(procBefore, p.id) ?? 0)) * 1000) / 1000,
        }))
      : null;

    return {
      renderer: {
        measured_pid: measuredPid,
        cpu_seconds_over_window: Math.round(cpuSeconds * 1000) / 1000,
        cpu_pct_one_core_from_cdp: Math.round((cpuSeconds / opts.seconds) * 1000) / 10,
        cpu_pct_one_core_from_psutil: os.cpu_pct_one_core ?? null,
        psutil_sample: os,
        all_processes: processes,
      },
      performance_metrics_delta: metricDelta,
      attribution: trace
        ? {
            source: "devtools.timeline trace, renderer process only, SELF time, nesting-aware",
            trace_events: traceEvents.length,
            buckets_ms: Object.fromEntries(Object.entries(trace.buckets).map(([k, v]) => [k, Math.round(v / 100) / 10])),
            buckets_pct: bucketShare(trace.buckets),
            total_self_ms: Math.round(trace.totalSelfUs / 100) / 10,
            by_thread_ms: trace.byThread.slice(0, 8).map((t) => ({ thread: t.thread, ms: Math.round(t.us / 100) / 10 })),
            top_events_ms: trace.byName.slice(0, 25).map((e) => ({ name: e.name, bucket: e.bucket, ms: Math.round(e.us / 100) / 10 })),
          }
        : { error: "no trace captured" },
      stream_probe: probe,
      animations,
      observer_counts: observerBefore && observerAfter && !observerBefore.error && !observerAfter.error
        ? Object.fromEntries(Object.keys(observerAfter).map((k) => [k, observerAfter[k] - (observerBefore[k] ?? 0)]))
        : null,
      layout,
      visibleDelta: probe?.charDelta?.visible ?? 0,
    };
  };

  /** Run windows until the visible tile really grew; keep the best. */
  const runStage = async (name) => {
    const wanted = name === "none" ? [] : name.split("+");
    await evaluate(CLEAR_ABLATIONS);
    const applied = [];
    for (const a of wanted) {
      const css = ABLATIONS[a];
      if (!css) { notes.push(`unknown ablation "${a}"`); continue; }
      const r = await evaluate(`(() => {
        const el = document.createElement("style");
        el.id = ${JSON.stringify(`meridian-ablation-${a}`)};
        el.textContent = ${JSON.stringify(css)};
        document.head.appendChild(el);
        return el.id;
      })()`);
      applied.push({ name: a, ok: r.ok, error: r.ok ? undefined : r.error });
    }
    await sleep(applied.length ? 4000 : 1500);

    const tries = [];
    let best = null;
    for (let attempt = 1; attempt <= opts.attempts; attempt += 1) {
      const w = await runWindow();
      tries.push({
        attempt,
        visibleCharDelta: w.visibleDelta,
        parkedCharDelta: w.stream_probe?.charDelta?.parked ?? 0,
        rendererPct: w.renderer.cpu_pct_one_core_from_cdp,
      });
      if (!best || w.visibleDelta > best.visibleDelta) best = w;
      if (w.visibleDelta >= opts.minWindowChars) break;
      if (attempt < opts.attempts) { await evaluate(CLICK_A_WORKING_SEAT); await sleep(4000); }
    }
    if (best.visibleDelta < opts.minWindowChars) {
      notes.push(`stage "${name}": best window saw ${best.visibleDelta} visible chars of delta over ${tries.length} attempts (wanted ${opts.minWindowChars})`);
    }
    return { stage: name, ablations: applied, attempts: tries, genuine_visible_deltas: best.visibleDelta >= opts.minWindowChars, ...best };
  };

  const stages = [];
  for (const name of opts.series) stages.push(await runStage(name));

  // --- hover + wheel, during the same stream, with no ablation ------------
  await evaluate(CLEAR_ABLATIONS);
  await sleep(2000);
  let hover = { skipped: true };
  if (opts.hover) {
    const installed = await evaluate(PROBE_SOURCE);
    const inputErrors = [];
    const t0 = Date.now();
    for (let i = 0; i < 60; i += 1) {
      const r = await cdp.trySend("Input.dispatchMouseEvent", {
        type: "mouseMoved", x: 700 + (i % 20) * 12, y: 400 + ((i * 7) % 200), button: "none",
      }, { ...S, timeoutMs: 5000 });
      if (!r.ok) inputErrors.push(`mouseMoved: ${r.error}`);
      if (i % 3 === 0) {
        const w = await cdp.trySend("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: 700, y: 400, deltaX: 0, deltaY: i % 6 === 0 ? -120 : 120, button: "none",
        }, { ...S, timeoutMs: 5000 });
        if (!w.ok) inputErrors.push(`mouseWheel: ${w.error}`);
      }
      await sleep(50);
    }
    const duration = Date.now() - t0;
    const report = await json(`JSON.stringify(globalThis.__meridianCpuProbe.report())`);
    const cpu = measuredPid ? await sampleOsCpu(measuredPid, 4) : { error: "no renderer pid" };
    hover = {
      duration_ms: duration, probe_installed: installed.ok,
      input_errors: inputErrors.slice(0, 5), report,
      renderer_cpu_pct_one_core_after_input: cpu.cpu_pct_one_core ?? null,
    };
  }

  // --- CDP responsiveness, measured deliberately --------------------------
  const responsiveness = {};
  for (const [name, method, params] of [
    ["runtime", "Runtime.evaluate", { expression: "1+1", returnByValue: true }],
    ["page", "Page.getLayoutMetrics", {}],
    ["performance", "Performance.getMetrics", {}],
  ]) {
    const start = Date.now();
    const r = await cdp.trySend(method, params, { ...S, timeoutMs: 15000 });
    responsiveness[name] = {
      method, ms: Date.now() - start, ok: r.ok,
      timedOut: Boolean(r.timedOut), error: r.ok ? undefined : r.error,
    };
  }

  const report = {
    schema: "meridian-renderer-cpu-measurement/v2",
    card: "86akke62k",
    label: opts.label,
    generated_at: new Date().toISOString(),
    method: {
      chrome: version["User-Agent"],
      browser: version.Browser,
      url: opts.url,
      served_by: "Bridge 127.0.0.1:8740 out of apps/ui/dist (the real served build, not a dev server)",
      stage_mode_requested: opts.mode,
      window_seconds: opts.seconds,
      settle_ms: opts.settleMs,
      series: opts.series,
      windows_per_stage_max: opts.attempts,
      instrument_observers: opts.instrumentObservers,
      own_chrome_profile: profileDir,
      note: "a dedicated Chrome instance; the maintainer's own Meridian window was never attached to or altered",
    },
    project_pick: projectPick,
    staged,
    selection,
    renderer_pin: { measured_pid: measuredPid, pin_delta_seconds: pinDelta },
    layout_before: layoutBefore,
    delta_gate: deltaWatch,
    stages,
    summary: stages.map((s) => ({
      stage: s.stage,
      renderer_pct_one_core_cdp: s.renderer.cpu_pct_one_core_from_cdp,
      renderer_pct_one_core_psutil: s.renderer.cpu_pct_one_core_from_psutil,
      visible_char_delta: s.visibleDelta,
      parked_char_delta: s.stream_probe?.charDelta?.parked ?? null,
      genuine_visible_deltas: s.genuine_visible_deltas,
      visible_working_tiles: s.layout?.visibleWorkingTiles ?? null,
      recalc_style_count: s.performance_metrics_delta?.RecalcStyleCount ?? null,
      layout_count: s.performance_metrics_delta?.LayoutCount ?? null,
      script_s: s.performance_metrics_delta?.ScriptDuration ?? null,
      style_s: s.performance_metrics_delta?.RecalcStyleDuration ?? null,
      layout_s: s.performance_metrics_delta?.LayoutDuration ?? null,
      main_thread_s: s.performance_metrics_delta?.ThreadTime ?? null,
      process_s: s.performance_metrics_delta?.ProcessTime ?? null,
      fps: s.stream_probe?.fps ?? null,
      observer_counts: s.observer_counts ?? null,
      running_animations: s.animations?.running ?? null,
    })),
    hover_wheel: hover,
    cdp_responsiveness: responsiveness,
    cdp_timeouts: cdp.timeouts,
    notes,
  };

  const text = JSON.stringify(report, null, 2);
  if (opts.out) writeFileSync(opts.out, text);
  process.stdout.write(text + "\n");

  cdp.close();
  if (!opts.keepOpen) {
    chrome.kill();
    await sleep(1500);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* Chrome may still hold it */ }
  }
}

main().catch((err) => {
  process.stderr.write(`measure failed: ${err?.stack ?? err}\n`);
  process.exitCode = 1;
});
