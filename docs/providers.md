# Accounts, usage, models, CLI updates and Insights

How Meridian knows which provider account a CLI runs under, how much quota each account has left, which
models each CLI offers and starts on, how the host's CLIs are updated, and how usage and worker status are
recorded. Everything here lives in the Bridge (Node, port 8740) and the UI; the Runtime only starts the
processes the Bridge forwards to it. Written for `docs/`, so every link is relative to that folder.

## Map

| Area | Bridge owner | Routes | UI surface |
|---|---|---|---|
| Accounts | [`account-types.ts`](../apps/bridge/src/account-types.ts), [`account-store.ts`](../apps/bridge/src/account-store.ts), [`account-api.ts`](../apps/bridge/src/account-api.ts), [`account-auth.ts`](../apps/bridge/src/account-auth.ts), [`account-enrollment.ts`](../apps/bridge/src/account-enrollment.ts), [`codex-home.ts`](../apps/bridge/src/codex-home.ts), [`pty-start.ts`](../apps/bridge/src/pty-start.ts) | `GET /accounts`, `PUT /accounts/policy` | Settings → Accounts ([`AccountSettings.tsx`](../apps/ui/src/settings/AccountSettings.tsx)); Account field of New terminal ([`NewTerminalDialog.tsx`](../apps/ui/src/mc/NewTerminalDialog.tsx)) |
| Usage | [`usage/roster.ts`](../apps/bridge/src/usage/roster.ts) | `GET /usage`, `POST /usage/refresh` | Quota strip at the foot of the Terminals screen ([`UsageStrip.tsx`](../apps/ui/src/mc/UsageStrip.tsx), [`usageRoster.ts`](../apps/ui/src/mc/usageRoster.ts)) |
| Profiles | [`profiles.ts`](../apps/bridge/src/profiles.ts), [`profiles-routes.ts`](../apps/bridge/src/profiles-routes.ts), [`live-harness-models.ts`](../apps/bridge/src/live-harness-models.ts) | `GET /profiles`, `PUT /profiles` | No editor; read by the rail, New terminal and tile titles ([`transport/profiles.ts`](../apps/ui/src/transport/profiles.ts)) |
| Models | [`model-defaults-policy.ts`](../apps/bridge/src/model-defaults-policy.ts), [`model-inventory.ts`](../apps/bridge/src/model-inventory.ts), [`model-family.ts`](../apps/bridge/src/model-family.ts), [`model-fleet.ts`](../apps/bridge/src/model-fleet.ts), [`model-defaults-apply.ts`](../apps/bridge/src/model-defaults-apply.ts), [`codex-models.ts`](../apps/bridge/src/codex-models.ts), [`models-catalog.ts`](../apps/bridge/src/models-catalog.ts) | `GET /models/inventory`, `POST /models/inventory/refresh`, `PUT /models/defaults`, `GET /models/catalog`, `GET /models/codex`, `GET\|PUT /models/policy` | Settings → Updates → Models and Defaults ([`fleet/FleetPanel.tsx`](../apps/ui/src/fleet/FleetPanel.tsx)); every model picker ([`models/registry.ts`](../apps/ui/src/models/registry.ts), [`chat/ChatModelPicker.tsx`](../apps/ui/src/chat/ChatModelPicker.tsx), [`models/ProviderModelPicker.tsx`](../apps/ui/src/models/ProviderModelPicker.tsx)) |
| CLI updates | [`cli-updates.ts`](../apps/bridge/src/cli-updates.ts), [`cli-update-providers.ts`](../apps/bridge/src/cli-update-providers.ts) | `GET /cli-updates`, `POST /cli-updates/refresh`, `POST /cli-updates/run` | Settings → Updates → Update CLIs ([`cliUpdates/CliUpdatesPanel.tsx`](../apps/ui/src/cliUpdates/CliUpdatesPanel.tsx)); the updates button in the Projects & Tasks sidebar foot ([`chat/UpdatesIndicator.tsx`](../apps/ui/src/chat/UpdatesIndicator.tsx)) |
| Insights | [`insights/`](../apps/bridge/src/insights/), [`features/insights.ts`](../apps/bridge/src/features/insights.ts) | `GET /insights/{overview,models,work,usage,quality}`, `POST /insights/collect` | Insights button in the title bar ([`InsightsWorkspace.tsx`](../apps/ui/src/InsightsWorkspace.tsx), [`insights/`](../apps/ui/src/insights/)) |
| Worker activity | [`worker-activity.ts`](../apps/bridge/src/worker-activity.ts), [`observed-activity.ts`](../apps/bridge/src/observed-activity.ts), [`features/worker-activity.ts`](../apps/bridge/src/features/worker-activity.ts) | `GET\|POST /worker-activity` | Compatibility API and local tools only |

Every route is declared once in [`routes-table.ts`](../apps/bridge/src/routes-table.ts) and claimed by one
feature in [`features/routing.ts`](../apps/bridge/src/features/routing.ts). All of them require the cockpit
bearer token except the worker-activity report path described below.

## Storage

The app-data folder is `%APPDATA%\com.smelterlabs.meridian` unless `MERIDIAN_APP_DATA` names another
([`config.ts`](../apps/bridge/src/config.ts)). The Bridge will not start when neither is set.

| File | Owner | What | Write discipline |
|---|---|---|---|
| `accounts/policy.json` | `AccountStore` | Account policy document (`schemaVersion: 1`, `revision`, `enabled`, two provider policies) | Revisioned; a stale `expectedRevision` is refused with 409 and the current policy |
| `accounts/health.json` | `AccountStore` | Per-account `state`, `checkedAt`, `resetAt`, `identityVerified` | Written by identity probes |
| `profiles.json` | `ProfilesStore` | Profile document `{ revision, profiles, defaultFleet }` | Revisioned; seeded from the shared baseline when missing; missing harnesses back-filled |
| `model-inventory.json` | `createModelInventoryService` | Last refresh per harness, `known` ids per live harness, `pending` supersessions | Temp file then rename |
| `model-changes.json` | `model-defaults-apply.ts` | What refreshes and default changes rewrote, newest first, capped at 50 | Temp file then rename |
| `models-catalog.json` | `ModelsCatalog` | OpenCode provider catalogue (Zen, OpenRouter, Nous), stripped to picker fields | Serves stale on fetch failure |
| `insights/usage-facts.jsonl` (+ archive segments, `.lock` directory) | `FactsStore` | Normalised token-usage facts, 400-day retention | Directory lock owned by the Insights worker |
| `insights/collector-checkpoint-<harness>[--<source>].json` | `ingest.ts` | Byte offsets per collector source | Renamed into place after the facts append |
| `worker-activity.json` | `createWorkerActivityStore` | Activity rows (max 64 sessions, 1 MiB file) | Rows reload stale, never fresh |
| `pm-token` | read by `server.ts` | Optional second credential for activity begin/confirm | Absent means those operations fail closed |
| `<project>/docs/model-performance.jsonl` | read only by [`insights/store.ts`](../apps/bridge/src/insights/store.ts) | PM assessments (`meridian-model-performance/v1`), 20 MB read cap | Append-only by convention; corrections use `supersedes` |

Browser-side keys: `meridian.seenProviderModels.v1` (new-model badge), `meridian.fastMode.<cli>` (Fast switch),
`meridian.usageStrip.open` (quota detail open), `meridian.model-picker.<harness>` (picker collapse state),
`meridian.account.seatChoice.<folder>` (a per-folder Account pick).

Outside app-data, the Bridge reads but never writes: each account home's `.credentials.json`,
`oauth-token.txt`, `auth.json` and `models_cache.json`; Muse's `settings.json`; OpenCode's global `auth.json`;
and the session logs the Insights collectors read.

## Accounts

**The account set is fixed in code.** There are six account ids, two Codex and four Claude
(`KNOWN_ACCOUNTS` in [`account-types.ts`](../apps/bridge/src/account-types.ts)). Each binds to one folder
under the user profile (see `ACCOUNT_HOME_NAMES` in [enrollment](../apps/bridge/src/account-enrollment.ts)).
A folder that
does not exist leaves its account unbound. Adding an account means a new id, a home name, a UI row
(`ACCOUNT_ROWS` in `AccountSettings.tsx`) and the validators; the browser can never supply a path.

**Binding.** [`account-auth.ts`](../apps/bridge/src/account-auth.ts) admits a home only under the allowlisted
roots (the user profile and app-data), refuses symlinked ancestors, and freezes the folder's identity in a
lease ([`codex-home.ts`](../apps/bridge/src/codex-home.ts)) that is rechecked at every use, so a swapped
folder fails closed. Discovery reruns on each identity refresh, so a home created later is picked up without
a restart.

**Identity.** `GET /accounts` first refreshes identities: for each bound account not verified in the last
five minutes it runs `claude auth status` or `codex login status` with that home (20-second timeout) and
records `ready`, `login_required` or `temporary_failure`. The CLI is `MERIDIAN_CLAUDE_CLI` /
`MERIDIAN_CODEX_CLI`, else the npm shim in `%APPDATA%\npm`, else `~\.local\bin\<cli>.exe`, else `PATH`.
The refresh is skipped silently while a CLI update runs. The response is audited for secrets and paths
before it is sent (`auditSecretFree`).

**Policy.** One document for both providers: a `primary` per provider, a `fallbackOrder`, an
`automaticFallback` flag, and a global `enabled` switch (default off with the built-in primary for each provider).
`PUT /accounts/policy` validates the whole body in `validatePolicySavePayload` and
refuses `automaticFallback: true` for Claude. Turning `enabled` on is refused with 409 unless every selected
account is bound and identity-verified. Nothing reads `fallbackOrder` or `automaticFallback` at launch:
automatic fallback is not implemented, and the UI shows it as unavailable.

**Where the account is applied.**

- *Terminal tiles.* The UI resolves the account (`resolveAccountId` in
  [accountChoice.ts](../apps/ui/src/mc/accountChoice.ts)): the explicit pick, then the policy primary
  (only when `enabled` is on, `policyPrimaryFor` in [`shared/seat-launch.js`](../shared/seat-launch.js)), then
  the provider default, then the first account. The Bridge then turns `account_id` (or a profile's
  `accountRef`) into `CLAUDE_CONFIG_DIR` or `CODEX_HOME` on `POST /pty/start`
  ([`pty-start.ts`](../apps/bridge/src/pty-start.ts)). An unknown, unbound or wrong-provider account refuses
  the start; no account requested means the CLI's own default home.
- *Project chat and task sessions* look up the provider's policy `primary` without testing `enabled`
  (`resolveAccountEnv` in [`project-chat.ts`](../apps/bridge/src/project-chat.ts)). A saved primary change
  stamps older rows so a reopened conversation is not resumed under the other account.
- A saved policy applies to the next Open or Restart; open tiles keep their account. The settings window
  fires `meridian:accounts-changed` so the rail's cached policy updates at once.

**Claude long-lived tokens.** When a Claude home holds `oauth-token.txt`, its value is passed as
`CLAUDE_CODE_OAUTH_TOKEN` and any inherited token is removed. Every Claude start also gets
`DISABLE_AUTOUPDATER=1`, because Settings → Updates is the only updater for tile CLIs.

## Usage

`GET /usage` returns one meter per known account plus a near-cap reading per profile
([`usage/roster.ts`](../apps/bridge/src/usage/roster.ts)). Claude reads the OAuth access token from the
home's `.credentials.json` and calls the provider's OAuth usage endpoint; Codex reads `auth.json` and calls
the ChatGPT usage endpoint. Each call has a 10-second timeout; Claude calls are spaced two seconds apart.

- Results are cached five minutes. `POST /usage/refresh` bypasses the cache; concurrent refreshes share one
  run, but there is no minimum interval.
- A failed fetch keeps the last good reading as `stale` with a note; with no earlier reading the status is
  `unknown` or `needs_login`. A window the provider did not report is listed in `unknownWindows`: absent is
  never 0%.
- A Claude home that holds `oauth-token.txt` cannot read usage; its meter is `unknown` with the note
  "year token cannot read usage".
- Near cap is weekly ≥ 90% or five-hour ≥ 95%. A profile on a local model has no window and is never near
  cap. A profile without an `accountRef` is measured against the policy primary.

The quota strip loads on mount and every five minutes while the Terminals screen is active. Chip states are
words, not glyphs: `ok`, `near cap`, `capped`, `stale`, `error`, `login required`, `unknown`.

## Profiles

A profile carries `id`, `label`, `harness`, `model`, `effort`, `accountRef`, `fallbackProfileId`, `rank`,
and optionally `standby`, `capabilities` and `limits`
([`profiles.ts`](../apps/bridge/src/profiles.ts)). Rules checked on every save: ids match
`^[a-z0-9][a-z0-9-]{0,63}$`; `rank` is a unique integer ≥ 1 among non-standby profiles; a fallback names an
existing profile and forms no cycle; the model must be allowed for the harness. `PUT /profiles` takes
exactly `revision`, `profiles` and `defaultFleet`.

The profile whose id is the harness name is that harness's **default**: Settings → Updates → Defaults
writes it, and the New terminal dialog starts on its model. `GET /profiles` adds `liveModels.muse`, the
model Muse will really run, read from its own `settings.json`, because Meridian passes Muse no model flag.

## Models

**One table.** [`shared/models.json`](../shared/models.json) holds, per harness, the accepted effort tiers,
the static catalogue in picker order, aliases, `selectable: false` for readable-but-unoffered ids, and the
`legacy` map from retired ids to current ones. [`shared/coding-model-policy.json`](../shared/coding-model-policy.json)
holds the launch default per harness and the paid Fast-lane flags; the Runtime reads it too. Legacy ids are
upgraded in one place, `legacyModelUpgrade`, applied on `/pty/start` and when a registry row is written.
Display names go through [`shared/model-display.js`](../shared/model-display.js); canonical
`<provider>:<modelId>` values are never reformatted for storage or flags.

**Inventory.** `POST /models/inventory/refresh` reads three CLIs live and uses the static catalogue for the
other three ([`model-inventory.ts`](../apps/bridge/src/model-inventory.ts)):

| Harness | Source | How |
|---|---|---|
| Codex | live | For each bound Codex account, the npm-installed `codex app-server --stdio` with that `CODEX_HOME`, `initialize` then every page of `model/list`, 20 s per account, accounts in parallel ([`codex-models.ts`](../apps/bridge/src/codex-models.ts)). A failed probe falls back to that home's `models_cache.json`. A `-900k` variant is added for each family the static list offers one for. |
| Grok | live | `~\.grok\bin\grok.exe models`, 30 s, with its self-updater disabled |
| Antigravity | live | `%LOCALAPPDATA%\agy\bin\agy.exe models`, 30 s |
| Claude, OpenCode, Muse | static | `shared/models.json` |

A live read that fails, times out or returns nothing falls back to the static list and says why in
`error`. Grok and Antigravity live reads are Windows-only. Retired ids are filtered from what the routes
return.

**Supersession.** For a live harness, an id not seen before that is the highest version of its family
(`parseModelFamily` in [`model-family.ts`](../apps/bridge/src/model-family.ts): the first all-numeric token
is the version, the rest is the family) supersedes every lower version of that family. The first refresh only
seeds `known`; later refreshes queue supersessions in `pending` until applied. Applying rewrites every profile
and every registry worker on the old id, records the change in `model-changes.json`, and then acknowledges
it, so each new model moves defaults once. A CLI update run triggers a refresh when it finishes.

**Defaults.** `PUT /models/defaults` takes exactly `{ harness, model, effort }`, checks the model against the
inventory plus known ids and the effort against the model, rewrites the default profile and the workers that
were on the old default, and logs the change. Refresh and set-default are serialised through one queue.

**Other model routes.**
- `GET /models/catalog` serves the OpenCode provider catalogue: Zen from the Runtime's `opencode models`
  joined with the models.dev cache, OpenRouter's public list, and Nous with the key from OpenCode's
  `auth.json` (unavailable without it). 15-minute TTL, 5-second floor on forced refresh, 10 s per provider,
  stale on failure.
- `GET /models/codex` merges the bound accounts' `models_cache.json` files without probing.
- `GET /models/policy` returns the defaults view derived from profiles; `PUT /models/policy` always answers
  409 and points at `PUT /profiles`.

**Where pickers read.** The UI primes the inventory and the Codex list once at load
([`fleetInventoryClient.ts`](../apps/ui/src/models/fleetInventoryClient.ts),
[`codexModelsClient.ts`](../apps/ui/src/models/codexModelsClient.ts)); Settings → Updates publishes each
snapshot it accepts, so its Refresh updates the pickers without a reload. The chat model picker is built by
the Bridge from the stored inventory (`buildModels` in `project-chat.ts`).

## CLI updates

Six installations, each with a fixed location and update method (`CLI_PROVIDERS` in
[`cli-update-providers.ts`](../apps/bridge/src/cli-update-providers.ts)):

| CLI | Kind | Installation |
|---|---|---|
| Claude | npm | `@anthropic-ai/claude-code` under the `%APPDATA%\npm` prefix |
| Codex | npm | `@openai/codex` under the `%APPDATA%\npm` prefix |
| OpenCode | npm | `@opencode/cli` (V2) or the older `opencode-ai`, under a fixed Node prefix in `%LOCALAPPDATA%`; a V1 install is migrated to V2 |
| Grok | self-update | `~\.grok\bin\grok.exe` |
| Antigravity | self-update | `%LOCALAPPDATA%\agy\bin\agy.exe` |
| Muse | muse | `%LOCALAPPDATA%\Programs\muse`, with its own update lock |

Detection is Windows-only; any other platform reports every row `unsupported` ("Windows host only"). An
`OPENCODE_BIN` or `MUSE_BIN` override marks that row unsupported for central updates.

**Rules** ([`cli-updates.ts`](../apps/bridge/src/cli-updates.ts)):
- Updates run only on request, one CLI after another, host-wide. `POST /cli-updates/run` takes optional ids
  (default: all) and answers 202 with the job snapshot; the UI polls `GET /cli-updates` every second.
- A run is refused (409) while another run, a discovery, or a terminal start is in flight, and after any
  `/pty/start` whose outcome the Bridge could not confirm, until the Bridge restarts (`pty_start_uncertain`).
- Per CLI, the update is skipped as `busy` when the Runtime reports a live tile of that harness, when the
  Runtime's session list cannot be read, when another process runs from that installation (Windows process
  scan), or when Muse's update lock exists.
- While a run is active, `/pty/start`, `/models/catalog` and `POST /opencode/models` answer 503 and inventory
  writes answer 409.
- After each update the version is read again; an unchanged version is `current` ("No version change").
- For the three npm CLIs, the npm registry's `latest` is looked up (4-second timeout, cached 30 minutes,
  last known value kept on failure) to fill `latestVersion` and `updateAvailable`. Grok, Antigravity and Muse
  never report `updateAvailable`.

## Insights

Two data sets answer five read-only views (overview, models, work, usage, quality;
[`insights/contract.ts`](../apps/bridge/src/insights/contract.ts)):

- **Assessments**: each registered project's `docs/model-performance.jsonl`, loaded read-only with
  supersession chains resolved ([`insights/store.ts`](../apps/bridge/src/insights/store.ts),
  [`insights/records.ts`](../apps/bridge/src/insights/records.ts)). The rubric is
  [`specs/2026-10-03-insights-and-scoring.md`](specs/2026-10-03-insights-and-scoring.md).
- **Usage facts**: token counts read from each CLI's own session logs by per-harness collectors
  ([`insights/collectors/`](../apps/bridge/src/insights/collectors/), capabilities in
  [`CAPABILITIES.md`](../apps/bridge/src/insights/collectors/CAPABILITIES.md)). Claude, Codex and
  Antigravity record tokens; Grok records models and times but no tokens; OpenCode and Muse record nothing
  usable.

Queries and collection run in a separate Node worker process ([`insights/worker-host.ts`](../apps/bridge/src/insights/worker-host.ts))
with a 10-second query budget; a busy worker answers "Insights are busy." Collection runs once at Bridge
start and on `POST /insights/collect`; reading a view never collects. A usage event is attributed to a
project and seat only when its working folder is inside a worker folder registered in `projects.json`
(`matchWorktree` in [`collectors/util.ts`](../apps/bridge/src/insights/collectors/util.ts)); anything else is
kept unattributed. Prompt and reply text are never stored. Views flag data more than 24 hours old as stale,
call groups under five samples small, and page at 50 rows (200 max).

## Worker activity and observed status

These are compatibility APIs, not the source of the Tasks sidebar. The current terminal rail has no worker status badges, reviewer assignments or activity polling.

- **Reported rows** ([`worker-activity.ts`](../apps/bridge/src/worker-activity.ts)). `POST /worker-activity`
  with `op: "begin"` needs the cockpit token and the separate PM credential (`x-meridian-pm-token`, from the
  app-data `pm-token` file) and a live session id. `op: "report"` accepts `working`, `needs-input` and
  `ready` from a per-execution report token; `ready` needs evidence containing a commit hash and is stored
  as "Submitted · activity unverified" until a PM `confirm`. Rows are bound to task, execution and revision;
  rows for dead sessions are pruned on each write.
- **Observed screen** ([`observed-activity.ts`](../apps/bridge/src/observed-activity.ts)). Once the first
  request for these observations arrives, the Bridge reads live terminal screens and classifies the
  bottom 15 rows: completion lines end a turn, busy markers mean Working (held 2.5 s across repaints), a
  tile seen working that goes quiet is Done until its next turn, and only a failed read is Unknown. This
  memory is lost on a Bridge restart.

The status reporter and terminal observers are separate from the current [task review engine](chat.md#9-review-engine-taskreviewrunner).




## Invariants

- The browser never names a credential path or an account home; it names an account id, and the Bridge
  resolves it from the allowlist.
- Keep credential values and private home paths out of account responses; the account handlers audit
  those responses before returning them.
- `shared/models.json` is the only model table; a retired id is upgraded only by `legacyModelUpgrade`.
- A supersession moves saved defaults once, when the new model is first seen; later manual choices stick.
- Open tiles are never restarted by an account, default or CLI change; the change applies at the next
  Open or Restart.
- An absent usage window is unknown, never zero.
- CLI updates never run while a terminal start is in flight or with a tile open on that installation.
- Insights never collects on read and never stores prompt or reply text; assessments are read-only.

## Gotchas

- **Check the active account.** The routing switch affects tile defaults but does not gate the project chat policy lookup.
- **`GET /accounts` is not free.** It may spawn up to six CLI status probes (20 s each) when identities
  are more than five minutes old.
- **The sidebar Recheck writes.** The updates button's Recheck calls `POST /models/inventory/refresh`, which
  can rewrite defaults when it finds a new model, and it does not update the tile pickers' cached list
  (only Settings → Updates publishes it).
- **Usage Refresh has no minimum interval.** Repeated refreshes can call the providers again; Claude requests run two seconds
  apart.
- **The first inventory refresh supersedes nothing**; it only records what exists.
- **One uncertain start blocks updates until restart.** A `/pty/start` that errored at the proxy leaves
  `pty_start_uncertain` set until the Bridge restarts.
- **`PUT /profiles` is capped by the ingress body limit** (64 KiB by default, `MERIDIAN_BRIDGE_MAX_BODY_BYTES`),
  not by the route's own 1 MiB limit.
- **Insights attributes only to registered worker folders.** Usage from a project root or a task copy is
  stored unattributed.
- **Windows assumptions.** CLI update detection, Grok and Antigravity model reads, and the process scan are
  Windows-only; the app-data path needs `APPDATA` or `MERIDIAN_APP_DATA`.

## Tests

| Area | Bridge | UI |
|---|---|---|
| Accounts | `account-api`, `account-auth`, `account-enrollment`, `account-store`, `project-chat-accounts` | `AccountSettings`, `accountClient`, `mc/accountChoice` |
| Usage | `usage/roster` | `mc/UsageStrip`, `mc/usageRoster`, `mc/usageRosterCapped`, `transport/usage` |
| Profiles | `profiles`, `profiles-routes`, `live-harness-models` | `transport/profiles` |
| Models | `model-defaults-policy`, `model-defaults-apply`, `model-family`, `model-fleet`, `model-inventory`, `codex-models`, `models-catalog`, `model-display`, `server.model-fleet` | `fleet/FleetPanel`, `fleet/controller`, `models/*`, `mc/modelDisplayName`, `chat/ChatModelPicker`, `transport/modelFleet` |
| CLI updates | `cli-updates`, `cli-update-providers`, `server.cli-updates` | `cliUpdates/CliUpdatesPanel`, `cliUpdates/controller`, `chat/UpdatesIndicator`, `transport/cliUpdates` |
| Insights | `insights/*`, `server-insights`, `server-insights-routes` | `InsightsWorkspace`, `insights/InsightsView`, `insights/export`, `insights/filters`, `transport/insights` |
| Worker activity API | `worker-activity.*`, `observed-activity`, `seat-activity` | No current worker controls |
