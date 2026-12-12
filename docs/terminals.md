# Terminals: architecture, lifecycle and limits

A tile is a browser view of a host process. A panel, a pseudoterminal (PTY), its input owner and its manifest record can have different lifetimes. See [registered-seat compatibility](#registered-seat-compatibility) for the separate API path.

## The three processes

| Process | Owns | Listens |
|---|---|---|
| Runtime ([`termhost/mod.rs`](../apps/runtime/src/termhost/mod.rs)) | PTYs (ConPTY through `portable-pty`), the replay buffer, one input owner per PTY, flow control, the session manifest, CLI launch arguments | HTTP `127.0.0.1:8750` (tiny_http, one thread per request), WebSocket `127.0.0.1:8850` (tokio-tungstenite). Loopback only. |
| Bridge | The only door the browser uses: serves the UI, checks the browser's token and origin, adds the Runtime token, rewrites `POST /pty/start` | HTTP 8740, WebSocket `/termhost-ws` |
| Cockpit | xterm.js tiles in Dockview floating groups, one shared WebSocket for all tiles | — |

The browser never talks to 8750 or 8850. The Bridge forwards the prefixes in `TERMHOST_PROXY_PREFIXES` ([`routes-table.ts`](../apps/bridge/src/routes-table.ts)) through [`termhost-proxy.ts`](../apps/bridge/src/termhost-proxy.ts) and pipes `/termhost-ws` through [`termhost-ws.ts`](../apps/bridge/src/termhost-ws.ts). Paths the Bridge serves itself under those prefixes are refused by the proxy (`TERMHOST_PROXY_DENIED_PATHS`).

### Admission, checked once at the door

Runtime HTTP ([`termhost/admission.rs`](../apps/runtime/src/termhost/admission.rs), [`fleet_bus/auth.rs`](../apps/runtime/src/fleet_bus/auth.rs)), in this order:

1. `OPTIONS` answers 204 with CORS headers for `http://localhost:8740`, `http://127.0.0.1:8740` and the Runtime's own port.
2. `Host` must name loopback (`localhost`, `127.0.0.1`, `::1`), or 403. This is the DNS-rebinding guard.
3. `POST`/`PUT`/`PATCH`/`DELETE` must carry a non-empty `X-Meridian-Client` header, or 403. A plain cross-site form cannot set it.
4. Every route except `GET /health` needs `Authorization: Bearer *** token>`. Loopback is not a credential.
5. The body is read up to 1 MiB (`ROUTE_MAX_BODY_BYTES`): over is 413, unreadable or non-UTF-8 is 400. Never truncated.
6. At most 64 requests in flight (`MAX_IN_FLIGHT_REQUESTS`); the 65th gets 503 with `Retry-After: 1`.

Runtime WebSocket: an `Origin`, when present, must be one of the allowed origins (403 otherwise); the daemon token comes as `?token=` or a bearer header (401 otherwise). The Bridge presents its own origin as `http://127.0.0.1:8750` and the daemon token in the query.

The daemon token is `daemon-token` (64 hex characters) in the roaming app-data folder `com.smelterlabs.meridian`, created on first start and shared with the Bridge. The lock file, discovery file (`fleet-bus.json`), self-log (`termhost.log`, only when standard error is not already redirected) and `sessions-manifest.json` live in the local app-data folder of the same name.

### Startup and single instance

`run_blocking` ([`termhost/mod.rs`](../apps/runtime/src/termhost/mod.rs)) marks its standard handles non-inheritable before anything else, so a desktop app it launches cannot hold the log open after the Runtime exits. It refuses to start when the discovery file points at a healthy `meridian-runtime` or the lock file names a live `meridian-runtime.exe` (checked with `tasklist`, so a recycled PID of another program does not count). Both ports are fixed; a busy port is a start failure, not a fallback.

`GET /health` reports `buildSha`, `buildDate` and `dirty` from `MERIDIAN_BUILD_*` at build time ([`build.rs`](../apps/runtime/build.rs), [`termhost/health.rs`](../apps/runtime/src/termhost/health.rs)); an unstamped build says `"unstamped"`.

## One session, end to end

### Open

1. **+ New terminal** opens [`NewTerminalDialog.tsx`](../apps/ui/src/mc/NewTerminalDialog.tsx). `MissionControl.handleNewTerminal` remembers a task copy's project and title in `localStorage` ([`terminalPlaces.ts`](../apps/ui/src/mc/terminalPlaces.ts)) and calls `TerminalStage.addTerminal`.
2. `addTerminal` ([`TerminalStage.tsx`](../apps/ui/src/mc/TerminalStage.tsx)) mints the session id (a UUID) in the browser, refuses a second panel for an id already on stage (it focuses the existing one), and adds a floating Dockview panel. The New terminal route sets `terminalKind: "freeform"`.
3. [`mountTerminalTile.ts`](../apps/ui/src/mc/terminal/mountTerminalTile.ts) creates xterm (2,000 lines of scrollback, WebGL when available), subscribes `pty:data:<id>` and `pty:exit:<id>` **before** starting, waits up to 150 ms for a first layout to learn the grid, then calls `pty_start` with that grid (80×24 if none).
4. The Bridge ([`features/seat-launch.ts`](../apps/bridge/src/features/seat-launch.ts)) refuses with 503 `cli_update_in_progress` while a CLI update runs, injects the account home for Claude and Codex ([`pty-start.ts`](../apps/bridge/src/pty-start.ts)), writes OpenCode's provider file into its private home ([`opencode-terminal-config.ts`](../apps/bridge/src/opencode-terminal-config.ts)), and forwards.
5. The Runtime ([`fleet_bus/pty_routes.rs`](../apps/runtime/src/fleet_bus/pty_routes.rs) → [`pty/spawn.rs`](../apps/runtime/src/pty/spawn.rs)) decides the start's intent, reserves the id, builds the argv through the harness adapter ([`harness/`](../apps/runtime/src/harness)), filters the environment, spawns the child, commits the session, writes its manifest row, starts a reader thread and an exit watcher, and makes the requesting viewer the owner.

**Start intent** is parsed from the raw body before the typed decode. At most one of `terminal_kind: "freeform"` or `registered_seat: {project_folder, seat_id}` may be present; both, null, partial or a wrong type is 400 `invalid_seat_intent`. With neither (legacy), a start whose folder is a registered worker folder is 409 `registered_seat_identity_required`, and an unreadable registry is 503. Freeform starts skip all of that: two terminals may share a folder.

**Launch arguments** come from one function, `spawn_command`: base program, Fast-lane args, model, effort, permission, resume, then id-dependent args (Claude and Grok get `--session-id <tile id>`). A Claude kickoff up to 25,000 characters is appended to argv; a longer one is logged and dropped, and the caller must deliver it.

**Environment**: request env keys whose names look like API keys (`API_KEY`, `_TOKEN`, `_SECRET`, …) are refused for every program; Claude keeps `CLAUDE_CODE_OAUTH_TOKEN`. Each adapter then strips its own keys from the merged environment. `TERM=xterm-256color`, `COLORTERM=truecolor`, and `NO_COLOR` removed.

### Stream

The reader ([`pty/reader.rs`](../apps/runtime/src/pty/reader.rs)) reads up to 64 KiB, appends it to a 256 KiB ring (`push_capped`), advances the byte cursor `end`, and broadcasts a `data` frame stamped with `end` and the session's generation. Store and emit happen under the generation's gate, so nothing can be published after the generation is sealed.

Frames go out through one tokio broadcast channel of 1,024 frames ([`termhost/frames.rs`](../apps/runtime/src/termhost/frames.rs)). Each WebSocket connection filters it through its `ClientSubscription` ([`termhost/flow.rs`](../apps/runtime/src/termhost/flow.rs)):

- A client sends `{"kind":"sub","ids":[…],"flowVersion":1}` with its complete set (replace, not delta; at most 256 ids of 128 bytes). Each newly subscribed id gets one replay frame (the ring, marked `replay`, with `end`), then a truncation notice and an `exit` if that generation already ended.
- Live frames are trimmed against the client's cursor: a frame entirely before it is dropped, an overlapping one is cut, and one that starts after it is a **gap**.
- A gap, a lagged broadcast receiver, or a client `{"kind":"resync","id"}` runs `recover_skipped_output` ([`termhost/replay.rs`](../apps/runtime/src/termhost/replay.rs)): fill from the ring when it still covers the cursor; otherwise send `kind: "resync"`, a cursorless `ESC c` data frame (when the client had shown bytes), and the ring as replay. Bytes and finality always come from one snapshot, so a close and same-id restart between reads cannot pair one generation's bytes with another's exit.
- `exit` and the truncation notice are delivered once per connection per subscription.

**Flow control.** With a subscriber on a session, the reader waits after each chunk until the viewer acknowledges rendering it, for at most 500 ms (`ACK_WAIT_MAX`). Modern acks are `{"kind":"ack","id","end","flowVersion":1,"generation","subscription"}` and are accepted only when `end` advances, does not exceed what was delivered, and the generation and subscription epoch match. The cockpit acks only bytes xterm has finished writing ([`ptyAckLedger.ts`](../apps/ui/src/mc/ptyAckLedger.ts), [`ptyWriteCoalescer.ts`](../apps/ui/src/mc/ptyWriteCoalescer.ts)); synthetic bytes (the reset, loss notices) never earn credit. A session nobody subscribes to is not throttled. When a connection closes, waits for sessions left without subscribers are released.

**Startup queries without a viewer.** ConPTY blocks the child until its cursor-position query is answered. When no viewer is subscribed, the reader answers `ESC[6n` with `ESC[1;1R` and primary device attributes with `ESC[?1;2c` itself ([`pty/queries.rs`](../apps/runtime/src/pty/queries.rs)). With a viewer, xterm answers. A tile whose claim is still in flight holds such replies (at most 16, each for 15 s) and sends them once it owns the session ([`heldTerminalReplies.ts`](../apps/ui/src/mc/heldTerminalReplies.ts)); typing is never held.

### Input and ownership

One viewer per PTY may write and resize ([`pty/input.rs`](../apps/runtime/src/pty/input.rs)). A viewer id is minted per browser document and is never persisted ([`viewerOwnership.ts`](../apps/ui/src/mc/viewerOwnership.ts)), so a reload is a new viewer.

- `POST /pty/claim {id, viewer, version: 1, takeover}`: the first claim on a free seat wins, a repeat by the holder is a no-op, anyone else gets 409 `owner_conflict` unless `takeover` is set. Every change bumps `epoch` and broadcasts a `pty:owner` event.
- Every write and resize carries `viewer` and `viewer_version: 1` (the transport stamps them, [`transport/http.ts`](../apps/ui/src/transport/http.ts)). A write without a viewer is 409 `viewer_required`; an unnegotiated version is 409 `viewer_version_required` or 400 `version_mismatch`. The first identified writer on a free seat becomes its owner.
- Each write is fenced: the lease (viewer, epoch, PTY generation) is re-checked under the writer lock immediately before the bytes go out, so a takeover mid-sequence stops the rest of a multi-write submit, and a write aimed at a restarted PTY is 409 `stale_session_generation`.
- The reserved viewer `pm-automation` may write without owning and never changes ownership. Every local caller shares the daemon token, so this is cooperation, not security.
- An ownership change waits at most 2 s for a write in progress, then answers 409 `write_in_progress`.

The tile ([`TerminalTile.tsx`](../apps/ui/src/mc/TerminalTile.tsx), [`terminal/terminalConnection.ts`](../apps/ui/src/mc/terminal/terminalConnection.ts)) only becomes owner on a confirmed claim. A conflict makes it an observer (read-only, adopts the owner's grid, never pushes a size); any other failure makes it *blocked* with the reason shown. Ownership state is applied in epoch order, so a late snapshot never overwrites a newer one. On `pagehide` and unmount the owner releases its seat (`keepalive` fetch).

**Layout.** Only the owner resizes. Before painting a replay, an attaching tile adopts the PTY's real grid from `GET /pty/size`, so replayed lines are not wrapped at 80 columns. Layout ignores Dockview's ~100 px placeholder during re-parenting (the reflow guard, [`reflowGuard.ts`](../apps/ui/src/mc/reflowGuard.ts)), debounces column changes by 100 ms, and after a size change on an alternate-screen program sends `cols-1` then `cols` to force a full repaint.

### Close and exit

**Explicit close** (`POST /pty/close`, [`pty/close.rs`](../apps/runtime/src/pty/close.rs)): one attempt per id, later callers join it. The teardown thread runs `taskkill /PID <pid> /T /F` (CLIs are launched through shims and leave grandchildren otherwise), then `kill()`, then watches for the exit. One 5 s deadline covers everything; the caller gets an answer by 5.5 s.

| Outcome | Status | Code | What it means |
|---|---|---|---|
| Child gone | 200 | — | Id released, manifest row pruned, generation sealed without an `exit` frame |
| Child still running | 500 | `close_failed` | Session stays tracked and live, id stays taken, a registered seat stays unavailable; retry |
| Deadline passed | 503 | `close_in_progress` | Teardown continues; a retry joins it |
| A registered start for the id is still spawning | 409 | `close_in_progress` | Nothing touched; retry |
| Teardown thread could not start | 503 | `close_unavailable` | Nothing touched |
| Id unknown | 200 | — | Already closed |

The cockpit closes a tile only after a successful close ([`terminalClose.ts`](../apps/ui/src/mc/terminalClose.ts)); a refusal leaves the tile up with "Could not close this terminal… Retry Close when the connection is available." Restart closes first and leaves the original tile in place if that fails.

**Natural exit.** The exit watcher polls the child every 200 ms. After the child exits it tells the reader to stop waiting for acks and gives it 400 ms (`EXIT_DRAIN_GRACE`) to drain; ConPTY often never sends EOF. If the reader finished, the generation ends with an `exit` frame. If not, the Runtime emits `[terminal output truncated]`, then `exit`, and drops anything read later; replays to later viewers repeat the notice. The tile writes `[process exited]`, sends a close, and shows the **Process exited** overlay with **Respawn**.

**Retention.** Up to 16 exited sessions stay queryable for late attach; older ones are evicted. `list_sessions` lists live sessions only.

## Reconnect

| Layer | Behaviour |
|---|---|
| Browser → Bridge socket | One `WsHub` for all tiles ([`transport/http.ts`](../apps/ui/src/transport/http.ts)). Reconnect delay starts at 1 s and doubles to 30 s; it resets only after the socket has stayed open 5 s. Returning to the page (`pageshow`/visibility) reopens at once. Acks queued while closed (at most 500) are dropped on close so they cannot credit a new connection. |
| On reopen | `sub` is sent first, then queued frames. Every tile's ack ledger is reset, and every tile that is not legacy goes *blocked* ("Connection lost — revalidating ownership…") until `GET /pty/owner` confirms its role. |
| Byte cursor | The hub keeps each mounted session's cursor across reconnects and drops live frames that arrive before that session's replay boundary. A new generation id resets the cursor. A gap sends `resync` once; a second gap for the same hole closes the socket to force a full replay. |
| Bridge → Runtime socket | A byte pipe per browser socket. The upgrade must complete within 30 s. |
| Runtime grace | A connection that sends no `sub` within 100 ms is treated as legacy and gets every session's replay; up to 256 live frames are buffered during the grace. |
| Page reload | [Reattachment](../apps/ui/src/mc/reattach.ts) lists live sessions and re-adds matching ones as attached tiles. For task folders, the browser uses the project association stored by [terminalPlaces](../apps/ui/src/mc/terminalPlaces.ts). A different browser may not have it. |
| Runtime restart | The PTYs end. [Manifest recovery](../apps/ui/src/mc/resurrect.ts) starts eligible freeform records using the current CLI default, not necessarily the last model. It skips registered-seat records. The separate Bridge restore service can act on those records. |

**The manifest across a PC restart.** A row is written at spawn and removed at an explicit close of a running tile. A process that ends by itself keeps its row for 60 s (`EXIT_RECORD_GRACE`, [`pty/sessions.rs`](../apps/runtime/src/pty/sessions.rs)), because shutdown kills the CLIs seconds before it kills the Runtime. `close_all_sessions` (shutdown) never rewrites the manifest. A new spawn drops any dead row with the same folder and program.

## Non-obvious features

- **Submit timing** ([`fleet_bus/mod.rs`](../apps/runtime/src/fleet_bus/mod.rs), automation only). `POST /pty/send_submit` on an idle tile writes the text, `ESC`, waits 450 ms, `\r`, waits 600 ms, `\r`; 3 s later it sends one more `\r` if the tile produced no output. A tile that produced output in the last 2 s counts as busy and gets text, 400 ms, one `\r`, with no `ESC`, because `ESC` cancels a running turn.
- **Claude cost picker.** A Claude start with a non-empty `resume` watches the buffer for up to 60 s and answers the "Resuming this conversation will cost … Answer (1-3):" prompt with `1`.
- **Resume flags.** Claude: `latest` → `--continue --fork-session`; an id → `--resume <id> --fork-session`.
- **Codex `-900k` models** are a Meridian suffix: the provider model is passed without it, plus `-c model_context_window=872000`.
- **Hands-off flags are base arguments**: Codex `--dangerously-bypass-approvals-and-sandbox`, Grok `--always-approve --minimal`, Antigravity `--dangerously-skip-permissions`, Muse `--yolo`. Fast is never a base argument; it comes only from the per-CLI switch.
- **OpenCode gets a private home per start folder** (`~/.meridian/opencode-homes/<folder key>`) with a seeded theme; while DEC mode 2031 is on, the tile reports the theme as dark or light.
- **Copy and paste.** Selecting text copies it. `Ctrl+C` copies when there is a selection and interrupts otherwise. `Ctrl+V` lets the browser paste text; an image on the clipboard is sent to the CLI as `Alt+V`. Right-click copies a selection or pastes.
- **Search and export.** `Ctrl+Shift+F` opens the tile's search bar; the scan runs in chunks between frames and restarts when output or the grid changes. **Export** downloads the scrollback as `terminal-<id>-L<from>-<to>.txt`.
- **Current launch choices.** [The roster](../apps/ui/src/mc/launchRoster.ts) retains known account data across failed reads, distinguishes a successful empty result and notifies subscribers. A live tile title can update after account discovery without replacing the process.
- **Restart vs. recovery.** [Restart](../apps/ui/src/mc/restartTile.ts) normally preserves an explicit freeform model and effort; a missing model can fall back to current policy. Some legacy pinned Claude sessions have separate resume handling. Neither a manifest nor a tile title is a transcript backup.

## Registered-seat compatibility

The cockpit creates freeform terminals. It can reattach live registered sessions, but there is no worker roster, seat creation, eligibility, attention or per-seat changes panel. Do not present the following as buttons in the application.

| Path | Where | State |
|---|---|---|
| Registered-seat admission: seat claims, `registered_seat` intent, `reused` starts, `seat_start_in_progress`/`seat_closing`/`seat_legacy_conflict`, the read-only registry reader | [`pty/spawn.rs`](../apps/runtime/src/pty/spawn.rs), [`pty/types.rs`](../apps/runtime/src/pty/types.rs), [`projects/mod.rs`](../apps/runtime/src/projects/mod.rs) | Registered starts from compatible API callers |
| Legacy starts at a registered folder refused (409) | [`fleet_bus/pty_routes.rs`](../apps/runtime/src/fleet_bus/pty_routes.rs) | Every legacy `/pty/start` reads `projects.json` |
| Live session adoption | [TerminalStage](../apps/ui/src/mc/TerminalStage.tsx) | For an existing session, not a worker launch control |
| Registry setup, retirement, eligibility and reviewer role | [Registry writer](../apps/bridge/src/registry-writer.ts) | Compatibility API, independent of the task reviewer ladder |
| PM automation: `pm-automation` writes, `/pty/send_submit`, `/pty/read_tail`, `/pty/list_tiles` | `scripts/pm/` | Script callers only |
| Bridge closes a seat's tiles before deleting it | [`seat-activity.ts`](../apps/bridge/src/seat-activity.ts) | Worker removal only |
| Boot restore of registered seats from `/fleet/manifest` | [`seat-restore.ts`](../apps/bridge/src/seat-restore.ts) | Registered rows only |

The `copilot` adapter is a stub and is not offered by the launcher. Runtime-only routes such as `/daemon/shutdown` are not exposed by the usual Bridge proxy prefixes.

## Operational limits

| Limit | Value | Source |
|---|---|---|
| Replay ring per session | 256 KiB (`262_144` bytes) | [`pty/reader.rs`](../apps/runtime/src/pty/reader.rs) |
| xterm scrollback | 2,000 lines | [`mountTerminalTile.ts`](../apps/ui/src/mc/terminal/mountTerminalTile.ts) |
| Read chunk | 64 KiB | `read_pty_output` |
| Ack wait per chunk | 500 ms, so a stalled viewer caps one session near 128 KiB/s | `ACK_WAIT_MAX` |
| Broadcast channel | 1,024 frames, lag triggers resync | `WebSocketSink::new` |
| Subscription | 256 ids, 128-byte ids and control fields | [`admission.rs`](../apps/runtime/src/termhost/admission.rs) |
| HTTP | 64 in flight, 1 MiB body | `admission.rs` |
| Bridge `/pty/start` body | 256 KiB | `MAX_PTY_START_BODY_BYTES` |
| Bridge → Runtime proxy | 10 s; folder picker 10 min (Runtime gives up at 180 s) | [`termhost-proxy.ts`](../apps/bridge/src/termhost-proxy.ts) |
| Close | 5 s budget + 0.5 s grace; 300 ms confirm after every kill failed | [`pty/types.rs`](../apps/runtime/src/pty/types.rs) |
| Exit drain | 400 ms | `EXIT_DRAIN_GRACE` |
| Exited sessions kept | 16 | `MAX_RETAINED_EXITED_SESSIONS` |
| Manifest row after a natural exit | 60 s | `EXIT_RECORD_GRACE` |
| Concurrent registered start wait | 2 s, then 409 `seat_start_in_progress` | `SEAT_PENDING_WAIT` |
| Ownership change behind a write | 2 s, then 409 `write_in_progress` | `OWNERSHIP_CHANGE_LOCK_TIMEOUT` |
| Claude kickoff in argv | 25,000 characters | `spawn_session` |
| Held terminal replies | 16, 15 s each | [`heldTerminalReplies.ts`](../apps/ui/src/mc/heldTerminalReplies.ts) |
| Remembered task places | 200 folders per browser | [`terminalPlaces.ts`](../apps/ui/src/mc/terminalPlaces.ts) |
| Cockpit reconnect | 1 s → 30 s, reset after 5 s open | `WsHub` |

`GET /tiles/read?render=screen` replays the whole ring through a vt100 parser with 10,000 lines of history and walks the scrollback row by row. This is an on-demand diagnostic, not the normal browser rendering path.

## Tests

`pnpm gate` runs `cargo test -- --test-threads=1` and `cargo clippy --all-targets -- -D warnings` only when `apps/runtime` differs from `origin/main` ([`scripts/gate.mjs`](../scripts/gate.mjs)). Tests run one at a time because several redirect `LOCALAPPDATA`; under `cargo test` the manifest goes to a temp folder and the 60 s exit grace is zero.

| Area | Source |
|---|---|
| Subscriptions, replay, gaps, resync, acks, truncation, body limits, health, single instance | [`termhost/tests.rs`](../apps/runtime/src/termhost/tests.rs) |
| Routes, auth, ownership over HTTP, submit fencing, start intent and seat admission | [`fleet_bus/tests.rs`](../apps/runtime/src/fleet_bus/tests.rs) |
| Spawn, argv, env policy, reservations, factory faults | [`pty/tests/spawn.rs`](../apps/runtime/src/pty/tests/spawn.rs) |
| Close outcomes, retries, manifest pruning | [`pty/tests/close.rs`](../apps/runtime/src/pty/tests/close.rs) |
| Reader, drain, sealing | [`pty/tests/reader.rs`](../apps/runtime/src/pty/tests/reader.rs) |
| Ownership and fenced input | [`pty/tests/input.rs`](../apps/runtime/src/pty/tests/input.rs) |
| Registry reader | [`projects/tests.rs`](../apps/runtime/src/projects/tests.rs) |
| Harness adapters, queries, history and launcher | Tests alongside the corresponding Rust modules |

Not covered by a Rust test: the `serve_ws` loop itself (its grace, legacy and `sub` branches are tested through helper functions and one copied condition), `run_blocking`, and the real `taskkill` path. [`apps/runtime/tests/smoke.py`](../apps/runtime/tests/smoke.py) predates bearer auth and the removed registry routes and does not pass against this Runtime; the gate does not run it.

Cockpit coverage lives beside the code: `TerminalTile.*.test.tsx`, `TerminalStage.*.test.tsx`, `viewerOwnership*.test.ts`, `ptyAckLedger.test.ts`, `transport/http.test.ts` (the `WsHub`), and `transport/routeContract.test.ts`, which checks every cockpit route against the Runtime's dispatcher and the Bridge's own route table.

**None of the Runtime changes are live until the Runtime is rebuilt and swapped**, and a swap closes every open terminal.
