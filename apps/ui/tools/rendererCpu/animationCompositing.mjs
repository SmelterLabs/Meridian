// Why do the chat tile's CSS animations tick on the MAIN thread? — card 86akke62k.
//
//   node apps/ui/tools/rendererCpu/animationCompositing.mjs --seconds 8 --out C:/tmp/ac.json
//
// The ablation series proved CSS animation is the renderer cost, and that a
// running animation forces exactly one style recalculation per frame
// (RecalcStyleCount 914 over 15 s = 60/s). Every one of those animations moves
// only `opacity` and `transform` — the two properties the compositor can run on
// its own thread without waking the main thread at all. So either Blink is
// refusing to accelerate them, or it is accelerating them and something else
// ticks. Blink writes the answer into the trace itself: every animation emits a
// `blink.animations` event carrying `compositeFailed`, a bitmask of the reasons
// it could not be accelerated, and `unsupportedProperties`.
//
// This tool reads that bitmask off the RUNNING SERVED APP. It launches its own
// Chrome exactly as measure.mjs does and never touches the maintainer's window.
//
// The bit NAMES below are a best-effort decode of Blink's
// CompositorAnimations::FailureReason. The numeric mask is always reported
// verbatim, so a decode that drifts with a Chrome version cannot corrupt the
// finding.

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Cdp, httpJson } from "./cdp.mjs";

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

/**
 * blink::CompositorAnimations::FailureReason, transcribed from
 * third_party/blink/renderer/core/animation/compositor_animations.h. Bit 11
 * genuinely does not exist in the enum. A guessed table produced a WRONG name
 * for the mask this card turns on, so the numeric mask stays authoritative and
 * is always reported verbatim alongside the decode.
 */
const FAILURE_BITS = [
  [1 << 0, "kAcceleratedAnimationsDisabled"],
  [1 << 1, "kEffectSuppressedByDevtools"],
  [1 << 2, "kInvalidAnimationOrEffect"],
  [1 << 3, "kEffectHasUnsupportedTimingParameters"],
  [1 << 4, "kEffectHasNonReplaceCompositeMode"],
  [1 << 5, "kTargetHasInvalidComposingState"],
  [1 << 6, "kTargetHasIncompatibleAnimations"],
  [1 << 7, "kTargetHasCSSOffset"],
  [1 << 8, "kObsoleteTargetHasMultipleTransformProperties"],
  [1 << 9, "kObsoleteAnimationAffectsNonCSSProperties"],
  [1 << 10, "kTransformRelatedPropertyCannotBeAcceleratedOnTarget"],
  [1 << 12, "kFilterRelatedPropertyMayMovePixels"],
  [1 << 13, "kUnsupportedCSSProperty"],
  [1 << 14, "kObsoleteMultipleTransformAnimationsOnSameTarget"],
  [1 << 15, "kMixedKeyframeValueTypes"],
  [1 << 16, "kTimelineSourceHasInvalidComposingState"],
  [1 << 17, "kAnimationHasNoVisibleChange"],
  [1 << 18, "kAffectsImportantProperty"],
  [1 << 19, "kSVGTargetHasIndependentTransformProperty"],
  [1 << 20, "kEffectHasNonReplaceIterationCompositeMode"],
];

function decode(mask) {
  if (!mask) return ["kNoFailure"];
  const out = FAILURE_BITS.filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
  const known = FAILURE_BITS.reduce((a, [bit]) => a | bit, 0);
  const rest = mask & ~known;
  if (rest) out.push(`unknownBits:0x${rest.toString(16)}`);
  return out;
}

/**
 * The async-track identity of a trace event, derived ONE way. Chrome writes
 * async ids as a bare `id` on some events and a scoped `id2:{local}` on
 * others; deriving it differently in two loops silently joins nothing, which
 * is exactly how the first pass of this tool reported four "unnamed" failures.
 */
function asyncKey(e) {
  const raw = e.id ?? e.id2;
  if (raw && typeof raw === "object") return String(raw.local ?? raw.global ?? JSON.stringify(raw));
  return raw === undefined ? null : String(raw);
}

function args() {
  const out = {
    seconds: 8, url: "http://127.0.0.1:8740/chat/", port: 0, out: "",
    project: "Meridian", settleMs: 12000, css: "",
  };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--seconds") { out.seconds = Number(v); i += 1; }
    else if (k === "--url") { out.url = v; i += 1; }
    else if (k === "--port") { out.port = Number(v); i += 1; }
    else if (k === "--out") { out.out = v; i += 1; }
    else if (k === "--project") { out.project = v; i += 1; }
    else if (k === "--settle") { out.settleMs = Number(v); i += 1; }
    // Extra stylesheet injected before tracing: lets a CANDIDATE FIX be put in
    // front of Blink and re-asked "is it accelerated now?" without a rebuild.
    else if (k === "--css") { out.css = v; i += 1; }
  }
  if (!out.port) out.port = 9900 + Math.floor(Math.random() * 90);
  return out;
}

async function main() {
  const opts = args();
  const profileDir = mkdtempSync(join(tmpdir(), "meridian-86akke62k-ac-"));
  const chrome = spawn(CHROME, [
    `--remote-debugging-port=${opts.port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run", "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter,CalculateNativeWinOcclusion",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--start-maximized", "--new-window", opts.url,
  ], { detached: false, stdio: "ignore", windowsHide: false });

  let version = null;
  for (let i = 0; i < 60 && !version; i += 1) {
    try { version = await httpJson(`http://127.0.0.1:${opts.port}/json/version`, 2000); }
    catch { await sleep(500); }
  }
  if (!version) throw new Error("Chrome never opened a debugging port");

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
  await cdp.trySend("Page.bringToFront", {}, { ...S, timeoutMs: 10000 });

  const evaluate = async (expression, timeoutMs = 15000) => {
    const r = await cdp.trySend("Runtime.evaluate", { expression, returnByValue: true }, { ...S, timeoutMs });
    if (!r.ok) return { ok: false, error: r.error };
    if (r.value.exceptionDetails) return { ok: false, error: r.value.exceptionDetails.exception?.description ?? "exception" };
    return { ok: true, value: r.value.result?.value };
  };
  const json = async (e) => {
    const r = await evaluate(e);
    return r.ok && r.value ? JSON.parse(r.value) : { error: r.error };
  };

  // Same staging as measure.mjs: the project whose seats work, then Focus.
  for (let i = 0; i < 40; i += 1) {
    const rows = await json("JSON.stringify(document.querySelectorAll('.mc-project-row').length)");
    if (typeof rows === "number" && rows > 0) break;
    await sleep(500);
  }
  await evaluate(`(() => { const want = ${JSON.stringify(opts.project)}.toLowerCase();
    const row = Array.from(document.querySelectorAll('.mc-project-row'))
      .find(r => (r.querySelector('.mc-project-name')?.textContent || '').trim().toLowerCase() === want);
    if (row && !row.classList.contains('active')) row.click(); return 1; })()`);
  await sleep(4000);
  await evaluate('(document.querySelector(\'[data-testid="mc-layout-focus"]\')?.click(), 1)');
  await sleep(2000);
  await evaluate(`(() => { const b = Array.from(document.querySelectorAll('.mc-worker-tile'));
    const t = b.find(x => x.classList.contains('is-working')) || b[0]; if (t) t.click(); return 1; })()`);
  await sleep(opts.settleMs);

  const candidate = { applied: false, css: opts.css || null };
  if (opts.css) {
    const r = await evaluate(`(() => { const el = document.createElement('style');
      el.id = 'meridian-candidate'; el.textContent = ${JSON.stringify(opts.css)};
      document.head.appendChild(el); return 1; })()`);
    candidate.applied = r.ok;
    if (!r.ok) candidate.error = r.error;
    await sleep(4000);
  }

  const events = [];
  cdp.on("Tracing.dataCollected", (p) => { if (p.value) events.push(...p.value); });
  const started = await cdp.trySend("Tracing.start", {
    transferMode: "ReportEvents",
    traceConfig: {
      recordMode: "recordAsMuchAsPossible",
      includedCategories: ["blink.animations", "devtools.timeline"],
    },
  }, { timeoutMs: 15000 });
  if (!started.ok) throw new Error(`Tracing.start failed: ${started.error}`);

  // Restart every running animation so each one re-emits its composite decision
  // inside the trace window. Without this an animation that started before
  // Tracing.start is simply absent from the capture.
  const restarted = await json(`(() => { let n = 0;
    for (const a of document.getAnimations()) { try { a.cancel(); a.play(); n += 1; } catch { /* detached */ } }
    return JSON.stringify(n); })()`);
  await sleep(opts.seconds * 1000);

  const done = new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 60000);
    cdp.on("Tracing.tracingComplete", () => { clearTimeout(timer); resolve("complete"); });
  });
  await cdp.trySend("Tracing.end", {}, { timeoutMs: 15000 });
  const traceEnded = await done;

  // Blink names the animation on the async track's BEGIN event ('b') and
  // reports the accelerate-or-not decision later, on an update event ('n')
  // that carries nothing but `compositeFailed` and the same async id. Neither
  // event is usable alone: the join is the finding.
  const nameById = new Map();
  const rawSamples = [];
  let animationEvents = 0;
  for (const e of events) {
    if (e.name !== "Animation") continue;
    if (rawSamples.length < 60) rawSamples.push({ ph: e.ph, id: e.id ?? e.id2, args: e.args });
    const d = e.args?.data;
    const local = asyncKey(e);
    if (d?.displayName && local) {
      nameById.set(local, {
        displayName: d.displayName,
        nodeName: d.nodeName ?? null,
        state: d.state ?? null,
        nodeId: d.nodeId ?? null,
      });
    }
  }

  // Every animation that started inside the window, whether or not Blink
  // later reported a failure: an animation with NO compositeFailed update is
  // one the compositor accepted, and that absence is half the answer.
  const byName = new Map();
  const row = (name) => {
    const r = byName.get(name) ?? { name, started: 0, failed: 0, masks: {}, nodes: [] };
    byName.set(name, r);
    return r;
  };
  const failedByLocal = new Map();
  for (const e of events) {
    if (e.name !== "Animation") continue;
    const d = e.args?.data;
    if (!d || d.compositeFailed === undefined) continue;
    animationEvents += 1;
    failedByLocal.set(asyncKey(e), d.compositeFailed);
  }
  for (const [local, info] of nameById) {
    const r = row(info.displayName);
    r.started += 1;
    if (r.nodes.length < 4 && info.nodeName && !r.nodes.includes(info.nodeName)) r.nodes.push(info.nodeName);
    const mask = failedByLocal.get(local);
    if (mask !== undefined) {
      r.failed += 1;
      r.masks[mask] = (r.masks[mask] ?? 0) + 1;
    }
  }
  for (const [local, mask] of failedByLocal) {
    if (nameById.has(local)) continue;
    const r = row(`unnamed(asyncId ${local})`);
    r.started += 1;
    r.failed += 1;
    r.masks[mask] = (r.masks[mask] ?? 0) + 1;
  }

  // "2 of 3 instances refused" is not an answer until you can say WHICH two.
  // The trace gives a backend DOM node id per animation; resolve each one back
  // to a live box so the report can say whether the refused instances are the
  // ones the Focus layout parks off-screen.
  const geometry = {};
  await cdp.trySend("DOM.enable", {}, S);
  for (const [, info] of nameById) {
    if (!info.nodeId || geometry[info.nodeId]) continue;
    const resolved = await cdp.trySend("DOM.resolveNode", { backendNodeId: info.nodeId }, { ...S, timeoutMs: 8000 });
    if (!resolved.ok) { geometry[info.nodeId] = { error: resolved.error }; continue; }
    const objectId = resolved.value.object?.objectId;
    if (!objectId) { geometry[info.nodeId] = { error: "no objectId" }; continue; }
    const box = await cdp.trySend("Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const el = this.nodeType === 1 ? this : this.parentElement;
        if (!el) return JSON.stringify({ error: "no element" });
        const r = el.getBoundingClientRect();
        const onScreen = r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0
          && r.left < innerWidth && r.top < innerHeight;
        return JSON.stringify({
          tag: el.tagName.toLowerCase(),
          cls: (typeof el.className === "string" ? el.className : "").slice(0, 90),
          x: Math.round(r.x), y: Math.round(r.y),
          w: Math.round(r.width), h: Math.round(r.height),
          onScreen,
          parkedInFocus: Boolean(el.closest(".mc-worker-offscreen")),
          stageHidden: Boolean(el.closest("[data-stage-hidden]")),
        });
      }`,
    }, { ...S, timeoutMs: 8000 });
    geometry[info.nodeId] = box.ok && box.value.result?.value
      ? JSON.parse(box.value.result.value)
      : { error: box.ok ? "no value" : box.error };
  }
  for (const [local, info] of nameById) {
    const g = info.nodeId ? geometry[info.nodeId] : null;
    const r = byName.get(info.displayName);
    if (!r || !g) continue;
    r.targets = r.targets ?? [];
    r.targets.push({ refused: failedByLocal.has(local), ...g });
  }

  const report = {
    schema: "meridian-animation-compositing/v1",
    card: "86akke62k",
    generated_at: new Date().toISOString(),
    method: {
      chrome: version.Browser,
      url: opts.url,
      trace_categories: ["blink.animations", "devtools.timeline"],
      window_seconds: opts.seconds,
      restarted_animations: restarted,
      trace_ended: traceEnded,
      note: "every running animation is cancel()+play()ed inside the trace window so Blink re-emits its accelerate-or-not decision",
      failure_bit_decode: "best effort against blink::CompositorAnimations::FailureReason; the numeric mask is authoritative",
    },
    candidate_css: candidate,
    total_trace_events: events.length,
    raw_animation_event_samples: rawSamples,
    composite_failed_events: animationEvents,
    by_animation: [...byName.values()]
      .map((r) => ({
        ...r,
        accelerated: r.started - r.failed,
        masks: Object.fromEntries(Object.entries(r.masks).map(([m, n]) => [m, { count: n, reasons: decode(Number(m)) }])),
      }))
      .sort((a, b) => b.failed - a.failed || b.started - a.started),
  };

  const text = JSON.stringify(report, null, 2);
  if (opts.out) writeFileSync(opts.out, text);
  process.stdout.write(text + "\n");
  cdp.close();
  chrome.kill();
  await sleep(1500);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* Chrome may still hold it */ }
}

main().catch((err) => {
  process.stderr.write(`animationCompositing failed: ${err?.stack ?? err}\n`);
  process.exitCode = 1;
});
