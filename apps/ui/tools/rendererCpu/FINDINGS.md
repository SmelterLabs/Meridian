# Renderer CPU investigation tools

These probes exercise a served UI, not the isolated rendering fixture. Use a dedicated test installation and browser, not a workspace someone is operating. Measurements, traces and screenshots may include private project content. Keep them outside the repository.

## Tools


| file | what it answers |
|---|---|
| `cdp.mjs` | CDP client where a timeout is recorded as data, never fatal |
| `screenshot.mjs` | deterministic-viewport PNG of the served app. Reuses `cdp.mjs`. Two-state proof so a blank/backgrounded frame cannot pass. |
| `screenshotCompare.mjs` | PNG magic / IHDR / sha256 / material-difference helpers used by the capture path |

## Interpretation

Separate foreground and parked tiles. Offscreen work can still affect compositing; excluding a tile from the visible set does not prove that its animations stopped. Compare a normal run with a single effect disabled under an equivalent workload. Trace attribution, counters and screenshots answer different questions. Reject blank or unchanged screenshot comparisons instead of treating a quiet frame as an improvement.

## Gotchas this harness was built around

* A window Chrome has backgrounded renders nothing and measures 0.5% of a core.
  The launch flags that prevent that are not optional.
* `SystemInfo.getProcessInfo` never says which renderer hosts the page, and
  Chrome keeps spares. The renderer is pinned by burning a known ~700 ms inside
  the page and taking the largest delta.
* "Visible" must mean *intersects the viewport*. Mission Control keeps every
  project's stage mounted and slides the inactive ones ~200 000 px left.
