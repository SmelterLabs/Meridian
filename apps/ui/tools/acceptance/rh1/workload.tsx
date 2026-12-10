import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { createPtyWriteCoalescer } from "../../../src/mc/ptyWriteCoalescer";
import { createTermResizeCoalescer } from "../../../src/mc/termResizeCoalescer";
import { createMatchScanner } from "../../../src/mc/terminalSearch";
import { createSequencedTick } from "../../../src/mc/visiblePoll";
import { proveFreshRetirement } from "../../../src/mc/seatPresentation";
import { getWorkerActivitySnapshot } from "../../../src/transport/workerActivity";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const terminals: Terminal[] = [];
const root = createRoot(document.getElementById("root")!);
let interaction: number[] = [], requestedAt = 0;
function Tile({ id }: { id: number }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const term = new Terminal({ cols: 60, rows: 10, scrollback: 200, fontSize: 10, allowProposedApi: false });
    term.open(host.current!); terminals[id] = term;
    return () => { term.dispose(); };
  }, [id]);
  return <div className="terminal-host" ref={host} />;
}
function App({ count }: { count: number }) {
  const [clicks, setClicks] = useState(0);
  useLayoutEffect(() => { if (clicks) interaction.push(performance.now() - requestedAt); }, [clicks]);
  return <><div id="control"><button id="interact" onClick={() => { requestedAt = performance.now(); setClicks((n) => n + 1); }}>React interaction {clicks}</button></div>
    <div id="tiles">{Array.from({ length: count }, (_, id) => <Tile key={id} id={id} />)}</div></>;
}
const assert = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
const summary = (values: number[]) => ({ samples: values.length, meanMs: values.reduce((a, b) => a + b, 0) / Math.max(1, values.length), maxMs: Math.max(0, ...values) });
async function run(count: number) {
  terminals.length = 0; interaction = [];
  root.render(<App key={count} count={count} />);
  for (let i = 0; terminals.length < count && i < 100; i++) await sleep(20);
  assert(terminals.filter(Boolean).length === count, "React mount did not create all actual xterms");
  const encoder = new TextEncoder();
  const pumps: ReturnType<typeof createPtyWriteCoalescer>[] = [];
  const pumpLatency: number[] = [], eventLoop: number[] = [];
  let bytesQueued = 0, bytesParsed = 0, batches = 0;
  try {
    for (const term of terminals) {
      await new Promise<void>((resolve) => term.write(Array.from({ length: 300 }, (_, n) => `warm ${n} 界 e\u0301\r\n`).join(""), resolve));
      pumps.push(createPtyWriteCoalescer((bytes, done) => {
        const at = performance.now(); batches++;
        term.write(bytes, () => { bytesParsed += bytes.length; pumpLatency.push(performance.now() - at); done?.(); });
      }));
    }
    const started = performance.now(); let previous = started;
    const loop = setInterval(() => { const now = performance.now(); eventLoop.push(Math.max(0, now - previous - 20)); previous = now; }, 20);
    const output = setInterval(() => {
      for (let id = 0; id < count; id++) { const bytes = encoder.encode((`tile ${id} 界 e\u0301 ${batches}\r\n`).repeat(8)); bytesQueued += bytes.length; pumps[id].enqueue(bytes); }
    }, 40);
    try { await sleep(2000); } finally { clearInterval(loop); clearInterval(output); }
    pumps.forEach((pump) => pump.flush());
    await Promise.all(terminals.map((term) => new Promise<void>((resolve) => term.write("", resolve))));
    const activeDurationMs = performance.now() - started;
    assert(bytesParsed === bytesQueued && batches > count, "output pump lost bytes or did not run");
    assert(interaction.length >= 3, "trusted browser clicks did not commit through React during output");
    assert(Math.max(...interaction) < 500 && Math.max(...eventLoop) < 500 && activeDurationMs < 10000,
      "Synthetic acceptance exceeded broad responsiveness/deadline bounds");
    let unicodeMatches = 0;
    for (const term of terminals) {
      assert(term.buffer.active.length <= 210, "scrollback cap exceeded");
      term.scrollToTop(); assert(term.buffer.active.viewportY === 0, "scroll-to-top failed");
      const resize = createTermResizeCoalescer((cols, rows) => term.resize(cols, rows));
      resize.request(70, 10); resize.flush(); assert(term.cols === 70, "resize not applied");
      resize.request(60, 10); resize.flush(); resize.dispose();
      const buffer = term.buffer.active;
      const scanner = createMatchScanner({ length: buffer.length,
        getLine: (i) => buffer.getLine(i)?.translateToString(true),
        getCells: (i) => { const line = buffer.getLine(i); return line ? Array.from({ length: line.length }, (_, c) => line.getCell(c)?.getChars() ?? "") : undefined; }
      }, "界 e\u0301", { linesPerChunk: 20 });
      while (!scanner.done) { scanner.next(); await sleep(0); }
      const matches = scanner.result().matches;
      assert(matches.length > 0 && matches.every((match) => match.end - match.start === 4), "actual wide/combining Unicode cell search failed");
      unicodeMatches += matches.length;
      term.scrollToBottom(); assert(buffer.viewportY === buffer.baseY, "scroll-to-bottom failed");
    }
    return { tiles: count, activeDurationMs, bytesQueued, bytesParsed, batches,
      interactionCommit: summary(interaction), writeCallback: summary(pumpLatency), eventLoopDelay: summary(eventLoop),
      bufferLengths: terminals.map((term) => term.buffer.active.length), unicodeMatches,
      jsHeapUsedBytes: (performance as any).memory?.usedJSHeapSize ?? null };
  } finally { pumps.forEach((pump) => pump.dispose()); root.render(null); await sleep(30); }
}
async function boundaries() {
  let rejected = 0;
  for (const body of [null, {}, { activities: {} }]) {
    try { await getWorkerActivitySnapshot({ token: "fixture", baseUrl: location.origin, fetchImpl: async () => new Response(JSON.stringify(body)) }); }
    catch { rejected++; }
  }
  assert(rejected === 3, "Malformed activity HTTP payload was accepted");
  const pending: (() => void)[] = []; let published = 0;
  const tick = createSequencedTick(async (latest) => {
    const id = pending.length + 1; await new Promise<void>((resolve) => pending.push(resolve)); if (latest()) published = id;
  });
  tick.run(); tick.runUnlessInflight(); assert(pending.length === 1, "Scheduled poll overlapped");
  tick.run(); pending[1](); await sleep(0); pending[0](); await sleep(0);
  assert(published === 2, "Stale async response won");
  const malformedRetirement = proveFreshRetirement({ seat: { id: "w2" }, ptySessions: { status: "fulfilled", value: [null, { id: 42 }] } });
  const hanging: (() => void)[] = [];
  const refresh = createSequencedTick(() => new Promise<void>((resolve) => hanging.push(resolve)));
  for (let i = 0; i < 10; i++) refresh.run();
  const observedConcurrentRequests = hanging.length;
  hanging.forEach((resolve) => resolve()); await sleep(0);
  return { malformedActivityRejected: rejected, scheduledSingleFlight: true, newestResponseWins: published === 2,
    followupMalformedRetirement: malformedRetirement, followupConcurrentOnDemandRequests: observedConcurrentRequests };
}
(window as any).rh1 = { run, boundaries };
