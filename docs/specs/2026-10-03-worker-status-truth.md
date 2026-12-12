# Registered execution reports and observed activity

The current terminal UI does not have worker activity badges, an attention list or reviewer-role controls. This is a compatibility contract for [Bridge consumers](../../apps/bridge/src/features/worker-activity.ts) and [local helpers](../../scripts/pm/README.md), not the status model for task conversations. See [the task review engine](../chat.md) for the latter.

## Execution identity

A report concerns a particular session, task, execution and revision. A fresh assignment must not inherit an earlier submission. Starting corrective work is separate from certifying the correction. A submission supplies evidence for review; it is not proof of acceptance, a merged commit or a stopped process. See the [store](../../apps/bridge/src/worker-activity.ts) and [handoff tests](../../apps/bridge/src/worker-activity.truth.test.ts).

When changing the protocol, exercise stale tokens, duplicate or reordered requests, old reports after reassignment, submission without evidence, corrections, manual input and a service restart. Check the recorded revision rather than deciding a write failed solely because the caller lost its response.

## Observation is not acknowledgement

[Screen observation](../../apps/bridge/src/observed-activity.ts) reads recent rendered rows. Busy markers may survive a repaint briefly. A completion marker can end an observed turn, but it cannot identify a reviewed revision. A missing screen is unknown, not idle. Keep short-lived observations distinct from durable reports, especially during reconnection or when an operator interacts with the same terminal. See [observation tests](../../apps/bridge/src/observed-activity.test.ts) and [provider and activity contracts](../providers.md#worker-activity-and-observed-status).
