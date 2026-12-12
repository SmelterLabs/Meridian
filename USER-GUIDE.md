# Meridian User Guide

Meridian is your coding cockpit. It runs in your browser as a grid of terminal tiles. Each numbered worker seat runs a chosen coding harness (Claude Code, Codex, OpenCode, Grok, Antigravity or Muse) in its own git worktree.

Cheaper models run in the worker tiles inside Meridian to do the coding.

**Settings.** The gear at the right of the title bar opens one window for everything you set up rather than use all day: **Projects** (every project and its workers), **Accounts**, **Appearance**, **Updates** and **Diagnostics**. Escape or the close button shuts it. Meridian's version and the build codes of its parts are at the foot of its section list (see "Updating Meridian").

**Look and feel.** **Settings → Appearance** offers three looks: **Celestial Light** (warm and light) and **Dusk Glass** (calm indigo dark) share one sleek shape: rounded tile cards, almost no lines, frosted menus. **Night Circuit** is the neon dark look with its boxed panels. The choice is remembered per browser.

CLI updates, model lists and the default model for each harness are in **Settings → Updates**. Private remote entry: https://cockpit.example.ts.net/chat/.

---

## Where Planning Happens

Planning does not happen inside a Meridian tile.

Instead, you open a separate session at the project root outside Meridian (for example, in the Claude Code desktop app, Codex, Antigravity, or Grok). In this root session, you can use an expensive model, paste screenshots, attach files, and plan features. When a plan slice is ready, you hand it off to a worker seat inside Meridian.

---

## Opening the Cockpit

Open your web browser and go to:

```text
http://localhost:8740
```

This opens the Meridian cockpit with the navigation rail on the left and terminal tiles on the right.

---

## Opening a Terminal

**+ New terminal**, at the top of the buttons under the project list on the Terminals screen, opens a terminal tile for the project selected in the rail.

1. **Where:** the project's own folder, or one of its open tasks. A task opens in that task's own copy of the project, so what you run there sees the task's changes and nothing else does. Drafts, merged tasks and tasks you have checked off are not listed.
2. **Run:** Claude Code, Codex, OpenCode, Grok, Antigravity, Muse, or **Shell** for a plain command prompt.
3. **Model:** the models that CLI offers, starting on its default. Muse runs the model its subscription is set to, and a shell has none.
4. **Account:** for Claude Code and Codex, which of your accounts the terminal signs in with. It starts on the primary account from **Settings → Accounts**.
5. **Fast:** for Claude Code and Codex, a switch for the paid fast lane (Claude Fast costs 2× and Codex Fast 2.5× the usual rate). It stays as you set it for the next terminal of that CLI. This is the only place the switch lives.
6. Click **Open terminal**.

The tile appears in the grid, titled with what it runs and where: `Claude · Opus · Meridian · Work`, or the task's title when it is in a task. It is an ordinary tile: **Arrange grid**, the themes, **Take over**, **↻ Restart** and **✕ Close** all work, and Restart keeps the model and account you picked. Opening a terminal creates no folder and no branch, and you can open more than one in the same place.

Claude Code and Antigravity ask once whether you trust a folder they have not run in before; answer in the tile. OpenCode opens with Meridian's model providers (the local model server included) unless the folder has its own `opencode.json`.

A terminal opened in a task is remembered by the browser you opened it in. Reload the page in another browser and that tile shows under Home Base, titled with the task copy's folder name.

---

## Adding a Worker

To add a new worker seat to your active project:

1. Click **+ Add worker** in the left rail, beside **Default fleet** under the project list.
2. In the dialog, choose a **Harness** from the dropdown (Claude, Codex, Grok, Antigravity, OpenCode or Muse).
3. If you chose Claude or Codex, select an **Account**.
4. If you chose OpenCode, select a **Model**.
5. Click **Add worker**.

Meridian creates a new git worktree for that seat, sets up the workspace, and opens its terminal tile.

---

## Opening, Closing, and Reopening Tiles

Each worker seat runs in a terminal tile.

- **Open a closed worker:** In the left rail under **Workers**, click **Reopen** next to any inactive seat (or click the row). You can also reopen seats from the **+ Add worker** dialog.
- **Close a tile:** Click the **✕** button on the tile tab and select **Close — keeps the worktree**. The terminal process stops and the tile disappears from the screen, but its worktree folder and git branch remain intact.
- **Restart a tile:** Click the **↻** button on the tile tab to restart the terminal process in place.

If a registered worker is already running, Open/Reopen shows its existing process and original launch settings. The reused view begins read-only; select **Take over** to control it. Ordinary intentional attachment keeps its existing ownership behavior. Changing launch settings does not silently replace a running worker.

If stopping a process cannot be confirmed, Meridian keeps the terminal tracked and shows the failure so you can retry Close. A successful API request alone is not treated as proof that the process stopped.

If an older saved worker cannot be identified safely, Meridian leaves that entry closed and shows a notice. Use **Open/Reopen** to make an explicit new start when it is safe.

---

## Updating Meridian

Open **Settings → Updates**. The top card, **Meridian App Updates**, is about Meridian itself; the coding CLIs and model lists are separate, below it.

**The version.** Meridian shows its own version the same way everywhere (the Updates card, the foot of the Settings list, the update dialog, the browser tab):

- `Meridian v0.2.0` means the running app is exactly that release.
- `Meridian v0.2.0+9 · 53ad2b14` means it is 9 commits newer than release v0.2.0, and `53ad2b14` is the exact commit it is running.

This is only ever Meridian's version. The `ui` and `bridge` build codes under it, and each CLI's version further down, are separate lines.

**The two rows.** Whichever channel you have chosen, the card shows where the running app stands against both:

| Row | It can say | Meaning |
|---|---|---|
| **Stable: v0.2.0** | you are on this release | The running app is exactly the release named. |
| | you are 9 commits ahead of it | The running app is that release plus 9 newer commits. Nothing to do. |
| | newer release v0.2.1 available | A release newer than the running app has been published. |
| **Main: 53ad2b14** | up to date | The running app has everything on the main branch, whose latest commit is the one named. |
| | 4 commits behind | The main branch has 4 commits the running app does not. |
| | 2 commits ahead (unpushed) | The running app has 2 commits that the main branch does not. |

**The channel** decides what counts as an update for you:

- **Stable (Recommended, the default):** published releases only. You are offered an update when a release newer than the running app exists.
- **Main (Latest commits):** every commit on the main branch. You are offered an update whenever the running app is behind it.

**An update never moves Meridian backwards.** If the running app is already newer than the latest release (for example you are on Stable but running commits from the main branch), there is no update and no indicator, and nothing will take those commits away.

**When there is an update,** a small **Update available** button appears in the title bar and an **Update Meridian** button on the card. Hover the title-bar button to see which release is newer (Stable) or how many commits you are behind (Main). Clicking either opens a dialog before anything changes. It shows the running version and the target, what will happen (the new code is pulled, what changed is rebuilt and relaunched), which parts restart (UI, Bridge, Runtime) and whether any chat, task or review is running. The Bridge waits for running chats, tasks and reviews to finish before it restarts; a Runtime restart is manual and closes open terminal tiles. Meridian will not update over uncommitted changes in its own folder.

**Going back to the latest release.** If the running app is ahead of the latest release and you want exactly that release, use **Switch back to v0.2.0 (removes 9 newer commits from the running app)** on the card. It has its own confirmation and is never presented as an update. Nothing is deleted: the commits stay on the main branch, and the Main channel brings them back.

---

## Updating the Coding CLIs

Open **Settings → Updates**. It has three parts.

**Update CLIs** shows the six installations used by this Meridian host. **Refresh versions** reads installed versions. Choose **Update all** or an individual **Update** button to install updates. Results show each provider separately; an unchanged version is reported as **No version change**, rather than a promise that it is the latest release. A CLI with open tiles is skipped: close its tiles and update again.

**Models** shows where each harness's model list comes from (the CLI itself for Codex, Grok and Antigravity; a built-in list for Claude, OpenCode and Muse). **Refresh models** re-reads the CLIs; this also happens by itself after every CLI update. When a refresh first sees a newer model of a family you were using (for example GPT-6.3 Sol after GPT-6.2 Sol), every saved default and worker on the older one moves to the newer one, and the change is listed under **Last changes**. This happens once per new model: if you then set something back to the older model, it stays there until the next release.

**Defaults** sets the model and effort each harness starts with. A worker that is on its harness's default follows the default when you change it; a worker you set to a different model keeps it. Open tiles are never restarted for you: any tile still running an older model than its worker is set to is listed at the bottom, and picks up the new model the next time you restart it.

Updates apply across all projects on this host. A CLI with an open tile or a detected process using the same installation is skipped. Finish that work, close the affected sessions, then refresh and retry. Meridian does not close sessions for you. New terminal launches briefly pause while an update job runs; existing terminals keep running.

You can close and reopen the panel while a job runs. Its latest results remain available until the Bridge restarts. Failed providers can be retried when their installation is available. Missing or unrecognized installations show an explanation instead of running a guessed command.

Updates are manual. This panel does not schedule background installs or update CLIs on other machines.

---

## Retiring a Worker

When you are completely finished with a worker seat and want to remove it:

1. Click the **✕** button on the tile tab and choose **Retire worker — deletes the seat**.
2. Meridian checks that the seat has no uncommitted changes and that its commits are merged.
3. Confirm the retirement.

Retiring a seat deletes its worktree folder and frees up its worker number for future workers. If the seat's branch still holds commits that are not in main, the folder goes but the branch is kept, and the dialog says how many commits and what to do with them. Press Confirm again once that branch is merged or deleted.

An untouched default `opencode.json` added by setup does not count as unfinished
work when Meridian can prove it still matches its original seed. You do not need
to commit that generated file just to retire the worker. Edited fallback configs,
other unfinished files and commits that are not merged still block retirement.

---

## Arranging the Grid

When you have multiple tiles open, click **Arrange grid** in the rail. Meridian organizes all open tiles side by side into equal, full-height columns without gutters. When the window is too narrow for every tile to be at least 320 pixels wide, the tiles wrap into balanced rows instead (for example four on top and three below, or three, two and two).

---

## Worker Eligibility List

Open **Settings → Projects** and pick a project. You do not have to switch to it. Its page shows the **Worker eligibility** list, an **Add or remove workers** button, and **Close project** and **Delete project** at the foot. The left rail shows the same workers as a plain list (name, model, Fast and reviewer badges, **Reopen**) with nothing to configure. In the settings list:

- **Order:** The top-to-bottom order here is the left-to-right order of tiles when you click **Arrange grid**. Drag the grip handle (⠿) or use `Ctrl` + `Shift` + `Up`/`Down` to reorder workers.
- **Toggle switch:** Each seat has a toggle switch. Turn it on for **Eligible** or off for **Standby**.
- **Reopen:** Any worker whose tile is currently closed shows a **Reopen** button. Click it to launch that worker's terminal again.

---

## Switching Projects

The rail lists your registered projects:

- Click any project name in the rail to switch your active workspace to that project.
- Click the arrow next to a project name to view its open terminals and recent sessions.

---

## Needs you

The rail lists, across every project, the workers that are waiting on a person. **Needs input** means a worker stopped and asked a question; the line shows what it asked. **Submitted for review** means a worker finished and handed its work to the PM; it leaves the list once the PM has reviewed and acknowledged it. Each line shows how long ago the report was made. Nothing else appears here: an empty panel means no worker is waiting.

Select a worker row to visit its exact terminal. A cold attachment starts read-only; use **Take over** when you want control. Clicking attention does not complete a task or start a replacement process. If the target changed or is not mounted, Meridian explains why it could not focus it.

---

## Shared paths

Select **Shared paths** for the current registered project to see uncommitted paths touched by more than one worker. These are potential overlaps, not proven merge conflicts. The scan runs when you open the panel or choose **Refresh**; it does not scan continuously.

Changing projects closes the panel and cancels its request. Read partial-coverage and stale-result messages before treating an empty result as clear. Per-seat **Changes** remains available for inspecting one worker.

---

## Accounts Dialog

To manage accounts and fallback behavior:

1. Open **Settings → Accounts**.
2. For Codex, pick a primary account and optionally check **Automatically try fallback only after verified quota exhaustion**.
3. For Claude, select your preferred active account.
4. Click **Save for next Restart/Open** to apply changes. The choice takes effect the next time that tile is restarted or opened.

---

## Reading the Quota Strip

At the bottom of the screen, the quota strip displays current usage for your metered accounts:

- **Usage summaries:** You will see plain text summaries such as `Claude Work · weekly 50%` or `Codex Personal · unknown · weekly 15%`.
- **Unknown:** The label `unknown` means the provider has not reported usage data yet.
- **Details:** Click **▾ Quota** / **▸ Quota** to expand or collapse detailed quota information and reset timers.
- **Refresh:** Click **Refresh** to query providers for updated usage immediately.


## Chat

**Chat** in the title bar opens a panel on the right, beside the tiles. It can run any of the six coding programs: **Claude Code**, **Codex**, **Antigravity**, **Grok**, **OpenCode** or **Muse** (Claude and Codex use your primary accounts from **Accounts**). Conversations are still there after a reload.

**Tasks.** The list on the left of the panel holds this project's chats. **Project chat** is the original one and works in the project folder. Click **+** to start a task: say what it is for, pick a model, and press **Start task**. Each task gets its own copy of the project on its own branch, so several tasks can run at once without touching each other's files. A pulsing dot means that task is working. Double-click a task to rename it; hover and click × to close it. Closing removes the task's copy and keeps its branch. A task with uncommitted changes cannot be closed, and if its copy holds other files git ignores (build output, scratch files), Meridian lists them and asks before deleting them. Once a task's pull request is merged, the task becomes finished and read-only (Meridian does not start a CLI when you open it, and the message box is replaced by a read-only footer). If the local copy was kept on disk because it held ignored files or uncommitted changes, the footer notes that the copy still exists and closing the task removes it (after confirming ignored files, or once any uncommitted changes in that folder are cleared). The list button in the panel's header hides or shows the list.

**What a task's row tells you.** Under each task's name is a short status. While a task is busy it reads **Working**, **Reviewing…** or **Merging…**; **Needs approval** means it stopped to ask you something. Once a task has commits and is waiting for you, the row says where its review stands, so you can tell reviewed work from unreviewed work without opening it: **Not reviewed · 1 commit** (no review has been run on it), **Approved · ready to merge** in green (the latest review approved the commits as they are now), **Changes requested · 1 commit** (the review found things to fix) or **Review out of date · 2 commits** (the task has new commits since its last review, so run the review again). An approval only counts for the commits it looked at: as soon as the task commits again, the row stops saying Approved. When the task's pull request is already open the row keeps its number and adds the same word: **PR #101 · not reviewed**, **PR #101 · approved**, **PR #101 · changes requested** or **PR #101 · review out of date**. A review that finished with only warnings or a comment shows as **2 warnings** or **Reviewed**, and one that could not finish as **Review failed**. Green always means approved; anything short of that is shown in the warning colour. All of these tasks stay under **Needs you**, an approved one included, because it is waiting for you to merge it.

**Grouping and ordering the list.** The **View options** button at the top of the list (three stacked lines, beside **+**) opens a small menu with two rows. **Grouping** sets how the list is divided: by **Project** (the default), **Status**, **Date**, or **None** for one flat list. **Ordering** sets the order of tasks inside each group: **Recent** (the default), **Status**, **Project**, **Title** or **Created**. **Recent** puts the task whose latest turn started or finished most recently first: a task moves when you send it a message (or start it) and may settle once when its reply finishes, and tasks that are working hold their places in between instead of trading places as they stream. Ordering applies to tasks still in progress. Finished tasks keep their own order: the **Done (N)** lists and the **Merged** group always show the most recently finished task first, going by when its pull request merged or, for a task that never merged, when you checked it off. Opening a finished task, or un-checking and re-checking a merged one, does not move it. Tasks finished before Meridian recorded this are placed by their last activity. Each row shows its current setting; click a row to see its choices, with a check mark on the one in use. A choice applies straight away and the menu stays open so you can change the other one too. **Reset to defaults** puts both back to Project and Recent. Click outside the menu, press Esc, or click the button again to close it. With the keyboard, the arrow keys move through the menu, Right or Enter opens a row's choices and Left or Esc goes back. On a phone or a narrow window the choices open inside the menu, under their row. Your settings are remembered on that device.

**Following a series.** Tasks keep the names they were given, including when a draft starts. A title like `Data migration 3a/8: Import reports` shows a **3a/8** chip beside **Data migration: Import reports**. Within each group, steps with the same work name in the same project sit together in order (3a, 3b, 4) where the most recently active step would appear.

Click or tap the chip to see the other steps, even those hidden by a filter or in a collapsed group. The list marks the current step and shows each step's description and state. Select a line to open that task. Opening a draft leaves it as a draft. Closed tasks disappear from the list.

**What a draft is waiting for.** Under the title, **Waiting for 1/4 to merge** changes to **Ready to start** when Meridian confirms all required merges. Parallel steps can wait for the same task. A step number alone never sets a dependency. Filtering, folding a group or clearing a confirmed merge keeps its result. If a step is missing, its PR closed without merging, or the brief asks for another check, read the note and verify the requirement yourself. Open the draft to read its brief. The pencil still starts it whenever you choose.

Meridian also restores a lost numbered title when both the creation record and the generated replacement can be verified. If the evidence is incomplete, the current title stays in place.

**Draft tasks.** To park a task for later, write it in the new-task box and click **Save as draft**. A draft saves the title, brief, model and any prerequisites. It has no copy of the project, no branch and nothing running. It sits in the list with a pencil in front of its name. Click the row to open the draft and edit it, or click the pencil to start it as it was saved, without opening it. Starting creates the task's copy and branch and sends the brief to the chosen model; the pencil turns into a spinner until that is done, and you stay on whatever you were reading while the new task works in the background. If the start fails, the reason appears at the top of the list and the draft stays as it was, so you can try again. With the keyboard, Tab to the pencil and press Enter or Space. Hover a draft and click × to delete it.

**Expand** (the arrows button) spreads the chat across the whole cockpit, with the task list on the left and the conversation in the middle. Click it again to dock the chat beside the tiles.

- **Enter** sends; **Shift+Enter** starts a new line.
- Drag the panel's left edge to change its width. Click **Chat** again, or ×, to close it. It follows the project you select in the list.
- **When a message fails**, the red banner says why in the program's own words: it is not signed in, the plan's limit is spent, the program is not installed, or it stopped with an error. Fix that and send again. **Reconnect** reloads the conversation and, when the last message failed, starts the program again. If the program cannot pick its earlier session back up, Meridian starts a new one, hands it the recent conversation and answers your message; a line in the chat says so, and nothing on screen is lost.
- **On a phone or tablet**, switching to another app cuts the chat's connection; the work itself keeps running on your computer. When you come back the chat reconnects by itself and catches up, with nothing to press. While it does, a small **Reconnecting…** shows beside the title, the conversation stays on screen and whatever you were typing stays in the box. The red **Chat disconnected** bar and its **Reconnect** button appear only if that has not worked for about 15 seconds (your computer is off or out of reach), and Meridian keeps trying behind it. The task list, the review and the pull request details refresh on return too.
- **Installed on a home screen**, Meridian opens as its own app and turns with the device, upright or sideways. A tablet fits the task list, the conversation and the details panel upright; a phone held upright is too narrow for the task list and the conversation side by side, so turn it sideways. The worker terminals are not loaded on a phone or tablet until you tap **Terminals**, which keeps the app light while you are in the chat; once opened they stay loaded until the app is closed.
- **If you added Meridian to your home screen before this version, remove it and add it again.** A phone or tablet reads an app's install settings only when it is added, so an older install keeps the old ones (it stays locked sideways, for example). Press and hold the icon, remove it, open Meridian in the browser and add it to the home screen again. Nothing is lost: chats and tasks live on your computer.
- **If the phone closed Meridian in the background**, it reopens on the same project and the same task or chat, and the message you had not sent is still in the box, including a new task you were writing. Attached files are not kept; attach them again.
- **Send while working** and the CLI sees the message straight away and keeps going. It is not queued behind the turn.
- **Stop** appears under Send while working. It ends the turn and keeps what was already written.
- **Tool calls** show as they happen: each command with its output, and each file edit with the lines it changed.
- **Approvals** are for exceptions only: file edits go through on their own, and commands the CLI flags as needing approval ask above the message box.
- **Model** picks between the six programs' models. Switching models within the same CLI keeps the conversation; switching to a different CLI starts a fresh conversation on that CLI.
- **Attach file** or paste a screenshot into the message box.
- **New** starts an empty conversation for this project.
- Closing the panel does not stop a running turn. After a reload the panel is open or closed as you left it.

### Automated PR Review

Every task's right-side Details drawer has a **Review** tab alongside **PR**. It runs a read-only CLI reviewer directly in the task's worktree to inspect the diff, check edge cases, and optionally verify UI changes in a headless browser before you merge.

In the **Pull Request** section, the **Commits (N)**, **Changed files (N)** and **Uncommitted in copy (N)** headings are buttons, each marked with an arrow: click anywhere on the heading row (or Tab to it and press Enter or Space) to fold or unfold its list. The arrow points right when the list is folded and down when it is open, and the count stays in the heading. A list of 8 items or fewer starts open and a longer one starts folded, so it does not push the rest of the panel down; once you toggle a list, Meridian remembers your choice for that list and that task across refreshes and when you switch tasks. Each list folds on its own.

- **What a review does:** The reviewer is given the task's diff up front and reads the surrounding code. It runs only the tests that settle a specific doubt about the change, not the whole suite, and says in its summary which tests it ran. It is also given what you asked for in the task, in your own words, and checks the change against it: a requirement the change does not meet, or a change in behaviour nobody asked for, is reported as a finding. A **blocker** is wrong results, lost data, a security hole, a crash or an unmet requirement in a case the reviewer can name; a **warning** is a defect in an unusual case, changed behaviour with no test, or a risk for the author to decide; a **nit** is cosmetic, and a review reports at most three. Each blocker and warning says what triggers it. A review with no findings is a normal result.
- **Re-reviews are short:** When a task has been reviewed before and you review it again with the same reviewer model after more commits, the reviewer gets the earlier findings and only the changes since. It checks each earlier finding, reviews the new changes, and gives a verdict for the whole task. A review posted to a pull request says when it was a re-review. If the branch was rebased or had the base branch merged in since the last review, or you pick a different reviewer model, the whole task is reviewed again.
- **Live UI check:** Off unless you turn it on, either for one run in the Review tab or as the default in **Settings → Review**. It only applies when the task changed UI files. If the project has a `review:ui` script in its `package.json`, the reviewer runs that and looks at the screenshots it produces; otherwise it writes a short browser script itself, with a limit on retries. When the check could not be completed the review says so instead of reporting the UI as verified.

- **Standard or Deep:** The **Effort** toggle in the Review tab picks how far the reviewer digs. **Standard** is the default for ordinary tasks. **Deep** tells the reviewer to trace every caller, check security boundaries, race conditions and error handling, and takes longer. Meridian pre-selects Deep, and says why beside the toggle, in two cases: the task touches a high-risk area (sign-in and permissions, billing, security, database migrations, or CI, hooks and gates), whatever its size; or it changes more than 800 lines of source code. Tests, documentation, lockfiles and snapshot files are not counted toward the 800, because they add volume without adding much risk and counting them made Deep the suggestion on nearly every task. The suggestion is only a starting point: once you pick Standard or Deep yourself, your choice stays for that task.
- **Reviewer model ladder:** Configure your preferred reviewer order, cross-provider preference, live UI verification default, and custom review instructions in **Settings → Review**. Meridian auto-picks the highest-ranked available model (avoiding the author's provider when enabled), and you can override it per run.
- **Follow-up questions:** After a review finishes, use the follow-up box directly under the verdict card to ask why something was flagged or push back on a finding. The reviewer answers read-only in place and can revise its verdict and findings if convinced.
- **Retry with next model:** If a review fails because of a provider quota limit, rate limit, or CLI startup/process error, the error banner offers a one-click **Retry with `<next model>`** button from your ranked ladder, skipping models already tried on that commit.
- **Send findings & Post to PR:** Click **Send findings to task** to copy actionable findings into the task's chat box, or **Post to PR `#N`** (when the task has an open GitHub pull request) to publish the review as a PR comment.
- **No new commits:** If you review again before the task has committed anything new, the review looks at the same commit and repeats its findings. The Review tab says **No new commits since Round N** instead of calling it a deadlock, and warns beside **Re-review** before you start such a round. Check the task's chat: if its last message failed, send the findings again first.
- **Recommended next step:** Directly above the section that owns the next button (**Pull Request** or **Review** — or at the top of the panel when that section is collapsed), one line says which action to take next and why, for example *Recommended: Send findings to task. 2 blockers need fixing before this can merge.* The enabled button it names gets a soft highlight. It is advice only: every other button still works, nothing is pressed for you, and every confirmation still asks. In a narrow panel the line stays on one line and ends with "…" (hover it to read the whole sentence). What it says in each situation:

  | Situation | Recommended | Why |
  |---|---|---|
  | Changes that were never reviewed | **Run Review** | Nothing has checked them yet. If no reviewer model is available, it asks you to make one available in Settings first. |
  | Review found blockers or warnings | **Send findings to task** | They need fixing before the merge. When a review has just finished, the sentence is the reviewer's own. |
  | The same findings came back round after round | **Send findings to task** | Add your own decision to the message first, so the task and the reviewer stop going in circles. |
  | Review approved, or approved with only nits | **Ship & Merge** (or **Merge PR** when a pull request is open) | Nothing needs fixing. If newer work has been merged into main since, the merge brings that in first. |
  | The code changed since the last review | **Re-review** (shown as **Review updates** or **Review fixes**) | The review no longer covers what would merge. |
  | The last review was incomplete, failed, timed out or was stopped | **Re-review** | The changes are still unchecked. |
  | The pull request or task copy has merge conflicts | **Resolve conflicts** (or **Resolve conflicts in chat** before a pull request opens) | It cannot merge until that is sorted out. If there are findings not yet sent, sending them comes first. |

  There is no line when there is nothing to decide: no commits yet, a review or a task turn or a merge is running, findings were sent and the task has not answered, or the task is already merged. The line never recommends **Ship & Merge** while a blocker is open, the review is incomplete or out of date, or there is a conflict, even if the reviewer suggested it.
- **After merge:** Once a task's pull request has merged, review controls, stale-commit prompts, send-back buttons, and the follow-up box are hidden while earlier review rounds and transcripts remain readable.

### Task Storage, Build-Cache Pruning & `sccache`

Each task worktree keeps its own copy of the repository under `MERIDIAN_TASK_HOME`, which can grow quickly if Rust or frontend build outputs accumulate.

- **Automatic idle build-cache pruning:** Two minutes after a task finishes a turn and is waiting for review (has commits or an open PR, no active turn or running review, and no detected process running from the folder), Meridian automatically removes unambiguous gitignored build output directories (`target`, `target-staging`, `dist`, `.vite`, `.turbo`, `__pycache__`, `.next`, `.nuxt`, `.svelte-kit`, `.parcel-cache`). Tracked files, uncommitted work, and `node_modules` are kept by default; if a background hook or process is still using the folder, pruning retries after another 2 minutes (up to 3 retries), and starting a new turn cancels the timer or waits for any in-flight delete to finish.
- **Per-project `meridian.yaml` options:** A project can opt into pruning `node_modules` or additional gitignored build directory names by adding `prune_node_modules: true` and/or `prune_extra_dirs: [build, out, coverage]` to its root `meridian.yaml`.
- **Disk usage & low-space warning:** When the drive holding `MERIDIAN_TASK_HOME` runs low on free space, a warning banner appears at the top of the cockpit, for example **Task drive low: 42.0 GB free**. Low means under 50 GB free, or under 10% of the drive when the drive is too small for 50 GB to be a sensible line. It goes by free space, not by how full the drive is, so a large drive with plenty of room does not warn. The banner offers **Sweep now** only when Meridian's last measurement shows at least 1 GB of task copies, since otherwise a sweep cannot free anything worth having; **Diagnostics** is always there. After a sweep the result stays in the banner (a sweep that found nothing says **Nothing to sweep**), and if the sweep freed enough to end the warning, the banner stays for ten seconds so you can read it. Dismissing the banner is remembered across reloads in that browser: it comes back only when free space has dropped a further 10 GB since you dismissed it, or when the warning went away and later returned. Open **Settings → Diagnostics** to see drive utilization, the low-space line for your drive, per-project apparent task-copy sizes (hard-linked dependencies such as pnpm `node_modules` are counted per copy), and a global **Sweep now** button; open **Settings → Projects** for a per-project **Sweep project** button. Reclaimed-space figures shown after a sweep are approximate drive free-space deltas.
- **Optional `sccache` for Rust builds:** Set `MERIDIAN_USE_SCCACHE=1` in the Bridge environment when `sccache` is installed on the host to pass `RUSTC_WRAPPER=sccache` to task CLIs and worker seats (when `RUSTC_WRAPPER` is not already set), letting Rust worktrees share a compiled artifact cache after `target/` is pruned.

## Insights

Open **Insights** to inspect model-performance assessments and observed usage. Filters apply before the displayed row limit, so totals describe the full matching set. Collection runs at Bridge startup or when explicitly requested; reading a page does not start another collection.

Unknown attribution and incomplete provider coverage remain visible. Current worker folders do not prove which historical seat produced a record. Manual history repair has separate preview and publication steps; no historical facts are automatically rewritten.

---
