# Usage collector coverage

This is the coverage of the [registered readers](index.ts), not a claim about every version of each upstream tool. A working chat or terminal adapter does not imply a usage feed. [Discovery](../collector-sources.ts) and the collector's configured home determine which local records are available.

| Reader | Input and attribution | Interpretation |
| --- | --- | --- |
| [Claude](claude.ts) | Project JSONL in the configured home; session and working-directory evidence | Look for message usage and separate cache fields. Missing fields are not evidence of free work. |
| [Codex](codex.ts) | Session rollouts and their metadata | Distinguish turn data from cumulative counters and model evidence. Cached input and reasoning can be components of larger totals. |
| [Antigravity](antigravity.ts) | Local usage JSON with session or conversation identity | Uses counter checkpoints for input and output. Reasoning is not separately available. |
| [Grok](grok.ts) | Session events with folder and session evidence | Activity can be attributable while input, output, cache and reasoning breakdowns remain unavailable. |
| [OpenCode](opencode.ts) and [Muse](muse.ts) | Explicit unsupported reports from these adapters | Do not infer zero tokens or scrape an unrelated desktop store. |

## Interpreting a report

A provider's own total may already contain cache or reasoning. Do not sum every displayed column. Compare source events, [normalization](../ingest.ts) and [measures](../measures.ts) before changing arithmetic. Keep unknown, requested and observed identity distinct. A currently registered seat is not proof of past ownership.

Collection is bounded. Check per-source coverage, stale timestamps, malformed inputs and checkpoints before interpreting gaps. Use synthetic provider fixtures for regression tests, including counter resets, duplicate and partial events and missing model or directory evidence. Do not copy real transcripts, credentials or absolute user paths into a fixture. See [Insights and provider behavior](../../../../../docs/providers.md).
