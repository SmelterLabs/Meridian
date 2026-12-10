// Deterministic-viewport screenshot capture for reviewer served-UI proof.
// Card 86akkw6jn follow-up B2.
//
//   node apps/ui/tools/rendererCpu/screenshot.mjs
//   node apps/ui/tools/rendererCpu/screenshot.mjs --url http://127.0.0.1:8740/chat/ --width 1280 --height 720
//
// Reuses cdp.mjs (no second CDP client). Launches its OWN Chrome against the
// Bridge-served UI and never attaches to the maintainer's window. Sets a named viewport
// via Emulation.setDeviceMetricsOverride, then Page.captureScreenshot twice:
// once as-served, once after a deliberate in-page UI change, so a blank or
// backgrounded frame cannot satisfy the bar.

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Cdp, httpJson } from "./cdp.mjs";
import { compareCaptures, proofFailures } from "./screenshotCompare.mjs";
import { portableArtifactReference } from "./screenshotReport.mjs";

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const HERE = dirname(fileURLToPath(import.meta.url));
const MEASUREMENTS = join(HERE, "measurements");

/** Named reviewer viewport. 1280x720 is the 16:9 size already used in this
 *  project's isolated-Chrome acceptance; deviceScaleFactor 1 so a high-DPI
 *  host cannot silently double the bitmap. */
const DEFAULT_VIEWPORT = { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false };

const PROOF_BANNER = `(() => {
  const id = "meridian-screenshot-proof-banner";
  document.getElementById(id)?.remove();
  const el = document.createElement("div");
  el.id = id;
  el.setAttribute("data-testid", "screenshot-proof-banner");
  el.textContent = "PROOF-STATE-B";
  el.style.cssText = [
    "position:fixed", "top:0", "left:0", "right:0", "height:96px",
    "z-index:2147483647", "background:#e91e63", "color:#fff",
    "font:700 48px/96px sans-serif", "text-align:center",
    "pointer-events:none",
  ].join(";");
  document.documentElement.appendChild(el);
  return el.id;
})()`;

function args() {
  const out = {
    url: "http://127.0.0.1:8740/chat/",
    port: 0,
    width: DEFAULT_VIEWPORT.width,
    height: DEFAULT_VIEWPORT.height,
    dpr: DEFAULT_VIEWPORT.deviceScaleFactor,
    label: "screenshot-proof",
    out: "",
    keepOpen: false,
    headless: false,
  };
  const argv = process.argv.slice(2);
  const num = (v) => Number(v);
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--url") { out.url = v; i += 1; }
    else if (k === "--port") { out.port = num(v); i += 1; }
    else if (k === "--width") { out.width = num(v); i += 1; }
    else if (k === "--height") { out.height = num(v); i += 1; }
    else if (k === "--dpr") { out.dpr = num(v); i += 1; }
    else if (k === "--label") { out.label = v; i += 1; }
    else if (k === "--out") { out.out = v; i += 1; }
    else if (k === "--keep-open") out.keepOpen = true;
    else if (k === "--headless") out.headless = true;
  }
  if (!out.port) out.port = 9600 + Math.floor(Math.random() * 400);
  return out;
}

function artifactStamp(d = new Date()) {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z`;
}

function nextMeasurementPrefix(dir) {
  let max = 0;
  for (const name of readdirSync(dir)) {
    const m = name.match(/^(\d+)-/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return String(max + 1).padStart(2, "0");
}

function decodePng(result) {
  if (!result?.data || typeof result.data !== "string") return Buffer.alloc(0);
  return Buffer.from(result.data, "base64");
}

async function main() {
  const opts = args();
  mkdirSync(MEASUREMENTS, { recursive: true });
  const stamp = artifactStamp();
  const prefix = nextMeasurementPrefix(MEASUREMENTS);
  const stem = opts.out
    ? opts.out.replace(/\.json$/i, "")
    : join(MEASUREMENTS, `${prefix}-${opts.label}-${stamp}`);
  const jsonPath = `${stem}.json`;
  const pngAPath = `${stem}-as-served.png`;
  const pngBPath = `${stem}-changed.png`;

  const profileDir = mkdtempSync(join(tmpdir(), `meridian-86akkw6jn-${opts.label}-`));
  const notes = [];
  const chromeArgs = [
    `--remote-debugging-port=${opts.port}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter,CalculateNativeWinOcclusion",
    // Same trap as measure.mjs: a backgrounded Chrome paints nothing, so a
    // screenshot of it is a blank/stale frame that still writes a PNG.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    `--window-size=${opts.width},${opts.height}`,
    "--force-device-scale-factor=1",
    "--new-window",
  ];
  if (opts.headless) chromeArgs.unshift("--headless=new");
  chromeArgs.push(opts.url);

  const chrome = spawn(CHROME, chromeArgs, { detached: false, stdio: "ignore", windowsHide: false });
  const cleanup = () => { if (!opts.keepOpen) { try { chrome.kill(); } catch { /* gone */ } } };
  process.on("exit", cleanup);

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
    page = targetInfos.find((t) => t.type === "page" && (t.url.includes("/chat") || t.url.startsWith(opts.url) || t.url !== "about:blank"));
    if (!page) await sleep(500);
  }
  if (!page) throw new Error("no page target appeared");
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
  const S = { sessionId };
  await cdp.send("Runtime.enable", {}, S);
  await cdp.send("Page.enable", {}, S);
  await cdp.trySend("Emulation.enable", {}, S);
  await cdp.trySend("Page.bringToFront", {}, { ...S, timeoutMs: 10000 });

  const metrics = {
    width: opts.width,
    height: opts.height,
    deviceScaleFactor: opts.dpr,
    mobile: false,
  };
  const override = await cdp.send("Emulation.setDeviceMetricsOverride", metrics, S);
  await sleep(500);

  const evaluate = async (expression, timeoutMs = 15000, extra = {}) => {
    const r = await cdp.trySend("Runtime.evaluate", { expression, returnByValue: true, ...extra }, { ...S, timeoutMs });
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

  // readyState=complete and a #root node both happen BEFORE first paint.
  // The first trial of this capture wrote a 4KB cream fill with bodyChars=0
  // — the same blank-frame trap measure.mjs documented. Wait for real chrome.
  const PAGE_PROBE = `JSON.stringify((() => {
    const text = (document.body && document.body.innerText) || "";
    return {
      ready: document.readyState,
      hidden: document.hidden,
      visibilityState: document.visibilityState,
      innerWidth, innerHeight,
      dpr: devicePixelRatio,
      url: location.href,
      title: document.title,
      buildTag: document.documentElement.dataset.buildTag
        || document.querySelector("meta[name='build-tag'], meta[name='meridian-build-tag']")?.content
        || null,
      bodyChars: text.length,
      hasRoot: Boolean(document.querySelector("#root")),
      hasChrome: Boolean(document.querySelector(".mc-stage, .mc-rail, .mc-worker-tile, [data-testid='mc-layout-focus']")),
      painted: text.length >= 80
    };
  })())`;

  let pageState = null;
  for (let i = 0; i < 50; i += 1) {
    pageState = await json(PAGE_PROBE);
    if (!pageState.error && pageState.ready === "complete" && pageState.painted && pageState.hasChrome) break;
    await sleep(400);
  }
  if (pageState?.error) notes.push(`page state probe failed: ${pageState.error}`);
  if (pageState?.hidden) notes.push("document.hidden was true after bringToFront; capture continued and the proof gate will fail closed");
  if (!pageState?.painted) notes.push("served UI never produced innerText >= 80 chars; capture continued and the proof gate will fail closed");
  await evaluate("document.fonts && document.fonts.ready ? document.fonts.ready.then(() => 1) : 1", 10000, { awaitPromise: true });
  await sleep(800);

  const layout = await cdp.trySend("Page.getLayoutMetrics", {}, S);

  const capture = async (label) => {
    const vis = await json(PAGE_PROBE);
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    }, { ...S, timeoutMs: 30000 });
    const png = decodePng(shot);
    return { label, png, vis, bytes: png.length };
  };

  const stateA = await capture("as-served");
  const banner = await evaluate(PROOF_BANNER);
  if (!banner.ok) notes.push(`proof banner failed to inject: ${banner.error}`);
  await sleep(400);
  const stateB = await capture("changed");

  writeFileSync(pngAPath, stateA.png);
  writeFileSync(pngBPath, stateB.png);

  const comparison = compareCaptures(stateA.png, stateB.png);
  const failures = proofFailures(comparison, {
    hiddenA: Boolean(stateA.vis?.hidden),
    hiddenB: Boolean(stateB.vis?.hidden),
    paintedA: Boolean(stateA.vis?.painted),
  });

  const report = {
    schema: "meridian-screenshot-proof/v1",
    card: "86akkw6jn",
    label: opts.label,
    generated_at: new Date().toISOString(),
    method: {
      chrome: version["User-Agent"],
      browser: version.Browser,
      requested_url: opts.url,
      viewport: metrics,
      viewport_why: "named 1280x720 16:9 reviewer size already used in this project's isolated-Chrome acceptance; deviceScaleFactor 1 so host DPI cannot resize the bitmap",
      cdp_client: "reuses ./cdp.mjs Cdp.send; does not re-implement a CDP client",
      capture: "Page.captureScreenshot format=png fromSurface=true captureBeyondViewport=false",
      device_metrics: "Emulation.setDeviceMetricsOverride",
      own_chrome_profile: "fresh temporary profile (removed after capture)",
      headless: opts.headless,
      background_frame_protection: [
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "Page.bringToFront",
        "Page.captureScreenshot fromSurface=true",
        "wait for painted chrome (innerText>=80), not merely #root / readyState",
        "fail closed if document.hidden is true or the as-served frame is unpainted",
      ],
      note: "a dedicated Chrome instance; the maintainer's own Meridian window was never attached to or altered",
    },
    setDeviceMetricsOverride: override ?? {},
    layout_metrics: layout.ok ? layout.value : { error: layout.error },
    page_state: pageState,
    states: {
      "as-served": { png: portableArtifactReference(pngAPath), bytes: stateA.bytes, visibility: stateA.vis },
      changed: { png: portableArtifactReference(pngBPath), bytes: stateB.bytes, visibility: stateB.vis, change: "injected #meridian-screenshot-proof-banner (PROOF-STATE-B, 96px magenta bar)" },
    },
    comparison,
    proof_failures: failures,
    proof_passed: failures.length === 0,
    artifacts: {
      json: portableArtifactReference(jsonPath),
      png_as_served: portableArtifactReference(pngAPath),
      png_changed: portableArtifactReference(pngBPath),
    },
    cdp_timeouts: cdp.timeouts,
    notes,
  };

  const text = JSON.stringify(report, null, 2);
  writeFileSync(jsonPath, text);
  process.stdout.write(text + "\n");

  cdp.close();
  if (!opts.keepOpen) {
    chrome.kill();
    await sleep(1500);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* Chrome may still hold it */ }
  }

  if (failures.length) {
    process.stderr.write(`screenshot proof FAILED: ${failures.join("; ")}\n`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`screenshot failed: ${err?.stack ?? err}\n`);
  process.exitCode = 1;
});
