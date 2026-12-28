# Terminals: architecture, lifecycle and limits

A tile is a browser view of a host process. A panel, a pseudoterminal (PTY), its input owner and its manifest record can have different lifetimes.

## The three processes

| Process | Owns | Listens |
|---|---|---|
| Runtime ([`termhost/mod.rs`](../apps/runtime/src/termhost/mod.rs)) | PTYs (ConPTY through `portable-pty`), the replay buffer, one input owner per PTY, flow control, the session manifest, CLI launch arguments | HTTP `127.0.0.1:8750` ([`http.rs`](../apps/runtime/src/termhost/http.rs), hyper), WebSocket `127.0.0.1:8850` (tokio-tungstenite). Loopback only. |
| Bridge | The only door the browser uses: serves the UI, checks the browser's token and origin, adds the Runtime token, rewrites `POST /pty/start` | HTTP 8740, WebSocket `/termhost-ws` |
| Cockpit | xterm.js tiles in Dockview floating groups, one shared WebSocket for all tiles | — |

The browser never talks to 8750 or 8850. The Bridge forwards the prefixes in `TERMHOST_PROXY_PREFIXES` ([`routes-table.ts`](../apps/bridge/src/routes-table.ts)) through [`termhost-proxy.ts`](../apps/bridge/src/termhost-proxy.ts) and pipes `/termhost-ws` through [`termhost-ws.ts`](../apps/bridge/src/termhost-ws.ts). Paths the Bridge serves itself under those prefixes are refused by the proxy (`TERMHOST_PROXY_DENIED_PATHS`). A Runtime route outside those prefixes is not reachable from the page: it is answered with the page itself. The [route contract test](../apps/ui/src/transport/routeContract.test.ts) therefore fails when the page names an address the Bridge neither serves nor forwards.

### Admission, checked once at the door

Runtime HTTP ([`termhost/http.rs`](../apps/runtime/src/termhost/http.rs), [`fleet_bus/auth.rs`](../apps/runtime/src/fleet_bus/auth.rs)), in this order:

1. `OPTIONS` answers 204 with CORS headers for `http://localhost:8740`, `http://127.0.0.1:8740` and the Runtime's own port.
2. `Host` must name loopback (`localhost`, `127.0.0.1`, `::1`), or 403. This is the DNS-rebinding guard.
3. `POST`/`PUT`/`PATCH`/`DELETE` must carry a non-empty `X-Meridian-Client` header, or 403. A plain cross-site form cannot set it.
4. Every route except `GET /health` needs `Authorization: Bearer *** token>`. Loopback is not a credential.
5. The body is read up to 1 MiB (`ROUTE_MAX_BODY_BYTES`): over is 413, unreadable or non-UTF-8 is 400. Never truncated.
6. Only then does the request take one of 64 slots (`MAX_IN_FLIGHT_REQUESTS`), held while its route runs; the 65th gets 503 with `Retry-After: 1`.

Any process on the computer can connect here without the token, and this process owns every terminal. So a request's declared length allocates nothing, no wait on a client holds a slot or the accept loop, and every such wait ends: 30 seconds for headers, 60 for an admitted body. `/health` never reads a body. The library this replaced allocated the declared length of any body it had not read, which let one request without a token end the Runtime.

Runtime WebSocket: an `Origin`, when present, must be one of the allowed origins (403 otherwise); the daemon token comes as `?token=` or a bearer header (401 otherwise). The Bridge presents its own origin as `http://127.0.0.1:8750` and the daemon token in the query.

The daemon token is `daemon-token` (64 hex characters) in the roaming app-data folder `com.smelterlabs.meridian`, created on first start and shared with the Bridge. The lock file, discovery file (`fleet-bus.json`), self-log (`termhost.log`, only when standard error is not already redirected) and `sessions-manifest.json` live in the local app-data folder of the same name.

### Startup and single instance

`run_blocking` ([`termhost/mod.rs`](../apps/runtime/src/termhost/mod.rs)) marks its standard handles non-inheritable before anything else, so a desktop app it launches cannot hold the log open after the Runtime exits. Both ports are fixed; a busy port is a start failure, not a fallback.

Only one Runtime runs, and a start decides that in this order:

1. **The lock file.** When it names a process other than this one that is running and whose program file is `meridian-runtime.exe`, the start is refused at once, whether or not that Runtime answers. The process is asked of the system directly (`running_process_image` in [`termhost/health.rs`](../apps/runtime/src/termhost/health.rs)): an exited process does not count, and neither does a live one that is another program, because a process ID is reused. A missing, empty or unreadable lock file names nobody.
2. **Binding the ports.** Only one process can hold them, so this is what finally keeps two Runtimes apart. The lock and discovery files are written only after both binds succeed, and nothing deletes them, so every start after the first finds the files of the Runtime before it.
3. **Naming the holder, only after a bind has failed.** The address in the discovery file is asked for `/health` (one-second timeouts). If a `meridian-runtime` answers, the start ends with "a healthy meridian-runtime instance is already running"; otherwise with the bind error.

The order is the rule: nothing that can wait runs before the binds. A restart always finds the files of a Runtime that is gone, and asking a dead address for its health costs the whole connect timeout, as starting `tasklist` to look up one process cost about two seconds. Done first, those two checks held every restart's terminals back for three seconds to learn what the bind reports in microseconds.

`GET /health` reports `buildSha`, `buildDate` and `dirty` from `MERIDIAN_BUILD_*` at build time ([`build.rs`](../apps/runtime/build.rs), [`termhost/health.rs`](../apps/runtime/src/termhost/health.rs)); an unstamped build says `"unstamped"`.

## One session, end to end

### Open

1. **+ New terminal** opens [`NewTerminalDialog.tsx`](../apps/ui/src/mc/NewTerminalDialog.tsx). `MissionControl.handleNewTerminal` remembers a task copy's project and title in `localStorage` ([`terminalPlaces.ts`](../apps/ui/src/mc/terminalPlaces.ts)) and calls `TerminalStage.addTerminal`.
2. `addTerminal` ([`TerminalStage.tsx`](../apps/ui/src/mc/TerminalStage.tsx)) mints the session id (a UUID) in the browser, refuses a second panel for an id already on stage (it focuses the existing one), and adds a floating Dockview panel. The New terminal route sets `terminalKind: "freeform"`.
3. [`mountTerminalTile.ts`](../apps/ui/src/mc/terminal/mountTerminalTile.ts) creates xterm (2,000 lines of scrollback, WebGL when available), subscribes `pty:data:<id>` and `pty:exit:<id>` **before** starting, waits up to 150 ms for a first layout to learn the grid, then calls `pty_start` with a grid: the one a layout pushed, else the one it measures from its own frame at that moment (`measureGrid` in [`terminalLayout.ts`](../apps/ui/src/mc/terminal/terminalLayout.ts)), else the last grid any tile computed, else 80×24. It resizes its xterm to that grid before the request leaves. Reason: a read-only tile is never laid out, so no layout arrives before the tile owns its terminal, and the first terminal of a page used to start at 80×24 and be resized after its program had drawn; and output can reach the tile before it owns the terminal and adopts the size, so wide output would wrap in a narrow xterm.
4. The Bridge ([`features/terminal-launch.ts`](../apps/bridge/src/features/terminal-launch.ts)) refuses with 503 `cli_update_in_progress` while a CLI update runs, injects the account home for Claude and Codex ([`pty-start.ts`](../apps/bridge/src/pty-start.ts)), writes OpenCode's provider file into its private home ([`opencode-terminal-config.ts`](../apps/bridge/src/opencode-terminal-config.ts)), and forwards.
5. The Runtime ([`fleet_bus/pty_routes.rs`](../apps/runtime/src/fleet_bus/pty_routes.rs) → [`pty/spawn.rs`](../apps/runtime/src/pty/spawn.rs)) reserves the id, builds the argv through the harness adapter ([`harness/`](../apps/runtime/src/harness)), filters the environment, spawns the child, commits the session, writes its manifest row, starts a reader thread and an exit watcher, and makes the requesting viewer the owner. Two terminals may share a folder.

**Launch arguments** come from one function, `spawn_command`: base program, Fast-lane args, model, effort, permission, resume, then id-dependent args (Claude and Grok get `--session-id <tile id>`). A Claude kickoff up to 25,000 characters is appended to argv; a longer one is logged and dropped, and the caller must deliver it.

**Environment**: every adapter first prepares the merged environment (`prepare_env`: Claude's parent-session markers removed, OpenCode's per-folder home and generated configuration set). Then, unless the start request says `pass_api_keys`, keys are removed: request env keys whose names look like API keys (`API_KEY`, `_TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, …) are refused for every program, Claude keeps `CLAUDE_CODE_OAUTH_TOKEN`, and each adapter strips its own keys (`strip_api_keys`). A plain shell or a literal program strips nothing either way. With `pass_api_keys` nothing is refused or stripped. `TERM=xterm-256color`, `COLORTERM=truecolor`, and `NO_COLOR` removed.

### Stream

The reader ([`pty/reader.rs`](../apps/runtime/src/pty/reader.rs)) reads up to 64 KiB, appends it to a 256 KiB ring (`push_capped`), advances the byte cursor `end`, and broadcasts a `data` frame stamped with `end` and the session's generation. Store and emit happen under the generation's gate, so nothing can be published after the generation is sealed.

Frames go out through one tokio broadcast channel of 1,024 frames ([`termhost/frames.rs`](../apps/runtime/src/termhost/frames.rs)). Each WebSocket connection filters it through its `ClientSubscription` ([`termhost/flow.rs`](../apps/runtime/src/termhost/flow.rs)):

- A client sends `{"kind":"sub","ids":[…],"flowVersion":1}` with its complete set (replace, not delta; at most 256 ids of 128 bytes). Each newly subscribed id gets one replay frame (the ring, marked `replay`, with `end`), then a truncation notice and an `exit` if that generation already ended.
- Live frames are trimmed against the client's cursor: a frame entirely before it is dropped, an overlapping one is cut, and one that starts after it is a **gap**.
- A gap, a lagged broadcast receiver, or a client `{"kind":"resync","id"}` runs `recover_skipped_output` ([`termhost/replay.rs`](../apps/runtime/src/termhost/replay.rs)): fill from the ring when it still covers the cursor; otherwise send `kind: "resync"`, a cursorless `ESC c` data frame (when the client had shown bytes), and the ring as replay. Bytes and finality always come from one snapshot, so a close and same-id restart between reads cannot pair one generation's bytes with another's exit.
- `exit` and the truncation notice are delivered once per connection per subscription.
- Live output is joined before it is sent (`live_frames`, `join_neighbours` in [`termhost/replay.rs`](../apps/runtime/src/termhost/replay.rs)). A program that prints line by line is read a line at a time; sent as read, 1 MB of such output is about 10,000 messages and three times the bytes on the wire. So a connection takes what is waiting in its queue (at most 256 frames) and, while a terminal keeps printing, holds it for 4 ms (`LIVE_HOLD`) or until 16 KiB is waiting. Output after a quiet 32 ms (`LIVE_QUIET`) is sent at once, so a key echo is not delayed; an `exit`, an event, a replay or a notice is never held. Frames of one terminal whose byte ranges touch become one message of at most 64 KiB, also across another terminal's frames in between. Joining keeps each terminal's order and never crosses a generation, an `exit`, an event, a replay frame or a cursorless notice. Held frames are always sent before anything that replays from the ring (a new `sub`, a client `resync`, recovery after a lagged queue): a frame of an older generation ordered after a newer generation's replay would be taken for a restart and move the session back. Output the connection is not subscribed to is neither sent nor counted as the connection being busy (`live_step`).
- The socket has `TCP_NODELAY` set. Frames and the acks that pace them are small and frequent; with Nagle's algorithm a windowed stream stalls on each one.

**Flow control.** With a subscriber on a session, output is paced by a sliding window. The reader keeps reading until the viewer's acknowledged cursor is more than 64 KiB (`ACK_WINDOW_BYTES`) or 768 chunks (`ACK_WINDOW_FRAMES`) behind what was read, then waits for an ack, for at most 500 ms (`ACK_WAIT_MAX`). Any ack that moves the cursor wakes the reader, which goes on once the cursor is back inside the window. With a subscriber, a read is no larger than the room left in the window, and never smaller than 16 KiB. The rules and their reasons:

- *A window, not one chunk at a time.* Waiting for an ack after every chunk tied a program's output to the viewer's screen refresh: the cockpit writes to xterm once per animation frame, or on a 250 ms timer in a hidden tab, so a program printing a lot ran about ten times slower with a tile open than with none, and far slower in a hidden tab.
- *The window is the cockpit's 64 KiB write batch* (`DEFAULT_MAX_BATCH_BYTES` in [`ptyWriteCoalescer.ts`](../apps/ui/src/mc/ptyWriteCoalescer.ts)). The reader stops only when more than 64 KiB is unacknowledged, and a viewer holding 64 KiB writes it at once without waiting for a frame or a timer, so a hidden tab keeps acking. A smaller window would put a hidden tab back on its timer; change the two together.
- *The window is no larger than that.* Everything in the window is already on its way to the viewer. On a link slower than the output, a key typed into another terminal on the same socket is echoed behind it, so the window is the bound on that delay (about 110 KiB on the wire: measured near 0.12 s at 5 Mbit/s and 0.7 s at 1 Mbit/s, while the other terminal keeps printing). Sizing reads to the room left keeps one large read from doubling it.
- *The window plus one read stays inside the 256 KiB ring* (a compile-time assertion in [`pty/types.rs`](../apps/runtime/src/pty/types.rs)). A viewer that fell behind, or whose queue lagged, is then always filled from the ring with no reset and no lost bytes.
- *The chunk bound keeps one terminal inside the 1,024-frame broadcast queue* when its reads are tiny. Several terminals printing line by line into one stalled connection can still overrun the queue; that connection is then filled from the ring, which the byte bound keeps lossless.
- *Backpressure is unchanged at the edge of the window.* A viewer that stops acking stalls the program after about one window; from then on the reader takes one 16 KiB read per `ACK_WAIT_MAX`, and the ring rolls instead of memory growing.
- *A viewer that has stopped is not waited for; a viewer that is slow is.* A viewer whose acknowledged cursor has not moved at all through twenty whole waits in a row (`ACK_STALL_WAITS`, 10 s) has stopped: a frozen background page, or a phone or laptop asleep that still holds its connection. The reader stops waiting for it (`AckStall` in [`pty/reader.rs`](../apps/runtime/src/pty/reader.rs)) and the program runs as it does with no viewer. Nobody is looking at that page, and waiting held the program itself to about 32 KiB/s for as long as the connection lasted: 5 MB of output took minutes in place of a quarter of a second. The first ack that moves the cursor ends the stall, and the window applies again. What a stalled viewer missed is not queued for it: it is filled from the ring (the last 256 KiB), so it comes back to a current screen without the scrollback printed while it was away. In Chrome a page frozen with output waiting has its socket closed as it wakes, with or without this rule; the page reconnects a second later and is filled from the ring by the ordinary reconnect.
- *The rule is any progress, not a speed, and ten seconds is set by the slowest living viewer.* Any ack that moves the cursor, however little, starts the count again, so a viewer is let go only after ten seconds in which none reached the reader. What decides the count is the longest a living viewer goes between two acks. A hidden tab acks from a socket message and one unchained timer, which a browser delays by about a second and does not push out to once a minute: measured in Chrome after five and a half minutes hidden, with a chain of twelve timers taking over 45 s, the page still acked every 0.56 s on output arriving in small pieces, 0.8 s at the longest, and 1.2 s was the longest in any hidden run. On a slow link an ack waits for a whole frame to arrive: 0.6 s at the longest at 0.35 Mbit/s and 2.8 s at 0.25 Mbit/s over a minute of output. With a count of four (2 s) those margins were too thin. The price is that a viewer which stops costs the program ten seconds once.
- *Below about 0.35 Mbit/s a living viewer can still be let go, and loses nothing it would have kept.* One 16 KiB read per `ACK_WAIT_MAX` is 43 KB/s on the wire, more than such a link carries, so output piles up ahead of the viewer with or without this rule. The connection's task is then held in its write and reads the viewer's acks only when the write ends, later each time (at 0.1 Mbit/s: 1.7 s, 8.4 s, then over 10 s), so after about half a minute of continuous output the reader sees ten silent seconds and lets the viewer go. Measured at 0.1 Mbit/s with 2 MB: the program finished in 26 s in place of 65 s, and the viewer received the same bytes at the same moment as before (229 s), with no gap and no resync. Output larger than the broadcast queue (1,024 frames) reaches such a viewer through a resync from the ring, sooner than it did before. Closing this would mean reading acks while a write is held, which changes pacing for every viewer on a slow link; it is not part of this rule.
- *Reads stay at 16 KiB while a viewer is stalled*, because the session still has a subscriber. The broadcast queue, which keeps a frame until every connection has taken it, therefore holds at most 1,024 × 16 KiB of output for it (about 22 MB as base64), however much is printed and however many viewers are stalled: 1 GB through a terminal peaked at 32 MB with one frozen viewer and 37 MB with twenty, against 12 MB with a live one.

To measure it: [`scripts/bench-frozen-viewer.mjs`](../scripts/bench-frozen-viewer.mjs) runs a program under each kind of viewer against a measurement build of the Runtime on other ports. The reader's ack wait takes its clock and its wake-up through `AckWait`, so the tests of this rule step time by hand and do not depend on how busy the machine is.

Modern acks are `{"kind":"ack","id","end","flowVersion":1,"generation","subscription"}` and are accepted only when `end` advances, does not exceed what was delivered, and the generation and subscription epoch match. The cockpit acks only bytes xterm has finished writing ([`ptyAckLedger.ts`](../apps/ui/src/mc/ptyAckLedger.ts), [`ptyWriteCoalescer.ts`](../apps/ui/src/mc/ptyWriteCoalescer.ts)); synthetic bytes (the reset, loss notices) never earn credit. A session nobody subscribes to is not throttled. When a connection closes, waits for sessions left without subscribers are released.

**The console's opening question.** ConPTY writes a cursor-position query (`ESC[6n`) as the first bytes of every session, whatever the program, and starts nothing until it is answered; there is no timeout. The rules ([`pty/queries.rs`](../apps/runtime/src/pty/queries.rs)):

- *The tile says where its cursor is, and the Runtime answers with that.* The tile sends `cursor_row` and `cursor_col` (1-based, as xterm would report them) with `pty_start` ([`mountTerminalTile.ts`](../apps/ui/src/mc/terminal/mountTerminalTile.ts)). The Runtime then answers the opening query itself with `ESC[<row>;<col>R`, the answer that terminal would give, the moment it reads it (`OpeningCursorQuery`, wrapped around the session's output in [`pty/spawn.rs`](../apps/runtime/src/pty/spawn.rs)). Reason: the tile's own answer has to travel Runtime → Bridge → page → xterm → `pty_write` → Bridge → Runtime, through a page that is still mounting the tile and confirming its claim. On a link with 25 ms of delay, or a page slowed six times, that answer was often lost and the tile stayed blank until Restart.
- *The answered query is removed from the output.* It is not stored in the replay ring, not sent to viewers and not counted in the byte cursor that viewers acknowledge. Reason: a live or reloaded viewer that saw it would answer it a second time, into a program that is already running.
- *The position is read after any text written ahead of the program.* A Restart under another account writes a notice line into the new terminal first. The start waits for xterm to finish parsing such a write, then reads the cursor, so the position sent is the row below the notice. Reason: the console draws the program's first output from the position it is told, so "row 1" under existing text would draw over that text. Nothing is written on the session between the start and the query, so the position cannot be stale.
- *The older path is the fallback, unchanged.* A start without a position (an older page, another caller, a seeded tile, a screen that has scrolled or is the alternate one), a position outside the starting grid, a first read that does not begin with the whole query, and a reply that cannot be written all leave the query in the stream: the viewer's xterm answers it, or, when no viewer is subscribed, the reader answers `ESC[6n` with `ESC[1;1R` and primary device attributes with `ESC[?1;2c` itself.
- *Every other query is the viewer's.* Later cursor requests, device attributes, mode, colour, keyboard-protocol and version queries reach the viewer byte for byte and xterm answers them.

A tile whose claim is still in flight holds its terminal's replies (at most 16, each for 15 s) and sends them once it owns the session ([`heldTerminalReplies.ts`](../apps/ui/src/mc/heldTerminalReplies.ts)); typing is never held. The store belongs to one mounted terminal and is emptied when that terminal is torn down, and a claim that confirms after the tear-down sends nothing, so an answer is never delivered to another program than the one that asked. Verify with the opening-query tests in [`pty/tests/reader.rs`](../apps/runtime/src/pty/tests/reader.rs) (one of them starts a real console program with a viewer that never answers) and the fresh-tile cases in [`TerminalTile.ownership.test.tsx`](../apps/ui/src/mc/TerminalTile.ownership.test.tsx).

### Input and ownership

One viewer per PTY may write and resize ([`pty/input.rs`](../apps/runtime/src/pty/input.rs)). A viewer id is minted per browser document and is never persisted ([`viewerOwnership.ts`](../apps/ui/src/mc/viewerOwnership.ts)), so a reload is a new viewer.

- `POST /pty/claim {id, viewer, version: 1, takeover}`: the first claim on an unowned terminal wins, a repeat by the holder is a no-op, anyone else gets 409 `owner_conflict` unless `takeover` is set. Every change bumps `epoch` and broadcasts a `pty:owner` event.
- Every write and resize carries `viewer` and `viewer_version: 1` (the transport stamps them, [`transport/http.ts`](../apps/ui/src/transport/http.ts)). A write without a viewer is 409 `viewer_required`; an unnegotiated version is 409 `viewer_version_required` or 400 `version_mismatch`. The first identified writer on an unowned terminal becomes its owner.
- Each write is fenced: the lease (viewer, epoch, PTY generation) is re-checked under the writer lock immediately before the bytes go out, so a write aimed at a restarted PTY is 409 `stale_session_generation`.
- An ownership change waits at most 2 s for a write in progress, then answers 409 `write_in_progress`.

The tile ([`TerminalTile.tsx`](../apps/ui/src/mc/TerminalTile.tsx), [`terminal/terminalConnection.ts`](../apps/ui/src/mc/terminal/terminalConnection.ts)) only becomes owner on a confirmed claim. A conflict makes it an observer (read-only, adopts the owner's grid, never pushes a size); any other failure makes it *blocked* with the reason shown. One failure is expected and is not shown: a new tile claims its terminal at mount, before `pty_start` has created it, and the Runtime answers 404 `no_such_session`. The tile ignores that answer to any claim it sent before its own `pty_start` was answered, whenever the answer arrives, and stays read-only without a banner; the claim it makes when the start returns decides. Reason: *blocked* switches off xterm's input, and xterm then discards its own answers to the program's first questions before they can be held. If the start fails the tile claims once more, so the reason is shown as before. Ownership state is applied in epoch order, so a late snapshot never overwrites a newer one. On `pagehide` and unmount the owner releases its terminal (`keepalive` fetch).

**Layout.** Only the owner resizes. Before painting a replay, an attaching tile adopts the PTY's real grid from `GET /pty/size`, so replayed lines are not wrapped at 80 columns. Layout ignores Dockview's ~100 px placeholder during re-parenting (the reflow guard, [`reflowGuard.ts`](../apps/ui/src/mc/reflowGuard.ts)), debounces column changes by 100 ms, and after a size change on an alternate-screen program sends `cols-1` then `cols` to force a full repaint.

### Close and exit

**Explicit close** (`POST /pty/close`, [`pty/close.rs`](../apps/runtime/src/pty/close.rs)): one attempt per id, later callers join it. The teardown thread ends the process tree (CLIs are launched through shims and leave grandchildren otherwise), then `kill()`, then watches for the exit. One 5 s deadline covers everything; the caller gets an answer by 5.5 s.

*What a close ends, and how.* The tree is the terminal's root process and every process whose chain of parents leads to it: what `taskkill /PID <pid> /T /F` ends. A program that detached itself and whose launcher has exited (an editor, a build daemon) is not in that chain and keeps running. On Windows each terminal's root process is put in a job object when it starts ([`pty/job.rs`](../apps/runtime/src/pty/job.rs)), and a close ends the tree with native calls:

1. List the job's processes and keep open handles to those whose parent chain reaches the root. Check creation times so an older process cannot be mistaken for a child of a newer process with a reused id.
2. Check one system process snapshot for the rest of the tree, including descendants started before job attachment or with `CREATE_BREAKAWAY_FROM_JOB`. If access is denied, hand the intact tree to `taskkill` so it can still reach children through the refused process.
3. End children before parents, stopping on a termination failure while the ancestors are still available for fallback. Check the job again for processes started during teardown, then confirm the root process handle signals within the close deadline.

The job is only the fast list of candidates. It is never ended as a whole (`TerminateJobObject`), because that would also end the detached program, and closing its handle ends nobody. `taskkill` still runs, with the same deadline, when a terminal has no job (Windows refused to create or attach one) or when a step above reports a failure (a process that could not be opened or ended, an unreadable list). The native path avoids starting `taskkill.exe`. Its main cost is the system process snapshot. A Runtime that itself runs inside a job gives each terminal a nested job. `cargo test --release close_bench -- --ignored --nocapture --test-threads=1` in `apps/runtime` times both paths.

| Outcome | Status | Code | What it means |
|---|---|---|---|
| Child gone | 200 | — | Id released, manifest row pruned, generation sealed without an `exit` frame |
| Child still running | 500 | `close_failed` | Session stays tracked and live, id stays taken; retry |
| Deadline passed | 503 | `close_in_progress` | Teardown continues; a retry joins it |
| Teardown thread could not start | 503 | `close_unavailable` | Nothing touched |
| Id unknown | 200 | — | Already closed |

The cockpit closes a tile only after a successful close ([`terminalClose.ts`](../apps/ui/src/mc/terminalClose.ts)); a refusal leaves the tile up with "Could not close this terminal… Retry Close when the connection is available." Restart closes first and leaves the original tile in place if that fails.

**Natural exit.** The exit watcher waits on the child's process, so it wakes when the child ends ([`pty/exit.rs`](../apps/runtime/src/pty/exit.rs)); a child it cannot wait on is looked at every 200 ms (`EXIT_POLL`). It then tells the reader to stop waiting for acks and closes the session's pseudoconsole. Closing is what ends the output: a pseudoconsole sends EOF only when it is closed, and it hands over what it still holds first, so the reader drains the rest and the generation ends with an `exit` frame. Waiting out a timer instead cost every exit 400 ms and ended it with a notice that output was cut when none was.

Closing a console ends every program attached to it, whoever started it, so one question decides the exit: does a program other than the child still use the console? `ExitSignal::occupancy` is the only place that answers it, the console is closed only on the answer "free", and "in use" and "unknown" both leave it open (checked every 20 ms). There are two ways to answer, and a session uses one.

The exit watcher uses the console-host check for terminals with breakaway enabled. A job can include a program on another console or miss a breakaway program whose launcher has exited. Neither case can be distinguished by counting active processes.

- **A job object supplied to the watcher** (`ExitSignal::with_job`; available for jobs with guaranteed membership only). Windows counts the processes running in a job (`QueryInformationJobObject`, documented), and a process is in its creator's job from the moment it is created. Free is: nothing running in the job, and no running process that the child created (one started in the moment before the job was attached is outside it). No process is asked for its console host on this path. A job that cannot be asked is "unknown".
- **Otherwise, the console host each process reports.** `NtQueryInformationProcess` with information class 49 answers with the id of the console host a process is attached to. Microsoft documents that function as one that may change or go away, and does not document this class: its driver-kit headers only name it (`ProcessConsoleHostProcess` in the Windows 7 kit; value 49 is `ProcessOwnerInformation` in the current kit's metadata). So the answer is believed only in the exact shapes that were observed, and everything else is "unknown": the call failing for the child or for any running process, an answer of another shape, a host that is the Runtime itself, that changes between two answers, or that is not a `conhost.exe` or `OpenConsole.exe` the Runtime started. Only an answer the child gave while it ran is used, so it is asked every 5 ms for its first two seconds and on every poll tick after that; a child that ends before it was ever seen attached (one that fails within a few milliseconds of starting) is "unknown". A process is "in use" when it reports the session's host. A process still starting reports the process that created it until it connects (tens of milliseconds), so one created in the last three seconds that still does counts too, when the child created it or when whatever created it is no longer running. That rule can count an unrelated program that happens to be starting, which costs that exit the old path and nothing else. The process table is read row by row while processes come and go, so "free" must be seen twice, 20 ms apart. This way also finds a program whose launcher has already ended, which the chain of parents does not, and a program with a window or a console of its own does not hold the console.

"Unknown" is never treated as free, so a Windows on which the call fails, is missing or answers differently gets the exit it had before: the console left open and the drain bound waited ([tests](../apps/runtime/src/pty/tests/exit.rs)). While it is in use it stays open and the reader has 400 ms (`EXIT_DRAIN_GRACE`) to drain, as it also has after a close. If the reader has not finished by then, the Runtime emits `[terminal output truncated]`, then `exit`, and drops anything read later; replays to later viewers repeat the notice. So a program that outlives its shell gets the same 400 ms and the same notice as before, and is ended when the tile closes the session. The close runs on its own thread, so a console whose close does not return cannot hold up the exit. An ended session keeps its last size, and resizing it does nothing. The tile writes `[process exited]`, sends a close, and shows the **Process exited** overlay with **Respawn**.

**Retention.** Up to 16 exited sessions stay queryable for late attach; older ones are evicted. `list_sessions` lists live sessions only.

## Shell programs

The dialog renders at the document level so a narrow terminal rail cannot clip the program name. The project settings validator and the CLI update check share the picker's shell IDs. This lets the update check count active sessions while a plain shell is open and still refuse an unknown program.

**New Terminal → Shell** uses the project's [terminal shell](../shared/terminal-shells.json), defaulting to Command Prompt. These are fixed IDs. The [Runtime allowlist](../apps/runtime/src/harness/cmd.rs) maps them to executable names without CLI arguments. Runtime resolves the executable from absolute directories on its own PATH before applying request environment changes. An arbitrary command, path or executable name is refused. Missing programs leave an explanation in the tile so the user can install the program or change the preference.

| ID | Program |
|---|---|
| `cmd` | Command Prompt (`cmd.exe`) |
| `powershell` | Windows PowerShell (`powershell.exe`) |
| `pwsh` | PowerShell 7 (`pwsh.exe`) |
| `bash` | `bash.exe`, preferring standalone Bash and Git for Windows over Windows' legacy WSL launcher |
| `wsl` | `wsl.exe`, which needs an installed Linux distribution |

The [dialog tests](../apps/ui/src/mc/NewTerminalDialog.test.tsx) and [Runtime route tests](../apps/runtime/src/pty/tests/spawn.rs) use the same picker catalog. On a Windows host with the shells installed, run `cargo test installed_terminal_shells -- --ignored --test-threads=1 --nocapture` from `apps/runtime` for an interactive PTY check. It reports when WSL has no distribution.

## Reconnect

| Layer | Behaviour |
|---|---|
| Browser → Bridge socket | One `WsHub` for all tiles ([`transport/http.ts`](../apps/ui/src/transport/http.ts)). Reconnect delay starts at 1 s and doubles to 30 s; it resets only after the socket has stayed open 5 s. A socket that had stayed open those 5 s and then closes is reopened once after 50 to 150 ms instead (`QUICK_RECONNECT_MS` plus a random `QUICK_RECONNECT_JITTER_MS`): the link worked a moment ago, so the likeliest cause is a blip, and every tile's output is frozen until the socket is back. The rule is one quick reopen per proven socket, so it cannot loop: if that reopen fails, or is accepted and dropped again, the socket never became proven and the backoff runs from its first step exactly as before, which makes an outage cost one extra attempt in total. The random part keeps several pages that lost the same link from reopening in the same millisecond. A hidden page gets no quick reopen and stays on the backoff, because nobody is watching it and browsers slow its timers. Returning to the page (`pageshow`/visibility) reopens at once. Acks queued while closed (at most 500) are dropped on close so they cannot credit a new connection. |
| On reopen | `sub` is sent first, then queued frames. Every tile's ack ledger is reset, and every tile that is not legacy goes *blocked* ("Connection lost — revalidating ownership…") until `GET /pty/owner` confirms its role. |
| Byte cursor | The hub keeps each mounted session's cursor across reconnects and drops live frames that arrive before that session's replay boundary. A new generation id resets the cursor. A gap sends `resync` once; a second gap for the same hole closes the socket to force a full replay. |
| Bridge → Runtime socket | A byte pipe per browser socket. The upgrade must complete within 30 s. |
| Runtime grace | The page announces `scoped=1` on upgrade. The Bridge forwards the hint so the Runtime waits for the first `sub`, buffering up to 256 live frames. Without the hint, a client silent for 100 ms still gets the legacy replay of every session. |
| Page reload | [Reattachment](../apps/ui/src/mc/reattach.ts) lists live sessions and re-adds matching ones as attached tiles. For task folders, the browser uses the project association stored by [terminalPlaces](../apps/ui/src/mc/terminalPlaces.ts). A different browser may not have it. |
| Runtime or PC restart | The PTYs end. Open new terminals explicitly. The Bridge neither reads nor forwards the Runtime manifest. |

**Runtime bookkeeping.** The Runtime still tracks sessions internally. Its manifest does not cause the cockpit to open a terminal after a restart.

## Non-obvious features

- **Resume flags.** Claude: `latest` → `--continue --fork-session`; an id → `--resume <id> --fork-session`.
- **Codex `-900k` models** are a Meridian suffix: the provider model is passed without it, plus `-c model_context_window=872000`.
- **No-prompt flags are never base arguments.** They come from `permission_args`, and only for a `permission_mode` that asks for a no-prompt start (`bypassPermissions`, `unrestricted`, `yolo`): Codex `--dangerously-bypass-approvals-and-sandbox`, Grok `--always-approve`, Antigravity `--dangerously-skip-permissions`, Muse `--yolo`. Any other mode, the empty string included, starts the tool asking by its own rules. Grok's `--minimal` is a display flag and stays a base argument. Fast is never a base argument either; it comes only from the per-CLI switch.
- **A paste is cleaned, and asked about when it would run by itself.** Pasted text goes through one function whether it came from Ctrl+V, a right-click or a phone's keyboard ([`terminalConnection.ts`](../apps/ui/src/mc/terminal/terminalConnection.ts)). A web page can put anything on the clipboard, so control characters are removed, among them the escape that would end a marked paste early, and Unicode line separators become line breaks. When the program did not ask for pasted text to be marked and the text has a line break, a dialog shows the lines first.
- **No request text is read by a shell.** A tool installed as a `.cmd` file is started through `cmd.exe`, which acts on `&` and `%` even inside quotes. OpenCode's model then goes in its configuration, and a start with any other argument that is not a plain word is refused ([`refuse_shell_text`](../apps/runtime/src/harness/mod.rs)).
- **Two start fields are the person's settings, written by the Bridge.** `permission_mode` (for Codex, Grok, Antigravity and Muse) and `pass_api_keys` are set by the Bridge from Settings → Permissions on every `/pty/start`, over whatever the page sent. A start that names neither gets the defaults: ask, remove keys. An OpenCode terminal set to ask gets its rules in its environment.
- **OpenCode is looked for, not assumed.** `installed_opencode` tries, in order: `OPENCODE_BIN`; an OpenCode package under npm's global folder (`%APPDATA%\npm`), under any folder on `PATH`, then under a Node tree in `%LOCALAPPDATA%` that earlier setups used; then `opencode.exe` or `opencode.cmd` in a folder on `PATH` or in OpenCode's installer folder (`%USERPROFILE%\.opencode\bin`). A program is always returned by full path, so a `.cmd` is run through `cmd.exe`. The Bridge uses the same order for chats. Its CLI updater searches only the npm folders, in that order, because it can only update an npm installation: a program found by itself is not one it can update, and with `OPENCODE_BIN` set it reports the override as unsupported.
- **The model `default` is OpenCode's own.** It is the launch default; the adapter passes no model for it, exactly as for an empty one.
- **App buttons come from what is installed.** `GET /external-apps` lists the known desktop apps found on the computer (a program file, a Store package's folder, or Chrome's folder for an installed web app), and the rail draws a button for each. `POST /external-apps/open` takes an app's name only; a name that is not installed answers with a sentence the rail shows. A Runtime from before the list answers 404 and the rail then shows the whole row, as it always did.
- **OpenCode gets a private home per start folder** (`~/.meridian/opencode-homes/<folder key>`) with a seeded theme. The Runtime names the home when it starts the terminal and the Bridge names it when it writes the terminal's settings and when a chat uses the same home, so the two must agree: one `_` for each character of the path that is not a letter, a digit, `.` or `-`, counting an emoji as one character. Both are tested against [one list of paths](../shared/opencode-folder-names.json). Separately, while DEC mode 2031 is on, the tile reports the theme as dark or light.
- **Copy and paste.** Selecting text copies it. `Ctrl+C` copies when there is a selection and interrupts otherwise. `Ctrl+V` lets the browser paste text; an image on the clipboard is sent to the CLI as `Alt+V`. Right-click copies a selection or pastes.
- **Search and export.** `Ctrl+Shift+F` opens the tile's search bar; the scan runs in chunks between frames and restarts when output or the grid changes. **Export** downloads the scrollback as `terminal-<id>-L<from>-<to>.txt`.
- **Current launch choices.** [The roster](../apps/ui/src/mc/launchRoster.ts) retains known account data across failed reads, distinguishes a successful empty result and notifies subscribers. A live tile title can update after account discovery without replacing the process.
- **Manual restart.** [Restart](../apps/ui/src/mc/restartTile.ts) preserves the tile's launch parameters (model, effort, resume). A missing model falls back to current policy. A tile title is not a transcript backup.

The `copilot` adapter is a stub and is not offered by the launcher. Runtime-only routes such as `/daemon/shutdown` are not exposed by the usual Bridge proxy prefixes.

## Operational limits

| Limit | Value | Source |
|---|---|---|
| Replay ring per session | 256 KiB (`REPLAY_RING_BYTES`) | [`pty/types.rs`](../apps/runtime/src/pty/types.rs) |
| xterm scrollback | 2,000 lines | [`mountTerminalTile.ts`](../apps/ui/src/mc/terminal/mountTerminalTile.ts) |
| Read chunk | 64 KiB; with a viewer, the room left in the window (16 KiB at least) | `read_pty_output` |
| Flow-control window | 64 KiB or 768 chunks unacknowledged, whichever comes first | `ACK_WINDOW_BYTES`, `ACK_WINDOW_FRAMES` |
| Ack wait at the edge of the window | 500 ms per 16 KiB read, so a slow viewer caps one session near 32 KiB/s | `ACK_WAIT_MAX`, `MIN_READ_BYTES` |
| Stalled viewer | no ack progress at all through 20 waits in a row (10 s): not waited for until its cursor moves, then filled from the ring | `ACK_STALL_WAITS`, `AckStall` |
| Live output hold | 4 ms or 16 KiB waiting, whichever comes first, and none after 32 ms of quiet; joined frames of at most 64 KiB | `LIVE_HOLD`, `LIVE_QUIET`, `join_neighbours` |
| Broadcast channel | 1,024 frames, lag triggers resync | `WebSocketSink::new` |
| Subscription | 256 ids, 128-byte ids and control fields | [`admission.rs`](../apps/runtime/src/termhost/admission.rs) |
| HTTP | 64 in flight, 1 MiB body, 64 KiB headers | `admission.rs`, `http.rs` |
| Bridge `/pty/start` body | 256 KiB | `MAX_PTY_START_BODY_BYTES` |
| Bridge → Runtime proxy | 10 s; folder picker 10 min (Runtime gives up at 180 s) | [`termhost-proxy.ts`](../apps/bridge/src/termhost-proxy.ts) |
| Close | 5 s budget + 0.5 s grace; 300 ms confirm after every kill failed | [`pty/types.rs`](../apps/runtime/src/pty/types.rs) |
| Exit drain | 400 ms after the console closes, or in all when another program keeps it open | `EXIT_DRAIN_GRACE` |
| Exit watch without a process to wait on | every 200 ms | `EXIT_POLL` |
| Exited sessions kept | 16 | `MAX_RETAINED_EXITED_SESSIONS` |
| Manifest row after a natural exit | 60 s | `EXIT_RECORD_GRACE` |
| Ownership change behind a write | 2 s, then 409 `write_in_progress` | `OWNERSHIP_CHANGE_LOCK_TIMEOUT` |
| Claude kickoff in argv | 25,000 characters | `spawn_session` |
| Held terminal replies | 16, 15 s each | [`heldTerminalReplies.ts`](../apps/ui/src/mc/heldTerminalReplies.ts) |
| Remembered task places | 200 folders per browser | [`terminalPlaces.ts`](../apps/ui/src/mc/terminalPlaces.ts) |
| Cockpit reconnect | 1 s → 30 s, reset after 5 s open; once, 50 to 150 ms after a socket that had been open 5 s closes on a visible page | `WsHub` |

## Tests

`pnpm gate` runs `cargo test -- --test-threads=1` and `cargo clippy --all-targets -- -D warnings` only when `apps/runtime` differs from `origin/main` ([`scripts/gate.mjs`](../scripts/gate.mjs)). Tests run one at a time because several redirect `LOCALAPPDATA`; under `cargo test` the manifest goes to a temp folder and the 60 s exit grace is zero.

| Area | Source |
|---|---|
| Subscriptions, replay, gaps, resync, acks, frame joining, truncation, body limits, health, single instance | [`termhost/tests.rs`](../apps/runtime/src/termhost/tests.rs) |
| Routes, auth, ownership over HTTP, freeform start | [`fleet_bus/tests.rs`](../apps/runtime/src/fleet_bus/tests.rs) |
| Spawn, argv, env policy, reservations, factory faults | [`pty/tests/spawn.rs`](../apps/runtime/src/pty/tests/spawn.rs) |
| Close outcomes, retries, manifest pruning | [`pty/tests/close.rs`](../apps/runtime/src/pty/tests/close.rs) |
| What a close ends, with real processes: a three-deep tree, a child that ignores Ctrl+C, a detached program (survives, with and without a job), a descendant outside the job, no job and denied access to a middle process (taskkill), a nested job, a flood of output, ten at once, restart, shutdown | [`pty/tests/job.rs`](../apps/runtime/src/pty/tests/job.rs) |
| Reader, drain, sealing | [`pty/tests/reader.rs`](../apps/runtime/src/pty/tests/reader.rs) |
| Natural exit in real `cmd` sessions: clean end, last burst, silent viewer, a program outliving the shell directly or through a wrapper that ended, a close that does not return, restart; the "still in use" question by job and by console host, and every way its answer can be unknown | [`pty/tests/exit.rs`](../apps/runtime/src/pty/tests/exit.rs) |
| Ownership and fenced input | [`pty/tests/input.rs`](../apps/runtime/src/pty/tests/input.rs) |
| Harness adapters, queries, history and launcher | Tests alongside the corresponding Rust modules |

A loopback test drives `serve_ws` with both a delayed subscription and a silent legacy client. The first scoped replay must carry the generation and flow version even when the subscription arrives after the legacy grace. Rust tests do not cover `run_blocking`.

Cockpit coverage lives beside the code: `TerminalTile.*.test.tsx`, `TerminalStage.*.test.tsx`, `viewerOwnership*.test.ts`, `ptyAckLedger.test.ts`, `transport/http.test.ts` (the `WsHub`), and `transport/routeContract.test.ts`, which checks every cockpit route against the Runtime's dispatcher and the Bridge's own route table.

**None of the Runtime changes are live until the Runtime is rebuilt and swapped**, and a swap closes every open terminal.
