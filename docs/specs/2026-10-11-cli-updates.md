# CLI update HTTP contract

These authenticated Bridge routes update the host's coding tools, not the Meridian application. See [provider behavior](../providers.md), [route handler](../../apps/bridge/src/features/cli-updates.ts), [manager](../../apps/bridge/src/cli-updates.ts) and [client validation](../../apps/ui/src/transport/cliUpdates.ts).

| Request | Result |
| --- | --- |
| `GET /cli-updates` | Current snapshot. Initial discovery and a due latest-version lookup can run as part of this read. It does not install anything. |
| `POST /cli-updates/refresh` with `{}` | Refresh discovery. A running update can cause a conflict. |
| `POST /cli-updates/run` with `{}` or `{"ids":["codex"]}` | Request all supported tools or a nonempty, unique subset. A 202 response reports admission, not completion. Read subsequent snapshots. A tool with Meridian's own replies, plan steps or reviews running is armed (`waiting`) and updates when they have finished; from this request on, no new turn starts on a requested tool until its update has ended. |
| `POST /cli-updates/cancel` with `{}` or `{"ids":["codex"]}` | Stop waiting for the armed updates of all tools or of the named ones. Answers 200 with the snapshot. The turns that were held start at once. An update that is already installing is not stopped. |

A row's `state` is one of `ready`, `current`, `busy`, `waiting`, `queued`, `running`, `updated`, `failed`, `missing` and `unsupported`. `busy` means something Meridian does not close is in the way; the row then carries `blocker` with a `kind` of `tile`, `outside` or `unknown`, and for an outside program its `program` name and `pid`. `whenFree: true` on a row that can be updated means Meridian's own work is running on the tool, so an update will wait for it. `detail` is the sentence a person reads. The snapshot's `running` is true only while an updater is running, not while an update waits.

The POST handlers cap bodies at 4 KiB. Do not pass arbitrary commands, install locations, versions or environment values. Invalid input, unsupported methods, an active operation and shutdown have distinct responses; inspect the error code before retrying. If the client loses contact after submission, reconcile the snapshot before requesting another operation.

A tool may be known but absent, unsupported or blocked by active sessions. An inability to enumerate sessions is not evidence of idleness. The manager selects installation-specific actions through [provider adapters](../../apps/bridge/src/cli-update-providers.ts). The returned row state, installed version, availability and detail carry different information: a discovery failure does not establish that a version is current.

When extending the set of tools, reconcile the provider identifiers, discovery and execution rules, client parser and [HTTP admission tests](../../apps/bridge/src/server.cli-updates.test.ts). Check both unavailable and already-running cases, not just the installer happy path.
