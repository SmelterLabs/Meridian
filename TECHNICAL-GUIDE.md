# Meridian technical guide

Meridian runs two related workflows. A project conversation works in a registered folder. A coding task gets a separate Git working tree and branch when started. Its conversation, review rounds, pull request and cleanup are linked, but have different lifetimes. Terminals are another way to operate on the same folders; a terminal is neither a task nor a required step in creating one.

Use the [README](README.md) for the installation sequence, the [user guide](USER-GUIDE.md) for controls and the [feature map](FEATURE-MAP.md) to trace a change across workflows.

## Architecture

| Boundary | Responsibility | Start reading |
| --- | --- | --- |
| Browser | React workspace, project and task selection, streamed messages, review and PR actions; Dockview and xterm terminals | [Boot](apps/ui/src/main.tsx), [Shell](apps/ui/src/Shell.tsx), [transport](apps/ui/src/transport/) |
| Bridge | Node host on loopback port 8740. Serves assets, drives coding and reviewer processes, owns registry writes, Git operations, settings, inventories and update coordination | [Composition](apps/bridge/src/index.ts), [server lifecycle](apps/bridge/src/server.ts), [HTTP boundaries](apps/bridge/README.md) |
| Runtime | Rust process hosting native terminals, session discovery, local operations and the terminal data stream. HTTP 8750, WebSocket 8850, both loopback | [Entry](apps/runtime/src/main.rs), [termhost](apps/runtime/src/termhost/mod.rs) |
| Shared | Cross-process shapes, model catalog and pure policy used on both sides | [Contracts](shared/contracts/), [model data](shared/models.json), [recommendation](shared/review-recommendation.js) |

The browser normally talks to one origin. Chat and review read newline-delimited JSON over HTTP, not the terminal WebSocket. Commands go over separate requests. The Bridge can continue a turn while a browser is away. Closing a page is not cancellation. Conversely, a browser reconnect cannot restore a killed native process.

**Terminal lifetime.** A browser reload reattaches to live Runtime sessions. A reattached terminal starts read-only until **Take over** because another tab may control it. Restart uses the tile's own launch parameters. After a PC restart there are no live processes to reattach to. Open a new terminal explicitly. The Bridge neither reads nor proxies a boot manifest, and never launches a terminal at startup.

**Project registry.** The Bridge reads the project list at startup and on demand. It removes retired launch and ordering fields from each row, preserving project metadata and extension data. Only a file that needs cleanup is rewritten. Cleanup tries the project writer lock once without waiting. With the lock held, it reads again to avoid losing concurrent changes, backs up the original bytes to `projects.json.bak`, then atomically replaces the file. If the lock is busy or a write fails, the Bridge logs a warning, serves the latest validated rows with retired fields removed, and retries cleanup on the next load. Read and validation failures still make the registry unavailable. Missing or malformed registries are never replaced by an empty list. Model changes operate on profiles alone. A fresh profile store uses the baseline harness order. Existing profiles retain their models and account bindings when old role and launch settings are removed. A formerly exempt duplicate rank moves after the occupied ranks.

**Task preparation.** Creating a task and starting a draft both use `prepareTask` in `apps/bridge/src/sessions/prepare-task.ts`. It reads `.seatinclude` in the project root, one relative file per line, skipping missing sources and existing destinations. It then links each available `sharedDirectories` entry from the `task` section of `meridian.yaml` (the original `seat` section is also accepted). These are junctions on Windows and directory symlinks elsewhere. `node_modules` is shared only if listed. A link points into the original checkout, so choose it only for directories safe to share. Setup commands never run during task creation. OpenCode uses the project's provider seed, then Meridian's, if neither checkout has `opencode.json`. Preparation errors are logged. Even after a partial failure, the Bridge records file hashes and links before the first turn so close can distinguish unchanged copies from edits and unlink directories safely.

**Web app preview.** A task's Pull Request section has a **Preview** button that runs the project's preview command in that task's copy, so a person can click through the change before shipping. [The runner](apps/bridge/src/project-chat/preview.ts) and [its routes](apps/bridge/src/features/preview.ts) (`GET /project-chat/preview/status`, `POST .../start`, `POST .../stop`) follow these rules:

- **A person starts every preview.** Nothing starts a task's preview automatically, and a Bridge restart never brings one back. Meridian is not a build service; a preview is one click, so it stays a click. The one other user of the runner is a visual-proof capture (below), which serves the copy under a key of its own for as long as its screenshots take and never touches the preview a person started.
- **One command per project, web apps only.** The command is the `preview_command` field of the project's registry row (Settings → Projects, `POST /projects/preview-command`, at most 500 characters on one line). With none saved, the runner reads the task copy's root `package.json` and takes the first of `dev`, `start`, `preview`, run with the package manager named by `packageManager` or the lockfile. Detection reads the copy, not the project folder, because the task may have changed the script. There is no desktop, container or multi-service mode: one command, one server, one port.
- **Each preview gets its own port.** The Bridge asks the system for a free loopback port per start, so previews of several tasks never collide with each other or with a server already running in the project folder. The command receives it three ways: `{port}` in the command is replaced, `PORT` is set in the environment, and a detected script for a known dev server gets `--port {port}` appended. `BROWSER=none` keeps the server from opening a window on the host.
- **Ready means the port answers.** The runner polls the port on `127.0.0.1` and `::1` (dev servers differ in which they bind) and reports `starting` until one accepts a connection. If the server ignored the port and printed another loopback address, the runner follows that address after a three-second grace period, so a server that is merely slow is not mistaken for one on the wrong port. A command that exits first, or does not listen within two minutes, is `failed`, its process tree is killed, and the last 8 KiB of its output is kept for the rail.
- **Teardown kills the whole process tree, through one helper.** A dev server is a chain of processes (shell, package manager, server, bundler). Stop, closing the task, merging it and Bridge shutdown all call `killProcessTreeAndWait` in [bounded-spawn.ts](apps/bridge/src/bounded-spawn.ts), which runs `taskkill /PID /T /F` from the resolved `System32` path. Never spawn a bare `taskkill`: a name resolved through `PATH` can be shadowed or missing, and the kill then fails silently. CLI teardown in [acp.ts](apps/bridge/src/project-chat/acp.ts) uses the same helper. A stop then waits for the port to be let go, so what follows (removing the copy, the next preview) starts from a server that is really gone.
- **A supervisor covers a Bridge that is killed.** The service restart force-kills the Bridge, so its shutdown code does not run, and on Windows only a direct child dies with it; the dev server further down the chain would be left holding the port and locking the copy. The Bridge therefore starts each command under a small detached supervisor process holding a pipe to the Bridge. When the pipe closes, for any reason, the supervisor kills its own tree and exits.
- **Close and merge end the preview first.** `closeSession` stops the preview before its own checks, since a running server would fail the process probe and lock files in the copy. A close that is then refused for another reason has still ended the preview; start it again with one click. A merge stops it before landing even when cleanup of the copy is deferred.
- **The child gets a scrubbed environment.** The command runs with the same environment scrub as other child processes: the daemon credential and harness session variables are not passed to project code.
- **State is in memory.** Active previews and their process ids live in the Bridge process only. Nothing is written to the chat index, so there is no stale "running" state to reconcile after a restart.
- **The address is a loopback address on the host.** The link works in a browser on the same computer. From another device the page will not load; the preview is not proxied through the Bridge. A previewed app that needs its own backend still needs that backend: previewing Meridian's own UI shows the changed interface without live data, because a dev server on another origin cannot sign in to the Bridge.

**Visual proof.** A task whose changes touch UI files gets screenshots of that UI without anyone asking, shown first in the task's Review section. The project supplies the screenshots through its own `review:ui` script; Meridian supplies the trigger, the server, the storage and the teardown. [The runner](apps/bridge/src/project-chat/visual-proof.ts), [its routes](apps/bridge/src/features/visual-proof.ts) (`GET /project-chat/visual-proof`, `GET .../image`, `POST .../capture`) and [the strip](apps/ui/src/chat/VisualProof.tsx) follow these rules:

- **Two conditions, no setting.** A capture starts when a task's turn ends, its work is committed, the task copy's root `package.json` has a `review:ui` script, and the task's diff against its base touches a UI file (`isUiFilePath` in [review.ts](apps/bridge/src/project-chat/review.ts)). The rule is `shouldAutoCaptureUi`. A switch that defaults to off is a switch nobody turns on, which is how reviews went without screenshots; adding the script is the whole opt-in. Each commit is captured once: a turn that commits nothing new leaves the kept capture alone. **Capture again** in the strip runs it by hand.
- **Evidence, not a check.** A capture passes or fails nothing. No button waits for it, a failed one blocks nothing, and it is not a review. It only changes what a person has in front of them when they decide.
- **The contract a `review:ui` script meets.** It is run with the package manager (`pnpm run review:ui` when the copy has a `pnpm-lock.yaml`, else `npm run review:ui`), with the task's copy as the working directory, and is given:

  | Variable | Meaning |
  | --- | --- |
  | `MERIDIAN_REVIEW_SCREENSHOT_DIR` | An empty folder, absolute path. Write PNG files here. |
  | `MERIDIAN_REVIEW_URL` | The loopback address the task's copy is served at, when the project has a preview command (below). Absent otherwise: the script then serves the copy itself and stops what it started. |
  | `MERIDIAN_REVIEW_HEADLESS` | `1`: run the browser without a window. |
  | `MERIDIAN_REVIEW_KILL_TREE` | On Windows, the resolved `System32\taskkill.exe` path Meridian itself uses. Kill the browser or server the script started with `<this> /PID <pid> /T /F`, never with a bare `taskkill`. |

  It writes up to 8 PNG files, each at most 4 MiB and 16 MiB together, named with letters, digits, `.`, `_` and `-` (for example `01-order-summary.png`), and exits 0. Files are shown in name order and captioned from the name (`01-order-summary.png` reads "Order summary"). Anything else in the folder, a file that is not a PNG, and files past the limits are ignored. A non-zero exit, no PNG at all, or running past five minutes is a failed capture; the last 8 KiB of the script's output is kept and shown. The script must not depend on a signed-in backend or on data from the host: it is run unattended, and its screenshots are read by people who were not there.
- **The preview runner serves the copy.** A capture does not have a launcher of its own. It asks the preview runner for the same command a person's **Preview** click would run, under a key of its own, waits for the port to answer, and stops it with the runner's own teardown when the script is done. If the person already has a preview of that task up, the capture uses that address and leaves it running.
- **One capture at a time.** A browser and a dev server are heavy; captures queue across tasks, and a second request for a task that is still waiting replaces the first.
- **Screenshots are files.** They are kept under `task-visual-proof/<hash of project and task>/` in the Bridge's data folder, with a `manifest.json` naming them. The chat store and the review history hold nothing of them, so they cannot push `project-chat.json` toward its 32 MiB ceiling. Only the latest capture of a task is kept; it is deleted when the task's conversation is closed. The browser reads each image through the authenticated image route and shows it from an object URL, because an `<img>` cannot send the bearer token.
- **Teardown.** The script runs under the same detached supervisor as a preview, so a Bridge that is killed takes the script and its browser with it. A timeout, closing or merging the task and Bridge shutdown kill the script's process tree through `killProcessTreeAndWait`. Close and merge do this before anything reads the copy.
- **The Fast lane reads the screenshots.** With a clean capture of the task's current commit, the [recommendation](shared/review-recommendation.js) on a Fast-lane task says to check the screenshots, then ship, and the strip says they stand in for a review. Lanes, verdicts and the round cap are unchanged, and Run Review stays one click away. A capture of an older commit is marked **Older commit** and is not counted.
- **Meridian's own script.** `pnpm review:ui` runs [scripts/review-ui.mjs](scripts/review-ui.mjs): it drives an installed Chrome or Edge over the DevTools protocol (no browser dependency is installed), answers every data request the page makes from [fixtures](scripts/review-ui-fixtures.mjs) of an invented project, replaces terminal sockets with inert ones, and captures six cockpit states. It never reaches a Bridge, so it shows the changed interface with the same data whoever runs it. A request the fixtures do not know is answered 404 and listed at the end of the run: add a fixture when the UI starts to need a new endpoint. A task's copy needs its dependencies installed (`pnpm install --frozen-lockfile`) before the UI can be served from it; without them the capture fails and says so.

### Follow a workflow

- [Chat, tasks and review](docs/chat.md): drivers and permissions, store migration, draft prerequisites, worktrees, review evidence, merge and recovery.
- [Terminals](docs/terminals.md): launch identity, terminal ownership and streaming, layout, reconnect and manual restart.
- [Accounts, models and CLI updates](docs/providers.md): identity and usage sources, provider differences, model changes and CLI updates.
- [Bridge and project registry](apps/bridge/README.md): route ownership, origin and credential boundaries, project creation, clone, removal and service diagnostics.

For specific contracts see [CLI updates](docs/specs/2026-10-11-cli-updates.md), [model defaults](docs/specs/2026-11-18-fleet-model-defaults.md) and [OpenCode compatibility](docs/specs/2026-11-21-opencode-2.md). For performance work see the [renderer measurement notes](apps/ui/tools/rendererCpu/FINDINGS.md).

## Configuration and first run

Target a Windows interactive user session. The folder picker, installed CLI discovery, service scripts and process checks depend on the host, not the browser's OS. A Rust or Node build on another platform does not establish host feature parity. Use the same OS user and environment for the Runtime and Bridge. Have Python on `PATH` as `python` for task helpers and the local gate. Verify the desired Git identity and `gh auth status` before publishing anything.

1. Follow the [source setup](README.md#start-from-source-on-windows). Use a separate checkout for development. Installing into another working copy's linked `node_modules` can change its package metadata; use a frozen install per copy instead.
2. Start the Runtime before the Bridge. The Runtime creates or reads `daemon-token` in the roaming application directory. The Bridge reads it before listening; missing or empty is fatal. Never print it or bundle it in a report.
3. Check `http://127.0.0.1:8740/health` for `ready`, `ui.served` and the Bridge stamp. Check `http://127.0.0.1:8750/health` and the terminal connection separately. The current terminal UI creates freeform terminals. The Bridge health response reports a configured Runtime address, not proof of two healthy Runtime listeners. `chatTurns` includes active review work, but is not a count of outstanding Git, setup or cleanup operations. Check those separately before maintenance.
4. On first registration, use a clean disposable project, with Git configured to commit. New Project expects its displayed parent directory to exist. Opening or cloning also runs the scaffold. A missing project registry is an error, not an empty list. Do not replace a damaged or unexpectedly absent list with an empty one.

[Bridge configuration](apps/bridge/src/config.ts) is read at startup, not from a settings page. Environment overrides affect the process that receives them.

| Setting | Meaning and constraints |
| --- | --- |
| `MERIDIAN_BRIDGE_HOST`, `MERIDIAN_BRIDGE_PORT` | Defaults `127.0.0.1`, `8740`. Keep loopback; changing these does not change browser origin policy, development proxy or launcher ports. |
| `MERIDIAN_APP_DATA` | Bridge state root; default `%APPDATA%/com.smelterlabs.meridian`. Without an override the Bridge requires `APPDATA`. The Rust token directory does not follow the override. |
| `MERIDIAN_UI_DIR` | Override the built UI directory; by default `apps/ui/dist`. Keep the HTML, assets, manifest and service worker together. |
| `MERIDIAN_TERMHOST_ORIGIN` | Upstream HTTP origin, default `http://127.0.0.1:8750`; terminal stream uses that hostname and port 8850. |
| `MERIDIAN_BRIDGE_SERVED_ORIGIN` | One exact origin including scheme and optional port, **without** a mount path, credentials, query or fragment. |
| `MERIDIAN_BRIDGE_MAX_BODY_BYTES` | Default 65,536; minimum 256. Selected JSON handlers use this bound. Uploads, review and proxy traffic have separate limits. |
| `MERIDIAN_TASK_HOME` | Absolute path; defaults to `tasks` under Bridge data. Keep every project's copy directory outside registered projects. Changing it does not migrate Git worktree metadata. |
| `MERIDIAN_REPO_FOLDER`, `MERIDIAN_HOME_BASE_FOLDER` | Optional built-in folder values used by registry initialization. The former also participates in the project deletion guard. They do not move registered rows. |
| `MERIDIAN_REVIEW_TIMEOUT_MS`, `MERIDIAN_USE_SCCACHE` | Review time budget and opt-in compiler cache; see [task execution](docs/chat.md). |

For a private remote browser, proxy HTTPS to the loopback Bridge and allow only trusted users at the proxy or private network boundary. Preserve the expected host, streaming responses and WebSocket upgrades. Use `/` or `/chat/` consistently; the served origin is not a URL prefix. A permitted browser can operate local tools with the host's authority. This is **not** a public, multi-user service. Do not expose the native listeners.

## State and recovery

| Scope | Durable state | Recovery boundary |
| --- | --- | --- |
| User home | `.meridian/projects.json` and its previous `.bak` | Registry associates project keys with folders. Git alone cannot reconstruct it. |
| Roaming application directory | Chat index and per-session data, uploads, reviews, profiles, account policy, inventories and updater preferences | Treat as private. Keep related files together. A transcript is not a backup of a branch or a provider session. |
| Task home | Git-linked copies, ignored build products and local files | Inspect `git worktree list`, status and unique commits before cleanup. Never treat a directory name alone as evidence it is disposable. |
| Local application directory | `%LOCALAPPDATA%/com.smelterlabs.meridian`, including Runtime discovery data and launcher logs | A saved terminal descriptor is not a live shell. Check process and build identity before reconnecting. |
| Browser origin | Selection, drafts, read markers, panel dimensions, theme, cached service credential | Browser state is private and does not sync between origins. File objects do not survive reload. |

### Browser behavior

[Shell](apps/ui/src/Shell.tsx) starts on Tasks. On desktop, terminal workspaces can stay mounted offscreen so switching views does not destroy PTYs or collapse their geometry. At startup on a narrow (up to 900 px) or coarse-pointer screen the terminal stage waits for first use. Settings can mount without it. Avoid a second live viewer on an in-use project when checking layout: terminal dimensions and input ownership are shared.

The [manifest](apps/ui/public/manifest.json) uses a relative start, identity and scope. The [service worker](apps/ui/public/sw.js) does not maintain an offline app cache. Navigations request fresh HTML; an obsolete loaded script is handled by [bundle detection](apps/ui/src/staleBundle.ts). Theme names come from [theme state](apps/ui/src/theme/theme.ts); shared shape rules for the two glass themes are separate from their color tokens. Keep focus and layering behavior in the [modal components](apps/ui/src/components/), not page-specific key listeners.

[LiveStream](apps/ui/src/transport/liveStream.ts) replaces abandoned attempts, backs off from 0.5 to 10 seconds and responds to foregrounding. The Bridge sends five-second keep-alives; the silence watchdog uses 12 seconds once support is observed. [ChatSession](apps/ui/src/chat/chatClient.ts) has a separate 15-second reconnect grace period. A protocol failure or explicit Bridge refusal needs attention, not an infinite resend. A send in flight is independent of the selected stream: switching tasks must not cancel the POST. On failure [the composer](apps/ui/src/chat/ProjectChat.tsx) restores a draft without overwriting newer text. Check the transcript before retrying an ambiguous send.

[ProjectSidebar](apps/ui/src/chat/ProjectSidebar.tsx) groups filtered summaries, not transcript text. `lastTurnAt` drives recent ordering, not every tool event. Merged and explicitly done are distinct; finished rows prefer `completedAt`. [Step indexing](apps/ui/src/chat/taskSeries.ts) includes hidden siblings. [Attention](apps/ui/src/chat/projectChatAttention.ts) separates unread replies from approvals. [Details](apps/ui/src/chat/DetailsRail.tsx) reads status and richer review evidence independently; do not let a stale compact list response replace the current review. Sections and task-specific list expansion have separate persistence.

## Build and verification

Run from the repository root. `pnpm build` builds the Bridge and UI, **not** Rust. Do not build into the checkout serving an active installation just to test a patch: the next page load can pick up those assets. Use an isolated checkout with its own dependencies. The Bridge compilation is followed by [build stamping](apps/bridge/scripts/stamp-build.mjs). The [UI build](apps/ui/vite.config.ts) stamps version and source identifiers; `MERIDIAN_VERSION` and `MERIDIAN_UI_BUILD_SHA` override its defaults. For Rust, [build.rs](apps/runtime/build.rs) consumes `MERIDIAN_BUILD_SHA`, `MERIDIAN_BUILD_DATE` and `MERIDIAN_BUILD_DIRTY`; absent provenance is not a successful match.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm gate
node --test scripts/gate.test.mjs scripts/hooks.test.mjs
python -m unittest discover -s scripts/pm -p "*_test.py"
```

For focused development, `pnpm --filter @meridian/ui dev` runs Vite on 1420 with a partial proxy. Its [prefix list](apps/ui/vite.config.ts) omits `/project-chat`: relative session requests can return HTML or 404 instead of JSON. Use the built UI served by the Bridge for end-to-end chat. The command `pnpm --filter @meridian/bridge dev` runs TypeScript directly instead of the compiled Bridge. Don't run a second Bridge on the same ports or against live state. Development UI requests can still perform real operations. The root `preview` script is what a task's **Preview** button runs for Meridian itself: Vite for the UI package on the port Meridian hands it, refusing to move to another port. The root `review:ui` script is what a task's visual proof runs; by hand it serves the UI itself and writes to `.review-ui/`, and `pnpm review:ui settings` captures only the states whose file name contains that word.

[The gate](scripts/gate.mjs) stops at the first failure. Both modes typecheck and run the private-terms check. `pnpm gate --quick` omits UI and Bridge Vitest suites and Rust. The full gate runs UI and Bridge tests with bounded concurrency. Rust runs when Runtime differs from `origin/main` or detection is uncertain. To exercise it independently:

```powershell
cargo test --locked --manifest-path apps/runtime/Cargo.toml -- --test-threads=1
cargo clippy --locked --manifest-path apps/runtime/Cargo.toml --all-targets -- -D warnings
```

Run Rust tests serially: some change process-wide environment paths. The separate Node tests above cover gate selection and hooks in temporary repositories. The gate does not run the Python tests for the task helper and the service scripts: run the `unittest` command above after changing anything under `scripts/pm`. UI `.test.mjs` files using Vitest belong to the UI suite, not `node --test`.

### Choosing regression checks

| Change | Automated checks | Manual boundary |
| --- | --- | --- |
| Navigation or rendering | [Shell](apps/ui/src/Shell.test.tsx), [chat](apps/ui/src/chat/ProjectChat.test.tsx), [theme contracts](apps/ui/src/theme/), [browser styles](apps/ui/src/styles.behavior.test.ts) | Check all themes, keyboard focus, narrow view, foreground after sleep and actual installation on a device. |
| Web app preview | [Runner](apps/bridge/src/project-chat/preview.test.ts) (port, readiness, each teardown trigger, real process trees), [routes](apps/bridge/src/features/preview.test.ts), [rail control](apps/ui/src/chat/TaskPreview.test.tsx) | On Windows, start a preview on a disposable project, note the process ids, and confirm with `tasklist` that none remain after Stop, Close task, a merge and a Bridge restart. |
| Visual proof | [Trigger rule](apps/bridge/src/project-chat/review.test.ts), [capture runner](apps/bridge/src/project-chat/visual-proof.test.ts), [routes and turn-end trigger](apps/bridge/src/features/visual-proof.test.ts), [strip](apps/ui/src/chat/VisualProof.test.tsx), [Fast-lane wording](apps/ui/src/chat/reviewRecommendation.test.tsx) | Run `pnpm review:ui` and look at the PNG files in `.review-ui/`. After it, confirm no browser started with a `meridian-review-ui-` profile and no dev server is left running. |
| Worktree, review or cleanup | [Session tests](apps/bridge/src/sessions/), [driver and review tests](apps/bridge/src/project-chat/), [review panel](apps/ui/src/chat/TaskReviewPanel.test.tsx) | Use a disposable Git project. Check changed files, branch and PR head, not just badges. Live provider calls and remote writes require separate permission. |
| Transport and terminals | [HTTP and stream tests](apps/ui/src/transport/), [terminal UI](apps/ui/src/mc/), [native tests](apps/runtime/src/termhost/tests.rs) | Use an idle test workspace for ownership, resize, takeover and process exit. [Renderer workload](apps/ui/tools/acceptance/rh1/README.md) and [viewport probes](apps/ui/tools/acceptance/grok-viewport/README.md) are separate exercises. |
| Installation or updates | [Updater](apps/bridge/src/app-updater.test.ts), [landing](apps/bridge/src/post-merge-deploy.test.ts), [origin tests](apps/bridge/src/tailnet-serve.test.ts) | Verify both listeners, UI asset identity, Bridge stamp and Runtime identity separately. Do not test a destructive transition on a live checkout. |

For a new endpoint, update the [route table](apps/bridge/src/routes-table.ts), ownership and method validation, handler, shared types, UI transport and failure tests together. Add workflow coverage to the feature map. Do not treat a TypeScript interface as input validation.

### Contribution checks

Use a current branch from `origin/main` and a pull request. Review the complete staged diff, run the full gate and build, check the [security workflow](.github/workflows/security.yml) on the pushed head, then squash through the PR. The workflow scans the PR range with Gitleaks and the baseline diff with Semgrep. A skipped or unavailable job is not a pass.

When `core.hooksPath` is `.githooks`, commits on `main` are refused. The staged-file and message hooks check a local hashed denylist. [The checker](scripts/check_private_terms.py) looks under the common Git directory or at `MERIDIAN_PRIVATE_TERMS_FILE`; without a list it does not enforce any terms. Post-commit **and post-merge** can push in the background. Inspect `autopush.log` and `autopush.failed` in the worktree Git directory; confirm the remote head. Manual pushes changing `apps/` normally invoke the full gate; automatic pushes use the quick gate. The hook can install missing dependencies. Do not rely on a background push to verify the change.

## Updates and service boundaries

[The updater](apps/bridge/src/app-updater.ts) uses a source checkout and `app-update-settings.json`. Stable defaults to the latest GitHub release, not every tag. A check fetches tags and `origin/main`, compares ancestry, and reports both channels regardless of selection. A missing release response is not evidence that the app is current. The displayed checkout position is distinct from the loaded bundle and running binaries.

- Main offers a forward move only when behind and not ahead; it verifies local `main` can fast-forward before leaving another ref. Stable checks out a release detached. An already-contained release is not an update. Switching back needs explicit confirmation of the still-current release tag. Check for commits outside the target, especially on divergent histories.
- Apply serializes moves, checks again and refuses dirty work. Manifest or lock changes trigger a frozen install with a non-frozen fallback. A failed install after Git moved is not an automatic rollback: inspect HEAD, status and actual artifacts before retrying.
- [Landing coordination](apps/bridge/src/post-merge-deploy.ts) handles an actual movement of the served checkout reported by task landing or app update, not every external GitHub merge. It classifies **paths**, not extensions: `apps/ui/` and `apps/bridge/` select their own layers, `shared/` selects both, `apps/runtime/` flags the native layer. Even documentation under a package can select a build. A root guide alone selects none.
- UI assets require reload; a matching loaded build clears the pending UI count. A built Bridge can restart automatically once chat and review work is idle. A Runtime replacement is a separate disruptive action: all projects' terminals can be lost. Clearing a notification does not install a binary.

For an authorized manual service change, inspect [restart-service.ps1](scripts/restart-service.ps1), [readiness](scripts/pm/service-readiness.ps1) and [the Runtime swap](scripts/pm/swap_runtime.ps1) first. Verify the checkout, expected executables and listening owners. The Bridge launcher can hand off a deferred restart; a handoff is not proof of restart. The Runtime swap expects a stamped locked release build under `apps/runtime/target-staging/release`, not the normal debug target. Verify the new stamp on health and both native ports after activation. Keep the last known-good artifacts and the matching source revision until those checks succeed.

## Troubleshooting

- **UI absent or mismatched:** check `ui.served`, the UI directory and the UI/Bridge source stamps. A documentation commit can change HEAD without changing either package. Do not restart the Runtime to repair a stale page.
- **No projects:** distinguish an empty registry from a 503. Check the user, registry and previous valid backup before using Retry. A writer lock is not permission to delete it.
- **No terminal but chat works:** check the two Runtime listeners and the WebSocket upgrade path. Chat is not evidence of a working PTY.
- **No task progress:** inspect the selected model, account, CLI error and task copy. Confirm the last turn, commit and PR on their own surfaces before resending or closing.
- **Unexpected disk use:** inspect Settings → Diagnostics and review retained copies. A sweep may skip busy, dirty or unverified work. Per-folder totals can count linked files more than once.
- **Support:** copy the sanitized diagnostic export rather than raw state, logs, browser storage or provider files. Review it before sharing.
