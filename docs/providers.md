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
| Models | [`model-defaults-policy.ts`](../apps/bridge/src/model-defaults-policy.ts), [`model-inventory.ts`](../apps/bridge/src/model-inventory.ts), [`model-family.ts`](../apps/bridge/src/model-family.ts), [`model-fleet.ts`](../apps/bridge/src/model-fleet.ts), [`model-defaults-apply.ts`](../apps/bridge/src/model-defaults-apply.ts), [`codex-models.ts`](../apps/bridge/src/codex-models.ts), [`models-catalog.ts`](../apps/bridge/src/models-catalog.ts) | `GET /models/inventory`, `POST /models/inventory/refresh`, `PUT /models/defaults`, `GET /models/catalog`, `GET /models/codex`, `GET\|PUT /models/policy` | Settings → Updates → Models and Defaults ([`fleet/FleetPanel.tsx`](../apps/ui/src/fleet/FleetPanel.tsx)); every model picker ([`models/registry.ts`](../apps/ui/src/models/registry.ts), [`chat/ChatModelPicker.tsx`](../apps/ui/src/chat/ChatModelPicker.tsx), [`models/ProviderModelPicker.tsx`](../apps/ui/src/models/ProviderModelPicker.tsx)) |
| Local models | [`local-models/service.ts`](../apps/bridge/src/local-models/service.ts), [`local-models/adapters/`](../apps/bridge/src/local-models/adapters/), [`local-models/http.ts`](../apps/bridge/src/local-models/http.ts), [`local-models/endpoints.ts`](../apps/bridge/src/local-models/endpoints.ts) | `GET /models/local`, `PUT /models/local/endpoints` | None yet |
| CLI updates | [`cli-updates.ts`](../apps/bridge/src/cli-updates.ts), [`cli-update-providers.ts`](../apps/bridge/src/cli-update-providers.ts) | `GET /cli-updates`, `POST /cli-updates/refresh`, `POST /cli-updates/run` | Settings → Updates → Update CLIs ([`cliUpdates/CliUpdatesPanel.tsx`](../apps/ui/src/cliUpdates/CliUpdatesPanel.tsx)); the updates button in the Projects & Tasks sidebar foot ([`chat/UpdatesIndicator.tsx`](../apps/ui/src/chat/UpdatesIndicator.tsx)) |

Every route is declared once in [`routes-table.ts`](../apps/bridge/src/routes-table.ts) and claimed by one
feature in [`features/routing.ts`](../apps/bridge/src/features/routing.ts). All of them require the cockpit
bearer token.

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
| `models-catalog.json` | `ModelsCatalog` | OpenCode provider catalogue (Zen, OpenRouter, Nous), stripped to picker fields | Serves stale on fetch failure |

Browser-side keys: `meridian.seenProviderModels.v1` (new-model badge), `meridian.fastMode.<cli>` (Fast switch),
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
five minutes it runs `claude auth status` or `codex login status` with that home (20-second timeout) and
records `ready`, `login_required` or `temporary_failure`. The CLI is `MERIDIAN_CLAUDE_CLI` /
`MERIDIAN_CODEX_CLI`, else the npm shim in `%APPDATA%\npm`, else `~\.local\bin\<cli>.exe`, else `PATH`.
The refresh is skipped silently while a CLI update runs. The response is audited for secrets and paths
before it is sent (`auditSecretFree`).

**Policy.** `PUT /accounts/policy` takes `{expectedRevision, policy}`. Each provider has one `primary`,
an ordered `fallbackOrder` and an `automaticFallback` flag. All references must be distinct registered ids
of that provider. A changed provider needs a bound, verified primary and, when automatic fallback is set,
verified fallbacks. Choosing **Use as fallback** enables automatic failover for that provider. Removing
the last active fallback turns it off. Accounts outside the active order are available for manual use.

`launchAccounts` maps each provider to its effective default. With automatic failover on, the Bridge
checks the primary and then each fallback against the current health and home bindings, choosing the
first verified, ready account with a binding. If none qualifies or failover is off, it keeps the primary.
This selection happens before launch. A failed turn is never retried under a different account.

**Where the account is applied.**

- *Terminal tiles.* The UI resolves the account (`resolveAccountId` in
  [accountChoice.ts](../apps/ui/src/mc/accountChoice.ts)): the explicit pick, then the effective default from the roster
  (`policyPrimaryFor` in [`launchRoster.ts`](../apps/ui/src/mc/launchRoster.ts)), then
  the provider default, then the first account. The Bridge then turns `account_id` (or a profile's
  `accountRef`) into `CLAUDE_CONFIG_DIR` or `CODEX_HOME` on `POST /pty/start`
  ([`pty-start.ts`](../apps/bridge/src/pty-start.ts)). An unknown, unbound or wrong-provider account refuses
  the start; no account requested means the CLI's own default home.
- *Project chat and task sessions* resolve the same default from account health and policy
  (`resolveAccountEnv` in [`project-chat.ts`](../apps/bridge/src/project-chat.ts)). A saved primary change
  stamps older rows so a reopened conversation is not resumed under the other account.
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

- Results are cached five minutes or until the account revision changes. `POST /usage/refresh` bypasses the cache; concurrent refreshes share one
  run, but there is no minimum interval.
- A failed fetch keeps the last good reading as `stale` with a note; with no earlier reading the status is
  `unknown` or `needs_login`. A window the provider did not report is listed in `unknownWindows`: absent is
  never 0%.
- A Claude home that holds `oauth-token.txt` cannot read usage; its meter is `unknown` with the note
  "year token cannot read usage".
- Near cap is weekly ≥ 90% or five-hour ≥ 95%. A profile without an `accountRef` is measured against the
  policy primary. No profile is treated as local by its model's name: nothing in the catalogue is a local
  model.

The quota strip loads on mount and every five minutes while the Terminals screen is active. Chip states are
words, not glyphs: `ok`, `near cap`, `capped`, `stale`, `error`, `login required`, `unknown`.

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
[`shared/contracts/local-models.d.ts`](../shared/contracts/local-models.d.ts)). Detection only reads:
nothing here loads, unloads or starts a model. What it finds can be run in OpenCode sessions
([Running a local model](#running-a-local-model)).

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

The capability flags describe what the server offers; Meridian does not call any of those requests here.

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
- *Only a few fields survive.* Model ids (up to 512 characters, 500 per server), display names, a version
  string and token counts, each checked for type, length and control characters. Nothing else from a body is
  kept, returned or logged.

**Endpoints the user added.** `PUT /models/local/endpoints` takes `{ "endpoints": [{ id?, name, baseUrl,
apiKeyEnv? }] }` and replaces the whole saved list: a row without an `id` is new, a missing row is removed.
At most 32 rows, no two with the same address; any invalid row refuses the whole request with 400 and the
saved list is unchanged. The answer is a fresh `GET /models/local`. The list is `local-endpoints.json` in the
Bridge's data folder, replaced through the shared atomic writer. A saved row that no longer passes the checks
is skipped on read, and a file that is not a list is ignored (the default ports are still asked) and copied
to `local-endpoints.json.bak` before the next save replaces it.

**A key is named, never held.** `apiKeyEnv` is the name of an environment variable in the Bridge's
environment. The Bridge reads it at the moment it sends a request to that endpoint, as `Authorization:
Bearer`, and to no other address. The key is not written to the file, returned by a route (`hasApiKey` says
only whether the variable is set) or logged. Reason: Meridian has no secret store, and a key in a JSON file
in the data folder would end up in backups and support bundles. A request that carries a field named
`apiKey`, or a value that is not a variable name, is refused.

**Cache and CLI updates.** An answer is reused for five seconds; `?refresh=1` asks again, and a save always
does. Concurrent reads share one probe. While a CLI update run is active both routes answer 503
`cli_update_in_progress`, the same rule as `/models/catalog`.

**No local provider is built in.** Meridian's OpenCode provider settings
([`shared/opencode.seed.json`](../shared/opencode.seed.json)) and the model catalogue name no server, port or
model on anyone's computer. `llama.cpp` is listed under OpenCode's `retiredProviders` in `shared/models.json`
because Meridian once configured a provider of that id: a saved profile or a terminal start that still names
a `llama.cpp/<model>` id is moved to the OpenCode default by `legacyModelUpgrade` (the profile when it is
loaded, the start with a `retired model … launches as …` line in the Bridge log). A provider Meridian writes
for a detected server must therefore use another id, which is why llama.cpp's is `llamacpp`.

### Running a local model

Meridian never calls a model itself. A local model runs in OpenCode, which reaches any OpenAI-compatible
server through a provider entry in its settings.

**The id.** A local model is `opencode:<providerId>/<modelId>`
([`shared/local-model-id.js`](../shared/local-model-id.js), used by the Bridge and the cockpit). The model id
is kept exactly as the server reports it, tags and slashes included; display names go through
`shared/model-display.js`. The provider id names the server, is in every `LocalRuntime` as `providerId`, and
is the same whether or not the server is answering:

| Server | Provider id |
|---|---|
| Default port 11434 / 1234 / 8080 / 8000 | `ollama` / `lmstudio` / `llamacpp` / `vllm` |
| A server the user added | `local-<endpoint id in lower case>` |

Reason for naming a default port's provider after the port and not after what answers there: the id is
stored in saved defaults and must not change when the server is switched off, restarted as another runtime,
or not yet recognised. Because the ids come from two closed sets (those four, and the `local-` prefix), any
code can tell a local model from its text alone, without asking a server: the usage roster, the reviewer pick
and supersession all do. Endpoint ids are therefore unique without regard to case, and two that differ only
in case are refused when saved.

**Known but unavailable.** `LocalModelsService.servers()` is what sessions and validators read: every server
that lists models now, and every known server that is not answering but listed models the last time it did
(`available: false`). The last list of each server is kept in `local-models-seen.json` in the Bridge's data
folder ([`seen.ts`](../apps/bridge/src/local-models/seen.ts)): ids, names and context sizes only, dropped
for a server Meridian no longer asks. Reason: a model saved as a default must not look unknown, and be
replaced, because its server was switched off when the Bridge started. A model its server no longer lists
while it is running is gone, and is treated like any other model that disappeared.

**Provider settings.** At every OpenCode session start the Bridge writes one provider per such server into
the global config of the private OpenCode home of the session's folder
([`opencode-terminal-config.ts`](../apps/bridge/src/opencode-terminal-config.ts),
[`opencode-providers.ts`](../apps/bridge/src/local-models/opencode-providers.ts)): the server's
OpenAI-compatible base URL, its models by id and name, and a `limit` where the context size is known. A
server that is not answering is written too, with its last list, so a session opened while it is off can use
it once it is started without being reopened.

- *Never in a folder, never committed.* The settings are generated from detection at that moment and live
  only in the private home. A task's copy and a project folder are not touched.
- *A folder with its own `opencode.json` still speaks for itself.* OpenCode merges its global config with a
  folder's file and the folder's file wins where they overlap, so the home then holds only the local
  providers and the folder's file is left exactly as it is. The same merge is how a task works: its copy
  carries the provider settings file as `opencode.json` ([`prepare-task.ts`](../apps/bridge/src/sessions/prepare-task.ts)),
  and the local providers come from the home. This is why task preparation writes no local provider.
- *Terminals and chats share one home* per folder. A terminal in a folder with no `opencode.json` starts
  from the provider settings file and adds the local providers; a chat or task keeps what the home holds
  and only brings its local providers up to date. Both write the same text for the same servers, so neither
  rewrites the other's file.
- *The provider form.* Entries use `provider` with `npm: "@ai-sdk/openai-compatible"` and
  `options.baseURL`. OpenCode 2 documents `providers` with `package` and `settings` and marks the older
  form deprecated but still reads it; OpenCode 1 reads only the older form, and Meridian runs either. In
  that form a model's `limit` needs an output size beside the context size, and no server reports one, so a
  quarter of the context, at most 8192 tokens, is reserved for the reply. The context size written is the
  one the server reports, which for a loaded model is the size it was loaded with. OpenCode's own
  instructions and tool descriptions take several thousand tokens, so a model loaded with a window of about
  8000 tokens or less makes OpenCode summarise the conversation before the first reply and the turn fails;
  the fix is to load the model with a larger window, not to write a larger number here.
- *A key is still only named.* An endpoint's key reaches OpenCode as `{env:NAME}`, which OpenCode resolves
  from its own environment. It is written only when the variable is set where the Bridge runs.

**Validation.** A local id is accepted wherever a model is checked, when its server is one of those above:
the chat catalogue lists every such model (so every chat and task check passes), `PUT /models/defaults`
accepts it though it is in no inventory, and a profile may name it. `legacyModelUpgrade` leaves it alone.
Supersession ignores local models in both places it could act (`detectSupersessions` and
`planModelChanges`). Reason: what is installed on a local server is the user's choice, and a newer model
appearing there retires nothing.

**No account, no limits.** A profile on a local model has no account and no usage window: the usage roster
reports it with no account, never near a cap and with nothing unknown, so account fallback never starts from
it. The paid Fast lane exists only for Claude and Codex and so never applies.

**Reviews.** `pickReviewerModel` and `pickNextFallbackReviewerModel` never return a local model, ranked or
not. Reason: an automatic pick must not swap what is loaded on the user's computer or wait on it. A person
can still choose one for a review by hand.

**When the model cannot answer.** As a turn starts on a local model the servers are asked afresh. If the
server is not running, does not answer, wants a key, or no longer has the model, the turn is not put to
OpenCode and the chat shows one sentence naming the server and the model and what to do
(`localModelProblem`), in place of whatever the CLI says about a refused connection. The CLI session is
left as it was, so the same message can be sent again once the server is up.

**Tests.** [`opencode-providers.test.ts`](../apps/bridge/src/local-models/opencode-providers.test.ts) (ids,
provider generation, merging, wording), [`servers.test.ts`](../apps/bridge/src/local-models/servers.test.ts)
(provider ids, the last-seen list), [`validators.test.ts`](../apps/bridge/src/local-models/validators.test.ts)
(defaults, profiles, supersession, reviewer pick),
[`opencode-terminal-config.test.ts`](../apps/bridge/src/opencode-terminal-config.test.ts) (what is written
where) and [`project-chat-local-models.test.ts`](../apps/bridge/src/project-chat-local-models.test.ts) (a
chat end to end against a stand-in OpenCode).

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
  scan), or when Muse's update lock exists. Subsequent `GET /cli-updates` reads re-check any cached `busy`
  rows against live tiles, running processes and Muse's lock file so a finished process clears without
  requiring a manual refresh.
- While a run is active, `/pty/start`, `/models/catalog` and `POST /opencode/models` answer 503 and inventory
  writes answer 409.
- After each update the version is read again; an unchanged version is `current` ("No version change").
- For the three npm CLIs, the npm registry's `latest` is looked up (4-second timeout, cached 30 minutes,
  last known value kept on failure) to fill `latestVersion` and `updateAvailable`. Grok, Antigravity and Muse
  never report `updateAvailable`.

## Invariants

- The browser never names a credential path or an account home; it names an account id, and the Bridge
  resolves it from the allowlist.
- Keep credential values and private home paths out of account responses; the account handlers audit
  those responses before returning them.
- `shared/models.json` is the only model table; a retired id is upgraded only by `legacyModelUpgrade`.
- Nothing in the repository names a model server, port or model on one person's computer. Local servers
  are found at run time or added by the user; fixtures use invented ids.
- A local model server is only ever sent a bounded GET to a checked, pinned address, with no redirect
  followed and no proxy. A key for one is named by environment variable and never stored, returned or logged.
- A supersession moves saved defaults once, when the new model is first seen; later manual choices stick.
- Open tiles are never restarted by an account, default or CLI change; the change applies at the next
  Open or Restart.
- An absent usage window is unknown, never zero.
- CLI updates never run while a terminal start is in flight or with a tile open on that installation.

## Gotchas

- **`GET /accounts` is not free.** Each bound account without recent verification can require a CLI
  probe of up to 20 seconds.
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
- **Windows assumptions.** CLI update detection, Grok and Antigravity model reads, and the process scan are
  Windows-only; the app-data path needs `APPDATA` or `MERIDIAN_APP_DATA`.

## Tests

| Area | Bridge | UI |
|---|---|---|
| Accounts | `account-api`, `account-auth`, `account-enrollment`, `account-store`, `project-chat-accounts` | `AccountSettings`, `accountClient`, `mc/accountChoice` |
| Usage | `usage/roster` | `mc/UsageStrip`, `mc/usageRoster`, `mc/usageRosterCapped`, `transport/usage` |
| Profiles | `profiles`, `profiles-routes`, `live-harness-models` | `transport/profiles` |
| Models | `model-defaults-policy`, `model-defaults-apply`, `model-family`, `model-fleet`, `model-inventory`, `codex-models`, `models-catalog`, `model-display`, `server.model-fleet` | `fleet/FleetPanel`, `fleet/controller`, `models/*`, `mc/modelDisplayName`, `chat/ChatModelPicker`, `transport/modelFleet` |
| Local models | `local-models/service` (each adapter against a fake HTTP server: running, not running, loaded state, malformed bodies, redirects, timeouts, two at once, keys, pinning), `local-models/endpoints` (URLs, address ranges, the saved list), `features/local-models` (routes) | none |
| CLI updates | `cli-updates`, `cli-update-providers`, `server.cli-updates` | `cliUpdates/CliUpdatesPanel`, `cliUpdates/controller`, `chat/UpdatesIndicator`, `transport/cliUpdates` |
