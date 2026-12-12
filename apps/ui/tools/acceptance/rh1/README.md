# Isolated terminal rendering workload

This fixture measures browser rendering and interaction under generated terminal output. It does not verify live PTYs, provider behavior or Bridge authentication. Use it separately from the [main verification gate](../../../../../TECHNICAL-GUIDE.md#build-and-verification).

## Run from the repository root

```powershell
pnpm --filter @meridian/ui exec vitest run vite.proxy.test.ts tools/acceptance/rh1/boundaries.test.ts --maxWorkers=2
node apps/ui/tools/acceptance/rh1/run.mjs
```

Use a Node version with WebSocket support, installed workspace dependencies and Chrome. `RH1_CHROME` can select a different Chromium executable. A positional output path writes the report; keep it outside tracked files. The [runner](run.mjs) starts a temporary loopback Vite fixture and disposable headless browser, not the production workspace. Check its cleanup after an interrupted run.

## What is measured

Real React effects mount actual browser xterm terminals. The
`createPtyWriteCoalescer` receives synthetic UTF-8 output every 40ms (eight
lines per tile per tick), for two seconds at 1/4/8 tiles. CDP sends eight
trusted mouse clicks per case during output; React layout effects measure
handler-to-commit latency. This excludes input transport/browser queue time.
Write-callback latency is actual xterm parsing callback time, not raster/paint
time or enqueue-to-screen latency. Event-loop delay is positive excess over
a 20ms timer cadence. Raw sample count, mean and maximum are recorded; no
percentiles or idle-page performance claim is made.

Assertions require parsed bytes to equal queued bytes, multiple write batches,
at least three React interaction commits, broad <500ms commit/timer-delay
bounds and <10s workload duration. All terminals cap history at 200 scrollback
plus ten rows. Actual resize coalescing switches 60→70→60 columns, scroll-to-top
and scroll-to-bottom are asserted, and the accepted chunked search reads actual
xterm cells and verifies `界 é` spans four cells including wide/combining text.

An optional output file records the completed run, browser version, raw summaries, heap
snapshots and boundary observations. JS heap is browser-reported, not total
memory, a leak test, or an independently collected GC-normalized measurement.
This small harness is not the full Dockview cockpit/TerminalTile and omits live
PTY backpressure, real harness TUIs, WebGL/GPU rendering, full default history,
many-minute workloads, polling traffic and device/tailnet behavior. Synthetic
results establish a reproducible active baseline only.

## Boundaries

[The workload](workload.tsx) renders synthetic terminal activity. [Boundary tests](boundaries.test.ts) check async ordering. [Proxy tests](../../../vite.proxy.test.ts) cover declared routes, not full feature parity. Compare runs on the same hardware, browser and workload.
