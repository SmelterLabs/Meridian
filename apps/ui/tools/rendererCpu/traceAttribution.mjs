// Bucket a devtools.timeline trace into scripting / layout / paint /
// compositing using SELF time, so nested events are never counted twice.
//
// Card 86akke62k's acceptance asks which of the four dominates. A naive sum of
// `dur` over complete events double-counts every parent, which is exactly how
// you talk yourself into "scripting dominates" when the child is a Layout.

/** name -> bucket. Matched exactly first, then by prefix from PREFIX_BUCKETS. */
const NAME_BUCKETS = new Map(Object.entries({
  // --- scripting -------------------------------------------------------
  FunctionCall: "scripting",
  EvaluateScript: "scripting",
  "v8.run": "scripting",
  "v8.callFunction": "scripting",
  "v8.compile": "scripting",
  "V8.Execute": "scripting",
  TimerFire: "scripting",
  TimerInstall: "scripting",
  TimerRemove: "scripting",
  EventDispatch: "scripting",
  FireAnimationFrame: "scripting",
  FireIdleCallback: "scripting",
  RunMicrotasks: "scripting",
  ProfileCall: "scripting",
  MinorGC: "scripting",
  MajorGC: "scripting",
  GCEvent: "scripting",
  "V8.GC": "scripting",
  BlinkGC: "scripting",
  XHRReadyStateChange: "scripting",
  XHRLoad: "scripting",
  ResourceReceivedData: "scripting",

  // --- layout & style --------------------------------------------------
  Layout: "layout",
  UpdateLayoutTree: "layout",
  RecalculateStyles: "layout",
  ScheduleStyleRecalculation: "layout",
  InvalidateLayout: "layout",
  ParseAuthorStyleSheet: "layout",
  HitTest: "layout",
  ComputeIntersections: "layout",
  LayoutShift: "layout",
  "Layout.UpdateLayout": "layout",

  // --- paint -----------------------------------------------------------
  Paint: "paint",
  PrePaint: "paint",
  PaintImage: "paint",
  "Paint.Raster": "paint",
  RasterTask: "paint",
  Rasterize: "paint",
  DecodeImage: "paint",
  ResizeImage: "paint",
  ImageDecodeTask: "paint",
  GPUTask: "paint",

  // --- compositing -----------------------------------------------------
  CompositeLayers: "compositing",
  UpdateLayerTree: "compositing",
  UpdateLayer: "compositing",
  Commit: "compositing",
  ActivateLayerTree: "compositing",
  BeginFrame: "compositing",
  DrawFrame: "compositing",
  ScrollLayer: "compositing",
  "cc::Scheduler": "compositing",
  // Names seen on the renderer's Compositor thread in this card's own traces.
  Layerize: "compositing",
  "MainFrame.Draw": "compositing",
  "AnimationHost::TickAnimations": "compositing",

  // Main-thread rendering lifecycle that the trace does not break down any
  // further. Left OUT of the four buckets on purpose: calling it "paint"
  // would be a guess, and this card has already failed once on a guess.
  "ProxyMain::BeginMainFrame": "lifecycle",
  RunTask: "other",
}));

const PREFIX_BUCKETS = [
  ["v8.", "scripting"],
  ["V8.", "scripting"],
  ["blink.", "scripting"],
  ["cc::", "compositing"],
  ["LayerTreeHostImpl", "compositing"],
  ["LayerTreeImpl", "compositing"],
  ["ProxyImpl", "compositing"],
  ["Scheduler::", "compositing"],
  ["AnimationHost", "compositing"],
  ["Raster", "paint"],
  ["Draw", "compositing"],
  ["Style", "layout"],
];

export const BUCKETS = ["scripting", "layout", "paint", "compositing", "lifecycle", "other"];

export function bucketFor(name) {
  const exact = NAME_BUCKETS.get(name);
  if (exact) return exact;
  for (const [prefix, bucket] of PREFIX_BUCKETS) {
    if (name.startsWith(prefix)) return bucket;
  }
  return "other";
}

/**
 * Self time per event, per thread, honouring the trace's nesting.
 *
 * `events` are raw trace events. Complete ('X') events carry `dur`; begin/end
 * ('B'/'E') pairs do not, so both shapes are normalised into a stack walk.
 * Instant, metadata and async events are ignored — they have no CPU cost.
 *
 * Returns { buckets, byName, byThread, totalSelfUs, windowUs }.
 */
export function attributeTrace(events, { threadFilter, pidFilter } = {}) {
  const threadNames = new Map(); // `${pid}/${tid}` -> name
  for (const e of events) {
    if (e.ph === "M" && e.name === "thread_name" && e.args?.name) {
      threadNames.set(`${e.pid}/${e.tid}`, e.args.name);
    }
  }

  // Group the duration-bearing events by thread.
  const perThread = new Map();
  for (const e of events) {
    if (e.ph !== "X" && e.ph !== "B" && e.ph !== "E") continue;
    if (typeof e.ts !== "number") continue;
    if (pidFilter && e.pid !== pidFilter) continue;
    const key = `${e.pid}/${e.tid}`;
    const thread = threadNames.get(key) ?? key;
    if (threadFilter && !threadFilter(thread)) continue;
    let list = perThread.get(thread);
    if (!list) perThread.set(thread, (list = []));
    list.push(e);
  }

  const byName = new Map();
  const byThread = new Map();
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  let minTs = Infinity;
  let maxTs = -Infinity;

  for (const [thread, list] of perThread) {
    // Stable order: by start, then longer-first so a parent precedes its child.
    list.sort((a, b) => (a.ts - b.ts) || ((b.dur ?? 0) - (a.dur ?? 0)));
    const stack = [];
    let threadSelf = 0;

    const closeTo = (ts) => {
      while (stack.length && stack[stack.length - 1].end <= ts) {
        const top = stack.pop();
        credit(top, top.end);
      }
    };
    const credit = (frame, until) => {
      const self = Math.max(0, until - frame.lastChildEnd);
      if (self <= 0) return;
      const bucket = bucketFor(frame.name);
      buckets[bucket] += self;
      byName.set(frame.name, (byName.get(frame.name) ?? 0) + self);
      threadSelf += self;
    };

    for (const e of list) {
      if (e.ph === "E") {
        // Close the innermost matching begin.
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          if (stack[i].name === e.name) {
            while (stack.length > i + 1) { const top = stack.pop(); credit(top, top.lastChildEnd); }
            const frame = stack.pop();
            credit(frame, e.ts);
            if (stack.length) stack[stack.length - 1].lastChildEnd = Math.max(stack[stack.length - 1].lastChildEnd, e.ts);
            break;
          }
        }
        maxTs = Math.max(maxTs, e.ts);
        continue;
      }
      closeTo(e.ts);
      const start = e.ts;
      const end = e.ph === "X" ? start + (e.dur ?? 0) : Infinity;
      minTs = Math.min(minTs, start);
      maxTs = Math.max(maxTs, Number.isFinite(end) ? end : start);
      const parent = stack[stack.length - 1];
      if (parent) {
        // The gap since the parent's last child is the parent's own work.
        credit({ name: parent.name, lastChildEnd: parent.lastChildEnd }, start);
        parent.lastChildEnd = start;
      }
      stack.push({ name: e.name, end, lastChildEnd: start });
      if (e.ph === "X" && (e.dur ?? 0) === 0) { const top = stack.pop(); credit(top, start); if (stack.length) stack[stack.length - 1].lastChildEnd = start; }
    }
    while (stack.length) { const top = stack.pop(); credit(top, Number.isFinite(top.end) ? top.end : top.lastChildEnd); }
    byThread.set(thread, (byThread.get(thread) ?? 0) + threadSelf);
  }

  const totalSelfUs = Object.values(buckets).reduce((a, b) => a + b, 0);
  return {
    buckets,
    totalSelfUs,
    windowUs: Number.isFinite(minTs) && Number.isFinite(maxTs) ? maxTs - minTs : 0,
    byName: [...byName.entries()].sort((a, b) => b[1] - a[1]).map(([name, us]) => ({ name, us, bucket: bucketFor(name) })),
    byThread: [...byThread.entries()].sort((a, b) => b[1] - a[1]).map(([thread, us]) => ({ thread, us })),
  };
}

/** Percentages of the attributed total, rounded for a report. */
export function bucketShare(buckets) {
  const total = Object.values(buckets).reduce((a, b) => a + b, 0) || 1;
  return Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, Math.round((v / total) * 1000) / 10]));
}
