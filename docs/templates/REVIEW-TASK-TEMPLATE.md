# Review: <slice id and title>

<!-- The PM copies this into the review seat's folder as AGENT-TASK.md and fills every <...>.
     It is self-contained on purpose: a project whose AGENTS.md does not mention reviewers still works. -->

You are the **reviewer** for this slice. You did not write it. Your job is to find what is wrong with it before it is merged, and to leave a receipt that someone can read a year from now and know what was checked.

## What you are reviewing

- Project: `<project key>`. Plan: `<path to the plan, or "none: single-slice fix">`.
- Slice: `<id>`, attempt `<n>`. Written by `<author seat>` (`<harness>`, `<model>`).
- The author's brief: `<absolute path to the author's AGENT-TASK.md>`. Read it first. The slice is judged against it.
- Base: `<base SHA>`. Candidate: `<candidate SHA>`.
- Your folder is already on the candidate. See the change with `git diff <base SHA>..<candidate SHA>`.

## What to check

1. **Does it do what the brief asks?** Go through the brief's decisions and job list one by one. Something asked for and missing is a finding. Something built that nobody asked for is a finding.
2. **Is it correct?** Read every changed line. Look for the cases the author's tests do not cover: empty and missing values, the second call, the failure path, two things happening at once, stale state.
3. **Do the tests prove it?** Read each new test and ask what it would still pass on if the code were wrong. Run the gates below yourself; do not take the author's word.
4. **Did it stay in its lane?** Compare the changed files with the brief's "You own" list.
5. **Is it simple?** Single-caller helpers, speculative options, defensive code for cases that cannot happen, and copies of existing code are findings.
6. <anything specific to this slice the PM wants checked>

## Gates to run

Run exactly these, once each, with one worker. Other seats share this machine.

```
<the gate commands from the author's brief>
```

## The receipt

Write one file: `docs/reviews/receipts/<YYYY-MM-DD>-<plan slug>-<slice id>-a<attempt>.md`, in the format in `docs/reviews/receipts/README.md` (copied below so you do not need to look for it). Take the time from the system clock, not from memory.

```
---
receipt: 1
project: <project key>
plan: <plan path or none>
slice: <id>
attempt: <n>
author_seat: <seat>
author_model: <harness and model>
reviewer_seat: <your seat>
reviewer_role: <primary | backup>
reviewer_model: <your harness and model, as your own tile reports it>
base: <base SHA>
candidate: <candidate SHA>
verdict: <pass | fail>
reviewed_at: <ISO 8601 time with offset>
---

## Verdict

One or two sentences: pass or fail, and the reason.

## Findings

Numbered. For each: **blocker**, **should-fix** or **note**; `file:line`; what is wrong; how you know (the test you ran, the line you read, the input that breaks it). Write "None." if there are none.

## What I ran

Each command, exactly as run, and its result (counts, or the failing output).

## What I did not check

Anything in the change you could not verify, and why. Write "Nothing." only if that is true.
```

**Verdict rule.** `fail` when there is at least one blocker: the slice does not do what the brief asks, is wrong in a case that will happen, breaks a gate, or changed files it does not own without saying so. Otherwise `pass`, with should-fix items and notes listed for the PM. A review with no findings is allowed, but say what you tried in order to break it.

## Rules

- Change no code. The only file you create or edit is the receipt. If you find a bug, describe it; do not fix it.
- Commit nothing: git ignores the receipt, and the PM collects it from your folder. Print the verdict and the receipt's full path, and stop.
- No merge, no rebase, no hand push (a hook pushes your branch), no service restarts.
- You are not the author's colleague here. Do not soften a finding, and do not pass a slice because it is mostly right.
- Notes signed `PM` come from the PM.
