# @meridian/bridge

The Node host on `127.0.0.1:8740`. It serves the built UI, proxies the runtime's HTTP routes and
terminal WebSocket, and owns the pieces the runtime does not: profiles, accounts and their
credential homes, usage meters, the worker add/prepare/cancel/remove flow and the seat-eligibility
save. One new feature over the previous Bridge: account injection on `POST /pty/start`.

```
pnpm --filter @meridian/bridge typecheck
pnpm --filter @meridian/bridge test
pnpm --filter @meridian/bridge build     # writes dist/
pnpm --filter @meridian/bridge start     # node dist/index.js
pnpm --filter @meridian/bridge dev       # tsx src/index.ts
```

## Routes

Every route except `GET /health` and `GET /token-bootstrap` requires `Authorization: Bearer <daemon-token>`.

| Route | Owner | Notes |
|---|---|---|
| `GET /` and any non-API path | bridge | Static files from the UI dir with SPA fallback to `index.html`; 503 when the UI is not built |
| `GET /health` | bridge | `{service, version, sha: null, ready, ui: {served, dir}, runtime}` |
| `GET /token-bootstrap` | bridge | Hands the daemon token to a same-origin loopback page (loopback peer + loopback Host + allowlisted Origin or `Sec-Fetch-Site: same-origin`); 403 otherwise |
| `GET /accounts` | bridge | `{policy, accounts}`; refreshes account identity (runs `claude auth status` / `codex login status` per home, 5-minute staleness) |
| `PUT /accounts/policy` | bridge | Revisioned account policy save (`{expectedRevision, policy}`), 409 on conflict |
| `GET /profiles`, `PUT /profiles` | bridge | `{revision, profiles, defaultFleet}`; PUT carries the current `revision`, 409 with the live document on conflict |
| `GET /models/policy` | bridge | View derived from the profile document: `{state:"active", revision, harnesses, baseline}`; harness entries carry `worker`, `workerFallback`, `previousWorker` |
| `PUT /models/policy` | bridge | Always 409 `policy is derived from profiles; PUT /profiles` |
| `GET /models/catalog[?refresh=1]` | bridge | OpenCode Zen (via the runtime's `/opencode/models`), OpenRouter and Nous Portal model lists, cached 15 min |
| `GET /models/inventory` | bridge | Stored live/static model inventory per harness, saved launch defaults, and recent model changes (`ModelFleetSnapshot`) |
| `POST /models/inventory/refresh` | bridge | Re-reads live CLI/cache inventories, applies supersessions to profiles and worker rows, and returns the updated snapshot |
| `PUT /models/defaults` | bridge | Sets a harness default (`{harness, model, effort}`), moves following worker seats, and returns the updated snapshot |
| `GET /usage`, `POST /usage/refresh` | bridge | One meter per known account fetched with the credentials in its home, plus a near-cap reading per profile; cached 5 min |
| `GET /projects` | bridge | The registry file's rows, shaped as the runtime shapes them; 503 with `code: project_registry_unavailable` when unreadable |
| `POST /projects/reload` | bridge | `{ok: true, projects}` with the same rows (the file is re-read on every `GET`, so there is nothing to invalidate) |
| `GET /projects/workers?projectFolder=` | bridge | Seats, fleet order and disabled list for one project |
| `POST /projects/workers/add` | bridge | Reserve a number, create the `slot/wN` worktree, run seat seeding (`.seatinclude` copy, `meridian.yaml` links and `seat.setup`), write the row |
| `POST /projects/workers/prepare` | bridge | Re-seed a seat for a profile's harness and record `lastProfileId` (the seat keeps its own model unless `adoptProfileModel`) |
| `POST /projects/workers/cancel` | bridge | Abort an in-flight add by `operationId` |
| `POST /projects/workers/remove` | bridge | Refuses dirty or unmerged seats; removes the worktree and slot branch, then the row |
| `POST /projects/seat-eligibility` | bridge | Save `{projectFolder, seats:[{id, standby?, reviewer?}]}`. Allow one `"primary"` and one `"backup"` per project. Omission keeps a seat's role, `null` clears it, and an explicit assignment replaces a kept role. Store ordinary seats in request order, followed by the backup and then the primary. |
| `POST /pty/start` | proxy + injection | See below |
| `/pty/*`, `/tiles/*`, `/kanban/*`, `/desk/*`, `/dashboard/*`, `/seats/*`, `/artifacts/*`, `/vault/*`, `/mc/*`, `/dialog/*`, `/external-apps/*`, `/daemon/*`, `/gpus`, `/fleet/*`, `/opencode/*` | proxy | Forwarded verbatim to the runtime with the daemon token, `Origin: <runtime origin>` and `X-Meridian-Client: cockpit`; browser cookies stripped |
| `/projects/upsert`, `/delete`, `/pinned`, `/order`, `/touch`, `/scaffold`, `/fleet`, `/recent-sessions` | proxy | Registry mutations the runtime owns |
| `/termhost-ws?token=<daemon-token>` | proxy (WebSocket) | Byte pipe to the runtime's terminal WebSocket on `127.0.0.1:8850` |

Gone with the factory (never served): the build-ledger, admission, review, board, release-policy
and shutdown routes, `/chat` and the turn routes, `/projects/profile-order`, and the two
`/projects/*` routes that named the old planning roles (the runtime answers 404 for those).

### Account injection on `POST /pty/start`

The UI sends the runtime's usual body (`id`, `program`, `cwd`, `model`, `effort`, ...) plus an
optional `profile_id`. When present, the Bridge loads that profile, takes its `accountRef`,
resolves the account's credential home (validated against the allowlisted roots, never a symlink
or junction) and forwards the body with an added `env` object:

- `program: "claude"` → `env: { CLAUDE_CONFIG_DIR: <home> }`
- `program: "codex"` → `env: { CODEX_HOME: <home> }`

Any other case (no `profile_id`, unknown profile, no `accountRef`, harness mismatch, unbound
account, other programs) forwards the body unchanged and logs the reason at info level. Tokens
and credential file contents are never read for this and never logged.

Account homes are discovered under `%USERPROFILE%`: `.claude`, `.claude-personal2`, `.claude-work`,
`.claude-work2`, `.codex`, `.codex-work1` (the fixed account ids `claude_personal`, `claude_personal_2`,
`claude_work`, `claude_work_2`, `codex_personal`, `codex_work_1`).

## Profile roles

Profiles no longer carry a `role`. Documents written before the planner tile was removed may
still hold planner-role profiles: the store drops those on read, strips the field from the
rest, nulls any fallback that pointed at a dropped profile, and writes the migrated document
back. Fresh seeds create one `<harness>` profile per harness; existing ids on disk are never
renamed.

## State

| State | Location |
|---|---|
| Bearer token | `%APPDATA%\com.smelterlabs.meridian\daemon-token` |
| Profiles | `%APPDATA%\com.smelterlabs.meridian\profiles.json` |
| Account policy and health | `%APPDATA%\com.smelterlabs.meridian\accounts\policy.json`, `health.json` |
| Model catalog cache | `%APPDATA%\com.smelterlabs.meridian\models-catalog.json` |
| Projects and seats | `%USERPROFILE%\.meridian\projects.json` (written under `projects.json.lock`, shared with the runtime) |

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `MERIDIAN_BRIDGE_HOST` | `127.0.0.1` | Bind address |
| `MERIDIAN_BRIDGE_PORT` | `8740` | Bind port |
| `MERIDIAN_APP_DATA` | `%APPDATA%\com.smelterlabs.meridian` | App-data directory (token, profiles, accounts) |
| `MERIDIAN_BRIDGE_MAX_BODY_BYTES` | `65536` | JSON body limit on Bridge-owned routes |
| `MERIDIAN_UI_DIR` | `<repo>/apps/ui/dist` | Directory served at `/` |
| `MERIDIAN_TERMHOST_ORIGIN` | `http://127.0.0.1:8750` | Runtime HTTP origin; the WebSocket target is port 8850 on the same host |
| `MERIDIAN_CLAUDE_CLI`, `MERIDIAN_CODEX_CLI` | npm shim, then `~/.local/bin`, then PATH | CLI used for the account identity probe |
| `CODEX_ALLOWLISTED_ROOTS` | unset | Extra roots (`;`-separated) allowed to hold Codex homes |
