# R-H1 isolated acceptance

Baseline: task-dispatched main `f372ba2`. Only production change is adding
`/worker-activity` to Vite's existing Bridge HTTP proxy prefixes. No origin,
auth policy, rewrite, websocket behavior or production component is changed.

## Reproduce from the worktree root

```powershell
pnpm --filter @meridian/ui exec vitest run vite.proxy.test.ts tools/acceptance/rh1/boundaries.test.ts --maxWorkers=2
node apps/ui/tools/acceptance/rh1/run.mjs apps/ui/tools/acceptance/rh1/results.json
pnpm --filter @meridian/ui exec vitest run --maxWorkers=2
pnpm run typecheck
git diff --check
```

Requires installed Node (with built-in WebSocket), workspace Vite/React/xterm,
and installed Chrome. Optional `RH1_CHROME` selects another installed Chromium
executable. Nothing is installed. Python Playwright was unavailable in the
verified interpreter; the runner reuses the existing local CDP client instead.

The runner creates an ephemeral loopback Vite server with **no production
proxy/config/app entrypoint**, a Hermes scratch cache and disposable browser
profile. It navigates only to this fixture, runs headless with GPU disabled,
records unexpected page exceptions/nonfixture network requests as failures,
and closes browser/server and deletes its own scratch directory in `finally`.
A 90-second watchdog also invokes cleanup and fails. It does not serve/build
dist, contact Bridge/Runtime, read accounts, or create PTYs. The adjacent proxy
test likewise uses ephemeral loopback ports and removes its scratch root.

## What is measured

Real React effects mount actual browser xterm terminals. The accepted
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

`results.json` records the completed run, browser version, raw summaries, heap
snapshots and boundary observations. JS heap is browser-reported, not total
memory, a leak test, or an independently collected GC-normalized measurement.
This small harness is not the full Dockview cockpit/TerminalTile and omits live
PTY backpressure, real harness TUIs, WebGL/GPU rendering, full default history,
many-minute workloads, polling traffic and device/tailnet behavior. Synthetic
results establish a reproducible active baseline only.

## Proxy inventory and regression evidence

The adjacent test checks the actual retained `httpRouteTable` plus the separate
worker-activity, token-bootstrap and health routes, and the websocket proxy
option. Existing transport clients for accounts/profiles/models/usage/open
use prefixes already present. `seatChanges` and `diagnostics` explicitly define
future `/seat-changes` and `/diagnostics` routes and remain unwired here; they
will need proxy reservations when integrated. No invented nested substitutes
are counted as those future routes.

Before the fix both proxy tests failed: `/worker-activity` had no matching
prefix and the real loopback request returned 404 rather than reaching the
upstream's 401. After the fix the fixture checks GET/POST, absent-token denial,
synthetic Bearer and custom headers, POST body, response headers, encoded Unicode
query preservation and upstream Host rewriting. These are forwarding checks,
not a replacement for production Bridge auth/bootstrap-origin policy tests.

## R-H3 follow-up repairs and limits

The two strict expected failures are now ordinary passing regressions in
`boundaries.test.ts`. R-H3 validates the entire fresh PTY response before
mapping or proof: nonarrays, malformed elements and unknown folders cannot
establish safety. The rail retains last-known liveness on unavailable reads;
only a validated response (including authoritative `[]`) replaces it. Both
mounted retirement callers refuse removal on failed proof, including the
keep-folder escape hatch. A target with unknown folder also fails proof.
Valid current-id/folder rows keep the existing active-terminal rules.

`createSequencedTick` now holds one actual active operation plus at most one
latest pending refresh. Every on-demand request invalidates the old generation
immediately. The pending refresh runs once after actual settlement; scheduled
ticks do not grow concurrency. Rejection releases the slot; dispose invalidates
late results and drops the queue. McRail invokes dispose during effect cleanup.
A never-settling operation continues to occupy its slot, so the latest refresh
waits indefinitely rather than inventing network cancellation or overlapping
requests. Unmount drops the queue but cannot cancel the actual transport.

R-H3 focused tests add mounted React caller checks, burst/settlement/disposal,
malformed-response cache preservation and timer lifecycle coverage. These use
an in-memory DOM host and synthetic service promises, not live cockpit/PTY
acceptance or a new active-output measurement. No new performance claim is made.
The R-H1 results and browser runner/workload are frozen historical evidence,
not updated R-H3 artifacts: that legacy browser boundary routine assumes the
old immediate-overlap order and needs a separately authorized update before
rerunning against the new coalescing contract. Use the ordinary Vitest boundary
regressions for R-H3. The historical receipt below remains an R-H1 receipt.

## Candidate validation receipt

Focused Vitest command above: 5 passed, 2 expected failures (7 total).
Browser invocation above: exit 0 at 1/4/8 tiles; queued/parsed byte totals
7,520 / 31,104 / 63,040; eight trusted-click React commits per case; 210
buffer lines per tile; no page exceptions or nonfixture HTTP requests.
Observed interaction commit maxima: 1.30 / 0.50 / 0.50ms. Timer-delay maxima:
12.10 / 10.00 / 11.80ms. See the raw run for all samples/counts and caveats.
Full UI Vitest: 138 files; 1,556 passed, 2 expected failures, 3 skipped
(1,561 total). Workspace typecheck and `git diff --check`: exit 0.
No Chrome process using a `meridian-rh1-*` profile remained after cleanup.
Observed model identity is unknown; no profile-based inference or self-grade.
