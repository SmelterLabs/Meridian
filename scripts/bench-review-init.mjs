// How a page the review-open benchmark opens is set up before any of the app's own code runs: terminal
// sockets that go nowhere, a list of the page's errors, and saved settings to start from.
//
// The set-up reaches the page in one of two ways, and neither writes anything into the page's markup:
//
// - driven by the benchmark, the browser is handed `initScript(...)` to run at the start of every document;
// - opened by hand (`--serve`), the built index page is sent with one fixed tag after `<head>` that loads the
//   same script from `INIT_PATH`. A plain script in the head is fetched and run before the page goes on, so it
//   is ahead of the app's module however the page was reached.
//
// The tag is a constant and the index page is the build's own, read once: nothing a request names, and none
// of the settings, is ever placed inside HTML.

/** Where the stand-in Bridge serves the set-up script. Not a name a build has. */
export const INIT_PATH = "/__bench-init.js";
const HEAD = "<head>";
/** The one tag the index page gains. Its address is relative, like the build's own assets, so the page works at `/` and under `/chat/`. */
export const INIT_TAG = `<script src=".${INIT_PATH}"></script>`;

/** Runs in the page, never here. `storage` is what the page's saved settings start as, once per tab. */
function setUp(storage) {
  class Inert extends EventTarget {
    constructor(url) { super(); this.url = String(url); this.readyState = 0; this.bufferedAmount = 0; this.binaryType = "blob"; this.protocol = ""; this.extensions = ""; }
    send() {}
    close() { this.readyState = 3; }
  }
  window.WebSocket = function (url) { return new Inert(url); };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.__errors = [];
  window.addEventListener("error", (event) => window.__errors.push(String(event.message)));
  window.addEventListener("unhandledrejection", (event) => window.__errors.push(String(event.reason)));
  try {
    if (!sessionStorage.getItem("bench")) {
      localStorage.clear();
      for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
      sessionStorage.setItem("bench", "1");
    }
  } catch {}
}

/** The set-up as script source: the function above, called with `storage` as data. */
export function initScript(storage) {
  return `(${setUp})(${JSON.stringify(storage)});`;
}

/** The build's index page with the tag that loads the set-up script first. `html` is the build's own file. */
export function indexWithInit(html) {
  const at = html.indexOf(HEAD);
  const firstScript = html.search(/<script\b/i);
  if (at < 0 || (firstScript >= 0 && firstScript < at)) throw new Error("The built index.html has no plain <head> ahead of its scripts: the page set-up cannot be loaded first.");
  return html.slice(0, at + HEAD.length) + INIT_TAG + html.slice(at + HEAD.length);
}
