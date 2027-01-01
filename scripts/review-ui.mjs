// Meridian's own `review:ui` harness: screenshots of key cockpit states, taken from the UI in this
// checkout (for a task, its copy) and written as PNG files.
//
//   pnpm review:ui
//
// Run by hand as a regression sweep, and by a reviewer's live UI check. Meridian does not run it for
// a task's visual proof: those screenshots are taken by the task's own session. It reads:
//
//   MERIDIAN_REVIEW_SCREENSHOT_DIR  folder to write PNG files into (default: .review-ui/ here)
//   MERIDIAN_REVIEW_URL             address the UI is already served at; without it this script
//                                   starts the UI's dev server itself and stops it afterwards
//   MERIDIAN_REVIEW_HEADLESS        "0" shows the browser window; anything else runs headless
//   MERIDIAN_REVIEW_KILL_TREE       the process-tree killer to use (default: System32 taskkill)
//   MERIDIAN_REVIEW_BROWSER         path of a Chromium-family browser, when not in a usual place
//   MERIDIAN_REVIEW_DEVICE          the screen to capture as: "desktop" (default), "tablet",
//                                   "tablet-portrait" or "phone". The last three are touch screens.
//   MERIDIAN_REVIEW_PHONE_WIDTH     the width of the phone, 320 to 600 (384)
//
// The page never reaches a real Bridge. Every data request the UI makes is answered here from
// `review-ui-fixtures.mjs`, and terminal sockets are replaced by inert ones, so the screenshots show
// the same invented project whoever runs this, and nothing on the host is read or changed.
//
// Needs no dependency: it drives an installed Chrome or Edge over the DevTools protocol.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Cdp, httpJson } from "../apps/ui/tools/rendererCpu/cdp.mjs";
import { answerRequest, FIXTURE_STORAGE, PHONE_TAB, resetStepScene, setCliUpdatesScene, setNewModelsScene, setPhoneScene, setSettingsScene, settingsSceneOn, SHOTS, usageSceneOn } from "./review-ui-fixtures.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The screens a sweep can be captured as. A touch screen has a finger for a pointer and nothing that
 * hovers, which is what the UI's `(pointer: coarse)` and `(hover: none)` rules answer to, so a tablet
 * is not a desktop window of the same size. On one, every state is captured at the device's own size
 * and the states that only measure a desktop pointer are left out. A phone shows one pane at a time,
 * so it has states of its own (`phone` in the fixtures) and a phone sweep runs only those.
 */
const DEVICES = {
  desktop: { width: 1440, height: 900, touch: false },
  tablet: { width: 1690, height: 1056, touch: true },
  "tablet-portrait": { width: 1056, height: 1690, touch: true },
  phone: { width: phoneWidth(), height: 832, touch: true, phone: true },
  // The narrowest and the widest phones in common use, and a phone while its keyboard is up: the
  // keyboard takes the lower half of the screen, and the page keeps only what is above it.
  "phone-small": { width: 360, height: 740, touch: true, phone: true },
  "phone-large": { width: 412, height: 915, touch: true, phone: true },
  "phone-keyboard": { width: 384, height: 470, touch: true, phone: true },
  // A phone on its side: wider than 600px, and too short for three panes, so it is a phone still.
  "phone-landscape": { width: 780, height: 360, touch: true, phone: true },
};
/** A phone sweep can be run at another phone's width: 360, 384 and 412 are the common ones. */
function phoneWidth() {
  const asked = Number(process.env.MERIDIAN_REVIEW_PHONE_WIDTH || 384);
  if (!Number.isInteger(asked) || asked < 320 || asked > 600) throw new Error("MERIDIAN_REVIEW_PHONE_WIDTH is a whole number from 320 to 600.");
  return asked;
}
const DEVICE_NAME = process.env.MERIDIAN_REVIEW_DEVICE || "desktop";
const VIEWPORT = DEVICES[DEVICE_NAME];
if (!VIEWPORT) throw new Error(`MERIDIAN_REVIEW_DEVICE is "${DEVICE_NAME}"; use one of ${Object.keys(DEVICES).join(", ")}.`);
const READY_TIMEOUT_MS = 120_000;
/** Where a page opened on this computer looks for the Bridge. */
const BRIDGE_ORIGINS = new Set(["http://127.0.0.1:8740", "http://localhost:8740"]);
const STEP_TIMEOUT_MS = 20_000;

/** What a page asks its own origin for as part of loading itself, as opposed to asking for data. */
const PAGE_RESOURCE_TYPES = new Set(["Document", "Script", "Stylesheet", "Image", "Font", "Media", "Manifest"]);

/** Files of the page itself that a script may fetch: the stale-bundle check reads `index.html`, the install prompt the manifest. */
const PAGE_FILE = /(?:\/index\.html|\/manifest\.json|\.(?:png|svg|ico|jpe?g|webp|woff2?|ttf|css|m?js|map|webmanifest))$/i;

/** The controls a desktop reveals under the pointer that are still unseen at rest: the open row's actions, tab X's, a reply's Copy. */
const TOUCH_UNSEEN = `[...document.querySelectorAll([
  ".project-chat-session-row:has(.project-chat-session[aria-current='true']) .project-chat-row-actions",
  ".project-chat-tab-close", ".project-chat-assistant-head .project-chat-copy-btn", ".project-chat-group-pin",
].join(","))].filter((el) => Number(getComputedStyle(el).opacity) < 0.5).map((el) => "." + el.classList[el.classList.length - 1])`;

/**
 * What is wrong with the page a phone is showing, whatever the state: a list of sentences, empty when
 * nothing is. Only what a finger can reach right now is judged: a control counts when it is the thing on
 * top at its own middle. A switch, tick box or radio is measured by the label that is pressed for it.
 */
const PHONE_FAULTS = `(() => {
  const faults = [];
  const W = innerWidth, H = innerHeight;
  if (document.documentElement.scrollWidth > W + 1 || document.body.scrollWidth > W + 1) faults.push("the page scrolls sideways (" + Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) + "px wide on a " + W + "px screen)");
  const name = (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || el.getAttribute("placeholder") || "").trim().replace(/\\s+/g, " ").slice(0, 36) + " <" + el.tagName.toLowerCase() + (el.classList.length ? "." + el.classList[0] : "") + ">";
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && Number(s.opacity) > 0.05; };
  const scrollsTo = (el, sideways) => {
    for (let up = el.parentElement; up; up = up.parentElement) {
      const s = getComputedStyle(up);
      const o = sideways ? s.overflowX : s.overflowY;
      if ((o === "auto" || o === "scroll") && (sideways ? up.scrollWidth > up.clientWidth + 1 : up.scrollHeight > up.clientHeight + 1)) return true;
    }
    return false;
  };
  // Cut off by a box that hides what does not fit (a row's controls folded away at rest): not on screen at all.
  const clipped = (el) => {
    const r = el.getBoundingClientRect();
    for (let up = el.parentElement; up; up = up.parentElement) {
      const s = getComputedStyle(up);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const box = up.getBoundingClientRect();
      if (r.left >= box.right - 1 || r.right <= box.left + 1 || r.top >= box.bottom - 1 || r.bottom <= box.top + 1) return true;
    }
    return false;
  };
  // What the finger gets: the control's own box, or a larger area it claims around itself. Measured by
  // walking out from its middle in each direction for as long as the control is what is on top.
  const reach = (pressed, r) => {
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const mine = (px, py) => { const top = document.elementFromPoint(px, py); return Boolean(top && (pressed.contains(top) || top.closest("label") === pressed)); };
    // Stopped by a bar that stays put while the page scrolls under it (the foot of the list, a pinned
    // header) or by the edge of the screen: scrolling uncovers the rest, so that side is not short.
    const pinned = (px, py) => {
      if (px < 0 || py < 0 || px > W || py > H) return true;
      // Past the edge of a box the control scrolls in: the rest of it is one scroll away.
      for (let up = pressed.parentElement; up; up = up.parentElement) {
        const s = getComputedStyle(up);
        if (s.overflowY !== "auto" && s.overflowY !== "scroll" && s.overflowX !== "auto" && s.overflowX !== "scroll") continue;
        const box = up.getBoundingClientRect();
        // Two pixels of give: the probe lands on whole steps, the box's edge on a fraction.
        if (px < box.left + 2 || px > box.right - 2 || py < box.top + 2 || py > box.bottom - 2) return true;
      }
      for (let at = document.elementFromPoint(px, py); at; at = at.parentElement) {
        const position = getComputedStyle(at).position;
        if (position === "sticky" || position === "fixed") return !at.contains(pressed);
      }
      return false;
    };
    const run = (dx, dy) => {
      let far = 0;
      while (far < 44 && mine(x + dx * (far + 1.5), y + dy * (far + 1.5))) far += 1.5;
      return far < 44 && pinned(x + dx * (far + 1.5), y + dy * (far + 1.5)) ? 44 : far;
    };
    return {
      wide: r.width >= 43.5 || run(-1, 0) + run(1, 0) >= 43,
      tall: r.height >= 43.5 || run(0, -1) + run(0, 1) >= 43,
    };
  };
  const controls = [...document.querySelectorAll("button, select, textarea, input:not([type='hidden']), a[href], summary, [role='button'], [role='tab'], [role='switch'], [role='radio'], [role='checkbox'], [role='menuitem'], [role='option']")].filter(shown).filter((el) => !clipped(el) && !el.closest(".xterm"));
  for (const el of controls) {
    if (el.closest("[inert], [aria-hidden='true']")) continue;
    const kind = el.getAttribute("type");
    const pressed = (kind === "checkbox" || kind === "radio") ? (el.closest("label") || el) : el;
    const r = pressed.getBoundingClientRect();
    // Off the screen with no way to bring it on.
    if ((r.right > W + 1 || r.left < -1) && !scrollsTo(el, true)) { faults.push("off the side of the screen: " + name(el)); continue; }
    if ((r.bottom > H + 1 || r.top < -1) && !scrollsTo(el, false)) { faults.push("off the " + (r.top < -1 ? "top" : "bottom") + " of the screen: " + name(el)); continue; }
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || x > W || y < 0 || y > H) continue;
    const top = document.elementFromPoint(x, y);
    if (!top || !(pressed.contains(top) || top.contains(pressed) && top.closest("label, button, a") === pressed.closest("label, button, a"))) continue;
    if (el.disabled) continue;
    const got = reach(pressed, r);
    // A run of tool calls is a list to read; its rows are 32px, by the rule in phone.css.
    if (el.matches(".project-chat-activity-line") && r.height >= 31.5) continue;
    if (!got.wide || !got.tall) {
      // A link inside running text is as tall as its line; it is not a control to be made a button.
      if (el.tagName === "A" && getComputedStyle(el).display.startsWith("inline") && el.closest("p, li, td, .project-chat-prose")) continue;
      faults.push("too small for a finger (" + Math.round(r.width) + "x" + Math.round(r.height) + "): " + name(el));
    }
    if ((el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el.tagName === "INPUT" && !["checkbox", "radio", "range", "color", "file", "button", "submit"].includes(kind ?? "text"))) && parseFloat(getComputedStyle(el).fontSize) < 16) {
      faults.push("under 16px, so the phone zooms to it (" + getComputedStyle(el).fontSize + "): " + name(el));
    }
  }
  return [...new Set(faults)];
})()`;

function log(message) {
  console.log(`[review:ui] ${message}`);
}

/**
 * Kills a process and everything it started. On Windows this is `taskkill /T /F` from System32,
 * never a bare `taskkill` found through PATH: the same rule, and when Meridian runs this script the
 * same resolved path, as `killTreeCommand` in apps/bridge/src/bounded-spawn.ts.
 */
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    const killer = process.env.MERIDIAN_REVIEW_KILL_TREE
      || join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    try { spawnSync(killer, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* already gone */ }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

function findBrowser() {
  const named = process.env.MERIDIAN_REVIEW_BROWSER;
  if (named) return existsSync(named) ? named : null;
  const env = process.env;
  const candidates = process.platform === "win32"
    ? [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean).flatMap((root) => [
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
  return candidates.find((path) => existsSync(path)) ?? null;
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

async function answers(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return response.status < 500;
  } catch {
    return false;
  }
}

/** Starts the UI's dev server on a free port when nobody handed this script an address. */
async function serveUi() {
  const port = await freePort();
  const command = `pnpm --filter @meridian/ui exec vite --strictPort --port ${port}`;
  log(`no ${"MERIDIAN_REVIEW_URL"}; starting the UI with: ${command}`);
  const child = spawn(command, {
    cwd: REPO, shell: true, windowsHide: true, detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BROWSER: "none" },
  });
  let output = "";
  let ended = false;
  const keep = (chunk) => { output = (output + chunk.toString("utf8")).slice(-4_000); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.on("exit", () => { ended = true; });
  const url = `http://localhost:${port}/`;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await answers(url))) {
    if (ended || Date.now() > deadline) {
      killTree(child.pid);
      throw new Error(`The UI dev server did not come up.\n${output}`);
    }
    await sleep(250);
  }
  return { url, stop: () => killTree(child.pid) };
}

async function launchBrowser(executable, headless) {
  const profile = mkdtempSync(join(tmpdir(), "meridian-review-ui-"));
  const child = spawn(executable, [
    ...(headless ? ["--headless=new"] : []),
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--disable-background-networking", "--disable-component-update", "--hide-scrollbars", "--mute-audio",
    "about:blank",
  ], { stdio: "ignore", windowsHide: true, detached: process.platform !== "win32" });
  const stop = () => {
    killTree(child.pid);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { rmSync(profile, { recursive: true, force: true }); return; } catch { spawnSync(process.execPath, ["-e", "setTimeout(()=>{},200)"]); }
    }
  };
  try {
    // The browser writes the port it chose, then the path of its DevTools socket, to this file.
    const portFile = join(profile, "DevToolsActivePort");
    const deadline = Date.now() + 30_000;
    while (!existsSync(portFile) || readFileSync(portFile, "utf8").trim().split("\n").length < 2) {
      if (child.exitCode !== null) throw new Error(`The browser ended at once (exit code ${child.exitCode}).`);
      if (Date.now() > deadline) throw new Error("The browser did not open its DevTools port.");
      await sleep(100);
    }
    const port = Number(readFileSync(portFile, "utf8").trim().split("\n")[0]);
    return { port, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

/** One browser tab with every request it makes routed through `answerRequest`. */
async function openPage(port, appOrigin) {
  const targets = await httpJson(`http://127.0.0.1:${port}/json/list`);
  const target = targets.find((entry) => entry.type === "page");
  if (!target) throw new Error("The browser has no page to drive.");
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  const unanswered = new Set();
  const pageErrors = [];

  cdp.on("Fetch.requestPaused", (event) => {
    const { requestId, request, resourceType } = event;
    const url = new URL(request.url);
    const own = url.origin === appOrigin;
    // A page on this computer asks the Bridge at its own address for CLI updates, new models and accounts, not the
    // page's. Those requests are answered from the fixtures too, as the Bridge would answer another origin;
    // no other request to that address is, and none of them leaves the browser.
    const bridgeData = BRIDGE_ORIGINS.has(url.origin) && (/^\/(?:cli-updates|models\/new|accounts)(?:\/|$)/.test(url.pathname) ||
      // The Settings sections ask the Bridge the same way; they get an answer only in a state about them.
      (settingsSceneOn() && /^\/(?:github\/status|diagnostics|app-update\/status|models\/inventory)(?:\/|$)/.test(url.pathname)) ||
      // The quota strip asks it for the usage reading; it gets one only in a state about the strip.
      (usageSceneOn() && url.pathname === "/usage"));
    const cors = bridgeData ? [
      { name: "Access-Control-Allow-Origin", value: appOrigin },
      { name: "Access-Control-Allow-Credentials", value: "true" },
      { name: "Access-Control-Allow-Headers", value: request.headers["Access-Control-Request-Headers"] ?? "authorization, content-type" },
      { name: "Access-Control-Allow-Methods", value: "GET, POST, PUT, OPTIONS" },
    ] : [];
    const fulfill = (status, body, contentType = "application/json; charset=utf-8") => cdp.trySend("Fetch.fulfillRequest", {
      requestId,
      responseCode: status,
      responseHeaders: [{ name: "Content-Type", value: contentType }, { name: "Cache-Control", value: "no-store" }, ...cors],
      body: (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body))).toString("base64"),
    });
    // The service worker would answer later requests itself, behind this router's back.
    if (own && url.pathname.endsWith("/sw.js")) return void fulfill(404, "", "text/plain");
    if (own && request.method === "GET" && (PAGE_RESOURCE_TYPES.has(resourceType) || PAGE_FILE.test(url.pathname))) {
      return void cdp.trySend("Fetch.continueRequest", { requestId });
    }
    if (!own && !url.protocol.startsWith("http")) return void cdp.trySend("Fetch.continueRequest", { requestId });
    // Everything else is a request for data: answered from the fixtures, never passed to a server.
    if (bridgeData && request.method === "OPTIONS") return void fulfill(204, "");
    const answer = own || bridgeData ? answerRequest(request.method, url, request.postData) : null;
    if (answer) return void fulfill(answer.status ?? 200, answer.body, answer.contentType);
    if (own) unanswered.add(`${request.method} ${url.pathname}`);
    return void fulfill(404, { error: "Not in the review fixtures." });
  });
  cdp.on("Runtime.exceptionThrown", (event) => {
    pageErrors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text ?? "unknown error");
  });

  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: 1, mobile: VIEWPORT.touch });
  if (VIEWPORT.touch) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  // Before any page script: terminal sockets that go nowhere (a dev server would proxy a real one
  // to a Bridge on this computer).
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const Real = window.WebSocket;
      class Inert extends EventTarget {
        constructor(url) {
          super(); this.url = String(url); this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob"; this.protocol = ""; this.extensions = "";
          const asked = new URL(this.url);
          if (asked.pathname.endsWith("/live-ws")) setTimeout(() => void this.carry(asked), 0);
        }
        // A live stream's socket speaks as the Bridge's does (a status frame, then the stream's bytes as
        // binary frames), carrying what the fixtures answer for the route it names.
        async carry(asked) {
          const say = (data) => { if (this.readyState === 1) this.onmessage?.({ data }); };
          const end = (wasClean) => { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ wasClean, code: wasClean ? 1000 : 1006 }); };
          try {
            if (asked.searchParams.get("probe") === "1") { this.readyState = 1; this.onopen?.(); say('{"status":204,"body":""}'); end(true); return; }
            const response = await fetch(asked.searchParams.get("path"), { headers: { Accept: "application/x-ndjson" } });
            if (this.readyState === 3) return;
            this.readyState = 1; this.onopen?.();
            if (!response.ok || !response.body) { say(JSON.stringify({ status: response.status, body: await response.text() })); end(true); return; }
            say('{"status":200}');
            this.reader = response.body.getReader();
            for (;;) {
              const { done, value } = await this.reader.read();
              if (done || this.readyState === 3) break;
              say(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
            }
            end(true);
          } catch { end(false); }
        }
        send() {}
        close() { this.readyState = 3; void this.reader?.cancel().catch(() => {}); }
      }
      for (const [name, value] of [["CONNECTING", 0], ["OPEN", 1], ["CLOSING", 2], ["CLOSED", 3]]) { Inert[name] = value; Inert.prototype[name] = value; }
      window.WebSocket = function (url, protocols) {
        // The dev server's own reload socket is the only real one.
        const own = String(protocols ?? "").includes("vite");
        return own ? new Real(url, protocols) : new Inert(url);
      };
      Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    })();`,
  });

  const evaluate = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluation failed");
    }
    return result.result?.value;
  };
  let storageScript = null;
  const page = {
    unanswered,
    pageErrors,
    evaluate,
    /** True when the device is a touch screen: a state then presses with `tap`, as a finger does. */
    touch: VIEWPORT.touch,
    /** Opens the address with exactly these saved choices, so no state carries over from the last one. */
    async goto(url, storage) {
      // One state's trouble must not become the next one's: the old script is forgotten whether or not
      // the browser confirms it gone, and a navigation the browser was too busy to answer is asked again.
      const before = storageScript;
      storageScript = null;
      if (before) await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: before }).catch(() => {});
      storageScript = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `try { localStorage.clear(); for (const [key, value] of Object.entries(${JSON.stringify(storage)})) localStorage.setItem(key, value); } catch {}`,
      })).identifier;
      await cdp.send("Page.navigate", { url }).catch(async () => {
        await sleep(3_000);
        await cdp.send("Page.navigate", { url });
      });
    },
    /**
     * Waits until the selector matches something that is laid out. While a state written for a wide
     * window is driven on a phone (`page.anyPane`), being in the page is enough: a phone shows one pane
     * at a time, and what the state waits for may be in a pane that is not the one showing.
     */
    async waitFor(selector, timeoutMs = STEP_TIMEOUT_MS) {
      const deadline = Date.now() + (page.anyPane ? Math.min(timeoutMs, 8_000) : timeoutMs);
      const probe = `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el && (${page.anyPane ? "true" : "false"} || el.getClientRects().length)); })()`;
      while (!(await evaluate(probe).catch(() => false))) {
        if (Date.now() > deadline) throw new Error(`Nothing matched ${selector} within ${timeoutMs / 1000} seconds.`);
        await sleep(100);
      }
    },
    async click(selector) {
      await page.waitFor(selector);
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    },
    /** A finger held on the middle of the element for long enough to be a long press: what a phone has
     *  in place of a right-click. The browser makes the `contextmenu` event from it, as a phone does. */
    async longPress(selector) {
      await page.waitFor(selector);
      const at = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
      await sleep(900);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
    /** What is wrong with the page as a phone shows it right now (`PHONE_FAULTS`); empty on a wider device. */
    faults: async () => (VIEWPORT.phone ? evaluate(PHONE_FAULTS) : []),
    /** A picture of a step on the way through a state, kept beside the state's own under `steps/`. */
    async snap(name) {
      mkdirSync(join(page.outDir, "steps"), { recursive: true });
      await page.settle();
      await page.screenshot(join(page.outDir, "steps", `${name}.png`));
    },
    /** A right-click from the mouse itself at the middle of the element, so the page gets the events a person's
     *  click sends (the press, then `contextmenu`). `modifiers` is the DevTools bit field: 8 is Shift. */
    async rightClick(selector, modifiers = 0) {
      await page.waitFor(selector);
      const at = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      const mouse = { x: at.x, y: at.y, button: "right", buttons: 2, clickCount: 1, modifiers };
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y, modifiers });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse, buttons: 0 });
    },
    /** A finger on the middle of the element: the touch events a real tap sends, and the click the browser
     *  makes of them. On a desktop sweep, where nothing is a touch screen, it is a click of the mouse itself. */
    async tap(selector) {
      await page.waitFor(selector);
      const at = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        // To the middle of what scrolls: at an edge, a bar that stays put (the foot of the task list)
        // would be what the finger lands on.
        el.scrollIntoView({ block: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      if (VIEWPORT.touch) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x, y: at.y }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        const mouse = { x: at.x, y: at.y, button: "left", clickCount: 1 };
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse, buttons: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse, buttons: 0 });
      }
      await sleep(80);
    },
    /** The mouse button held down on the middle of the element, for what a control looks like while it is
     *  pressed. The function it returns lets go beside the element, so nothing is clicked. */
    async holdDown(selector) {
      await page.waitFor(selector);
      const at = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: "center" });
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", buttons: 1, clickCount: 1 });
      return async () => {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, buttons: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 1, y: 1, button: "left", clickCount: 1 });
      };
    },
    /** Says whether the window has the keyboard. It has not by itself here, and then no focus rule applies. */
    async windowFocus(enabled) {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled });
    },
    /** Moves the mouse itself, so the page's own hover rules apply at that point. */
    async mouseTo(x, y) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    },
    async viewport(width, height) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: VIEWPORT.touch });
    },
    /** Lets fonts, images and the last layout settle before a frame is taken. */
    async settle() {
      await evaluate(`(async () => {
        await document.fonts?.ready;
        await Promise.all([...document.images].filter((img) => !img.complete).map((img) => new Promise((done) => { img.onload = img.onerror = done; })));
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      })()`);
      await sleep(300);
    },
    async screenshot(file) {
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      writeFileSync(file, Buffer.from(shot.data, "base64"));
    },
    close: () => cdp.close(),
  };
  return page;
}

/**
 * Looks at whatever a state left on a phone's screen. With something open over the page (a dialog, a
 * menu, a sheet) that is the one thing to look at. Otherwise each of the three panes is shown in turn,
 * since the state's subject may be in any of them. Every view is checked and captured; the faults come
 * back named by view.
 */
async function phonePanes(page, dir, base) {
  mkdirSync(dir, { recursive: true });
  const faults = [];
  const look = async (view) => {
    await page.settle();
    for (const fault of await page.evaluate(PHONE_FAULTS)) faults.push(`${view}: ${fault}`);
    await page.screenshot(join(dir, `${base}-${view}.png`));
  };
  const over = await page.evaluate(`Boolean([...document.querySelectorAll("[aria-modal='true'], [role='menu'], [role='dialog'], [role='listbox'], .quick-task-popover")].find((el) => el.getClientRects().length))`);
  if (over) {
    await look("open");
    return [...new Set(faults)];
  }
  // With the bar on screen all three tabs are in it, so one that cannot be found is the check failing to
  // look, not a screen with nothing to see. Only a tab the page has switched off (Details with nothing
  // open) is passed over.
  const bar = await page.evaluate(`Boolean(document.querySelector(".phone-pane-bar"))`);
  for (const [label, view] of bar ? [["Tasks", "tasks"], ["Chat", "chat"], ["Details", "details"]] : []) {
    const tab = await page.evaluate(`(() => {
      const tab = ${PHONE_TAB}(${JSON.stringify(label)});
      if (!tab) return "missing";
      if (tab.disabled) return "off";
      tab.click();
      return "shown";
    })()`);
    if (tab === "shown") await look(view);
    else if (tab === "missing") faults.push(`${view}: the bottom bar's ${label} tab was not found, so this screen was not checked`);
  }
  if (!faults.length && !bar) await look("page");
  return [...new Set(faults)];
}

async function main() {
  const outDir = resolve(process.env.MERIDIAN_REVIEW_SCREENSHOT_DIR || join(REPO, ".review-ui"));
  mkdirSync(outDir, { recursive: true });
  const only = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
  const named = only.length ? SHOTS.filter((shot) => only.some((name) => shot.file.includes(name))) : SHOTS;
  // A phone sweep runs the states made for a phone; a tablet sweep runs the others; a desktop sweep runs all.
  // A phone also gets every state written for a wide window, as a phone shows it ("as-phone" below).
  const shots = VIEWPORT.phone ? named.filter((shot) => !shot.checkOnly && !shot.wideOnly && !(shot.upright && VIEWPORT.height < 420))
    : VIEWPORT.touch ? named.filter((shot) => !shot.checkOnly && !shot.phone) : named;
  const notes = [];

  const executable = findBrowser();
  if (!executable) {
    throw new Error("No Chrome or Edge was found. Install one, or set MERIDIAN_REVIEW_BROWSER to a Chromium-family browser.");
  }

  let served = null;
  let browser = null;
  let page = null;
  const failures = [];
  try {
    const given = process.env.MERIDIAN_REVIEW_URL;
    if (!given) served = await serveUi();
    const appUrl = given || served.url;
    const appOrigin = new URL(appUrl).origin;
    browser = await launchBrowser(executable, process.env.MERIDIAN_REVIEW_HEADLESS !== "0");
    page = await openPage(browser.port, appOrigin);
    page.outDir = outDir;
    // The first load is the slow one: a dev server that has just started builds every module for it.
    // It is spent here, where nothing is being judged, not on the first state.
    await page.goto(appUrl, FIXTURE_STORAGE).catch(() => {});
    await page.waitFor("#root > *, body > div > *", 90_000).catch(() => {});
    log(`capturing ${shots.length} state${shots.length === 1 ? "" : "s"} of ${appUrl}`);

    for (const shot of shots) {
      try {
        // A device has one size: a state's own window size is a desktop window being resized.
        const sized = VIEWPORT.touch ? VIEWPORT : { ...VIEWPORT, ...(shot.width ? { width: shot.width, height: shot.height } : {}) };
        await page.viewport(sized.width, sized.height);
        // Every state opens with no CLI update on offer; the ones that are about updates say which they want.
        setCliUpdatesScene("none");
        setNewModelsScene(0);
        setSettingsScene(false);
        setPhoneScene({});
        // And with no review finished or pull request conflicted by an earlier state.
        resetStepScene();
        // What the page is to find when it loads, for a state that is about that (no projects, a notice).
        shot.scene?.();
        await page.goto(new URL(shot.path ?? "", appUrl).toString(), { ...FIXTURE_STORAGE, ...shot.storage });
        if (VIEWPORT.touch && !(await page.evaluate(`matchMedia("(pointer: coarse) and (hover: none)").matches`))) {
          throw new Error("The browser did not become a touch screen.");
        }
        // A state written for a wide window, on a phone: driven the same way, then looked at pane by pane.
        const asPhone = Boolean(VIEWPORT.phone) && !shot.phone;
        page.anyPane = asPhone;
        if (asPhone) {
          try {
            await shot.prepare(page);
          } catch (error) {
            // The state measures or presses something a wide window has; what it reached is still looked at.
            notes.push(`${shot.file}: ${String(error instanceof Error ? error.message : error).split("\n")[0]}`);
          }
          const faults = await phonePanes(page, join(outDir, "as-phone"), shot.file.replace(/\.png$/, ""));
          if (faults.length) throw new Error(`On a phone:\n    ${faults.join("\n    ")}`);
          log(`looked at ${shot.file} as a phone`);
          continue;
        }
        await shot.prepare(page);
        await page.settle();
        // Nothing can hover on a touch screen, so a control that waits for the pointer is out of reach there.
        const unseen = VIEWPORT.touch ? await page.evaluate(TOUCH_UNSEEN) : [];
        if (unseen.length) throw new Error(`On a touch screen nothing shows ${unseen.join(", ")}.`);
        // On a phone no state may leave the page scrolling sideways, a control off the screen with no
        // way to scroll to it, a control too small for a finger, or a field that makes the phone zoom.
        const faults = VIEWPORT.phone && !shot.phoneFaultsAllowed ? await page.evaluate(PHONE_FAULTS) : [];
        if (faults.length) {
          await page.screenshot(join(outDir, shot.file)).catch(() => {});
          throw new Error(`On a phone:\n    ${faults.join("\n    ")}`);
        }
        // A state that is only a check leaves no picture unless it fails (below).
        if (!shot.checkOnly) await page.screenshot(join(outDir, shot.file));
        log(`${shot.checkOnly ? "checked" : "wrote"} ${shot.file}`);
      } catch (error) {
        failures.push(`${shot.file}: ${error instanceof Error ? error.message : String(error)}`);
        // What the page looked like when the step gave up is the fastest way to see why.
        await page.screenshot(join(outDir, shot.file)).catch(() => {});
      }
    }
    if (notes.length) log(`states a phone could not be driven through to the end (what they reached was checked):\n    ${notes.join("\n    ")}`);
    if (page.unanswered.size) log(`requests with no fixture (answered 404): ${[...page.unanswered].sort().join(", ")}`);
    if (page.pageErrors.length) log(`page errors: ${[...new Set(page.pageErrors)].slice(0, 5).join(" | ")}`);
  } finally {
    page?.close();
    browser?.stop();
    served?.stop();
  }
  if (failures.length) throw new Error(`${failures.length} state${failures.length === 1 ? "" : "s"} could not be captured:\n  ${failures.join("\n  ")}`);
  const written = shots.filter((shot) => !shot.checkOnly).length;
  log(`done: ${written} screenshot${written === 1 ? "" : "s"} in ${outDir}${written < shots.length ? `, ${shots.length - written} checked` : ""}`);
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`[review:ui] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
