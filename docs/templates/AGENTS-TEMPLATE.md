# {{PROJECT_NAME}}

<!-- One line: what this project is and who it is for. -->

This file is read by every harness (Claude Code, Codex, OpenCode, Muse). There is deliberately no `CLAUDE.md`.

## Where things live
- `TECHNICAL-GUIDE.md` — what IS: architecture, decisions, gotchas.
- `current-work.md` — what is IN MOTION right now. Read it first.

## What goes in this repository

Product only. A file belongs here if someone who installs, uses or contributes to this project needs it. No names of people, hosts, machine paths or accounts; nothing a person said or decided; no journals, plans, work-in-progress lists or review receipts. That holds for files, fixtures, commit messages and pull request text. A decision is recorded in `TECHNICAL-GUIDE.md` as the rule and its reason.

The maintainer's working record stays in the main checkout, where git ignores it: `current-work.md`, `docs/plans/`, `docs/reviews/`, `docs/changelog.md`, `docs/history/`, `journal/`. A task's copy of the project does not have these files: read them from the project's own folder.

## Which one are you?
Nobody tells you; look at where you are running. There are two kinds of session. When in doubt, say which
you think you are before doing anything.

**A task session.** Your first message begins `[Meridian] You are a task session`, and your working
directory is a copy of the project under Meridian's task home, on a `task/...` branch
(`git branch --show-current`). You do the one task you were given: read this file, the guide and
`current-work.md` from the project's own folder, which that message names, and never write there; make
every change in your copy and do not work in any other copy; leave routine committing to Meridian (it
commits your work on your branch after each reply); do not push or merge on your own. Open a pull request,
or merge it with `gh pr merge --squash`, only when the user asks; omit `--delete-branch`, because Meridian
removes the copy and its branches.

**A session at the project root.** Your working directory is the project's own folder, whichever harness
or app you are running in: Project Chat inside Meridian, or a CLI or desktop app opened there. Read
`TECHNICAL-GUIDE.md` and `current-work.md` first. In Project Chat, hand each piece of work to a task rather
than editing the project folder; work with several steps becomes one task per step, created up front and
numbered in the title, with a plan in `docs/plans/` when the steps need shared decisions. Outside Meridian
you may work directly, on a branch. Keep `TECHNICAL-GUIDE.md` and `current-work.md` current before moving
on. Nothing lives only in chat.

## Gates
<!-- The exact commands to run before a pull request is merged, one per line.
     Fill this in as soon as the project has a build or a test. -->
```
(none yet)
```
