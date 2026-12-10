# PLAN TEMPLATE

Copy the skeleton into `docs/plans/<date>-<slug>-plan.md` in the target project. A plan is for an **arc**:
multi-slice work. A single-slice fix does not need one; its task file is its own plan.

Any planning session may write a plan for any project. What matters is the artifact, not where its author
sat. The plan is read cold by whoever builds each slice, so it must carry what was decided and what "done" means.

## Required

### 1. The problem
What is wrong or missing, with evidence: commits, counts, log lines, file paths. Not recollection.

### 2. Decisions already made, and by whom
Numbered and attributed (the maintainer / the planning session / an earlier arc). Settled: a builder does not reopen
them, and says so rather than quietly changing one.

### 3. Acceptance bar
What must be true, live, for this to be done. Exact commands and expected output where possible. Say which
items must be shown on a real run rather than in tests.

## Optional

### 4. Constraints and landmines
Known traps, each naming the incident that paid for it.

### 5. Non-goals
What this arc must not become.

### 6. Slices
A table: slice, owner (PM or worker), dependencies. Slices that touch the same files do not run at the
same time. Each worker slice becomes one task file with its own file ownership and acceptance bar.

### 7. Handover
Each slice must state category/difficulty before dispatch and reserve a PM model-performance assessment after review. Record the assessment ID beside the candidate/merge SHA; see `docs/pm-playbook.md` and `docs/specs/2026-10-03-insights-and-scoring.md`. Rejected attempts and PM takeovers are recorded too; unknown measurements stay null.

Who to return to, and whether the maintainer is reachable now.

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
## 6. Slices
## 7. Handover
```
