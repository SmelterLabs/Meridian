# Meridian

**A coding cockpit in your browser, run by your own computer.** Give every piece of work its own branch, its own conversation and its own copy of the project. Run a dozen of them side by side, have a different model review the real diff, and merge from the same screen: at your desk, on a tablet or from your phone.

Meridian drives the coding tools you already use, **Claude Code, Codex, Antigravity, Grok, OpenCode and Muse**, through their installed command-line tools and your own sign-ins, plus **models running on your own hardware** (Ollama, LM Studio, llama.cpp, vLLM and other OpenAI-compatible servers) through OpenCode. Nothing is hosted: there is no Meridian cloud and no Meridian account, and your code goes only where the tools you chose send it.

> **New in [Meridian v0.6.0](https://github.com/SmelterLabs/Meridian/releases/tag/v0.6.0):** notifications to your phone or computer when a task needs you, waiting drafts that start by themselves once their prerequisites merge, a clear view of whose turn each task is, no automatic merge when no checks ran, and a sharper, safer decision card with every check shown plainly. [See what's new](#whats-new-in-v060).

## How it works

Two small programs run on your computer, and your browser is the screen.

- **The Runtime** is a native Rust program that owns the real terminals (Windows pseudoconsoles), so a build, a test run or a coding tool keeps running at full speed whether or not a page is watching.
- **The Bridge** is a Node service that serves the page, runs the chat, task and review sessions, does the Git work, and looks after your projects, accounts, usage and updates.

On top of them, Meridian is three things:

| | What it is for |
|---|---|
| **[Project Chat](USER-GUIDE.md#plan-in-project-chat)** | A conversation with a coding tool in the project's own folder. Plan here, ask questions about the code, and hand each piece of work to a task. |
| **[Tasks](USER-GUIDE.md#start-or-save-a-task)** | One task per piece of work. Each gets a Git worktree, a `task/...` branch, a conversation and a review of its own, so ten tasks never trip over each other or over your checkout. Review, open the pull request and merge from the task's screen. |
| **[Terminals](USER-GUIDE.md#work-in-a-terminal)** | Terminal tiles that run a coding tool or a plain shell, in any project or right inside a task's copy, for when you want to run something yourself. |

You decide every piece of work and its order. Meridian is not a job queue or a scheduler: it is the place where you direct the work, see exactly where each piece stands, and decide what merges.

## What Meridian can do

### Start work in seconds

- **[Quick Task](USER-GUIDE.md#quick-task).** Press `Ctrl+Q` in Tasks for a floating composer. Type a sentence, paste a screenshot or drop files, and Meridian turns it into a full brief with the project's context and starts the task. Or save it as a draft for later without calling a model.
- **[Grouped Plan Runs](USER-GUIDE.md#grouped-plan-runs).** Hand over a plan of 2 to 24 steps. Steps run in order, and independent steps run at the same time in worktrees of their own, wave by wave, merging back onto one shared branch and one pull request. Pause, retry or skip a step, and open any step to watch it work.
- **Design options without opening a task.** Ask Project Chat for throwaway mockups and visual previews outside your project while deciding what to build; once you pick one, hand the build to a task as usual.
- **Any model, any moment.** Switch model, tool or reasoning effort in the middle of a conversation; a handoff brief carries the goal, the commits and the open findings across. Choose **Fast** speed separately from effort where the model offers it.

### Have a second model check the work

- **[Read-only code review](USER-GUIDE.md#review-a-change).** A different model reviews the task's actual diff. The reviewer can only look: it has no shell and cannot change a file, unless you ask it to run the app for a live UI check.
- **Review as deep as the change deserves.** `Fast`, `Standard` and `Deep` lanes match the scrutiny to the risk, set for a project or changed for one task in a click.
- **Your rules, your definition of done.** The reviewer reads your repository's `REVIEW.md` and `.meridian/review-rules.md`, keeps your original request even on long tasks, checks the change against each "done when" line, and treats a test that was removed, skipped or weakened to get a pass as a blocker. Beside the merge button, the reviewer verdict, pull request checks and screenshots each stand apart.
- **No wasted rounds.** When an approved task only had a merge conflict to resolve, the same reviewer's next look is a conflict check of how the two sides were put together, not the whole change again.
- **Visual Proof.** A task that changes the UI saves focused screenshots of what it changed, shown beside the review. An optional live UI check has the reviewer run the app and look.

### Let it finish what you started (optional, off by default)

Turn on each step when you trust it, [one setting at a time](USER-GUIDE.md#let-meridian-finish-a-task-for-you):

- **Review automatically**, and **send the findings back** to the task to fix, including pre-commit check failures.
- **Send failed pull request checks** to the task, after running a failed GitHub Actions job once more. A test that fails and then passes is named as unreliable, and a check that is already failing on the base branch makes the task wait for the base, not get the blame.
- **Resolve merge conflicts**, then check the resolution.
- **Merge** once the exact commit is approved and its checks have passed, stopping to ask when no checks ran (unless a project opts in).
- **Start waiting drafts** once every prerequisite task they wait for has merged, from the newest base branch. Drafts waiting for nothing, drafts you hold and release or deploy drafts still wait for you.

Automation only presses the button the task's screen already recommends, through the same code. It never creates work, never publishes a release and never overrides a refusal. Each task row shows at a glance whether the agent, Meridian or you have the next step, folded sidebar groups show badges when something inside waits for you, and **Needs you** stays quiet until a step is yours — with [one plain card](USER-GUIDE.md#when-a-task-needs-you) saying what happened, the one thing to press, and what happens after you press it.

### Keep working when an account runs out

- **[One account order for everything](USER-GUIDE.md#accounts-models-and-usage).** Sign in to several accounts per tool and rank them once. When the one in use reaches its usage limit, has a payment refused or is signed out, Meridian moves to the next and the same reply, task, plan step or review carries on. Nothing is resent and no work is lost.
- **[Local models](USER-GUIDE.md#coding-on-a-local-model).** Meridian finds Ollama, LM Studio, llama.cpp and vLLM servers by itself and lists their models in every model picker. Load a model from the picker, or give a one-model-per-process server start and stop commands and Meridian swaps models for you.
- **Usage in view.** Quota for each account sits in the cockpit, so you know what is left before you start something big.

### Use it from anywhere

- **[Desktop, tablet and phone](USER-GUIDE.md#phone-and-tablet).** Install the page to your home screen. The phone app does what the desktop does, apart from a few settings that are changed only on the computer itself: one screen at a time, finger-sized buttons, upright or on its side, with a bar above the message box that shows the open task's next step and has the button for it.
- **[Phone and desktop notifications](USER-GUIDE.md#get-notified-on-your-phone-or-computer).** Turn them on per device to hear when a task needs you, even with Meridian closed and your phone locked. Encrypted on your computer and delivered through the browser maker's own push service, with no Meridian server.
- **Built for real connections.** The app's files travel compressed and stay cached, an idle task list costs almost nothing, and keys typed in a terminal arrive in order even on a slow, uneven link.
- **[Private by default](USER-GUIDE.md#sign-a-browser-in).** Each new browser signs in with a one-time code.

### Built for daily driving

- **Preview.** Start a task's web app on a port of its own from the task's screen, and see the change running before you merge. It is shut down when you are done.
- **[Shared test capacity](TECHNICAL-GUIDE.md#shared-test-capacity).** Many tasks working at once share a few test slots, so their test runs queue and your computer stays usable. The task list shows who is running tests and who is waiting.
- **Coding tools that stay current.** Update Claude Code, Codex and the rest from inside Meridian, even while they are in use.
- **[A built-in updater](USER-GUIDE.md#update-meridian-itself).** Follow **Stable** releases or **Main**. See what an update changes and what it will restart before you apply it; the Bridge is back in about a second, and running tasks pick up where they were.
- **Fast everywhere.** Saved chats open at once, terminals start and close in milliseconds, and several windows stay responsive together.

The [feature map](FEATURE-MAP.md) lists every capability and the code and tests behind it.

## What's new in v0.6.0

[Meridian v0.6.0](https://github.com/SmelterLabs/Meridian/releases/tag/v0.6.0) brings 21 pull requests focused on staying informed when away, safer merges and calmer day-to-day flow:

- **Notifications when a task needs you.** Opt in per phone or computer under **Settings → Appearance → Notifications** to get alerted even when Meridian is closed and your phone is locked. Encrypted locally with no Meridian server.
- **Waiting drafts start by themselves.** Turn on **Start waiting drafts automatically** to start queued drafts from the newest base branch once their prerequisites merge, while holds and releases stay manual.
- **See whose turn it is.** Task rows distinguish agent work, Meridian's next step and your turn by icon and status line, folded sidebar groups carry badges when something inside waits for you, and **Needs you** stays quiet until a step is yours.
- **Safer merges and clearer evidence.** Meridian no longer merges automatically when GitHub reports no checks (unless opted in per project). Reviewer verdict, checks and screenshots stand apart beside the merge button, long tasks keep your original request for the reviewer, and projects not yet on GitHub can be connected right from Details.
- **Smoother plans and commits.** Automation sends blocked pre-commit checks back to the task, plan steps waiting for your OK settle in one press (**Allow and commit**), uncommitted edits offer **Ask the task to finish**, Quick Task saves drafts without calling a model, and Project Chat can sketch throwaway mockups outside your project.
- **Hardened daily use.** Changing your primary account leaves automatic rollover alone, unsaved work in nested repositories is protected on commit and close, terminal key ordering and recovery edge cases are fixed, and Fast is never auto-chosen for reviews unless you ranked or picked it.

Every change is in the [changelog](CHANGELOG.md).

## Before you install

You supply the coding tools and the accounts; their data policies, permissions and usage charges still apply. A task's working copy isolates files, not system access: a coding tool runs as you, on your computer. Use Meridian only with projects you trust, and keep the workspace private. Meridian runs on Windows today.

## Start from source on Windows

Use a Git checkout, not a source archive: updates and task branches need Git history. Install Git with a working commit identity, Node.js 22 or newer, pnpm, Python 3 and a Rust toolchain with Cargo and the Windows build tools. Use a current Node 22 release or a newer supported LTS. Sign in to at least one supported coding tool on this computer. For repository discovery, publishing and pull requests, install GitHub CLI and check `gh auth status`.

In PowerShell:

```powershell
git clone https://github.com/SmelterLabs/Meridian.git
cd Meridian
git switch --detach v0.6.0
pnpm install --frozen-lockfile
pnpm build
cargo build --locked --release --manifest-path apps/runtime/Cargo.toml
```

Node.js can be installed anywhere, including through a version manager: Meridian finds `node` on your `PATH`.

Start the Runtime first. It creates the local credential the Bridge needs.

```powershell
.\apps\runtime\target\release\meridian-runtime.exe
```

Leave it running. In a second terminal in the same checkout, under the same OS user:

```powershell
pnpm --filter @meridian/bridge start
```

Then, in the same checkout, open Meridian in your browser:

```powershell
pnpm sign-in
```

This signs the browser in with a one-time code, once. Afterwards [Meridian on this computer](http://127.0.0.1:8740/) opens by itself; for another browser or a phone see [signing a browser in](USER-GUIDE.md#sign-a-browser-in). A new installation opens on an empty workspace, ready for your first project. If this is an existing installation, use its running services rather than starting a second pair. See [configuration and first run](TECHNICAL-GUIDE.md#configuration-and-first-run) for directories, service checks and private remote access.

### Start Meridian when you sign in (optional)

Starting the two programs by hand is enough to use Meridian, and an update restarts them for you either way. To have Windows start them at sign-in and keep them running in the background, open PowerShell with **Run as administrator** in the checkout and run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1
```

This creates two scheduled tasks for your account, **Meridian Runtime** and **Meridian Bridge**. Nothing that is running is stopped; the tasks take over the next time you sign in. Add `-Remove` to the same command to delete them. See [starting at sign-in](USER-GUIDE.md#start-meridian-at-sign-in).

## What Meridian decides when it starts a tool

Meridian starts each coding tool for you, so two things about that start are settings, in **Settings → Permissions**:

- **Approval prompts.** On a new installation every tool asks before each command, file edit and access outside the project, and a project's own files cannot switch that off. Its questions appear in the chat or the terminal and wait for you. You can switch a tool to **Approve automatically**, which answers yes for you and starts the tool in its no-prompt mode. Do that only for projects you trust: the tool then runs commands and edits files on your computer without asking.
- **API keys and tokens are removed.** Before it starts a tool, Meridian takes environment variables that look like a key or token out of that tool's environment, so the tool uses the sign-in you gave it and nothing is billed to a key by surprise. Removed by name: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GROK_API_KEY`, `META_API_KEY` and every `XAI_…` variable. Removed by pattern: any name containing `API_KEY`, `APIKEY`, `AUTH_TOKEN`, `ACCESS_TOKEN`, `SECRET`, `_TOKEN`, `BEARER`, `PASSWORD` or `CREDENTIAL`, which includes `GITHUB_TOKEN`, `GH_TOKEN` and `AWS_SECRET_ACCESS_KEY`. So a tool you pay for by API key reports that it is not signed in, and a command that needs a token variable fails inside Meridian although it works in your own terminal. Turn on **Pass my API keys and tokens to the tools** to pass them through; a tool that finds a key may then use it in place of its sign-in. A plain shell terminal (PowerShell, Command Prompt) always keeps your environment as it is.

An installation updated from an earlier version keeps what that version did, as its saved settings: automatic approval for every tool. Change it in **Settings → Permissions**.

## Try a first task

1. In **Tasks**, select **Project** on the empty screen or **Add project** below the project list. Adding an existing folder leaves its files alone unless you tick **Add starter documents**.
2. Choose **New task**, check the project and model, and describe one change. **Start task** creates the working copy; **Save as draft** saves text for later without starting a process.
3. Read the reply and inspect **Details → Pull Request**. Once there is a commit, choose **Run Review** on the card at the top of **Details**, or in **Review** when the card suggests shipping a small change without one. You don't need to open a pull request to request a review.
4. Review the evidence and run the project's checks. **Open PR** publishes the branch for discussion. **Ship & Merge** also attempts to merge it. Neither a successful reply nor a review is proof that the changes are live.

## Find your way around

- [User guide](USER-GUIDE.md) — work with projects, chat, reviews, terminals and updates.
- [Feature map](FEATURE-MAP.md) — find a capability and the components behind it.
- [Technical guide](TECHNICAL-GUIDE.md) — build, test, operate and extend Meridian.
- [Changelog](CHANGELOG.md) — release history.

For Meridian itself, **Settings → Updates** offers **Stable** (tagged releases, the default) and **Main** (the development branch). Choose **Check now**, then follow the [update instructions](USER-GUIDE.md#update-meridian-itself) to review and apply an available update. CLI versions and model lists are managed separately.

## Licence

Meridian is released under the [MIT licence](LICENSE).
