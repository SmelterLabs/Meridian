# Fleet model defaults: contract

Frozen by the PM on 2026-11-18 for `docs/plans/2026-11-18-fleet-model-defaults-plan.md`. The TypeScript types are in `apps/bridge/src/model-fleet-types.ts`; the UI mirrors them in `apps/ui/src/transport/modelFleet.ts`.

## Model families

One rule for every harness. Split the id on `-`. The **version** is the first run of consecutive tokens that are purely numeric (digits with optional dots): `6.2`, `4`, or `5`,`5`. The **family** is every other token joined with `-`. An id with no numeric token has no family and is never superseded or a successor.

| id | family | version |
|---|---|---|
| `gpt-6.2-sol` | `gpt-sol` | 6.2 |
| `gpt-6.1-sol-900k` | `gpt-sol-900k` | 6.1 |
| `gpt-6-sol` | `gpt-sol` | 6 |
| `gpt-5.5` | `gpt` | 5.5 |
| `claude-opus-5-5` | `claude-opus` | 5.5 |
| `grok-4.7` | `grok` | 4.7 |
| `grok-4.7-build-fast` | `grok-build-fast` | 4.7 |
| `gemini-4-hydrogen-high` | `gemini-hydrogen-high` | 4 |
| `gemini-3.8-flash-high` | `gemini-flash-high` | 3.8 |
| `opus[1m]`, `gpt-oss-120b-medium`, `llama.cpp/qwen3.8-27b`, `subscription-default` | none | none |

Versions compare numerically, part by part; a missing part is 0 (6 < 6.1 < 6.2 < 6.10).

A family rename (Gemini 3.8 Flash to Gemini 4 Hydrogen) is not detectable and stays a hand-written entry in `normalizePersistedModel`.

## When a supersession fires

The Bridge keeps the set of model ids it has already seen per harness (`model-inventory.json` in appData, next to `profiles.json`). On a refresh, for each harness read live:

1. A **successor** is an id that is in the current list, was not in the known set, has a family, and is the highest version of that family in the current list.
2. For each successor, every id in the known set or the current list with the same family and a lower version yields `{harness, from: <older>, to: <successor>}`.
3. The known set becomes known ∪ current. So a supersession fires once, at the refresh that first sees the new model. Choosing the older model again afterwards sticks until the next new release.
4. The very first refresh on a machine (no stored known set) records the current list and yields no supersessions.
5. A harness whose live read failed (static fallback) yields nothing and its known set is unchanged.
6. Codex only: `-900k` is Meridian's own suffix (the base model plus a launch flag) and the CLI never lists it. The Codex inventory therefore adds `<id>-900k` after each live model whose family already has a `-900k` id in Meridian's static list. `gpt-sol-900k` is its own family, so `gpt-6.2-sol-900k` → `gpt-6.3-sol-900k` follows from rules 1 and 2 with no special case.
7. Hidden models (Codex `visibility: hide`) are never in the inventory.

## What a change does to saved selections

For a supersession `{harness, from, to}`: every saved profile on that harness whose model is `from` becomes `to`, and every worker seat on that harness (all projects) whose model is `from` becomes `to`. A profile keeps its effort when `to` supports it, otherwise takes the first effort `to` supports.

For a default change `{harness, model, effort}`: the harness default profile (id equal to the harness, else the first profile on that harness; the same choice `policyViewFromProfiles` makes) takes the model and effort. Every worker seat on that harness whose model equalled the default's previous model moves to the new model. Seats on any other model were set on purpose and stay.

A model is acceptable when it is in Meridian's static `SELECTABLE_MODELS` or in the live inventory for that harness. An effort is acceptable when the live inventory lists it for that model, or, when the inventory lists none, when `effortOptionsForModel` does.

Running tiles are never touched. A changed seat launches its new model the next time its tile starts.

## HTTP (Bridge, daemon-token authenticated like `/cli-updates`)

- `GET /models/inventory` returns `ModelFleetSnapshot`. Never runs a CLI; before the first refresh `refreshedAt` is null and every harness is `static`.
- `POST /models/inventory/refresh`, body `{}`: re-reads every CLI, applies supersessions, returns the snapshot. 409 `{"code":"cli_update_in_progress"}` while a CLI update runs. Concurrent refreshes coalesce.
- `PUT /models/defaults`, body `{"harness","model","effort"}`: applies a default change, returns the snapshot. 400 `{"code":"model_not_selectable"}` or `{"code":"effort_not_supported"}`; unknown keys, unknown harness, non-object or a body over 4 KiB are 400 `{"code":"bad_request"}`.
- After a CLI update run finishes, the Bridge runs one refresh on its own.

No route accepts a command, a path or an environment value.

## Live sources

| Harness | Source |
|---|---|
| codex | the installed CLI's `model/list` over `codex app-server --stdio`, once per bound Codex home, through the `codex-models.ts` loader; an account whose probe fails falls back to its `models_cache.json`; visible models only; efforts from the list |
| grok | `grok models`: lines `  * <id> (default)` and `  - <id>` under `Available models:` |
| antigravity | `agy models`: lines `<id><TAB><label>` after `Fetching available models...` |
| claude, opencode, muse | static (`SELECTABLE_MODELS`); no CLI list exists |

Captured 2026-11-18 on the maintainer's PC, for test fixtures:

```
You are logged in with grok.com.

Default model: grok-4.7

Available models:
  * grok-4.7 (default)
  - grok-4.7-build-fast
  - grok-4.6
  - grok-4.5
```

```
Fetching available models...
gemini-4-neon-high	Gemini 4 Neon (High)
gemini-4-argon-high	Gemini 4 Argon (High)
gemini-4-hydrogen-high	Gemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh	Gemini 4 Hydrogen (XHigh)
gemini-pro-orchestrator-neon	Orchestrator (Neon)
gemini-3.8-flash-high	Gemini 3.8 Flash (High)
claude-opus-5-5-high	Claude Opus 5.5 (High)
gpt-oss-120b-medium	GPT-OSS 120B (Medium)
```
