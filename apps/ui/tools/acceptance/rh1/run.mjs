// Reproducible, loopback-only acceptance. No app entrypoint or production proxy.
import { createServer } from "vite";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { Cdp } from "../../rendererCpu/cdp.mjs";

const scratchBase = resolve(process.env.LOCALAPPDATA || "C:\Users\dev/AppData/Local", "hermes/cache/scratch");
mkdirSync(scratchBase, { recursive: true });
const scratch = mkdtempSync(join(scratchBase, "meridian-rh1-"));
const profile = join(scratch, "profile"); mkdirSync(profile);
const chromePath = process.env.RH1_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uiRoot = fileURLToPath(new URL("../../../", import.meta.url));
let server, chrome, cdp;
const errors = [], externalRequests = [];
const deadline = setTimeout(() => { console.error("R-H1 hard deadline exceeded"); void cleanup().finally(() => process.exit(1)); }, 90000);
async function cleanup() {
  clearTimeout(deadline);
  if (cdp) { try { await cdp.send("Browser.close", {}, { timeoutMs: 2000 }); } catch {} cdp.close(); cdp = null; }
  if (chrome && chrome.exitCode === null) { chrome.kill(); await delay(300); }
  await server?.close(); server = null;
  // Delete only the mkdtemp directory owned by this invocation.
  if (!scratch.startsWith(scratchBase + "/") && !scratch.startsWith(scratchBase + "\\")) throw new Error("Scratch containment failed");
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
async function evaluate(expression, awaitPromise = false) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true }, { timeoutMs: 15000 });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
try {
  if (!existsSync(chromePath)) throw new Error("Installed Chrome missing; set RH1_CHROME to an installed Chromium executable");
  server = await createServer({ configFile: false, root: uiRoot, cacheDir: join(scratch, "vite-cache"),
    server: { host: "127.0.0.1", port: 0, strictPort: false }, logLevel: "error" });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--disable-background-networking", "--disable-component-update", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { windowsHide: true, stdio: "ignore" });
  chrome.on("error", (error) => errors.push(String(error)));
  const activePort = join(profile, "DevToolsActivePort");
  for (let i = 0; !existsSync(activePort) && i < 100; i++) await delay(100);
  const port = Number(readFileSync(activePort, "utf8").split(/\r?\n/)[0]);
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  cdp = await Cdp.connect(pages.find((page) => page.type === "page").webSocketDebuggerUrl);
  cdp.on("Runtime.exceptionThrown", (event) => errors.push(event.exceptionDetails.text));
  cdp.on("Network.requestWillBeSent", (event) => { if (/^https?:/.test(event.request.url) && new URL(event.request.url).origin !== origin) externalRequests.push(event.request.url); });
  await cdp.send("Runtime.enable"); await cdp.send("Network.enable"); await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: origin + "/tools/acceptance/rh1/index.html" });
  for (let i = 0; !(await evaluate("Boolean(window.rh1)")) && i < 100; i++) await delay(100);
  if (!(await evaluate("Boolean(window.rh1)"))) throw new Error("Fixture module did not initialize");
  const measurements = [];
  for (const count of [1, 4, 8]) {
    await evaluate(`window.rh1Pending = window.rh1.run(${count}); true`);
    await delay(400);
    for (let i = 0; i < 8; i++) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 80, y: 15, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 80, y: 15, button: "left", clickCount: 1 });
      await delay(130);
    }
    const measured = await evaluate("window.rh1Pending", true);
    measurements.push(measured); console.log(JSON.stringify(measured));
  }
  if (errors.length || externalRequests.length) throw new Error(JSON.stringify({ errors, externalRequests }));
  const boundaries = await evaluate("window.rh1.boundaries()", true);
  console.log(JSON.stringify({ boundaries }));
  const report = { measuredAt: new Date().toISOString(), node: process.version,
    mode: "headless Chromium, synthetic output, real React/xterm, GPU disabled", browser: await cdp.send("Browser.getVersion"), measurements, boundaries, errors, externalRequests };
  if (process.argv[2]) writeFileSync(resolve(process.argv[2]), JSON.stringify(report, null, 2) + "\n");
  console.log("R-H1 acceptance PASS; isolated server/profile cleanup follows");
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await cleanup(); }
