# Meridian command-line helpers

These tools serve two different workflows. [Project Chat and tasks](../../docs/chat.md) do not require a numbered seat. The legacy terminal tools below describe earlier installations. Commands that require registered copies, execution reports or launch preferences no longer work with the current Bridge. They do not control task reviews. Run paths below from the repository root. Local helpers use [the Bridge client](_bridge.py) and the same OS user as the running services. They are not interchangeable with a browser on a remote device.

## Task entry

`python scripts/pm/spawn_task.py --help` lists the supported inputs without creating work. The [task helper](spawn_task.py) resolves a registered project key or folder (`--project`, by default the current folder) and takes `--title` plus `--prompt` or `--prompt-file`. A prompt of `-` reads standard input. Without a model override it uses the project's main chat selection.

By default it creates a task and submits its first turn. `--draft` saves the prompt without a working copy or CLI process. Repeated `--after` values identify prerequisite task sessions in that project; `--condition` records checks for a person. Check the returned task in the sidebar. Creation and first delivery are separate operations: inspect the list before repeating a failed request.

## Registered terminal tools

These scripts can act on live processes. A seat argument can identify an absolute folder, a nested seat or a sibling working copy. Check the project and live identity before interpreting a result. The optional PM credential is distinct from the daemon credential. Do not include either in prompts or logs.

| Tool | Scope and limits |
| --- | --- |
| [next_seat.py](next_seat.py) | Reports eligibility, role and Git state against a base. A primary reviewer is not a coding candidate. `--review` excludes the author. An unresolved base is not a clean result. |
| [open_seat.py](open_seat.py) | Resolves the registered launch via the Bridge. `--dry-run` previews without starting a process. |
| [list_sessions.py](list_sessions.py), [grepscreen.py](grepscreen.py) | Session counts and selected details, or matches in requested terminal buffers. Terminal text may contain private data. |
| [seatwatch.py](seatwatch.py), [wait_commits.py](wait_commits.py) | Observe activity or wait for a clean, stable Git head ahead of a base. Quiet or committed is not reviewed. The latter works without the service. |
| [activity.py](activity.py), [dispatch.py](dispatch.py), [note.py](note.py), [keys.py](keys.py) | Execution-bound reporting, initial instructions, follow-up messages and raw terminal input respectively. Delivery is not a completion signal. Activity reporting may be unavailable even when a terminal accepts input. |
| [score.py](score.py) | Validate, append, resolve supersessions or summarize an optional local assessment log. [Metric definitions](../../docs/specs/2026-10-03-insights-and-scoring.md) distinguish review attempts from accepted changes. |
| [count_tokens.py](count_tokens.py) | Sends file content to an external token-counting provider. Check data-sharing permission before use. |

## Service checks

[Readiness](service-readiness.ps1) checks port ownership, expected process and health identity, including the second Runtime listener. It does not test an interactive terminal. [Runtime replacement](swap_runtime.ps1) is disruptive and can restore a prior executable on failure. See [service boundaries](../../TECHNICAL-GUIDE.md#updates-and-service-boundaries). Neither operation is part of task creation.
