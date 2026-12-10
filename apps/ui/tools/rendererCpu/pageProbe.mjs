// The page-side probe, as a string so it can be handed to Runtime.evaluate.
//
// It answers three of the card's questions from inside the renderer:
//  - are the deltas GENUINE visible transcript text, or just tile chrome?
//  - does an off-screen (Focus-mode parked) tile still mutate while hidden?
//  - what does the frame cadence look like while that is happening?

export const PROBE_SOURCE = String.raw`
(() => {
  const KEY = "__meridianCpuProbe";
  if (globalThis[KEY]) globalThis[KEY].stop();

  const tiles = () => Array.from(document.querySelectorAll('[data-testid="chat-tile"]'));
  const offscreenHost = (el) => el.closest(".mc-worker-offscreen");
  const label = (el) => {
    const host = el.closest("[data-folder]") || el.closest(".dv-view") || el.parentElement;
    const folder = host && host.getAttribute ? host.getAttribute("data-folder") : null;
    return folder || (el.getAttribute("data-harness") || "tile");
  };
  const describe = (el, index) => {
    const r = el.getBoundingClientRect();
    const parked = Boolean(offscreenHost(el));
    return {
      index,
      label: label(el),
      parked,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      onScreen: !parked && r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0 &&
                r.left < innerWidth && r.top < innerHeight,
      textLength: (el.textContent || "").length,
      elementCount: el.getElementsByTagName("*").length,
    };
  };

  const state = {
    startedAt: performance.now(),
    startedIso: new Date().toISOString(),
    tilesAtStart: tiles().map(describe),
    mutations: { visible: 0, parked: 0, outsideTiles: 0 },
    charDelta: { visible: 0, parked: 0 },
    textMutations: { visible: 0, parked: 0 },
    frames: [],
    longTasks: [],
    rafCount: 0,
  };

  const classify = (node) => {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return "outsideTiles";
    const tile = el.closest('[data-testid="chat-tile"]');
    if (!tile) return "outsideTiles";
    return offscreenHost(tile) ? "parked" : "visible";
  };

  const observer = new MutationObserver((records) => {
    for (const r of records) {
      const where = classify(r.target);
      state.mutations[where] += 1;
      if (where === "outsideTiles") continue;
      if (r.type === "characterData") {
        state.textMutations[where] += 1;
        state.charDelta[where] += (r.target.data || "").length - (r.oldValue || "").length;
      } else if (r.type === "childList") {
        for (const n of r.addedNodes) state.charDelta[where] += (n.textContent || "").length;
        for (const n of r.removedNodes) state.charDelta[where] -= (n.textContent || "").length;
      }
    }
  });
  observer.observe(document.body, {
    subtree: true, childList: true, characterData: true, characterDataOldValue: true, attributes: true,
  });

  let lastFrame = performance.now();
  let rafHandle = 0;
  const tick = (now) => {
    state.rafCount += 1;
    state.frames.push(Math.round((now - lastFrame) * 100) / 100);
    lastFrame = now;
    rafHandle = requestAnimationFrame(tick);
  };
  rafHandle = requestAnimationFrame(tick);

  let po = null;
  try {
    po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.longTasks.push({ start: Math.round(entry.startTime), duration: Math.round(entry.duration) });
      }
    });
    po.observe({ entryTypes: ["longtask"] });
  } catch (_) { /* longtask is not everywhere */ }

  globalThis[KEY] = {
    stop() {
      observer.disconnect();
      cancelAnimationFrame(rafHandle);
      if (po) po.disconnect();
    },
    report() {
      const elapsedMs = performance.now() - state.startedAt;
      const frames = state.frames.slice(1);
      const sorted = frames.slice().sort((a, b) => a - b);
      const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
      const now = tiles().map(describe);
      return {
        elapsedMs: Math.round(elapsedMs),
        startedIso: state.startedIso,
        tilesAtStart: state.tilesAtStart,
        tilesAtEnd: now,
        mutations: state.mutations,
        textMutations: state.textMutations,
        charDelta: state.charDelta,
        visibleTextGrowth: now
          .filter((t) => t.onScreen)
          .map((t, i) => {
            const before = state.tilesAtStart.filter((s) => s.onScreen)[i];
            return before ? t.textLength - before.textLength : null;
          }),
        frameCount: frames.length,
        fps: Math.round((frames.length / (elapsedMs / 1000)) * 10) / 10,
        frameGapMs: { p50: pct(0.5), p95: pct(0.95), max: sorted.length ? sorted[sorted.length - 1] : 0 },
        framesOver50ms: frames.filter((f) => f > 50).length,
        longTaskCount: state.longTasks.length,
        longTaskTotalMs: state.longTasks.reduce((a, t) => a + t.duration, 0),
        longTaskMaxMs: state.longTasks.reduce((a, t) => Math.max(a, t.duration), 0),
      };
    },
  };
  return state.tilesAtStart.length;
})()
`;

// Installed via Page.addScriptToEvaluateOnNewDocument, BEFORE any app script,
// so it can see the observers ChatTile builds on mount. Counting is
// deliberately a separate diagnostic pass: the accessor patches below add
// per-call overhead, so a run with this installed reports behaviour, not the
// headline CPU number.
export const OBSERVER_PATCH_SOURCE = String.raw`
(() => {
  const counts = {
    roConstruct: 0, roObserve: 0, roUnobserve: 0, roDisconnect: 0,
    roCallbacks: 0, roEntries: 0,
    ioConstruct: 0, ioObserve: 0, ioCallbacks: 0, ioEntries: 0,
    scrollTopGet: 0, scrollTopSet: 0, scrollHeightGet: 0, clientHeightGet: 0,
    getBoundingClientRect: 0,
  };
  globalThis.__meridianObserverCounts = counts;

  const RO = globalThis.ResizeObserver;
  if (RO) {
    const observe = RO.prototype.observe;
    const unobserve = RO.prototype.unobserve;
    const disconnect = RO.prototype.disconnect;
    RO.prototype.observe = function (...a) { counts.roObserve += 1; return observe.apply(this, a); };
    RO.prototype.unobserve = function (...a) { counts.roUnobserve += 1; return unobserve.apply(this, a); };
    RO.prototype.disconnect = function (...a) { counts.roDisconnect += 1; return disconnect.apply(this, a); };
    globalThis.ResizeObserver = class extends RO {
      constructor(cb) {
        counts.roConstruct += 1;
        super((entries, obs) => { counts.roCallbacks += 1; counts.roEntries += entries.length; return cb(entries, obs); });
      }
    };
  }

  const IO = globalThis.IntersectionObserver;
  if (IO) {
    const observe = IO.prototype.observe;
    IO.prototype.observe = function (...a) { counts.ioObserve += 1; return observe.apply(this, a); };
    globalThis.IntersectionObserver = class extends IO {
      constructor(cb, opts) {
        counts.ioConstruct += 1;
        super((entries, obs) => { counts.ioCallbacks += 1; counts.ioEntries += entries.length; return cb(entries, obs); }, opts);
      }
    };
  }

  const patchGetter = (proto, name, key) => {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (!d || !d.get) return;
    Object.defineProperty(proto, name, {
      configurable: true, enumerable: d.enumerable,
      get() { counts[key] += 1; return d.get.call(this); },
      set: d.set,
    });
  };
  const d = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  if (d && d.get && d.set) {
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true, enumerable: d.enumerable,
      get() { counts.scrollTopGet += 1; return d.get.call(this); },
      set(v) { counts.scrollTopSet += 1; return d.set.call(this, v); },
    });
  }
  patchGetter(Element.prototype, "scrollHeight", "scrollHeightGet");
  patchGetter(Element.prototype, "clientHeight", "clientHeightGet");
  const gbcr = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (...a) {
    counts.getBoundingClientRect += 1;
    return gbcr.apply(this, a);
  };
})()
`;
