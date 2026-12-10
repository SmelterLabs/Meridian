# SPEC — The line controller (factory line, Stages 2 to 4)

**From:** PM session, 2026-11-21 · **Plan:** `docs/plans/2026-11-21-factory-line-plan.md`

## What it is

A small piece of plain code in the Bridge that moves a task along the line. It contains no model and keeps
no state of its own: every decision is recomputed from files (task files, job records, gate results, review
records) each time it runs, so a Bridge restart loses nothing. It is the replacement for the AI Conductor
that was torn out on 2026-09-23, and the rule in `AGENTS.md` binds it: no AI conductor, no acceptance by
opinion, the maintainer approves each merge.

The parts already exist as tested modules with no wiring between them:

| Module | What it does |
|---|---|
| `apps/bridge/src/jobs/` | Starts a harness in one-shot mode in a seat and records how it ended |
| `apps/bridge/src/gate/` | Runs the project's checks and held-back tests on a candidate commit |
| `apps/bridge/src/line/` | Task files (`tasks/<id>.md`), allowed state changes, and the seat-picking rule |
| `apps/bridge/src/review/` | Picks a reviewer of a different harness and validates its verdict |
| `apps/bridge/src/seat-open.ts` | Resolves a seat's launch identity on the server |

## The tick

`tick(projectKey)` is one pass. It is idempotent: running it twice in a row changes nothing the second time.
It runs when a job ends, when a decision is made, when a task file changes, and on a 30 second timer while
the line is enabled for a project. One tick per project at a time (a second request while one is running
is coalesced into a single follow-up run).

1. **Read.** Task files from the project's `tasks/` folder on the integration branch checkout; the seats in
   eligibility order with their facts (registry, live tiles, activity rows, git state, running jobs, quota);
   job, gate and review records.
2. **Advance running tasks.** For each task in `running` whose job has ended:
   - job `succeeded` and the seat has a new commit on its branch and a clean worktree: the candidate is the
     seat's HEAD; the task goes to `gating` and a gate run starts.
   - job succeeded with no new commit, or a dirty worktree, or any other job end state: the attempt failed
     with that reason (in plain words).
3. **Advance gating tasks.** For each task in `gating` whose gate run has ended:
   - passed: the task goes to `review`; a review run is started on the reviewer `planReview` picks (if none
     qualifies the task still goes to `review`, with that fact recorded).
   - failed: the attempt failed, with the failing gate's id and output tail.
4. **A failed attempt.** `attempts` goes up by one. Under the limit (two automatic re-runs, so three attempts
   in all): the same seat gets a new job whose prompt is the standard prompt plus "The previous attempt
   failed the gate. Read ATTEMPT-FEEDBACK.md in this folder first." The controller writes that file (the
   failure reason and the gate output tail) into the seat, untracked. At the limit: the task goes to `parked`
   with the reason, and the seat is left as it is for a person to look at.
5. **Hand out ready tasks.** `planAssignments` picks task and seat pairs (eligibility order with rotation,
   overlap and dependency rules, concurrency cap). For each pair: fast-forward the seat's branch to the
   integration branch (refuse and record why if it cannot fast-forward), write the task body to
   `AGENT-TASK.md` in the seat, start the job, set the task to `running` with the seat and job id, and record
   the seat as the last dispatched.
6. **Write.** Each task-file change is one commit on the integration branch by the controller ("line: S1-B
   running on w2 (job …)"), so the history of the line is the git log. Gate, review and attempt details are
   in the Bridge state directory and are joined in when a task is read.

## Decisions (the maintainer's part)

A task in `review` waits for a person. `POST /line/tasks/:id/decision`:

- `merge`: allowed only when the latest gate passed on the current candidate. The controller rebases the
  candidate onto the current integration branch in a scratch worktree, re-runs the gate there, and only if it
  passes merges with `--no-ff` and pushes. A rebase conflict or a failed re-gate refuses the merge and says
  why; the task stays in `review`. Merges are serialised: one at a time per project.
- `send_back` with a note: the note becomes `ATTEMPT-FEEDBACK.md`, and the task returns to `running` on the
  same seat. Does not count against the automatic re-run limit.
- `drop`: the task goes to `dropped`. Nothing is deleted.
- `retry` (parked tasks only): attempts reset to zero and the task returns to `ready`.

The line never merges without a `merge` decision. That is deliberate and is not a setting.

## The switch

The line is **off** by default for every project. `PUT /line/settings` `{ projectKey, enabled, maxConcurrent }`
turns it on. While off, ticks still read and report (the snapshot is always available) but hand out nothing
and start nothing.

## Routes

All behind the cockpit token and declared in `routes-table.ts`. Shapes are `shared/contracts/line.d.ts`.

| Route | Returns |
|---|---|
| `GET /line?project=` | `LineSnapshot` |
| `GET /line/tasks/:id?project=` | `LineTaskDetail` |
| `POST /line/tasks/:id/decision?project=` | `LineDecisionResult` |
| `PUT /line/settings` | `LineSnapshot` |
| `POST /line/tick?project=` | `LineSnapshot` after one tick (for the PM and for tests) |

## Limits that are not settings

Three jobs at once across a project. One job per Codex login and one Grok job at a time (the job routes
already refuse more). A seat whose account is under 10 percent of its weekly allowance is skipped. The line
never touches a seat that has an interactive tile showing work in progress.

## Slices

| Slice | What | Owns |
|---|---|---|
| S3-B | The controller: tick, attempt log, feedback file, settings, routes, timer, startup | `apps/bridge/src/line/controller.ts` and friends, wiring in `server.ts`, `routes-table.ts`, `scripts/pm/line.py` |
| S4-B | Merge: rebase in a scratch worktree, re-gate, `--no-ff` merge, push, pull-request body from the evidence | `apps/bridge/src/merge/**` (new) |
| S4-C | Cockpit: the Line surface and Review inbox | `apps/ui/src/line/**` (new), `apps/ui/src/transport/line.ts` |

## Acceptance

Unit: a table-driven test walks one task through every path (success to review; gate failure, re-run, then
success; three failures to parked; job interrupted by a restart; send back; drop; retry) using fake job, gate
and review runners, and asserts the task file, the commits and the snapshot at each step. A tick run twice
changes nothing the second time. With the line off, nothing starts. Live (PM): one real task goes from
`ready` to a merged commit with no typing into a tile, and the maintainer's only action is the merge decision.
