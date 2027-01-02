# Accounts, usage, models and CLI updates

How Meridian knows which provider account a CLI runs under, how much quota each account has left, which
models each CLI offers and starts on, which model servers run on the user's own computer, and how the host's
CLIs are updated. Everything here lives in the
Bridge (Node, port 8740) and the UI; the Runtime only starts the processes the Bridge forwards to it.
Written for `docs/`, so every link is relative to that folder.

## Map

| Area | Bridge owner | Routes | UI surface |
|---|---|---|---|
| Accounts | [`account-types.ts`](../apps/bridge/src/account-types.ts), [`account-store.ts`](../apps/bridge/src/account-store.ts), [`account-api.ts`](../apps/bridge/src/account-api.ts), [`account-auth.ts`](../apps/bridge/src/account-auth.ts), [`account-enrollment.ts`](../apps/bridge/src/account-enrollment.ts), [`codex-home.ts`](../apps/bridge/src/codex-home.ts), [`pty-start.ts`](../apps/bridge/src/pty-start.ts) | `GET /accounts`, `PUT /accounts/policy`, [account actions](#accounts) | Settings → Accounts ([`AccountSettings.tsx`](../apps/ui/src/settings/AccountSettings.tsx)); Account field of New terminal ([`NewTerminalDialog.tsx`](../apps/ui/src/mc/NewTerminalDialog.tsx)) |
| Usage | [`usage/roster.ts`](../apps/bridge/src/usage/roster.ts) | `GET /usage`, `POST /usage/refresh` | Quota strip at the foot of the Terminals screen ([`UsageStrip.tsx`](../apps/ui/src/mc/UsageStrip.tsx), [`usageRoster.ts`](../apps/ui/src/mc/usageRoster.ts)) |
| Profiles | [`profiles.ts`](../apps/bridge/src/profiles.ts), [`profiles-routes.ts`](../apps/bridge/src/profiles-routes.ts), [`live-harness-models.ts`](../apps/bridge/src/live-harness-models.ts) | `GET /profiles`, `PUT /profiles` | No editor; read by the rail, New terminal and tile titles ([`transport/profiles.ts`](../apps/ui/src/transport/profiles.ts)) |
| Models | [`model-defaults-policy.ts`](../apps/bridge/src/model-defaults-policy.ts), [`model-inventory.ts`](../apps/bridge/src/model-inventory.ts), [`model-family.ts`](../apps/bridge/src/model-family.ts), [`model-fleet.ts`](../apps/bridge/src/model-fleet.ts), [`model-defaults-apply.ts`](../apps/bridge/src/model-defaults-apply.ts), [`codex-models.ts`](../apps/bridge/src/codex-models.ts), [`models-catalog.ts`](../apps/bridge/src/models-catalog.ts) | `GET /models/inventory`, `POST /models/inventory/refresh`, `PUT /models/defaults`, `GET /models/new`, `POST /models/new/seen`, `GET /models/catalog`, `GET /models/codex`, `GET\|PUT /models/policy` | Settings → Updates → Models and Defaults ([`fleet/FleetPanel.tsx`](../apps/ui/src/fleet/FleetPanel.tsx)); every model picker ([`models/registry.ts`](../apps/ui/src/models/registry.ts), [`chat/ChatModelPicker.tsx`](../apps/ui/src/chat/ChatModelPicker.tsx), [`models/ProviderModelPicker.tsx`](../apps/ui/src/models/ProviderModelPicker.tsx)) |
| Local models | [`local-models/service.ts`](../apps/bridge/src/local-models/service.ts), [`local-models/adapters/`](../apps/bridge/src/local-models/adapters/), [`local-models/http.ts`](../apps/bridge/src/local-models/http.ts), [`local-models/endpoints.ts`](../apps/bridge/src/local-models/endpoints.ts) | `GET /models/local`, `PUT /models/local/endpoints`; [`local-models/lifecycle.ts`](../apps/bridge/src/local-models/lifecycle.ts), [`local-models/turn-gate.ts`](../apps/bridge/src/local-models/turn-gate.ts): `POST /models/local/plan`, `/apply`, `/cancel`, `GET /models/local/operations`, `GET`/`PUT /models/local/settings` | The Local group of every model picker and select ([`models/localModels.ts`](../apps/ui/src/models/localModels.ts), [`ChatModelPicker.tsx`](../apps/ui/src/chat/ChatModelPicker.tsx), [`ModelOptions.tsx`](../apps/ui/src/models/ModelOptions.tsx)); Settings → Local models ([`LocalModelsSettings.tsx`](../apps/ui/src/settings/LocalModelsSettings.tsx)) |
| CLI updates | [`cli-updates.ts`](../apps/bridge/src/cli-updates.ts), [`cli-update-providers.ts`](../apps/bridge/src/cli-update-providers.ts), [`cli-staged-update.ts`](../apps/bridge/src/cli-staged-update.ts), [`cli-swap.ts`](../apps/bridge/src/cli-swap.ts), [`cli-use.ts`](../apps/bridge/src/cli-use.ts) | `GET /cli-updates`, `POST /cli-updates/refresh`, `POST /cli-updates/run`, `POST /cli-updates/cancel` | Settings → Updates → Update CLIs ([`cliUpdates/CliUpdatesPanel.tsx`](../apps/ui/src/cliUpdates/CliUpdatesPanel.tsx)); the updates button in the Projects & Tasks sidebar foot ([`chat/UpdatesIndicator.tsx`](../apps/ui/src/chat/UpdatesIndicator.tsx)) |

Every route is declared once in [`routes-table.ts`](../apps/bridge/src/routes-table.ts) and claimed by one
feature in [`features/routing.ts`](../apps/bridge/src/features/routing.ts). All of them require a signed-in
browser's cookie or the daemon token ([rules](../TECHNICAL-GUIDE.md#what-meridian-decides-for-a-tool)).

## Storage

The app-data folder is `%APPDATA%\com.smelterlabs.meridian` unless `MERIDIAN_APP_DATA` names another
([`config.ts`](../apps/bridge/src/config.ts)). The Bridge will not start when neither is set.

| File | Owner | What | Write discipline |
|---|---|---|---|
| `accounts/policy.json` | `AccountStore` | Version 2 document with `revision`, `accounts` and two provider policies | Revisioned; a stale `expectedRevision` is refused with 409 and the current policy |
| `accounts/health.json` | `AccountStore` | Per-account `state`, `checkedAt`, `resetAt`, `identityVerified` | Written by identity probes |
| `profiles.json` | `ProfilesStore` | Profile document `{ revision, profiles }` | Revisioned; seeded from the shared baseline when missing; missing harnesses back-filled |
| `model-inventory.json` | `createModelInventoryService` | Last refresh per harness, `known` ids per live harness, `pending` supersessions | Temp file then rename |
| `model-changes.json` | `model-defaults-apply.ts` | What refreshes and default changes rewrote, newest first, capped at 50 | Temp file then rename |
| `local-endpoints.json` | `LocalEndpointStore` | Model servers the user added: `{ version, endpoints: [{ id, name, baseUrl, apiKeyEnv }] }`. Never a key | Atomic replace; an invalid row is skipped on read |
| `local-models-seen.json` | `LocalModelCatalog` | What each local server listed when it was last seen running: `{ version, rows: { <row id>: { providerSlug, name, models } } }` | Atomic replace; a row's entry goes when the row does |
| `local-model-commands.json` | `LocalModelCommandStore` | Start and stop commands per server row and model: `{ version, commands: [{ endpointId, model, start, stop, group, conflictPort }] }`, each program `{ executable, args }` | Atomic replace; an invalid entry is skipped on read and runs nothing; a row's entries go when the row does |
| `local-model-settings.json` | `LocalModelSettingsStore` | `{ version, oneModelPerServer }` | Atomic replace; a missing or unreadable file means the defaults |
| `seen-models.json` | `SeenModelsStore` | Which models of the coding CLIs have been seen: `{ seen: { "<provider>:<id>": <when> }, seededProviders: [...] }`. One list for every device | Atomic replace; a missing or unreadable file is filled in from the current lists without announcing any model |
| `models-catalog.json` | `ModelsCatalog` | OpenCode provider catalogue (Zen, OpenRouter, Nous), stripped to picker fields | Serves stale on fetch failure |

Browser-side keys: `meridian.fastMode.<cli>` (Fast switch),
`meridian.usageStrip.open` (quota detail open) and `meridian.model-picker.<harness>` (picker collapse state).

Outside app-data, the Bridge reads but never writes: each account home's `.credentials.json`,
`oauth-token.txt`, `auth.json` and `models_cache.json`; Muse's `settings.json`; and OpenCode's global `auth.json`.

## Accounts

**Roster.** `GET /accounts` returns `{policy, accounts, singleLoginProviders, launchAccounts}`. Group `accounts` by
`provider` (Claude or Codex). Each row has a stable `id`, display `label` and the four health fields above.
A new installation has the two standard CLI homes. The first read of a version-one policy imports all
six legacy ids with their original home mappings, health, revision, primary and fallback choices.
The former `enabled` flag is ignored. For compatibility the wire policy retains `schemaVersion: 1` and
returns `enabled: true`. A client can omit `enabled` on save.

The read first checks the sign-in of every account whose last check no longer stands, side by side, and
answers when the checks have ended. A passing check stands for five minutes and a failed one (signed out,
or no answer from the CLI) for one minute. Callers that arrive during a round share it. Up to six
automatic checks run at once. Before routing new work to a fallback, the Bridge retries a failed
primary sign-in check even within that minute. Launches share a two-second wait for that retry.
The accounts read still waits for the full result. A hold from a refused request still takes precedence.

**Account actions.** Send JSON to these authenticated POST routes. Roster edits return
`{ok, id, policy}`. Refresh the roster on success or a revision conflict. Sign-in and verification
return `{ok, account}`. Use the returned `identityVerified` to determine sign-in status.

| Route | Body | Effect |
|---|---|---|
| `/accounts/add` | `{expectedRevision, provider, label}` | Creates an id with a random suffix. The account starts outside the fallback order. |
| `/accounts/rename` | `{expectedRevision, id, label}` | Changes only the name. Labels are 1–64 characters without surrounding whitespace, paths or secrets. |
| `/accounts/remove` | `{expectedRevision, id}` | Removes the binding and any fallback reference. Select another primary first. A saved terminal profile referencing the account blocks removal with HTTP 400, `code: "account_in_use"` and safe profile IDs in `profileIds`. Credential files remain on the host. |
| `/accounts/sign-in` | `{id}` | Creates the home if missing, runs `claude auth login` or `codex login` on the host for up to three minutes, then verifies. |
| `/accounts/verify` | `{id}` | Checks just this account immediately, bypassing cached health. |

The Bridge chooses the home under the user profile. Legacy ids retain their original names and new
ones use `.meridian-<id>`. The browser never supplies a path, executable or login credentials.

**Single-login status.** [Read-only detection](../apps/bridge/src/single-login.ts) uses the same executable
lookup as chat and reports `{provider, installed, authentication}` for OpenCode, Grok, Antigravity and Muse.
`configured` means the local CLI file contains a recognized credential field with a value. A missing or
empty store is `missing`. Unreadable or unfamiliar formats are `unknown`. Installation and credentials
are independent. These checks do not start a CLI, validate a session online or expose account details.

**Binding.** [`account-auth.ts`](../apps/bridge/src/account-auth.ts) admits a home only under the allowlisted
roots (the user profile and app-data), refuses symlinked ancestors, and freezes the folder's identity in a
lease ([`codex-home.ts`](../apps/bridge/src/codex-home.ts)) that is rechecked at every use, so a swapped
folder fails closed. Discovery reruns on each identity refresh, so a home created later is picked up without
a restart.

**Identity.** `GET /accounts` first refreshes identities: for each bound account not verified in the last
five minutes, or found signed out or unreachable at least a minute ago, and not held out by a limit or a refused
payment (a home found just now is always checked), it runs `claude auth status` or `codex login status` with that home (20-second timeout) and
records `ready`, `login_required` or `temporary_failure`. On Windows a timed-out command shim gets up to
two additional seconds for process-tree cleanup. The CLI is `MERIDIAN_CLAUDE_CLI` /
`MERIDIAN_CODEX_CLI`, else the npm shim in `%APPDATA%\npm`, else `~\.local\bin\<cli>.exe`, else `PATH`.
The refresh is skipped silently while an update that needs its CLI free holds starts (`holdsStarts`). The response is audited for secrets and paths
before it is sent (`auditSecretFree`).

**Policy.** `PUT /accounts/policy` takes `{expectedRevision, policy}`. Each provider has one `primary`,
an ordered `fallbackOrder` and an `automaticFallback` flag. All references must be distinct registered ids
of that provider. A changed provider needs a bound, verified primary and, when automatic fallback is set,
verified fallbacks. Choosing **Use as fallback** enables automatic rollover for that provider. Removing
the last active fallback turns it off. Accounts outside the active order are available for manual use.
In Settings → Accounts, choosing **Make primary** leaves `automaticFallback` as it was. When it is on, the
previous verified primary is kept as first fallback
(never silently dropping it to Manual only; an unavailable one is skipped until it recovers), confirms
that every project uses the new primary from the next message, shows which account is in use now (and
why when rolled over), lists the rollover order (warning when no fallback is chosen or none is available),
and displays each account's real state (**Ready**, **Limit reached**, **Payment refused**, **Signed out**).

`launchAccounts` maps each provider to its effective default. With automatic failover on, the Bridge
checks the primary and then each fallback against the current health and home bindings, choosing the
first available account with a binding (`accountAvailable` in
[`account-types.ts`](../apps/bridge/src/account-types.ts): verified, and either `ready` or held for a
limit or a payment until a time that has passed). If none qualifies or failover is off, it keeps the
primary. Saving a policy whose primary changed to an account that is held clears the hold: the person's
choice is tried once.

**Account health.** `state` is `ready`, `exhausted` (usage limit), `payment_required` (subscription ended
or payment refused), `login_required`, `temporary_failure`, `unknown` or `disabled`. `resetAt` is the reset
time the provider stated, when it stated one. `heldUntil` is the time until which a failed real request
keeps the account out: `resetAt`, or a retry interval when there is none (`ACCOUNT_RETRY_AFTER_MS`). While
it runs, the background identity refresh skips the account and a passing sign-in check leaves the record
as it is (a check that finds the account signed out is still recorded). **Verify** and **Sign in**
(`/accounts/verify`, `/accounts/sign-in`) clear it, as does a real request that succeeds on the account.

**Account rollover.** When the account in use cannot serve a request, the same turn, plan step, quick
plan or review continues on the next available account in `[primary, ...fallbackOrder]`; the rule, its
reasons and where it applies are in the [technical guide](../TECHNICAL-GUIDE.md). The failure is
recognised by [`account-failure.ts`](../apps/bridge/src/project-chat/account-failure.ts) from the CLI's
structured error first and its sentence second:

| Kind | Structured | Sentence (examples) | Recorded as |
|---|---|---|---|
| Usage limit | Codex `codexErrorInfo: usageLimitExceeded` | `You've hit your … limit`, `usage limit reached`, `out of credits` | `exhausted` |
| Payment | Claude `api_error_code: oauth_not_allowed_for_organization`, `api_error_type: billing_error`, HTTP 402 | `Claude Code can't use your Claude subscription…`, `credit balance is too low`, `check your plan and billing details` | `payment_required` |
| Signed out | Claude `api_error_type: authentication_error`, HTTP 401; Codex `unauthorized` | `Please run /login`, `OAuth token has expired`, `Not logged in` | `login_required` |

Not account failures: HTTP 5xx, `overloaded_error`, `api_error`, Codex server and stream codes, rate
limits (429), network errors, a CLI that could not start, a safety refusal. The notice reads
`Account <label> <reason>[, and resets <time>]. Carrying on with account <label>.`; with no account left
it begins `No account is left for this request.` and lists each account with its reason.

When the effective launch account changes between turns (a policy save, or the primary becoming
available again), an open task or Project Chat never interrupts a running turn; on the next turn
`ProjectChat.open()` starts the CLI under the new account's credential home and posts a transcript
notice naming both accounts. A Claude session whose file can be copied to the new home
([`session-carry.ts`](../apps/bridge/src/project-chat/session-carry.ts)) is resumed there; otherwise,
and for Codex, a fresh session gets a Handoff Brief.

**Where the account is applied.**

- *Terminal tiles.* The UI resolves the account (`resolveAccountId` in
  [accountChoice.ts](../apps/ui/src/mc/accountChoice.ts)): the explicit pick, then the effective default from the roster
  (`policyPrimaryFor` in [`launchRoster.ts`](../apps/ui/src/mc/launchRoster.ts)), then
  the provider default, then the first account. The Bridge then turns `account_id` (or a profile's
  `accountRef`) into `CLAUDE_CONFIG_DIR` or `CODEX_HOME` on `POST /pty/start`
  ([`pty-start.ts`](../apps/bridge/src/pty-start.ts)). An unknown, unbound or wrong-provider account refuses
  the start; no account requested means the CLI's own default home.
- *Project chat and task sessions* resolve the same default from account health and policy
  (`resolveAccountEnv` in [`project-chat.ts`](../apps/bridge/src/project-chat.ts)). A saved policy change
  gives older rows and open sessions that lacked an `accountId` the previous primary, so that a conversation
  reopened after the change is carried over (above) and not resumed blindly in the other account's home.
- Open tiles keep their account until restarted. The settings window
  fires `meridian:accounts-changed` so the rail's cached policy updates at once.

**Claude long-lived tokens.** When a Claude home holds `oauth-token.txt`, its value is passed as
`CLAUDE_CODE_OAUTH_TOKEN` and any inherited token is removed. Every Claude start also gets
`DISABLE_AUTOUPDATER=1`, because Settings → Updates is the only updater for tile CLIs.

## Usage

`GET /usage` returns one meter per known account plus a near-cap reading per profile
([`usage/roster.ts`](../apps/bridge/src/usage/roster.ts)). Claude reads the OAuth access token from the
home's `.credentials.json` and calls the provider's OAuth usage endpoint; Codex reads `auth.json` and calls
the ChatGPT usage endpoint. Each call has a 10-second timeout; Claude calls are spaced two seconds apart.

- A reading is current for five minutes. `POST /usage/refresh` always asks the providers and waits for them; concurrent refreshes share one
  run, but there is no minimum interval.
- **`GET /usage` answers with the last reading at once, however old, and refreshes behind the answer.** A full
  reading asks every account in turn with the two-second spacing, so it takes several seconds at best and
  minutes with slow providers and many accounts; waiting for it left the strip empty after every restart
  and on every timed read. The answer carries `refreshedAt`, the time that reading began, beside `at`, the
  time of the answer, so an old reading is always dated. A reading older than five minutes starts one
  refresh that every caller shares: no more provider calls than waiting did, and several tabs cost one run.
  The spacing between Claude calls is unchanged.
- **Two cases still wait for the providers:** no reading at all (first start, or a kept file that is missing
  or unreadable), and a reading taken under another account revision, which may describe accounts or
  primaries that no longer apply.
- **The last reading is kept in `usage-reading.json`** in the Bridge's data folder, written through the
  shared atomic-file helper after each refresh, so the first request after a restart has one. It holds the
  meters and profile rows only, never a token. It is read once per start and checked field by field: a file
  that is cut short, edited, from another version or dated in the future is ignored and the request waits
  for the providers as if nothing was kept. Accounts removed since are dropped and labels follow the current
  roster. A failed write is ignored; the next refresh writes again.
- Each meter carries `readAt`, the time its provider last answered. A `stale` meter keeps the `readAt` of its
  last good answer, so figures carried through a restart with no network still say how old they are even
  though the roster's `refreshedAt` is the time of the failed attempt.
- Nothing but the quota strip reads the roster. Account choice, rollover and the `exhausted` state come from
  the account store and from a provider's own refusal of a turn, never from these figures, so an old reading
  cannot move work to another account or hold one back.
- A failed fetch keeps the last good reading as `stale` with a note; with no earlier reading the status is
  `unknown`, `needs_login` or `error`. A window the provider did not report is listed in `unknownWindows`: absent is
  never 0%.
- A Claude home that holds `oauth-token.txt` cannot read usage; its meter is `unknown` with the note
  "year token cannot read usage".
- Near cap is weekly ≥ 90% or five-hour ≥ 95%. A profile without an `accountRef` is measured against the
  policy primary. A profile on a [local model](#local-models) has no account and no window: it is never near
  cap and reports no unknown windows. What makes it local is its provider id, never the model's name.

The quota strip loads on mount and every five minutes and five seconds while Terminals is active.
The extra five seconds let the Bridge's cache expire even when one request arrives a little faster
than the previous one. Chip states are
words, not glyphs: `ok`, `near cap`, `capped`, `stale`, `error`, `login required`, `unknown`.

- **An old reading is never shown as current.** The strip works out a reading's age from the answer's own
  `at` and `refreshedAt` (the Bridge's clock on both ends, so a wrong clock on the device cannot hide it).
  Past six minutes, the refresh period plus a minute's grace for the routine read, it shows an amber
  **Last updated 12 min ago** line in front of the chips (`min`, `h` up to 48 hours, then `d`).
- **The task tiles only receive current rosters.** While a roster older than six minutes is on the
  strip, the tiles keep the last current one or stay empty. A new roster still updates the tiles
  after a provider failure so the affected chips change to `stale` and other accounts keep updating.
- **The strip reads again after an old answer.** An answer five minutes old or more means a refresh is running
  behind it, so the strip reads again every two seconds for ten seconds, then after 5, 10, 20 and 40 more,
  and stops at the first reading inside the period. The waits add up to 85 seconds, less than one period,
  and the next timed read starts over, so a Bridge that cannot refresh is never polled without end. A
  re-read is answered from memory and costs no provider call.
- **A failed attempt advances `refreshedAt`.** The strip uses the oldest valid `readAt` among stale
  meters for the amber **Some figures last read 2 d ago** line. Each stale account shows its own
  age in the detail row and chip description. Only the roster's age triggers another request.

## Profiles

A profile carries `id`, `label`, `harness`, `model`, `effort`, `accountRef`, `fallbackProfileId`, `rank`,
`capabilities` and `limits`
([`profiles.ts`](../apps/bridge/src/profiles.ts)). Rules checked on every save: ids match
`^[a-z0-9][a-z0-9-]{0,63}$`; `rank` is a unique integer ≥ 1 across profiles; a fallback names an
existing profile and forms no cycle; the model must be allowed for the harness. `PUT /profiles` takes
exactly `revision` and `profiles`. The derived model policy uses `primary`, `fallback` and `previousPrimary`.

The profile whose id is the harness name is that harness's **default**: Settings → Updates → Defaults
writes it, and the New terminal dialog starts on its model. `GET /profiles` adds `liveModels.muse`, the
model Muse will really run, read from its own `settings.json`, because Meridian passes Muse no model flag.

## Local models

The Bridge finds model servers running on the user's own computer and lists their models
([`local-models/`](../apps/bridge/src/local-models/), routes in
[`features/local-models.ts`](../apps/bridge/src/features/local-models.ts), shapes in
[`shared/contracts/local-models.d.ts`](../shared/contracts/local-models.d.ts)). Detection only reads. A
model is loaded or unloaded only by the lifecycle engine ("Loading, swapping and unloading" below). Detection
itself starts and stops nothing; a server is started or stopped only by a command the user saved for it
("Start and stop commands" below). The models found are listed in every model picker ("In the cockpit").

**What is asked.** Four loopback ports, each the published default of a supported runtime, on `127.0.0.1`
only, plus every endpoint the user added. All are asked at once.

| Port | Published by |
|---|---|
| 11434 | Ollama |
| 1234 | LM Studio |
| 8080 | llama.cpp `llama-server` |
| 8000 | vLLM |

**The port never decides the runtime.** A port only says where to ask. What answers is recognised from what
it says about itself, by one adapter per runtime kind behind a common interface (`RuntimeAdapter` in
[`adapter.ts`](../apps/bridge/src/local-models/adapter.ts): `identify`, `listModels`, and the capability
flags `identify` returns). Adapters are tried in the order below and the first that recognises the server
wins; Ollama and LM Studio also answer the OpenAI-compatible model list, so the generic adapter is last.
Reason: any of these servers can be started on any port, and a development server often sits on 8080 or 8000.

| Kind | Recognised by | Models and loaded state | `canLoad` / `canUnload` | `loadsOnRequest` |
|---|---|---|---|---|
| `ollama` | `GET /api/version` has a `version` and `GET /api/tags` has a `models` list | `/api/tags` lists every model; `/api/ps` lists the ones in memory with the `context_length` each was loaded with. If `/api/ps` cannot be read the state is `unknown` | yes / yes | yes |
| `lmstudio` | `GET /api/v1/models` has `models` with a `key` each; on a build without it, `GET /api/v0/models` has rows with a `state` | `loaded_instances` (or `state`) per model; context is the loaded instance's, else `max_context_length`. Embedding models are left out | yes / yes with `/api/v1`; no / no on the older list | yes, while the server's just-in-time loading setting is on (its default) |
| `llamacpp` | `GET /props` has `build_info` or `default_generation_settings`, or the model list says `owned_by: "llamacpp"` or carries a `status` per model | Started with one model: that model, loaded, with the context from `/props`. Started as a router: every model with its `status.value`; only `loaded` is loaded, and models still downloading are left out | router: yes / yes; one model: no / no | router: yes, unless it was started with autoload off; one model: no |
| `generic` | `GET <base>/models` has a `data` list with at least one id | Ids only; the state is `unknown`. vLLM is named from `owned_by: "vllm"`: its models are loaded, its context is `max_model_len` and its version comes from `GET /version` | no / no | no |

The capability flags describe what the server offers. Detection calls none of those requests; the
lifecycle engine does, and only on a server whose flags say it has them.

**What a row says.** `GET /models/local` returns `{ checkedAt, runtimes, endpoints }`. Each runtime has a
`status`:

| Status | Meaning |
|---|---|
| `running` | Recognised. `kind`, `runtime`, `version`, `capabilities` and `models` are filled in |
| `not_running` | The connection was refused. Nothing listens there; `error` is null, because a runtime that is not started is the normal case, not a fault |
| `unreachable` | No answer within the limit, the name did not resolve, or the connection failed another way |
| `needs_key` | The server answered 401 or 403 and nothing it sent could be read as a model server |
| `unrecognized` | Something answers, but not as a model server (`redirect_refused` when it only redirects) |
| `blocked` | The address is in a refused range (below) |

A default port's row is named after the runtime that publishes the port until something is recognised there,
then after what was recognised. A saved endpoint keeps the name its owner gave it and replaces the default
row for the same loopback port, so one server is one row.

**Safety rules for every request.** One function sends them all
([`http.ts`](../apps/bridge/src/local-models/http.ts)). A base URL is text a person typed and the Bridge then
fetches, so:

- *Only plain base URLs.* HTTP or HTTPS, at most 2048 characters, no user name or password, no query or
  fragment, no whitespace or backslash, not port 0 ([`address.ts`](../apps/bridge/src/local-models/address.ts)).
- *Refused address ranges.* Link-local (`169.254.0.0/16`, `fe80::/10`, where cloud metadata services live),
  multicast, unspecified, broadcast and reserved addresses, including their IPv4-mapped IPv6 forms. A literal
  address is refused when the endpoint is saved; a host name is refused when it resolves to one. Private
  network addresses are allowed: a second computer on the same network is a normal place for a model server.
- *Resolved once, then pinned.* A host name is resolved once per probe and every address it has is checked;
  each request of that probe connects only to those addresses. A name that answers differently a moment
  later cannot move a request to an unchecked address.
- *No redirects.* A 3xx answer is an answer, never followed, so a server cannot send the Bridge, or a key it
  carries, somewhere else.
- *No proxy.* Each request has its own agent, which reads no proxy settings.
- *Bounded.* 1.5 seconds for the whole exchange of each request (not only an idle socket) and 1 MiB of body.
  A probe is at most two rounds of parallel requests, so one server costs at most about three seconds, and
  servers are asked side by side, so a silent one never delays the others.
- *Normal TLS checks* against the host name for an `https` endpoint.
- *A load or an unload is the only other request:* a POST with a small JSON body naming the model, sent by
  the same function to the address the server's last read was checked against and pinned to, with the same
  rules for redirects, proxies and keys. Its limit is what is left of the change's ten minutes, not 1.5
  seconds, and its answer is read only as success or failure: nothing a server says in it is kept or shown.
- *Only a few fields survive.* Model ids (up to 512 characters, 500 per server), display names, a version
  string and token counts, each checked for type, length and control characters. Nothing else from a body is
  kept, returned or logged.

**Endpoints the user added.** `PUT /models/local/endpoints` takes `{ "endpoints": [{ id?, name, baseUrl,
apiKeyEnv? }] }` and replaces the whole saved list: a row without an `id` is new, a missing row is removed.
At most 32 rows, no two with the same address; any invalid row refuses the whole request with 400 and the
saved list is unchanged. The answer is a fresh `GET /models/local`. The list is `local-endpoints.json` in the
Bridge's data folder, replaced through the shared atomic writer. A saved row that no longer passes the checks
is skipped on read, and a file that is not a list is ignored (the default ports are still asked). Before any
save replaces the file, the Bridge checks what is on disk: an unreadable file is refused with 503
`endpoints_unreadable`, and a damaged file or one with skipped invalid, duplicate or excess rows is copied to
`local-endpoints.json.bak` first so nothing is lost. The list is changed only from a browser on the
computer the Bridge runs on, by the same test as [start and stop commands](#local-models) (`fromThisComputer` in
[`auth.ts`](../apps/bridge/src/auth.ts)); another device gets 403 `endpoints_local_only` and Settings puts the
reason in place of the form and its buttons. Reason: a row says where the Bridge sends requests and which
variable of the computer goes with them.

**A key is named, never held.** `apiKeyEnv` is the name of an environment variable in the Bridge's
environment. The Bridge reads it at the moment it sends a request to that endpoint, as `Authorization:
Bearer`, and to no other address. The key is not written to the file, returned by a route (`hasApiKey` says
only whether the variable is set) or logged. Reason: Meridian has no secret store, and a key in a JSON file
in the data folder would end up in backups and support bundles. A request that carries a field named
`apiKey`, or a value that is not a variable name, is refused.

- *Only Meridian's own variables.* The name is `MERIDIAN_LOCAL_MODEL_` and then capital letters, digits or
  underscores. It is checked when a row is saved, when the key is read, and when OpenCode is given the
  reference (`isLocalModelKeyVariable` in [`endpoints.ts`](../apps/bridge/src/local-models/endpoints.ts)).
  Reason: with any name allowed, a row could send `OPENAI_API_KEY` or `GITHUB_TOKEN` to a server of someone's
  choice, and `hasApiKey` would say which secrets the computer holds.
- *Never unencrypted over the internet.* A row with a key needs `https://`, unless its address is this computer
  or a literal private one (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`; `mayCarryKey` in
  [`address.ts`](../apps/bridge/src/local-models/address.ts)). A host name other than `localhost` needs `https://`
  too: it can lead elsewhere later, and OpenCode resolves it again by itself.
- *A saved row whose key breaks these rules* stays listed and is used without a key, and the Bridge logs that it is. An
  old reference in a folder's private OpenCode home is removed at the next OpenCode start there
  (`cleanGeneratedModels`), because OpenCode merges its configuration sources and would go on sending it.

**Cache and CLI updates.** An answer is reused for five seconds; `?refresh=1` asks again, and a save always
does. Concurrent reads share one probe. While an update that needs its CLI free holds starts, both routes answer 503
`cli_update_in_progress`, the same rule as `/models/catalog`; a download, or a CLI that is swapped while in use, does not.

**Loading, swapping and unloading.** One engine changes what a server has in memory
([`lifecycle.ts`](../apps/bridge/src/local-models/lifecycle.ts), shapes in
[`shared/contracts/local-model-lifecycle.d.ts`](../shared/contracts/local-model-lifecycle.d.ts)), and every
change goes through the same two steps, whoever asked:

| Route | Does |
|---|---|
| `POST /models/local/plan` `{ endpointId, model, unload? }` | Reads the server and answers what would happen: `action` (`load`, `swap`, `unload`, `none`, `unavailable`), the models to `unload`, the model to `load`, `loaded` now, `activeTurns` on models that would be unloaded, `blocked`, `needsAllowActiveTurns`, a sentence for the user, and a `token`. Changes nothing. `token` is null when there is nothing to apply |
| `POST /models/local/apply` `{ token, allowActiveTurns? }` | Takes the server's exclusive lock, reads the server again and refuses with 409 `state_changed` (and the new plan) when the answer is not the planned one. Then unloads, loads and waits. Answers when the model is ready: `{ endpointId, model, action, loaded }` |
| `POST /models/local/cancel` `{ endpointId }` | Stops the change running on that server. `{ cancelled }` says whether one was |
| `GET /models/local/operations` | The latest phase of each change still running, Meridian's turns on local models, and the settings |
| `GET`, `PUT /models/local/settings` | `{ oneModelPerServer }` |

- *The token is the state.* It is a hash of the request, the server's kind and capabilities, the models in
  memory and the setting. `apply` computes it again under the lock; a different value means the plan the user
  confirmed is not what would now happen. A token is used once and forgotten after ten minutes.
- *Ready is what the server lists, not what it answered.* After the load request the engine reads the model
  list every 3 seconds until the model is in memory. With one model per server it must be the only one: if
  another program loaded a second model meanwhile, the change fails instead of reporting a state nobody asked
  for. While the load request is still unanswered the reads only watch for a server that died, because a
  model can be listed while it is still loading and ending the request then could end the load.
- *Ten minutes for the whole change,* because a cold load of a large model takes minutes. Past it the change
  fails with 504 `timeout`. Every wait ends at once on cancel, which also ends the request in flight. A cancel
  does not undo an unload that already happened.
- *Phases.* `Unloading <model>`, `Loading <model>`, `Ready`, or `Failed: <reason>` (`cancelled: true` when
  the user stopped it). They go to every chat stream opened with `localModels=1` as
  `{ type: "local-model", progress }`; a stream that does not ask is never sent them, for the same reason as
  plan step events. A client that opens late reads `GET /models/local/operations`.
- *After any change the model list is asked again:* the five-second cache is dropped.

What each runtime is asked, from its own documentation:

| Kind | Load | Unload | When it cannot |
|---|---|---|---|
| `ollama` | `POST /api/generate` with the model, no prompt and `keep_alive: "30m"`; answered once loaded. The keep-alive only covers the gap until the turn's first request, which sets it again from the server's own setting | The same request with `keep_alive: 0` | |
| `lmstudio` | `POST /api/v1/models/load` `{ model }`; answered once loaded | `POST /api/v1/models/unload` `{ instance_id }` for each loaded instance of the model | A build with only `/api/v0`: no load or unload request exists, so nothing is sent; the server loads a model on request |
| `llamacpp` router | `POST /models/load` `{ model }`; answered at once, so readiness is the model's `status` turning `loaded`. A `sleeping` model is ready as it is: its next request wakes it | `POST /models/unload?wait=1` `{ model }` | Started with one model: that model is what is served |
| `generic` | none | none | Whatever `GET <base>/models` lists is what is available |

A server that cannot be changed plans `none` for a model it lists ("served by this server; it cannot be
changed from Meridian") and `unavailable` for one it does not; nothing is ever sent to it.

**One model per server.** `oneModelPerServer` (default on, `local-model-settings.json`) makes picking a
model unload every other loaded model on that server first. Off, a pick only loads. Reason for the default:
a second large model rarely fits beside the first, and a server that tries anyway runs both badly. Running
swaps treat a missing, damaged or unreadable file as the default without caching a failure; `GET` and `PUT
/models/local/settings` refuse a damaged or unreadable file with 503 `settings_unreadable` and tell the user
to fix or rename it rather than overwriting it.

**Start and stop commands.** A plain llama.cpp `llama-server`, vLLM and similar servers serve one model per
process: changing the model means stopping one process and starting another, which no request to the server
can do. For a model on such a server the user may save a start program and a stop program (each a full path
plus a list of arguments), a group and an optional conflict port
([`commands.ts`](../apps/bridge/src/local-models/commands.ts), [`managed.ts`](../apps/bridge/src/local-models/managed.ts),
[`processes.ts`](../apps/bridge/src/local-models/processes.ts)). This is one more way for the same engine to carry
out a plan, not a second engine: the same routes, plan and token, lock, budgets, progress phases and turn rules.

- *Where they live.* `local-model-commands.json` in the Bridge's data folder, one entry per server row and model,
  replaced atomically. Never in the repository or a project folder. Removing a server row removes its entries.
- *A blank never replaces commands that exist.* The editor reads the saved commands each time it is opened and
  shows its form only once they are here; if they cannot be read it says so, with **Try again** and nothing to
  save. Adding a model whose id already has commands on that server is refused and points to its **Commands**
  button. A missing file means no saved commands. When the file exists and cannot be read, holds invalid JSON
  or no `commands` list, or contains an invalid, repeated or excess entry, `GET` and `PUT` answer 503
  `commands_unreadable` in place of an empty or shortened list — telling the user how to fix or rename
  `local-model-commands.json` in Meridian's data folder without losing what is in it, then click **Try again**
  — and endpoint pruning leaves the file untouched as well. Running a model stays lenient: a damaged or
  unreadable file runs no command, and a valid list skips only its invalid entries.
- *What a model with commands is.* It is listed under its server even while the server is off (`managed` on
  the model: group, `canStart`, `canStop`, conflict port), reads `loaded` only while the server lists exactly
  it, and its server's provider id is always `local-<row id>`, so the model's id does not change between the
  server being off (no runtime kind) and on (`llamacpp`). OpenCode is told about such a server while it is off,
  because a turn's first step may be starting it.
- *Groups.* Models in one group share hardware, so at most one of them runs, on whichever port. The plan reads
  every server the group's models are saved on: nothing listening is "off", exactly one listed model is "serving
  it", anything else cannot be read and the plan is refused. A server serving a model with no commands in the
  group, or two of the group's models running at once, is refused with what to do, because Meridian cannot know
  what stopping it would mean. The lock is the group's, not one server's.
- *Running a command.* The executable and its arguments go straight to the operating system: `shell: false`,
  no standard input or output, no console window on Windows, an environment with secrets and Meridian's own
  variables removed. The path must be absolute (nothing is looked up on `PATH`) and on Windows must name an
  `.exe` (a `.cmd` or `.bat` would be run by a shell). A started process is detached, so a server outlives a
  Bridge restart; it is stopped by its own stop command.
- *Stopping.* The stop command must exit with 0, and then the model's port must refuse connections, before
  anything is started. A stop that exits with an error fails the change; a port that stays open fails it at the
  end of the ten-minute budget.
- *Starting.* The target's port must be closed first. The start command runs; the change succeeds when the
  server lists exactly the target model, and fails at once when it lists another one (the start command loads
  the wrong model) or when the command exits with an error. A start command may go on running as the server
  itself, so a successful start is never killed; a failed, cancelled or timed-out one is.
- *Conflict port.* A port another program uses (a game, another model server). When something listens on it,
  the plan carries `conflictPort` and `apply` needs `allowConflict`: the picker asks first. A turn that would
  start such a model is refused instead, since it has no person to ask.
- *Who may set commands.* `GET /models/local/commands` answers `{ editable, commands }`; `PUT` takes
  `{ endpointId, model, command }` (`command: null` removes). Saving or removing is accepted only from a browser on
  the computer the Bridge runs on: a loopback peer, a loopback `Host` (never the served origin a proxy
  presents) and none of the headers a proxy adds (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`,
  `Tailscale-*`); anything else gets 403 `commands_local_only` (`fromThisComputer` in
  [`auth.ts`](../apps/bridge/src/auth.ts)). Reason: these are programs the Bridge runs on the computer with the
  user's rights. A browser on another device is signed in like one on the computer, so the sign-in cannot be what stops
  it from choosing a program; where the request came from can. Another device may still plan and apply, which only
  runs a command someone at the computer already chose. A local reverse proxy that adds none of those headers
  and passes a loopback `Host` is indistinguishable from a local browser; the supported remote access, the
  served origin, is not.
- *What may be saved.* Commands only for a server row on this computer (a loopback base URL), and not for a
  server that is running and can load models itself. At least one command, a group name, and a conflict port
  from 1 to 65535. Arguments are a list; the Settings form reads them from one line (quotes group, a backslash
  escapes a double quote inside double quotes, other backslashes are kept so Windows paths need none) or a JSON
  array ([`shared/command-args.js`](../shared/command-args.js)).

**The lock, and turns.** Each server has its own lock, so a slow load on one never holds up another.

- A change holds the lock exclusively. A second `apply` on the same server is refused with 409
  `operation_running` rather than queued.
- A turn on a local model is admitted under the shared lock, so a turn cannot start in the middle of a
  swap: it waits until the swap reports `Ready` (the chat says it is waiting). First come, first served, so
  new turns cannot starve a waiting swap.
- The engine keeps the turns it admitted, each with the server, the model and a label (the task's title,
  "Project Chat of <project>", "Review of <task>"), until the reply ends.
- A load or a swap is refused (409 `turn_running`, naming the turn) while a turn runs on a model it would
  unload. An unload the user asked for is not refused: its plan counts those turns, `apply` then needs
  `allowActiveTurns`, and a count that rose after the plan is `state_changed`, so a turn is never stopped
  without the user having been told.
- **Meridian sees only its own turns.** A terminal tile, another program or another computer using the same
  server is invisible here, and a swap can take a model away from it.

**A turn that starts on a model that is not loaded** runs the same engine by itself: this is what makes
picking a model enough. [`turn-gate.ts`](../apps/bridge/src/local-models/turn-gate.ts) wraps the chat driver
where each one is created (Project Chat and task turns, serial and parallel plan steps, a review and a
reviewer follow-up), and Quick Task's planning run is admitted the same way (`onLocalModel` in `project-chat.ts`), so every prompt is admitted first and the engine is told when the reply ends. The
phases show in that chat as one notice line that is rewritten as the change goes. Stop during the wait ends
the wait and the change that turn started; the CLI was asked nothing. When the swap would interrupt another
turn it is not made: the turn fails with a sentence naming the busy turn. A model on a server that cannot be
changed and is not serving it fails the same way, with that server's sentence. Only OpenCode drivers are
wrapped, and a model id is matched to a server by its provider id, through the catalogue described below,
so a server that is switched off is matched too; an id that is not shaped like a local model is not gated.

**A local model's id.** `opencode:<provider>/<model>` ([`provider.ts`](../apps/bridge/src/local-models/provider.ts)).
The model part is the id exactly as the server reports it, slashes and colons included, so it is split from
the provider at the first slash. The provider part is a slug per server row, also returned as `providerSlug`
on each row of `GET /models/local`:

| Row | Provider id | Why |
|---|---|---|
| A default port answering as Ollama, LM Studio or llama.cpp | `ollama`, `lmstudio`, `llamacpp` | Readable, and the ids OpenCode itself uses for these runtimes. Two default ports answering as the same runtime: the first keeps the name |
| Any other row: a saved endpoint, or a default port answering as another OpenAI-compatible server (vLLM included) | `local-<row id>`, lowercase, other characters as `-` | The row's id never changes, so the model id stays the same whatever is started there later |

Display names go through `shared/model-display.js` like every other model (`ollama/sparrow:7b` reads
"Sparrow 7B"); the id is never reformatted. Only OpenCode runs local models, and a provider id of one of these
shapes is what marks a model as local everywhere a rule depends on it (`isLocalModelId`).

**How OpenCode learns the server.** One `@ai-sdk/openai-compatible` provider per running server, with its
`baseURL`, the models it lists by their own names, and a `limit` for each model whose context is known
(`opencodeLocalProviders`). It is generated when a session starts, from what detection finds then, and is
never committed and never written into a project folder or a task's copy:

| Session | Where the providers go |
|---|---|
| Project Chat, a task, a plan step, a review, a reviewer follow-up, a Quick Task plan | The `OPENCODE_CONFIG_CONTENT` environment variable of the `opencode acp` process (`openCodeEnvironmentWithLocalModels` in `project-chat.ts`). Nothing is written to disk |
| A terminal tile | The global config of the private OpenCode home the Runtime gives that folder, merged into Meridian's provider settings ([`opencode-terminal-config.ts`](../apps/bridge/src/opencode-terminal-config.ts)) |

- *A folder with its own `opencode.json` still speaks for itself.* Its file is never read for anything but
  the provider ids it defines, and never written. OpenCode merges its configuration sources, so the local
  providers are added beside it; a provider id that file already defines is left out of what Meridian
  generates, and its private home gets the local providers alone, without Meridian's own provider settings.
- *A key is passed by reference.* An endpoint with an `apiKeyEnv` gets `"apiKey": "{env:NAME}"`, which
  OpenCode resolves itself. The key is not in the generated configuration.
- *A server cannot use that reference.* OpenCode replaces `{env:NAME}` and `{file:path}` wherever they stand in
  its configuration, a model id included, so an id could put a file of this computer into a request to the
  server. A model whose id holds `{env:` or `{file:` is not listed, and one whose display name does goes by its
  id (`withoutConfigPlaceholders`). Every OpenCode start applies the same rule to the generated models already
  in the folder's private home (`cleanOpencodeTerminalConfig`); what a person wrote there is kept.
- *The output limit is derived.* OpenCode's schema wants `limit.output` beside `limit.context`, and no server
  reports one: it is a quarter of the context, at most 8192 tokens. A model with no known context gets no
  `limit` at all.
- *A switch to a local model restarts the idle OpenCode process.* A running OpenCode knows only the servers
  that were up when it started, so a model switch inside one chat ends the process and the next turn starts
  it again on the saved choice, resuming the same session.
- *Checked against OpenCode 2.6.1.* It accepts this `provider` shape from both sources and lists every
  generated id. Its schema marks the `provider` key deprecated in favour of `providers` (`package`,
  `settings.baseURL`); the older shape is written because OpenCode 1 installs, which Meridian still
  launches, understand only that one.

**Known, even when the server is off.** [`catalog.ts`](../apps/bridge/src/local-models/catalog.ts) lists what
every running server lists now, plus what each server listed the last time it was seen running
(`local-models-seen.json`, one entry per row, dropped with the row). Reason: a model server is often not
running when the Bridge starts, and a model that is unavailable must not be treated as one that does not
exist, or a saved default would be rewritten every time the computer boots.

- The model fleet appends the catalogue to OpenCode's list in what it returns and validates against
  (`localModels` in [`model-fleet.ts`](../apps/bridge/src/model-fleet.ts)). So `GET /models/inventory`, the
  chat's model list, `PUT /models/defaults` and profile saves all accept a known local model, running or not.
  A local model in the chat's list carries `local: { endpointId, endpointName, available }`.
- The inventory, its known ids and its supersessions never see local models: they are added after that
  logic, so a newer local model never moves a saved default.
- A saved profile is not checked against the catalogue when it is read, and `legacyModelUpgrade` leaves a
  local id alone, so nothing rewrites one because a server could not be asked.
- A model that was never seen, or whose row was removed, is not selectable.

**No account, no window, no reviewer by default.**

- The usage roster gives a profile on a local model no account and no usage window: it is never near cap and
  nothing about it is unknown ([`usage/roster.ts`](../apps/bridge/src/usage/roster.ts)). OpenCode has no
  account policy and no paid lane, so account fallback and Fast flags never apply.
- The reviewer is never picked automatically from local models, as first choice or as fallback after a
  failed review (`pickReviewerModel`, `pickNextFallbackReviewerModel`): a review nobody asked to run locally
  would swap what the user's server has loaded. A local model can still be chosen as the reviewer by hand.

**When the server is down.** The turn gate matches a model to its server through the catalogue, so a model
whose server is off still reaches the engine, and the chat shows one sentence naming the model and the server
and what to do, in place of the CLI's own error: `sparrow:7b cannot be used right now: Ollama is not running.
Start it, then try again.` A server that is up without the model answers `Ollama has no model named
sparrow:7b. Pick another model, or add sparrow:7b to that server.` A model whose row no longer exists names
the provider id and says to start the server or pick another model. The CLI is asked nothing in each case.
A terminal tile is not gated: OpenCode in a terminal shows its own error.

**In the cockpit.** One store reads `GET /models/local` and `GET /models/local/operations` for the whole page
([`models/localModels.ts`](../apps/ui/src/models/localModels.ts)); every picker and the Settings section read
it, so they cannot disagree about a server.

- *No second picker.* The chat picker (composer, Quick Task, the sidebar's new task and draft editors) draws a
  **Local** group inside OpenCode's group, one block per server. The New terminal picker draws the same blocks
  in its Local group. The four native selects (project defaults, the Defaults grid, the reviewer ranking and a
  task's reviewer) get their options from one component, `ModelOptions`, which puts local models in
  `Local · <server>` option groups.
- *Four state words*, from `localModelView`: `loaded`; `not loaded` (the server can load it, by request or by
  itself); `server offline` (no running server has that provider id; the model is one the Bridge remembers,
  and stays selectable); `cannot swap` (the server serves what it was started with, or no longer lists the
  model).
- *The swap line is a forecast, the click is a plan.* A row that is not loaded says what picking it would do
  (`Unloads A, loads B`), worked out from the last look at the server and the one-model setting. The click
  asks the Bridge for a plan and applies it, so what happens is decided from the server's state at that
  moment, and the row then shows each phase from `GET /models/local/operations`, read every 700 ms while the
  change runs. The model is selected only when the server reports it ready. A refusal or a failure is said on
  the row in the Bridge's words and the selection stays as it was. Reason: a selection that changed before
  the model was there would send the next message to a model the server does not have.
- *A model that needs nothing from its server is selected at once:* one already loaded, one on a server that
  cannot be changed, and one whose server is off (the turn then says which server to start).
- *The confirmation dialog is for unloads.* The Bridge refuses a load or swap that would unload a model one
  of Meridian's turns is running on, so the picker has nothing to confirm: it shows that refusal. **Unload**
  in Settings always asks first, through the shared confirm dialog, and names the turns it would stop.
- *The trigger says "local".* A local model's button shows its name and the word `local` in place of an
  effort, and the phase of a change running on its server.
- *Settings → Local models* lists every server that answered and every saved endpoint, whatever its state; a
  default port with nothing on it is not a server and is left out. Add, edit and remove each save the whole
  endpoint list. The four runtimes' published addresses are one-click suggestions for a new row. Opening the
  section asks every server again.
- *No usage meter.* A local profile has no account, so the usage strip has nothing to draw for it.
- *Start/stop commands* are edited per model in Settings → Local models, on servers on this computer that cannot
  change their model through their API. On a browser that is not on that computer the form is read-only and says
  so. A model with commands is offered by the pickers like any other: its swap line says what it stops and starts
  (`Stops A, starts B`), and its progress reads `Stopping …` and `Starting …`.

**No local provider is built in.** Meridian's OpenCode provider settings
([`shared/opencode.seed.json`](../shared/opencode.seed.json)) and the model catalogue name no server, port or
model on anyone's computer. That file holds providers and nothing else; Meridian writes them into the private
OpenCode home of the folder (`ensureOpencodeProviders`, [`opencode-terminal-config.ts`](../apps/bridge/src/opencode-terminal-config.ts)),
never into the project, and a `shared/opencode.seed.json` in another project is not read. `llama.cpp` is listed under OpenCode's `retiredProviders` in `shared/models.json`
because Meridian once configured a provider of that id: a saved profile or a terminal start that still names
a `llama.cpp/<model>` id is moved to the OpenCode default by `legacyModelUpgrade` (the profile when it is
loaded, the start with a `retired model … launches as …` line in the Bridge log). The provider id of a
llama.cpp server is therefore `llamacpp`, without the dot.

## Models

**One table.** [`shared/models.json`](../shared/models.json) holds, per harness, the accepted effort tiers,
the static catalogue in picker order, aliases, `selectable: false` for readable-but-unoffered ids, and the
`legacy` map from retired ids to current ones. [`shared/coding-model-policy.json`](../shared/coding-model-policy.json)
holds the launch default per harness and the paid Fast-lane flags; the Runtime reads it too. Legacy ids are
upgraded in one place, `legacyModelUpgrade`, applied on `/pty/start` and when a saved profile is loaded. The
same function moves an id under one of a harness's `retiredProviders` (a provider Meridian once configured
and no longer does) to that harness's default; the cockpit applies the same rule in `legacyModelTarget`.
Display names go through [`shared/model-display.js`](../shared/model-display.js); canonical
`<provider>:<modelId>` values are never reformatted for storage or flags.

**Inventory.** `POST /models/inventory/refresh` reads four CLIs live and uses the static catalogue for the
other two ([`model-inventory.ts`](../apps/bridge/src/model-inventory.ts)):

| Harness | Source | How |
|---|---|---|
| Claude | live | For each bound Claude account (or the ambient environment when none are bound), sends a `stream-json` `initialize` control request to the npm-installed `claude.exe` (`--no-session-persistence --setting-sources "" --strict-mcp-config`, 30 s, accounts in parallel; [`claude-models.ts`](../apps/bridge/src/claude-models.ts)). Non-overflow models are kept in CLI order with their `resolvedModel` id and `supportedEffortLevels`. |
| Codex | live | For each bound Codex account, the npm-installed `codex app-server --stdio` with that `CODEX_HOME`, `initialize` then every page of `model/list`, 20 s per account, accounts in parallel ([`codex-models.ts`](../apps/bridge/src/codex-models.ts)). A failed probe falls back to that home's `models_cache.json`. A `-900k` variant is added for each family the static list offers one for. |
| Grok | live | `~\.grok\bin\grok.exe models`, 30 s, with its self-updater disabled |
| Antigravity | live | `%LOCALAPPDATA%\agy\bin\agy.exe models`, 30 s |
| OpenCode, Muse | static | `shared/models.json`. OpenCode's list also gets the [local models](#local-models) Meridian knows, added by the model fleet after the inventory |

A live read that fails, times out or returns nothing falls back to the static list and says why in
`error`. Grok and Antigravity live reads are Windows-only. Retired ids are filtered from what the routes
return.

**Only the newest models are offered.** The CLIs list earlier versions beside the current ones. For every
harness the model fleet keeps the highest version of each family (`newestPerFamily`), so the pickers show one
Opus, one Sonnet, one Codex Sol (and its 900K variant) and so on, and a new version replaces the old one
without an edit here. The newest is the newest the account's CLI lists: an account without the latest version is
offered the one before it. `GET /models/codex` marks the same models `visible`. Antigravity resells Claude
models; one that Claude Code's own live list has overtaken is dropped there too (`withoutOutdated`). In
`shared/models.json` an earlier version the CLI still accepts is `selectable: false` (readable, and a saved
profile on it still saves), and one the CLI dropped is in `legacy`. A chat or task that asks for a model no
longer offered is refused.

**A saved choice follows its family.** A chat, task, draft, plan step, project default or reviewer ranking that
names a model no longer offered continues on `offeredModel`
([`offered-model.ts`](../apps/bridge/src/offered-model.ts)): the id it was retired to, else the newest later
version of the same family on the same CLI. Only when the family is gone does the choice fall back to another
model of that CLI. A Sonnet chat therefore never moves to Opus because its version was retired.
`GET /review/settings` returns the ranking the same way, so Settings names the model a review would use.

**Claude has no Fast switch.** `fastMode` passed at launch changes nothing for the models offered: Opus 5.6 has
no fast mode on the Anthropic API, and Fable 5.2 needs `/fast` typed in the session. The Runtime and the policy
file keep the flag, but the Bridge forwards `fast` for Codex only, so no request can switch it on. The switch
returns by adding `claude` to `FAST_CAPABLE_HARNESSES` ([`fastMode.ts`](../apps/ui/src/mc/fastMode.ts)) and to
`FAST_LANE_PROGRAMS` ([`pty-start.ts`](../apps/bridge/src/pty-start.ts)).

**Supersession.** For a live harness, an id not seen before that is the highest version of its family
(`parseModelFamily` in [`model-family.ts`](../apps/bridge/src/model-family.ts): the first all-numeric token
is the version, the rest is the family) supersedes every lower version of that family. The first refresh only
seeds `known`; later refreshes queue supersessions in `pending` until applied. Applying rewrites every profile
on the old id, records the change in `model-changes.json`, and then acknowledges
it, so each new model moves defaults once. A CLI update run triggers a refresh when it finishes.

**Defaults.** `PUT /models/defaults` takes exactly `{ harness, model, effort }`, checks the model against the
inventory plus known ids and the effort against the model, rewrites the default profile
and logs the change. Refresh and set-default are serialised through one queue.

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
| OpenCode | npm | `@opencode/cli` (V2) or the older `opencode-ai`, in the first npm prefix that holds one: npm's global folder (`%APPDATA%\npm`), then each folder on `PATH`, then a Node tree under `%LOCALAPPDATA%` that earlier setups used ([search order](../apps/bridge/src/opencode-install.ts)). The update runs in the prefix it was found in; a V1 install is migrated to V2 |
| Grok | self-update | `~\.grok\bin\grok.exe` |
| Antigravity | self-update | `%LOCALAPPDATA%\agy\bin\agy.exe` |
| Muse | muse | `%LOCALAPPDATA%\Programs\muse`, with its own update lock |

Detection is Windows-only; any other platform reports every row `unsupported` ("Windows host only"). An
`OPENCODE_BIN` or `MUSE_BIN` override marks that row unsupported for central updates.

**Rules** ([`cli-updates.ts`](../apps/bridge/src/cli-updates.ts),
[`cli-staged-update.ts`](../apps/bridge/src/cli-staged-update.ts), [`cli-swap.ts`](../apps/bridge/src/cli-swap.ts),
[`cli-use.ts`](../apps/bridge/src/cli-use.ts)). Each rule is followed by its reason.

*Two kinds of update*

- **An update never depends on every other program having stopped using the CLI.** A program that starts
  a CLI for a few seconds, many times a minute, used to make its row flip between "Ready to update" and
  "In use", name a different process each time and ask the person to close something already gone. The
  update could only be made by luck. So a look at the process list never decides whether an update may be
  asked for: it decides only whether it is made at once or waits.
- **The three npm CLIs are updated by staging and swapping.** The version the row offered is installed
  into a staging folder, checked there, and swapped in file by file. Reason: npm's own install replaces
  files in place and fails on the first one that is in use, and what it leaves behind when it fails
  half way is not defined.
- **Which CLI is swapped while it is in use** (`swapWhileInUse` in the provider table), from each
  package's real layout:

  | CLI | Layout | While in use |
  |---|---|---|
  | Claude | One program, `bin/claude.exe`, linked from a platform package nested in the package. A running session loads nothing else from the folder. Claude's own updater renames the running program the same way. | Yes |
  | OpenCode | One program, `bin/opencode.exe`, linked from a nested platform package by the package's install script. | Yes, except a move from V1 to V2 |
  | Codex | A script, `bin/codex.js`, and a nested platform package with the main program, several helper programs and libraries. A running session starts the helpers later, by path. | No |

  Codex is not swapped under a running session because that session would then start the new version's
  helpers: a mixed version for as long as the session lives, not only for the swap. Its update is still
  staged first, so the free moment it needs is the swap alone (well under a second), not the download.
  A move of OpenCode from V1 to V2 replaces one package with another and re-links the command, which is
  not a file swap, so it keeps npm's in-place install and needs the CLI free.
- **Grok, Antigravity and Muse are updated by their own updaters, and wait for a free moment.** What each
  does, as seen in its installation: Grok renames its running program aside (`grok.exe.old`) and replaces
  several helper programs beside it; Antigravity replaces its one program; Muse installs each version as
  a file of its own (`muse-bin-<version>.exe`), switches a version file, and holds its own update lock.
  None of them documents that it may run while another session of the same CLI is running, and that was
  not tried on a live installation, so Meridian runs them only when nothing is running the CLI.

*Staging* (`stageUpdate`)

- **The staging folder is inside the CLI's npm prefix**, `.meridian-cli-update/<cli>/staging`, so it is on
  the same drive as the installation and the swap is a rename, never a copy. The live installation is only
  read in this phase.
- **npm installs the exact version the row offered**, with the npm that belongs to the prefix (the
  prefix's own, else the one beside Node), with `--ignore-scripts`. Then the package's own `postinstall`
  is run in the staging folder when it has one: that script puts the platform's program in place. A
  dependency's scripts are never run.
- **Only npm's configured registry, and npm's own integrity check.** No registry is named on the command
  line and nothing that weakens the check (`--force`) is passed.
- **The staged CLI must start and report that version** (`--version`, started from the staging folder).
  A copy that does not start, or reports another version, stops the update before anything is changed.
- **A program that replaces a signed one must be signed by the same publisher.** Every `.exe` and `.dll`
  that would replace an installed file is read with Windows' own check (`Get-AuthenticodeSignature`): a
  signature that is not valid stops the update; where the installed file has a valid signature, the new
  one must have one with the same certificate subject. A program the old version did not have is read
  too, and stops the update when its signature is not valid: it has no installed copy to compare a
  publisher with, but a broken signature is never acceptable. A check that cannot be made stops it too. File
  names reach PowerShell on standard input, never as part of a command.
- **Any stop removes the staged copy and says why in one sentence ending "Nothing was changed."**

*Swapping* (`planSwap`, `applySwap`)

- **A file is replaced without its name ever going missing.** Windows refuses to write to or delete a
  running program, but lets it be renamed and given a second name. So the old file gets a second name
  (a hard link, `<file>.old.<time>`) and the new file is renamed over the first one. A session that is
  running keeps the old file; the next start gets the new one. Where a hard link cannot be made (the file
  system has none), the old file is renamed aside and the new one renamed in, and the name is missing for
  the instant between those two renames.
- **Order: program files first, then the other files, then files the new version no longer has, then the
  command shims in the prefix, and `package.json` last**, because that file is where npm and Meridian read
  the version: it says the new version only when everything else is in place. A file whose bytes are the
  same in both versions is not touched. Shims are added or replaced, never removed.
- **The whole package folder is swapped, nested platform package included**, so `npm ls -g` reads one
  consistent version, and a later ordinary `npm install -g` finds a normal installation to replace.
- **A journal is written before the first file is touched** (`swap.json` beside the staging folder): every
  file, where its old copy is kept, and what replaces it. A failure at any step puts each file back from
  it, last step first, and the row says the previous version was put back.
- **The CLI is then started from its real place.** If it does not report the new version, every file is
  put back the same way. Only after that is the swap committed.
- **A Bridge that stops in the middle is repaired at the next start** (`repairAtStart`). A journal that
  was not committed is undone, so the old version works; one that was committed only has its set-aside
  files removed, so the new one stays. The row says once that the previous version was put back, and the
  first reading of the installations waits for the repair, so it never reads one half swapped. When a
  file could not be put back the row reads `failed` with what to do, even though an installation in that
  state offers no update: that is when the person most needs the line. A journal

  is acted on only when every set-aside name in it is its file's own name followed by `.old.<digits>` and
  nothing more (so it cannot lead into another folder), and every file it names
  is inside the npm prefix it was found in.
- **Set-aside files are removed when nothing uses them**: after a swap, before the next update, and at
  Bridge start. Only files named `<name>.old.<digits>` inside the CLI's own package folder are removed,
  which includes the ones Claude's own updater leaves; each can be hundreds of megabytes. One that is
  still in use cannot be deleted and is left for next time: that is never an error.
- **One update at a time.** A second request while one runs is refused (409), from any window.

*What a row says*

- **A row with an update always has a button that works.** What is running decides only what happens
  after the press. A row is never "In use" with its button off, and nothing ever says to close something.
- **A CLI that is swapped says one quiet line**, "Running sessions keep the old version until they are
  started again.", and nothing about what is running on it, because none of it matters. After the update
  the row names the old version those sessions keep.
- **A CLI that needs a free moment says what is using it**, as a fact, with what the press will do: "In
  use by <program>. The update waits for a free moment." Its button reads **Update when free**.
- **The program is named by what the person knows it as** (`usingProgram`). A CLI started through its
  command shim shows in the process list as `cmd.exe`, which names nothing to look for. So the chain of
  parents is followed past the CLI's own processes, shells and script hosts to the first real program: an
  editor, a terminal program, or the script a script host is running (its file name, or its folder's when
  the script is only called `index` or `main`). A chain that ends at Windows itself (a window opened by
  hand, a scheduled task) is named by the last shell below it. Only a file name is ever taken from a
  command line. The process id is carried beside the text (`blocker.pid`) as a secondary detail.
- **Nothing is said about what is running when there is nothing to install.** A row whose installed
  version is the latest is `current`, "Up to date", with no button.
- **The pop-up lists a row only when there is something to do or to watch:** an update is available,
  waiting, queued or running, or it failed. A CLI updated from the pop-up that is open stays as a result,
  "Updated to <version>", with no button, until Recheck or until the pop-up is closed. The badge counts
  exactly the rows with an update available. New models are not in the number: they have their own heading
  and a dot on the button, and which are new is kept by the Bridge for every device
  ([the updates button](../TECHNICAL-GUIDE.md#browser-behavior)).
- **A failed update keeps its row, says why in plain words, and keeps Retry.** The reason is the step that
  failed and how, never the updater's own output, which can hold paths and tokens.

*After the press*

- **Pressing Update leads to one of three things: the update, a wait that is shown, or a failure with its
  reason.** The row never falls back to a button that is off. This holds whatever is found after the
  press: a process that started a moment later, a terminal tile, a process list that cannot be read.
- **A CLI that is swapped is updated at once.** Nothing of Meridian's is held or closed for it, other
  programs and terminal tiles do not matter, and a terminal that is being started does not delay it.
- **A CLI that needs a free moment is armed when it is not free** (`waiting`): the update is made at the
  first moment nothing is running it. The row says what it waits for, the page reads again every three
  seconds, and **Cancel** (`POST /cli-updates/cancel`) ends the wait and throws a downloaded version away.
- **The checks are short and bounded.** An armed update looks once a second, and reads the process list
  at most every three seconds; each reading has its own time limit. A check that cannot be made is a
  reason to wait and is said as one ("Could not check which programs are running. Checking again."),
  never a reason to start on a guess.
- **Nothing is ever stopped to make a CLI free.** Meridian closes no terminal tile and no outside program:
  what runs in them is the person's, with unsaved state Meridian cannot see.

*Whose process it is*

- **The Bridge knows its own processes; it never guesses from a name.** Every chat, task, plan step and
  review asks the Bridge's record (`CliUseRegistry.begin`) before it starts a CLI and tells it when the CLI
  is gone, and each process started is recorded by its id. In the process list, a process of a CLI is
  Meridian's own when it is one of those, was started by one however far down, or descends from the Bridge
  itself; a process that ended keeps counting for a minute, because a helper it started can outlive it.
  Everything else is an outside program.
- **Meridian's own processes are never called external.** The row says how many chats use the CLI and how
  many of them are replying and idle, and plan steps and reviews by name.
- **A CLI started by hand inside a Meridian terminal is named as that**, not as an outside program: its
  process descends from the Runtime, which owns the terminals. That one name only chooses the words.

*Meridian's own work on a CLI that needs a free moment*

- **Idle chats are closed, not waited for.** The update closes an idle chat's CLI through the same path
  that closes it after ten idle minutes (`evictIdleDriver`): its transcript and session id are kept, and its
  next message starts a new process that resumes the session.
- **Running replies, plan steps and reviews are never cut off.** The update waits for them.
- **New turns on that CLI are held from the moment its update is asked for**, until it has been made,
  has failed or was cancelled. The hold is placed before anything is checked, so nothing can start between
  the last check and the swap. It covers every way a CLI is started, because they all go through the one
  `begin`. Reason: without the hold a plan would start its next step the moment the last one ended and
  keep the CLI busy for ever. Other CLIs are not held.
- **While the wait is for something Meridian does not close, nothing of Meridian's is held.** A terminal
  tile or an outside program can stay for hours, and only the person can end it, so their turns go on
  meanwhile. The hold comes back when nothing of that kind is in the way.
- **A held turn is accepted, shown and saved, never refused.** The message is put in the transcript at once
  with one line saying the CLI is waiting to update or being updated, and is sent when the hold ends.
  Stop ends the wait for that turn. Opening a chat on a held CLI shows its saved transcript and does not
  start the CLI.
- **Every way out releases the hold**: success, failure, the time limit, Cancel, and the Bridge closing.
- **A Bridge restart drops an armed update and its hold, and says so.** The armed CLIs are noted in a small
  file (`cli-update-armed.json` beside the chat store). A Bridge that finds it at start shows on those rows
  that the update was dropped and has to be chosen again, until the next Recheck, update or cancel. A
  version it had downloaded is removed.
- **Update all follows each CLI's own rule**: the ones that are swapped update now, one after another, and
  each of the others waits for its own free moment.

*The run itself*

- Updates run only on request, one CLI after another, host-wide. `POST /cli-updates/run` takes optional ids
  (default: all) and answers 202 with the snapshot; the UI polls `GET /cli-updates` every second while a
  CLI is being updated. An armed update is not a running one: `running` is true only while an update runs.
- For an update that needs its CLI free, a run is refused (409) while a terminal start is in flight, and
  after any `/pty/start` whose outcome the Bridge could not confirm, until the Bridge restarts
  (`pty_start_uncertain`). A swap while in use is not refused for either.
- Subsequent `GET /cli-updates` reads look again at every row that said something was using its CLI, so
  the line clears without a recheck. The process list is read at most every ten seconds for that.
- `/pty/start`, `/models/catalog` and `POST /opencode/models` answer 503, and inventory writes 409, only
  while an update that needs its CLI free is checking for that or replacing files (`holdsStarts`). While
  a version is downloaded, while a CLI is swapped in use, and while an update only waits, they answer as
  usual. Reason: a start is unsafe only when files are replaced under it.
- After each update the version is read again from the installation, and the result is reported from that:
  a changed version is `updated`, an unchanged one `current` ("No version change").
- For the three npm CLIs, the npm registry's `latest` is looked up (4-second timeout, cached 30 minutes,
  last known value kept on failure) to fill `latestVersion` and `updateAvailable`. Grok, Antigravity and Muse
  never report `updateAvailable`, so their rows offer no update in the cockpit.

## Invariants

- The browser never names a credential path or an account home; it names an account id, and the Bridge
  resolves it from the allowlist.
- Keep credential values and private home paths out of account responses; the account handlers audit
  those responses before returning them.
- `shared/models.json` is the only model table; a retired id is upgraded only by `legacyModelUpgrade`.
- Nothing in the repository names a model server, port or model on one person's computer. Local servers
  are found at run time or added by the user; fixtures use invented ids.
- A local model server is only ever sent a bounded GET, or the POST that loads or unloads a model, to a
  checked, pinned address, with no redirect followed and no proxy. A key for one is named by environment variable and never stored, returned or logged.
- A supersession moves saved defaults once, when the new model is first seen; later manual choices stick.
- Open tiles are never restarted by an account, default or CLI change; the change applies at the next
  Open or Restart.
- An absent usage window is unknown, never zero.
- A CLI update never stops a process. One that is swapped replaces files under running sessions, which
  keep the old ones; any other is made only when nothing is running the CLI: Meridian's own idle chats are closed
  the way an idle chat is, and its running work, a terminal tile and an outside program are waited for.
- A press on Update ends in the update, a wait that is shown, or a failure with its reason: never in a
  row whose button is off.
- A swap is journalled before its first file, so a failure or a Bridge that stops leaves the old version
  or the new one working, never a mix.
- No turn is left held: every end of an update, and the Bridge closing, releases its hold.

## Gotchas

- **`GET /accounts` is not free.** Each bound account without recent verification can require a CLI
  probe of up to 20 seconds.
- **The sidebar Recheck writes.** The updates button's Recheck calls `POST /models/inventory/refresh`, which
  can rewrite defaults when it finds a new model, and it does not update the tile pickers' cached list
  (only Settings → Updates publishes it).
- **Usage Refresh has no minimum interval.** Repeated refreshes can call the providers again; Claude requests run two seconds
  apart.
- **The first inventory refresh supersedes nothing**; it only records what exists.
- **One uncertain start blocks updates that need their CLI free.** A `/pty/start` that errored at the proxy leaves
  `pty_start_uncertain` set until the Bridge restarts. A CLI that is swapped while in use can still be updated.
- **`PUT /profiles` takes up to 1 MiB**, the route's own limit. The general body limit
  (`MERIDIAN_BRIDGE_MAX_BODY_BYTES`, 64 KiB by default) does not apply to it; the account routes keep it.
- **Windows assumptions.** CLI update detection, Grok and Antigravity model reads, and the process scan are
  Windows-only; the app-data path needs `APPDATA` or `MERIDIAN_APP_DATA`.

## Tests

| Area | Bridge | UI |
|---|---|---|
| Accounts | `account-api`, `account-auth`, `account-enrollment`, `account-store`, `project-chat-accounts` | `AccountSettings`, `accountClient`, `mc/accountChoice` |
| Usage | `usage/roster` | `mc/UsageStrip`, `mc/usageRoster`, `mc/usageRosterCapped`, `transport/usage` |
| Profiles | `profiles`, `profiles-routes`, `live-harness-models` | `transport/profiles` |
| Models | `model-defaults-policy`, `model-defaults-apply`, `model-family`, `model-fleet`, `model-inventory`, `claude-models`, `codex-models`, `models-catalog`, `model-display`, `server.model-fleet` | `fleet/FleetPanel`, `fleet/controller`, `models/*`, `mc/modelDisplayName`, `chat/ChatModelPicker`, `transport/modelFleet` |
| Local models (cockpit) | none | `models/localModels` (state words, forecast, plan and apply, confirmation), `chat/ChatModelPicker.local` (Local group, swap line, progress, refusal), `models/ProviderModelPicker.local`, `settings/LocalModelsSettings` (servers, add, edit, remove, unload, the switch, the empty state, grouped selects) |
| Local models | `local-models/service` (each adapter against a fake HTTP server: running, not running, loaded state, malformed bodies, redirects, timeouts, two at once, keys, pinning), `local-models/endpoints` (URLs, address ranges, the saved list), `features/local-models` (routes), `local-models/lifecycle` (stateful fake servers per runtime: swap, load only, unload, state changed between plan and apply, a turn running, timeout, cancel, server dies mid-load, two servers at once), `local-models/turn-gate`, `features/local-model-lifecycle` (routes), `project-chat-local-models` (a chat turn through the gate) | none |
| CLI updates | `cli-updates`, `cli-update-providers`, `server.cli-updates`, `cli-use` (the record and the hold), `cli-updates-in-use` (a CLI swapped while in use; one that waits for a free moment, with own, child, outside and tile processes; arm, wait, cancel, fail, restart; every press leading to an update, a wait or a failure; the repair at start), `cli-swap` (the order of a swap, a failure and a dying process at every step, the journal, leftovers), `cli-staged-update` (a stand-in tool whose program is really running: starts in a loop through a swap, wrong version, damaged copy, wrong signer, a real signature, put back when it does not start, repair between two renames), `project-chat-cli-update-hold` (a held message, plan step, Stop and shutdown against the stand-in CLI), `project-chat/review` (a held review) | `cliUpdates/CliUpdatesPanel`, `cliUpdates/controller`, `chat/UpdatesIndicator`, `transport/cliUpdates`; `pnpm review:ui cli-updates` (the pop-up in each state, clicked through in a real browser) |
