# Meridian

Meridian is a coding cockpit in the browser, backed by programs on the user's own computer. It has three parts:

- **Tasks.** One task per piece of work. Each task has its own conversation, its own copy of the project (a Git worktree under Meridian's task home) and its own `task/...` branch, and runs a chosen CLI (Claude Code, Codex, OpenCode, Grok, Antigravity, Muse) under a chosen account. A task can be reviewed by another model, opened as a pull request and merged from its own screen, by a person or, where they have switched it on, automatically.
- **Project Chat.** A conversation with a CLI session in the project's own folder. It is where work is planned and handed to tasks; it does not do the work itself.
- **Terminals.** Terminal tiles that run a CLI or a plain shell in any folder, for running something by hand.

That is the whole product.

**What Meridian is not:** a software factory. A person decides every piece of work and its order. Finishing a task they started (reviewing it, sending the findings back, resolving conflicts, merging it) can be automated by settings that are off by default, so an install that changes nothing asks a person for each start, each review and each merge. One more setting, also off by default, starts a draft that a person filed to wait for other tasks once those have merged, and nothing else: the decision to do that work was made when it was filed, and pressing Start only repeated it. Automation never creates a task, never starts a draft that waits for nothing or that is held, never releases, and never overrides a refusal. There is still no scheduler and no general job queue.

**Anti-drift rule:** the automation of a task's finish presses the button the task's screen already recommends, through the same code the button calls; it adds no decision of its own. Starting a waiting draft follows the same rule: it is the draft's own Start, in the order the person gave. Outside that, Meridian never gets a feature whose job is to remove a step the user can do in one click. When a friction shows up, the answer is a note in the plan, not a mechanism.

**Few states rule:** a new end-of-task state or a new kind of **Needs you** card is added only if it replaces an existing one, or if without it work could be lost or an unsafe merge could happen. Everything else uses the general stop card (**Automation stopped**, with its reason). The reason is in `TECHNICAL-GUIDE.md`, "One answer at the top of a task's Details".

This file is read by every harness (Claude Code reads `AGENTS.md` when there is no `CLAUDE.md`; Codex, OpenCode and Muse read it natively). There is deliberately no `CLAUDE.md` in this repo.

## What goes in this repository

Product only. A file belongs here if someone who installs, uses or contributes to Meridian needs it. No names of people, hosts, machine paths or accounts; nothing a person said or decided; no journals, plans, work-in-progress lists or review receipts. That holds for files, fixtures, commit messages and pull request text. A decision is recorded in `TECHNICAL-GUIDE.md` as the rule and its reason.

The maintainer's working record stays in the main checkout, where git ignores it: `current-work.md`, `docs/plans/`, `docs/reviews/`, `docs/changelog.md`, `docs/history/`, `journal/`. A task's copy of the project does not have these files: read them from the project's own folder.

## Code ownership

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.
When code you touch repeats existing code, merge it; when you find a nearby defect, fix it instead of
only reporting it. Two limits: the product rules, gates and out-of-scope lists in this file still win;
and any change to existing user-facing behaviour that nobody asked for is called out explicitly in the
final report and PR, which list every changed file, not just the large changes.

## The guides move with the change

When your change adds, changes or removes something a user can see or do, or how the app works, update the guides that describe it in the same pull request. `USER-GUIDE.md` covers what users do, `FEATURE-MAP.md` lists every feature, `TECHNICAL-GUIDE.md` and `docs/` cover how it works, `CHANGELOG.md` covers what users will notice. If no guide needs a change, say why in the pull request.

A change that does not do this is not finished: it is a blocker in review ([REVIEW.md](REVIEW.md), which Meridian gives to its own reviewer).

Search the guides for the words on the screen you changed, and correct what they say now rather than adding a second description. A feature you remove leaves the guides as well. The guides are read by strangers who use the product: describe what it does, not how the change came about.

## Which one are you?

Nobody tells you; look at where you are running. There are two kinds of session. When in doubt, say which you think you are before doing anything.

**A task session.** Your first message begins `[Meridian] You are a task session`, and your working directory is a copy of the project under Meridian's task home, on a `task/...` branch (`git branch --show-current`). You do the one task you were given:

- Read the project's instructions, guide and working record from the project's own folder, which that message names. Never write there.
- Make every change in your copy, and do not work in any other copy.
- Leave routine committing to Meridian: it commits your work on your branch after each reply.
- Do not push or merge on your own. Open a pull request, or merge it with `gh pr merge --squash`, only when the user asks; omit `--delete-branch`, because Meridian removes the copy and its branches.

**A session at the project root.** Your working directory is the project's own folder, whichever harness or app you are running in: Project Chat inside Meridian, or a CLI or desktop app opened there. Ground yourself in `TECHNICAL-GUIDE.md` (what exists and why) and `current-work.md` (what is owed). In Project Chat, hand each piece of work to a task rather than editing the project folder; the chat's own opening rules say how. Work with several steps becomes one task per step, created up front and numbered in the title. Outside Meridian you may work directly, on a branch. Keep `TECHNICAL-GUIDE.md` and `current-work.md` current before moving on.

**Filing tasks from outside Meridian.** An agent that hands work to Meridian, for this or any other project, uses the task helper and never edits Meridian's data. Read [its guide](scripts/pm/README.md) and `python scripts/pm/spawn_task.py --help` first. Name a model or effort only when the user asked for one for this request, and report the model the task got. When a task needs another one merged first, file it with `--draft --after <session id>`, repeated for each prerequisite: the task list then shows what it waits for, which can only be set when the task is created. An order written only in the brief or kept in your own script is invisible to the person. Once they have merged, the draft starts by itself where **Start waiting drafts automatically** is on; otherwise it turns **Ready, waiting for you** and a person starts it. The row says which of the two it will be. Tell the person which it will be. Add `--hold` to a release, a deploy, or anything that publishes or cannot be undone: it then waits for them either way.

## Git and pull requests

`main` is locked on GitHub: it changes only through a pull request, and no review approval is required. GitHub refuses a merge until the `tests` workflow (`.github/workflows/tests.yml`: every test, the typecheck and the builds) and the `security` workflow (gitleaks and semgrep) have passed. Versioned hooks in `.githooks/` run when `core.hooksPath` is `.githooks`: `pre-commit` refuses a commit on `main`, `post-commit` pushes the branch in the background, and `pre-push` runs `pnpm gate --quick` (the full gate when a push made by hand changes `apps/`). Work on a branch, push it, open a PR with `gh pr create`, and merge it with `gh pr merge --squash` once its checks pass; from a checkout of your own add `--delete-branch` and then `git pull` on local `main`. Never push to `main` directly; GitHub refuses it.

**Which tests to run.** While you work, run the test files for what you change, by name. When the work is finished, run `pnpm gate` once. After a small repair, such as a review finding, the test files for the repair are enough: GitHub runs everything again before the merge. Do not split a suite into parts or repeat it to be sure. When a test computer is set up, `pnpm gate` and whole suites run there by themselves and print "Running on" with its name. If your tool runs commands in a sandbox, run these outside it: a sandbox blocks the connection, and the suite then falls back to this computer and takes many times longer.

## Layout

| Path | What |
|---|---|
| `apps/runtime` | Rust: terminal processes (PTYs), terminal WebSocket (8850), native HTTP (8750) |
| `apps/ui` | React, Dockview, xterm: tasks and Project Chat, review, the terminal tiles, settings and the usage strip; built to `apps/ui/dist` |
| `apps/bridge` | Node: serves the UI on 8740, runs chat, task and review sessions, owns the project registry, Git operations, profiles, accounts, usage and updates, and proxies Runtime routes |
| `shared` | Contracts, the model catalogue and policy used by both the UI and the Bridge |
| `docs` | `chat.md`, `terminals.md` and `providers.md` (how each area works), `specs/`, and `templates/` (the plan template and the two starter documents a new project can be given) |
| `scripts` | `pnpm gate` (`scripts/gate.mjs`), the service launcher, restart script and optional sign-in setup (`install-services.ps1`), and `scripts/pm/` (the task helper, the service-readiness check and the Runtime swap) |

State lives outside the repo: `~/.meridian/projects.json` (the project registry) and
`%APPDATA%\com.smelterlabs.meridian` (chat and task data, profiles, accounts, daemon token).

## Start from GitHub, leave the why in the repo (every session, local or cloud)

- **Start from the latest.** Before changing anything, `git fetch` and bring your branch up to date with GitHub (`git pull --ff-only` on a clean branch). Cloud sessions and other local sessions merge work here; a stale folder silently undoes it.
- **Every commit reaches GitHub.** Local commits auto-push their branch (a post-commit hook). `main` is locked on GitHub, so work on a branch and land it through a pull request.
- **Leave the why where the next session finds it, not in the chat.** Each PR or commit message says what changed and why, in product terms. How it works, and each rule with its reason, goes in `TECHNICAL-GUIDE.md` in the same change, with the other guides the change touches ([above](#the-guides-move-with-the-change)). What is owed, the plans and the dated record go in the working record, which is not committed ("What goes in this repository"). A cloud session sees only what is on GitHub, so the guide is what carries across to it.
