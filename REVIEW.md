# Reviewing a change to Meridian

What a reviewer checks in this repository, whether a person or a model. Meridian gives this file to its own reviewer, as it is on the branch the change goes into.

Read the surrounding code and its callers, not only the diff. Report what you can point to: a file, a line and what goes wrong for somebody. The rules below come from [AGENTS.md](AGENTS.md) and the [technical guide](TECHNICAL-GUIDE.md), which have the reasons.

## Blockers

### The guides are behind the change

The change adds, changes or removes something a user can see or do, or how the app works, and the guides that describe it are not updated in the same pull request. USER-GUIDE.md covers what users do, FEATURE-MAP.md lists every feature, TECHNICAL-GUIDE.md and docs/ cover how it works, CHANGELOG.md covers what users will notice. If no guide needs a change, the pull request says why.

To check it:

- Look for each new or changed button, setting, label, limit, message, route, file format and default in the guides, by its exact words. A guide that still describes the old behaviour is as wrong as one that says nothing.
- A file that was merely touched is not proof. Read what it says now.
- A removed feature is removed from the guides too. `CHANGELOG.md` keeps its past releases.
- A refactor, a test or a speed change that nobody notices usually needs no guide. The pull request still says so in one line. Before there is a pull request, the author's reply or commit message may say it.

### Work can be lost

- Closing, cleaning up, merging, updating or restarting can delete or overwrite work that was not committed, pushed or confirmed by the person.
- A file that is missing its data, damaged or locked is read as empty, or is written over. Only a file that is not there means there is nothing.
- State that the previous version saved no longer loads, or loads as something less safe.
- A state file is replaced without the shared helper (`apps/bridge/src/atomic-file.ts`), or the project list is read past `readRegistryFile`.

### Something can merge, run or spend without the person's say

- Automation does more than press the button the task's screen recommends, through the same code. It must never create a task, start a draft that waits for nothing or is held, publish a release, or go past a refusal.
- A merge can happen without an approval of that exact commit, or with a check that failed or is unfinished, unless the person chose it for that merge. No admin merge, no force-push, no way around a branch rule.
- An automatic step can run twice for the same state, for example with two windows open or after a restart.
- A new automatic behaviour is on by default.

### The product's limits

- A feature exists only to save one click. Meridian does not get those.
- A new end-of-task state, or a new kind of **Needs you** card, that neither replaces one nor prevents lost work or an unsafe merge. Everything else uses the general stop card.
- A change in existing behaviour that nobody asked for and the pull request does not name.

### Trust boundaries

- A new or changed Bridge route skips the sign-in, origin, method or body-size checks, does not check its input where it arrives, or is missing from the route table and its failure tests.
- Something that decides what runs on the computer can be set from another device. Preview commands, model servers and their commands are set only on the computer Meridian runs on.
- A program is started by its bare name instead of through `programPath`, through a command shell with text from a repository or a request, or without ending its whole process tree. Git runs outside `git-runner.ts`.
- A reviewer without the live UI check gets a way to run a command, or a way to read outside the task's copy.
- A key, token, sign-in code or private file reaches a log, an error, a response, a web address or a commit.

### Tests

- Changed behaviour has no test that would fail without the change, or the pull request does not say why it cannot have one.
- A test was removed, skipped or loosened to get a pass.

### What belongs in this repository

- A name of a person, computer, account or private project, a path on somebody's machine, or a working note is in the code, a test, a fixture, a guide, a commit message or the pull request text. Examples are invented.

## Also look at

Warnings unless they break something for a user.

- **Every screen size.** Desktop, tablet and phone, in all three themes, with the keyboard, and with reduced motion. Nothing may depend on hovering.
- **The same words everywhere.** The task's row, the card at the top of Details, the phone's bar and the notification name one step in the same words.
- **Windows.** Locked files, long paths, letter case, `\\server` paths, child processes that outlive their parent.
- **Cost at rest.** Work added to a poll, a stream or the start of the Bridge is paid all day, by people with hundreds of tasks.
- **Repeated code.** A second copy of a rule that `shared/` already has will drift from it.

## Leave out

Formatting, naming taste, and improvements outside the change. Say in the summary what somebody should run or try by hand, because a reviewer that can only read has not tested anything.
