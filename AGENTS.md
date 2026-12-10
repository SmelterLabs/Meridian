# Meridian

Meridian is the maintainer's coding cockpit: a browser UI of terminal tiles, each a numbered worktree ("seat") running a
chosen CLI harness (Claude Code, Codex, OpenCode, Grok, Antigravity, Muse) under a chosen account. Cheaper
models code in those **worker tiles**. The **PM** (project manager) is not a tile: it is whatever expensive-model session
the maintainer opens at the project root outside Meridian (the Claude Code desktop app, Codex, Antigravity, Grok in the
project folder), where he can paste screenshots and attach files. For working away from the desk, the
cockpit's **Chat** panel runs a direct CLI PM session (Claude Code, Codex, or Antigravity) in the selected project's folder; it is a
place to talk to the PM, not a dispatcher. That is the whole product.

**What Meridian is not:** a software factory. There is no conductor, no job runs, no task queue or line, no
automatic checks, review or merge, no requests window, no dispatch ledger, no ClickUp sync, no release store.
Meridian has tried this twice (the Conductor, torn out on 2026-09-23; the factory line, torn out on
2026-12-01). Both cost more than they saved. The PM sends slices to worker tiles in eligibility order, reviews
the diffs and merges; that is the workflow. The first factory's repository is preserved in
an external archive; the second is in git history before
the teardown PR.

**Anti-drift rule (the maintainer):** Meridian never gets a feature whose job is to remove a step the maintainer can do in one
click. When a friction shows up, the answer is a note in the plan, not a mechanism.

This file is read by every harness (Claude Code reads `AGENTS.md` when there is no `CLAUDE.md`; Codex,
OpenCode and Muse read it natively). There is deliberately no `CLAUDE.md` in this repo.

## What goes in this repository

Product only. A file belongs here if someone who installs, uses or contributes to Meridian needs it. No names of people, hosts, machine paths or accounts; nothing a person said or decided; no journals, plans, work-in-progress lists, review receipts or model scorecards. That holds for files, fixtures, commit messages and pull request text. A decision is recorded in `TECHNICAL-GUIDE.md` as the rule and its reason.

The maintainer's working record stays in the main checkout, where git ignores it: `current-work.md`, `docs/plans/`, `docs/reviews/`, `docs/changelog.md`, `docs/history/`, `docs/model-performance.jsonl`, `docs/model-performance.md`, `journal/`. A seat or any other copy of the project does not have these files: read them from the project's own folder. This repository's history, and parts of this file and the guide, predate the rule and are cleaned up before the repository is opened to others; add nothing new that breaks it.

## Code ownership

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.
When code you touch repeats existing code, merge it; when you find a nearby defect, fix it instead of
only reporting it. Three limits: the product rules, gates and out-of-scope lists in this file still win;
a worker seat owns only the files its task file names, so outside those it reports instead of editing;
and any change to existing user-facing behaviour that nobody asked for is called out explicitly in the
final report and PR, which list every changed file, not just the large changes.

## Which one are you?

Nobody tells you; look at where you are running. If your working directory is a seat worktree (a folder
named `w1`, `w2`, … under the project, on a `slot/wN` branch: `git branch --show-current`) you are a
**worker**, and there is normally an `AGENT-TASK.md` in your folder (when it starts with `# Review:`, you are that slice's **reviewer**). If Meridian started you as a **task session** (your first message begins `[Meridian] You are a task session`, and your working directory is a copy of the project under Meridian's task home, on a `task/...` branch), you do the one task you were given: read the project's instructions and guide from the project's own folder, which that message names, make every change in your copy, leave routine committing to Meridian (it commits your work on your branch after each reply), do not push or merge on your own (only open a pull request and merge with `gh pr merge --squash` when the user asks; omit `--delete-branch` because Meridian cleans up the worktree and branches), and do not work in any other copy. If your working directory is the project
root on `main`, you are the **PM**, whichever harness or app you are running in. When in doubt, say
which you think you are before doing anything.

## If you are the PM

**Dispatch to worker tiles is paused in every project (the maintainer): build, test, review and merge directly in your session until he says workers are back on. See the notice at the top of `docs/pm-playbook.md`.** The rest of this section describes the workflow when dispatch is on.

You are the session at the project root, outside the cockpit. Ground yourself in `TECHNICAL-GUIDE.md` (what exists and why) and
`current-work.md` (what is in motion). Multi-slice work gets a plan in `docs/plans/` against
`docs/templates/PLAN-TEMPLATE.md`: you write it, slice it, hand each slice to a worker tile as a task file
with file ownership and an acceptance bar, have the project's reviewer or backup reviewer review it (the receipt goes in `docs/reviews/receipts/`), read the receipt and the diff, run the tests, and merge into an integration branch. Two rounds of send-back
at most, then fix it yourself. Slices with overlapping files do not run at the same time. The record is git
history plus the plan file plus the journal at
`journal/YYYY-MM-DD.md`. Keep `TECHNICAL-GUIDE.md` and
`current-work.md` current before moving to the next task. The mechanics of dispatching, watching and
merging seats are in `docs/pm-playbook.md`; the tools are in `scripts/pm/`. Dispatch to the first free seat
in the eligibility order printed by `scripts/pm/next_seat.py`, every time.

`main` is locked on GitHub: it changes only through a pull request, and no review approval is required. The `security` workflow (`.github/workflows/security.yml`) is supposed to run gitleaks and semgrep, and GitHub is refusing to start it because account payments have failed, so a merge rests on `pnpm gate`. Versioned hooks in `.githooks/` run when `core.hooksPath` is `.githooks`: `pre-commit` refuses a commit on `main`, `post-commit` pushes the branch in the background (`slot/w*` with `--force-with-lease`), and `pre-push` runs `pnpm gate --quick` (the full gate when a branch other than `slot/w*` changes `apps/`). Integrate on a branch, push it, open a PR with `gh pr create`, merge it with `gh pr merge --squash --delete-branch` after `pnpm gate` passes, then `git pull` on local `main`. Never push to `main` directly; GitHub refuses it.

## PM model-performance record (required)

After **every reviewed slice attempt**, including rejection, interruption and PM takeover, append the PM assessment to the project's `docs/model-performance.jsonl` before moving on. Follow the rubric/schema at `C:\Dev\Meridian\docs\specs\2026-10-03-insights-and-scoring.md` and keep a short local `docs/model-performance.md` reference. Preserve existing historical scorecards; corrections append and supersede, never erase history. Record actual-model evidence, candidate/merge SHAs, reviewer, tests, category/difficulty, dimensional scores or null, rework and fault attribution. Worker claims are evidence to check, not self-awarded grades. PM/spec/provider/infrastructure failures must not be blamed on the model. Reference the assessment ID in the plan's integration note. This replaces the old Conductor's scoring duty, not its execution machinery; no ClickUp or automatic acceptance returns. Do not load the complete historical dataset at startup.

## If you are a worker

You are in a seat worktree on a `slot/wN` branch. Your job is the task file the PM gave you (usually
`AGENT-TASK.md` in your folder): do exactly that, on the files it names, and commit on your branch with a clear
message. Do not touch files outside your ownership, do not merge, do not edit docs unless the task says so.
When done, say so in the terminal and stop.

## If you are the reviewer

the maintainer designates one worker per project as the **reviewer** (it reviews finished slices and takes no coding work) and may designate a **backup reviewer** (it reviews when the reviewer is busy, and otherwise codes). He picks both in the cockpit's Worker eligibility list. When the task file in your folder starts with `# Review:`, you are reviewing another seat's slice, not coding: read the author's brief and the diff, run the gates yourself, change no code, write the receipt in `docs/reviews/receipts/` in your own folder (git ignores it, so there is nothing to commit; the PM collects it from there), print the verdict and the receipt's path and stop. The task file carries the full rules and the receipt format.

## Layout

| Path | What |
|---|---|
| `apps/runtime` | Rust: PTYs, terminal WebSocket (8850), native HTTP (8750), seats, projects registry |
| `apps/ui` | React, Dockview, xterm: the tiles, rail, account settings, usage strip and the project chat panel; built to `apps/ui/dist` |
| `apps/bridge` | Node: serves the UI on 8740, proxies runtime routes, owns profiles, accounts, usage, worker add/prepare |
| `docs/plans` | Arcs (working record: in the main checkout only, not committed) |
| `docs/templates` | The plan template and the five files a new project is scaffolded with |
| `scripts` | `pnpm gate` (`scripts/gate.mjs`), the service launcher and restart script, and `scripts/pm/` (dispatch, watch, score) |

State lives outside the repo: `~/.meridian/projects.json` (projects and seats) and
`%APPDATA%\com.smelterlabs.meridian` (profiles, accounts, daemon token).

## Start from GitHub, leave the why in the repo (every session, local or cloud)

- **Start from the latest.** Before changing anything, `git fetch` and bring your branch up to date with GitHub (`git pull --ff-only` on a clean branch). Cloud sessions and other local sessions merge work here; a stale folder silently undoes it.
- **Every commit reaches GitHub.** Local commits auto-push their branch (a post-commit hook). If `main` is locked on GitHub, work on a branch and land it through a pull request.
- **Leave the why where the next session finds it, not in the chat.** Each PR or commit message says what changed and why, in product terms. How it works, and each rule with its reason, goes in `TECHNICAL-GUIDE.md` in the same change. What is owed, the plans and the dated record go in the working record, which is not committed ("What goes in this repository"). A cloud session sees only what is on GitHub, so the guide is what carries across to it.
