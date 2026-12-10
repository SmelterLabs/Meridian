# Worker status truth contract — R-J priority addendum

**Authority:** the maintainer, 2026-10-03: statuses must be accurate; corrective work needs its own Fixing state. **Priority:** next eligible implementation after reviewed R-E integration. This is a small task-state contract, not an execution scheduler or Conductor.

## States and presentation

| State | Meaning | Presentation |
|---|---|---|
| working | An assigned execution is building its current slice | Blue, label Working |
| fixing | PM explicitly sent the current slice back for corrections | Amber/yellow, label Fixing |
| ready | Current execution submitted its candidate/evidence and handed control back; no conflicting ongoing work is known | Green, label Ready for review |
| reviewing | PM is actively reviewing/testing the submitted candidate | Purple, label Reviewing |
| needs-input | Execution is blocked on a required human/PM decision, permission or credential | Orange, label Needs input |
| unknown | Missing/stale/conflicting observations; activity cannot safely be established | Neutral, explicit reason such as Disconnected or Submitted · activity unverified |
| idle | Live seat has no assigned execution; not the same as silence mid-task | Neutral/no attention border |

Colors never stand alone: accessible labels/icons and details explain current slice, execution, last transition time, report evidence and confidence. Ready is not Accepted/Merged. Old reports remain history/detail, not current green authority.

## Transition and ordering requirements

- PM dispatch begins a new task execution before sending work. Failure to establish the state must stop dispatch or surface an explicit failure; do not leave the prior green state.
- PM send-back starts **Fixing before the corrective instruction reaches the worker**. Same slice may keep its stable task identity, but it gets a new execution generation/revision so a late ready report from the preceding attempt cannot turn it green. A genuinely new slice gets a new task ID.
- PM review-start sets Reviewing. Review approval/merge ends the assignment or leaves an explicit reviewed result in detail; it does not silently start another worker task. Rejection transitions through Fixing using the same guarded path.
- A ready report requires bounded candidate/test evidence and the current session/task/execution identity. Duplicates are idempotent; stale, reordered and superseded reports cannot restore old state. A respawned PTY is a new session, not the old task's continuation by folder coincidence.
- Reports are emitted after tests/commit and as the last worker action before final acknowledgment. Failures to report are explicit; use a verified interpreter and shell-correct command rather than assuming `python` is on PATH.
- Separate worker intent/submission from observed activity. Do not collapse terminal bytes/spinners/repaint into proof of model computation or completion. A final acknowledgment may paint bytes after a legitimate report.
- Investigate supported structured harness turn/tool lifecycle signals. Where reliable, a fresh tool/turn start after submission invalidates ready immediately; preserve the submitted evidence separately. A tracked candidate change or later source-writing operation is also conflicting evidence, never “still green because ready wins.”
- If quiescence/activity cannot be established for a harness, expose **Submitted · activity unverified** / Unknown rather than asserting Ready. Do not implement a silence timer, screen-text regex, commit detector or LLM guess as a substitute for a reliable handoff. A bounded PM-confirmed handoff can be represented explicitly with provenance, never fabricated as a native harness signal.
- Direct user input, queued PM instructions, reconnect, Bridge restart and stale polls must not leave a known-invalid green state. Distinguish ordinary terminal navigation/search keystrokes from a new execution; do not treat every key as rework.

## Required regressions and real acceptance

1. ready → PM correction is Fixing before submit; the old execution's delayed ready gets rejected.
2. ready → new task clears green; respawn cannot inherit old ready.
3. working/fixing → submitted → ready only under the documented handoff confidence rule.
4. final chatter/repaint does not falsely mean ongoing computation, while actual supported turn/tool restart or candidate mutation does not remain green.
5. reviewing stays visibly distinct from the worker still building; correcting review findings is Fixing, not plain Working.
6. missing Python/report failure, permission request, auth interruption, disconnect, stale poll and Bridge restart produce truthful blocked/unknown states and a recovery path.
7. Muse reports current task successfully in Unrestricted mode; Antigravity's observed premature-ready scenario is reproduced without touching production workers.
8. Prove badge AND border through mounted UI, not only reducer tests. Show timestamps/evidence consistent across refresh/reconnect and reject stale updates.

The implementation must state capability/coverage limits per harness. If no reliable observation can support the proposed green semantics, use the explicit unverified state and escalate that limitation to PM rather than weakening this bar silently. Preserve subscription-only environment policy and permission choices; no new automatic model grader or acceptance machinery.

## Addendum, 2026-11-22: the pill reads the terminal

the maintainer reversed the "do not read the screen" rule for the status pill, because the pill repeated the last report and so stayed on Working after a tile had finished and said Unknown whenever a report was missing. The pill is now driven by a Bridge sweep that reads each tile's rendered screen once a second and classifies it (`apps/bridge/src/observed-activity.ts`). A fresh observation wins over the reported status. Unknown is reserved for a screen that cannot be read.

This does not weaken the report contract above. The reported task, execution and revision rows are unchanged and still drive dispatch, confirmation and the Needs-you list. Reading the screen decides only what the pill and the tile frame show, and it never makes a row Ready. The markers were taken from screens captured on the live CLIs, and a completion line ends a turn immediately while a busy marker is held briefly across a repaint so the pill does not flicker.
