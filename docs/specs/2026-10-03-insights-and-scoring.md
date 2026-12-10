# Insights and PM model scoring — build contract

**Owner:** SampleApp / PM · **Date:** 2026-10-03 · **Status:** accepted PM design for the maintainer-authorized arc; not yet implemented.

## Product and UI

Add one **Insights** entry to Meridian's rail, not counters scattered across every terminal. It opens a full-width workspace beside/above the preserved cockpit stage; terminal components/processes are not unmounted or closed. Desktop uses a filter/header row and responsive tables/charts; narrow screens use horizontally scrollable tables and stacked summary cards. Support current light/dark themes, keyboard navigation, accessible chart summaries, empty/loading/stale/partial/error states and drill-down without losing filters.

Shared filters: project (current default, All registered projects opt-in), date range (7d/30d/custom/all), harness, model, role (worker/PM/reviewer), category, difficulty and evidence confidence. Dates display local timezone but store UTC. Scope is explicit everywhere. Compare only the selected population, show denominators and coverage.

**Overview:** accepted slices, reviewed attempts, first-pass acceptance, observed tokens, elapsed work time, unique non-merge commits, plus a concise coverage strip. Include a model-contribution chart and recent evaluated work, not a podium implying a universal best model.

**Models:** sortable rows for exact model + harness + meaningful configuration, accepted slices, attempted slices, review roles, first-pass rate, quality dimensions, send-backs, takeovers, tokens per accepted slice (only fully attributable samples), elapsed-time median and sample count. Drill down to individual slices. Requested/unknown model attribution is separated from observed models. Fewer than five comparable rated slices: “small sample,” no conclusive best/worst recommendation.

**Work:** project/seat/slice/attempt chronology, outcome, reviewer, base/candidate/merge SHAs, source commits, changed files, additions/deletions, task category/difficulty and evidence. A seat number is not an identity over time: retain session/attempt keys. Distinguish code/test/docs/generated/binary where determinable; unknown otherwise. No merge/reset buttons.

**Usage:** input, output, cache-read/cache-write and reasoning tokens where the provider actually exposes them; totals by day/model/project; observed session/turn counts; known API charges or explicitly estimated API-equivalent cost with price-source date/currency. Subscription usage percentages remain quota metrics, not slice tokens or dollars. Show supported-harness coverage and unassigned/shared usage.

**Quality:** dimensional scores, first-pass acceptance, send-back counts/reasons, PM takeover, later escaped defects/regrades, reviewer findings and attribution. Separate provider/infra/spec failures from model quality. Provide the narrative evidence and scoring rubric beside each assessment. Numeric scores are PM judgment, not objective benchmarks.

Explicit exports: CSV for filtered aggregates, JSON for evidence records. Neutralize spreadsheet formula cells. No prompt/output text in routine exports; no credentials, personal account identifiers or full local paths unless explicitly selected and safe. Account display labels/opaque IDs suffice.

## Metric catalog and honest meanings

| Family | Metrics | Source and caveat |
|---|---|---|
| Participation | sessions, observed turns, assigned/reviewed/accepted/rejected slices, review vs implementation contribution | PM record + runtime/harness identity; not total work performed outside tracked scope |
| Delivery | first-candidate acceptance, send-backs, completion/acceptance latency, takeovers, cancellations | PM review/dispatch timestamps; missing timestamps stay null; wall time is not GPU/active thinking time |
| Code activity | unique source commits, changed files, added/deleted lines, test/docs changes, binary flags, branch ahead/behind | Git at pinned SHAs; exclude merge commits by default; do not double-count worker commits and merge commit; rebases/cherry-picks linked when evidence exists |
| Usage | input/output/cache/reasoning/total tokens, supported-turn coverage, unassigned tokens, optional known cost | native harness/provider usage only; cumulative counters converted to deltas; cache/reasoning subsets not added twice |
| Quality | correctness, validation, maintainability, scope discipline, reporting; optional derived weighted score | PM-rated with rubric version, role/category/difficulty, reviewer and evidence |
| Reliability | malformed records, missing telemetry, identity mismatch, aborted/provider-limited work, fallback segments | classify honestly, not all as model defects |
| Efficiency | elapsed median/p90, measured tokens per accepted slice, known spend per accepted slice, rework share | only comparable fully attributable samples; no tokens/second claim without real generation interval |
| Trend | model usage share, accepted-work share, score distributions/time trend, post-merge regressions | display sample counts and changes in task mix; not causal claims of superiority |

Do not implement metric-shaped fiction just to fill every cell. Every adapter declares supported fields and why unsupported metrics are unavailable. A billed cost, estimate and subscription entitlement are separate concepts.

## Records and storage

### PM research record (canonical per project)

`docs/model-performance.jsonl` is a tracked append-only UTF-8 JSONL dataset. `docs/model-performance.md` is the short schema/rubric, not a second outcome ledger. PM is the sole normal writer. GIT history + plan + this dataset are sufficient; do not create an attempt execution engine.

Schema **meridian-model-performance/v1**:

- `schemaVersion: 1`, `recordId` stable UUID, `recordType: assessment|correction`, `recordedAt` ISO UTC, `supersedes` UUID or null.
- `projectKey`, `plan`, `sliceId`, `attempt` positive integer, `role: implementer|reviewer|pm`, `category: bugfix|feature|refactor|tests|docs|investigation|integration`, `difficulty: small|medium|large` set in brief before work.
- `seatId`, `sessionId`, `taskId` optional/nullable as available; `harness`, `requestedModel`, `launchedModel`, `observedModel` nullable exact strings; `modelEvidence: [{kind, ref, note}]`; `modelConfidence: observed|launch-only|requested-only|unknown|mixed`; effort/context configuration when known. No inventing `subscription-default` as the actual Muse model.
- `baseSha`, `candidateShas: []`, `mergeSha` nullable; `startedAt`, `submittedAt`, `reviewedAt`, `acceptedAt` nullable. Record actual clock observations, never infer from an unrelated file mtime.
- `outcome: clean|accepted|re-kicked|parked|salvaged|good-judgment|failed|spec-error` retains legacy vocabulary and matches `scripts/pm/score.py`; `accepted: true|false|null`, `firstPass: true|false|null`, `sendBacks`, `pmTakeover: boolean`.
- `failureAttribution: model|pm-spec|pm-review|provider|infrastructure|mixed|none|unknown`, plus explanation. Unassessable provider-limited/empty runs have null scores; do not assign zero.
- `rubricVersion: 1`, `scores: {correctness, validation, maintainability, scope, reporting}` each integer 1–5 or null; `scoreRationale` per scored dimension. Derived aggregate is not a hand-entered independent number.
- `reviewer: {agent, harness, model}` with unknowns allowed; `evidence: [{kind: test|diff|behavior|commit|review|provider|other, ref, summary}]`, `summary`, `limitations`.
- `usageRefs: []`, `contributionRefs: []`; raw token counts are not repeatedly copied into each narrative assessment. Collector evidence remains separately keyed.

Corrections append and reference the prior record. The current view resolves a validated supersession chain without erasing originals or counting corrected assessments twice. Duplicate record IDs and cycles fail validation. Conflicting concurrent corrections stay visible, not last-write-wins silently. Reject path escapes, symlink surprises and malformed rows without truncating existing bytes. PM helper uses a file lock/atomic append strategy compatible with Windows; interruption/torn-tail recovery must retain damaged bytes and report it, never guess.

### Usage/contribution facts

New internal telemetry is local under Meridian app data, logically separate from version-controlled PM judgments. Prefer append-only small facts with rebuildable bounded indexes; no external database service. Writers are serialized and tested. Records carry stable event IDs, UTC timestamps, project/session/harness run IDs, exact model segments, metric units, provider source identity, scope and confidence. Keep collection offsets/fingerprints to avoid recounting after restart or log rotation.

Bridge aggregates only registered project roots and explicit harness homes discovered through existing safe bindings. A caller cannot ask the API to read arbitrary filesystem paths. Auth gates match the repaired Bridge contract. Default response is bounded/paginated, cached and cancellation-aware; no full-transcript scan on each UI poll. Collect parsable usage envelopes and metadata; never persist prompt/reply contents merely for statistics.

## Collection and attribution rules

1. Inspect actual supported harness output formats before implementing each collector; do not assume token schemas. Keep redacted authentic fixtures with provenance and synthetic adversarial fixtures clearly labeled.
2. Capability matrix covers Claude, Codex, OpenCode, Grok, Antigravity and Muse. Start with adapters whose usage is verifiable; unavailable fields remain unsupported with a documented reason. “All harnesses supported” cannot mean fabricated token estimates.
3. Reconcile cumulative and per-turn counters once. Distinguish cache input already included in input totals and reasoning already included in output totals. Retried/provider-fallback segments retain separate model attribution and one stable event identity.
4. Attribute a session to a project using verified worktree/project mapping, then a slice only with matching session/task/time evidence. Sessions spanning several slices are apportioned only with actual boundaries; otherwise show session-scoped/unassigned usage, not equal division.
5. Model credit follows observed execution; requested labels remain useful but cannot silently become observed identity. Mixed-model work is segmented or marked mixed.
6. Commit attribution uses pinned candidate SHAs and task/seat evidence, not author email alone. A PM integration commit does not credit the PM with all worker code; takeover and co-authored work remain explicit.
7. Backfill historical narrative logs read-only and idempotently, preserving source path/hash/row and literal original text in an optional legacy view. No inferred numeric grades, durations or model attribution. Existing trusted numeric records can be imported only with original scale/provenance.
8. Existing legacy file never changes. Preserve its full bytes as an archival source if copied; do not condense, split or overwrite it. UI indexes are derived, not the archival dataset. Legacy views and new rubric views stay separately filterable.

## PM rubric and workflow

Rate every reviewed slice attempt before moving to the next slice. The PM checks candidate code and evidence, not only a worker's summary. Roles are distinct; a reviewer is evaluated on supported/missed findings and evidence, not implementation line count. Difficulty/category are frozen at dispatch and any change is explained.

| Score | Anchor |
|---|---|
| 1 | Substantially wrong, unsafe, or materially outside scope; requires replacement or takeover |
| 2 | Major corrections required before acceptable work |
| 3 | Meets the bar after ordinary corrections; adequate but uneven |
| 4 | Strong, correct and well-verified with only minor issues |
| 5 | Excellent first-candidate work with convincing evidence and sound judgment; not merely many tests |

Dimensions: **correctness** (acceptance and failure-path behavior), **validation** (relevant meaningful tests/live evidence), **maintainability** (clarity and fit), **scope** (ownership and instruction discipline), **reporting** (honest, useful handoff). Each dimension needs evidence; null is allowed if unobservable. Optional overall score is a calculated 1–5 weighted mean: correctness 40%, validation 20%, maintainability 20%, scope 10%, reporting 10%, displayed only when all dimensions exist. Do not derive historical values from adjectives.

The PM logs rejects as well as passes, all send-backs, later defects and PM takeovers. Spec mistakes are PM mistakes. Provider rate limits and infrastructure failures are not automatically poor model scores. PM-written replacements get a separate contribution/assessment linked to the original attempt. Include the research record ID in plan integration notes so omissions can be checked manually or with the local read-only validator.

## Required acceptance cases

Test duplicate events/restarts/log rotation, cumulative counters, nested token components, missing fields, malformed records/torn tail, correction conflicts/cycles, mixed/fallback models, two projects with same seat number, renamed/moved worktrees, cherry-picks/merges, unknown identity, partial collection, date boundaries/DST, pagination and redaction. UI must not imply “0 tokens” on an unsupported harness or a quality winner on one easy task. Exercise a real fresh data path through Bridge and UI with no seeded fake production records.
