# {{PROJECT_NAME}}

<!-- One line: what this project is and who it is for. -->

This file is read by every harness (Claude Code, Codex, OpenCode, Muse). There is deliberately no `CLAUDE.md`.

## Where things live
- `TECHNICAL-GUIDE.md` — what IS: architecture, decisions, gotchas.
- `current-work.md` — what is IN MOTION right now. Read it first.

## What goes in this repository

Product only. A file belongs here if someone who installs, uses or contributes to this project needs it. No names of people, hosts, machine paths or accounts; nothing a person said or decided; no journals, plans, work-in-progress lists, review receipts or model scorecards. That holds for files, fixtures, commit messages and pull request text. A decision is recorded in `TECHNICAL-GUIDE.md` as the rule and its reason.

The maintainer's working record stays in the main checkout, where git ignores it: `current-work.md`, `docs/plans/`, `docs/reviews/`, `docs/changelog.md`, `docs/history/`, `docs/model-performance.jsonl`, `docs/model-performance.md`, `journal/`. A seat or any other copy of the project does not have these files: read them from the project's own folder.

## Which one are you?
Nobody tells you; look at where you are running. A working directory that is a seat worktree (`w1`, `w2`, …
on a `slot/wN` branch, check `git branch --show-current`) means you are a **worker**, usually with an
`AGENT-TASK.md` in the folder. If Meridian started you as a **task session** (your first message begins
`[Meridian] You are a task session`, and your working directory is a copy of the project under Meridian's task
home, on a `task/...` branch), you do the one task you were given: read this file and the guide from the
project's own folder, which that message names, make every change in your copy, leave routine committing to Meridian
(it commits your work on your branch after each reply), do not push or merge on your own (only open a pull request and merge with `gh pr merge --squash --delete-branch` when the user asks), and do not work in any other copy. The project root on `main` means you are the **PM** (project manager), whichever harness or
app you are running in (the PM is a session the maintainer opens in the project folder, not a Meridian tile). When
in doubt, say which you think you are before doing anything.

## If you are the PM
You are the session at the project root. Multi-slice work gets a plan in `docs/plans/`, written against
Meridian's `docs/templates/PLAN-TEMPLATE.md` (one canonical copy at `C:\Dev\Meridian`). You write the
plan, hand each slice to a worker tile as a task file with file ownership and an acceptance bar, review the
diff, run the tests, and merge. Keep `TECHNICAL-GUIDE.md` and `current-work.md` current before the next task.
The record is git history plus the plan plus the journal. Nothing lives only in chat. The mechanics of
dispatching, watching and merging seats are in `C:\Dev\Meridian\docs\pm-playbook.md` (Claude Code
and Codex sessions also get it as the `meridian-pm` skill).

## PM model-performance record
After each reviewed slice attempt (pass, reject, interruption or takeover), the PM must append an evidence-backed assessment to this project's `docs/model-performance.jsonl` before moving on. Use the schema/rubric in `C:\Dev\Meridian\docs\specs\2026-10-03-insights-and-scoring.md`, with a short local `docs/model-performance.md` reference. Preserve existing scorecards; append corrections rather than replacing history. Record actual-model evidence, candidate/merge SHAs, reviewer, gates, task category/difficulty, rework, scores or null, and fault attribution. Distinguish model defects from PM specification/review errors and provider/infrastructure failures. Workers do not self-grade. Link the assessment from the plan; no Conductor or ClickUp is required. Read relevant rows only, not the whole dataset at startup.

## If you are the reviewer

the maintainer may designate one worker as this project's **reviewer** and one as its **backup reviewer** in the Meridian cockpit. When the task file in your folder starts with `# Review:`, you are reviewing another seat's slice, not coding: read the author's brief and the diff, run the gates yourself, change no code, write the receipt in `docs/reviews/receipts/` in your own folder (git ignores it; the PM collects it from there), print the verdict and the receipt's path and stop. The task file carries the full rules.

## If you are a worker
You are in a seat worktree on a `slot/wN` branch. Do exactly the task file the PM gave you, on the files
it names, and commit on your branch with a clear message. Do not merge and do not edit files outside your
ownership. When done, say so in the terminal and stop. If the kickoff supplies a task id and activity-report commands, report `ready` with a short evidence summary after the gates and commit, or `needs-input` if blocked on a person. The kickoff does not include a `working` command. Never report ready merely because output went quiet.

## Gates
<!-- The exact commands a worker runs before committing and the PM runs before merging, one per line.
     Fill this in as soon as the project has a build or a test; a task file quotes these verbatim. -->
```
(none yet)
```
