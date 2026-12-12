# Registered execution reports and observed activity

This document describes a retired protocol. The Bridge no longer accepts execution reports or samples terminal screens. For current task status and review behavior, see [chat and tasks](../chat.md).

## Execution identity

A report concerns a particular session, task, execution and revision. A fresh assignment must not inherit an earlier submission. Starting corrective work is separate from certifying the correction. A submission supplies evidence for review; it is not proof of acceptance, a merged commit or a stopped process.

When changing the protocol, exercise stale tokens, duplicate or reordered requests, old reports after reassignment, submission without evidence, corrections, manual input and a service restart. Check the recorded revision rather than deciding a write failed solely because the caller lost its response.

## Observation is not acknowledgement

Screen observation read recent rendered rows. Busy markers may survive a repaint briefly. A completion marker can end an observed turn, but it cannot identify a reviewed revision. A missing screen is unknown, not idle. Keep short-lived observations distinct from durable reports, especially during reconnection or when an operator interacts with the same terminal.
