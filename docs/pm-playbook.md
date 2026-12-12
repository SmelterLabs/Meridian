# The PM playbook: driving worker tiles from a project root

> **Dispatch is paused (the maintainer), in every project.** Do not hand a slice or a review to a worker tile: no `dispatch.py`, no `note.py`, no task file written into a seat. The PM builds, tests, reviews and merges directly in its own session, in every registered project and every harness, until the maintainer says in the conversation that workers are back on. A slice or review already running on a tile may finish; send nothing new. Reading seats and cleaning up seats you used is still fine. The rest of this playbook describes how dispatch works when it is on. The same notice is at the top of the `meridian-pm` skill; remove both when he lifts the pause.

This is the one document a **PM** (the expensive-model session the maintainer opens at a project root, outside the
cockpit) needs in order to hand work to Meridian worker tiles, watch them, and merge. It applies to every
project registered in Meridian (Meridian itself, Atlas, SampleApp, and any project created with the "+"
button). The per-project rules live in that project's `AGENTS.md`; this file is the shared mechanics.

## Facts you will need

| Thing | Where |
|---|---|
| Bridge (HTTP API the tools talk to) | `http://127.0.0.1:8740`, bearer token in `%APPDATA%\com.smelterlabs.meridian\daemon-token` |
| Runtime (PTYs) | HTTP 8750, WebSocket 8850; never call it directly, go through the Bridge |
| Projects and seats registry | `%USERPROFILE%\.meridian\projects.json` (read-only for you; the Bridge writes it) |
| Seat worktrees | nested layout: `<project>\wN`; sibling layout: `<project>-wN`; branch `slot/wN` |
| Seat git author | `Worker N · <Harness>` / `wN@meridian.local`, set per worktree by Add worker |
| PM tools | `C:\Dev\Meridian\scripts\pm\` (see its README); run them from the project root or pass `--project <folder>` |
| Live tiles | `python scripts/pm/list_sessions.py` prints `total sessions: N`, then only tiles whose folder path contains `atlas` |

The eligibility order is the Worker eligibility list in the cockpit (Settings → Projects → the project), top to bottom, as stored in the
project's `seat_eligibility` in the registry. A seat marked `standby` is skipped. A seat with a tile that
is mid-task is busy; do not stack a second task on it.

## Choosing the seat

**Dispatch to the first free seat in eligibility order, every time.** `python scripts/pm/next_seat.py [--project <folder>] [--base <integration branch>] [--count N]` prints the project's seats in eligibility order and marks which are free. **Pass `--base` whenever the arc integrates on a branch other than the one checked out in the project folder** (the usual case: the root stays on locked `main`). Without it the seats are measured against the root's branch, so every seat reset onto the arc's branch reads as "FINISHED, N commits not merged" and the list is useless. The PM always takes the first FREE seat(s) from the top of the list — strictly in ranked order, not round-robin wrapping (the maintainer's correction, 2026-12-05: always select from the first available seat, then the next, then the next). The order comes from the project's `seat_eligibility` registry rows (the cockpit's worker roster). A seat is skipped only when it is `standby`, disabled, or busy on an unfinished slice.

`python scripts/pm/next_seat.py` lists finished seats under "Review first" — commits not yet merged into the integration branch with a clean worktree and no activity row saying the worker is still going. Review, merge and refill a finished seat before giving work to any seat below it in eligibility order; dispatching past a finished seat leaves it idle. A multi-commit slice is finished only when the worker says so, not when its worktree is momentarily clean between commits.

## Do not overload the machine

Six seats running full test suites at the same time saturates the PC and makes every suite time out. A worker runs only the tests for the files it touches, with one worker (`--maxWorkers=1`), and the PM runs the full `pnpm gate` once after merging.

Include this rule verbatim in every worker brief's **Rules** section:

> **Load rule.** Other seats share this machine. Run only the tests for the files you touch, with one worker, as written under Gates. Do not run a whole suite. If a test times out, run that one file alone once; if it passes alone, note it as a load timeout and carry on. Do not loop on re-runs.

## The loop

1. **Ground.** Read the project's `TECHNICAL-GUIDE.md` and `current-work.md`. Say which role you are (PM).
2. **Plan arcs, not single fixes.** Multi-slice work gets a plan in the project's `docs/plans/` against
   `C:\Dev\Meridian\docs\templates\PLAN-TEMPLATE.md` (problem with evidence, decisions and by whom,
   acceptance bar). A single-slice fix is its own plan: the task file carries reproduction and expected
   behaviour.
3. **Slice with disjoint file ownership.** Two slices that touch the same file do not run at the same
   time. As many seats as there are genuinely separable slices; never invent work to fill a seat.
4. **Reset every seat you will use** onto the branch you are integrating (an integration branch during
   an arc, `main` otherwise). A squash merge does not make `slot/wN` an ancestor of that
   branch, so `git merge --ff-only` fails. With a clean seat tree: `git fetch origin`, then
   `git -C <seat> reset --hard <that-branch>`. Save or set aside unmerged seat commits before resetting.
   The seat's next commits are new work on `slot/wN`.
5. **Write `AGENT-TASK.md` in each seat** (it is gitignored). Sections that work: *Problem* (with the
   evidence: file paths, line numbers, what you saw), *Decision (PM)* (what is settled), *Job* (numbered
   steps), *You own* (exact files; everything else read-only), *Gates* (exact commands), *Rules* (branch
   already reset onto the integration branch, no merge, no hand push, no service restarts, no docs, commit and stop, "notes signed PM
   come from the PM"). Name any contract another seat builds against at the same time, verbatim, in both
   task files.
6. **Dispatch in eligibility order:** `python scripts/pm/next_seat.py --project <folder> --base <integration branch>` prints the seats in eligibility order and which are free; dispatch to the first FREE seat, every time. Then `python scripts/pm/dispatch.py <seat> ...` requires worker-activity protocol v2, begins a Working row (Fixing for a correction), sends Esc, waits 1.5 seconds, then pastes the standard kickoff. A second dispatch to a busy seat is refused unless `--force` is passed. The kickoff ends in the `ready` and `needs-input` commands for that task, execution and revision. It does not include a `working` command. The dispatch reports the seat only after the instruction is confirmed on screen.

7. **Arm the stall watcher immediately:** `python scripts/pm/seatwatch.py w4 w7 ...` (under a Monitor in
   Claude Code). It reports: committed, started editing, quiet for 3 minutes with no output and no commit, or a prompt that needs a person. Act on
   every event; the maintainer must never be the one to notice a stuck tile.
   - *Waiting on a prompt* → `grepscreen.py <seat> "<word>"` counts that word and prints the collapsed
     tail. Answer with `keys.py` (raw keys, e.g. `"4"` then `"\r"`), then `note.py --fixing "PM note: ..." <seat>`.
     Ordinary notes preserve the activity row and the existing reporting commands; they no longer void a
     green Ready handoff. Use `--fixing` to start a guarded execution before sending the text.
   - *Quiet* with no commit → read the screen; if it is stuck, Esc plus a PM note; if it finished without
     committing, tell it to commit.
   - Two send-backs at most. Then do the slice yourself in that seat and commit it as
     `--author "PM <pm@meridian.local>"`.
8. **Have it reviewed** by the project's reviewer or backup reviewer first ("Designated reviewer" below).
   **Review and gate in the seat worktree**, not on main: read the diff, run `pnpm gate` from the seat
   folder (it has its own dependencies). `main` is locked. Land by pull request: `gh pr create`, then
   `gh pr merge --squash --delete-branch` after the gate passes. GitHub's `security` workflow is not
   starting (billing). Do not wait for it to turn green. Re-run `pnpm gate` on the integration branch
   once per batch. `--delete-branch` deletes the PR's head. A `slot/wN` branch is reused: reset it
   (step 4) after the squash. The post-commit hook then force-with-lease pushes it.
9. **Build and verify live** per the project's own rules (for Meridian: `npx vite build` in `apps/ui`
   for the served UI; a runtime change needs a build into `target-staging` and `swap_runtime.ps1`, which
   closes every tile, so only when the maintainer is not working). Verify in the served page through the route
   the maintainer uses; a unit test with a fake is not proof.
10. **Write it down:** `TECHNICAL-GUIDE.md` for what changed in the system, `current-work.md` for what is
    in motion, and the journal for the day. Then the next task.

## Designated reviewer (the maintainer, 2026-12-05)

the maintainer picks a **reviewer** and, if he wants one, a **backup reviewer** for each project in the cockpit's Worker eligibility list. The reviewer takes no coding work. The backup codes, last in line, and reviews when the reviewer is busy. Every finished slice of code is reviewed by one of them before it is merged, and each review leaves a receipt in `docs/reviews/receipts/`. Nothing here is automatic: the PM hands the slice over, reads the receipt and merges by hand.

1. **Ask who reviews:** `python scripts/pm/next_seat.py --project <folder> --base <integration branch> --review <author seat>`. It names the reviewer if free, else the backup, and never the author. Without `--base` both review seats read busy for the whole arc and the backup is never named. "Review waits" means wait: a review never interrupts work in progress, and a slice is not merged unreviewed to save time. "No reviewer set" means the maintainer has picked none: review alone as in step 8 of the loop, and tell him.
2. **Put the review seat on the candidate:** `git -C <review seat> fetch origin`, then `git -C <review seat> reset --hard <candidate SHA>`.
3. **Write its `AGENT-TASK.md`** from `docs/templates/REVIEW-TASK-TEMPLATE.md`. Leave the author's `AGENT-TASK.md` in place until the slice is merged; the reviewer reads it.
4. **Dispatch and watch** as for any slice: `dispatch.py <review seat>`, then `wait_commits.py <review seat>@<candidate SHA>`.
5. **Read the receipt.** It is in the review seat's folder under `docs/reviews/receipts/`, which git ignores, so the seat commits nothing: check that its branch is still at the candidate (`git log -1`) and copy the receipt into the same path in the main checkout. Then:
   - `pass`: merge the candidate into the integration branch.
   - `fail`: send the blockers to the author (`note.py --fixing`), and have the next candidate reviewed as the next attempt. Two send-backs at most, as before.
   - The PM still reads the diff and still owns the merge. A PM that does not follow the verdict says why in a `## PM decision` section appended to the receipt.
6. **Score both.** The author's record as before, with the receipt path in `evidence` and the review seat in `reviewer`. A second record with `role: "reviewer"` grades the review itself: correctness (were the findings true, and did it miss anything the PM found), validation (did it run what it says it ran), scope (receipt only, no code changed), reporting (can the receipt be read cold); maintainability is null. A defect that surfaces after a `pass` is appended later as a superseding record against that review.
7. **Reset the review seat** onto the integration branch once its receipt is copied, like any seat, **and acknowledge its status row** (`activity.py report ack <review seat> --task … --execution … --revision …`). A review seat left on "Submitted" or "Unknown" reads busy, so the next review is not offered to it: two slices then queue behind one seat while the other sits idle.

Code the PM writes itself goes through the same review, with the PM named as the author. A change that touches only documentation does not need one.

## PM scoring — required after each slice review

the maintainer retained model-performance research when the Conductor/ClickUp workflow was removed. Each project PM owns `docs/model-performance.jsonl`; the binding v1 rubric/schema is `C:\Dev\Meridian\docs\specs\2026-10-03-insights-and-scoring.md`. Create a short local `docs/model-performance.md` reference where absent. After every reviewed attempt, including rejection, interruption and takeover, append the assessment before proceeding; reference its ID in the plan and complete the merge SHA with an append-only correction after merge. Never overwrite historical scorecards or synthesize old numeric grades.

Record actual-model evidence separately from requested/launch labels, role/category/difficulty, candidate/merge SHAs, review/gate evidence, dimensional 1–5 scores (or null with reason), send-backs and fault attribution. Spec errors and provider/infra interruptions are not automatic model failures. Grade the PM's takeover separately, not as the original worker's success. Workers supply evidence, never their own grade. Append with `scripts/pm/score.py append docs/model-performance.jsonl --record <record.json>` and validate with `scripts/pm/score.py validate docs/model-performance.jsonl`. Logs inform research, not automatic seat selection or acceptance. Read bounded relevant records only.

## Things that bite

### Worker tile status reports

`dispatch.py` begins a task, execution and revision, then puts the `ready` and `needs-input` commands in the kickoff. Those are the commands the worker runs. The kickoff does not include `working`. `activity.py begin` is what creates the Working row, including for work you start by hand: keep every guard it returns. `report ack` acknowledges a reviewed result. A new dispatch clears the previous slice's status. Do not infer completion from silence, screen text, or a commit. Unconfirmed instruction delivery leaves the row Unknown: inspect the actual composer and execution, then use the current guarded recovery commands. Do not blindly resend or press Enter in an unfamiliar dialog.

The tile distinguishes Working, Submitted, PM-confirmed Ready, Needs input and Unknown using the activity store and observation freshness. A worker submission is initially unverified. Current Ready requires matching execution/revision and fresh observation; a stale report cannot manufacture readiness. Untracked terminal activity is only a recent-output heuristic (including spinner redraws), not proof of computation or completion. Reports persist in appData `worker-activity.json` across Bridge restarts. No automatic acceptance is implied.

- **Never open a second browser window on a project the maintainer has open.** Two viewers of one project fight
  over tile sizes and the TUIs draw at the wrong width. Verify on a project he is not looking at.
- **A runtime restart closes every tile.** Tiles come back on the model stored for each seat.
- **`git worktree remove` fails while a tile runs in that folder**; retire a seat from the roster (which
  closes the tile first), never by hand.
- **the maintainer's standing approvals for Meridian:** commit finished, tested work without asking. The
  post-commit hook pushes that branch. Seat branches `slot/w*` go with `--force-with-lease`. A rejected
  push is logged and one line is printed on the next commit. Still ask before a runtime restart while he
  is working, any edit to his profiles or accounts, or a remote change the hook does not do (deleting a
  remote branch, force-pushing a branch that is not a seat).
- **Model ids come from the harness, not from us** (Codex: the installed CLI's `model/list`, asked on every
  Recheck; `models_cache.json` in each Codex home, served at `GET /models/codex`, in between). Do not invent an id.
- **Keep the machine truthful.** A seat that ran a slice on the wrong model, a tile that sat idle, a
  slice you did by hand: say so in the report, with the seat name.

### Removed from the failure-mode list

- **"An ordinary note can invalidate a green handoff."** Removed. The hand-off repair (S0-B) made ordinary
  notes preserve the activity row and the existing reporting commands; they no longer void a green Ready
  handoff. Use `note.py --fixing` to start a guarded execution before sending text. Everything else in
  "Things that bite" still applies.
