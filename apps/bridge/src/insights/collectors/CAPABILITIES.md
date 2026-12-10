# Harness Usage Capabilities Matrix

This document records the authentic local metadata storage, capabilities, and token usage availability across all six harnesses supported by Meridian (`claude`, `codex`, `antigravity`, `grok`, `opencode`, `muse`) inspected directly on the host workstation.

## Capability Matrix Summary

| Harness | Local Metadata Location | Session ID | Project / Worktree Mapping | Input Tokens | Output Tokens | Cache Tokens (Read/Write) | Reasoning Tokens | Model Identification | Timestamps | Counter Type |
|---|---|---|---|---|---|---|---|---|---|---|
| **Claude** | `~/.claude/projects/**/*.jsonl` (`CLAUDE_CONFIG_DIR`) | Session UUID in envelope & filename | `cwd` property in envelope + folder slug | Supported | Supported | Supported (read & creation) | Supported (`thinking_tokens`) | Observed per turn (`message.model`) | ISO 8601 UTC per turn | Per-turn (delta) |
| **Codex** | `CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` | Session UUID in envelope & filename | `cwd` in `thread_settings_applied` | Supported | Supported | Supported (`cached_input_tokens`, `cache_write_input_tokens`) | Supported (`reasoning_output_tokens`) | Requested in `thread_settings`; observed null unless in turn record | ISO 8601 UTC per turn | Both (turn delta & cumulative thread) |
| **Antigravity** | `~/.gemini/antigravity-cli/atlas-usage/*.json` | Session UUID in JSON body | `cwd` property in JSON body | Supported | Supported | Supported (`cache_read_input_tokens`, `cache_creation_input_tokens`) | Unsupported (null: not broken out by API) | Observed in session model object | Snapshot ISO / file mtime | Snapshot / Cumulative turn |
| **Grok** | `~/.grok/sessions/<url-encoded-cwd>/<session-id>/events.jsonl` | Session UUID directory & `turn_started` | URL-decoded directory path | Unsupported | Unsupported | Unsupported | Unsupported | Observed in `turn_started` (`model_id`) | ISO 8601 UTC per event | N/A (no token counters) |
| **OpenCode** | `~/.config/opencode`, `%APPDATA%\ai.opencode.desktop` | Internal storage | Workspace folder | Unsupported | Unsupported | Unsupported | Unsupported | Configured model only (unsupported: not observed per-turn) | File mtime only (unsupported: no per-turn timestamps) | N/A (no plain text token logs) |
| **Muse** | `~/.config/muse` | N/A (stateless CLI) | Current working directory | Unsupported | Unsupported | Unsupported | Unsupported | Configured model in settings only (unsupported: not observed per-turn) | Unsupported (no per-turn timestamps) | N/A (no session usage logs) |

---

## Detailed Harness Findings & Reasons for Unsupported Fields

### 1. Claude (`claude`)
- **Metadata Path**: `~/.claude/projects/C--<encoded-path>/<session-uuid>.jsonl` (or via `CLAUDE_CONFIG_DIR`).
- **Session Identification**: `sessionId` is explicitly recorded in each envelope and matches the file basename UUID.
- **Worktree Attribution**: Every event carries `cwd` (e.g. `C:\Projects\Meridian\w1`), matching the registered seat worktree in Meridian's project registry.
- **Token Accounting**:
  - `input_tokens`: Non-cached input tokens for this turn.
  - `cache_read_input_tokens`: Input tokens retrieved from prompt cache.
  - `cache_creation_input_tokens`: Tokens written into prompt cache (5-minute and 1-hour ephemeral).
  - `output_tokens`: Total output tokens generated.
  - `output_tokens_details.thinking_tokens`: Tokens used for extended thinking/reasoning (subset of output).
  - Total input for billing/quota calculation is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.
- **Model Attribution**: Observed per-turn model is recorded under `message.model` (e.g. `claude-opus-5`).

### 2. Codex (`codex`)
- **Metadata Path**: `CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` (default `~/.codex/sessions`).
- **Session Identification**: `session_id` and `thread_id` in initial `session_init` event and subsequent `token_usage_record` payloads.
- **Worktree Attribution**: Initial `thread_settings_applied` event carries `cwd` and `runtime_workspace_roots`.
- **Token Accounting**:
  - `token_usage_record` provides both `turn_token_usage` (per-turn delta) and `thread_token_usage` (cumulative session counters).
  - `input_tokens`: Total input tokens including cached.
  - `cached_input_tokens`: Subset of input tokens read from cache.
  - `cache_write_input_tokens`: Cache write tokens.
  - `output_tokens`: Total generated output tokens.
  - `reasoning_output_tokens`: Internal reasoning tokens (subset of output).
- **Model Attribution**: Model specified in `thread_settings.model` is `requestedModel` only. Unless a per-turn usage record explicitly provides an observed `model` field, `observedModel` is reported as `null` with reason `"not_recorded_in_usage_record"`.

### 3. Antigravity (`antigravity`)
- **Metadata Path**: `~/.gemini/antigravity-cli/atlas-usage/*.json` (and `~/.gemini/antigravity-cli/brain/<session-id>/`).
- **Session Identification**: `session_id` and `conversation_id` in JSON metadata.
- **Worktree Attribution**: `cwd` and `workspace.project_dir` record the exact seat folder (e.g. `C:\Projects\Meridian\w7`).
- **Token Accounting**:
  - `context_window.current_usage` provides `input_tokens`, `output_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`.
  - `context_window.total_input_tokens` and `total_output_tokens` provide session cumulative totals.
  - Session-cumulative fallback is reconciled into turn deltas using `reconcileCumulativeToDelta` with stable event IDs per `(session, counter epoch)`, avoiding duplicate emission upon mtime changes.
  - **Reason for Unsupported Reasoning Tokens**: Gemini API returns thinking tokens within output without a distinct `reasoning_tokens` breakdown in the local usage snapshot; `reasoning` is therefore reported as `null` with reason `"not_broken_out_by_provider"`.

### 4. Grok (`grok`)
- **Metadata Path**: `~/.grok/sessions/<url-encoded-cwd>/<session-id>/events.jsonl`.
- **Session Identification**: Session UUID in directory hierarchy and `turn_started` event.
- **Worktree Attribution**: Directory name is the URL-encoded working directory path (`decodeURIComponent`).
- **Token Accounting**:
  - Events track lifecycle (`turn_started`, `turn_ended`, `first_token`, `tool_started`, `tool_completed`), but **no token counters are written to disk** in the local CLI logs.
  - **Reason for Unsupported Token Fields**: Grok CLI streams responses without persisting token usage metrics locally; all token counters are reported as `null` with reason `"not_recorded_in_local_events"`.

### 5. OpenCode (`opencode`)
- **Metadata Path**: `~/.config/opencode` (settings), `%APPDATA%\ai.opencode.desktop` (Electron app data / IndexedDB / LevelDB).
- **Session Identification**: Managed within desktop local storage / SQLite.
- **Worktree Attribution**: Associated with opened workspace folder in GUI.
- **Token Accounting**:
  - No plain JSON/JSONL turn token usage logs exist on disk for the CLI harness.
  - **Distinction between Configured and Observed Support**: OpenCode only records user-configured model preferences in configuration files. There is no observed per-turn model telemetry and no per-turn event timestamps (only filesystem modification timestamps exist). All token metrics are unsupported.
  - **Reason for Unsupported Token Fields**: OpenCode does not persist standalone incremental JSON/JSONL token usage logs on this machine; reported as `null` with reason `"no_plaintext_token_logs"`.

### 6. Muse (`muse`)
- **Metadata Path**: `~/.config/muse` (`settings.json`, `approval-policy.json`).
- **Session Identification**: Stateless execution per command.
- **Worktree Attribution**: Execution directory inherited from terminal process.
- **Token Accounting**:
  - Muse CLI performs in-memory interaction and does not record local session transcripts or token consumption logs.
  - **Distinction between Configured and Observed Support**: Muse only possesses configured default models in `settings.json`; there is no observed per-turn model logging and no execution timestamps.
  - **Reason for Unsupported Token Fields**: Muse CLI does not write local turn-level token usage records; reported as `null` with reason `"no_local_usage_persistence"`.

## Reader safety and fixture isolation

Production collectors bind their root at construction; run options cannot override it. Default construction uses the existing harness-specific home/env binding. Only trusted test construction injects fixture homes. All incremental reads recheck regular-file and canonical containment; Antigravity excludes file symlinks and rechecks each file.

Incremental offsets are raw byte offsets including CRLF. UTF-8 is decoded only after newline completion. Each read is capped at4MiB; unfinished records at8MiB produce a bounded error rather than unbounded allocation. Unfinished bytes stay in a private non-JSON symbol field so object spreads preserve progress; serialized checkpoints contain only the completed-line offset and reread the prefix after restart. No unfinished prompt/reply text enters JSON checkpoints or FactsStore. Ordinary tests use isolated redacted/synthetic fixtures only and never enumerate workstation Claude/Codex homes.
