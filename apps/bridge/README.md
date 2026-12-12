# Meridian Bridge

The Bridge serves the web app and owns the long-running work that must survive a browser disconnect. The Rust Runtime owns terminal processes. Chat drivers are not terminal tiles. See [startup and environment](../../TECHNICAL-GUIDE.md#configuration-and-first-run) before launching either service.

From the repository root, `pnpm --filter @meridian/bridge typecheck` checks the package, `pnpm --filter @meridian/bridge test` runs Vitest, and `pnpm --filter @meridian/bridge build` compiles and stamps the artifact. `pnpm --filter @meridian/bridge start` runs that artifact. `dev` runs the source instead, on the same default port. Use a separate test environment for anything that may write state.

## Request path

[Startup](src/index.ts) loads the daemon credential, account bindings, profile and model services, usage roster and registry dependencies. [Server composition](src/server.ts) binds the feature handlers. Production startup also schedules task reconciliation. Shutdown stops it, disposes stream handlers and stops review and chat processes. Test servers can suppress background start; a passing route test alone cannot prove an installed service launched its jobs.

1. Normalize the mount (`/` or `/chat/`). Keep browser URLs mount-aware via [appPath](../ui/src/appPath.ts). The browser's token bootstrap has a stricter policy than ordinary requests.
2. `GET /health` reports service and build identity, UI availability, configured Runtime origin and active work. `GET /token-bootstrap` requires a loopback peer and an admitted direct or served channel. See [auth](src/auth.ts) and [served-origin tests](src/tailnet-serve.test.ts). The served origin is an exact match; the proxy, not a forwarded user name, is the trust boundary.
3. Protected APIs require the bearer and origin admission. [HTTP transport](../ui/src/transport/http.ts) can cache the credential in browser storage, share a refresh after a 401 and retry eligible requests. Never paste that storage into an issue.
4. [Route declarations](src/routes-table.ts) and [ownership](src/features/routing.ts) distinguish native paths from Runtime prefixes. A namespace match is not permission to forward every method. Native features run before Runtime forwarding. The project and terminal launch handlers also intercept selected proxy requests. [The proxy](src/termhost-proxy.ts) sets upstream authorization and origin, preserves query strings and bounds requests. Folder picking has a longer timeout than ordinary calls. [Terminal WebSocket](src/termhost-ws.ts) upgrades are separate from HTTP routing.
5. [Static serving](src/static-ui.ts) handles non-API GETs, including SPA fallback. Keep assets in the expected build directory. Missing assets, missing UI and missing API routes are different failures. Never make a failed API return the HTML shell.

## Route families

Use the route table for exact methods, then the handler for field, size and error contracts. Do not infer a button exists from a route alone.

| Family | Contract and implementation |
| --- | --- |
| Projects | `GET /projects` rereads the registry. `POST /projects/reload` wraps fresh rows, not a cache flush. [Registry routes](src/registry-routes.ts) handle pinning, order, activity timestamps, the preview command, scaffold and delete. |
| GitHub | [Handlers](src/features/github.ts): GET status, repository list and remote details; POST clone and link-remote. The latter can create or link a remote and involves publication options; it is not a general remote editor in Settings. |
| Conversations | [Project chat](src/features/project-chat.ts): GET sessions, status and stream. POST send, cancel, model, new, permission, session lifecycle and PR actions. Use the registered project key and the intended session; omitting a session selects the main conversation. |
| Review | [Review](src/features/review.ts): GET/PUT settings, GET snapshot and stream, POST start, cancel, reply, post-pr and send-back. In the UI inserting findings is a draft edit, not proof of delivery. See [task lifecycle](../../docs/chat.md). |
| Preview | [Preview](src/features/preview.ts): GET status, POST start and stop for one task's web app preview. Start takes no command from the request: it uses the project's saved command or a script detected in the task copy. See [the rules](../../TECHNICAL-GUIDE.md#architecture). |
| Providers | [Accounts and usage](src/features/accounts.ts), [profiles and models](src/features/profiles.ts), [CLI updates](src/features/cli-updates.ts). Respect revisions on writes; re-read on conflict. The model policy is derived, not a second writable profile store. |
| Terminals | [Launch](src/features/terminal-launch.ts) injects the chosen account into `POST /pty/start` and guards starts during CLI updates. The Bridge proxies `/pty`, `/dialog`, `/external-apps` and `/opencode`, plus `/projects/recent-sessions`. See [terminal lifecycle](../../docs/terminals.md). |
| Inspection | [Diagnostics](src/features/diagnostics.ts) owns health, task disk and the mutating sweep. |
| Maintenance | [App update](src/features/app-update.ts) separates status, channel, check, apply and explicit switch-back. [Deploy](src/features/deploy.ts) tracks builds, UI acknowledgements, pending counts and restart requests. Neither is a CLI package update. |

## Registry and project lifecycle

[Registry reads](src/project-registry.ts) resolve `.meridian/projects.json` from `USERPROFILE` then `HOME`. Missing, unreadable, invalid JSON or malformed rows produce an unavailable error (HTTP 503 on list). An empty array is a valid, empty list. Reads strip retired fields immediately. If cleanup cannot take the lock or write the file, the Bridge logs a warning, returns the validated rows and retries on the next read. Do not turn corruption into a fresh registry. Runtime reads it for admission, while [RegistryWriter](src/registry-writer.ts) serializes writes in-process and takes a [file lock](src/registry-lock.ts) across writers. A lock owner is identified by metadata, not merely file age. Retry after contention. Writes run migrations and validation, back up the prior contents, then rename a temporary replacement. After-commit work can fail after the list changed.

[Scaffolding](src/projects.ts) checks normalized folder identity and project key before filesystem work and again under the writer lock. New directories must be direct children of the configured project root and match the name. Missing templates supply `AGENTS.md`, `TECHNICAL-GUIDE.md`, `USER-GUIDE.md`, `.gitignore` and a local `current-work.md`. No feature map or changelog is generated by this path. A new repository starts on `main`. An existing checkout keeps existing templates, can have an obsolete session-start watcher removed from clean settings, and may receive a scoped seed commit. A refused commit can leave seed files for manual review. New local work records in existing checkouts use Git's local exclude file.

[GitHub integration](src/github.ts) checks the local CLI, validates names and destinations, and can use Git for a clone when appropriate. A clone also passes through `seedCheckout`. The local project and optional remote creation are not one transaction: a returned `githubWarning` can mean registration succeeded but publishing did not. Inspect the registered row, `git remote -v` locally and the remote repository before retrying; never include credential-bearing URLs in reports.

Do not conflate closing a workspace, removing a registry row and deleting the project. The Tasks sidebar requests `deleteFiles: false`. The destructive Settings path checks ownership of the main checkout and linked worktrees, protects overlapping projects and applies a grace check to recently registered folders. It can remove linked copies beyond the root. It commits the registry change before filesystem removal; a partial failure can leave folders after the row disappeared. These checks are **not** a backup or a guarantee that work is committed. See [registry route tests](src/registry-routes.test.ts), [scaffold tests](src/projects.scaffold.test.ts) and [GitHub tests](src/github.test.ts).

## Diagnosing failures

Activity freshness remains unknown because the Bridge no longer samples terminal screens. Use the [sanitized report](src/diagnostics.ts) to separate missing or different build stamps, stale sources, unsupported probes and service failures. A 403 on bootstrap usually points to an origin or proxy mismatch; a 401 on ordinary API traffic points to a rejected credential. A 409 may be a stale revision or a blocked operation: read the response and current state before trying again. Check a body-size refusal at the relevant handler rather than raising every limit. For a new feature, cover both accepted and refused requests, proxy isolation and shutdown in [routing tests](src/features/routing.test.ts) and [server tests](src/server.test.ts).
