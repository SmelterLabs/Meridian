# Meridian feature map

Each entry describes one capability. Follow the links under a heading to trace that workflow and its checks. “API” and “tool” identify functions outside the normal screen flow. For instructions see the [user guide](USER-GUIDE.md); for setup and verification see the [technical guide](TECHNICAL-GUIDE.md).

## Test capacity

- [Share test slots across task folders](TECHNICAL-GUIDE.md#shared-test-capacity) without limiting concurrent agents. [Queue and cancellation tests](scripts/test-capacity.test.mjs).

## Connect and navigate

[Architecture](TECHNICAL-GUIDE.md#architecture) · [Browser behavior](TECHNICAL-GUIDE.md#browser-behavior) · [Shell](apps/ui/src/Shell.tsx)

- Open the local workspace or a trusted private origin at root or `/chat/`.
- Bootstrap a browser session and refresh an expired service credential on eligible requests.
- Install the responsive web app; load fresh pages rather than an offline workspace.
- Switch between Tasks and Terminals without ending host processes.
- Delay loading terminal workspaces on small or touch screens.
- On a phone, show the task list, the conversation or Details one at a time, moved between with a bar along the bottom; Quick Task opens from the bar as a sheet ([rule](TECHNICAL-GUIDE.md#browser-behavior), [bar](apps/ui/src/chat/PhonePaneBar.test.tsx), checked by `MERIDIAN_REVIEW_DEVICE=phone pnpm review:ui`).
- On a phone, open Settings as a full-screen page: a list of sections, each opening with Back and Close in one bar at the top, every section stacked to the screen's width with finger-sized controls ([rules](TECHNICAL-GUIDE.md#browser-behavior), checked by `MERIDIAN_REVIEW_DEVICE=phone pnpm review:ui phone-settings`).
- On a phone, reach every control with a finger: 44 px targets, 16 px fields, nothing wider than the screen, the same one-pane layout upright and on its side, and room for the field with the keyboard up ([rules](TECHNICAL-GUIDE.md#browser-behavior), checked at five sizes by `MERIDIAN_REVIEW_DEVICE=phone pnpm review:ui` and its `phone-small`, `phone-large`, `phone-keyboard` and `phone-landscape` variants).
- On a phone, hold a finger on a task or project row for its right-click menu ([tests](apps/ui/src/chat/longPressMenu.test.ts)).
- On a phone, say the open task's next step in a bar above the message box, with the recommended button itself, a Details control, and words for a task that waits for an answer or has something running ([rules](TECHNICAL-GUIDE.md#a-phones-next-step), [words and action per state](apps/ui/src/chat/phoneNextStep.test.ts), [the button is the Details button](apps/ui/src/chat/PhoneNextStepBar.test.tsx), checked by `MERIDIAN_REVIEW_DEVICE=phone pnpm review:ui phone-step`).
- On a phone, open a task on the pane its next step is in, switch to Details when a review finishes or a pull request conflicts while its conversation is in view, and badge the Tasks and Details tabs ([when it switches and when not](apps/ui/src/chat/ProjectChat.test.tsx), [events once](apps/ui/src/chat/phoneNextStep.test.ts)).
- Keep the Details section that holds the recommended button open on every screen size, without changing the saved fold ([rule](TECHNICAL-GUIDE.md#browser-behavior), [tests](apps/ui/src/chat/PhoneNextStepBar.test.tsx), `pnpm review:ui recommended-section`).
- Show on a touch screen, at rest, the controls a desktop reveals under the pointer ([rule](TECHNICAL-GUIDE.md#browser-behavior), checked by `MERIDIAN_REVIEW_DEVICE=tablet pnpm review:ui`).
- Recover visible conversations after backgrounding, sleep or a network interruption.
- Restore browser-local selections, drafts and panel choices across reloads.
- Choose Celestial Light, Night Circuit or Dusk to Morning Glass.
- Set Compact, Default or Comfortable text and spacing for chat and text size for terminals in [Settings → Appearance](TECHNICAL-GUIDE.md#appearance). Open terminals refit in place.
- Choose a code and terminal font or enter a locally installed family. Preview the result in [Appearance](apps/ui/src/settings/AppearanceControls.tsx).
- Pick one of six [accent colors](apps/ui/src/theme/contrast.test.ts) or return to the theme default. Choices follow theme switches and [survive reloads](apps/ui/src/theme/theme.test.ts).
- With the system's reduced-motion setting on, decorative motion stops while [activity indicators keep a calm fade](TECHNICAL-GUIDE.md#browser-behavior). Verify with the [style test](apps/ui/src/styles.behavior.test.ts).
- Navigate modal dialogs with focus containment, Escape and focus return.
- Check build identity and stale page notices.
- Read the computer's time in the title bar and [add other time zones](TECHNICAL-GUIDE.md#title-bar-clock) beside it in Settings → Appearance. Verify with the [title bar](apps/ui/src/Titlebar.test.tsx), [field](apps/ui/src/settings/ClockZonesField.test.tsx) and [setting](apps/bridge/src/clock-settings.test.ts) tests.

## Use right-click menus

[Menu rules](TECHNICAL-GUIDE.md#browser-behavior) · [Menu component](apps/ui/src/components/ContextMenu.tsx) · [Sidebar lists](apps/ui/src/chat/sidebarMenus.ts) · [Session list](apps/ui/src/chat/sessionMenus.tsx) · [Everywhere else](apps/ui/src/components/AppContextMenu.tsx)

A right-click opens a menu in Meridian's own theme. Every item is another way to reach an action a button or key already has. Tests: [component](apps/ui/src/components/ContextMenu.test.tsx), [sidebar](apps/ui/src/chat/sidebarMenus.test.tsx), [session window and other surfaces](apps/ui/src/chat/sessionMenus.test.tsx). Check by hand in each theme: right-click each place below, and confirm no white browser menu appears outside a text field.

- **Sidebar, project** (its header, or its Project Chat row): Quick Task, New task, Open Project Chat, Open Terminals; Pin to top or Unpin, Move up or down within the same pin group; Copy folder path, Project settings; Remove from Meridian. The project's actions button opens the same list.
- **Sidebar, task**: Rename, Preview, Copy branch name; Mark done or Reopen; Close task.
- **Sidebar, draft**: Start draft, Edit; Discard draft.
- **Session window** (Project Chat and a task's conversation): Copy selection, Copy link address, Copy code block, Copy tool output and Copy message for what is under the pointer, then Quick Task (hint Ctrl+Q) and Show or Hide Details panel. The rest of the Tasks view, the Details panel included, gets the same list without the message items.
- **Title bar**: Open Terminals or Show Tasks & Chat, and Open or Close Settings.
- **Everywhere else** (settings, the terminal rail, banners, dialogs, empty areas): Copy selection and Copy link address when they apply; otherwise no menu.
- **Text fields** (the composer, rename, search, filter and settings fields) keep the browser's own menu for paste, spellcheck and undo.
- **Terminals** keep their own right-click (copy a selection, otherwise paste), and a terminal tab keeps its tab menu.
- **Shift+Right-click** opens the browser's own menu anywhere.

## Register and organize projects

[Project lifecycle](apps/bridge/README.md#registry-and-project-lifecycle) · [Add project](apps/ui/src/chat/AddProjectDialog.tsx) · [GitHub](apps/bridge/src/github.ts)

- Create a named local repository inside the projects folder.
- Choose on every add whether [starter documents](USER-GUIDE.md#add-a-project) are written: ticked for a new project, unticked for a cloned or opened folder, whose files are otherwise left alone ([rules](TECHNICAL-GUIDE.md#configuration-and-first-run), [Bridge tests](apps/bridge/src/starter-docs.test.ts), [scaffold tests](apps/bridge/src/projects.scaffold.test.ts)).
- Choose the [folder new projects are created in](USER-GUIDE.md#choose-where-new-projects-go) in Settings → Projects; it defaults to `Projects` under the home folder and an install from before the setting keeps its earlier folder ([rules](TECHNICAL-GUIDE.md#configuration-and-first-run), [Bridge tests](apps/bridge/src/projects-folder.test.ts), [field tests](apps/ui/src/settings/ProjectsFolderField.test.tsx)).
- Optionally create and push a private or public GitHub repository.
- Search repositories or supply a clone target, parent and destination name.
- Register a host folder as it is; a folder that is not a Git repository yet is made one.
- Inspect or link a remote, or create one for an existing folder (API).
- Select, pin, reorder, fold and reopen projects.
- Copy a project path or jump to its settings or terminals.
- See the same projects in Settings, the terminal sidebar and the Tasks list, excluding hidden and retired entries, with a permanent project protected in each ([list tests](apps/ui/src/mc/ProjectsRail.test.tsx), [Tasks list tests](apps/ui/src/chat/ProjectChat.test.tsx)). Meridian adds no projects of its own to the list ([rule](TECHNICAL-GUIDE.md#architecture)).
- Close a workspace and its terminals while keeping the project registered.
- Use **Remove from Meridian** in [Settings → Projects](apps/ui/src/settings/ProjectsSettings.test.tsx) to confirm removal, close the project’s terminals and unregister it without deleting files.
- Review the full path before confirming **Delete repo from disk…** to permanently delete the entire repository folder and its linked Git worktrees ([confirmation](apps/ui/src/mc/projectActions.tsx)).
- Start a new installation on an empty workspace: the Bridge creates the empty project list on its first start, and only then ([rule](TECHNICAL-GUIDE.md#architecture), [tests](apps/bridge/src/project-registry.test.ts)).
- Serialize project registry changes, back up the prior list and report invalid state.
- Select a row in Settings → Projects to compare inherited and overridden [project defaults](TECHNICAL-GUIDE.md#project-defaults). Choose review instructions and lane, separate task and Project Chat models, CLIs and effort, base branch, verification and preview commands, and terminal shell. Save individual edits or reset the whole project to global defaults in one click ([panel tests](apps/ui/src/settings/ProjectDefaults.test.tsx), [Bridge API](shared/contracts/project-settings.d.ts)).
- Set, change or clear a project's [preview command](TECHNICAL-GUIDE.md#architecture) in Settings → Projects ([field test](apps/ui/src/settings/ProjectsSettings.test.tsx), [route test](apps/bridge/src/registry-routes.test.ts)).

## Chat and steer work

[Conversations](docs/chat.md) · [Composer](apps/ui/src/chat/ChatComposer.tsx) · [Session tests](apps/ui/src/chat/chatClient.test.ts)

- Discuss a repository in its main folder and hand work off to tasks.
- Create, select and close additional project chat tabs.
- [Read a saved chat or task at once](TECHNICAL-GUIDE.md#state-and-recovery) when its CLI is not running: the conversation shows as it was saved and becomes live in place when the CLI is up; a CLI that cannot start says why in the conversation, with Reconnect ([rules](docs/chat.md#4-streams-and-events), [tests](apps/bridge/src/project-chat-open-behind.test.ts), [benchmark](scripts/bench-chat-open.mjs)).
- [Clear a Project Chat](docs/chat.md#54-clear-chat-edit-with-no-model-post-project-chatnew) with **Clear chat** from its header, its right-click menu, the context ring's detail or the amber line: after a plain-worded question the conversation is kept as an earlier session above the chat, and the assistant starts fresh and is told again to read the project's guide and work list. While a reply runs each of those places says it is available after the reply. Not offered for a task, whose ring says to change its model instead ([Bridge tests](apps/bridge/src/project-chat.test.ts), [store tests](apps/bridge/src/project-chat/store.test.ts), [UI tests](apps/ui/src/chat/ProjectChat.test.tsx), [ring](apps/ui/src/chat/ContextRing.test.tsx)). Check by hand: clear one mid-conversation, ask the CLI what was said before, then open the earlier session and restart Meridian to see it still listed.
- [Be told when a Project Chat is nearly full](TECHNICAL-GUIDE.md#task-setup-and-preview): one amber line above the message box from 75% of the context window, with Clear chat and a dismiss; once per session of the chat, again at 90%, never during a reply, never in a task, and nothing is cleared automatically ([UI tests](apps/ui/src/chat/ProjectChat.test.tsx), [thresholds](apps/ui/src/chat/contextUsage.test.ts)). Verify: `pnpm review:ui clear-chat`.
- [Search models across providers](TECHNICAL-GUIDE.md#chat-models-and-reasoning-effort), star favorites and choose a model or an inline effort in two clicks. Context windows have separate rows.
- [See how full the session's context window is](TECHNICAL-GUIDE.md#context-usage-ring) from the ring beside the model picker, in Project Chat and tasks: green, amber from 50%, red from 80%, and an empty ring that says why when the CLI has reported nothing. Hover, focus or click for tokens used of the window, what is left, what counts, and Clear chat in a Project Chat; the figure survives a reload and a restart ([extraction](apps/bridge/src/usage/context-usage.test.ts), [drivers](apps/bridge/src/project-chat/cli-drivers-context.test.ts), [session](apps/bridge/src/project-chat-context.test.ts), [rules](apps/ui/src/chat/contextUsage.test.ts), [ring](apps/ui/src/chat/ContextRing.test.tsx)).
- See the effective reasoning level, change it between turns and resume with the saved choice ([picker tests](apps/ui/src/chat/ChatModelPicker.test.tsx), [driver tests](apps/bridge/src/project-chat.test.ts)).
- Change model or account with resume or a structured task handoff brief (goal, commits, changed files, open review blockers and recent context) when starting a new CLI session; account switches between turns post a transcript notice naming both accounts, and a Claude session is carried to the new account and resumed where its saved session can be copied ([account tests](apps/bridge/src/project-chat-accounts.test.ts)).
- Send with Enter and add lines with Shift+Enter.
- Attach, drop, paste, preview or remove files and images. On a phone or touch screen the paperclip offers Gallery, Camera and Files ([rule](TECHNICAL-GUIDE.md#browser-behavior), [picker tests](apps/ui/src/chat/AttachmentPicker.test.tsx)). Check by hand on an Android phone: each opens the photo picker, the camera and the file browser.
- [Stream replies and render formatted messages](TECHNICAL-GUIDE.md#browser-behavior) without re-parsing settled blocks on every frame or re-rendering the sidebar and rails on every chunk, while matching a single whole parse byte for byte in the DOM ([Markdown tests](apps/ui/src/chat/MessageMarkdown.test.tsx), [subagent list tests](apps/ui/src/chat/subagents.test.ts)).
- [Keep several windows of the cockpit open at once](TECHNICAL-GUIDE.md#browser-behavior): on plain HTTP the open conversations and Details panels no longer use up the browser's six connections per host, so the task list, Send and a further window keep answering; a stream that had to be fetched moves back onto a socket by itself, and the lists and status the page reads on a timer give up after 15 seconds so that a connection that silently died cannot hold the page ([Bridge tests](apps/bridge/src/live-stream-ws.test.ts), [page tests](apps/ui/src/transport/liveStreamSocket.test.ts)). Check by hand: open four windows, each on a task with Details open, and send a message from the last.
- Trim a live conversation that passes its in-memory history ceiling (800 messages or 2 MiB of text) back to three quarters in one snapshot so subsequent updates stream as single-message events while keeping every open tab and the 200-message saved transcript intact ([rules](docs/chat.md#31-chat-index-and-transcripts), [trim tests](apps/bridge/src/project-chat-history-trim.test.ts)).
- Read each tool call as a compact one-line activity row (state, tool, key argument, duration), open one call's output with a click, and scroll a long run of calls inside its own ten-row window ([rules](TECHNICAL-GUIDE.md#browser-behavior), [row tests](apps/ui/src/chat/toolActivity.test.ts), [chat tests](apps/ui/src/chat/ProjectChat.test.tsx)).
- Copy text, code or tool output with its copy control or a right-click, and enlarge conversation images.
- See a conversation's images without downloading them again on every open, reconnect or task switch: each is read once and kept by the browser, shows a placeholder while it loads, and says so with a way to try again when it cannot be loaded ([rules](docs/chat.md#4-streams-and-events), [Bridge tests](apps/bridge/src/project-chat.test.ts), [page tests](apps/ui/src/chat/chatImages.test.tsx), [benchmark](scripts/bench-chat-images.mjs)).
- Read earlier messages without forced scrolling and jump to the latest reply.
- Steer a running turn with text and surface refused delivery.
- Answer a tool's permission requests in the chat, or have them [approved automatically per tool](USER-GUIDE.md#permissions-and-api-keys) in Settings → Permissions ([rules](TECHNICAL-GUIDE.md#what-meridian-decides-for-a-tool), [Bridge tests](apps/bridge/src/tool-settings.test.ts), [section tests](apps/ui/src/settings/PermissionsSettings.test.tsx)).
- Choose whether API keys and tokens in the environment reach the tools (same section).
- Sign a new browser or phone in with a [one-time code](USER-GUIDE.md#sign-a-browser-in) from the data folder, `pnpm sign-in` or Settings → Permissions ([code](apps/bridge/src/sign-in-code.test.ts), [routes](apps/bridge/src/server.test.ts), [page](apps/ui/src/transport/signIn.test.ts)). Check by hand: open a private window, sign in, reload.
- Read a tool's [whole request](apps/bridge/src/project-chat/approval-prompt.test.ts) before answering it.
- Stop a turn with Stop or Escape and resume interrupted work explicitly.
- Tasks and running Grouped Plan Runs cut off by a Bridge restart [resume once on their own](docs/chat.md#53-resume-after-a-bridge-restart); Project Chat, paused plans and pull request turns wait for the person ([tests](apps/bridge/src/project-chat-restart-resume.test.ts)).
- Reconnect a failed session and recover from an unusable provider resume.
- Persist conversation metadata and transcripts; retire idle processes separately.

## Create and track tasks

[Task lifecycle](docs/chat.md) · [Sidebar](apps/ui/src/chat/ProjectSidebar.tsx) · [Task helper](scripts/pm/spawn_task.py)

- Create a task with its own branch and Git working copy.
- Hover over a sidebar task to read its full name.
- [Prepare task files and shared directories](apps/bridge/src/sessions/prepare-task.test.ts) from the project configuration.
- Save a lightweight draft without a checkout. Quick Task suggests a title and preserves manual edits across reload and launch. Files saved from Quick Task or New task survive reload and edits. Remove individual files in the draft editor or send them on start.
- Paste screenshots, choose or drop multiple files, preview and remove them in Quick Task. Send text, files or both in the [opening turn](apps/bridge/src/project-chat-quick-task.test.ts).
- [Quick Task](TECHNICAL-GUIDE.md#architecture) starts or saves consecutive tasks above Project Chats. Pick a target with sidebar pins first, attach files and set model and effort. Collapse independently, pop out, drag and dock without losing work. Ctrl+Q and project-row buttons open the same composer. [Tests](apps/ui/src/chat/QuickTaskPopover.test.tsx) cover shortcuts, targeting, focus and retries.
- Plan Quick Tasks across all six providers (Claude, Codex, Antigravity, Grok, OpenCode and Muse) using screenshots, files and relevant project evidence across restarts. Deliver the original request with a proposed solution and verification steps. Retry failed planning without starting a duplicate ([tests](apps/bridge/src/project-chat-quick-task.test.ts)).
- Inherit the model and compatible effort in new tasks and Quick Task. Quick Task restores project defaults after a successful start or draft save. Quick Task drafts use the current task default if the saved model is unavailable. Edit a draft's title, prompt, model and effort with autosave.
- Start from the editor, Ctrl/Command+Enter or the sidebar pencil; discard unused drafts.
- Spawn a task or draft with explicit prerequisite IDs or manual checks (tool).
- [Grouped Plan Runs](TECHNICAL-GUIDE.md#architecture) run 2–24 steps sequentially or in parallel waves on one task branch. Start, pause, resume, retry, skip or mark a failed step done from the [progress track](apps/ui/src/chat/PlanProgressTrack.test.tsx). While any step is unfinished, opening, merging or reviewing asks first; the Pull Request and Review warnings offer recovery controls when the plan stalls. The [phone bar](apps/ui/src/chat/PhoneNextStepBar.test.tsx) offers Retry step, Resume or Start plan ([tests](apps/ui/src/chat/reviewRecommendation.test.tsx)). Step worktrees register one at a time while independent sessions run concurrently. Preview, review and ship the combined branch. The [session list](apps/bridge/src/project-chat/plan-run.test.ts) recovers saved parallel plans so the [sidebar and Details](apps/ui/src/chat/ProjectChat.test.tsx) agree on reviewable commits.
- [A step whose session says it could not do the step is blocked, not done](TECHNICAL-GUIDE.md#architecture): the session ends its reply with one exact line and a reason; the plan stops there worded **Blocked**, the step count leaves it out, the task goes to Needs you, and Retry step, Mark done and Skip step apply. Its commits stay; in a parallel wave the other steps finish and merge, and steps that depend on it do not start. A reply that only quotes the line, and a step that changed nothing, still count as done ([Bridge tests](apps/bridge/src/project-chat-task-truth.test.ts), [parser tests](apps/bridge/src/project-chat/plan-run.test.ts), [UI tests](apps/ui/src/chat/TaskBranchStates.test.tsx); `pnpm review:ui blocked-step`).
- [Plan step inspector](TECHNICAL-GUIDE.md#architecture): click any step in the sidebar's step list or the progress track to open it in the task pane (status, dependencies, commit, error, brief, live or saved output), with the open step highlighted in place of the plan's row; the plan's own sidebar row, **Back to plan** in the step view, or the open step again in the progress track returns to the plan (in the sidebar's step list a second click keeps it open); inline **Retry** on failed steps only, **Re-run step** for a finished step inside its view ([inspector tests](apps/ui/src/chat/PlanStepInspector.test.tsx), [track tests](apps/ui/src/chat/PlanProgressTrack.test.tsx), [sidebar tests](apps/ui/src/chat/sidebarMenus.test.tsx)).
- [Plan step logs](TECHNICAL-GUIDE.md#architecture): the Bridge keeps each step's sent prompt, output, tool calls, summary, commit and error, serves them at `GET /project-chat/plan/step`, and streams running steps live (parallel wave steps included) to a stream opened with `planSteps=1` ([Bridge tests](apps/bridge/src/project-chat/plan-step-log.test.ts)).
- See draft prerequisites in the sidebar and editor, then [confirm an early start](apps/ui/src/chat/DraftStartButton.test.tsx) or wait for **Ready to start**.
- Group numbered steps and jump between siblings, including hidden ones.
- Preserve supplied titles, name untitled tasks and recover verifiable numbered titles.
- Rename tasks by double-clicking their rows.
- Enforce a per-project open-task limit separate from finished work and chats.
- Search across projects and tasks; filter active, waiting, draft or idle work, and filter individual status, date or Done categories to a single project from each category header ([filter tests](apps/ui/src/chat/CategoryProjectFilter.test.tsx)).
- Group by project, status, date or none; order independently and reset defaults.
- Read the [sidebar status](TECHNICAL-GUIDE.md#sidebar-status-vocabulary) across tasks, plans, steps, pull requests and Project Chat. Green means ready, amber needs a choice, red signals a failure or conflict, blue or violet means active and grey means resting. Approved work with open warnings stays amber and offers both shipping and sending warnings in Review. Approval survives repeated base updates when every merge is clean and preserves the reviewed changes.
- [Hear a short ding](TECHNICAL-GUIDE.md#browser-behavior) when a task moves into Needs you, also from a background tab; switch it off or play it under Settings → Appearance → Sound ([transition tests](apps/ui/src/chat/needsYou.test.ts), [sound tests](apps/ui/src/sound/ding.test.ts)). Verify by ear: let a task finish with the Meridian tab in the background.
- Keep recent rows stable during turns and show finished work by completion time.
- Inspect detected subagent activity separately from the parent conversation.
- Resize and fold panels; remember expansion of long file and commit lists per task.
- Inspect project health, main-folder edits and leftover task folders.
- Check off tasks, undo check-off and clear merged items into Done without deleting them.

## Review and revise

[Review engine](docs/chat.md) · [Review UI](apps/ui/src/chat/TaskReviewPanel.tsx) · [Decision rules](shared/review-recommendation.js)

- Set global instructions in Settings → Review. A repository's own review rules come from `.meridian/review-rules.md` on the branch the task goes into. Under Settings → Projects → Review, append project instructions or override the global text.

- Request a review of a committed task diff before or after opening a PR.
- Open a reviewed task and read its verdict, findings and follow-ups without waiting for the reviewers' transcripts; a round's transcript is read when its toggle is opened, asked again by itself if the connection drops, with a Try again button if it still cannot be read ([rules](TECHNICAL-GUIDE.md#review-verdicts-and-findings), [routes](apps/bridge/src/project-chat/review-transcript.test.ts), [panel](apps/ui/src/chat/TaskReviewTranscript.test.tsx)). Verify: `node scripts/bench-review-open.mjs --bridge apps/bridge --shape largest --net slow --transcript 1`.
- [Rank reviewers](TECHNICAL-GUIDE.md#browser-behavior) in Settings → Review by dragging tiles (mouse, touch or keyboard); the first available model reviews. Add or remove models, prefer a different provider, and override the model for a run ([section tests](apps/ui/src/settings/ReviewSettings.test.tsx), [placement tests](apps/ui/src/components/reorder.test.ts)).
- Review settings save as they change, confirmed or refused in a bar pinned to the bottom of the section; the custom instructions wait for Save there, and leaving with them unsaved asks first ([section tests](apps/ui/src/settings/ReviewSettings.test.tsx), [store tests](apps/ui/src/settings/settingsStore.test.ts)). Verify: change a switch with the section scrolled to the top and read "Saved" without scrolling.
- Combine shared review instructions with repository-specific rules.
- Classify diffs into Fast, Standard or Deep review lanes (with repository rules and one-click per-task override); Fast-lane tasks recommend Ship & Merge directly while keeping Run Review one click away.
- Choose Standard or Deep effort and see risk or scope suggestions.
- [See screenshots of a task's UI change](TECHNICAL-GUIDE.md#architecture) at the bottom of Review: the task's own session saves 1–3 focused PNG screenshots of what it changed to its drop folder (`MERIDIAN_VISUAL_PROOF_DIR`, outside its copy) and Meridian shows them once the turn ends; open a screenshot full size and see when it is of an older commit. A task without screenshots shows no strip. Verify: [store](apps/bridge/src/project-chat/visual-proof.test.ts), [routes](apps/bridge/src/features/visual-proof.test.ts), [briefing](apps/bridge/src/project-chat.test.ts), [strip](apps/ui/src/chat/VisualProof.test.tsx).
- On a Fast-lane UI task, read the screenshots in place of review prose: the recommendation points at them before Ship & Merge.
- Capture Meridian's own cockpit states by hand with `pnpm review:ui` ([script](scripts/review-ui.mjs), [fixtures](scripts/review-ui-fixtures.mjs)); look at the PNG files it writes.
- Request a headless or visible UI check for frontend work; inspect verification evidence.
- Follow live review activity, cancel runs and surface timeouts or provider failures.
- Retry eligible failures with an alternative reviewer. A review that gave no answer is one: it reads **Review failed** with what the reviewer asked for and was refused ([rules](TECHNICAL-GUIDE.md#review-verdicts-and-findings), [tests](apps/bridge/src/project-chat/review.test.ts)).
- Read grouped changes, test-integrity warnings, blocker-only verdicts, advisory warnings and folded nits.
- [Keep a review whose task moved on while it ran](TECHNICAL-GUIDE.md#review-verdicts-and-findings): a finished review of the older commit, out of date, with one sentence and Re-review; never an approval of newer work, never merged or sent on by automation. The reviewer is blamed for a changed copy only when it could write and nothing of Meridian's was at work; an outside edit names no culprit; a task's own loose files are a quiet note; a message sent during a review says so in the chat first; a button that is off while the task works says why beside it ([end to end](apps/bridge/src/project-chat-review-coverage.test.ts), [card](apps/ui/src/chat/TaskReviewPanel.test.tsx), [rail](apps/ui/src/chat/reviewRecommendation.test.tsx), `pnpm review:ui review-`).
- A review [looks and does nothing else](TECHNICAL-GUIDE.md#what-meridian-decides-for-a-tool): it reads, searches and sees changes and history with Meridian's own tools, and has no shell. It gets each tool's answer whole, however its CLI treats a long one ([tools](apps/bridge/src/look-only/tools.test.ts), [starts](apps/bridge/src/project-chat/tool-access.test.ts), [lanes and integrity](apps/bridge/src/project-chat/review-integrity.test.ts)).
- [Inspect each round’s verdict and findings](TECHNICAL-GUIDE.md#review-verdicts-and-findings), including saved decisions repeated or confirmed after a denied tool. Copy earlier findings with the reviewed commit, or send current blockers and warnings to the task draft.
- Get an update prompt when Claude Code rejects required read-only review options.
- A reviewer may read the task's copy with [its own file reader](TECHNICAL-GUIDE.md#what-meridian-decides-for-a-tool) as well as Meridian's tools, and nothing outside it; one that goes silent after a refused request is asked once to finish ([reader](apps/bridge/src/project-chat/copy-read.test.ts), [refusal and the one question](apps/bridge/src/project-chat/review-refusal.test.ts)).
- See why a review returned no verdict, including a withdrawn approval, and retry on the same commit. [Verify the selector, retry and draft](apps/ui/src/chat/TaskReviewPanel.test.tsx).
- Ask the reviewer a follow-up in context and see clarification in the conversation without replacing the verdict.
- Compare rounds against task replies and commits. Edit the findings draft before sending.
- Track a send-back through working, fixes ready or a reply without new commits.
- Re-review changed work with Round 2+ locked to verifying prior blockers and direct regressions.
- See when an approval no longer covers what a task would merge, because its pull request goes into another branch or its review was compared with a wrong copy of the base ([rules](docs/chat.md#9-review-engine-taskreviewrunner), [Bridge tests](apps/bridge/src/project-chat/review-comparison.test.ts)).
- Cap review at 3 rounds and present a 4-action Decision Card (One more targeted fix, Switch model & fix, Ship anyway, Stop & rethink) instead of looping. A finding repeated in the second round is sent back once more with a note to look for a different cause; a finding the task disputes brings the card at once ([rules](TECHNICAL-GUIDE.md#review-verdicts-and-findings), [rule tests](apps/bridge/src/review-recommendation.test.ts), [panel tests](apps/ui/src/chat/TaskReviewPanel.test.tsx)).
- See when findings you sent were not worked on because the task's turn failed or was stopped, with the reason, and send them again as the same round; a task in Needs you always states a next step, and merging over an open blocker asks first ([rules](TECHNICAL-GUIDE.md#review-verdicts-and-findings), [standing tests](apps/bridge/src/project-chat/send-back-standing.test.ts), [every-state test](apps/ui/src/chat/nextStepCoverage.test.ts), [button and merge-question tests](apps/ui/src/chat/reviewRecommendation.test.tsx); verify with `pnpm review:ui not-worked-on`).
- Have a task you started merged automatically once a review approved its exact commit and its pull request's checks have passed, with holds for UI changes and the Deep lane, one merge at a time per project, and a refusal final for that commit ([rules](TECHNICAL-GUIDE.md#automation), [merge steps](docs/chat.md#99-automation-executor), [rule and executor tests](apps/bridge/src/project-chat/automation.test.ts), [checks reader](apps/bridge/src/sessions/worktree.test.ts), [end-to-end tests with a real remote](apps/bridge/src/project-chat-automation-flow.test.ts)).
- Have a task you started reviewed, its findings sent back and its pull request's conflicts resolved automatically, each by its own setting, off by default: Meridian presses the button the task's screen recommends, says so in the transcript, acts once per state, pauses when you send a message or press Stop, and stops with a reason when it cannot go on ([rules](TECHNICAL-GUIDE.md#automation), [executor](docs/chat.md#99-automation-executor), [rule tests](apps/bridge/src/project-chat/automation.test.ts), [end-to-end tests](apps/bridge/src/project-chat-automation-flow.test.ts)).
- Set automation for the install in Settings → Automation, per project in Settings → Projects → Automation (Use default first), and per task from the line at the top of its Details, which also says what automation is doing, waiting for or why it stopped, with Pause and Resume; a quiet dot marks such tasks in the list and a stopped one is in Needs you with its reason ([on screen](TECHNICAL-GUIDE.md#automation), [controls and line tests](apps/ui/src/automation/automation.test.tsx); verify with `pnpm review:ui automation`).
- Save automation settings for the install, a project and a task, all off by default, and pause automation on one task ([rules](TECHNICAL-GUIDE.md#automation-settings), [routes](docs/chat.md#98-automation-settings-storage-and-resolution-only), [resolution tests](apps/bridge/src/automation-settings.test.ts), [task tests](apps/bridge/src/project-chat-automation.test.ts)).
- Read a review's severity from its colour: red for an open blocker, amber for warnings, in the decision card, the Review badge, the round status and the sidebar row. See the latest round first, and each finding tagged new this round, still open or fixed. [Review colour is severity](TECHNICAL-GUIDE.md#review-verdicts-and-findings); verify with `pnpm review:ui 02-task-review`.
- Re-review only a conflict resolution on an approved task: a **Conflict check** shows the reviewer what was decided in the merge and both sides' changes to the conflicted files, is labelled in Review and the run history, does not count as a round, and restores the approval for that commit. A merge with ordinary commits is reviewed together with them, and a Git without `--remerge-diff` gets a normal review ([rules](TECHNICAL-GUIDE.md#review-verdicts-and-findings), [how it is read](docs/chat.md#92-prompt), [real-repository tests](apps/bridge/src/project-chat/review-resolution.test.ts), [label tests](apps/ui/src/chat/TaskReviewPanel.test.tsx)).
- Detect outdated results, unchanged work and recurring disagreements.
- Recommend a next action using current lane, review, task and conflict evidence.
- When an approved task's pull request has failed checks, see them named with **View failed checks** as the recommended step in place of the merge, on the desktop, in the task's row and in the phone's bar; a conflict message goes once GitHub says the pull request can merge, and a stop for failed checks says when they have passed since ([rules](TECHNICAL-GUIDE.md#failed-checks-and-old-conflict-advice), [rule tests](apps/bridge/src/review-recommendation.test.ts), [screen tests](apps/ui/src/chat/reviewRecommendation.test.tsx), [what the Bridge records](apps/bridge/src/project-chat-pr-checks.test.ts), `pnpm review:ui 33-automation`).
- Post a completed review to an open GitHub PR by explicit choice.

## Publish and finish

[Git lifecycle](docs/chat.md) · [Worktree implementation](apps/bridge/src/sessions/worktree.ts) · [Details rail](apps/ui/src/chat/DetailsRail.tsx)

- See a task's Git details (commits, changed files, unsaved files, how far behind its base it is) without waiting for GitHub: local changes show on the next read, and a pull request's state from GitHub about a second after GitHub answers ([rule](TECHNICAL-GUIDE.md#state-and-recovery), [tests](apps/bridge/src/project-chat-status-read.test.ts), [benchmark](scripts/bench-task-status.mjs)).

- Attempt a task commit at turn end and report uncommitted work.
- [See a refused commit](TECHNICAL-GUIDE.md#task-setup-and-preview) wherever it matters: a red **Commits blocked** callout in Pull Request naming the check that refused and the files left off the branch, the check's full output behind a disclosure, **Commit blocked** on the sidebar row, and **Nothing committed** in place of the empty commit and review wording. **Send to task** drafts the fix request in the composer without sending it, and the task is told about the refusal with your next message. It clears when a commit goes through or the copy has no changes left ([Bridge tests](apps/bridge/src/project-chat.test.ts), [hook detection](apps/bridge/src/sessions/worktree.test.ts), [callout tests](apps/ui/src/chat/TaskReviewPanel.test.tsx)).
- [Answer "OK to commit?"](TECHNICAL-GUIDE.md#task-setup-and-preview) when a task whose tool asks first, or runs in a sandbox, changed a script that runs at a commit: read each changed file after the check that leads to it, see what changed in it, then allow it or ask the task to undo it. Only hooks, the scripts they name and the package scripts they run count, and a tool on automatic approval is not asked about ([detection](apps/bridge/src/sessions/changed-checks.test.ts), [reading commands](apps/bridge/src/sessions/check-commands.test.ts), [which tools](apps/bridge/src/project-chat/tool-access.test.ts)). Check by hand: with a tool on **Ask me**, have a task edit the project's `pre-commit` hook, then allow it; switch the tool to automatic and see a new task's hook change commit unasked; have a task edit a script no hook runs, and see it commit.
- In Celestial and Dusk, compare the frosted Projects pane, Details cards and composer with the [Quick Task pop-out](apps/ui/src/theme/glass.css).
- Details cards sit flush against the right edge. Resize the rail by dragging its left edge or using arrow keys on the focused separator. Double-click to reset its width.
- Inspect the branch, copy, commits, changed paths and outstanding edits inside a collapsible Git details section (collapsed by default behind a compact summary line).
- [Preview a task's web app](TECHNICAL-GUIDE.md#architecture) before shipping: one click runs the project's preview command (or a detected `dev`, `start` or `preview` script) in the task copy on its own free port, with a status pill, a clickable address and the startup output on failure. Verify: [runner tests](apps/bridge/src/project-chat/preview.test.ts), [route tests](apps/bridge/src/features/preview.test.ts), [rail control](apps/ui/src/chat/TaskPreview.test.tsx).
- Stop a preview by hand; closing or merging the task and stopping the Bridge also end it with its whole process tree. Verify: after each, `tasklist` shows none of the preview's process ids.
- Push and open a PR without merging, then view it on GitHub.
- Ship and squash-merge directly or merge an existing PR.
- Undo a shipped PR in one click (with confirmation) via a clean revert PR, or open a conflict-resolution task on a `revert/*` branch when newer commits conflict.
- Queue overlapping merges and warn when a review is still running.
- Synchronize with the base and identify conflicts and remaining files.
- Request conflict resolution and follow each stage as it is confirmed: starting, merging, files left, resolved, commit and push ([how each stage is confirmed](docs/chat.md)).
- [Notice a pull request opened or merged outside Meridian](TECHNICAL-GUIDE.md#architecture), also for a task that never had one: looked up by the task's branch when the task is opened or refreshed, before Run Review, Open PR and Ship & Merge, and by the sweep. An open one becomes the task's; a merged one whose head is the branch tip lands the task (Merged, with its number, no review or merge buttons); a merged one that left commits out keeps the task open and lists them. A fork's pull request with the same branch name is ignored, and a missing or signed-out `gh` changes nothing ([Bridge tests](apps/bridge/src/project-chat-task-truth.test.ts), [card tests](apps/ui/src/chat/TaskBranchStates.test.tsx)). Verify: push a task's branch and squash-merge it with `gh` by hand, then open the task.
- [See when a task's copy is not on its branch](TECHNICAL-GUIDE.md#architecture): the Pull Request and Review cards name the branch it is on (or a detached HEAD). The sidebar row says **Copy off its branch** and the recommendation says to return it, neither naming the branch; all four agree on the commit count; Run Review, Open PR and Ship & Merge are refused with the same sentence. **Return to task branch** switches it back on a click, and is refused while the copy has uncommitted changes or commits no branch holds ([Bridge tests](apps/bridge/src/project-chat-task-truth.test.ts), [card tests](apps/ui/src/chat/TaskBranchStates.test.tsx); `pnpm review:ui off-branch`).
- Advance a clean main checkout when possible; report partial landing or cleanup. Meridian's own served checkout is left for its updater.
- Clean up merged working copies and branches while keeping read-only task history.
- Recognize generated cache files (ignored or untracked during landing), honor per-project merge-only `cleanup_extra_paths` in `meridian.yaml`, backfill missing merged PR head SHAs, handle Windows long paths, surface exact retained paths or Git errors and retry cleanup after interruptions.
- Close a task with checks for outstanding work, unique commits, processes and ignored files ([sweep tests](apps/bridge/src/sessions/sweep.test.ts), [process-list tests](apps/bridge/src/sessions/worktree.test.ts)).

## Operate terminals

[Terminal architecture](docs/terminals.md) · [New terminal](apps/ui/src/mc/NewTerminalDialog.tsx) · [Terminal controls](apps/ui/src/mc/terminal/TerminalChrome.tsx)

- Start a shell or one of six coding tools in a project or live task without another branch. Settings → Projects → Workspace chooses the [Shell program](docs/terminals.md#shell-programs) for New Terminal. Options include Command Prompt, Windows PowerShell, PowerShell 7, Bash and WSL.
- Select supported models, accounts and the remembered Codex Fast preference at launch. Pickers offer [only the newest model of each family](docs/providers.md#models), and saved choices follow their family.
- Open several tiles in one folder and arrange them into a responsive grid.
- Switch workspaces and return to existing terminals or recent conversations.
- Open a desktop app on the host from the foot of the rail: a button for each installed app and none for the rest, with the reason shown when one does not open ([rules](docs/terminals.md), [component tests](apps/ui/src/mc/AppButtons.test.tsx)).
- Observe another terminal read-only, then explicitly take over input.
- Copy selections, interrupt with no selection, paste text or supported images and use right-click.
- Search scrollback with Ctrl/Command+Shift+F, match case and step with Enter or Shift+Enter.
- Export available scrollback as text.
- Reattach after stream disruption and distinguish a dead process from a lost connection.
- See a program's exit as it happens, with its last output complete; a notice that output was cut appears only when some was ([natural exit](docs/terminals.md#close-and-exit), [exit tests](apps/runtime/src/pty/tests/exit.rs), [benchmark](scripts/bench-terminal-exit.mjs)).
- Keep a program running at full speed when the page showing its terminal has frozen or its device is asleep; the page shows the current screen when it wakes, and a page that is only slow still misses nothing ([flow control](docs/terminals.md#stream), [reader tests](apps/runtime/src/pty/tests/reader.rs), [benchmark](scripts/bench-frozen-viewer.mjs)).
- Restart with launch choices, retry or respawn a failed tile, or close its process.
- Reconnect to running terminals on reload. After a host restart, open new terminals explicitly.

## Manage providers and usage

[Providers](docs/providers.md) · [Accounts](apps/ui/src/settings/AccountSettings.tsx) · [Fleet](apps/ui/src/fleet/FleetPanel.tsx)

- Add, rename, remove, sign in and verify Claude and Codex accounts in **Settings → Accounts**. Removal identifies terminal profiles that must switch accounts first.
- One account choice per provider serves every project: chats, tasks, plan steps, reviewers and the quick planner all run on the account selected in Settings → Accounts, and a project cannot set its own ([rule](TECHNICAL-GUIDE.md#project-defaults), [tests](apps/bridge/src/project-chat-accounts.test.ts)).
- Choose a primary and order fallbacks for automatic rollover. **Make primary** keeps the previous verified primary as first fallback (never silently dropping it to **Manual only**) and confirms that every project uses the new primary from the next message. Keep other accounts **Manual only**: they are never used automatically ([UI tests](apps/ui/src/settings/AccountSettings.test.tsx)).
- Carry on by itself when the account in use cannot serve a request (usage limit, refused payment or ended subscription, expired login): the same chat turn, task, plan step, quick plan or review continues on the next available account with one notice, no resend and no pause; when no account is left it stops once, naming each account and why ([rule](TECHNICAL-GUIDE.md#architecture), [classifier tests](apps/bridge/src/project-chat/account-failure.test.ts), [rollover tests](apps/bridge/src/project-chat-accounts.test.ts)).
- See which account is in use now per provider (and why in plain words when rolled over), the rollover order and whether any fallback is available, and each account's real state (**Ready**, **Limit reached** with reset time, **Payment refused**, **Signed out**); with automatic fallback, a new turn [rechecks a failed primary sign-in](apps/bridge/src/project-chat-accounts.test.ts) and waits at most two seconds per shared check. **Verify**, or choosing it as primary again, tries it once more ([enrollment tests](apps/bridge/src/account-enrollment.test.ts), [sign-in check rules](TECHNICAL-GUIDE.md#architecture), [round tests](apps/bridge/src/account-check-round.test.ts), [UI tests](apps/ui/src/settings/AccountSettings.test.tsx), `pnpm review:ui 39-settings-accounts 39b-phone-settings-accounts`).
- Check installation and saved sign-ins for OpenCode, Grok, Antigravity and Muse, and see each CLI’s sign-in command.
- Inspect the GitHub CLI connection under **Accounts → Integrations** and rescan after sign-in.
- Inspect quota windows, reset times, unknown values and refreshed usage. This is the account's allowance; one conversation's context window is the ring in its composer ("Chat and steer work").
- See the last quota figures immediately after a restart. The amber age stays visible if a provider fails, with the oldest stale reading shown in the strip and each account's age in its details ([rules](docs/providers.md#usage), [Bridge tests](apps/bridge/src/usage/roster-last-reading.test.ts), [strip tests](apps/ui/src/mc/UsageStrip.test.tsx)). Verify with `node scripts/bench-usage.mjs` and `pnpm review:ui usage`.
- Read and update revisioned launch profiles and derived policy (API).
- Discover tool models and provider catalogs with stale and unavailable states.
- Save start and stop commands, a group and a conflict port for models on a server that runs one model per process, then pick them like any other local model; commands are saved only from a browser on this computer ([rules](docs/providers.md#local-models), [engine tests](apps/bridge/src/local-models/managed.test.ts), [route tests](apps/bridge/src/features/local-model-commands.test.ts), [editor tests](apps/ui/src/settings/LocalModelCommands.test.tsx)).
- Pick a local model in any model picker from the **Local** group under OpenCode (by server, with loaded, not loaded, server offline or cannot swap beside it). The chat's model picker also says what the pick will unload and load and shows the swap on the row; the other pickers are plain lists with the state word only; manage servers in **Settings → Local models**: add, edit and remove endpoints, unload a model, rescan and set one model per server ([rules](docs/providers.md#local-models), [picker tests](apps/ui/src/chat/ChatModelPicker.local.test.tsx), [Settings tests](apps/ui/src/settings/LocalModelsSettings.test.tsx)).
- Run a chat, task, plan step, review or OpenCode terminal on a model from a local server, and save one as the OpenCode default; it stays selectable while its server is off, has no account or quota and is never the automatic reviewer ([rules](docs/providers.md#local-models), [config tests](apps/bridge/src/local-models/provider.test.ts), [chat tests](apps/bridge/src/project-chat-local-providers.test.ts)).
- Detect model servers running on this computer (Ollama, LM Studio, llama.cpp, vLLM and other OpenAI-compatible servers) and list their models with loaded state and context size; save extra endpoints (API, [rules](docs/providers.md#local-models), [tests](apps/bridge/src/local-models/service.test.ts)).
- Load, swap and unload a model on a local server: plan then apply with a token, one model per server by default, refused while one of Meridian's turns runs on a model that would be unloaded; a turn on a model that is not loaded loads it first and shows the phases in its chat (API, [rules](docs/providers.md#local-models), [engine tests](apps/bridge/src/local-models/lifecycle.test.ts), [chat test](apps/bridge/src/project-chat-local-models.test.ts)).
- Refresh Codex inventory by account and choose supported model variants.
- Compare and change model and effort defaults by CLI in the [Defaults grid](apps/ui/src/fleet/FleetPanel.tsx) while preserving independent overrides.
- See when models were last refreshed and whether any installed CLI has an update before refreshing.
- Reconcile superseded models and inspect recent changes.
- Check installed CLI versions, update one or all eligible CLIs with a newer version and reconcile uncertain results. After a failed update with an unknown latest version, use **Refresh versions** to check whether you can retry.
- Update a CLI while it is in use, without closing anything: Claude and OpenCode are staged, checked (starts, version, same signer) and swapped in under running sessions, which keep the old version; a failure or a stopped Bridge puts the old version back ([rules](docs/providers.md#cli-updates), [swap tests](apps/bridge/src/cli-swap.test.ts), [tests with a running program](apps/bridge/src/cli-staged-update.test.ts)).
- Update a CLI that needs a free moment (Codex, and the tools with their own updaters): the row names the program using it and keeps its button, **Update when free** downloads and checks first and then waits in view, with **Cancel**, for running replies, plan steps and reviews, terminal tiles and outside programs; new turns of Meridian's own wait only while nothing else is in the way ([in-use tests](apps/bridge/src/cli-updates-in-use.test.ts), [chat hold tests](apps/bridge/src/project-chat-cli-update-hold.test.ts), [naming tests](apps/bridge/src/cli-update-providers.test.ts)).
- See only the CLIs with an update, a running or waiting update or a failure in the updates pop-up, with a badge that equals the list; verify with `pnpm review:ui cli-updates` ([pop-up tests](apps/ui/src/chat/UpdatesIndicator.test.tsx)).
- Surface new models and CLI updates separately from Meridian releases: the button's number is CLI updates only, and new models are a dot and a heading of their own. Mark models seen for every device at once ([rules](TECHNICAL-GUIDE.md#browser-behavior), [store and route tests](apps/bridge/src/seen-models.test.ts)).
- Open the updates list on a phone as a sheet above the bottom bar, with finger-sized buttons that each say what they did; verify with `MERIDIAN_REVIEW_DEVICE=phone pnpm review:ui phone-updates`.

## Diagnose, maintain and update

[Operations](TECHNICAL-GUIDE.md#updates-and-service-boundaries) · [Diagnostics](apps/ui/src/diagnostics/) · [Cleanup](apps/bridge/src/sessions/sweep.ts)

- Check [System Health](TECHNICAL-GUIDE.md#diagnostics) for service failures and version differences. Expand **Support Details** to inspect builds, probes, freshness and lifecycle or copy a sanitized support bundle.
- See open terminals, running task previews with their listening ports and the ten most recent errors since the Bridge started.
- Compare [recorded token usage](TECHNICAL-GUIDE.md#recorded-token-usage) for today, 7 days, 30 days or all time by provider/model and project, including reported input, output and cached reads.
- Measure task storage by project and warn on low free space with remembered dismissal.
- Sweep all tasks or one project and inspect reclaimed space and skipped work.
- Reconcile task folders on startup and periodically, retaining uncertain work.
- Prune eligible idle build caches and opt into additional directory names per project.
- Opt into shared Rust compilation caching for supported child launches.
- Select Stable or Main and compare checkout position against both channels. [Check for updates](USER-GUIDE.md#update-meridian-itself) and inspect the target before applying it ([updater tests](apps/bridge/src/app-updater.test.ts)).
- Check for Meridian updates and inspect target, notes, restarts and work in flight. Checks run every 5 minutes, on returning to the page and when a task merges.
- Receive merged changes to Meridian itself as **Update available**, never as a silent pull and rebuild; a checkout moved ahead of the running build is still offered. Verify with the [updater](apps/bridge/src/app-updater.test.ts) and [landing](apps/bridge/src/project-chat.test.ts) tests.
- Apply a rechecked update or explicitly switch back to a release when eligible.
- Identify changed layers after a landing and coordinate builds and pending actions.
- Reload the UI, or separately confirm Runtime replacement. A Bridge restart [waits only for Project Chat, reviews and pull request steps](TECHNICAL-GUIDE.md#updates-and-service-boundaries), named in the banner; running tasks and plan steps are cut off and resume ([deploy](apps/bridge/src/post-merge-deploy.test.ts), [resume](apps/bridge/src/project-chat-restart-resume.test.ts) and [banner](apps/ui/src/DeployBanner.test.tsx) tests).
- Have an update or restart bring a service back however it was started: through its scheduled task, or directly when there is none, on whichever Node.js is installed ([rules](TECHNICAL-GUIDE.md#updates-and-service-boundaries); run `python -m unittest discover -s scripts/pm -p "service_*_test.py"`).
- Have a Bridge that its launcher started restart in about a second, see an outage notice during a build or restart, and check `bridge-restart.log` for failed starts ([rules](TECHNICAL-GUIDE.md#updates-and-service-boundaries); [helper](apps/bridge/src/launcher-restart.test.ts), [launcher](scripts/pm/service_launcher_test.py) and [banner](apps/ui/src/DeployBanner.test.tsx) tests).
- Optionally [start Meridian at sign-in](USER-GUIDE.md#start-meridian-at-sign-in) with `scripts\install-services.ps1`, and remove the tasks again with `-Remove`.
- Inspect, retry or dismiss build errors and recheck running versions.
