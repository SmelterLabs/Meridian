# Task progression and automation boundaries

The former line-controller design is not a running scheduler. There is no periodic assignment tick or line-settings API. Use [the task lifecycle](../chat.md), [current route table](../../apps/bridge/src/routes-table.ts) and [feature map](../../FEATURE-MAP.md#review-and-revise) for the supported workflow.

| Transition | Automatic work | Decision that remains separate |
| --- | --- | --- |
| Project discussion → tasks | Project Chat can invoke the task helper with named steps and prerequisite identifiers. | A plan is not a running task. Check which rows are drafts. |
| Draft → working copy | Starting allocates a branch and separate copy. Dependency labels reflect available merge evidence. | Readiness does not launch a draft. Verify any manual conditions. |
| Turn → candidate | The Bridge attempts a commit and refreshes status. | A commit is not a passing gate. Inspect changes outside it too. |
| Candidate → feedback | A requested review can analyze the diff, run targeted checks and suggest a next step. | The recommendation neither publishes nor merges. Inserting findings does not send them. |
| Published change → landing | A merge request can queue behind another merge, synchronize with the base and clean up a landed copy. | Review and repository rules still matter. Resolve conflicts and check partial failures. |
| Landing → running software | An eligible change in the served Meridian checkout can trigger layer-specific builds. | A GitHub merge alone does not prove a service or browser has updated. |

A change to these boundaries usually touches [task state](../../apps/bridge/src/project-chat.ts), [review state](../../apps/bridge/src/project-chat/review.ts), [recommendations](../../shared/review-recommendation.js) and [the Details rail](../../apps/ui/src/chat/DetailsRail.tsx). Do not derive all four from one status label.
