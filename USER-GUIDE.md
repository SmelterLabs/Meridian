# Using Meridian

Meridian runs coding tools on the computer hosting your projects. Open [the local workspace](http://127.0.0.1:8740/) on that computer, or use the private address your installation provides. A browser that has never been here [asks for a code](#sign-a-browser-in) once. If you have not installed it, start with the [setup instructions](README.md#start-from-source-on-windows).

**Tasks** is the starting point. Pick a project to discuss the work, then create a task for the change. **Terminals** is for typing commands directly. Switching views does not stop the work. The title bar shows your computer's time; you can [add other time zones](#storage-and-troubleshooting) beside it.

## Add a project

On an empty list choose **Project**. Otherwise choose **Add project** under **Projects**. The three tabs do different things:

- **New Project**: enter a project name and check the proposed folder. Projects are created in your projects folder, which is `Projects` in your home folder unless you [choose another](#choose-where-new-projects-go); it is made for you when it does not exist. The new folder itself must not exist yet. Choose **Create** to make a local Git repository. To publish it as well, select **Create GitHub repo**, check **Private** or **Public** and confirm the account first. If GitHub creation fails, look for the local project before trying again.
- **Clone from GitHub**: choose a repository from the list or enter its URL or `owner/repo`. Filter the list by name, check **Parent folder** and **Folder name**, then choose **Clone**. **Parent folder** starts on your projects folder; type another folder that already exists to clone somewhere else. If a new repository name already exists, use **Clone from GitHub instead** rather than creating a second copy.
- **Open Local Folder**: choose **Choose local folder…** and select a folder on the host computer. Meridian registers the folder and leaves its files and its history alone. The one exception is a folder that is not a Git repository yet: it is made one, because tasks are Git branches, and its own files are left for you to commit.

**Add starter documents** is a tick box on all three tabs, and nothing is written into a project unless it is ticked:

- It is ticked for **New Project**, which starts with a short `AGENTS.md` (headings for what the project is, its layout, its build and test commands and its conventions, which AI coding tools read) and a `.gitignore` of common build output. Untick it to start with an empty repository.
- It is unticked for **Clone from GitHub** and **Open Local Folder**: that folder is already someone's repository. If you tick it, the same two files are written only where the folder has none, in one commit of their own; a file the folder already has is never changed. Your answer is remembered for the next existing folder.
- If you updated from an earlier version, which always wrote its documents, the box starts ticked for existing folders until you untick it once.
- To use your own files in place of the two built-in ones, put them in a `starter-documents` folder inside Meridian's data folder (`%APPDATA%\com.smelterlabs.meridian`). When that folder holds any file, those files are what is written, under their own names, with `{{PROJECT_NAME}}` replaced by the project's name.

For GitHub actions open **Settings → Accounts → Integrations**, verify the signed-in account and use **Rescan** after signing in to GitHub CLI on the host. Signing in does not connect a folder to a remote repository. Before opening a pull request, ensure that the intended repository is its Git remote and you can push there.

Pin projects you use frequently. Drag to reorder where offered, or use the project menu's **Move up** and **Move down**. These commands only appear when you can move within the pinned or unpinned group. The menu can also copy the folder path, open the project's terminals, open project settings or start a task.

To set what **Preview** runs for a project, open **Settings → Projects**, enter a **Preview command** and choose **Save**. Write `{port}` where the port number belongs, for example `npm run dev -- --port {port}`; the `PORT` environment variable is set as well. Leave the field empty to let Meridian use the `dev`, `start` or `preview` script from the project's `package.json`. Preview is for web apps only.

**To tidy the list without deleting files**, choose **Remove from Meridian** in **Settings → Projects** or **Remove from Meridian…** in the Tasks project menu. In Settings, check the path and confirm **Remove project**. Meridian closes the project’s terminals first. If a terminal cannot close, the project stays listed. Both removal options keep your files on disk.

**Delete repo from disk…** permanently deletes the entire repository folder and all its linked Git worktrees, including those outside the main folder. Preserve your work first. Check the full path in the warning before choosing **Delete permanently**. If an operation fails, check which folders and list entries remain before retrying. If Meridian is stopped or restarted while it is deleting, the project is already off the list and some of its files may still be on disk: check the folder, and delete what is left of it yourself.

### Choose where new projects go

**New Project** creates each project as a folder inside your projects folder, and **Clone from GitHub** starts there. Unless you change it, that is `Projects` in your home folder.

1. Open **Settings → Projects** and find **New projects folder** under the project list.
2. Type the full path of the folder you want, starting from the drive, and choose **Save**. The folder does not have to exist yet: it is made when the first project is created in it. A path that is not a full path is refused with the reason, and nothing changes.
3. To go back, choose **Use the default**.

Changing the folder moves nothing: projects you already have stay where they are, and only projects created afterwards go to the new folder. If you used an earlier version of Meridian, your projects folder is still `C:\Projects`, where that version always created them.

### Set project defaults

In **Settings → Projects**, select a project to see which values it inherits. Choose a task model and effort for new work and a separate pair for new Project Chat tabs. You can also set review lane and instructions, automation, base branch, verification and preview commands, and terminal shell. Reset the project to inherit global settings again. A project has no account of its own: every project runs on the account you chose in **Settings → Accounts**.

In **Settings → Appearance**, try **Compact** for more conversation on screen or **Comfortable** for extra space. Preview a code and terminal font and choose an accent color.

## Plan in Project Chat

Select a project in **All**. Ask about the repository, paste a screenshot or describe the outcome you want. Project Chat works in the project's main folder. It is instructed to hand coding work to tasks, not confined to a read-only view. Only open trusted projects: the coding tools can run commands. Whether a tool asks you first is [your setting](#permissions-and-api-keys), per tool; when it asks, the question appears above the message box with the tool's own answers (such as **Allow once** and **Deny**), and the row in the sidebar reads **Needs approval**.

Use **New project chat tab** for a separate discussion in the same project. Look for unread or attention indicators when you return. **Clear chat** (the eraser button in the chat's header, shown as **Clear** on a phone) starts the current chat over when a long conversation has filled the assistant's memory. It asks first and says what stays and what goes: the conversation is kept at the top of the chat as **Earlier session** with the time it ended (click it to read it, and click again to fold it away), your tasks and the project's files are not touched, and the assistant starts fresh, without remembering the chat, and reads the project's guide and work list again. The same action is in three other places: **Clear chat…** at the end of the chat's right-click menu, **Clear chat** in the context ring's detail, and the amber line described next. While a reply is running it cannot be used, and each of those places says so: the header button reads **Clear chat · after this reply**. When a Project Chat passes 75% of its context window, one amber line appears above the message box, for example "This chat is 78% full. Clear it to start fresh; the conversation is kept.", with **Clear chat** and a dismiss button. Dismissed, it stays away until the chat is cleared, except that it returns once at 90%. It never shows while a reply is running, and nothing is ever cleared for you. Tasks have no Clear chat, because a task's reviews read its conversation: to give a task a fresh session, change its model. Use another tab instead if you want two conversations side by side. Closing an extra tab removes that conversation after confirmation.

## Choose a model and reasoning effort

The button beside the message box shows the model and effort for the next turn. Open it and click a model name to switch. To change both at once, point to a row and click a level on that row. On touchscreens the levels appear under the name. The **Effort** buttons at the bottom change only the checked model. Each choice closes the picker immediately.

- Type part of a model or provider name to search. Star a model to pin it in this browser. Favorites appear first in search results.
- Use ↑ and ↓ to move through rows, ← and → to move through effort levels, and Enter to choose. Enter in a nonempty search picks the first result. Escape closes the picker.
- A compatible choice carries over. Otherwise Meridian requests **Medium** when available. **Default** leaves the level to the provider. The picker explains when there is no adjustment. **900K** and **1M** identify context windows.
- Project Chat, tasks, drafts and Quick Task use the same controls. A saved draft keeps its choice when started. If a Quick Task draft’s saved model is no longer available, Start uses the project’s default task model unless you pick another model. Changing a task's effort leaves terminal defaults and review settings alone.

## Start or save a task

1. Choose **New task** or the plus beside a project. Check **Project**. Describe what to change, what not to change and how to verify the result.
2. Check the inherited model and effort or [choose another](#choose-a-model-and-reasoning-effort). The host needs the corresponding tool and an account that can use it.
3. Choose **Start task** or press Enter. Meridian makes a separate working copy and branch. The first message can appear before setup finishes. Wait for the task's response or error rather than starting a duplicate.
4. At the end of a turn Meridian tries to commit changes in that copy. Check **Details** for commits and any files left uncommitted. Work in another task is not automatically included. Two branches can still conflict when merged.
5. If the project's own commit check refuses that commit, the task's row turns red and reads **Commit blocked**, and the changes stay in the copy, off the branch. See "Inspect a task" for what to do.

Double-click a task row to rename it. A supplied title is kept; a task started without one can be named from its conversation. Each project accepts up to 64 open tasks, including drafts. Finished tasks and project chats do not consume that allowance.

### Quick Task

Use **Quick Task** above **Project Chats** to start work without switching tabs. Check **To** before sending. The project you choose stays selected even when you read another conversation. Pinned projects appear first in sidebar order, followed by the remaining projects in their usual order.

- Type a prompt and select a model and effort. Changing **To** moves your prompt and files together. If the destination already has unsent work, use its sidebar lightning button to reopen that work separately.
- Select the **Quick Task** heading to collapse or expand it. It starts expanded and remembers your choice separately from **Project Chats**. On a short window, scroll the left pane to reach the list below.
- **Pop out Quick Task** moves the current composer over the tab. Drag its header to reposition it. **Dock Quick Task** returns it to the sidebar with the same project, prompt, files, model and effort.
- **Ctrl+Q** opens the floating composer for the active project. A project row’s lightning button opens it for that project. If you were writing for another project, its text and files stay with it. Look for **(unsent)** in the list. Unsent work lasts until you reload the page.
- Paste a screenshot, drop files onto the composer, or choose **Attach files**. You can include up to six files totaling 4 MiB. Images can be PNG, JPEG, GIF or WebP. Select a thumbnail to enlarge it or use **×** to remove one item. You can send files alone. Pasting text still inserts text.
- **Start** (Enter), called **Go** in the floating composer, creates one task in its own working copy. Open its row to see your original request, attachments and any additional context.
- **Save Draft** (Shift+Enter), called **Save as Draft** in the floating composer, saves the request and files immediately. A suggested title can replace the initial preview. You can edit the draft and give it your own title. **Start task** refreshes the analysis if the inputs changed. Only starting creates a working copy.
- Press **Ctrl+Enter** or **Alt+Enter** for a new line. **Escape** folds the dock or dismisses the floating composer. Clicking outside the floating composer also dismisses it.

After a successful start or save, Quick Task keeps the selected project, clears the prompt and files, and restores the project’s default task model and effort. If a request fails, your prompt, files and model choices stay available for editing and retry.

Quick Task uses relevant decisions across Project Chat tabs, earlier task results and current project files. Every provider (Claude, Codex, Antigravity, Grok, OpenCode and Muse) generates a title and a brief describing the problem, expected result, proposed fix, uncertainties and verification steps in an isolated planning step before starting the task. This also works for older drafts. You can refer to the last task in a follow-up. Ctrl+Q works in the Tasks view outside terminals.

Planning uses screenshots and UTF-8 text files. Claude also accepts PDF documents. If the planner cannot decode a binary file, include a description or screenshot. The worker still gets the original file. If planning fails, retry **Start** or **Go**. The worker waits for a valid plan.

### Drafts and dependent steps

Use **Save as draft** to keep the request, model and effort without starting the task or creating a branch. Quick Task and New task both save attachments with the draft. Files survive a reload and go to the tool with the first message. Check filenames in the draft editor and use **×** to remove any you no longer want. Select the draft to edit **Title**, **Prompt**, model and effort. Wait for the save before leaving. Choose **Start task** or press Ctrl+Enter (Command+Enter on Mac) in the draft prompt. The pencil on a sidebar draft **starts** it without opening the editor; select the row itself to edit. **Delete draft** discards it.

For related work use titles like `Reports 1/3: Add data` and `Reports 2/3: Build chart`. Select a step chip to find siblings, including hidden steps. Numbers group tasks; they do not create dependencies. Ask Project Chat to record which tasks must merge first. A numbered draft can also start its prompt with a complete requirement such as `Wait for step 1 to merge.`

The sidebar and draft editor show which steps still need to merge. Marking a step done does not prove it merged. Check ambiguous or manual conditions yourself. The dimmed pencil still works. Choose **Start anyway** to proceed early, or **Cancel** to keep the draft. When Meridian confirms all required merges and no checks remain, both views show **Ready to start**. You still decide when to start.

### Grouped Plan Runs

When multi-step work belongs on one shared branch and one final pull request, Project Chat can create a **Grouped Plan Run** instead of separate draft rows.

- In the sidebar, a Grouped Plan Run appears as **one row** with a step pill (`2/4`; while parallel steps run it shows a small spinner, how many steps are running, then done/total, as in `4 · 0/7`; steps that are running show the same spinner in the step list). Click its chevron to expand or collapse the ordered step list inline. Independent steps marked with `dependsOn` automatically run concurrently in isolated sub-worktrees and merge back into the shared plan branch.
- Inside the task, the **Plan progress track** above the conversation shows every step's status and gives you **Start plan**, **Pause after step** (finishes the active step cleanly, then stops), **Resume**, **Retry step**, **Mark done**, and **Skip step**.
- **Click any step** — in the sidebar's step list or in the progress track — to open that step on its own in the task pane. You see its number, title and status, what it depends on, its commit once it is done, the full error if it failed, the step brief, and everything the step said and did. A running step streams live, including each step of a parallel wave; a finished or failed step shows its saved output. The open step is highlighted in both lists, and in the sidebar the highlight sits on the step while a step is open and on the plan's own row while the plan is. To return to the plan's conversation, click the plan's own row in the sidebar, **Back to plan** at the top of the step, or the open step a second time in the progress track. In the sidebar's step list a second click keeps the step open.
- **Retry** appears beside a step only when that step **failed**. To run a finished step again, open it and choose **Re-run step**. Either one runs the step again on the plan's branch and replaces that step's saved output with the new attempt.
- When a step **fails**, settle it one of three ways: **Retry step** runs it again, **Skip step** leaves it out, and **Mark done** counts it as finished when you completed its work yourself in the task's chat (nothing is run again). Once no step is failed or waiting, the plan is complete and the sidebar's red **Plan step failed** clears.
- A step can also end **Blocked**. Each step's session is told to say so, with a one-line reason, when it could not complete the step (for example, it needs something that has not happened yet). The plan stops there, the step reads **Blocked** with the reason in the progress track and in the step's own view, the step count does not include it, and the task's row moves to **Needs you** as **Plan step blocked**. Settle it the same three ways as a failed step. Anything the step did commit stays on the branch; in a parallel wave the other steps still finish, and steps that depend on the blocked one do not start. A step that needed no changes is done, not blocked.
- A step that needs the plan's own branch to be merged first, such as a release or a deploy, cannot be part of that plan: the plan's pull request merges only after its last step. Ask Project Chat for it as a separate draft task that waits for the plan.
- When a plan has stopped short (a step failed or is blocked, or the plan is paused or stopped with steps left), **Details** shows a **Plan incomplete** warning in the Pull Request and Review cards. Pull Request opens to show the step and its error. In either card, choose **Retry step**, **Mark done** or **Skip step** for a failed step, **Resume** or **Skip step** for a paused plan, or **Start plan** for an unstarted plan. Merge stays secondary until the plan finishes. There is no warning while the plan is still running normally. In every case, **Open PR**, **Ship & Merge**, **Merge PR**, **Run Review** and **Re-review** still work, but each asks first and lists the steps the branch is missing. A merge you ask for in the chat is not checked this way.
- You can steer in the chat at any time while paused or after a failure, then resume. Once all steps finish, preview, review, and **Ship & Merge** run once for the whole branch.

### Find work across projects

Use **Filter projects or tasks** with **All**, **Active**, **Needs you**, **Draft** or **Idle**. Active includes work, review and merge in progress. Needs you can mean an approval, unread reply, a change ready for a decision or a PR to inspect. Return to **All** for project conversations and finished work.

Read the icon, status line and chips together. **Green** means ready to finish. **Amber** means you have a decision or next step. **Red** means blocked or failed. **Blue or violet** means work is in progress. **Grey** means resting, waiting or finished.

**Approved · 2 warnings** is amber. In Review, read the warnings and choose **Ship & Merge** (or **Merge PR**) or **Send warnings to task**. Sending puts the warnings in your message draft. They stay open until you send the message. New commits can require another review. A green PR number means the current work is approved and the PR was confirmed mergeable.

When a task moves into **Needs you**, Meridian plays one short, quiet ding, whichever project it is in and even when the Meridian tab is in the background. Several tasks arriving together share one ding. There is no ding for tasks already waiting when you open or reload the page, and none while the **Terminals** screen is showing. Browsers allow sound only after you have clicked or typed on the page, so after opening or reloading Meridian, click anywhere once; until then it stays silent. Each open Meridian tab plays its own ding. Turn it off under **Settings → Appearance → Sound**; **Play** there lets you hear it.

Under **View options**, group by **Project**, **Status**, **Date** or **None** and order by **Recent**, **Status**, **Project**, **Title** or **Created**. **Reset to defaults** restores the starting view. Recent follows turn starts and finishes, not every line of output. Done and Merged show the latest finishes first. Expand a folded project to see individual rows.

### Right-click menus

Right-clicking in Meridian opens a menu in Meridian's own style. Everything in it can also be done with a button or a key; the menu is a shorter way there. Move through it with the arrow keys, choose with Enter, and close it with Escape or by clicking elsewhere.

| Where you right-click | What the menu offers |
| --- | --- |
| A project in the sidebar | **Quick Task**, **New task**, **Open Project Chat**, **Open Terminals**, **Pin to top** or **Unpin**, **Move up**, **Move down**, **Copy folder path**, **Project settings…** and **Remove from Meridian…**. The project's actions button opens the same menu. |
| A task in the sidebar | **Rename**, **Preview** (when the project has a preview command saved), **Copy branch name**, **Mark done** or **Reopen**, and **Close task**. |
| A draft in the sidebar | **Start draft**, **Edit** and **Discard draft**. |
| A conversation (Project Chat or a task) | **Copy selection** when text is highlighted, **Copy link address** on a link, **Copy code block** on a code block (the code only, without the language label), **Copy tool output** on an expanded tool call, **Copy message** on a message, then **Quick Task** and **Show Details panel** or **Hide Details panel**. In Project Chat, **Clear chat…** comes last; while a reply is running it is greyed and reads **after this reply**. |
| Elsewhere in the Tasks view, including the Details panel | **Copy selection** and **Copy link address** when they apply, **Quick Task** and the Details panel item. |
| The title bar | **Open Terminals** or **Show Tasks & Chat**, and **Open Settings** or **Close Settings**. |
| Settings, dialogs and other areas | **Copy selection** and **Copy link address** when they apply. Where there is nothing to offer, no menu opens. |

- **Quick Task** in a project menu targets that project. In a conversation menu it targets the active project, just like **Ctrl+Q**.
- An item that cannot be used right now is greyed out or left out, for example **Close task** while the task is working.
- In a box you type in (the message box, a rename box, search, filter and settings fields) the browser's own menu opens, so paste, spellcheck and undo work as usual.
- In a terminal, right-click still copies a selection or pastes, and a terminal tab keeps its own menu.
- Hold **Shift** while right-clicking to get the browser's own menu anywhere, for example to inspect the page or save an image.

## Send, interrupt and recover

- **Enter** sends; **Shift+Enter** adds a line. Use **Attach files**, paste images or drop files into the composer. The limit is six files and 4 MB total. Inspect an image preview or remove a file before sending.
- Pictures in a conversation are loaded once and then kept by your browser, so opening the chat again does not download them again. A picture that is still loading shows an empty box. If it cannot be loaded the box says **Couldn’t load image**: select it to try again. Closing a task deletes its conversation and its pictures from Meridian, but a browser that already showed a picture may keep its own copy until you clear that browser's cached files; this matters on a shared or borrowed device.
- Send plain text during a turn to steer it when supported. If the tool says **Not delivered**, send the correction again when idle. Wait for the turn to finish to send files or review findings. A pending attachment is not a delivery receipt.
- **Stop** or Escape in the message box interrupts the turn. This is not an undo: files or commands may already have changed something. If an approval appears, read the requested action before deciding.
- Each tool call is one line: a tick, a cross (failed), a spinner (running) or a warning triangle (interrupted), the tool, what it was called on, and how long it took. Click a line to see that call's command, output or diff. A run of more than ten calls scrolls inside its own short list. Copy a message, code block or tool output with its copy control, or right-click it. Select an image to enlarge it; Escape closes it. Scroll up to read without chasing new text, then use **Jump to latest message**.
- Change the model between turns. A different provider or account may start a fresh tool session with previous conversation context handed over. The visible transcript is not a promise that the new model remembers every step. If the saved model is unavailable, choose an available one.
- A saved chat or task opens on its conversation at once, even while its tool is still starting in the background; a message you send in that moment is delivered as soon as the tool is up. If the tool cannot start, a red line above the message box says why (for example that it is not signed in) with **Reconnect**; the conversation stays readable, and sending a message also tries again.
- Let **Reconnecting…** settle. **Reconnect** reopens the connection and can retire a failed tool session. It does not replay your last request. Check the last message, branch and outstanding work before retrying. **Resume** on an interrupted conversation asks the model to continue.
- **After a Meridian restart, tasks pick up on their own.** A task that was mid-reply, or a plan that was mid-step, when Meridian restarted shows **Resuming task automatically after Bridge restart** (or **Resuming plan…**) and carries on; a plan runs its interrupted step again. This happens once per interruption: if the same work is cut off a second time, it waits for you to click **Resume**. Project Chat conversations, a plan you paused, and a task that was opening or merging its pull request are never restarted for you; check those and continue them yourself. If a provider reports a sign-in or usage problem, resolve it first.

## Inspect a task

Open **Details** and expand the sections you need. The section that holds the recommended button (**Pull Request** for Ship & Merge, Merge PR, Resolve conflicts and a commit that needs your OK; **Review** for Run Review, Re-review and Send findings) is always shown open, even if you folded it on an earlier task; your own fold is remembered and applies again when the recommendation moves elsewhere. Fold it by hand and it stays folded until the recommendation changes. **Refresh details** rechecks the current task and project. Drag a divider to resize a panel or the space between sections. Double-click a divider to reset it. With a divider focused, use the corresponding arrows, Home or End; Enter or Space resets the size.

- **Subagents** shows detected delegated work, not every process running on the computer. Check the parent reply for the final result.
- **Pull Request** shows the task's branch, copy, commits and changes. Copy the path when you need to open the exact working copy. Expand **Commits**, **Changed files** or **Uncommitted in copy** to inspect them. Lists longer than eight entries start folded; your choices are remembered separately for each task.
- **Commits blocked** (a red notice in **Pull Request**) means the commit Meridian makes at the end of a reply was refused, usually by one of the project's own commit checks, so the task's changes are in its copy but not on its branch. The notice says which check refused and how many files are waiting; expand **What the commit said** for the check's full output. While it shows, the commit list and **Review** read **Nothing committed: the last commit was refused (see Pull Request).** and there is nothing to review or ship. **Send to task** puts a ready message in the task's message box, after anything you have already typed; edit it if you like, then send it yourself. Any message you send the task while the notice shows also tells it about the refusal, so you can simply ask it what went wrong. The notice goes away by itself when a later commit goes through, or when the copy has no changes left. Meridian never bypasses the check and never messages the task for you.
- **OK to commit?** (an amber question in **Pull Request**, and **Needs your OK** on the task's row) means the task changed a script that runs on your computer when you commit or push: one of the project's Git hooks, a script a hook runs, or a package script a hook runs (`pnpm gate`, `npm test`). Nothing went wrong. Meridian commits with your rights, so it asks first, and nothing is committed, reviewed or opened as a pull request until you answer. Each line ends with a changed file, and before it is the check that runs it, step by step: `pre-push -> pnpm gate -> scripts/gate.mjs` says the pre-push hook runs `pnpm gate`, which runs that file. **See what changed** under a line shows the change itself. If you asked for it, choose **Allow and commit**; it allows the files exactly as they are, and if the task changes them again, it asks again. If you did not, **Ask the task to undo it** puts a message in the task's message box that asks it to put those files back; send it yourself. Meridian only asks when the tool was itself held back while it worked: set to **Ask me**, or running its commands in a sandbox. A tool on automatic approval can already run any command as you, so its commit goes straight through. A task that ran on **Ask me** keeps being asked about even if you switch the tool to automatic afterwards. A script that no hook runs, such as one you only run by hand, never stops a commit. Where Meridian cannot read which script a hook runs (the name comes from a variable or a pattern), it counts every script of that `package.json`, and the line says so.
- **Not brought into this task** (a line at the top of the conversation) names local files from `.seatinclude`, or shared folders, that the task did not get. Usually Git does not ignore them, and the first commit would have published them: add them to `.gitignore` on the base branch.
- **This task's copy is on …, not on its branch …** (a red notice in **Pull Request** and in **Review**, and **Copy off its branch** on the task's row) means something switched the task's copy to another branch, or left it on no branch at all (a detached HEAD). The commits listed are still the task branch's own, but a review, a pull request or another reply would run against the wrong place, so **Run Review**, **Open PR** and **Ship & Merge** are off until it is back. **Return to task branch** switches the copy back. Meridian never does this by itself. It refuses, and says why, if the copy has uncommitted changes or commits that are on no branch, so nothing is lost: commit or move them first.
- **Preview** (in **Pull Request**, on a task that has not merged) runs the project's web app from that task's copy so you can click through the change before shipping. The pill shows **Starting on port …**, then the address; click it to open the app in a new tab. **Stop preview** ends it. Closing or merging the task, or restarting Meridian, ends it too. If it fails, read the reason and expand **Output**. The address opens only in a browser on the computer that runs Meridian. A preview shows the web page only; an app that needs its own backend still needs it running.
- The project section shows the main folder and branch, outstanding changes and stray task folders. A clean task does not imply a clean main folder.
- A recommendation suggests a next step from the current review, commits and conflicts. It is advice, not an action. It may disappear while work runs or there is nothing to decide.
- A review's colour is how serious its open findings are: **red** for a blocker, **amber** for warnings, green when nothing is open. The Review badge, the task's row and the decision card all use it, and a blocker is named (**1 blocker**, **Blocker · decide**). When a review needs your decision, the card's first line is the latest round and its top finding; earlier rounds and the task's reply to them follow in smaller text. In the findings list each finding is tagged **new this round**, **still open** or **fixed** against the round before, with open blockers first. **Fixed** means the reviewer did not raise it again; it is not a separate check.

## Review a change

Once the task has a commit and is idle, open **Review** in Details. You can review locally before creating a GitHub pull request. A review does not run on every PR automatically.

**Visual proof** sits at the bottom of **Review** on a task that has screenshots. When a task changes the UI, its own session is asked to save one to three focused screenshots of what it changed (the dialog, the hover state, the narrow layout), and Meridian shows them once the turn ends; there is nothing to switch on and nothing to run. Click a screenshot to see it full size. **Older commit** means the task has committed since the screenshots were taken; ask the task for new ones if you want them. On a **Fast lane** task the screenshots stand in for a review: look them over, then ship, or run a review anyway. Screenshots are evidence for you to judge; they do not approve or block anything. A task with no screenshots shows no Visual proof section; ask it in the chat to take some.

1. Check **Reviewer model** and **Effort**. **Standard** covers ordinary changes. Use **Deep** for complex, risky or broad edits. A suggestion is not a requirement. For frontend changes, optionally enable **Verify live UI**, and choose **Headless** or **Visible**. This check starts the project and runs commands, so it needs a reviewer whose tool approves automatically (**Settings → Permissions**). A visible browser opens on the host. A requested check is not proof that it ran.
2. Choose **Run Review**. Watch live activity, or cancel if needed. The reviewer can only look: it reads files, searches, and sees the task's changes and history. It runs nothing, tests included, and says in its summary what somebody should run. Run the project's normal verification separately.
3. Read the verdict and findings in **Review**. Each finding shows its severity and problem, plus the location and suggested fix when available. Check the grouped changes and any test-integrity warnings. Expand **Minor nits** for small suggestions. Use **Review runs** to inspect an earlier round. **Copy findings** includes the round and commit for reference. Copying leaves the latest decision and the task draft alone.
4. Use **Ask reviewer** to challenge a finding or clarify the evidence. A follow-up clarifies the review but does not replace the stored verdict. Request a new review for a new verdict. The question and reviewer response also appear in the conversation, distinct from the coding tool's reply.
5. **Send findings to task** puts current blockers and warnings in the message box. An approval with advisory warnings offers **Send warnings to task**. Review it, add instructions and **send the message** to request fixes. Inserting it alone does not start work. Use the latest applicable round; an old or already sent round is not a fresh handoff.
6. Meridian rechecks saved reviews when they load. A repeated decision or a matching confirmation after a denied tool can restore the original verdict. Questions never change it. If you still see **No verdict**, read the reason and the reviewer’s reply. Choose **Re-review** to try again, even on the same commit. A **Comment** is the reviewer’s own response without approval.
7. If the task stops before it works on the findings you sent (its tool failed, hit a limit, or you stopped it), the task says so everywhere it shows a status: **Stopped · 1 blocker · send again** in the list, **Findings not worked on · 1 blocker open** in Details, in amber, with one sentence saying why. **Send findings again** puts the same findings back in the message box; send the message to hand them over once more. It is the same review round. If the task simply came to rest without a commit and Meridian cannot tell whether it read the findings, it says **No fix committed · re-review** instead.
8. **Merge PR** and **Ship & Merge** stay available while a blocker is open, but they are not highlighted, and pressing one asks first: the question names the blocker and **Go back** is the safe choice. **Ship anyway** on the decision card does not ask a second time.
9. After asking for fixes, check for a new commit or uncommitted changes before **Re-review**. **No new commits** means you may be checking the same work. When the second review still finds a problem the first one raised, **Send findings to task** is recommended once more, and the message tells the task that its last fix did not work and to look for a different cause. Findings still open after the third review bring up the decision card (**One more targeted fix**, **Switch model & fix**, **Ship anyway**, **Stop & rethink**): make the trade-off explicit there. The card appears earlier only when the task's reply disputes a finding, because another review does not settle a disagreement. For an eligible provider failure, **Retry with** offers another reviewer if available. A review that wrote nothing at all is such a failure: it reads **Review failed** and says that the review gave no answer and why, for example what the reviewer asked for and was refused.

Under **Settings → Review**, rank models on the **Reviewer model ladder**: drag a tile by its handle (the six dots) to its new place, with a mouse or a finger. The first tile is tried first, and the first available model reviews. From the keyboard, focus a handle, press **Space** to pick the tile up, **Arrow Up** or **Arrow Down** to move it, **Space** to drop it, or **Escape** to put it back. **Add model** and **Remove** change which models are ranked; with none ranked, Meridian picks from your available models in their default order.

The ranking, **Prefer different provider than author** and the live UI settings save as soon as you change them. The bar at the bottom of the section says **Saved**, or says why a change could not be saved and puts the setting back. **Custom review instructions** are the exception: after you type, the bar shows **Save** and **Discard**, and nothing applies until you choose **Save**. Closing Settings or opening another section with unsaved instructions asks first. A different provider is a preference, not a guarantee. The repository can supply additional review rules, in `.meridian/review-rules.md` on the branch the task goes into; a task's own change to them counts only after it has merged.

**Post to PR #…** publishes a completed review to the open GitHub pull request. Read it for sensitive information first. This is separate from asking the reviewer a question or sending feedback privately to the task.

## Let Meridian finish a task for you

You start every task. What happens after it has done its work can be automated, one step at a time, by four settings. All are **off** unless you turn them on, and with them off nothing here applies.

| Setting | What Meridian does when it is on |
| --- | --- |
| **Review automatically** | Starts a review when the task finishes a reply that committed work, and again after each fix. A Fast-lane task is reviewed too. |
| **Send findings automatically** | Sends a finished review's findings back to the task. **Blockers** sends when there is at least one blocker, and includes the warnings in the same message. **Blockers and warnings** also sends when only warnings are open, including on an approved review. Minor nits never send anything. |
| **Resolve conflicts automatically** | When the task's open pull request conflicts with its base, asks the task to resolve it, then reviews the resolution with a conflict check. |
| **Merge automatically** | Opens the task's pull request if it has none, waits for its checks, and merges it. Two holds, both on unless you turn them off, keep some merges for you: **Hold UI changes** (the task changed UI files) and **Hold Deep-lane tasks**. |

**Where to set them.**

- **For everything:** **Settings → Automation**. The four settings are listed in the order they happen to a task. Each saves the moment you change it. Turning **Send findings automatically** on offers **Blockers and warnings** first. The two holds appear under **Merge automatically** once it is on. If you turn Merge on while Review is off, the page says that nothing will merge without a review and offers to turn Review on.
- **For one project:** **Settings → Projects**, select the project, then **Automation**. Each control starts at **Use default**, which names what the default is; choose a value to override it for this project, and **Save changes**.
- **For one task:** the line at the top of the task's **Details**. **Change** opens the same controls for this task only, again with **Use default** first.

Automation runs reviews and task replies on your own accounts, and they count against those accounts' limits. Merging to a public repository publishes the change.

**Seeing what it is doing.** The line at the top of a task's Details says what is automatic for that task (`Automatic: review, send findings back`), or **Automation off**. While automation is acting or waiting it says which: **Reviewing automatically**, **Sending findings back**, **Resolving conflicts**, **Opening the pull request**, **Waiting for checks**, **Merging**. A task that is ready and kept for you reads **Ready to merge, held:** with the hold. In the task list, a small dot before a task's status words marks a task automation may act for; there is no banner.

**Pausing it.** **Pause** on that line stops automation for the one task, and **Resume automation** starts it again. Sending the task a message or pressing **Stop** pauses it too (`Paused: you sent the task a message`), because that is you taking the task over. Pressing one of the task's own buttons yourself (**Run Review**, **Send findings to task**, a pull request button) also resumes it. Every button stays available whether or not automation is on, and works as it always has.

**When it stops and asks.** Automation then pauses for the task, the line reads **Stopped:** with the reason beside **Resume automation**, and the task moves to **Needs you** with the same reason on its row.

| What happened | What you see |
| --- | --- |
| The third review still has an open finding, or the task disputes one | The decision card, as without automation. Automation does not pause; it waits for your choice. |
| A review failed twice, was cancelled, or ended without a verdict | Stopped, with which. Run a review yourself or resume. |
| The task ended its reply with a question, or you stopped it | Nothing is reviewed. Answer it; automation is paused because you sent a message. |
| A pull request check failed | Sent to the task to fix when **Send findings automatically** is on, for up to three failing commits in a row; otherwise stopped, naming the check. |
| A pull request check was cancelled or timed out | An automatic merge stops and names the check. If you are handling the merge, automation stays as it was. The task receives no message for that check. |
| Checks still running after 30 minutes, or unreadable | Stopped, saying so. |
| GitHub refused the merge | Stopped, with GitHub's reason. That commit is not tried again. |
| The pull request still conflicts after two automatic attempts | Stopped. Resolve it yourself or ask the task. |
| The account in use reached its limit, was refused for payment, or was signed out | The work moves to your next fallback account and carries on. Nothing stops. |
| No account is left | Stopped, naming each account, why it is unavailable and when it resets if known. |
| Uncommitted files, a copy off its branch, a refused commit, a failed or blocked plan step | Nothing automatic happens. The task already says what is wrong. |

**A good way to start.** Turn on **Review automatically** and **Send findings automatically** first, for one project, and watch a few tasks go through review and fixes on their own. When you trust that, add **Resolve conflicts automatically**. Turn on **Merge automatically** last, and leave both holds on until you have seen it merge the kind of change you are comfortable not looking at.

Meridian only ever presses the button the task's **Recommended** line names, so what happens automatically is what you would have been told to do next.

**When a pull request's checks fail.** With **Send findings automatically** on, Meridian sends the failed checks to the task, as **Send failed checks to task** would: the task fixes the cause, the new commit is reviewed, and the merge waits for its checks. It does this for up to three failing commits in a row. With the setting off, or when it cannot go on, the line reads **Stopped: Checks failed on pull request #…** with the names of the checks and what happened: the task made no new commit, it is waiting for your answer, the checks still fail after three commits, or an automatic merge is blocked only by checks the task cannot fix, such as a cancelled check. If you run them again and the ones that failed pass, automation carries on by itself: the next time Meridian reads the pull request (when you open the task, when anything else happens to it, or at the half-hourly look at open pull requests) the stop is lifted, a line in the conversation says so, and the task leaves **Needs you**. It then does what it would have done anyway, with the checks read again before any merge. A check that was skipped, or is still running, is not a pass. If you sent the task a message instead, automation is paused because you took the task over, and stays paused until you press **Resume automation**; a new commit is reviewed before it merges. Until the stop is lifted, the line under the reason says when the checks are running again or have passed.

**How it behaves.**

- **It says what it did.** Every automatic step adds a line to the task's conversation, such as `Automation: started a review of 4be1c07 (“Review automatically” is on for this project).`
- **It waits for finished work.** A reply that ends by asking you something, or by saying it could not do the work, is not reviewed. A reply you stopped, or one that failed, is not reviewed either.
- **It stops where you would be asked to decide.** The decision card after the third review, a finding the task disputes, uncommitted files, a copy off its branch and a refused commit are all left to you.
- **Warnings do not go round for ever.** With **Blockers and warnings**, warnings are sent back after the first and second review. After the third, an approval with warnings stands as approved.
- **A failed review is never a pass.** It is run again once, on your next ranked reviewer model when there is one. If that fails too, automation pauses for the task and says why.
- **Conflicts get two attempts.** If the pull request still conflicts after two automatic attempts, automation pauses for the task. If GitHub later reports the pull request free of conflicts (the base moved, or you resolved it yourself), automation carries on by itself, as it does after failed checks pass; it does not get more attempts.
- **Other stops wait for you.** A review that failed twice, checks that never finished, a merge GitHub refused and a pause of your own are never lifted for you: press **Resume automation** when you have looked.
- **An account running out does not pause it.** The work moves to your next fallback account and carries on. Automation pauses only when no account is left, and the line names each account and why. Meridian does not change the model for you beyond the reviewer ranking you set.
- **Sending a message or pressing Stop pauses it.** That is you taking the task over. Automation for that task stays paused, and says so, until you resume it or press one of the task's own buttons yourself (**Run Review**, **Send findings to task**, a pull request button).
- **Nothing happens twice.** A review, a send-back, a conflict attempt and a merge are each done once for a given commit or review, however many windows are open and whether or not Meridian restarted in between.

**What an automatic merge needs.** All of it, checked again at the last moment before the merge:

- A finished review that **approved the exact commit** being merged, with no blocker open. A Fast-lane task that nobody reviewed is not merged; turn **Review automatically** on if you want those reviewed and merged. An approval still counts after the base was merged in without a conflict, and after a conflict check approved a resolved conflict.
- **Warnings** follow your send-back setting. With **Blockers**, an approval with advisory warnings merges. With **Blockers and warnings**, the warnings are sent back first, and an approval with warnings merges only after the third review.
- Every plan step is done or skipped, the task's copy is on its branch, and nothing is uncommitted.
- **The pull request's checks have all finished and none failed.** Meridian waits for them. If one fails, it never merges: with **Send findings automatically** on the failure goes to the task to fix, and otherwise, or when a check was cancelled or timed out, automation pauses for the task and names the check. If the checks are still running after 30 minutes, or cannot be read, it pauses and says so. A pull request with no checks at all is merged, and the line in the conversation says there were none. A merge you start yourself with **Merge PR** does not wait for checks, as before.
- Neither hold applies. A held task stops at ready to merge, with one line saying which hold kept it.

**What it never does.** It does not use an admin merge, skip a hook or a branch protection rule, or force-push. If GitHub refuses the merge, that is final for that commit: automation pauses for the task with GitHub's reason. It merges one task of a project at a time, and looks at the project's other tasks again after each merge, so a task that now conflicts is resolved and re-checked before it can merge. It does not start a draft that was waiting for the merged task (the draft turns **Ready to start**, and starting it is yours), and it does not tag or publish a release.

With **Review automatically** on and **Merge automatically** off, a task that could have been merged gets one line: `Ready to merge. Automatic merge is off.`

## Publish, merge or close

In **Pull Request**, review the branch and uncommitted files first. Check the status of the latest commit, not just an earlier approval.

- **Open PR** pushes the branch and opens a GitHub pull request without merging. **View PR** opens it on GitHub. Use this route when you need discussion, checks or approvals before landing.
- **Ship & Merge** attempts to publish and squash-merge in one operation. **Merge PR** acts on an existing request. If another merge is in progress, a queue action may be offered. Queued does not mean merged. A running-review warning can be overridden; doing so skips waiting for the result, not repository protections.
- **Recommended: Send failed checks to task** appears in place of the merge when GitHub reports that a check failed on the task's current commit. The task receives the pull request, the commit, the names of the failed checks and their run numbers; it reads the logs itself, fixes the cause and commits, and the fix is reviewed like any other change before it merges. The task is told not to weaken or skip a check. The button is refused, with the reason, if the checks have changed since the screen read them or the task is busy, and it can be used once per commit.
- **View failed checks** sits beside it and opens the checks on GitHub. It is the recommended step by itself when no failed check is one a task can fix, or when the checks were already sent for this commit and the task made no new one. **Merge PR** is still there if you decide to merge anyway; GitHub may refuse when the repository requires those checks. Checks that are still running, or that Meridian could not read, are not shown as failed or as passed.
- If the branch is behind, Meridian attempts to bring in base changes. On a conflict, inspect the paths and choose **Resolve conflicts** where offered, or ask the task to resolve them. While it works the panel shows what the task is doing and the files still in conflict. It says the conflicts are resolved only once the merge is confirmed in the task’s copy, then shows the commit and push as they happen; a failed attempt brings the conflict notice back so you can retry. Verify the new changes and checks before merging.
- **Review out of date** with **The task changed while this review ran, so it covers …, not the latest work** means the review finished, but the task was working again before it ended, for example because you sent it a message. The review is kept: open it to read what it found. It is a review of the older commit, so it does not count as an approval of the new work, its findings are not sent to the task, and automation does not merge on it. Choose **Re-review**. When you send a message to a task whose review is running, the chat says so first: **A review is running. It will cover the work before this message.**
- **The files changed while the review ran** is the same, when the files in the task's folder were changed by something Meridian did not start, such as an editor or a script. Meridian does not know what changed them and does not say the reviewer did.
- **The task has uncommitted changes (…). This review covers only …** is a note, not a problem with the review: those files were already uncommitted when the review started, so they were not part of it.
- **Claude is working. You can review or ship when it finishes.** (with the name of the task's tool) is shown beside the review and pull request buttons while they are off because the task is in the middle of a reply. The buttons come back by themselves when the reply ends.
- **The review no longer covers this task** means that nothing new was committed, but the review was compared with something other than what the task merges into now: usually because the pull request was pointed at another branch. Review it again before you merge. For the same reason **Merge PR** stops once, naming both branches, when the pull request has been pointed at another branch since Meridian last saw it.
- After a resolved conflict an approved review is out of date, because nobody has looked at how the two sides were put together. **Re-review** then runs a **Conflict check**: the reviewer is shown only what was decided in the merge, with each side's change to the conflicted files, and asked whether either side's change was lost, duplicated or combined wrongly. It is quicker than a full review, it is labelled **Conflict check** in **Review** and in **Review runs**, and it does not count as one of the three review rounds. If it approves, the task is approved again for that commit. If it finds a blocker, send it to the task as usual. A merge that brought in the base without a conflict needs no review: the approval stays. If the task also committed other changes, or the earlier review had not approved, you get a normal review.
- **A pull request made outside Meridian.** If you, a script or another session pushed the task's branch and opened or merged its pull request with `gh` or on GitHub, Meridian finds it by the branch name when you open or refresh the task, and before **Run Review**, **Open PR** and **Ship & Merge**. An open pull request becomes the task's own and shows as **PR #…**. A merged one finishes the task: it reads **Merged** with the pull request's number, and its copy and branch are cleaned up as after a merge made here. If the branch has commits that were not in the merged pull request, the task stays open, nothing is cleaned up, and **Pull Request** lists those commits so you can ship them in a new pull request or drop them. Meridian's background sweep makes the same check for tasks you do not have open. It needs GitHub's `gh` command signed in; without it nothing changes.
- After merge, check the PR, local main folder and cleanup separately. A dirty checkout may not advance. When the project is Meridian itself, its folder is not advanced at all: the change is offered as **Update available** (see [Update Meridian itself](#update-meridian-itself)). If **Files retained for review** or an uncommitted-file warning appears, open Details to see the exact file paths and task copy location. Save anything you need (for example a `.impeccable/config.json` with deliberate suppressions) into your project or remove confirmed leftovers in the task copy; cleanup retries automatically every 30 minutes (or right away via **Sweep now**). Beyond built-in build caches and recognized tool caches, a repository can list extra ignored files or folders for post-merge cleanup only under `cleanup_extra_paths` in `meridian.yaml` (such as `out`, `.venv` or `debug.log`), kept separate from idle-pruning `prune_extra_dirs` so environments are not removed mid-task. **Worktree cleanup failed** shows the underlying error and signals an operational problem, not a rejected merge. The merged conversation and previous reviews remain readable.
- **Mark done** moves a row out of the active list; **Mark not done** brings it back. **Clear all merged** checks off merged tasks; it does not delete the conversations. Use **All** and expand **Done** to find them.
- **Close task** is destructive. It can discard the conversation, branch, remote branch and working copy. Inspect warnings about unique commits, ignored files or running processes. Keep anything you need outside the copy first. If the task has already landed, removing its row still deletes the conversation. Do not use Close merely to hide a row.

## Work in a terminal

Choose **Terminals** and select a project, or choose **Open Terminals** from the project's menu in Tasks. Pick **+ New terminal**. A terminal always belongs to a project: with no project open the screen says **No project open**, and **+ New terminal** appears once you choose a project in the list or add your first one.

1. In **Where**, select the project folder or an open task. To reproduce a task's result, choose its copy, not the project's main folder. Drafts and finished tasks aren't working folders in this picker.
2. In **Run**, select **Shell** for a prompt or choose Claude Code, Codex, OpenCode, Grok, Antigravity or Muse. Pick a model when available. Only the newest version of each model is listed. A new Claude terminal starts on Opus at medium effort unless your saved default says otherwise. Muse uses its subscription selection.
3. For Claude Code and Codex, check the account. **Fast** appears for Codex, is remembered, and can use more of your plan. Check the provider's terms before enabling it.
4. Select **Open terminal**. Answer any folder trust prompt in the tile only if you trust the folder. The terminal does not create a branch. Multiple terminals in the same folder can edit the same files.

Switch projects in the rail. Expand a project to find its terminals and select a recent Claude conversation to resume it where available. **Close project — keeps its files** closes the workspace and its terminals while keeping the project registered; the screen then shows the project you opened before it, or **No project open** when that was the last. **Delete repo from disk…** also erases the repository and linked Git worktrees after confirmation. The buttons at the foot of the rail open a desktop app on the host (Antigravity, Claude, Codex, Cursor or Grok). Only the apps installed on that computer get a button, and with none installed there is no row. If an app does not open, the reason appears under the buttons. Choose **Arrange grid** to fit tiles side by side. They wrap when space is tight. A read-only attachment lets you watch an existing terminal. **Take over** changes who controls it. Check that no one else is typing first.

### Find and copy terminal output

- With the tile focused, press Ctrl+Shift+F (Command+Shift+F on Mac). Enter advances, Shift+Enter goes back, **Match case** narrows matches and Escape closes search. **Export** saves the available scrollback as text, not a full activity history. Check it for private data before sharing.
- Select text and use Ctrl+C to copy. With no selection, Ctrl+C can interrupt the running command. Right-click copies a selection or attempts paste without one. Ctrl+V pastes text. When a paste has several lines and the program would run each one at once, Meridian shows them and asks first. Image paste depends on browser clipboard access and tool support.
- **Restart** replaces the process, retaining the launch choices, not the shell's in-memory state. A disconnected tile may offer **Retry** or **Respawn**. Check whether the original process is still running before starting another. **Close** ends the terminal, not the task. If a close fails, check the error instead of assuming the process stopped.

### Restart or return after a disconnect

Use the title-bar **↻** to restart a terminal or **✕** to close it. After a browser reload, Meridian looks for live terminals belonging to the workspace. A task folder can be associated with its project in one browser but not another. After a PC restart, use **+ New terminal** to open the ones you need again. Your tasks and chat history remain available.

## See how full the context window is

The small ring beside the model button shows how much of the model's context window this conversation is using. It is on Project Chat and on every task.

- **Reading the ring.** It fills clockwise as the conversation grows. Green is under half, amber is from 50% and red is from 80%. An empty grey ring means the figure is not known yet, not that the window is empty.
- **The detail.** Point at the ring, or move to it with Tab, to see the percent, the tokens in context out of the window, what is left, and which model's window it is. Click it (or press Enter) to keep the detail open; Escape, a click elsewhere or a second click closes it. On a touchscreen, tap the ring. Hold the pointer over a shortened figure such as **76.8k** for the exact number.
- **What to do when it is full.** In Project Chat the detail has a **Clear chat** button beside the percent, the same action as the header's button, with the same question first. In a task the detail says instead: "A task keeps one conversation. For a fresh session, change its model."
- **What counts.** For Claude, Codex and Grok the figure is everything sent in the latest model request: new input plus what was read from and written to the cache. The reply and earlier requests are not added on top, so it is the size of the conversation as the model sees it, not what the turn cost. Antigravity, OpenCode and Muse report one figure of their own, and the detail says **Counted by** that tool.
- **When it updates.** After each model request, so it can move several times during one reply, and it is kept when you reload the page or Meridian restarts. Clearing a chat, or a switch to another tool or account, starts a fresh session and empties the ring until its first reply.
- **`~` before the percent.** Claude names a model's window only when a reply ends. During a session's first reply Meridian uses the window Claude last reported for that model and marks the percent with `~` until the reply ends.
- **Not known.** If a tool has reported nothing yet, the detail says the figure appears after its next reply. If a tool reports tokens and no window size, the detail gives the tokens and the ring stays empty. Meridian never fills in a number the tool did not report.
- **Not your account's limit.** The ring is one conversation's context window. Your account's allowance is the **Quota** panel in Terminals (below).

## Permissions and API keys

Open **Settings → Permissions**. Every change saves the moment you make it; the line at the bottom says **Saved**, or says what was refused and puts the control back.

**Approval prompts.** Each tool has its own choice:

- **Ask me** makes the tool ask before every command, every file edit and any access outside the project, whatever its own settings or the project's files say. Nothing happens until you answer. In a chat or task the question appears above the message box with the tool's own answers (such as **Allow once** and **Deny**), and the task's row reads **Needs approval**. It shows the whole request: the full command, the address, or every file and field; scroll through a long one before you answer. In a terminal the tool's own screen asks, by its own rules. This is how a new installation starts.
- **Approve automatically** answers yes for you and, where the tool has one, starts it in its no-prompt mode. The tool then runs commands and edits files on this computer without asking. Choose it only for projects you trust.

What a choice reaches is written under each tool: chats, tasks and terminals for all but Claude Code, whose terminals use the permission mode Claude Code starts in. To keep a project's files from answering for you, **Ask me** leaves some of a project's own tool settings out (for Claude Code its settings, hooks, servers, skills and helpers, though not its written instructions or what it forbids; Codex's `.codex` folder, OpenCode's settings and plugins), and Grok, Antigravity and Muse run with settings of Meridian's instead of yours. A command you once told Codex to always allow still runs. A change applies to the next request in a chat or task, and to terminals and chat sessions started afterwards; one that is already running keeps the mode it was started in until you restart it. A step of a Grouped Plan Run that runs in parallel with others has no conversation to ask in, so with **Ask me** its requests are declined and the step's log says so: switch that tool to automatic approval, or run the step on its own. A review is not affected by this setting: it can only look. Its live UI check runs commands, so it needs a reviewer whose tool approves automatically.

**API keys and tokens.** With **Pass my API keys and tokens to the tools** off, Meridian removes environment variables that look like a key or token before it starts a tool, so each tool uses the sign-in you gave it. The [README](README.md#what-meridian-decides-when-it-starts-a-tool) lists what is removed. Two things follow: a tool you pay for by API key says it is not signed in, and a command that needs a token variable (`GITHUB_TOKEN`, for example) fails inside Meridian although it works in your own terminal. Switch it on to pass them through. A tool that finds a key may use it in place of its sign-in, and the provider then bills that key. It applies to tools started after the change. A plain shell terminal always has your full environment.

**Browsers and phones.** **Show code** gives the one-time code a new browser asks for. See [Sign a browser in](#sign-a-browser-in).

If you updated from an earlier version, your settings start as that version behaved: automatic approval for every tool. A setting that concerns terminals takes full effect once the Runtime has been updated as well (see [Update Meridian itself](#update-meridian-itself)); until then terminals behave as the earlier version did.

## Accounts, models and usage

Open **Settings → Accounts** to manage sign-ins. Changes save immediately.

- **Multiple logins per provider.** Under Claude or Codex, choose **Add account**, name it, then choose **Sign in**. Use **Verify** to check an existing sign-in. An account you sign in with its CLI outside Meridian can take up to a minute to show as signed in; **Verify** checks it at once. With automatic fallback on, Meridian rechecks a failed primary sign-in before starting work. It waits up to two seconds for that check, then uses an available fallback. Later turns can use the fallback without waiting again while the same check runs. The pencil renames an account. The trash button removes it from Meridian and leaves its files on the host. Choose another primary before removing the current one. If a terminal profile uses the account, change or clear its account selection before trying again.
- **Automatic rollover.** Each provider shows which account is in use now—and if it rolled over from your primary, why in plain words (such as **Personal: payment refused. Using Work.**)—along with the rollover order and a warning when no fallback is chosen or none is available. Choose **Make primary** for your preferred login: your previous primary stays as the first fallback (skipped while unavailable until it recovers) and Meridian confirms that every project uses the new primary from the next message. Choose **Use as fallback** on other verified logins and use the arrows to set their order. **Manual only** keeps an account out of automatic selection, always. A specific terminal choice overrides this order, and a running terminal keeps its account.
- **When an account cannot serve a request.** If the account in use reaches its usage limit, has its subscription or payment refused, or is signed out, Meridian moves to the next available fallback by itself and the same piece of work carries on: a chat reply, a task, a plan step, a review. You do not resend anything or press Retry, your message appears once, and one line in the conversation says which account stopped, why, and which took over. Work already done is kept. Each account shows its real state—**Ready**, **Limit reached** (with its reset time when the provider gave one), **Payment refused**, or **Signed out**—and is left alone until that time, or about an hour (six for a refused payment) when none was given. It is tried again sooner when you press **Verify** or choose it as primary again. When your primary is available again, later messages go back to it; a reply that is running is never moved back. If no account is left, the work stops once with one message naming each account and why.
- **Single-login providers.** Check whether OpenCode, Grok, Antigravity or Muse is installed and has saved credentials. Expand the sign-in steps, run the command on the host and choose **Check again**. A saved sign-in can still expire.
- **Integrations.** Check the GitHub CLI connection and choose **Rescan** after signing in.

OpenCode starts on **OpenCode default**, the model OpenCode itself is set up to use, unless you pick another model: Meridian does not choose a provider's model for you, because which providers you have is yours to say. If you updated from an earlier version, your saved OpenCode default (GLM 5.3) is kept; change it under **Settings → Updates → Defaults**. Meridian comes with no model server of its own: a saved OpenCode choice that pointed at the built-in local `llama.cpp` entry of earlier versions now starts on the OpenCode default.

- Meridian will not swap a model out from under its own work. If another task or chat is in the middle of a reply on the model that would be unloaded, your message is not sent and the chat names the task to wait for or stop.
- Meridian only knows about its own tasks and chats. A terminal, another app or another computer using the same server is not seen, and a swap can take its model away.
- A server that serves one fixed model (plain llama.cpp, vLLM and most other OpenAI-compatible servers) cannot be changed from Meridian: a message to a model it is not serving fails with a line that says so.

In Terminals, expand **Quota** to see available provider windows and reset information. Use **Refresh** for a new reading. “Unknown” means missing information. The numbers are not a bill. Meridian shows the last reading immediately while it checks for updates. After six minutes, an amber line shows the reading's age, for example **Last updated 12 min ago**. If a provider fails, **Some figures last read 2 d ago** shows the age of the oldest stale figures. Expand **Quota** to see when each **stale** account last reported.

In **Settings → Updates**, use **CLI & Model Updates** to refresh installed versions, update individual tools or use **Update all**. The updates button at the foot of the task list opens the same updates as a short list: it shows only tools that have an update, are being updated or failed, and its number is the number of tool updates. A tool that is up to date is not listed and is never offered an update, whatever is running on it. A model one of your tools has started to offer is listed there under **New models** and shows as a small dot on the button; it never adds to the number. Mark a model seen and it is gone on every device you open Meridian from, and the number is the same on all of them. On a phone the list opens as a sheet above the bottom bar: every button answers a tap with what is happening, what was done or why it could not be.

You can update a tool while it is in use, by Meridian or by anything else on the computer. You never have to find and close a program first, and Meridian never closes or stops one for you.

- **Claude and OpenCode are updated straight away, whatever is using them.** The new version is downloaded beside the installed one, checked, and swapped in. Sessions that are running keep the old version until they are started again; the next start gets the new one. The row says so in one line. Open terminals, running replies and other programs make no difference.
- **Codex waits for a free moment.** A running Codex session starts helper programs later, and must not get helpers of another version, so its update is made at the first moment nothing is running it. When something is, the row says what ("In use by <program>") and the button reads **Update when free**. One click is enough: the new version is downloaded and checked first, so the moment it needs is short, and Meridian makes the update by itself when the moment comes. The row says what it is waiting for, with **Cancel**.
- **While it waits for Meridian's own work,** what is running finishes normally and is never cut off, and nothing new starts on that tool. A message you send in the meantime is accepted and shown in its chat with a line saying the tool is waiting to update, and is sent when the update is done; a plan's next step and an automatic review wait the same way. Chats that are not replying are closed in the background and pick up where they were with your next message. While it waits for a terminal or another program, your own work on the tool goes on as usual.
- **The program is named by what you know it as.** A tool started by another program through a command window is listed under that program's name, such as your editor, not as `cmd.exe`.
- **Pressing Update always leads somewhere you can see:** the update, a wait with what it is waiting for, or a failure with its reason and **Retry**. A failed update leaves the version you had: nothing is changed until the new version has been checked, and a swap that does not work is put back.
- **If Meridian restarts while an update is waiting,** the update is dropped and the row says so. Choose **Update** again. If it stops in the middle of a swap, the next start puts the previous version back and says so.
- **Old program files are cleaned up for you.** A file a running session still uses is kept beside the new one (`claude.exe.old.` and a number) and removed at the next update or start of Meridian once nothing uses it.

If the outcome is uncertain, **Reconcile status** before repeating the update. Updates depend on a supported host installation.

Use **Refresh models** to rediscover models. Check **Defaults** and **Last changes** before launching another terminal; a refresh can also replace retired choices. Pick model and effort where supported. Provider lists can be stale or unavailable. A model listed by the tool may still require a different plan. The CLI and model notification lists changes. **Recheck** can update saved defaults; reopen Settings → Updates if the picker still shows old choices. Dismiss a model or choose **Mark all seen** to acknowledge discoveries without installing an update.

## Coding on a local model

Meridian can run OpenCode on a model served by your own computer, in a chat, a task, a review or a terminal.

**What Meridian finds.** It looks for Ollama, LM Studio, llama.cpp and vLLM on the ports they use by default on this computer, and recognises each by what it answers, not by its port. Open **Settings → Local models** to see every server found, its kind, address and status, and each model with its state. **Rescan** looks again. With nothing running, the page says what to start.

**Adding a server.** Choose **Add endpoint**, pick one of the suggestions to fill in a runtime's usual address or type your own, give it a name and **Save**. This is how you add a server on another computer on your network or one on an unusual port. If the server needs a key, enter the name of an environment variable that holds it; Meridian never stores the key itself. **Edit** and **Remove** are on the server's row; removing a server changes nothing on the server.

**Picking a model.** Local models are listed under OpenCode in every model picker, in a **Local** group, by server. Each has one word beside it:

| Word | Meaning |
| --- | --- |
| loaded | In the server's memory now. |
| not loaded | On the server, not in memory. Picking it loads it. |
| server offline | Its server is not running. You can still pick it; a message sent to it tells you which server to start. |
| cannot swap | The server serves a fixed model and cannot be told to load this one. |

A model that is not loaded shows what picking it will do, for example **Unloads sparrow:7b, loads heron:latest**. Click it and the server makes the change while the row follows along (Unloading…, Loading…, Ready); the model becomes your selection once it is ready. A large model can take a few minutes the first time. If the change is refused or fails, the row says why and your previous selection stays. A change that would unload a model one of your tasks is running on is refused until that task finishes. The model button then shows the model's name and **local**.

A message sent to a model that is not in memory also loads it first, and the chat shows one line that follows along; **Stop** ends the wait.

**One model per server.** By default a server keeps one model in memory, so picking a model unloads the others on that server. Turn off **Keep one model loaded per server** in Settings → Local models to only ever load. **Unload** on a loaded model's row frees its memory after you confirm; if one of your tasks is running on it, the question names the task.

**Servers that run one model per process.** A plain llama.cpp server or vLLM serves the model it was started with and cannot be told to load another. To switch between such models from Meridian, open **Settings → Local models**, choose **Commands** beside a model (or **Add a model with start/stop commands** under the server) and enter:

- **Start**: the full path of the program that starts the server with this model, and its arguments. Type the arguments as you would in a terminal (`-m "C:\Models\my model.gguf" --port 8080`) or as a JSON list.
- **Stop**: the program and arguments that stop it.
- **Group**: a name shared by the models that use the same graphics card. Only one model of a group runs at a time.
- **Conflict port** (optional): a port another program uses on the same hardware. If something is listening there, Meridian asks before starting the model.

The model then appears in the pickers like any other. Picking it stops the model of its group that is running, waits until its server has really gone, starts yours and waits until the server reports exactly that model. Meridian runs the programs exactly as entered and never through a command shell. Commands can be saved only in a browser on the computer Meridian runs on; from a tablet or another computer you can pick the model, but not change what it runs.

**Limits.**

- Only OpenCode runs local models. The other CLIs use their own providers.
- Meridian knows only about its own running turns. A terminal tile, another program or another computer using the same server is invisible to it, and a swap can take a model away from them.
- How well a local model edits code and uses tools depends on the model. Meridian does not rate or recommend models.
- A local model has no account and no quota, and Meridian never picks one as the reviewer by itself; you can choose one.
- A project with its own `opencode.json` keeps it untouched.

## Update Meridian itself

For a first installation, follow the [Windows checkout instructions](README.md#start-from-source-on-windows). Keep the Git history and origin remote so Meridian can fetch releases. Existing installations can update directly from any v0.3 or v0.4 release to v0.4.1.

1. Open **Settings → Updates → Meridian App Updates**. **Stable** follows published releases by default. **Main** follows the latest development commits. Select the channel, then **Check now**. Both rows show the relationship to that source when known.
2. Open **Update available**. It appears in the title bar when the selected channel has something newer than the running app; Meridian looks every five minutes and whenever you come back to the page. A merged change to Meridian itself arrives this way too, on **Main**: nothing is pulled, rebuilt or restarted until you choose **Update now**. Compare the running version and target, notes or commits, possible restarts and work in progress. A suffix like `+3` means three commits past the underlying release. Do not confuse the workspace version with a coding tool's version.
3. Use **Cancel** to leave the installation alone or **Update now** to proceed. If local edits or divergent history block an update, have the repository owner reconcile them first. An ordinary update does not send you back to a release you already passed. **Switch back to…** is a separate, confirmed move that can remove newer behavior from the running app.
4. Watch the banner. **Reload** picks up newly built pages. An update that restarts the Bridge always starts it again, however you started Meridian. If you started the programs by hand in terminal windows, the restarted one no longer belongs to its window: that window returns to its prompt and can be closed, and the program keeps running in the background, writing to a log file in `%LOCALAPPDATA%\com.smelterlabs.meridian`. A Bridge restart waits for Project Chat replies, reviews and pull request or merge steps to finish, and the banner says which, as in **Waiting for 1 Project Chat, 1 review**. It does not wait for running tasks or plan steps: those are interrupted by the restart and pick up on their own afterwards. The restart itself takes about a second when Meridian runs in the background, and longer when you started the Bridge by hand. If the Bridge stops answering for half a minute during a build or restart, the banner points you to `bridge-restart.log` and `bridge.log`. The launcher retries failed starts. A Runtime restart interrupts terminals across projects. Save work before authorizing it. If a build fails, inspect the error and actual version before retrying. Dismissing a message does not finish an update.

### Start Meridian at sign-in

Meridian is two programs, the Runtime and the Bridge. Out of the box you start them yourself. To have Windows start them when you sign in, hidden, and start them again if one stops:

1. Open PowerShell with **Run as administrator** (Windows asks for it to create a sign-in task) and go to the Meridian folder.
2. Run `powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1`. It creates two scheduled tasks for your account, **Meridian Runtime** and **Meridian Bridge**, and says so. Tasks that already exist are left as they are unless you add `-Force`.
3. Carry on. Nothing running is stopped or started. The tasks take over at your next sign-in, or the next time an update restarts a service.

The Bridge task remembers the Node.js it found when you ran the command, and falls back to the `node` on your `PATH` if that one is removed. Pass `-Node` with a full path to choose another. Settings you gave the programs as environment variables in a terminal do not reach a background start: save them as user environment variables in Windows. To go back to starting Meridian by hand, run the same command with `-Remove`.

To stop a program that is running in the background, end its scheduled task in Task Scheduler. Without the tasks, end the `wscript.exe` process that runs `run-service-hidden.vbs` before the program itself, or it is started again within seconds.

## Storage and troubleshooting

- **Low disk space:** open **Settings → Diagnostics → Task disk usage**. The warning uses the smaller of 50 GiB or 10% of the drive as its free-space threshold. Folder totals can count shared files multiple times. **Sweep now** can remove finished copies and rebuildable caches; **Sweep project** in project settings limits the scope. Check the result for skipped or retained copies. The warning may omit the sweep button when little space could be reclaimed. Dismissal is local to the browser, not a repair.
- **Missing build output:** idle tasks awaiting review can have ignored build caches removed automatically. Rebuild when needed. Don't store irreplaceable files in build directories or task copies.
- **A project list won't load:** a new installation starts with an empty list, so this message means a list that existed is missing or damaged. Use **Retry**. If it persists, check that you are signed in to Windows as the same user and look for `projects.json` and `projects.json.bak` in the `.meridian` folder of your home folder before registering the same folders again.
- **Meridian did not come back after an update or restart:** read the end of `bridge.log` (or `runtime.log`) in `%LOCALAPPDATA%\com.smelterlabs.meridian`. A line saying Node.js was not found means `node` is not on the `PATH` of a background start: install Node.js for your account, or run `scripts\install-services.ps1 -Force -Node` with its full path.
- **A page looks stale or terminals won't connect.** Open **Settings → Diagnostics** and select **Refresh**. **System Health** flags service failures and version differences. **Active Processes & Ports** lists open terminals and running previews. Match the task and port to the preview you expect. **Recent Errors** shows up to ten failures since the Bridge started, newest first.
- **Token usage.** In **Settings → Diagnostics**, choose **Today**, **7d**, **30d** or **All time** to compare reported token counts by model and project. The Bridge uses its local calendar and includes today. Select **Refresh** for newly finished turns. Recording starts with this version and covers chat, task and review turns that report usage. Older transcripts and terminal tiles are excluded. A dash means the provider supplied no count for that field.
- **Sharing diagnostics.** Expand **Support Details** to inspect technical checks and select **Copy support bundle**. Review the sanitized metadata before sharing. Terminal IDs, preview details, token usage and recent error history stay out of the bundle.
- **Appearance:** choose **Celestial Light**, **Night Circuit** or **Dusk to Morning Glass** under **Settings → Appearance**. The choice is remembered in this browser. **Sound** in the same section switches the Needs you ding on or off and plays it. **Title bar clock** adds up to four other time zones beside your computer's time: type a name such as `UTC` or `Europe/Paris`, pick it from the suggestions and choose **Add**; **Remove** takes one away. Times are 24-hour and follow each zone's daylight saving. The zones are saved with this installation, so every browser that opens it shows the same clocks. An installation updated from an earlier version keeps the two zones that version showed, UTC and Chicago, until you remove them. Escape closes Settings.
- **Animations switched off:** when your system asks for reduced motion (on Windows, **Settings → Accessibility → Visual effects → Animation effects** off), Meridian drops its decorative motion, but anything that shows work in progress keeps going: spinners and status dots stop moving and fade gently in and out. A ring or dot that is fading means something is running.

## Sign a browser in

The first time a browser or phone opens Meridian it asks for a code. You do this once per browser; it stays signed in until you clear the site's data.

- **From a browser that is signed in:** open **Settings → Permissions → Browsers and phones** and choose **Show code**.
- **On the computer Meridian runs on:** press the Windows key and R, paste `%APPDATA%\com.smelterlabs.meridian\sign-in-code.txt` and press Enter. The code is on the first line.
- **From a terminal in Meridian's folder:** `pnpm sign-in` opens your browser already signed in, and `pnpm sign-in --print` prints the code.

A code works once, and there is a new one after every start of Meridian. After ten wrong codes in a minute, wait a minute.

## Phone and tablet

Use your private HTTPS address while the host and its services are available. Install the page from the browser's home-screen menu for a standalone window. This is not offline access. On small or touch screens the terminal workspace waits until you open it. A tablet has everything the desktop has: the open task's tick box and X, each tab's X and each reply's Copy are always on screen. On a tablet, if the layout is cramped, close Details or rotate the device.

A phone shows one screen at a time, upright or on its side. The bar along the bottom moves between **Tasks** (the project and task list), **Chat** (the open conversation) and **Details** (pull request, review and Ship & Merge). **Quick Task** in the bar slides the Quick Task composer up from the bottom; it is not docked above the list on a phone.

On a phone every button is finger-sized and nothing waits for a mouse:

- **Hold a finger on a task or a project** in the list for the menu a right-click opens on the desktop (Rename, Close task, Copy branch name and the rest). A project's menu also opens from its **⋯** button; **Move up** and **Move down** there take the place of dragging a pinned project.
- **The title bar has no clock** on a phone, which shows the time itself. The time zones you saved, with their times, are in **Settings → Appearance**.
- **While the keyboard is up** the bar along the bottom makes room for what you are typing and returns when the keyboard closes.
- **A wide table** in a reply scrolls sideways inside its own box, and a picture opens to the size of the screen when you tap it.
- **Terminals** shows the project list above the terminals.

**Settings** on a phone is a page of its own that fills the screen. It opens on the list of sections; tap one to open it, **Back** (the arrow at the top left) to return to the list and the **X** at the top right to close. Every setting the desktop has is there, laid out in one column. The version you are running is under the list. The phone's own Back button is not part of this: it leaves Meridian, as it does on every other screen.

**The next step on a phone.** When the open task needs you, a bar directly above the message box says where it stands in a few words and has one large button with the recommended action: **Not reviewed · 2 commits** with **Run Review**, **Changes requested** with **Send findings to task**, **Approved · ready to merge** with **Ship & Merge**, **PR #12 · conflict** with **Resolve conflicts**. The words are the same as on the task's row in the list.

- **The button is the button in Details.** It asks the same questions first and is off for the same reasons, which the bar then says. **Details** beside it opens the rest: the findings, the reviewer model, the lane.
- **A step with a choice opens Details where the choice is.** A decision after the third review, a commit that needs your OK, a failed review and a copy off its branch are not one tap, so the button takes you to that section.
- **A task that is waiting for your answer says so.** The button is **Reply** (the cursor goes to the message box), **Answer** for an approval prompt, or **Retry step**, **Resume** or **Start plan** for a stalled plan. Open **Details** for the other plan actions.
- **While a review, a merge or a conflict fix runs** the bar says so quietly and has no button. When nothing is needed there is no bar. Red is only for a blocker or a real failure.
- **With the keyboard up** the bar is one line, so the last message and the message box keep their room.

**Which screen opens.** Tapping a task opens Details, at the recommended button, when its next step is there; otherwise its conversation. When a review finishes, or a pull request becomes conflicted or cannot be merged, while you are looking at that task's conversation, Meridian shows Details at the result, because the chat has nothing new to read. It never does this while you are typing, have unsent text or files, have the keyboard open, are scrolling or selecting text, have a sheet, menu or dialog open, or are on the task list or another task: then only the bar and the badge tell you. It happens once for each event, and not when a reply finishes, which is what you were waiting to read. **Chat** in the bottom bar is one tap back.

**Badges.** The **Tasks** tab shows how many tasks are in **Needs you**, the same number as the list's own filter. The **Details** tab shows a dot when the open task's next step is there. No badge means nothing is waiting.

In Details on a phone the section with the recommended button comes first, so it is on screen when you arrive.

On a phone or tablet, **Attach files** asks where the file comes from: **Gallery** opens your photos, **Camera** takes one photo, and **Files** opens the file browser for anything else. The limit is still six files and 4 MB in total, so a full-size camera photo can be too large; pick a smaller one or a screenshot.

When you return from another app, give the connection time to catch up. The browser can restore your selection and locally saved draft text after a reload. Unsent attachments outside saved task drafts must be selected again, and clearing site data can remove unsent text. Check the transcript before resending. If an older home-screen installation still opens at the wrong location or orientation, preserve unsent work and reinstall the shortcut from the correct address.
