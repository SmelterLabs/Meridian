# Task sessions, project chat and the review engine

This chapter describes how the Bridge runs conversations with coding CLIs, turns them into isolated
tasks, ships and lands their pull requests, reviews them with a second model, and rebuilds Meridian
itself after a landing. See the [architecture overview](../TECHNICAL-GUIDE.md#architecture) for the
service boundaries and the [user guide](../USER-GUIDE.md#review-a-change) for the workflow.



## 1. Module map

| Module | Owns |
|---|---|
| [`features/project-chat.ts`](../apps/bridge/src/features/project-chat.ts) | HTTP edge for `/project-chat/*` (except review): auth, method check, body size limits, registry-key lookup, request validation, error envelope. |
| [`features/review.ts`](../apps/bridge/src/features/review.ts) | HTTP edge for `/review/settings` and `/project-chat/review*`; wires `TaskReviewRunner` to `ProjectChat` through five callbacks. |
| [`features/deploy.ts`](../apps/bridge/src/features/deploy.ts) | HTTP edge for `/deploy/*`. |
| [`features/preview.ts`](../apps/bridge/src/features/preview.ts) | HTTP edge for `/project-chat/preview/*`; owns the `PreviewRunner` and registers it with `ProjectChat` as the task preview stopper. |
| [`routes-table.ts`](../apps/bridge/src/routes-table.ts) | `PROJECT_CHAT_PATHS`, `REVIEW_PATHS`, `PREVIEW_PATHS`, `DEPLOY_PATHS` and their methods. A path missing here answers 404 even if a handler exists. |
| [`project-chat.ts`](../apps/bridge/src/project-chat.ts) | `ProjectChat`: conversations, turns, briefings, auto-titles, end-of-turn commit, pull requests, Ship & Merge, landing, task create/start/close, interrupted-state settlement, idle-driver eviction, idle build-cache pruning. |
| [`project-chat/context-brief.ts`](../apps/bridge/src/project-chat/context-brief.ts) | Quick Task byte limit and formatting, and helpers for `conversationHandoff`. |
| [`project-chat/store.ts`](../apps/bridge/src/project-chat/store.ts) | `ProjectChatStore`: metadata index plus one transcript file per session; legacy migration; crash recovery of running tool rows. |
| [`project-chat/cli-drivers.ts`](../apps/bridge/src/project-chat/cli-drivers.ts) | `ClaudeDriver`, `CodexDriver`, `AcpDriver` behind one `ChatDriver` interface. |
| [`project-chat/edit-text.ts`](../apps/bridge/src/project-chat/edit-text.ts) | Reading the file an edit names for its row's diff, and which paths are never opened (§5, step 9). |
| [`project-chat/acp.ts`](../apps/bridge/src/project-chat/acp.ts) | CLI spawning, `JsonRpcStdio`, process-tree termination, CLI diagnostic sanitising, error types. |
| [`features/visual-proof.ts`](../apps/bridge/src/features/visual-proof.ts), [`project-chat/visual-proof.ts`](../apps/bridge/src/project-chat/visual-proof.ts) | HTTP edge for `/project-chat/visual-proof*` and the turn-end take-in; `VisualProofStore` owns each task's drop folder (`MERIDIAN_VISUAL_PROOF_DIR`), checks the PNG files the task's session saved there and keeps them with a manifest. Nothing is run. Rules are in the [technical guide](../TECHNICAL-GUIDE.md#architecture). |
| [`project-chat/preview.ts`](../apps/bridge/src/project-chat/preview.ts) | `PreviewRunner`: preview command validation and detection, port selection, readiness, log tail, supervisor process, teardown. Rules and reasons are in the [technical guide](../TECHNICAL-GUIDE.md#architecture). |
| [`project-chat/review.ts`](../apps/bridge/src/project-chat/review.ts) | `TaskReviewRunner`: review runs, follow-up questions, prompt building, verdict parsing, integrity checks, per-task review files. |
| [`review-settings.ts`](../apps/bridge/src/review-settings.ts) | Reviewer ranking, author exclusion, fallback ladder, `review-settings.json`. |
| [`project-chat/draft-dependencies.ts`](../apps/bridge/src/project-chat/draft-dependencies.ts) | Draft prerequisites (`--after`, `--condition`, first-line dependency statements), and the saved change from waiting to ready. |
| [`sessions/merged-base.ts`](../apps/bridge/src/sessions/merged-base.ts), [`sessions/origin-branch.ts`](../apps/bridge/src/sessions/origin-branch.ts) | The base branch as `origin` has it now, and whether it holds the work a draft waited for. |
| [`project-chat/recover-titles.ts`](../apps/bridge/src/project-chat/recover-titles.ts) | One-time recovery of numbered task titles on a clean index load. |
| [`project-chat/stream-heartbeat.ts`](../apps/bridge/src/project-chat/stream-heartbeat.ts) | Blank-line keep-alive on NDJSON streams. |
| [`sessions/worktree.ts`](../apps/bridge/src/sessions/worktree.ts) | Every git, `gh` and filesystem operation on a task copy: naming, create, commit, push, PR, merge, sync, close checks, removal, cache pruning, process probes. |
| [`sessions/sweep.ts`](../apps/bridge/src/sessions/sweep.ts) | `TaskWorktreeSweeper`: periodic reconciliation of the task home with the store and GitHub. |
| [`task-disk.ts`](../apps/bridge/src/task-disk.ts) | `TaskDiskMonitor`: drive free space and cached per-project task-copy sizes. |
| [`post-merge-deploy.ts`](../apps/bridge/src/post-merge-deploy.ts) | `PostMergeDeploy`: builds UI/Bridge after a landing in Meridian's own checkout, queues Bridge restarts, Runtime swap on request. |
| [`../shared/contracts/project-chat.d.ts`](../shared/contracts/project-chat.d.ts), [`../shared/contracts/review.d.ts`](../shared/contracts/review.d.ts) | Wire types shared with the UI. |
| [`../shared/task-preview.js`](../shared/task-preview.js), [`../shared/review-recommendation.js`](../shared/review-recommendation.js), [`../shared/task-turn.js`](../shared/task-turn.js) | Title preview and numbered-step parsing; send-back header, reviewer recommendation guard and next-action rule; whose turn a task is. |

Wiring is in [`server.ts`](../apps/bridge/src/server.ts): `activeWork = projectChat.activeTurns + review.activeRuns`
feeds `/health.chatTurns` and `/deploy/status.chatTurns`. `restartBlockers` (`projectChat.restartBlockers`
plus `review.activeRuns`) is what `PostMergeDeploy` waits on, and feeds `/deploy/status.restartBlockers`
and `/health.restartBlocking` (§11). `ProjectChat` calls `deploy.onChatIdle` whenever a turn or a parallel
plan step ends, and `TaskReviewRunner` when its count reaches zero; the sweeper and the manual
cache sweep are exposed through [`features/diagnostics.ts`](../apps/bridge/src/features/diagnostics.ts).

## 2. Session kinds and keys

A session is one row in the index, keyed by `storeKey(project, session)`:

| Kind | Key | Folder the CLI runs in | Worktree | Auto-commit / PR |
|---|---|---|---|---|
| Project chat (`session = "main"`) | `<project key>` | project folder | no | no |
| Extra project-chat tab (`kind: "project-chat"`, id `chat-<8hex>`) | `<project>\u0000<id>` | project folder | no | no |
| Draft (`draft: true`, id `draft-<8hex>`) | `<project>\u0000<id>` | none (no CLI) | no | no |
| Task (`kind: "task"`, id = random UUID) | `<project>\u0000<id>` | `<task home>/<project>/<slug>-<id8>` | branch `task/<slug>-<id8>` | yes |

`isTask`, `isDraftRow` and `isProjectChatRow` decide the kind from the row. A row with `creating` set, or
with `closing` set by something other than a close running now, is none of them: it is hidden from
lists and answers 404.

The task home is `MERIDIAN_TASK_HOME` (absolute, else startup fails in
[`config.ts`](../apps/bridge/src/config.ts)) or `tasks` inside the application data directory. Task creation is refused
with 409 when `<task home>/<project>` would lie inside any registered project's folder
(`assertTaskHomeOutsideProjects` in the feature).

## 3. Storage

### 3.1 Chat index and transcripts

* `project-chat.json` (app data): `Record<storeKey, PersistedSessionMeta>`; never contains messages.
  Capped at `MAX_INDEX_BYTES` (32 MiB); a save over the cap returns `false`.
* `project-chat-messages/<transcriptFileName(key)>.json`: last `MAX_PERSISTED_MESSAGES` (200)
  messages of one session. Ceiling `MAX_SESSION_TRANSCRIPT_BYTES` (16 MiB); images evicted oldest-first
  (by `imageOrder`) past `MAX_SESSION_IMAGE_BYTES` (8 MiB).
* **A task's requests outlive its messages** ([`requests.ts`](../apps/bridge/src/project-chat/requests.ts)). A
  reviewer judges the work against the request the task began with, and that message leaves a long
  conversation with the other old ones. `ProjectChatStore` therefore notes every request at each save and
  `requests(key)` answers from that record, never from the messages still held. It keeps the opening request
  whole and the later ones at ≤2 000 chars each and 12 000 together; past that the oldest later ones go and
  are counted (`dropped`). When the saved messages no longer say all of it, the transcript file begins with
  one entry of the role `requests`, which every reader of messages skips, older versions included.
  * *A lost beginning is said, not filled in.* A file without that entry vouches for its first message only
    while it is short of both ceilings. At either ceiling, or when the file is missing or cannot be read, the
    record is `openingLost`, and no later message ever becomes the opening one.
  * *What Meridian wrote is not a request:* findings (`reviewId`), failed checks, a refused commit and the
    pull request turn (`automatic`), and the Resume button's line. Messages from before the marks are known
    by their fixed words. A plan step counts without the rules Meridian puts around it, and retried steps are
    deduplicated by `[Plan Step k/N: ...]`.
  * *Grouped Plan Runs:* `ProjectChatStore.requests(key)` merges the saved `row.plan` through `planRequests`
    so every step that ran (sequentially or in a parallel wave, including plans saved before this change) is
    included once in step order ahead of any follow-up user messages, within the same 2 000 / 12 000 char
    limits and `dropped` accounting.
  * Tasks only. Nothing reads a Project Chat's requests, and Clear chat must leave nothing behind.
* All writes are temp-file-plus-rename. An empty transcript deletes its file.
* `loadedCleanly` is true only when an existing index parsed with zero dropped rows; it is set once at
  first load and never upgraded by later saves. The sweeper relies on that.
* Legacy single-file stores with inline `messages` migrate on first load: every transcript file is
  written first, the index is rewritten only if all succeeded.
* `recoverOrphanedRunningTools` runs on every first read of a transcript: `running`/`pending` tool rows
  become `interrupted`, a restart notice is appended once, and `reviewer-pending` notices become
  `reviewer-error`.
* `resumeOnRestart` and `restartResumed` mark work a Bridge stop cut off (§5.3). A plan saved as
  `running` is read as `paused` and, unless the task is finished or was already resumed, marked `"plan"`.
* A draft may hold a `quickContext` flag (§8.5). Legacy `draftContext` text becomes an opt-in flag on load.
* `refreshDraftWaits` runs on every index save and delete, so draft prerequisite evidence is refreshed
  in the same write that changes a PR state or removes a row.

* `project-chat-earlier/<transcriptFileName(key) without .json>/<id>.json`: one file per earlier session
  of a Project Chat (§5.4), in the transcript's own format and under the same ceilings (so the last 200
  messages of a longer conversation, as a restart would have left it). The row's `earlier`
  list (`{ id, endedAt, messageCount, model? }`, oldest first, at most `MAX_EARLIER_SESSIONS` = 200) is the
  only way to a file: `readEarlier` turns an id into a path only when the row lists it. Closing the
  chat deletes the folder with its transcript (`deleteTranscriptFile`).

In memory, a live conversation holds up to `MAX_MESSAGES` (800) messages and `MAX_HISTORY` (2 MiB of
text, counted in characters) plus 8 Mi characters of images. When a new message pushes the live
history over either the message or text ceiling, `trimHistory` cuts it back to `HISTORY_TRIM_TO`
(three quarters: 600 messages and 1.5 MiB of text) of both ceilings and publishes one full
`snapshot`, because the stream has no event that drops an older message; the next messages stay
under both ceilings and go out as small `message` events again instead of sending the whole
transcript on every update ([trim tests](../apps/bridge/src/project-chat-history-trim.test.ts)).
When large messages make 1.5 MiB hold fewer than 200 messages, `savedCarry` holds the dropped
older rows that still fit within `MAX_PERSISTED_MESSAGES` (200) and `MAX_HISTORY` (2 MiB) so the
saved transcript on disk is unchanged, and completion or async diff updates for a tool row cut out
of live `messages` are not published to open streams.
Images past the 8 Mi-character budget are still evicted oldest-first without dropping their
messages. Idle eviction keeps that live transcript in `evictedTranscripts` (bounded by
`MAX_PROJECTS` = 48) so reopening does not truncate to 200.

### 3.2 Review history

* `task-reviews/<reviewFileName(key)>.json`: newest-first array of at most 5 `TaskReviewRun`s,
  16 MiB cap. Over the cap, tool transcripts of older rounds go first, then oldest screenshots, then the
  latest round's tool transcript; verdicts, findings and send-back fields are never dropped.
* `task-review-summaries.json`: small `(mtimeMs, size)`-validated summary sidecar mirrored atomically
  from settled per-task review files so cold Bridge starts avoid re-reading every full review history.
  In-progress runs (`running` / `followUpRunning`) are excluded so restarts always recover from the
  per-task file; any mismatch, deletion or corruption falls back to reading that per-task file.
* Caches: full histories (LRU 16); small per-task list caches — latest-run summaries, negative cache
  of unreadable files keyed by `(mtimeMs, size)`, freshness, lane, comparison and head caches — each
  bounded at `MAX_PER_TASK_CACHE_ENTRIES` (50,000) so polls past 512 tasks never evict and re-read
  every file. Cold starts warm summaries asynchronously (`warmSummaries`) before building session rows.
* A corrupt file is renamed to `<name>.corrupt-<ms>` before the first new write. A file that
  cannot be read for another reason (a locked file, usually) is not written over: the run is kept in
  `unsavedRuns`, apart from the history cache, because one run is not the history. It is shown with
  `historyUnavailable`, and the next read or save that reaches the file puts the two together, numbers
  the run after the earlier rounds and writes them. A Bridge that stops before then loses that run, and
  keeps the earlier rounds. The same holds for a corrupt file that could not be renamed, and, without the
  `historyUnavailable` mark, for a write that failed. A look at the task tries the file again at most
  every five seconds (`UNSAVED_RETRY_MS`). Only a file that is not there counts as no history.
* On load, a run left `running` becomes `failed` ("Interrupted by Bridge restart.") or, when it already
  has a verdict, `completed` with an error; `followUpRunning` is cleared with an error.
* Legacy `task-reviews.json` migrates per task and is removed only when every task migrated.
* `review-settings.json`: `rankedModels`, `excludeAuthorProvider` (default true), `verifyUiByDefault`
  (false), `uiVerifyMode` (`visible`), `instructions`, and `automation` (the seven
  install-wide automation settings, §9.8).

### 3.3 Other files

* `deploy-pending.json`: UI and Runtime pending counts and the last built UI commit. The Bridge count
  is never persisted.
* `<task home>/.meridian-owner`: the data folder of the Bridge that owns the task home, written once on
  the first task creation (`claimTaskHomeOwnership`, exclusive create). Never auto-claimed by a sweep.
* `project-chat-draft-files/`: checksummed attachment bundles for saved drafts, named by the same project and session key as transcripts.
* `push-notifications.json`: this install's push keys, the devices that asked for notifications, and per project
  which tasks were waiting at the last look ([4.2](#42-notifications-notifications)). Private: never logged,
  and no route answers a device's address or keys.
* `chat-uploads/turn-*`: per-turn temp folder for attachments that must be on disk (non-images, and
  every attachment for Codex); removed when the turn ends.

## 4. Streams and events

`GET /project-chat/stream?project&session[&recover=1]` and `GET /project-chat/review/stream` are UTF-8
NDJSON with `TCP_NODELAY`, `flushHeaders()`, and a blank-line keep-alive every 5 s that is skipped while
earlier data is queued. Each stream begins with a full snapshot, so reconnecting the reader does not require resubmitting a message.

**A saved chat is shown before its CLI is up.** Codex and the ACP CLIs must be started, shake hands and
resume their session before `open()` returns; Claude Code's process starts with the first message. So when a
chat that has been saved, is doing nothing (no turn, no model change, no close) and has no live CLI is
opened on one of the former, `stream()` writes the conversation as it was saved (`savedSnapshot`: the
transcript, the model and effort the start will use, the context reading saved with the session it will
resume) and only then starts the CLI (`openBehind`). The chat becomes live in place; a message sent
meanwhile waits on the same start. When the CLI is up, a stream that was sent the saved conversation is not
sent the transcript a second time (`publishLive`): it is sent only what the live conversation adds
(`addedByStart`), as events the page already takes, a `message` for each line the start wrote (an account
notice, for example), a `model` event for a changed model or effort and a `context` event for a changed
reading, and nothing at all when the two are the same. `state.behind` holds what those streams were sent;
a turn starting is followed on it, and any other event to every stream ends it. A stream that was not sent
the saved conversation, and every stream when the live conversation differs in any other way (a message
that is not the same, another model list, an approval), is sent the whole snapshot as before. A
start that fails is published as an `error` event carrying what the CLI said, the chat stays as shown, and
its next message or Reconnect starts the CLI again; a turn that was waiting on the start reports the
failure itself, so it is said once. Everything else waits for `open()` as before, and a failure there is
the response to the request: a chat never saved, a saved model that is no longer offered (`open()` picks its
successor), a chat with a turn or an edit under way, and Reconnect (`recover=1`). Reason: reading a task
must not cost a process start and a session resume, which take from a fraction of a second to several
seconds and never end for a CLI that hangs.

On both transports, `images=ref` applies from the first saved snapshot through the live reply. The image
route can read the saved bytes while the CLI is starting. Other readers still receive inline images.

Either stream can also be read over a WebSocket: `GET /live-ws?ticket=<one-time ticket>&path=<route and query>`
([`live-stream-ws.ts`](../apps/bridge/src/live-stream-ws.ts)), with a ticket from `POST /ws-ticket`. Close code
4401 means the browser's session has ended. The first frame is text, `{"status":200}` or
`{"status":<n>,"body":"<the JSON body of the refusal>"}` followed by a close; after a 200 every chunk of the
stream is one binary frame carrying the same bytes as the HTTP body, keep-alive lines included. The page
uses it on HTTP/1.x, where each open stream would otherwise hold one of the browser's six connections per
host, and falls back to the GET when the socket cannot be opened. Only these two routes can be named.
`?probe=1` in place of `path` is answered `{"status":204,"body":""}` and closed: the page uses it to learn
that a WebSocket reaches the Bridge again and then moves its fetched streams back onto sockets.

`GET /project-chat/review` and `GET /project-chat/review/stream` take `&transcript=lazy`: every snapshot then
comes without the reviewers' own transcripts (`TaskReviewRun.messagesOmitted` counts what was left out of
each run and `messagesOmittedKey` fingerprints it; `latest` is null and the newest run is `history[0]`), and
`GET /project-chat/review/transcript?project&session&review` returns one run's messages. Without the
parameter both answer whole. The rules are in the technical guide, "The Review section reads a review
history without the reviewers' transcripts".

A Project Chat's snapshot also carries `earlier`, the list of its earlier sessions (§5.4), when it has any;
`GET /project-chat/earlier?project[&session]&id` returns `{ ok, messages }` for one of them.

**Images go to the page by reference.** A conversation holds each image whole, as base64 text: that is what
is saved and what the CLI is given, and none of it changes. A stream opened with `images=ref` (the page
always asks) is sent, in place of that text, `{ name, mediaType, bytes, id, url }` for each image
(`ProjectChatImageRef`; `imagesByReference` in [`project-chat.ts`](../apps/bridge/src/project-chat.ts)).
`id` is the SHA-256 of the image's bytes and `url` is
`GET /project-chat/image?project[&session][&earlier]&id`, which returns the bytes. The reason: every stream
begins with the whole conversation, so with images inline every open, reconnect and task switch downloaded
all of them again (about 8 MB for twenty screenshots), and a page that sent a photo received the whole photo
back before its own message showed. The rules:

* **Opt-in per reader.** A stream or a `GET /project-chat/earlier` that does not send `images=ref` gets
  every image whole, as before, so an older page keeps working; a page talking to an older Bridge is sent
  images whole and draws them the old way. `publish` writes each event once per form in use. An image whose
  type is not one of the four a message can carry (only possible in an old transcript) stays whole.
* **The image route admits who the conversation admits.** It is one of the `/project-chat` GET routes, so
  it has the same token and origin rules. It searches only the conversation the request names (its live
  messages, or its saved transcript, or the one earlier session named by `earlier`), so an id from another
  project, task or session answers 404, and so does an id that is not 64 hex digits (400). Reading an image
  starts no CLI.
* **Kept by the browser, never by a shared cache.** The answer carries
  `Cache-Control: private, max-age=31536000, immutable` and an `ETag`: an id always names the same bytes, so
  the browser that asked may keep them for good and a reload reads nothing again. `private` is what stops a
  proxy or any cache shared between people from keeping a copy. Errors carry no cache header.
* **A deleted conversation stops answering; a browser's copy does not go with it.** Closing a task or a
  Project Chat tab deletes its conversation, and the route answers 404 for its images from then on (a
  cleared chat's images answer only under their earlier session; a merged task keeps its conversation, so
  its images keep answering while it is listed). A browser that already read a picture keeps its own copy
  in its cache until that cache drops it or is cleared: nothing the Bridge does can remove it, and a page
  can no longer be led to show it, because no listed conversation refers to it. This is deliberate. Asking
  the browser to check each picture on every page load would not remove the copy either, and would add a
  request per picture per load; clearing the site's whole cache on a close would throw away the app's own
  files in that one browser and leave every other browser untouched.
* **An image past the budget.** When the image budget (§3.1) drops an image, the page is sent a fresh
  snapshot without it, exactly as before, and the route answers 404 for its id from then on. A page that
  still holds the old reference shows "Image no longer kept" in the thumbnail's place.
* **The page reads each image once.** [`chatImages.ts`](../apps/ui/src/chat/chatImages.ts) keeps what it
  has read by id for the life of the page (up to 64 MB, letting go only of pictures no open transcript
  shows), so a task opened again draws its pictures at once. A read that fails is tried twice more (after
  1 s and 3 s); then the thumbnail's place says "Couldn’t load image" and a click tries again, which brings
  back every copy of that picture on screen, since one id is one picture. The page that
  sends a file keeps its own copy under the same id, so it does not download its own photo (the browser's
  SHA-256 exists only on a secure page; elsewhere the photo is read back like any other).

The page's stream reader (`ChatLineReader` in [`chatClient.ts`](../apps/ui/src/chat/chatClient.ts)) looks
for a line end only in the chunk that just arrived. A snapshot is one line, and joining and splitting
everything received so far on each chunk cost time in proportion to the square of its length.
Verify with the [reference tests](../apps/bridge/src/project-chat.test.ts) (`images by reference`), the
[page's image tests](../apps/ui/src/chat/chatImages.test.tsx), the
[reader tests](../apps/ui/src/chat/chatClient.test.ts) and
[the chat-images benchmark](../scripts/bench-chat-images.mjs).

Chat events (`ProjectChatEvent`): `snapshot`, `message` (`append` sends only the new suffix; `replace`
the whole message), `model`, `title`, `turn` (`running` → `interrupting`? → `finished` | `interrupted` |
`failed`), `permission`, `error`. A stream whose unsent buffer exceeds 16 MiB is destroyed
(`publish`). At most 8 streams per session (`MAX_STREAMS`, 429).

With `planSteps=1` the chat stream also carries `ProjectChatPlanStepEvent` lines for a Grouped Plan Run:
`plan-step`, `plan-step-message` and `plan-step-settled`, each naming its step. A stream that does not ask
is never sent them. `GET /project-chat/plan/step?project&session&step=N` reads one step in full
(`TaskPlanStepLog`); `step` counts from zero.

The progress track and the Pull Request and Review warnings use the same [plan commands](../apps/ui/src/chat/PlanActions.tsx).
A step with `commitWaiting: true` is finished and waits only for the person's OK to commit: it is sent with
status `failed` for older pages, is shown as **Needs your OK**, and offers **Allow and commit** alone (plan
start, retry, skip and done answer 409 meanwhile). A step with `commitRefused: true` is finished but for a
commit that was refused: status `failed` too, shown as **Commit blocked** with **Send to task** alone, or as
**Fixing the commit** while that is under way; the commit that goes through settles it, and plan start, retry,
skip and done also answer 409 with the next step while the refused commit's changes are still loose in the copy
(each route checks the copy first so committing or discarding those changes outside Meridian lets it proceed). A failed or blocked step offers retry, mark done and skip. A paused plan offers resume and skip.
Resume and Start plan both call `POST /project-chat/plan/start`. The other commands use
`/project-chat/plan/pause`, `/project-chat/plan/retry`, `/project-chat/plan/done` and `/project-chat/plan/skip`.
The returned session updates the task row. The phone bar invokes the recommended Pull Request control.

The snapshot also carries `context`, the session's latest context reading (`ProjectChatContextUsage`, or
`null` when its CLI has reported none). With `context=1` the stream is sent a `context` event each time the
reading changes, which can be once per model request during a turn. A reading that stops describing the
session (New conversation, another CLI or account, a refused resume) is cleared by the snapshot that
follows the new session. How each CLI's figure is read, and why it is the latest request and not the
turn's total, is in the [technical guide](../TECHNICAL-GUIDE.md#context-usage-ring).

With `localModels=1` it also carries `{ type: "local-model", progress }` lines: each phase of a model being
loaded, swapped or unloaded on a local server, whichever chat or setting asked for it
([Local models](providers.md#local-models)). A turn that had to load its model also shows the phases in its
own transcript as one notice line, which needs no opt-in.

With `list=1` both the WebSocket and fetched streams carry microtask-coalesced `{ type: "list-changed", project? }` lines whenever
`ProjectChat.listChanged()` fires, so a hidden Tasks tab with the "Needs you" sound on refreshes the hinted
project at once without polling every four seconds while idle.

**A chat on a local model.** A model on a local server is an OpenCode model, `opencode:<provider>/<model>`,
and is in the chat's model list with `local: { endpointId, endpointName, available }`; it stays in the list,
with `available: false`, while its server is off. When the chat's `opencode acp` process is started the
Bridge adds one provider per running local server to its environment as inline configuration
(`OPENCODE_CONFIG_CONTENT`), so nothing is written into the project folder or a task's copy, and the model
is then set like any other OpenCode model. Switching a chat to a local model ends its idle OpenCode process;
the next turn starts it again, resuming the session, with the servers found then. A turn on a model whose
server is down fails before the CLI is asked, with a sentence that names the model and the server and says
what to do. The rules are in [Local models](providers.md#local-models).

Review events (`TaskReviewStreamEvent`): `snapshot`, `message`, `status` (carries the run),
`error`. At most 8 per task.

A draft or a merged task gets a passive snapshot: no CLI is opened, the model list is the real catalog
(the page takes new-task models from it), and a merged task shows its saved transcript.

### 4.1 Task list polling (`GET /project-chat/sessions`)

`GET /project-chat/sessions?project=<key>` returns `{ sessions: ChatSessionSummary[] }` (including
`plan.steps[].prompt` for the plan step inspector) through `sendRevalidatedJson`
([`http-util.ts`](../apps/bridge/src/http-util.ts)):

* Weak SHA-256 `ETag` over the serialized JSON, `Cache-Control: no-store`, `Vary: Accept-Encoding`;
  `If-None-Match` answers `304` with an empty body; bodies ≥ 1 KiB compress with Brotli (quality 4) or
  gzip when accepted. Loopback CORS exposes `ETag` and permits `If-None-Match`.
* `ProjectChat.listSessions(projectKey)` shares one in-flight `readSessions(projectKey)` across concurrent
  callers while `listEpoch` is unchanged and deeply freezes the resolved array and row objects so no caller
  can mutate a shared read. Index saves, turn and parallel-wave starts/ends, merge/close set changes, new
  assistant or tool messages, permission prompt changes, `setAutomationActivity`, review history
  writes/deletes (`onReviewChanged`), and mutating `/project-chat/*`, `/review/*` and `/projects/settings`
  requests bump `listEpoch`. Except for transcript growth alone, these changes also push `{ type: "list-changed", project? }` to `list=1`
  streams; `SUMMARY_FIELD_EPOCH_SOURCES` enforces at compile time that every `ChatSessionSummary` field maps
  to an invalidation source.
* When HTTP/1 has to fetch streams, six windows can take every connection. A list round still waiting at
  four seconds probes `/health`. If both still wait a second later the page releases one fallback stream
  so queued reads can run. The stream reopens from a snapshot on retry or resume.
* In the browser, `listChatSessions` ([`chatClient.ts`](../apps/ui/src/chat/chatClient.ts)) holds deeply frozen
  `{ etag, rows }` per project, reuses `rows` on `304`, and preserves unchanged row and array references via
  `keepUnchangedRows` so unchanged polls cause no React state updates. `startListPoll`
  ([`listPoll.ts`](../apps/ui/src/chat/listPoll.ts)) runs single-flight with a 15 s deadline per periodic read and a 60 s guard for the whole round,
  stops while hidden when the "Needs you" sound is off, wakes at once on `list-changed` stream hints (or falls
  back to 4 s polling when no `list=1` stream is connected) while watching running work every 4 s plus a
  once-a-minute full safety check (`HIDDEN_DING_HEARTBEAT_MS` = 60 s, stamped only once at least one project
  answers so a failed check retries on the next tick or `online`) when the sound is on
  (`projectsToPollForDing`), and aborts any stalled read to refresh immediately when a hidden or restored
  page returns or the network comes back `online`.

### 4.2 Notifications (`/notifications`)

`NotificationService` ([`service.ts`](../apps/bridge/src/notifications/service.ts)) reads the same rows as
`GET /project-chat/sessions` (`listedSessions`) and compares each task with the last look
([`needsYouArrivals`](../shared/needs-you.js)). `listChanged(project)` calls its watcher in the same microtask as the
`list-changed` hint; the watcher sets a timer and returns. The timings are `NOTIFICATION_TIMING`.

| From | To | Wait |
| --- | --- | --- |
| the Bridge listens | first look, against the saved state | 20 s |
| a change in the list | a look at that project | 1 s |
| an arrival | one more look, then one message for all that still wait | 3 s |
| a look | the next look at every project | 60 s |
| a message that could not be delivered | the next try | 15 s, 1 min, 5 min |

| Route | Body | Answer |
| --- | --- | --- |
| `GET /notifications` | | `publicKey` and the devices: id, name, added, last sent, last problem |
| `POST /notifications/devices` | `name`, `subscription`, `replaces?` | the same, and this device's `id` |
| `POST /notifications/devices/remove` | `id` | the same |
| `POST /notifications/test` | `id` | `ok`, or why it was not delivered |
| `POST /notifications/presence` | `id`, `page`, `visible` | `known`: false when the device was removed |

Nothing happens while the list of devices is empty: no look, no timer. The rules and their reasons are in
[TECHNICAL-GUIDE.md](../TECHNICAL-GUIDE.md#notifications).

## 5. Turn lifecycle (`ProjectChat.send`)

The POST returns as soon as the turn is reserved; everything below runs in a tracked operation and
reports through the stream.

1. **Gate.** Refused when the task is merged (409, landed or merged-unlanded text), a draft (409),
   closing (409), being edited (409). A message while a turn runs is a *steer* (§5.1).
2. **Reserve.** `state.turn` is set, `stampTurn` writes `lastTurnAt`, the idle-prune and idle-driver
   timers are cancelled, `turn: running` is published.
3. **Open.** Waits for any in-flight prune of this task, then `open()`: reuses the live driver unless
   the folder, provider or bound account changed; otherwise spawns a new CLI, resuming the saved session
   id when provider and account match. A saved model that is no longer offered falls back to another
   model of the same CLI, then the default.
4. **Stand.** For a task, `taskStand` records `HEAD`, the checked-out ref and the time; for an open PR
   it also records the branch tip.
5. **Attachments** are written under `chat-uploads`; Stop is honoured between each.
6. **Append.** The user message (or a Meridian notice for conflict resolution) is pushed, published
   and saved before the CLI is asked. A findings send (`reviewId`) calls the review handoff here, with no
   await between the check and the append (§9.6).
7. **Ask.** The prompt is `briefing? + handoff? + autoTitle? + text`:
   * briefing: `taskBriefing` for a task, `projectChatBriefing` for a project chat; sent while the row's
     `briefed` is not `told(id)` = `<n>:<cli session>` (task) or `toldProject(id)` = `project-<n>:<cli session>`; the mark is
     set only after a turn that was not interrupted. Bump the number when existing sessions must hear a
     changed briefing.
   * handoff: `conversationHandoff` (≤16 000 chars, newest first, skips tools, model notices and
     reviewer notices) while `needsHandoff` is set (provider switch, an account switch whose session
     could not be carried across, refused resume). A turn moved to another account mid-way adds a
     note that the earlier session stopped partway and to check the state on disk first. For
     task sessions it prepends a structured `## Handoff Brief` with the task goal (the
     opening request from the task's record, §3.1, ≤4 000 chars, or that it is lost), branch/PR state,
     commits, changed files, uncommitted edits, open review blockers (or latest completed review
     summary), and recent key decisions ahead of the bounded transcript excerpt.
   * auto-title instruction only on the first user turn of a task whose title is still the
     placeholder and not `autoTitled`.
8. **Refused resume.** If `ClaudeDriver` reports `resumeRefused` (Claude refused `--resume`, or exited
   non-zero before saying anything), the id is dropped (`dropCliSession`), a new session is opened and
   the same message is sent once more with the handoff; a notice says so. Only once per turn.
9. **Stream.** Deltas update the reply in place; the leading `[TITLE: …]` line is buffered and stripped
   (`extractLeadingTitle`); tool rows open on first sight and are diffed against the file before the
   edit (`lineDiff`, files ≤512 KiB). The model picks that path and nobody has approved the call yet, so on
   Windows `editedFileText` opens no network or device path, named directly or reached through a link:
   opening one signs in to its host as the user. The one exception is the share the session's own folder is
   on. Such a row shows what the CLI said instead of a diff. A drive other than the session's and the
   profile's can be a mapped one that does not answer, so it is read in the background for up to 2 s and
   the diff follows when it is read. A tool row records `durationMs` once, when it is first seen
   completed or failed (`settleToolDuration`); the reviewer's rows do the same. A 2 s throttled save checkpoints the conversation.
   A permission request is the person's to answer unless the tool is set to approve automatically
   (Settings → Permissions): then it is answered at once with the CLI's `allow_always`, else
   `allow_once`, and only a request with neither reaches the browser. Codex requests carry `details`:
   the whole command and its folder, or every file, plus any wider access. The prompt shows them uncut
   (or says how much is missing), because the driver's `title` is a cut label and nobody can decide on it.
10. **End.** Steers are drained. If the task still has the placeholder title, the first line of the
    prompt (or first attachment name, ≤72 chars) becomes the title. The conversation is saved.
11. **Commit** (tasks only, §6). Then PR work (§7) or a cheap merged/closed check when the task has an
    open PR or a tool in this turn mentioned `gh pr`.
12. **Settle.** Notices are appended to whichever conversation is live now; commits, `lastCommitSha`,
    `lastCommitModel`, `pr` (with `mergedAt` set once via `withMergeTime`) and `conflicted` are written to
    the row held by the store now.
13. **Release** (`finally`): `state.turn = null`, `stampTurn`, publish the terminal `turn` event, remove
    uploads; then, if the PR merged, `landMergedTask` under the project merge lock; then `onChatIdle`
    when no turn remains; schedule idle prune (tasks) and idle-driver eviction.

### 5.1 Steering and Stop

* A steer is text only (attachments: 409), pushed and saved immediately and sent with Claude's stdin
  `user` frame, Codex `turn/steer` or a second ACP `session/prompt`. A refusal marks the message
  `refused`, publishes "Could not send mid-turn message.", and is awaited before the turn ends.
* `POST /project-chat/cancel {turnId}` sets `interrupting` and calls the driver's cancel. It is refused
  once the PR push has begun (`publishing`). A reply that finished anyway publishes "The reply finished
  before it was stopped." For Claude, Stop also withdraws a steer it had not begun on.
* A turn Claude starts by itself (a background command ended, a steer that came too late) runs through
  `send` with `own`: steps 6 and 7 are skipped, because nothing is sent and no message is shown; it streams, commits
  and settles like any other, and keeps an earlier turn's `waiting`, `stopped` or `failed` on the row
  ([rules and reasons](../TECHNICAL-GUIDE.md#own-turns)).

### 5.2 Idle drivers

**A CLI that is being updated starts nothing.** Before a chat, a plan step or the Quick Task planner starts
a CLI process it asks the Bridge's record of its own CLI use (`CliUseRegistry.begin` in
[`cli-use.ts`](../apps/bridge/src/cli-use.ts)), and tells it when the process is gone; reviews do the same
([rules and reasons](providers.md#cli-updates)). While an update holds that CLI, `begin` waits, so the start
waits, whatever asked for it. A turn that has to wait puts its message in the transcript at once, with one
line (`cli-update-hold`) saying the CLI is waiting to update or being updated, and saves it; when the hold
ends the chat opens, the line goes and the message is sent. A turn about to run on a chat's still open, idle
process closes that process first (`detachForUpdate`) and waits like the rest, so a plan cannot keep a CLI
busy step after step. Stop ends the wait; so does the Bridge closing, which leaves the message saved and
marks the chat to hand its CLI the transcript with its next prompt. A chat opened while its CLI is held is
shown from its saved transcript with the same line (no CLI is started under the updater) and is opened for
real when the hold ends. The update closes idle chats through the eviction below.

A non-running conversation's CLI is closed silently after `idleDriverTimeoutMs` (10 min) and at most
`maxIdleDrivers` (4) idle drivers stay alive (LRU; sessions with no open stream go first). Closing
detaches `state.conversation` before `driver.close()` so open streams get no error. `Reconnect`
(`recover=1`) restarts only a driver whose last turn failed (`faulted`).

### 5.3 Resume after a Bridge restart

A task's turn or Grouped Plan Run that a Bridge stop cut off is started again once by the next Bridge.
Two row fields carry it (`PersistedSessionMeta`):

* `resumeOnRestart` (`"task"` | `"plan"`): work is in flight. `send` sets it before the turn's first
  save (`"plan"` for a plan step's turn) and removes it in the turn's `finally`; `dispatchPlanWave` sets
  it for a parallel wave and the last worker of the wave removes it. It is on disk while the work runs,
  so a Bridge that is killed leaves it behind. `dispose()` runs `markInterruptedWork` before it stops
  anything, and from then on nothing removes a mark. The store also sets `"plan"` on load for a plan
  saved as `running`.
* `restartResumed`: the work now in flight was started by the resume pass. While it is set the row is
  not marked again.

Not marked: Project Chat tabs and `main` sessions, drafts, rows that are `done`, merged, landed or
closing, turns with `pr`, `merge`, `publishing` or `resolvingConflicts`, a turn being stopped, and a
plan the person paused (`pausePlan` removes the mark). `cancel` removes the mark and saves at once, and
pauses the plan of a stopped plan step, so a Bridge that goes down before the stopped turn's cleanup ends
does not resume it.

`scheduleRestartResume` (called when the server starts listening; default 1500 ms,
`restartResumeDelayMs`) runs `resumeInterruptedTasks` once:

1. For every row with either field and no live turn: delete `resumeOnRestart`. A row that still has
   `restartResumed` was cut off a second time; the field is deleted and the row is left for the person.
   A row that is not a resumable task, or whose folder is missing, is skipped.
2. Set `restartResumed` on the rows to resume and save the index. If the save fails, nothing is resumed.
3. Per row, with errors caught and logged:
   * `"task"`: `send` with `notice: true` (`Resuming task automatically after Bridge restart.`) and the
     continuation prompt as `instruction`. The turn resumes the CLI session, or briefs a new one.
   * `"plan"`: running steps go back to `pending`; orphaned `<branch>-p<step>-<suffix>` branches and
     their worktrees are removed under the project merge lock; the notice is recorded and `startPlan`
     runs. With no ready step, `dispatchPlanWave` settles the plan and nothing is started.
4. A row for which nothing was started loses `restartResumed`. If the Bridge is stopping, its
   `resumeOnRestart` is put back for the next start.

The same rule decides what a Bridge restart waits for. `restartMarkFor(key, row, turn)` answers the mark
a row would carry across a stop; `markInterruptedWork` writes it, and `restartBlockers` counts every turn
and parallel plan step for which it is undefined, as `shipping` (a pull request turn), `projectChats`
(not a task row) or `tasks` (a task row: stopping, in a paused plan, or `restartResumed`).
`markWorkForRestart` runs `markInterruptedWork` and always saves; `PostMergeDeploy` calls it before it
launches a restart (§11).

`dispose()` clears the timer. A resumed row reports `running` in `listSessions` and its stream like any
other turn, so the sidebar and task view need nothing extra.

### 5.4 Clear chat (`edit` with no model, `POST /project-chat/new`)

Clear chat starts a Project Chat over in place: the same tab, title, model and effort, with a CLI session
that knows nothing of what was said. It exists because a long planning conversation fills the CLI's context,
and the only other way to an empty one was a new tab, which leaves the old tab to be closed by hand. The
page calls it Clear chat everywhere a person reads it; the route keeps its name.

The page has one function for it (`clearChat` in `ProjectChat.tsx`), which asks the question and posts the
route. Four controls call it and nothing else posts the route: the header button, the last item of the
right-click menu, the button in the context ring's detail, and the button of the amber line shown from 75%
of the context window (`ClearChatNudge.tsx`). A control added later calls the same function.

1. Refused with 409 while a turn or another edit is running (`Project chat is busy.`), for a merged task,
   and for a task. A task keeps one conversation because its reviews read it: the request shown to the
   reviewer, the last reply, and which findings were sent back and answered all come from the task's
   transcript (§9), so emptying it would change review state. A task that needs a new CLI session changes
   model or account, which hands the conversation over (§5).
2. `archiveSession` copies the conversation (the live one in memory, else the evicted copy, else the saved
   transcript) to a file of its own under `project-chat-earlier/`, lists it on the row and saves the index.
   An empty conversation is not archived. If the copy cannot be written or the index cannot be saved, the
   request fails with 507 and nothing has changed; at 200 earlier sessions it fails with 409.
3. `open(reset)` starts a CLI with no resume id and saves the row with the new session id, an empty
   transcript and no `briefed` mark. If the CLI cannot start, the archive made in step 2 is taken back
   (`unarchiveEarlier`), but only while the chat still holds its own copy of the conversation: the order
   is copy, then empty, so no failure leaves the conversation in neither place.
4. The open stream gets a snapshot with no messages and the new `earlier` list.
5. The next message is the new session's first, so it carries Project Chat's briefing again (`briefed`
   does not match the new id) and no handoff of the earlier conversation. This holds on every chat
   transport: Claude Code names its session with its first reply, so the row's id is empty until then and
   the mark cannot match; Codex and the Agent Client Protocol CLIs (Antigravity, Grok, OpenCode, Muse)
   name a new thread or session when the driver starts. The briefing names the project's guide and work
   list by full path (`AGENTS.md`, `CLAUDE.md`, `TECHNICAL-GUIDE.md`, `current-work.md`, whichever the
   folder has) and says to read them first, which is what the confirmation promises.

Nothing is deleted by Clear chat, and nothing but the chat's own row and files is written: the project
folder, its tasks and their copies are not read or touched. Earlier sessions are read-only: they are not
searched by Quick Task's project knowledge, cannot be resumed, and go when the chat itself is closed.

## 6. End-of-turn commit (`commitTaskWork`)

* Runs however the turn ended. Refuses when the folder is not the top of its own worktree (git would
  otherwise walk up to an enclosing repository).
* Unresolved merge entries (`u ` in porcelain v2) stop staging entirely; the conflict stays for the
  next message.
* Everything is staged (`stageAll`: `git add -A`, and in a copy that holds other repositories the steps that
  keep git out of them); commit only when `diff --cached --quiet` exits 1; message `<title> (work in progress)`;
  hooks run, unless the task changed them (`changedChecks`) and its tool was held back (it asks first, or runs in
  a sandbox; `toolHeldBack` on the task's row, see `checksToAllow`): then nothing is staged until the person
  allows it. A check is a hook file, a script it names, or a package script it runs (`commandsIn` in
  [`sessions/check-commands.ts`](../apps/bridge/src/sessions/check-commands.ts) reads which; a command it cannot
  read stands for every script of that `package.json`). This is a question and not a refusal: the record's step is
  `checks-changed`, `checks.lines` has for each of `checks.files` the check that leads to it
  (`pre-push -> pnpm gate -> scripts/gate.mjs`), the transcript gets one `commit-wait` notice in place of a
  failed one, and the task's next prompt carries no note about it. `checks.stamp` is what **Allow and commit**
  sends back; `POST /project-chat/checks/diff` answers what changed in one listed file. The rules are in the
  [technical guide](../TECHNICAL-GUIDE.md#task-setup-and-preview). A local
  file Meridian brought in that Git no longer ignores also stops the commit. Remaining changes afterwards are
  reported as a failure.
* The file count covers commits made during the turn: when the copy stayed on the same ref and only
  moved forward by commits no older than the turn, it is every file changed since the stand (so the
  CLI's own commits count); otherwise only Meridian's commit.
* `commits` on the row is `rev-list --count <base>..refs/heads/<branch>`; after a Bridge start each
  task is recounted once on first list (`counted`).
* A commit that leaves changes loose also returns `blocked`: the step that refused (`pre-commit` or
  `commit-msg`, told apart by whether git wrote `COMMIT_EDITMSG` during the commit; `left-changed`;
  `other`), the commit's standard output and error together, and the number of entries still in the
  status and of nested repositories with unsaved work (read after staging, so one made during the turn
  counts). The turn saves it as the row's `lastCommitFailure`; a commit that goes through, or a list or
  status read that finds the copy and every repository in it clean, deletes it. Unresolved conflicts and a folder that is not the
  task's own worktree do not set it: they have their own states.
* While `lastCommitFailure` is on the row, `send` puts `commitFailureNote` before the prompt of a turn
  that is not a pull request turn, a conflict turn, a `notice` turn or the refusal itself.
* A refusal also keeps, for the Bridge only, whether the reply ended cleanly (`finished`), the commit and a
  fingerprint of the refused work (`head`, `work`), and whether the reply was itself a repair for an open pull
  request (`repair`). `fault` (`timeout`, `missing-program`, `crashed`, `identity`) is sent to the screen, and so
  is `automatic` when automation would send the refusal.

### 6.1 A refused commit to the task (`sendCommitFailure` / `POST /project-chat/commit/send`)

Body `{ project, session, at }`; `at` is the `at` of the refusal on the screen. A refusal to send is a 409 with
`commitSend` set to `busy`, `gone` (nothing refused, or nothing uncommitted any more), `hold` (it waits for the
person's OK), `changed` (another refusal since) or `not_automatic` (automation only). Otherwise it adds
`{ at, by, work }` to the row's `commitSends`, saves, and sends `commitFailureMessage` as an ordinary turn. The
entry gets `delivered` once the message is in the conversation and is removed when it never got there (502).
`commitSends` goes when a commit goes through; it survives a restart. The turn that fixes a refused repair is a
repair too, so a merge that waited for it goes on.

## 7. Pull requests

### 7.1 Open PR / Ship & Merge with no PR yet

`openPr` refuses a non-task, merged task, draft or busy chat; requires `origin` and at least one commit
on the task branch; re-checks busy and existing PR after the git awaits; then starts a turn with
`pr: true` (and `merge` for Ship & Merge, after `mergeWhenChecksPass` is written on the row: §7.2a). At turn end, only a finished, not-stopped, not-cut-short
reply is used: its last reply text is split into title (first line, ≤200) and body (≤20 000), the
branch is pushed (`pushTaskBranch`; a push that "failed" but left the remote at the same commit counts
as success), and `gh pr create --repo <push remote> --head <branch>` runs in the project's
folder, because gh runs a `git status` of its own where it is started. If creation is
refused but the branch already has an open PR, that one is adopted.

Before any of that, `openPr` asks GitHub whether the branch already has a pull request made outside
Meridian (§7.5): merged with the branch as it is, the task is landed and nothing is opened; open, it is
adopted, so Open PR is finished and Ship & Merge goes on to merge it (§7.2), or to wait for its checks (§7.2a). It then refuses a copy that
is not on the task's branch (§7.6), on the merge path inside the project's merge lock so the order
merges queue in is the order they were asked for.

### 7.2 Merging

Inside `withProjectMergeLock` (a per-project FIFO promise chain; different projects run in parallel):

1. Read the PR with its checks (`pullRequestState` with `checks`; asked again without them if that read
   fails); if GitHub already says merged, land it.
2. Push unpushed commits with normal hooks.
3. Base branch = PR base, else `refs/remotes/origin/HEAD`, else skip sync (`resolveSyncBaseBranch`).
4. `syncBranchWithBase`: on the task branch and clean only; `fetch origin refs/heads/<base>` (the full
   name, because git prefers a tag called `<base>` to the branch); skip when
   `FETCH_HEAD` is an ancestor; else `mergeCommit` without hooks, which is
   `git merge --no-edit FETCH_HEAD` unless the copy holds other repositories;
   a conflict is aborted and reported, other failures are reported as errors and the merge proceeds
   unsynced. A clean sync commit is pushed with `--no-verify`.
5. When this press pushed (a sync commit, or commits GitHub did not have), ask GitHub for the PR until
   its head is the pushed commit, at most `MERGE_HEAD_READS` times `mergeRetryDelayMs` apart; if it never
   is, merge nothing (`mergeHeld: "unseen"`): the merge is remembered (§7.2a), or answered 409 when
   the press may not wait (`overChecks`, `beforeMerge`).
6. A merge a person pressed (no `beforeMerge`, no `overChecks`) is held for the checks of the commit
   that would merge (`mergeChecksHold`): failed, running, or starting again after the push in a
   repository that had checks. A failed check answers 409 with `mergeHeld: "failed"`, records the
   checks just read on the row and sets no `mergeError`. Running, restarted and (step 5) unseen merge
   nothing either, but are remembered and answered as waiting (§7.2a). `POST /project-chat/pr` takes
   `overChecks: true` when the person was asked and chose to merge; automation passes `beforeMerge` and
   gates its own merges.
7. `gh pr merge <url> --squash` (no `--delete-branch`), with `--match-head-commit <sha>` after a push
   of step 5. "Base branch was modified", and after a push a head GitHub does not show yet, are asked
   for again after `mergeRetryDelayMs` (1.5 s), at most `MERGE_ATTEMPTS` (3) times in all. After a clean
   sync a refusal that looks like a conflict is retried once and marked conflicted only if GitHub then
   says `CONFLICTING`. Any other refusal is final at once.
8. Refusals set `pr.conflicted` / `pr.mergeError` on the row immediately (`markPullRequest`) and answer
   409 with the explanation of `explainMergeRefusal` (shared/merge-refusal.js) and `mergeRefusal`, its
   kind; `pr.mergeError` keeps what GitHub said. A later push to the open PR clears them, and a refusal
   for a required check goes when a status read finds the checks passed.

Merge PR on an already-open PR runs these steps directly, without a chat turn and without a
transcript message from the person.

`{ resolveConflicts: true }` starts a turn whose visible line is a notice and whose prompt
(`conflictBrief`) asks the CLI to merge `refs/remotes/origin/<base>`; the end-of-turn commit and push update
the PR. The Bridge names `origin/<base>` in full wherever it reads it, because git prefers a tag called
`origin/<base>` to the branch and `git fetch origin` can bring such a tag in.

While that turn runs, `GET /project-chat/status` reports `resolvingConflicts` with a `phase`, and the Pull
Request panel says only what the phase confirms. The rule: a stage is shown when the task's copy proves it,
never because a list is empty. No unmerged file is how the copy looks before the merge starts as well as
after it is resolved, so `remainingFiles` alone decides nothing.

| Phase | Confirmed by | Panel |
|---|---|---|
| `starting` | The turn exists; no tool call yet | Neutral: the step line only |
| `merging` | A tool call was seen; no unmerged file | Neutral: the step line only |
| `resolving` | Unmerged files in the copy | The files still left |
| `resolved` | No unmerged file, and this turn merged the base (`baseMergedThisTurn`) | "All conflicts resolved", waiting on the task's checks |
| `committing` | The turn is over and the end-of-turn commit is running | "Updating pull request", the step line |
| `pushing` | The branch moved and the push to the open PR is running | "Updating pull request", the step line |

`baseMergedThisTurn` compares against where the copy stood when the turn began (`Turn.resolveStart`: HEAD and
any `MERGE_HEAD`). It holds when a merge started in this turn has every file staged, or when HEAD is new,
level with `origin/<base>`, and holds base commits the first HEAD lacked. A branch already level with a stale
`origin/<base>`, or a merge left by an earlier attempt, is that attempt's result and is not counted; a retry
that finishes a leftover merge is confirmed when the merge is committed. A clean merge is confirmed the same
way, with no file ever listed. When the turn ends the report is gone, and an attempt that left the pull
request conflicted shows the conflict notice again.

### 7.2a A merge that waits for checks (`mergeWhenChecksPass`)

The row field `mergeWhenChecksPass: { since, head? }` is a person's request to merge once the pull
request's checks pass. It is saved with the row and listed in the summary and the status.

| What | Where |
|---|---|
| Written | `openPr({ merge: true })` from a person (no `beforeMerge`, no `overChecks`): before the Ship & Merge turn (no `head` yet), and when the merge path finds the checks running, restarted or the pushed head unseen. `openPr` then resolves `{ waitingForChecks: true, message }` (`mergeWaitsForChecks`). |
| Head set or moved | The Ship & Merge turn that opened the pull request; Meridian's sync commit; the end of a failed-checks repair turn (`Turn.repair`) or a conflict-resolution turn (`settleMergeWhenChecksPassHead`). |
| Removed with a line | Any other turn that ends on a new commit; a head that is no longer the remembered one; a person's pause, Stop, `POST /project-chat/pr/merge/cancel` (`cancelMergeByPerson`); a stop with no saved cause (checks that could not be read, a refusal, a push that needs an OK). The line begins `MERGE_WAIT_CANCELLED`. |
| Removed silently | The task landed; the Ship & Merge turn ended with no pull request. |
| Acted on | `TaskAutomation.ship` (§9.9). |

`POST /project-chat/pr` answers `{ ok: true, waitingForChecks: true, message }` when the merge was
remembered. `POST /project-chat/pr/merge/cancel` (`{ project, session }`) answers `{ ok: true, cancelled }`.

### 7.3 Landing (`landMergedTask`)

Called with the merged PR record (from Ship & Merge, a chat-driven merge seen at turn end, Merge PR, or
the sweeper). Stops the task's preview (reason `merge`), then writes `pr.state = merged` with `mergedAt` and `mergeCommitSha` (falling back to the fast-forwarded
HEAD SHA when available), then `closeSession(..., { landing: true })`
(§8.3). After Git releases the copy and branch, cleanup starts remote branch deletion in the background (`deleteRemoteBranchSoon`, tracked for `dispose()`). Landing
also tries a clean base-branch fast-forward and calls `onLanded` when the project HEAD moves
(`pullProjectFolder`, shared with Undo ship). The one exception is the checkout this Bridge is served from:
it is left on the running commit and the updater is asked to check, so the merge arrives as
"Update available" (see [Updates](../TECHNICAL-GUIDE.md#updates-and-service-boundaries)). `markLanded` makes
the row read-only, drops seed/link records and compacts tool output. A blocked Git cleanup keeps
the merge visible with a pending cleanup notice. A landed row can still point to residual files after
Git released the worktree. Never infer a failed merge from an existing directory. The sweeper retries
cleanup independently (`retryMergedTaskCleanup`), preserving the conversation and completion choice.

### 7.4 Undo ship (`revertPr` / `POST /project-chat/pr/revert`)

Reverts a merged task's pull request without pushing to a locked `main` branch. Runs under the project's merge
lock (`withProjectMergeLock`): resolves `mergeCommitSha` (querying GitHub if missing on a legacy row), creates a
managed `revert/...` worktree from `origin/<base>`, and runs `git revert --no-edit [-m 1] <mergeCommitSha>`.
On a clean revert, opens and squash-merges the revert PR, cleans up the temporary worktree and branch,
fast-forwards the local project folder (notifying `onLanded`; the served checkout is left for the updater, as in §7.3), and persists `revertedAt`, `revertPrNumber`, and
`revertPrUrl` on the original task's PR record. If `git revert` hits conflicts against newer commits, the live
`revert/...` worktree (with its active conflict state) is registered as a normal task so the user can resolve
conflicts and ship the revert branch.

### 7.4a Failed checks to the task (`sendFailedChecks` / `POST /project-chat/pr/checks/send`)

Body `{ project, session }`. The service refuses a task with a turn running or a merge in flight (409,
`checksSend: "busy"`), then reads the pull request and its checks on GitHub and the head of the copy, and
gives them to `judgeFailedChecksSend` ([failed-checks.ts](../apps/bridge/src/project-chat/failed-checks.ts)).
A refusal is a 409 with `checksSend` set to `unreadable`, `not_open`, `head_mismatch`, `not_failed`,
`not_fixable`, `on_base` or `already_sent`, or `changed` when the row moved while GitHub was read. `on_base`
is answered only to automation, which passes the checks it found failing on the base branch (`onBase`):
those are left out of what the task is asked to fix and named as not its work. Otherwise it
records `{ headSha, at, failed, by }` in `pr.checksSent` (the last `MAX_CHECKS_SENT_KEPT`), saves, and
sends `failedChecksMessage` as a turn of the task; the record gets `delivered: true` when the CLI accepts
the message and is removed when it does not, or when that turn fails or is stopped. The answer is
`{ ok, pr, head, failed, sends }`, `sends` being the consecutive commits sent so far. `markPullRequest`
keeps `checks.fixable` (the names whose conclusion was `FAILURE`) with each reading and deletes
`checksSent` and `checksOnBase` when the checks passed. The route calls `resumeAutomationForAction`, as the other Pull
Request buttons do.

### 7.5 A pull request made outside Meridian (`adoptOutsidePullRequest`)

For a task with commits and no open or merged `pr` on its row. `findBranchPullRequests` runs
`gh pr list --repo <push remote> --head <branch> --state all` (30 s) and keeps rows that are not
cross-repository, list exactly this head and carry a head commit. A row is the task's when that commit is
the branch tip, or an ancestor of it with at least one commit after the task's base. Then, newest first:

| Found | What happens |
|---|---|
| Merged, head equal to the branch tip | `landExternallyMergedTask` (§7.3), awaited, or started in the background for a status read |
| Open, the task's | `row.pr` is set and a notice names the pull request |
| Merged, the task's, tip ahead of its head | `row.outsideMerge` keeps the number, URL and the commits `<head>..<tip>`; a failed notice says so once per change; nothing is landed |
| Nothing, or only rows that are not the task's | A stale `outsideMerge` is removed |
| `gh` did not answer | Nothing changes |

Callers: `projectStatus` (background landing; a caller that waits for GitHub answers `merged` from what it
saw, and the Details panel's read, `github: "background"`, starts the lookup without waiting and shows
what it found on the next read, from the row), `openPr`, the review runner's `beforeReview` hook (throws 409 naming the merged pull request) and the
sweeper, which passes its guarded `gh` and counts the lookup against its per-pass cap. A passive read
skips an unchanged tip for `OUTSIDE_PR_RECHECK_MS` and shares a lookup in flight; a caller with
`fresh` always asks and never waits behind another. The row is read again after every await: a task that
started a turn, began merging or got its pull request meanwhile is left alone.

The lookup reads `origin` first. When there is none, the status answers `noRemote: true` for the project's
tasks, which blocks the recommended merge and offers **Connect to GitHub**
([rule](../TECHNICAL-GUIDE.md#no-github-repository)). The field is absent until that has been read.

### 7.6 A copy that is not on its task branch

`copyBranch` reads what the copy has checked out: a branch name, `null` for a detached HEAD, or
`undefined` when git did not say (which is never treated as off the branch). `listSessions` sets
`offBranch` on a row from the status read it already makes for a task with work to act on, skips that
row's review freshness (its HEAD is not the task's), and takes the commit count again when the branch tip
differs from the one the count was taken at (`countTips`). `projectStatus` reports `offBranch` (from
the first line of its one `status --porcelain --branch`, or from `copyBranch` when that line is not one
it reads with certainty) and writes a fresh count to the row. `openPr` and `TaskReviewRunner.start` refuse with
`offBranchSentence` from [`shared/task-branch.js`](../shared/task-branch.js), the words the cockpit
shows. `returnToTaskBranch` (`POST /project-chat/branch/return`) refuses a busy task, a missing branch,
any `git status --porcelain --untracked-files=all` entry, and on a detached HEAD any commit in
`git rev-list HEAD --not --branches --tags --remotes` (not `--all`, which counts HEAD itself); otherwise
it runs `git checkout <branch>` and adds a notice. The route calls `resumeAutomationForAction` once the
checkout succeeds. Nothing else calls `returnToTaskBranch`.

## 8. Task create, draft start, close

### 8.1 Create (`createSession`)

1. `reserveSessionNames`: a slug-plus-id name that no folder, branch (by `for-each-ref`) or row has.
   A non-repository or a git that cannot answer fails here (409) before any row exists.
2. `requireOpenTaskSlot` (64 open tasks; drafts count; done or landed do not).
3. Save the row with `folder`, `branch`, `creating: true`; failure → 507 and nothing on disk.
4. `git worktree add -b <branch> <folder> <commit>`: the commit an automatic draft start settled on, else the project's base branch (local, then `origin`'s; neither is a 409), else the project folder's `HEAD`; [task preparation](../apps/bridge/src/sessions/prepare-task.ts) copies `.seatinclude` files and links configured directories, leaving out what Git does not ignore or a link leads away, with
   failure logged, not fatal and what was left out named in the transcript; `recordSeeded` hashes what was copied before any CLI runs.
5. Clear `creating`, save (or throw 507).
6. Any failure after step 3 re-marks the row and calls `settleInterrupted`, which undoes the create
   (`undoSessionWorktree`: forced delete of a folder known to be this create's, prune, `branch -D`) and
   drops the row only when git is seen to hold neither.

7. With `start`, the prompt and any attachments are sent as the opening turn (`send`) once the row is ready, before
   the summary is returned. A task with `planSteps` starts its plan instead (`dispatchPlanWave`), and takes no attachments. Quick Task preserves the original prompt and adds provider-specific context (§8.5).
   The task exists from step 5 on: a `send` that throws leaves a task with no opening turn.

A draft (`draft: true`) does none of steps 1 and 3 to 6: it saves a row with the prompt, and with
`context` the opt-in flag as `quickContext`. `after`, `condition` and `hold` (a boolean) are saved with it and are refused (400) without `draft`. Without `start`, a live create's `prompt` only names the copy.

The creation marker makes an interrupted allocation observable on the next read. A CLI must not start in a folder whose row is still `creating`. Rowless copies need separate reconciliation (§10).

Saving a Quick Task draft calls no model. With no title it gets a preview of its prompt
(`taskPreview`, marked `quickTitle`), which follows an edited prompt until the person types a title.
Planning runs at Start and may replace only an automatic title. The in-memory cache holds up to 32 completed draft plans keyed by draft
and a digest of project, account, model, effort, prompt, evidence and retained attachments.
A failed start leaves an editable draft, and the next one reuses a plan that was completed for the same
inputs. Start refuses a stale result when the draft changes during analysis. Closing or renaming a draft
cancels pending planning.

### 8.2 Draft start (`startDraft`)

A Quick Task draft summary carries `quickContext`, including for migrated drafts. On Start,
the sidebar and editor omit the model and effort unless the user selected them in the editor.
The Bridge retains an available saved model and falls back to the project task default when
it has left the catalogue. The resolved model determines the account, evidence and planning
path before launch. Explicit model choices still require a current catalogue entry.
A start Meridian makes by itself (§9.10) never falls back to another model.

Same naming and worktree creation as §8.1, keyed to the existing draft row; on success the draft fields
are removed, `commits = 0`, and the saved prompt and remaining attachment slots are sent in the first turn, followed by fresh
evidence for a context-enabled draft (§8.5). On failure the row is put
back as a draft. The failure path does not use `settleInterrupted`: inspect Git for a residual copy if the rollback was unable to finish.

### 8.3 Close (`closeSession`)

Project-chat tabs and drafts: delete the row and transcript (507 if the index cannot be saved), end
streams, close any driver; no git.

Landed tasks: delete the conversation and the task's review file.

Live tasks, in order:

1. Refuse while a turn, edit or open is in progress; fence with `closing` (in memory). Then stop the
   task's preview (reason `task-close`, or `merge` on landing) and wait for its process tree and port
   to go. This comes before the checks because a running dev server would fail the process probe; a
   close refused later has still ended the preview.
2. Close the driver and wait for every child this chat ever spawned (`exits`), up to 20 s, else 409.
3. Checks (`check`), repeated before every removal retry:
   * folder missing and task home missing → 409 (drive away is not "nothing to lose");
   * process probe (`findProcessesInFolder`, 10 s, fail-closed on `unknown`, asking the Runtime's native `GET /host/processes` first on Windows and falling back to PowerShell `Win32_Process`), overridable on manual
     close with `ignoreProcesses: true` (409 carries `processCheckBlocked: true`);
   * `checkSessionClose`: tracked or untracked changes always refuse; ignored entries refuse unless they
     are seeded files with their recorded SHA-256, folders of only such files, paths behind a still-linked
     shared folder, or recognized generated files during automatic cleanup. Manual refusals carry `ignored: [{path, stamp}]` (≤200
     listed, stamp = 64 hex) which the client sends back as `discardIgnored`;
   * `taskOnlyCommits`: commits reachable from the task branch or the copy's `HEAD` and from no other
     local or remote-tracking branch; refused with `commitStamp` unless `discardCommits` equals it.
   * landing (`landing: true`) uses `checkLandingCleanup` instead: unreachable, process probe (no
     override), dirty, extra ignored, and no local-only commits beyond the merged head.
4. Persist `closing: true` on the row (507 if it cannot be saved; nothing deleted).
5. `removeSessionWorktree`: unlink shared-folder links, pre-clear disposable caches on landing, plain
   `git worktree remove` (never forced), relink on refusal; up to 5 attempts with backoff when the
   refusal looks like a lock.
6. `settleClosedFolder` asks git what is left: `worktree` → task restored (`closing` removed);
   `unknown` → mark stays, next read retries; `gone` → `forgetTask` (prune only if still registered,
   `branch -D`, verify, remove empty sibling folders not held by a task).
7. Once Git releases the worktree and local branch, starts `deleteRemoteBranch` in the background (`deleteRemoteBranchSoon`, tracked in `operations` so `dispose()` awaits it, logging any failure). Landing keeps the row (read-only); a normal close deletes the row, the transcript
   and the review file.

### 8.4 Settling interrupted state

`settleInterrupted` runs at the start of `listSessions`, `sessionFolder` (every routed request with a
session) and each sweep:

* `closing` row not owned by a running close: `worktree` → clear the mark and relink shared folders;
  `gone` → finish a manual close, but leave a merged row for the guarded landing retry; `unknown` → leave it.
* `creating` row not owned by a running create: undo; a draft row being started returns to a plain draft,
  any other row is dropped. A row is settled by one read at a time (`settling`).

### 8.5 Project context brief (`projectContext`)

The read-only preview `GET /project-chat/context?project=KEY&prompt=TEXT` resolves the optional
`model` or the task default. Launch uses the actual worker account. Both call `quickBrief`, which
checks project ownership, checkout root when recorded and account before reading saved transcripts.
It skips mixed-account rows, drafts, active tasks and reverted changes. A running chat contributes
only earlier exchanges. No chat is opened, steered or resumed.

[ProjectKnowledge](../apps/bridge/src/project-chat/project-knowledge.ts) caches up to 128 versioned
sources in memory. The original store is the durable source after restart. It checks chat tabs and
up to 32 recent tasks, six guides and up to four referenced source files contained in the checkout.
The cold read budget is 4 MiB, with 2 MiB per transcript and 512 KiB per project file. It stops
starting reads after 80 ms. A slow individual filesystem call can outlast that budget.

Matching uses shared words and recency to break ties. Short follow-ups can inherit the latest task
report. Quotes are labeled as untrusted evidence and deduplicated. Up to eight fit within 4096
UTF-8 bytes. Missing or irrelevant evidence leaves the request alone. Drafts resolve the edited
request at start so old snapshots cannot override newer facts.

### Quick Task handoff

For single-task creates with `context: true`, [the planner](../apps/bridge/src/project-chat/quick-planner.ts)
runs before reserving a branch or worktree across all six providers (Claude, Codex, Antigravity, Grok,
OpenCode and Muse). The preview endpoint above returns just the evidence.
The selected model receives the full request, that evidence, screenshots as native images and
UTF-8 files as text. Claude also receives PDFs as documents. Other binary content is identified
as unreadable and sent intact to the worker. Unsupported binary content alone needs a description.

A bounded one-shot process uses the account selected in Settings → Accounts and the selected effort in an isolated temporary
directory. Claude disables tools, customizations, external MCP and session persistence. Codex uses
an ephemeral read-only invocation without user configuration, shell, apps, plugins, hooks, web
search or subagents. Antigravity, Grok, OpenCode and Muse each run an isolated single-turn ACP
session with `mcpServers: []` and no auto-approve mode: Antigravity disables default customizations
and telemetry in sandbox mode; Grok runs off-leader with an ephemeral `GROK_HOME` (auth only,
subagents disabled) and a tool-denying agent profile; OpenCode uses an ephemeral XDG home with
deny-all permissions (`permission: { "*": "deny" }`) and the Meridian seed provider definitions;
Muse runs with `--preset empty`, `--no-session-log`, `--disable-write`, `--disable-shell` and
`--disable-request-user-input`. Any ACP tool call or permission request cancels the turn and stops
creation. No planner joins a live conversation. The 120-second timeout, failed exits and invalid
responses all stop creation. The worker receives the original request, its attachments and the
validated brief. The brief covers the problem, expected result, approach, uncertainty and
verification. The planner keeps raw evidence out of this message.

The composer keeps the same request ID on retry, including text-only requests. The Bridge checks the project
and request digest before planning and again after name reservation. A completed retry returns
the existing row. Standard task creation and conversation handoff use their existing paths.

## 9. Review engine (`TaskReviewRunner`)

### 9.1 Start

`POST /project-chat/review/start {project, session, model?, verifyUi?, uiVerifyMode?, effort?, lane?}`:

* `lane` (`fast`, `standard`, `deep`) is for this run only. `POST /project-chat/review/lane` saves one for the
  task, or clears it with `null`.

* 404 unknown task; 409 merged or landed, author turn running, review already active, a PR post in
  flight for this task, or zero commits since the diff base.
* Waits for any in-flight cache prune (`beforeStart`).
* Diff base ([`review-base.ts`](../apps/bridge/src/project-chat/review-base.ts)): the commit `origin` itself
  has (`git ls-remote`, fetched when missing, moving no local name) for `pr.base`, else the project's base
  branch, else `origin`'s default branch. A task shares one repository with the project, so it can move the
  local `origin/<base>`, a tag or the branch, and a diff against one of those shows what the task wants shown.
  - An answer is used for a minute. A review that starts and an automatic action ask again, and so does a
    merge in the task that has not been looked up yet.
  - Without an answer: the last commit `origin` gave, else `task.base`, the commit recorded when the copy was
    made, which can show too much and never too little. A base branch `origin` does not have is read locally.
    None of these is `confirmed`, and neither is an `origin` that is not the pull request's repository.
  - The reviewer is given the commit id for its git commands and the name (`origin/main`) in sentences. Git
    runs with `TRUE_HISTORY_ENV`, so `git replace` and grafts cannot show another history.
* What a review is worth (`comparisonHolds`): with a confirmed base, the diff the reviewed commit would merge
  is fingerprinted again and must equal the review's `diffHash`. If it does not, the review is `stale` even at
  the same commit, and a re-review starts from the whole task. The base moving on does not change that diff.
  After clean merges of the base the task's current commit is held to the same test (`coversHead`), and proof
  of a clean merge is saved only when it was made with a confirmed base.
* `diffHash`: SHA-256 of `git diff --full-index <base>...HEAD` with hunk offsets and blob `index` lines
  removed (binary sections kept as is).
* Model: the requested one (must be offered), else `pickReviewerModel` over `rankedModels` filtered to
  offered models; with `excludeAuthorProvider` it prefers another provider than the author
  (`lastCommitModel ?? model`), then another model, then the top candidate. A model and its `@fast` id are one
  model here, so neither reviews the other's work. With no ranking, or none of it on offer, the offered models
  are used in order without their `@fast` ids: Fast uses an allowance faster, so only a person's ranking or
  pick chooses it. The fallback after a failed review (`pickNextFallbackReviewerModel`) follows the same rules.
* Incremental round: when the newest review with a decision covers another commit, still holds and used the
  same model, its findings are sent with `git diff <reviewed> HEAD`. With merges of the base in between, only
  the task's own commits and the resolutions are sent, or the round becomes a conflict check
  ([9.2](#92-prompt)). In every other case the whole task diff is reviewed.
* The run is recorded (`round` = previous max + 1, or the same round for a conflict check, `revision: 1`), `coderReply` evidence is frozen from
  the previous round's handoff (§9.6), and execution continues asynchronously.

### 9.2 Prompt

`buildReviewPrompt`: preloaded diff (≤120 000 chars, lockfiles and minified assets excluded by pathspec
but listed), the task's requests in the person's words (first ≤4 000 chars, then every later one
the task's record holds, §3.1, with how many were left out; when the original request is lost the prompt says so and
heads the first one "Earliest message still held"), the coder's latest reply (≤2 500 chars head+tail), severity
definitions and the verdict rule, at most `MAX_REVIEW_NITS` (3) nits, the deterministic tamper
warnings, deep-mode directive when `effort: "deep"`, the global instructions, the repository's rules, and the live UI
check only when enabled and UI files changed (`review:ui` package script if present, else at most three
improvised Playwright attempts). Where the request has "done when" lines the reviewer compares the change
with each; a test removed, skipped or weakened so that a check passes is a blocker, scan warning or not.

The repository's rules are `readRepoReviewGuidance`: `REVIEW.md` of the root, then
`.meridian/review-rules.md`, both by `git cat-file blob <base>:<path>` and never from the task's copy.
Missing, empty or unreadable is not an error. One file is given as it is; two are given under `####`
headings with their names, the Meridian file last, with a line saying it wins where they disagree. They
share `MAX_REPO_REVIEW_RULES_BYTES` (16 KiB): each is sure of half and takes what the other leaves. A file
that does not fit is cut on a character boundary, followed by a line naming the file and the limit.

`assessReviewLane` classifies a task's diff into `fast`, `standard`, or `deep` (with optional path globs
under `## Review Lanes` in `.meridian/review-rules.md`, never from `REVIEW.md`, and per-task override via
`POST /project-chat/review/lane`): `deep` when any changed path matches a repo deep rule or built-in
high-risk path (auth, billing, security, migrations, CI/hooks/gates) or changed source lines exceed 800;
`fast` for docs and tests of any size, and, up to 150 changed source lines, for repo fast rules, styles/copy
and small UI tweaks (≤6 files, excluding transport/state/config plumbing); `standard` otherwise, and whenever `REVIEW.md`,
`.meridian/review-rules.md`, `.gitattributes` or a non-media file Git shows no lines for changed. `assessSuggestedEffort`
still drives the deep-review prompt directive.

For an incremental round (§9.1), `buildReviewPrompt` emits a scope-locked re-review prompt
(`### Re-review scope (locked)`): verify only the earlier open blockers, direct regressions of the fix
commits and any conflict resolution since, with zero new-scope fishing. The round number alone locks nothing:
a later round by another model is a full review.

**After a merge of the base.** `start` reads the first-parent history from the newest review with a
decision to `HEAD` (`readChangesSinceReview` in
[`review-resolution.ts`](../apps/bridge/src/project-chat/review-resolution.ts)) and sorts every commit
on it into one of three kinds: the task's own commits (kept as runs with no merge between them), a clean
sync (`git merge-tree --write-tree` of the two parents gives exactly the merge commit's tree), and a
resolution (it does not: Git stopped on a conflict, or the merge commit carries edits of its own). The
reader answers `null`, and the whole task is reviewed as before, when the reviewed commit is not on the
first-parent line (a rebase), a merge has more than two parents or a second parent outside the base's
history, more than 300 commits or 6 resolutions lie in between, or Git cannot answer. That includes
`git show --remerge-diff`, which needs Git 2.36 (`merge-tree --write-tree` needs 2.38).

| Since the earlier review | Earlier verdict | This run |
|---|---|---|
| Only resolutions (and clean syncs) | `approve` | **Conflict check**: `kind: "conflict_check"`, the round number of the review it follows, `incrementalFrom` set. The prompt's `### Conflict check scope (locked)` holds, per resolution, the remerge diff, the conflicted paths, and `git diff <merge base> <side> -- <paths>` for the task's side and the base's side. No task diff, no earlier findings, no integrity scan |
| Only resolutions | anything else | A normal round on the whole task diff |
| The task's commits and at least one merge | `approve` or `changes_requested` | A normal round, `### Re-review scope (locked)`: the earlier findings, the task's own commits one run at a time (never a diff across the merge, which would show the base's work as the task's), and each resolution under "Conflict resolutions since" |
| Only clean syncs | any | Nothing is stale (§9.5). A review asked for anyway is a normal round on the whole task diff |
| No merge | `approve` or `changes_requested` | The ordinary re-review above |

Another reviewer model than the earlier review's always reviews the whole task. A conflict check that
ends without a decision (`comment` or no verdict) is skipped when the next run looks for the review to
build on (`lastDecidedReview`), so a retry is a conflict check again. The remerge diff is read in
`start`, before the run exists, because whether it can be read decides whether the run is a round. A
remerge diff over 60 000 characters, or a side over 20 000, is left out and the reviewer is given the
command to read it.

In `shared/review-recommendation.js`, `DEFAULT_MAX_REVIEW_ROUNDS` (3) caps send-backs, for reviews a
person asked for and automatic ones alike: if open findings remain after Round 3 on distinct commits,
`recommendNextAction` returns `action: "decide"` (`decision: "cap"`) and the answer card at the top of
Details offers the four choices (*One more targeted fix*, *Switch model & fix*, *Ship anyway*, *Stop & rethink*)
instead of looping. A re-review of the same commit is not a round, and neither is a conflict check
(`conflictCheck` in the rule's input): a blocker it finds is sent back like a first finding. The other
decisions:

* `repeat`: the round, on changed work, raises a finding the round before raised (`repeatedFindings`, or
  the cockpit's `detectReviewDeadlock`). Below the cap this is not a decision: the action is
  `send_findings` with the reason that the reviewer still sees the problem after the fix, and the message
  built by `formatFindingsForTask` marks each such finding `(still open after the last fix)` and adds
  `REVIEW_REPEAT_NOTE`, so the task looks for a different cause. At the cap it is a decision.
* `dispute`: the task's reply disputes a repeated finding. A decision at once, in any round, because
  another round does not settle a disagreement.
* `changed` and `verify`: three requests for changes in a row with no finding in common. Supplied by the
  cockpit and shown as supplied; a single repeated finding never produces either.

The rule that turns these into an action is in `recommendNextAction` only. A caller that names a round
below the cap cannot get a `repeat` decision, whatever it passes. Unreviewed Fast-lane tasks recommend
`ship_merge` directly while keeping `Run Review` one click away; users can override a task's lane from
the Review controls or jump straight there via the lane badge pill.

### 9.3 Running

* `readOnly = !shouldVerifyUi`. A read-only reviewer is started with `look` access
  ([tool-access.ts](../apps/bridge/src/project-chat/tool-access.ts)): Meridian's look-only tools, or Muse's own
  reader and search, and no shell. Any other request is refused (`isLookOnlyRequest`), with two exceptions: a
  read inside the task's copy (`isCopyRead`, below), and the file Antigravity kept a long answer of a look-only
  tool in, for this review's own session only
  ([the rule](../TECHNICAL-GUIDE.md#what-meridian-decides-for-a-tool)). A reviewer that writes nothing has
  failed, and its error says what it asked for and was refused. A live UI check keeps the tool's normal start.
  While the tool is set to ask, `verifyUi: true` with UI changes is a 409, and a request without `verifyUi`
  runs without the check even when Settings has it on.
* Before the CLI starts: porcelain status (`--untracked-files=all`) and a refs snapshot of this
  worktree only (`HEAD` symbolic ref and commit, `refs/heads/<task branch>`).
* `sendWithTimeout`: `DEFAULT_REVIEW_TIMEOUT_MS` (12 min; `MERIDIAN_REVIEW_TIMEOUT_MS` or
  `deps.reviewTimeoutMs` override). On timeout the driver is cancelled and closed and teardown waits at
  most `TIMED_OUT_TEARDOWN_WAIT_MS` (5 s).
* A reviewing CLI's own file reader is answered by `isCopyRead`: allowed for a text file of the task's copy,
  by the check `read_file` uses, with the CLI's one-time option only, and refused for everything else
  ([the rule](../TECHNICAL-GUIDE.md#what-meridian-decides-for-a-tool)). Each refusal is noted on the running
  review (`refused`). The prompt names the look-only tools first, says a reader of the CLI's own works only inside
  the copy, and says a refusal does not end the review.
* `askOnceAfterRefusal`: when the first turn ends by itself with no reply and at least one request was
  refused, one more prompt goes to the same session within the time the review has left
  (`buildReviewAfterRefusalPrompt`): finish with what you have and give the verdict block. It is sent once.
  A review that was asked this gets no format-repair turn after it, and with no reply to it either the review has failed.
* `cancel()` escalates to driver close plus process-tree kill after 3 s.
* A [structured verdict](../TECHNICAL-GUIDE.md#review-verdicts-and-findings) comes only from
  initial assistant replies. Repeated equivalent decisions and consistent confirmations survive
  a denied tool. Missing, conflicting or malformed approvals yield a null verdict with a reason.
  A blocker forces changes even on approval. Warnings and nits remain advisory. The recommendation
  must pass `reviewerRecommendationAllowed`. Loading history rechecks unresolved rounds without
  treating later discussion as evidence or writing a replacement transcript.
  A trailing top-level `json` fence can supply a validated decision when no `meridian-review`
  fence is present. A finished reply with missing or malformed output can receive one format
  repair on the same driver within the remaining timeout. The original prose stays visible.
  The runner validates the repair separately and never retries a withdrawal or conflict.
* After the run: screenshots collected (≤6, 4 MiB) and the temp folder removed; status and refs re-read
  and compared with the look taken before the CLI started (`copyChanges`: newly uncommitted paths, and
  the copy's own `HEAD` and task branch). The comparison says that the copy changed, never who changed
  it. Who is asked of the task service: `deps.workInCopy` (`ProjectChat.workInCopy`) answers
  `{ started, active }`, a count of the work Meridian has begun in that copy since the Bridge started
  and whether any is going on. It is read before the first look and after the last, so work that began
  and ended in between is counted. A completed run whose copy changed is then one of three things:
  * *Meridian was at work* (the count moved, or work was active at either end): `changedDuring: "task"`.
    The run stays `completed` with its verdict, findings and summary.
  * *Nothing of Meridian's, and the reviewer could not write* (every read-only review):
    `changedDuring: "files"`, kept the same way, with no culprit named.
  * *Nothing of Meridian's, and the reviewer could run commands* (a live UI check): the run fails with
    `Reviewer violated read-only rule and modified …` as its `error`, verdict cleared.

  A run with `changedDuring` is out of date at every commit, the one it names included (§9.5), is never
  sendable, and is not something a later round builds on. With no change at all, paths that were already
  uncommitted before the review add the quiet note `dirtyWarning`: `The task has uncommitted changes (…).
  This review covers only <commit>.` A reviewer whose account cannot serve it is asked again with the
  same model on the next available account (`onAvailableAccount`), and its answers to questions likewise.
  A failure classified by `isFallbackEligibleReviewError` (no account left, a provider or CLI that could
  not be reached or started, no answer) gets
  `nextFallbackModel` (ranked ladder minus models tried for this commit). A missing Git snapshot limits
  detection: a look that failed proves nothing and changes nothing.
* `finally` always closes drivers, persists, publishes, calls `onReviewFinished` (schedules prune) and,
  when no review remains, `onIdle` (deploy restart check).

### 9.4 Follow-up questions (`reply`)

Only on a completed round, never while a review, author turn or PR post runs. The question and a
pending notice are mirrored into the task transcript (`recordReviewerMessages`, which does not move
`lastTurnAt`). The reviewer resumes its CLI session when the id still matches after start-up
(Codex/ACP may silently start a new one); a failed resume is retried once without it unless the error
indicates quota, billing or unsupported read-only Claude options. A follow-up never changes the verdict, and the
copy is not compared around it: the reviewer answering has no tool that writes, and what the task does to its copy
meanwhile is the task's business. The pending notice is replaced by the answer or error by id.

### 9.5 Freshness

`latestSummary` (sidebar poll) and `snapshot` compare the latest run's `commitSha` with `HEAD`
(`lastCommitSha` for the poll). A different `HEAD` is not stale when it equals `verifiedHeadSha`, or when
`verifyFreshness` walks from it back to the reviewed (or already verified) commit and finds only clean merges
of the base: each step is a two-parent merge whose second parent is in the base's history, `git merge-tree
--write-tree` of its parents gives exactly its tree, and the task's diff still has the review's `diffHash`. An
equal diff alone proves nothing about how a merge was made. The result is saved as `verifiedHeadSha` only
with a confirmed base (§9.1). The task list waits for the same check (`prepareSession`), so it never shows a
provisional verdict. The tried-model set is pruned when the commit changes.
A run with `changedDuring` (§9.3) is stale before any of this is asked, at every `HEAD`, and is never
given a `verifiedHeadSha`; the summary carries `changedDuring` so the list and the recommendation can
say why.

A person's message to a task whose latest review is `running` (`send` with no `reviewId`, also mid-turn)
is followed in the transcript by one notice, `status: "info"`: `A review is running. It will cover the
work before this message.` It is added once per review id.

### 9.6 Send-back handoff

`POST /project-chat/send {reviewId}` waits for the actual append. `prepareHandoff` runs after the chat
is open and immediately before the append: the latest run must be completed, not mid-question,
actionable (changes requested or a blocker/warning), not already sent back (with the one exception
below), and its commit (or verified
head) must equal the copy's `HEAD`; the text must hold exactly one header line, and it must equal
`reviewSendBackHeader(run)`. The header may be on any line (`sentReviewHeader`), so a person's own note can
come before or after it; no header, or two, is refused.

**A hand-off that was not worked on.** `sendBackStanding(task, run, history)` says how a sent round
stands, from recorded facts only: `working` (a turn is running, or one is owed after a restart),
`answered` (a finished reply follows the hand-off message), `stopped` (the message linked by
`sentBackMessageId` is `interrupted`, or still `pending` with nothing running, and the last turn did
not finish; `how` is `failed` or `stopped`, `cause` is the usage-limit text or the failed turn's
`lastTurn.failure` when recorded) or `idle` (at rest, with nothing to tie a reply to the findings). It
is sent as `sendBack` on `TaskReviewSummary` and `TaskReviewSnapshot`, stamped with the `sentBackAt` it
was read for. `sendableReview` accepts a round that was already sent only when its standing is
`stopped` and the request names that round; the check runs with the asking turn left out, since that
turn is the one that will carry the message. The accepted resend records a new message id and send time
on the same round, so a second request finds the standing `working` and gets the 409 "These findings
were already sent to the task." The round number does not change. The automation executor never
resends: a `resend` recommendation is a stop with the recommendation's reason.
Then the message id, send time and commit are recorded on the run (`revision + 1`) and published. The
prompt's status ends as `completed`, `interrupted` or `steered` (a user message arrived during the
turn). `POST /project-chat/review/send-back` is the older path and records no message id.

`replyToHandoff` finds the coder's answer to a sent round only by a unique matching header line (or the
recorded message id plus `reviewId`), stops at the next user message, resets on tool rows, and treats
interrupted, refused or steered prompts as unavailable or unanswered.

### 9.7 Post to PR

Completed round, open PR, not already posted, nothing active: `formatReviewPrComment` (an
  invisible character after every `@` that could begin a mention, in code too, over the finished comment) is written to a temp file and posted with `gh pr comment --body-file` (≤60 000 chars);
`postedAt`/`postedUrl` are persisted; duplicates answer 409.

### 9.8 Automation settings (storage and resolution only)

Eight settings say whether Meridian may finish a task a person started, start a draft that waited for
others, and merge a pull request that has no checks. This section covers where they are saved and how one value is resolved; §9.9 and §9.10 are what acts on them
([rules](../TECHNICAL-GUIDE.md#automation-settings), `shared/automation-settings.js`,
[contract](../shared/contracts/automation.d.ts)).

| Setting | Values | With nothing saved |
|---|---|---|
| `autoReview`, `autoResolveConflicts`, `autoMerge`, `autoStartDrafts` | `off`, `on` | `off` |
| `autoSendFindings` | `off`, `blockers`, `blockers_and_warnings` | `off` |
| `holdUiChanges`, `holdDeepLane` | `on`, `off` | `on` |
| `mergeWithoutChecks` (a project's only) | `off`, `on` | `off` |

| Level | Saved in | Read and write |
|---|---|---|
| Install | `automation` in `review-settings.json`, always every key | `GET` and `PUT /review/settings`. A `PUT` may name some keys; a body without `automation` keeps what is saved |
| Project | `automation` in the row's `project_settings`, only the overrides | `GET` and `PATCH /projects/settings?project=KEY`; a key set to `null` inherits again, `automation: null` clears them all |
| Task | `automation` on the task's row in the chat index, only the overrides | `POST /project-chat/automation {project, session, automation}`; `null` for a key inherits again. Tasks and drafts; a Project Chat tab answers 404 |

`resolveAutomation` takes the task's value, then the project's, then the install's. Each task row in
`GET /project-chat/sessions`, and `task` in `GET /project-chat/status`, carries
`automation: { values, sources, inherited? }`, where `sources` names the level each value came from (`task`,
`project` or `global`) and `inherited` has what the task would follow in place of each choice of its own. Every level is read with `readStoredAutomation`: an absent key inherits, and a key
that cannot be read becomes its safe value (`off`, or `on` for a hold) at that level, so it cannot
inherit `on` from the level above. Writes are strict: an unknown key or value is a 400 and nothing is saved. Only the settings' own names
count: a name every object has, such as `toString`, is an unknown key.
`mergeWithoutChecks` is read from the project alone (`PROJECT_ONLY_AUTOMATION_KEYS`): `on` in a write for the
install or a task is a 400, and a value saved there is not read.
When a project's settings cannot be read, a task resolves against the defaults, not the install's values.

`POST /project-chat/automation/pause {project, session, paused, reason?}` sets or clears
`automationPaused: { reason, at, by? }` on the row (`setTaskAutomationPaused`). `by: "automation"` marks a
pause automation made itself when it could not go on; a pause from the route or Stop has none. Pausing a paused task keeps
the first reason and time. A pause that cannot be read on load is kept as a pause. A stop for failed
checks, for checks that timed out waiting (`checks_timeout`), because no checks ran (`no_checks`), or for a pull request that still conflicted also carries
`cause: { kind: "checks_failed", pr, head, failed[] } | { kind: "checks_timeout", pr, head } | { kind: "no_checks", pr, head } | { kind: "conflict", pr, head }`
(`readAutomationPauseCause`; any part unreadable drops the cause and keeps the pause). Only a pause with
a cause (§9.9), or one marked `commitRefused`, once the commit is settled, can be lifted without a person, and a person's pause replaces either. Resuming a paused task
(`paused: false`) resets `automationWait`'s clock while preserving its `rerun` history and releases any
wait-timeout or no-checks `stopKey` for the current head so its checks get a fresh wait window. Both task routes answer
`{ ok, overrides, automation, automationPaused }`.

### 9.9 Automation executor

`TaskAutomation` ([`project-chat/automation.ts`](../apps/bridge/src/project-chat/automation.ts)) is created with
the review feature and presses a task's recommended button when its setting is on
([rules](../TECHNICAL-GUIDE.md#automation)).

**What tells it about a task** (`notify(project, session)`; never a timer):

| Event | Where |
|---|---|
| A turn of the task ends; its plan completes; its pull request is first seen conflicted or its checks finish cleanly on an unpaused task; its automation overrides or pause change | `ProjectChat.emitTaskSettled` → `addTaskSettledListener` |
| For a task stopped with a saved cause, or an unpaused task waiting on checks or with automation on: what is known of its open pull request changed at a status read (`markPullRequest`); the sweep read that pull request and found it open (`pullRequestReadAgain`) | `ProjectChat.emitTaskSettled` |
| A review or reviewer question ends | the runner's `onReviewFinished`, which also re-reads every task that was waiting for a review slot |
| The install's settings are saved (`PUT /review/settings`); a project's are (`PATCH /projects/settings`) | `notifyAll()`, `notifyAll(project)` |
| The Bridge started | once, after `resumeInterruptedTasks` (`setAfterRestartPass`) |

**A stop whose cause is over** (`recover`, first in every evaluation). For a row paused with
`by: "automation"` and a `cause`, at rest, with a setting on or a merge the person asked for: read `projectStatus` (the copy's head; the
pull request must be open, the cause's number, with no refused merge and no conflicts in the copy), then
`taskPullRequestEvidence` (one `gh pr view` with the checks, asked for this call), and pass both to
`automaticStopIsOver`. A `no_checks` stop is over once any check shows at the head, or once the project's
`mergeWithoutChecks` is `on`. On a no, read the row again and pass its `lastTurn` to `automaticStopIsSuperseded`: yes
only for a `checks_failed`, `checks_timeout` or `no_checks` stop whose `head` is not the copy's, when GitHub has the pull request at the
copy's head and the last turn finished after the stop, without the waiting line, on that very commit
(`lastTurn.commit`). On a yes from either, read the row again and call `liftAutomaticStop(project, session, pause,
line)`, which clears the pause only if it is still the one read (same `at`, same `cause`, still
automation's) and adds the line; then release the stop's `stop:<head>:<reason>` key. Nothing else is done
there: the evaluation below runs as for any task. Any other pause ends the evaluation as before.

**A merge a person asked for** (`ship`, first in `evaluate`, with any settings). For a row with
`mergeWhenChecksPass`, at rest and not paused: read `projectStatus`; a refused or held commit (`refusedCommit`)
leaves the task to the person; a reply recorded at or after `mergeWhenChecksPass.since` that asked a question
(`lastTurn.waiting`) leaves the task on its Question card, one that ran out of accounts (`lastTurn.usageLimit`)
or failed or was stopped pauses without a liftable cause (`stopOnce`), and only a clean repair or conflict
resolution advances `mergeWhenChecksPass.head` (as does `allowChecks` for a held commit from a clean repair);
a head that is not the remembered one cancels the request (including after Resume when a failed repair left a
partial commit); a conflicted pull request is otherwise left to the ordinary look below (which, while a merge
waits, acts only for `resolve_conflicts`, and `chooseAutomaticAction` skips `resolve_conflicts` when the last
turn failed, was stopped or asked a question); otherwise `merge(..., ship)` reads the checks with
`judgeChecks` for that head, waits with `recheckLater`, and merges through
`openPr({ merge: true, beforeMerge })`, whose callback reads the row's request, the head, `refusedCommit`,
`shipTurnIssue` and the pause again inside the merge lock. A stop with a saved cause (`checks_failed`,
`checks_timeout`, `no_checks`) keeps the request and `recover` lifts it as for any task; a stop without one
during `merge` cancels the request.

**One evaluation** (`evaluate`), one at a time per task: read the row (`automationTask`); stop if every
setting is off, the task is paused, running or merging; read `projectStatus` and the review `snapshot`;
read the row again; build the rule's input (`automationRecommendationInput` →
`recommendationStateForTask`, with `reviewDecisionEvidence` and `summaryFromSnapshot` from
`shared/review-evidence.js`); ask `recommendNextAction`; pass the answer through
`chooseAutomaticAction`. A plan with a step left, and an open pull request whose last merge was refused
for a reason other than a conflict, are skipped as the cockpit skips them.

| Recommendation | Setting | Call | Key |
|---|---|---|---|
| `run_review`, `re_review`; `ship_merge` on an unreviewed Fast-lane task | `autoReview` | `runner.start(project, session)` | `review:<head>`; the one retry of a failed review is `review-retry:<head>`, with `nextFallbackModel` when offered |
| `send_findings`; `ship_merge` on an approval with warnings below round 3 (`blockers_and_warnings` only) | `autoSendFindings` (`blockers` needs a blocker or `changes_requested`) | `sendReviewFindings` with `formatFindingsForTask(run, previous)` | `send:<review id>` |
| `resolve_conflicts` for an open, conflicted pull request | `autoResolveConflicts` | `openPr({ merge: true, resolveConflicts: true })` | `resolve:<head>`, counted in `automationResolves` (at most 2) |
| `ship_merge` with a completed approval of this commit, no blocker, and no hold | `autoMerge` | no pull request: `openPr({ merge: false })`; open pull request with checks passed: `openPr({ merge: true, beforeMerge })` | `open-pr:<head>`, `merge:<head>` |

`claimAutomationAction` appends the key to `automationActed` on the row (the newest 60) and saves before
the call is made; a key already there, or a failed save, is no action. A `stop` (review failed twice or
cancelled, no verdict, an answer without a commit, no account left for a turn, a refused call) sets
`automationPaused` with one line and is itself keyed `stop:<head>:<reason>`.

**A refused commit.** Looked at before anything in the table, also in a plan with steps left. With
`autoSendFindings` not `off` and the task neither paused nor busy, `commitRefusalNext`
([commit-refusal.ts](../apps/bridge/src/project-chat/commit-refusal.ts)) answers `send` (calls
`sendCommitFailure`, §6.1, with `by: "automation"`), `limit` after `MAX_AUTOMATIC_COMMIT_SENDS` sends,
`unchanged` when this work was sent before, `fault` when no change can settle it, or `person` for a commit that
waits for an OK and a reply that did not end cleanly. `limit`, `unchanged` and `fault` stop once per refusal
(`commit-stop:<at>`) with `automationPaused.commitRefused`; a commit that goes through, or a copy with nothing
left, lifts that stop and says so.

**The merge.** `chooseAutomaticAction` answers `merge` or, when the merge is left to a person (a hold,
warnings still open under `blockers_and_warnings`, or `autoMerge` off with `autoReview` on), `ready`
with one line that is added to the transcript once (`ready:<head>:<why>`). A project with no `origin` is
such a hold (`ready:<head>:remote`); its tasks are read again once it has one. For `merge`, the executor:

1. With no open pull request, claims `open-pr:<head>` and calls `openPr({ merge: false })`. The turn's end
   brings it back. When the branch already had a pull request made outside Meridian, `openPr` only
   adopts it and starts no turn, so the executor notifies itself and goes on to the checks at once.
2. Reads the checks (`taskPullRequestChecks` → `pullRequestChecks`) and passes them to `judgeChecks` with
   how long this head has been waited for (`automationWait: { head, since }` on the row, started at the
   first look) and the project's `mergeWithoutChecks`. `readChecks` returns `state: "none"` (never `"passed"`)
   when no check succeeded because all were `SKIPPED` or `NEUTRAL`, and `judgeChecks` treats zero succeeded
   checks the same way; skipped or neutral checks beside at least one `SUCCESS` still count as `"passed"`.
   `go`: every check finished and at least one succeeded for this head, or none ran, the project allows that
   and the head has been waited on for `CHECKS_SETTLE_MS`.
   `wait`: pending, unreadable, none so far, or GitHub's head is another commit; the task is read again after `CHECKS_RECHECK_MS` (`recheckLater`, one timer per task). `stop`:
   a failed check, a wait longer than `CHECKS_TIMEOUT_MS`, or still no checks after `NO_CHECKS_SETTLES`
   settle times (three minutes) in a project that does not allow it, saved as the cause `no_checks`. A failed check goes to the task first
   when `autoSendFindings` is not `off` (below); the stop is what is left when it does not.
3. Claims `merge:<head>`, adds its line, and calls `openPr({ merge: true, beforeMerge })`. Inside the
   merge lock, after the push and the sync with the base, `beforeMerge({ headMoved })` throws when the sync
   added a commit, or when a fresh `read` of the task no longer answers `merge` for the same head, or the
   checks no longer say go. Every `gh pr merge` (manual, automatic, Ship & Merge, and revert) passes
   `--match-head-commit` for the commit whose checks were read (`mergePullRequest`), so a branch that moved on
   GitHub in between is refused (`head_moved`) without merging. A throw leaves the pull request open; the
   claim is released, because nothing was attempted, and the task is read again.
4. On any other failure: when the pull request is now marked conflicted, a line says so and the task is
   read again (the rule recommends resolving); otherwise the task is paused with the reason and the claim
   stays, so that commit is not tried again.
5. On success, `notifyAll(project)`.

**Failed checks.** A failed verdict at the gate (an automatic merge or `ship`), and failed checks on an
approved task whose merge is left to a person (`ready`, or `approved` when `autoMerge` is off, with
`autoSendFindings` not `off`), are first judged by `judgeFailedChecks`:

1. No `automationWait.rerun` for this head: `ProjectChat.rerunFailedChecks(project, session, head)`. It reads
   the pull request again, writes `automationWait = { head, since, rerun: { at, runs, times, checks } }`, counts
   it in `automationRetries.reruns` (`MAX_AUTOMATIC_RERUNS` for a pull request) and runs
   `gh run rerun <id> --failed --repo <host/owner/repo>` for each run of `rerunnableRuns`. `rerun` says one
   line, sets `waiting_checks` and ends the look with a recheck; `none` and `refused` go on; `moved` reads
   the task again.
2. A rerun with `runs > 0` asked less than `settleMs` ago: wait.
3. `ProjectChat.taskBaseChecks` (`baseBranchChecks`: `gh api graphql`, values passed with `-f`). Names that
   failed the code on both sides are saved with `recordChecksOnBase` (`pr.checksOnBase`). All of them:
   `waitOnBase` (the record gets `waiting`, later `overdue`; one line per head; `rerunBaseChecks` once per
   base commit for the project; activity `waiting_base`; a re-read after `baseRecheckMs`). Some: they are
   passed to the send as `onBase`. Unreadable: none, and a task already waiting keeps waiting.
4. A waiting record whose checks no longer fail on the base, with no newer base commit running: for a merge,
   `bringBaseIn` (claim `base-sync:<head>`, `countBaseUpdate` up to `MAX_AUTOMATIC_BASE_UPDATES`, then `openPr`
   with a guard that always holds the merge); for a merge left to a person, the record is marked `basePassed`
   and one line says so.
5. Names that are on the project's unreliable list, in the base's `recent` failures or in the waiting record
   get one more `rerunFailedChecks(..., { again: true })`, up to `MAX_RERUNS_PER_COMMIT` for the head.

What is left is the task's own. With `autoSendFindings` not `off` it calls
`sendFailedChecks` (§7.4a) with `by: "automation"` and the head it judged. The service's record is
the once-per-commit guard. Before the call it stops, with the reason, when `pr.checksSent` already has
this head (the task answered without a commit or ended waiting) or has `MAX_AUTOMATIC_CHECK_SENDS`
consecutive commits; a last turn that failed, was stopped or ended waiting is left to the person, with
the ordinary stop for failed checks. When a person owns the merge, checks with no code failure leave the ready notice, hold or quiet approval intact, including a second read that returns `not_fixable`. At the automatic merge gate that refusal stops with the service's
sentence; `head_mismatch`, `not_failed`, `busy` and `changed` mean the world moved and the task is read
again; any other fault pauses with "Could not send the failed checks…". The turn's end brings the task
back as a new commit. An automatic merge needs that commit reviewed like any other; a merge the person asked
for goes on once its checks pass.

`restartBlockers.shipping` counts every key in `merging` that has no turn, so a merge or a landing in
flight holds a restart whoever started it.

**A turn's outcome.** At the end of a task turn that is not a plan step, the row gets
`lastTurn: { outcome, at, waiting?, usageLimit? }`: `finished` (ended by itself, committed), `stopped`
(the person's Stop) or `failed`. `waiting` is the reason from a closing `MERIDIAN-TASK-WAITING:` line
(`parseTaskWaiting`; the line is removed from the reply; never read from a turn that opens or merges a pull request). `usageLimit` is the message of a turn that no account was left to serve (each account and why); a
turn that carried on with another account does not set it. A turn
that never reached its commit overwrites an earlier `finished` with `failed`. The session list carries
the waiting reason as `waitingFor` on a task's row while no turn is running, so a screen can ask the
person for the answer (the phone's next-step bar does); a running turn is the answer being worked on,
and the next turn's outcome replaces it. The task briefing carries
the instruction for the line (`TASK_WAITING_INSTRUCTION`), and its wording version was raised so
sessions already at work are told once.

**Pause and resume.** `POST /project-chat/cancel`, for a task with any setting on, calls
`pauseAutomationForPerson`. `POST /project-chat/send` without a `reviewId` records nothing: a working
task is skipped by the executor, and the end of the reply is a settle event that reads it again. A call
the executor had chosen and that the service refuses with `detail.busy` (`TASK_BUSY`: the task started
working on a message first) has its once-per-state record released and is not a pause (`stepAside`). `openPr` makes that refusal
again inside the project's merge lock, before the push and the sync and once more before the merge, so
a turn that began during the wait for the lock is never pushed, synced or merged under. At
start, `releaseMessagePauses` clears each `automationPaused` whose reason is "You sent the task a
message." and that has no `by: "automation"`, before the startup pass reads every task. `POST /project-chat/review/start`, `POST /project-chat/send` with a `reviewId`, `POST /project-chat/pr`,
`POST /project-chat/pr/checks/send`, `POST /project-chat/commit/send`, `POST /project-chat/plan/start`,
`POST /project-chat/plan/retry`, `POST /project-chat/plan/done`, `POST /project-chat/plan/skip`,
`POST /project-chat/checks/allow`, and `POST /project-chat/branch/return` call
`resumeAutomationForAction`; so does `POST /project-chat/automation/pause` with `paused: false`.
`POST /project-chat/plan/pause` keeps any pause in place. The plan routes await
`resumeAutomationForAction` before building `answeredSession`, so the returned session reflects
`automationPaused` cleared. On `POST /project-chat/checks/allow`, `allowChecks()` returns `true` only when the commit succeeds (and
`false` when the allowed hook still refuses it): the route resumes automation only on `true`. When
`allowChecks()` already cleared an automation-created `commitRefused` pause via `endCommitStop` and
appended the resumed sentence to its notice, `resumeAutomationForAction` is a no-op while lifting any
other pause (such as a person pause from Stop). When the allowed hook still refuses the commit, any
existing pause stays in place. Each resumed pause adds a line to the transcript. `pauseAutomationForPerson` leaves a task that is already paused alone,
except that it replaces a stop with a saved cause by the person's pause, with any settings and before
anything is awaited. Automation's own calls go to the service, not through these routes, so
they neither pause nor resume anything.

**What it is doing.** `ProjectChat.automationActivity` keeps, in memory, one `TaskAutomationStatus` per task,
which the session list and the task's status carry as `automationStatus`. It is not saved, and the executor
decides nothing from it. The rule and its reason are in the
[technical guide](../TECHNICAL-GUIDE.md#whose-turn).

| `state` | Said when | `detail` |
|---|---|---|
| `looking` | A turn, plan, review or check ended, or a setting or pause changed (`oweAutomationLook`); `next` is the step the look will come to: `review`, `send`, `send_commit`, `resolve`, `checks` or `merge` | |
| `review_queue` | Two automatic reviews run already; `ahead` is how many tasks joined the line earlier | |
| `reviewing`, `sending`, `sending_checks`, `sending_commit`, `resolving`, `opening_pr`, `merging` | The executor starts that step | |
| `waiting_checks`, `waiting_base` | A re-read of the checks or of the base branch is due | What is waited for |
| `held` | Ready, and a hold, or automatic merging being off, leaves the merge to the person | Why, with the setting and where it was set; `setting` names it |
| `stalled` | The task is given back: the look threw, the step was tried before without a result, or nothing was heard of it for `AUTOMATION_STALL_MS`; `brief` is the reason in the few words a row has room for | The reason, as a sentence |

A look replaces it, a look with nothing to say clears it (`endAutomationLook`), and a pause clears it.
`shownAutomationStatus` puts it on the row, and leaves `looking` and `stalled` out unless `automationNext`
finds a step of automation's for the task, which it adds to `looking` as `next`. The watchdog (`automationMadeNoProgress`) goes on waiting while
a turn, plan worker, review, merge or close of the task runs, or while `TaskAutomation.isWaiting` says that the
task is in line with every slot taken or has a re-read due. `taskTurn(row)`
([`shared/task-turn.js`](../shared/task-turn.js)) turns a row into whose turn it is: `agent`, `meridian`,
`person` or `null`, with a `label` for the row and `says` for everything longer: the path of a task Meridian
has, or the reason a task was given back. The UI reads it through `meridianStep` and `stalledReason`
([`task-answer.js`](../shared/task-answer.js);
[words and icons](../TECHNICAL-GUIDE.md#sidebar-status-vocabulary)).

A review start that is refused because one runs already carries `reviewRunning` (`REVIEW_RUNNING`). The executor
then clears what it said and leaves the task to that review.

**On screen.** Settings → Automation reads and writes `/review/settings`; a project's Automation
category is part of `PATCH /projects/settings`; the strip near the top of a task's Details
([`TaskAutomation.tsx`](../apps/ui/src/chat/TaskAutomation.tsx)) calls the two task routes, and so does
**Resume automation** on the answer card above it when resuming is the step. All three
draw [`AutomationControls`](../apps/ui/src/automation/AutomationControls.tsx), and the words for a task's
state come from `automationLine` in
[`automation-text.js`](../shared/automation-text.js)
([rules](../TECHNICAL-GUIDE.md#automation)).

The facts beside the merge button ([`mergeFacts.tsx`](../apps/ui/src/chat/mergeFacts.tsx)) are made in the UI from
the latest review, the pull request's `checks` and the screenshots the screen has already read; no route serves
them. `checks.state` is `none` only when GitHub was asked about that commit and reported none, so a missing
`checks` reads "Not known yet" and never "No checks ran"
([rules](../TECHNICAL-GUIDE.md#what-was-really-checked)).

### 9.10 Drafts that start by themselves

What `autoStartDrafts` acts on. The rule and its reasons are in the
[technical guide](../TECHNICAL-GUIDE.md#drafts-that-start-by-themselves); the code is `startDueDrafts` in
[`project-chat.ts`](../apps/bridge/src/project-chat.ts) and [`draft-start.js`](../shared/draft-start.js).

| Saved on the draft's row | Meaning |
|---|---|
| `draftWait.links[].commit` | What a prerequisite merged as. Kept because the finished task may be cleared first |
| `draftStart.state` | `waiting`; `due`, everything has merged and the start is not settled yet; `ready`, the start is the person's |
| `draftStart.stayed` | `{ why, at, reason? }`: why Meridian left it: `off`, `held`, `paused`, `edited` or `failed` (with the reason) |
| `draftHold` | `true` waits for the person, `false` starts by itself. Absent: the title decides |

1. Each index save runs `refreshDraftWaits`, which turns `waiting` into `due` in the save that records the last
   merge. After the save the store calls `startDueDrafts`. After a Bridge start it runs first when the restart pass (§5.3) has ended.
2. For each `due` draft: wait for the project's merge lock, resolve the setting, and look at the hold, the pause and unsaved edits.
   Anything that keeps it writes `ready` with `stayed`.
3. `startDraft` (§8.2) with the draft's own model. It checks that an account is left, asks `origin` for the base branch
   and checks that it contains every `links[].commit`, reads the row and the settings once more, and makes the copy
   from that commit. A draft whose contents changed before the copy is begun starts again, for three attempts in all.
4. The transcript gets one line before the opening turn. A failure writes `ready` with `failed` and is not repeated.

Routes, besides `POST /project-chat/automation` for the setting on one draft:

| Route | Field |
|---|---|
| `POST /project-chat/session/create` with `draft: true` | `hold` |
| `POST /project-chat/session/draft` | `hold` saves the choice. `editing: true` says the draft is open with unsaved changes, and holds the start off for `DRAFT_EDIT_MS` (20 s); it saves nothing. Any other value is a 400 |

A draft that waits for something carries `draftStart: { able, hold, holdBy, state, after?, check?, stayed? }` in `GET /project-chat/sessions`,
where `state` is `waiting`, `starting` (`due` on disk) or `ready`. `after` lists the tasks it waits for as `{ title, session?, merged }`, and
`check: true` says that something only a person can settle stands in the way (a condition, or a task that closed, is missing or is ambiguous).
`draftStart(row)` in `shared/draft-start.js` words it for every surface; `draftsAfter(id, rows)` gives the drafts that wait for a task.

The screen puts the `session` that a create, a draft's save or start, or a plan's button answers with in place of the listed row. The
Bridge therefore gives it the same `automation`, `automationPaused` and `automationStatus` as the list (`answeredSession`), and
`withAnsweredRow` in the UI keeps the row's own when a Bridge of an earlier version sends none.

A row with `creating` set is left out of the list, with one exception: a draft in `draftStarts` stays in it as a draft, with no branch and
no folder, until it is a task.

## 10. Build-cache pruning, sweeping, disk

* **Idle prune.** After a task turn or review ends, a timer (2 min) prunes ignored build folders
  (`target`, `target-staging`, `dist`, `.vite`, `.turbo`, `__pycache__`, `.next`, `.nuxt`,
  `.svelte-kit`, `.parcel-cache`; `node_modules` and extra names only by `meridian.yaml` opt-in) in tasks
  with commits or an open PR. Guards: inside the task home two levels deep, on a `task/` branch, own
  worktree, no tracked file under the folder, no write within the grace window, no process referencing
  the folder, and no turn/edit/merge/close/review (re-checked before each delete). Busy or in-use
  reschedules up to 3 times. `send`, `openPr`, review start/reply, close and dispose wait for a running
  prune.
* **Manual sweep.** `POST /diagnostics/sweep-tasks [{project}]` prunes all idle tasks (including ones
  without commits; 30 s write grace; one process snapshot) and, unscoped, also runs the reconciliation
  sweep; returns counts, skipped entries, `freedBytes` (drive delta or cached size delta, never invented
  from a stale cache) and a refreshed disk snapshot. One at a time (429).
* **Reconciliation sweep** (`TaskWorktreeSweeper`, 15 s after start, then every 30 min): settles
  interrupted rows; per project, clears stale `cleanupError` on rows whose folder is gone; removes
  folders without `.git` only when what remains is empty or disposable; removes orphan worktrees (no row
  or `landed`) only when the process probe is `ok` with no match, the tree is clean, no extra ignored
  files exist, the branch is `task/…`, and (unlanded) no task-only commits exist. Rowless entries
  require `loadedCleanly` and a matching `.meridian-owner`. Merged-unlanded rows get cleanup-only retries
  (when a merged row lacks `pr.headSha`, landing and retry lazily fetch and save it with
  `pullRequestState` before verifying that no local commits sit past the PR head, still refusing if
  GitHub cannot be reached);
  open PRs are checked with `gh pr view` (≤20 per pass, least recently checked first, stops when `gh`
  looks unavailable) and externally merged ones are landed.
* **Disk.** `GET /diagnostics/task-disk[?driveOnly=1|?refresh=1]` answers immediately from `statfs`
  plus the cached per-project sizes (15 min TTL, one background walk at a time, generation counter so an
  invalidation during a walk keeps the cache stale). `warning` when free space is below
  `min(50 GiB, 10 % of the drive)`.

### Generated files and partial cleanup

[Worktree inspection](../apps/bridge/src/sessions/worktree.ts) runs `git -c core.longpaths=true status` (so long Windows paths inside ignored build trees or linked dependency folders do not trigger `Filename too long` warnings) and surfaces the underlying Git stderr/exit detail when status fails instead of discarding it. It checks ignored entries down to individual paths, including when Git reports a collapsed parent. Automatic cleanup rechecks at removal. Bulk rebuildable directories have a separate policy from [recognized tool files](../apps/bridge/src/sessions/generated-files.ts). Projects can also opt into extra post-merge-only ignored files or folders via top-level `cleanup_extra_paths` (or `cleanupExtraPaths`) in `meridian.yaml` (e.g. `out`, `.venv`, `debug.log`); this list is read by `checkSessionClose`, `removeSessionWorktree`, `clearRemnants` and the sweep only during post-merge landing/reconciliation (never during manual close, and separate from `prune_extra_dirs` so environments such as `.venv` are never pruned mid-task). That classifier accepts regular files no larger than 2 MiB, checks the schema of the supported Impeccable hook cache, fingerprints stock pytest and Ruff metadata and recognizes specific cache payloads. During landing, the same recognized-tool-file check also walks untracked folders so generated caches such as `.impeccable/hook.cache.json` do not block cleanup in repos that do not gitignore the folder, while non-disposable files such as `.impeccable/config.json` remain protected and are named directly by path in the refusal message. An accompanying project configuration, edited metadata, unknown file, untracked symlink or unreadable entry is not exempt just because its parent is ignored or listed. Links are unlinked without walking or modifying their targets.

`Files retained for review.` reports intentional preservation, not a Git operation failure. The sidebar and Details distinguish these states; the transcript directs you to Details. Save retained files before removing leftovers. Reconciliation can retry a merged Git copy or inspect loose remnants after Git released it; it must not delete a branch later created under the same name. Exercise both paths with [sweep tests](../apps/bridge/src/sessions/sweep.test.ts), including interrupted and checked-off rows.

## 11. Builds after a landing (`PostMergeDeploy`)

`onLanded` acts only for Meridian's own repository that this Bridge was built from, and only when
`HEAD` moved. For that checkout it is the updater that calls it, after the person confirms an update:
a task landing never moves the served checkout (§7.3). It classifies `git diff --name-only before..after`: `apps/ui/` or `shared/` → UI build,
`apps/bridge/` or `shared/` → Bridge build, `apps/runtime/` → Runtime counted only. Builds run one at a
time through one promise queue. A successful Bridge build auto-restarts the Bridge once the queue is
empty and nothing holds the restart; a manual restart while something does is queued; `restart-bridge`
answers 409 while any build runs. What holds it is `restartBlocking`, the total of `restartBlockers`
(§5.3): Project Chat turns, reviews, pull request turns and task work with no resume mark. Task turns
and plan steps that are marked do not; `prepareRestart` (`markWorkForRestart`) saves their marks just
before the hand-off (to the launcher that started the Bridge, otherwise to `restart-service.ps1`), and a failed save holds the restart
(`resume_marks_unsaved`, retried at the next `onChatIdle`). The script's own wait reads
`/health.restartBlocking`. `restart-runtime` is explicit (stamped `cargo build --release --target-dir
target-staging --locked`, then the swap script) because it closes every tile. `bridgeStale` compares
the running build stamp with `apps/bridge/dist/build-info.json`. A build
that fails leaves `dist` and that stamp as they were (`scripts/staged-build.mjs`), and `lastError` carries
the compiler's first error line with machine paths removed (`buildFailureLine`).

## 12. Invariants (check these when changing the code)

1. Validation happens at the HTTP edge: project key must match exactly one registry row with an absolute
   folder; session ids ≤64 chars; bodies ≤8 KiB (draft/start 64 KiB, create/send 8 MiB, review reply
   140 KiB); attachments ≤6, ≤4 MiB total, canonical base64, image types limited
   and checked against the file's first bytes. `send`, `session/create` and `review/start` are each taken
   60 times a minute, then 429 with `Retry-After`. New work is a 429 with `atCapacity` while 16 turns or
   8 reviews run; a steer, a plan's next step, a resumed turn and automation are not held to it.
2. One turn per session; a session's row moves in the list only when a turn starts or ends.
3. Every task turn ends with the copy committed or with a notice saying why not.
4. Only a finished, un-stopped, not-cut-short reply becomes a PR; Stop is refused once publishing starts.
5. All merges and landings of one project are serialized by `withProjectMergeLock`.
6. Separate user-confirmed close from automatic cleanup: stamps from the former cannot authorize the latter.
   Recheck ignored leaves, links and merged commit identity at the removal boundary.
7. A close is persisted (`closing`) before anything is deleted, and finished by asking git, not by
   looking at the folder.
8. Rowless cleanup requires a clean store load and task-home ownership.
9. Process probes fail closed (`unknown` blocks) for close, landing and sweep; the boolean in-use check
   used by pruning returns "in use" on failure.
10. Files or refs that changed during a review make its result out of date, and name no culprit. Only a
    reviewer that could run commands, with no work of Meridian's in that copy, has failed its review (§9.3).
11. Carry an approval to another commit only after both the merges and the reviewed diff are verified (§9.5).
12. Review history keeps verdicts and findings over transcripts and screenshots.
13. A task's preview starts only from `POST /project-chat/preview/start`. Visual proof starts no
    server and no script: it only takes in PNG files the task's session saved to its drop folder.
    Every process tree is killed through `killProcessTreeAndWait` (never a bare `taskkill`), and
    each preview runs under a detached
    supervisor so a killed Bridge cannot leave a dev server behind.
14. The restart resume takes a row's `resumeOnRestart` off disk before it starts anything for that row,
    and never marks a pull request turn or a Project Chat tab (§5.3).
15. What a Bridge restart waits for and what is marked to resume come from `restartMarkFor` alone. Work
    is either marked, and cut off by a restart, or unmarked, and waited for; never neither.
16. Clear chat copies a conversation before it empties it, and never applies to a task (§5.4).
17. Only a draft whose saved state is `due` starts without a person, and every way out of `due` is saved, so one
    change to ready leads to at most one automatic start (§9.10).

## 13. Tests

| Area | Tests |
|---|---|
| Turns, steering, attachments, persistence, task sessions, commit, PR, Ship & Merge, landing, status, tabs, drafts, merge lock, auto-title, dispose | [`project-chat.test.ts`](../apps/bridge/src/project-chat.test.ts) |
| A pull request made outside Meridian, a copy off its task branch, a blocked plan step | [`project-chat-task-truth.test.ts`](../apps/bridge/src/project-chat-task-truth.test.ts), [`project-chat/plan-run.test.ts`](../apps/bridge/src/project-chat/plan-run.test.ts) |
| Automation settings: defaults, the three levels, damaged values, a task's overrides and pause | [`automation-settings.test.ts`](../apps/bridge/src/automation-settings.test.ts), [`project-chat-automation.test.ts`](../apps/bridge/src/project-chat-automation.test.ts), [`review-settings.test.ts`](../apps/bridge/src/review-settings.test.ts), [`project-settings.test.ts`](../apps/bridge/src/project-settings.test.ts) |
| Conflict check: a correct resolution, a dropped side, an edit hidden in a merge commit, two merges, a merge with ordinary commits, a clean sync, a Git without `--remerge-diff`, the round cap (real temporary repositories) | [`project-chat/review-resolution.test.ts`](../apps/bridge/src/project-chat/review-resolution.test.ts) |
| Automation: the rule for what may be done unasked, the executor, once per state; and end to end on a real repository | [`project-chat/automation.test.ts`](../apps/bridge/src/project-chat/automation.test.ts), [`project-chat-automation-flow.test.ts`](../apps/bridge/src/project-chat-automation-flow.test.ts) |
| Whose turn a task is: the rule, the line for reviews, and every list from a reply to its merge, through a stall and a restart | [`task-turn.test.ts`](../apps/bridge/src/task-turn.test.ts), [`project-chat/automation-line.test.ts`](../apps/bridge/src/project-chat/automation-line.test.ts), [`project-chat-task-turn-flow.test.ts`](../apps/bridge/src/project-chat-task-turn-flow.test.ts), [`nextStepCoverage.test.ts`](../apps/ui/src/chat/nextStepCoverage.test.ts) |
| The round cap and the repeat, dispute, verify and changed decisions | [`review-recommendation.test.ts`](../apps/bridge/src/review-recommendation.test.ts), [`TaskReviewPanel.test.tsx`](../apps/ui/src/chat/TaskReviewPanel.test.tsx) |
| Account switching | [`project-chat-accounts.test.ts`](../apps/bridge/src/project-chat-accounts.test.ts) |
| Unread fields | [`project-chat-attention.test.ts`](../apps/bridge/src/project-chat-attention.test.ts) |
| Sync with base before merge | [`project-chat-autosync.test.ts`](../apps/bridge/src/project-chat-autosync.test.ts) |
| `mergedAt` / `doneAt` | [`project-chat-completion-time.test.ts`](../apps/bridge/src/project-chat-completion-time.test.ts) |
| Drafts | [`project-chat-drafts.test.ts`](../apps/bridge/src/project-chat-drafts.test.ts) |
| Project context brief and its cap, create with `start` and `context`, unchanged create calls | [`project-chat-quick-task.test.ts`](../apps/bridge/src/project-chat-quick-task.test.ts) |
| Open-task limit | [`project-chat-open-task-limit.test.ts`](../apps/bridge/src/project-chat-open-task-limit.test.ts) |
| Idle prune | [`project-chat-prune.test.ts`](../apps/bridge/src/project-chat-prune.test.ts) |
| Orphaned tool rows | [`project-chat-recovery.test.ts`](../apps/bridge/src/project-chat-recovery.test.ts) |
| Context reading: stream, save, restart, replaced session | [`project-chat-context.test.ts`](../apps/bridge/src/project-chat-context.test.ts); per-CLI extraction in [`usage/context-usage.test.ts`](../apps/bridge/src/usage/context-usage.test.ts) and [`project-chat/cli-drivers-context.test.ts`](../apps/bridge/src/project-chat/cli-drivers-context.test.ts) |
| Opening a saved chat before its CLI is up: what is shown, going live in place, a message sent at once, Stop and mid-turn messages, a CLI that exits or never answers, ten chats at once, the idle limits, a running turn, Claude unchanged | [`project-chat-open-behind.test.ts`](../apps/bridge/src/project-chat-open-behind.test.ts); an account changed meanwhile in [`project-chat-accounts.test.ts`](../apps/bridge/src/project-chat-accounts.test.ts); measured by [`scripts/bench-chat-open.mjs`](../scripts/bench-chat-open.mjs) |
| Refused resume, Reconnect | [`project-chat-resume-recovery.test.ts`](../apps/bridge/src/project-chat-resume-recovery.test.ts) |
| Whose turn a Claude result ends; turns Claude starts by itself | [`project-chat/cli-drivers-turns.test.ts`](../apps/bridge/src/project-chat/cli-drivers-turns.test.ts), [`project-chat-own-turn.test.ts`](../apps/bridge/src/project-chat-own-turn.test.ts) (fake CLI: [`project-chat/fake-claude-turns.mjs`](../apps/bridge/src/project-chat/fake-claude-turns.mjs)) |
| Resume after a Bridge restart | [`project-chat-restart-resume.test.ts`](../apps/bridge/src/project-chat-restart-resume.test.ts) |
| List order | [`project-chat-turn-order.test.ts`](../apps/bridge/src/project-chat-turn-order.test.ts) |
| List revalidation, compression, single-flight sharing, poll timer | [`http-util.test.ts`](../apps/bridge/src/http-util.test.ts), [`project-chat-list-sharing.test.ts`](../apps/bridge/src/project-chat-list-sharing.test.ts), [`chatClient.test.ts`](../apps/ui/src/chat/chatClient.test.ts), [`listPoll.test.ts`](../apps/ui/src/chat/listPoll.test.ts) |
| Which edited files are read for a diff | [`project-chat/edit-text.test.ts`](../apps/bridge/src/project-chat/edit-text.test.ts) |
| Drivers | [`project-chat/cli-drivers.test.ts`](../apps/bridge/src/project-chat/cli-drivers.test.ts), [`project-chat/process-lifecycle.test.ts`](../apps/bridge/src/project-chat/process-lifecycle.test.ts) (fake CLI: [`project-chat/fake-cli.mjs`](../apps/bridge/src/project-chat/fake-cli.mjs)) |
| Store | [`project-chat/store.test.ts`](../apps/bridge/src/project-chat/store.test.ts) |
| Drafts that start by themselves: the rule and its words, a chain on a real repository, exactly once, failures and edits | [`draft-start.test.ts`](../apps/bridge/src/draft-start.test.ts), [`project-chat-draft-start-flow.test.ts`](../apps/bridge/src/project-chat-draft-start-flow.test.ts), [`project-chat-draft-start-once.test.ts`](../apps/bridge/src/project-chat-draft-start-once.test.ts), [`project-chat-draft-start-failures.test.ts`](../apps/bridge/src/project-chat-draft-start-failures.test.ts) |
| Draft prerequisites and title recovery | [`project-chat/draft-dependencies.test.ts`](../apps/bridge/src/project-chat/draft-dependencies.test.ts) |
| Keep-alive | [`project-chat/stream-heartbeat.test.ts`](../apps/bridge/src/project-chat/stream-heartbeat.test.ts) |
| Review engine | [`project-chat/review.test.ts`](../apps/bridge/src/project-chat/review.test.ts), [`project-chat/review-recommendation.test.ts`](../apps/bridge/src/project-chat/review-recommendation.test.ts), [`review-recommendation.test.ts`](../apps/bridge/src/review-recommendation.test.ts), [`review-settings.test.ts`](../apps/bridge/src/review-settings.test.ts) |
| Worktree primitives, pruning | [`sessions/worktree.test.ts`](../apps/bridge/src/sessions/worktree.test.ts), [`sessions/worktree.prune.test.ts`](../apps/bridge/src/sessions/worktree.prune.test.ts) |
| Sweeper and sweep route | [`sessions/sweep.test.ts`](../apps/bridge/src/sessions/sweep.test.ts) |
| Visual proof | [`project-chat/visual-proof.test.ts`](../apps/bridge/src/project-chat/visual-proof.test.ts), [`features/visual-proof.test.ts`](../apps/bridge/src/features/visual-proof.test.ts); briefing and drop-folder variable in [`project-chat.test.ts`](../apps/bridge/src/project-chat.test.ts) |
| Preview runner and routes | [`project-chat/preview.test.ts`](../apps/bridge/src/project-chat/preview.test.ts), [`features/preview.test.ts`](../apps/bridge/src/features/preview.test.ts); merge teardown in [`project-chat.test.ts`](../apps/bridge/src/project-chat.test.ts) |
| Deploy | [`post-merge-deploy.test.ts`](../apps/bridge/src/post-merge-deploy.test.ts) |
| Disk | [`task-disk.test.ts`](../apps/bridge/src/task-disk.test.ts) |
