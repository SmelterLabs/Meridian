# Grok viewport probe

Isolated ConPTY captures for the 2026-10-03 Grok viewport diagnosis. These scripts do not attach to a Meridian runtime or to a live tile.

## Hosts

- `probe_conpty.py` opens a Windows pseudoconsole with `CreatePseudoConsole` (the same API Windows Terminal uses), records every output byte, answers cursor/device/size queries, and can resize with `ResizePseudoConsole`.
- `probe_nodepty.cjs` is the same matrix through `node-pty` (`useConpty: true`). Set `NODE_PTY_MODULE` to the `node-pty` package and `NODE_PTY_CMD` to a JSON argv list.
- `parse_bytes.py` prints cursor-address, scroll-region, and alternate-screen counts. It does not print screen text.
- `redact_log.py` copies a capture with the home directory, email addresses, and token-like blobs replaced.

`pywinpty` is not installed for the Hermes Python used here. The ctypes host is the plain-ConPTY side of the comparison.

## Run

Use the Hermes Python, not a bare `python`. Point `--cwd` at an empty scratch directory, never at a Meridian checkout. Give Grok a fresh `--session-id` and a private `--leader-socket` whose name contains `leader-viewport-`. Do not pass `--continue`. Kill only the pid the probe prints. Do not run `taskkill /IM grok.exe`.

```text
probe_conpty.py --run --rows 50 --cols 200 --seconds 8 --cwd SCRATCH --out CAPTURE.bin --cmd "[\"GROK.EXE\",\"--always-approve\",\"--session-id\",\"UUID\",\"--leader-socket\",\"SCRATCH/leader-viewport-UUID.sock\"]"
```

`--resize 50,200` with `--resize-at SECONDS` calls `ResizePseudoConsole`. `--env-lines` and `--env-columns` put `LINES` and `COLUMNS` into the child environment; otherwise those two variables are removed. `--inject y` writes one key, used here only to leave Grok's directory-trust question.

`--report-size` is the child mode. It reads `CONOUT$` and prints the console buffer the process actually has.

## Logs

`logs/` holds redacted captures from Grok 1.0.46. `logs/geometry.json` is the size-reporter matrix (plain ConPTY and node-pty agreed).

| File | What it is |
|---|---|
| `fullscreen-24x80.bin`, `fullscreen-50x200.bin`, `fullscreen-60x120.bin` | Startup at that grid. Alternate screen on. Cursor reaches the last row. |
| `fullscreen-resize.bin` | 24x80, then resize to 50x200. `ESC[8;50;200t` marks the resize. |
| `fullscreen-stale-env.bin` | 50x200 pty with `LINES=24` and `COLUMNS=80`. |
| `nodepty-50x200.bin` | Same startup through node-pty. |
| `ui-fullscreen-50x200.bin` | After the trust key, fullscreen composer on a 50x200 grid. |
| `ui-fullscreen-resize.bin` | Trust key, then resize from 24x80 to 50x200. |
| `ui-minimal-50x200.bin` | Same grid with `--minimal`. No alternate screen. Drawing stays at the top. |
