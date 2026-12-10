# Renderer CPU — card 86akke62k

What this directory is, what it proved, and what is still open. Every number
below came from `measure.mjs` or `animationCompositing.mjs` run against the
**served** app (Bridge on `127.0.0.1:8740`, out of `apps/ui/dist`) in a
dedicated Chrome. the maintainer's own window was never attached to.

## The tools

| file | what it answers |
|---|---|
| `measure.mjs` | renderer CPU as a % of one core, two independent ways, plus trace attribution, per ablation stage |
| `animationCompositing.mjs` | *which* animations Blink refuses to run on the compositor, and why |
| `cdp.mjs` | CDP client where a timeout is recorded as data, never fatal |
| `pageProbe.mjs` | in-page frame/char-delta probe |
| `traceAttribution.mjs` | self-time bucketing of a renderer-only trace |
| `screenshot.mjs` | deterministic-viewport PNG of the served app (card 86akkw6jn). Reuses `cdp.mjs`. Two-state proof so a blank/backgrounded frame cannot pass. |
| `screenshotCompare.mjs` | PNG magic / IHDR / sha256 / material-difference helpers used by the capture path |

The curated raw runs (`measurements/*.json`, numbered in the order they were taken) were removed from the tree in the Stage 0 cleanup; they remain recoverable from git history before that commit, and `screenshot.mjs` still writes new captures into `measurements/`. Screenshot proof is generated as a review attachment beside its report (`*-screenshot-proof-*-as-served.png`, `*-screenshot-proof-*-changed.png`); attach the three generated files to the review rather than committing them. Its JSON names only those portable attachment basenames and records direct capture observations (requested/resulting page URL and title, exposed build tag when present, and metrics), not an inferred serving source.

## The chain of findings

1. **CSS animation is the renderer cost.** Killing all animation took the
   Focus-mode case from 23.9% of one core to 7.9%, and `RecalcStyleCount` from
   908 to 2 over 15 s. (`02-ablation`)
2. **Scripting is not.** `ScriptDuration` was 0.0715 s of 3.5766 s of renderer
   process time — 2.0%. Three JS-shaped attempts on this card moved nothing,
   and this is why. (`02-ablation`)
3. **Parked-tile DOM fan-out is not.** `content-visibility:hidden` on parked
   tiles moved 23.9 → 23.4, inside run-to-run spread. Dead. (`02-ablation`)
4. **Promotion is not the fix.** `will-change: opacity, transform` on the
   animated selectors left the refusal mask unchanged, and so did redefining
   their keyframes to move `transform`. Both were put in front of Blink and
   both failed *before* anything was written into the app.
   (`03-per-animation`, `04-animation-compositing-baseline`)
5. **Blink names the cause.** `compositeFailed = 131072` = `1 << 17` =
   `kAnimationHasNoVisibleChange` on `chat-tile-working-pulse` and
   `chat-current-activity-breathe`, and on nothing else. The refused instances
   resolve to boxes at `x = -11771`, `parkedInFocus: true` — the workers Focus
   mode parks at `left:-12000px; width:1px; height:1px; overflow:hidden`.
   (`04-animation-compositing-baseline`)
6. **Refusing is not stopping.** A refused animation ticks on the **main
   thread** at 60 Hz and rebuilds the compositor layer tree every frame.
   `Layerize` per 15 s window: 229–259 ms with parked animations running,
   31–51 ms without, across six measured pairs. (`05`, `06`, `09`)
7. **The fix** — `missionControl.css`, pause animations inside
   `.mc-worker-offscreen` — removes the refusal entirely: both animations go to
   `0 refused` with the rule applied. (`07-animation-compositing-with-fix`)

## Focus mode, before and after

| | renderer % of one core (CDP / psutil) | Layerize / 15 s |
|---|---|---|
| before, parked working tiles present | **23.9 / 25.2** | 246–259 ms |
| after | **17.7 / 15.9** | 38–51 ms |
| a session with no parked working tile at all | 16.2 | 48–58 ms |
| all animation removed (floor, not shippable) | 7.1–7.9 | 3.5–4.9 ms |

Ceiling for this card is **< 25% of one core**. The after number clears it on
both sampling methods; the before number did not clear it on psutil.

The before/after pair above is run `05` stages 0 and 1 — the only adjacent pair
where **both** windows saw genuine visible streaming, and the cheaper side
streamed five times more text (5525 vs 1084 chars).

## Ranked per-animation attribution

Run `08`, fourteen stages with a `none` control between every ablation;
controls held at 16.2% ± 1.0. Each ablation is read against the mean of the two
controls either side.

| ablation | delta | Layerize (ablation vs control) |
|---|---|---|
| `no-busy-dots` (`.chat-busy-dot`, `.chat-action-dot--pulse`) | **−4.8 pts** | 41.8 vs 51.2 ms |
| `no-rail-pulses` | −2.1 pts | 19.7 vs 50.6 ms |
| `no-typewriter-cursor` | −1.6 pts | 32.2 vs 48.2 ms |
| `no-working-dot` | +0.4 pts | 52.7 vs 54.7 ms |
| `no-activity-breathe` | −0.4 pts | 51.6 vs 52.1 ms |
| `no-tile-glow` | −0.4 pts | 53.6 vs 57.9 ms |
| *(all animation)* | −8.5 pts | 4.9 vs 48.5 ms |

Parts sum to 8.9 against a measured whole of 8.5, so the last three rows are
noise rather than small effects. That session happened to have **no parked
working tile**, which is why the glow and the breathe cost nothing in it —
exactly the state the shipped rule puts every session into.

## Still open — start here next time

* **`RecalcStyleCount` stays ~890 per 15 s (60/s) after the fix.** Pausing the
  parked tiles collapses `Layerize` but does not stop the per-frame style
  recalculation. With the fix applied, the one family still showing refusals is
  `chat-typewriter-cursor`, 2 of 5. Both are `::after` pseudo-elements, which do
  not resolve to a box, so they are not yet named. `.chat-typewriter-reveal`
  marks a code block that is still streaming; a block scrolled out of its
  transcript would be invisible, and Blink would refuse it for exactly the
  reason it refused the parked tiles. There is no CSS-only way to ask "is this
  row inside the scroller's viewport".
* **30 simultaneous `chat-spine-pulse` instances** were counted across 8 tiles.
  `ChatActivity` marks the live run's last item, which should be ~1–2 per tile.
  Either the count is a second finding, or the reading of the source is wrong.
  This is the largest remaining animation cost (−4.8 pts) and every instance is
  accelerated — there are simply a lot of them. **How many dots on the live
  spine should breathe at once is a product question.**
* **The six-tile grid at 116% of one core was never reproduced.** `--mode all`
  laid out 2 on-screen tiles, not 6. The fix does help the All-workers stage
  (`Layerize` 222/295 → 52 ms, because other projects keep their own stages in
  Focus with their own parked workers), but nothing here speaks to the 116%
  case.

## Gotchas this harness was built around

* A window Chrome has backgrounded renders nothing and measures 0.5% of a core.
  The launch flags that prevent that are not optional.
* `SystemInfo.getProcessInfo` never says which renderer hosts the page, and
  Chrome keeps spares. The renderer is pinned by burning a known ~700 ms inside
  the page and taking the largest delta.
* "Visible" must mean *intersects the viewport*. Mission Control keeps every
  project's stage mounted and slides the inactive ones ~200 000 px left.
* Stage-to-stage comparison across a drifting fleet is not evidence. Interleave
  a `none` control between every ablation and read adjacent pairs only.
* `animationCompositing.mjs` calls `cancel()+play()` on every animation to force
  a fresh decision into the trace window, so its refusal list can include
  animations that never run in normal operation. The steady-state inventory in
  `measure.mjs` is the authority on what is actually running.
