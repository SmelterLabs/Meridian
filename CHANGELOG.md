# Changelog

All notable user-facing changes to Meridian are documented here, newest first.

## [Unreleased]

### Added

- **New session for Project Chat.** When a long planning conversation has filled the CLI's memory, **New session** in the chat's header (or its right-click menu) starts the same chat over: the CLI begins with an empty context and is given Project Chat's standing instructions again. The conversation is archived, not deleted. It stays at the top of the chat as **Earlier session**, with the time it ended, and opens with a click. A confirmation says all of this before anything happens, and the button is unavailable while a reply is running.
- **A context ring in every chat.** Beside the model button in Project Chat and in each task, a small ring shows how much of the model's context window the conversation is using: green, amber from 50% and red from 80%. Point at it, tab to it or click it for the detail: the percent, tokens in context out of the window, what is left, which model's window it is and what the figure counts. It updates after every model request, is still there after a reload or a restart, and works with all six tools (Claude, Codex, Antigravity, Grok, OpenCode and Muse). When a tool has not reported a figure yet the ring is empty and says why; Meridian never shows a number the tool did not report. This is one conversation's context window, separate from your account's quota.
- **Blocked commits are visible, and the task knows.** When a project's own commit check refuses the commit Meridian makes at the end of a reply, the task used to show one small red line under the reply and nothing else: the Pull Request card said there were no commits, Review was switched off without a reason, and the task's own session did not know its work had not been committed. Now the Pull Request card shows a red **Commits blocked** notice that says which check refused and how many changed files are not on the branch, with the check's full output one click away; the sidebar row reads **Commit blocked**; and the commit list and Review say **Nothing committed: the last commit was refused (see Pull Request).** **Send to task** puts a ready message in the task's message box for you to send, and the next message you send the task tells it what was refused and to fix the cause without bypassing the check. The notice clears by itself once a commit goes through or the copy has no changes left.

- **Meridian can find model servers on your computer (groundwork).** The Bridge now detects Ollama, LM Studio, llama.cpp, vLLM and other OpenAI-compatible servers running on this computer and lists each one's models, whether a model is loaded and its context size. You can also save servers at other addresses. Nothing in the app shows this yet: the model pickers and Settings pages that use it come next.

- **Start and stop commands for servers that run one model per process.** A plain llama.cpp server or vLLM cannot be told to load another model, so in **Settings → Local models** you can now save, per model, the program that starts it and the program that stops it, a group for models that share a graphics card, and a port to warn about. Picking such a model then stops the one running in its group, waits until it is really gone, starts yours and waits until the server reports exactly that model, with the same progress line as any other swap. The programs run exactly as entered, never through a shell, and can be set only from a browser on the computer Meridian runs on.
- **Local models in the model pickers and in Settings.** Every model picker now lists the models on your own computer under OpenCode in a **Local** group, by server, each marked loaded, not loaded, server offline or cannot swap. A model that is not loaded says what picking it will do ("Unloads sparrow:7b, loads heron:latest"); click it and the row follows the swap until the model is ready, then it becomes your selection. If the swap is refused or fails, the row says why and your selection stays. The new **Settings → Local models** page shows each server and its models, lets you add, edit and remove servers (with the usual addresses of Ollama, LM Studio, llama.cpp and vLLM as one-click starts), unload a model after a confirmation, rescan, and choose whether a server keeps one model loaded.
- **Local models can run OpenCode sessions.** A model served by Ollama, LM Studio, llama.cpp, vLLM or another OpenAI-compatible server on this computer is now an OpenCode model Meridian can start a chat, task, plan step, review or terminal on, and it can be saved as the OpenCode default. Meridian tells OpenCode about the server when the session starts and writes nothing into your project. A model stays a valid choice while its server is switched off, and a message sent then is answered with which server to start. Local models have no account or quota, and are never chosen as the reviewer automatically.
- **Meridian loads a local model when a turn needs it (groundwork).** When a chat, task, plan step or review starts on a model from a local server and the model is not in memory, the Bridge unloads what else is loaded on that server, loads the model, waits until the server reports it ready and only then sends the message, showing each phase as a line in the chat. One model per server is the default and can be switched off. A swap is refused while another Meridian task is mid-reply on the model it would unload, and the message says which task. Ollama, LM Studio and llama.cpp in router mode can be changed this way; a server that serves one fixed model cannot, and says so. The pickers that offer these models come next.

### Changed

- **Model lists show only the latest models.** Every picker now offers the newest version of each model: for Claude one Opus, one Sonnet, one Fable and one Haiku; for Codex one Astra, Sol, Terra and Luna, each with its 900K variant; Grok and Antigravity follow the same rule. A newer version replaces the older one by itself. Chats, tasks, drafts, project defaults and reviewer rankings saved on an older version continue on the current model of the same family.
- **Claude terminals start at medium effort.** A new terminal uses Opus 5.6 at medium in place of high. An effort saved in your profile still wins.
- **No Fast switch for Claude.** The New terminal dialog no longer offers Claude Fast: none of the models listed can be sped up by it, so it promised a speed it did not give. Codex keeps its switch.
- **No built-in local model.** Meridian no longer ships an OpenCode provider that pointed at one fixed local server and model. OpenCode now starts on GLM 5.3 by default, the **Local Qwen** entry is gone from the model pickers, and a saved profile or terminal that still names a `llama.cpp/...` model starts on the OpenCode default. A project that defines its own OpenCode provider under the id `llama.cpp` should give it another id.
- **New no longer deletes a conversation, and tasks no longer have it.** The header's **New** button used to throw the conversation away. It is now **New session** and keeps it (see Added). It has been removed from tasks, where it also took away the request and replies a task's reviews read; to give a task a fresh CLI session, change its model.
- **Activity indicators keep going with animations switched off.** When your system asks for reduced motion (on Windows, **Animation effects** off), Meridian used to freeze every spinner and pulsing dot, so a working task looked the same as a hung one. Now the working dots, tool and task spinners, the plan progress ring, the connection, review and merge pulses, the update banner dot and a project's working dot fade gently in and out in place, with nothing moving, spinning or changing size. Decorative motion (pop-up entrances, slides, theme effects) stays off.
- **A review's colour now means severity.** A blocker found by the latest review round is red everywhere the review is shown: the decision card, the Review badge (now **1 blocker** in place of **1 issue**), the round's status line and the task's row in the sidebar (**Blocker · decide**). Amber is kept for warnings; it used to also mean "needs your decision", which made a new blocker look like a resolved warning. The decision card now starts with the latest round and its top finding, with earlier rounds and the task's reply to them underneath, and each finding is tagged **new this round**, **still open** or **fixed** against the round before, open blockers first. Review verdicts, recommendations and buttons work as before.
- **A Bridge restart no longer waits for running tasks.** A queued restart used to wait until every task, plan step, chat and review had finished, which could take hours during a long Grouped Plan Run. It now waits only for work that would not pick up again by itself: Project Chat replies, reviews and pull request or merge steps. Running tasks and plan steps are interrupted by the restart and resume on their own afterwards. The banner says what it is waiting for, as in **Waiting for 1 Project Chat, 1 review**.
- **Tool calls are compact one-line rows.** In every conversation (tasks, Project Chat, reviewer runs and plan step output) each tool call is now one quiet line showing its state, the tool, what it was called on and how long it took, in place of a boxed "N tool calls" card you had to open. Click a line to see that call's output. A run of more than ten calls scrolls inside its own short list, and failed calls stand out in the error colour.

### Fixed

- **Account switches now move existing tasks on the next turn and announce the handoff.** Changing the primary or fallback account in **Settings → Accounts** now moves open tasks and Project Chats (including Grouped Plan Run retries and model changes) to the new account between turns with a fresh CLI session, a Handoff Brief, and a transcript notice naming both accounts, without interrupting an in-flight turn. Turns and plan steps that hit an explicit provider usage limit (`"You've hit your ... limit"`) now mark the account `Limit reached` for the staleness window and post a notice naming the capped account and any ready fallback without auto-retrying.
- **Merged task copies now clean up reliably across project outputs, older PR rows, untracked tool caches and long Windows paths.** Projects can list extra ignored files and folders (such as `out`, `.venv` or `debug.log`) under top-level `cleanup_extra_paths` in `meridian.yaml` for post-merge cleanup only, kept separate from idle-pruning `prune_extra_dirs` so active environments are never pruned mid-task. Merged task rows missing a saved PR head commit now fetch and save it from GitHub before checking for unpushed commits, still refusing when GitHub is unreachable or local commits sit past the PR head. Landing now recognizes disposable generated tool caches (such as `.impeccable/hook.cache.json`) even when untracked, while continuing to protect files such as `.impeccable/config.json` and naming the exact path in the notice. Worktree status checks now pass `-c core.longpaths=true` so deep Windows paths do not fail with `Filename too long`, and cleanup failures surface the underlying Git error instead of a generic message.

## [0.3.3] - 2026-12-16

### Added

- **Quick Task context and solution planning.** Quick Task reuses relevant project knowledge and runs an isolated planning pass before handing a structured worker brief to the task session, across Claude, Codex and all ACP providers.
- **Tasks carry on after a restart.** A task that was mid-reply or a Grouped Plan Run that was mid-step when Meridian restarted now resumes by itself, once, instead of waiting for **Resume** on every task. Project Chat, plans you paused and pull request or merge steps are left for you.
- **Mark done for a failed plan step.** Beside **Retry step** and **Skip step**, **Mark done** counts a failed step as finished when you completed its work by hand. The plan completes once no step is failed or waiting, and the sidebar's **Plan step failed** clears.
- **Per-category project filters in the tasks sidebar.** Filter each sidebar task category by project directly from its section header.

### Changed

- **Incomplete plans are flagged in Details.** When a plan has stopped short (a step failed, or it is paused or stopped with steps left), the Pull Request and Review cards say how many steps are missing; a plan that is still running normally shows no warning. In every case, **Open PR**, **Ship & Merge**, **Merge PR**, **Run Review** and **Re-review** ask for confirmation first, listing the missing steps.
- **Parallel plan progress indicators.** Clarified the parallel plan progress badge, running step icons and wave-start notices in the progress track, step inspector and sidebar.
- **Details rail and glass layout.** Floated the right-side Details rail without a vertical divider, docked Details cards flush to the right edge with rounded left corners, tightened spacing between cards, matched pane backgrounds to Quick Task glass and added full task names on hover in the sidebar.

### Fixed

- **Review verdict recovery.** Meridian automatically repairs missing or malformed review verdict blocks across all providers and preserves valid Claude review verdicts after permission denials.
- **PR conflict status.** Fixed a premature "All conflicts resolved" message in the Pull Request panel.
- **CLI update pill.** Fixed alignment and update count on the CLI updates indicator.
- **Draft handoff instructions.** Stopped instructing Project Chats to pass a redundant `--condition` flag on merge-ordered drafts.

## [0.3.2] - 2026-12-13

### Added

- **Docked Quick Task composer** above Project Chats. Collapse it independently, pop it out for more room or dock it again with your prompt, files and model choices intact.
- **Files and draft titles.** Attach files to Quick Task and keep them with a saved draft. Claude and Codex can suggest a title while you keep working.
- **Project defaults.** Choose separate models and effort for chat and tasks, plus accounts, review lane, instructions, base branch, commands and terminal shell for each project.
- **Account management.** Choose primary and fallback logins for Claude and Codex and check the GitHub CLI connection in Settings → Accounts.
- **Diagnostics.** Inspect system health, ports, recent errors and reported token usage by model and project.
- **Appearance.** Adjust density, code font and accent color.

### Changed

- **Model selection.** Choose a model and reasoning level directly on the same row. Search by provider or model and star favorites.
- **Draft prerequisites.** See outstanding merges before starting a dependent draft and confirm if you want to start early.
- **Settings.** Project removal explains what stays on disk. CLI updates show which tools were skipped, and model refresh warns about changes to saved defaults.
- **Quick Prompt is now Quick Task.** The project picker lists pinned projects first in sidebar order. **Move up** and **Move down** stay within the pinned or unpinned group.
- **Drag to rank reviewer models:** in **Settings → Review** the up and down arrows are gone. Drag a tile by its handle to set its priority, with a mouse or a finger, or pick it up and move it from the keyboard (Space, arrow keys, Space; Escape cancels). The first tile is tried first.
- **Review settings save as you change them:** the ranking, the provider preference and the live UI settings save at once, and a bar pinned to the bottom of the section says **Saved** or explains a failure and puts the setting back. Only the custom instructions keep a **Save** button, in that same bar, and Meridian asks before you leave with them unsaved.
- **Visual proof shows the actual change:** screenshots in a task's **Review** section are now taken by the task's own session, one to three focused pictures of what it changed (a dialog, a hover state, a narrow layout), instead of the same fixed set of views from the project's `review:ui` script after every UI commit. They appear once the turn ends, and **Older commit** still marks screenshots the task has since moved past. A task without screenshots no longer shows an empty Visual proof section.

### Fixed

- **Parallel plans.** Independent steps no longer race to register their Git worktrees. Completed plans with commits can be reviewed again after a reload. Select the plan row to return from an individual step to the combined conversation.
- **Review results.** Meridian recovers verdicts from review output and keeps sidebar status aligned with Review. Inspect locations and suggested fixes when available, copy findings or send advisory warnings back to the task.

### Removed

- **Automatic `review:ui` runs and the Capture button:** Meridian no longer starts a preview server and runs a project's `review:ui` script after UI commits, so **Capture** / **Capture again**, the **Capturing…** state and **Output of review:ui** are gone. `pnpm review:ui` still works when run by hand.

## [0.3.0] - 2026-12-13

### Added

- **Grouped Plan Runs with automatic parallel waves and per-step inspection:** multi-step plans now run as one collapsible Plan Card on a single shared branch and worktree instead of separate drafts. Steps declaring `dependsOn` run independent waves concurrently in isolated sub-worktrees and auto-merge back sequentially into the plan branch. Click any step in the sidebar drawer or in-session progress track to inspect its brief, live stream or saved output, commit, and error details.
- **Quick Prompt (`Ctrl+Q`):** open a floating composer from anywhere in the cockpit to launch a one-shot task with a project picker and automatic project-context brief.
- **Themed right-click context menus:** right-click menus across the sidebar (projects, tasks, drafts) and inside sessions and messages, with `Shift+Right-click` passthrough to the browser menu.
- **Tiered review lanes, Escalation Decision Card, and Undo ship:** review lanes separate fast and full reviews with blocker-only verdicts, Round 2 scope lock, a 2-round cap with an Escalation Decision Card, structured model handoffs, and one-click **Undo ship** via a clean revert pull request.
- **A ding when a task needs you:** Meridian plays one short, quiet sound when a task moves into **Needs you**, even when its tab is in the background, so you do not have to watch the sidebar. Tasks arriving together share one ding, and nothing sounds on page load. It is on by default; switch it off, or hear it with **Play**, under **Settings → Appearance → Sound**. Browsers stay silent until you have clicked or typed on the page once.
- **Screenshots of UI work, without setting anything up:** when a project has a `review:ui` script and a task changes UI files, Meridian runs the script after the task commits and shows the screenshots at the top of the task's **Review** section. Click one to see it full size. On a Fast-lane task the recommendation now reads **check the screenshots in Review, then ship**, so the pictures stand in for a review; **Run Review** is still one click away. A capture of an earlier commit is marked **Older commit**, a failed one says why, and **Capture again** reruns it. There is no setting to turn on. Meridian has its own script (`pnpm review:ui`), which captures six cockpit states on invented data using the Chrome or Edge already installed.
- **Preview a task's web app before you ship:** a **Preview** button in a task's Pull Request section starts the project's dev server from that task's copy on its own free port, shows **Starting…** and then a clickable address, and **Stop preview** ends it. Set the command per project in **Settings → Projects → Preview command** (use `{port}` for the port), or leave it empty to use the `dev`, `start` or `preview` script in `package.json`. Closing or merging the task, or restarting Meridian, stops the preview and every process it started.
- **New terminal:** a **+ New terminal** button on the Terminals screen opens a tile wherever you want one: in the selected project's folder or in one of its open tasks, running Claude Code, Codex, OpenCode, Grok, Antigravity, Muse or a plain shell, on the model and account you pick. It creates no folder and no branch, and Restart keeps what you picked.
- **GPT-6.3 Astra:** `GPT-6.3 Astra` and `GPT-6.3 Astra · 900K` lead the Codex model pickers, with every effort level from Low to Ultra. The default Codex model is unchanged.
- **Fold the lists in a task's Pull Request section:** **Commits (N)**, **Changed files (N)** and **Uncommitted in copy (N)** are now buttons that fold their lists, each with a clear arrow and a hover highlight across the whole heading row. Long lists (more than 8 items) start folded so they no longer push the rest of the panel down, and your choice is remembered per list and per task.
- **See where your build stands against both channels:** Settings → Updates now shows two rows whatever channel you are on: **Stable** (the release you are built on, and whether you are on it, ahead of it, or a newer release is out) and **Main** (up to date, commits behind, or commits ahead).
- **One version string everywhere:** `Meridian v0.2.0` on a release, `Meridian v0.2.0+9 · 53ad2b14` when you are 9 commits past it. Shown on the Updates card, at the foot of Settings, in the update dialog and in the browser tab, always separate from CLI versions.
- **Switch back to the latest release:** when you are ahead of the latest release, Settings offers a clearly labelled **Switch back to vX.Y.Z** with its own confirmation, saying how many newer commits leave the running app.
- **Start a draft from its row:** the pencil on a draft task in the sidebar is now a button. Click it (or Tab to it and press Enter or Space) to start the draft with its saved brief and model, without opening it first. It shows a spinner while the task is being created, and a failed start leaves the draft in place with the reason shown.

### Changed

- **Focused on Tasks, Project Chat, and Terminals:** retired the old worker-tile/seat dispatch screens and Insights workspace from the UI, Bridge, and Runtime.
- **Visual Proof below review details:** screenshots now render below the review findings and treat `.review-ui` output as disposable cache.
- **Merged changes to Meridian wait for you:** when a task that changes Meridian itself is merged, the running app no longer pulls, rebuilds and restarts on its own. The title bar shows **Update available** (on the **Main** channel), with the commits and what will restart, and nothing changes until you click **Update now**. Other projects' folders are still brought up to date on merge.
- **Updates show up sooner, and are not missed:** Meridian now checks for updates every 5 minutes instead of every 30, and again when you return to the page. If the installation's files were moved ahead by hand without a rebuild, the update is still offered and rebuilds what the running app lacks.
- **New projects start with task-based instructions:** the `AGENTS.md`, `current-work.md` and `.gitignore` written into a new project now describe tasks and Project Chat only.
- **The Fast switches moved to the New terminal dialog:** Claude Fast and Codex Fast are now set where you open a terminal, and Settings no longer has a Workers section.
- **See the review outcome on each task in the sidebar:** a task that is waiting for you now says where its review stands instead of **Ready to ship**. It reads **Not reviewed · 1 commit** before any review, **Approved · ready to merge** in green once the latest review approved its current commits, **Changes requested** when the review found things to fix, and **Review out of date** when the task has committed again since the review, so an old approval never passes for a current one. A task with an open pull request keeps its number and adds the same word (**PR #101 · approved** in place of **PR #101 · open**). Green now means approved; unreviewed and sent-back tasks use the warning colour. Tasks still sit under **Needs you** exactly as before.
- **Done and Merged lists show the latest finished task first:** the **Done (N)** lists and the **Merged** group in the task sidebar are now ordered by when each task finished (when its pull request merged, or when you checked it off), newest first. They no longer follow the Ordering you pick in View options, which now applies to tasks in progress only, so a task merged today sits above one merged yesterday even if you opened the older one since, and the Done list is no longer alphabetical under Title ordering. Tasks finished before this release are placed by their last activity.
- **Quieter update indicator:** the title-bar button is now a small **Update available** button styled like its neighbours, with a tooltip naming the newer release or the number of commits behind main. The update dialog refreshes before it shows, and lists which parts restart and what work is running.
- **Task drive warning goes by free space:** the banner now appears when the task drive has under 50 GB free (or under 10% on a small drive) and reads **Task drive low: X GB free**, so a large drive that is mostly full but has plenty of room no longer warns all the time. Dismissing it is remembered across reloads until free space drops a further 10 GB or the warning clears and returns. **Sweep now** appears in the banner only when there is at least 1 GB of task copies to sweep, and the sweep result stays readable: a background refresh no longer clears it, and a sweep that found nothing says **Nothing to sweep**.

### Fixed

- **Sidebar row controls no longer overlap:** sidebar rows use one laid-out end slot so the close button no longer covers the expand chevron on plan cards.
- **Consistent Codex launch and task/review reliability:** Codex chat, review, and model discovery now launch from one install; fixed false chat deadlocks, refused resumes, round-matched coder/reviewer replies, numbered task titles, and post-merge cleanup of generated task files.
- **Pinning a project no longer fails with "EPERM: operation not permitted":** starring or unstarring projects in quick succession, or while a virus scanner was looking at the project list file, could show a red rename error in the sidebar and leave the star unchanged. Meridian now keeps its own reads out of the way of the save and retries for a couple of seconds when another program has the file open. If the file stays held, the message says so in plain words and nothing is changed. The same retry covers Meridian's other saved settings and chat data.
- **Recheck finds newly released Codex models:** checking for models now asks your installed Codex CLI directly, for each Codex account, so a new model shows up in the pickers as soon as your CLI supports it. Before, Meridian only read a cache file that an older Codex app on the same PC could overwrite with an out-of-date list.
- **Finished tasks no longer stop you creating a new one:** a project with many done or merged tasks could be refused a new task or draft with "too many open tasks" even when nothing was open, and marking tasks done did not help. The limit of 64 now counts only tasks that are actually open (drafts and unfinished tasks). Done and merged tasks never count, and extra Project Chat tabs have their own separate limit. If you do reach 64 open tasks, the message says how many are open and what frees a slot: mark a task done, merge it, or close a task or draft. Nothing finished is ever deleted to make room.
- **An update can no longer downgrade Meridian:** on the Stable channel, a build that was already ahead of the latest release was offered that release as an update, and applying it moved the app back and removed newer fixes. An update is now offered only when it is strictly newer than what is running, and the updater refuses any backwards move.
- **Main channel no longer reports an update when you are only ahead of main:** a build with its own commits is shown as ahead, not as out of date.

## [0.2.0] - 2026-12-09

First public release of **Meridian** — the multi-agent coding cockpit.

### Highlights

- **Meridian App Self-Updater (`Stable` / `Main` channels):**
  - Choose between **Stable (Recommended)** tagged GitHub Releases (default) and **Main (Latest commits)** in **Settings → Updates**.
  - A bright **Update Meridian** pill appears in the top bar whenever an update is available, opening a clear pre-update dialog showing current → target version, release notes/commits, which layers will rebuild or restart, and any active runs in progress.
  - Clearly separated from **CLI & Model Updates** (both in Settings and in the sidebar popover).
- **Automated Cross-Model PR Reviewer:**
  - Dedicated read-only reviewer runs on task PRs with **Standard** and **Deep** effort modes, **per-repo custom review rules**, **guided PR tour**, **nit filtering**, **review timeout & tamper guards**, and **one-shot send-back** to the task agent.
  - Optional live UI check supporting headless or visible browser verification.
- **Parallel Task Sessions & One-Click Ship & Merge:**
  - Isolated git worktree and branch per task, auto-titling from the first prompt, lightweight draft tasks, per-turn auto-commits, and clean worktree + remote-branch teardown after squash merge.
  - Conflict detection with exact conflicting file telemetry and guided conflict resolution.
  - One-click clear for merged tasks in the sidebar and drag-to-reorder pinned projects.
- **Multi-Provider Project Chat:**
  - Direct CLI drivers for Claude Code, Codex, and Antigravity with seamless mid-conversation model/provider switching, sticky auto-scroll during streaming, screenshot/file attachments, idle driver eviction, and full process-tree termination.
- **Cockpit UI & Themes:**
  - Dockview + xterm.js terminal grid powered by the Rust PTY runtime, unified Settings window, Insights workspace, and three themes (Dark Obsidian, Dusk Glass, Celestial Light).
- **Public-Repo Safety Guard:**
  - Added `scripts/check_private_terms.py` wired into `.githooks/` and `pnpm gate` so private terms never slip into commits or PRs.
