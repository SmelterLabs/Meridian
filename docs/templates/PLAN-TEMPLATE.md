# PLAN TEMPLATE

Copy the skeleton into `docs/plans/<date>-<slug>-plan.md` in the target project. A plan is for work with
several steps. A single fix does not need one; its task brief is its own plan.

Any planning session may write a plan for any project. What matters is the artifact, not where its author
sat. The plan is read cold by whoever builds each step, so it must carry what was decided and what "done" means.
A plan is part of the working record: git ignores it, so a task's copy of the project does not have it. Quote
what a step needs in that task's brief.

## Required

### 1. The problem
What is wrong or missing, with evidence: commits, counts, log lines, file paths. Not recollection.

### 2. Decisions already made
Numbered, each with where it came from (the maintainer, the planning session, an earlier plan). Settled: a
builder does not reopen them, and says so rather than quietly changing one.

### 3. Acceptance bar
What must be true, live, for this to be done. Exact commands and expected output where possible. Say which
items must be shown on a real run rather than in tests.

## Optional

### 4. Constraints and landmines
Known traps, each naming the incident that paid for it.

### 5. Non-goals
What this work must not become.

### 6. Steps
A table: step, what it changes, what it waits on. Each step is one task and one pull request, titled
`<Work name> N/M: <what this step does>`; steps that can run side by side share a number with a letter
(3a, 3b). Steps that touch the same files do not run at the same time. The project must work after every step.

### 7. Handover
Who reviews and merges each step, and who to return to with a question.

## Skeleton

```markdown
# PLAN — <the change, one line>

**From:** <session> · <date>
**Target project:** <key>

## 1. The problem
## 2. Decisions already made
## 3. Acceptance bar
## 4. Constraints and landmines
## 5. Non-goals
## 6. Steps
## 7. Handover
```
