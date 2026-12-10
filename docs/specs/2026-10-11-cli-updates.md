# CLI updates HTTP contract (PM, 2026-10-11)

Authenticated Bridge routes, mount-normalized like existing APIs:

- `GET /cli-updates`: cached snapshot; first request discovers installed versions. No network update check or installer on a GET. Concurrent initial scans coalesce.
- `POST /cli-updates/refresh`, body `{}`: refresh local versions; reject 409 while update running. Returns snapshot 200.
- `POST /cli-updates/run`, body `{}` for all six, or `{ "ids": ["codex"] }`: explicit update. Reject non-object, unknown keys, empty/duplicate/unknown ids, malformed/oversized JSON (4 KiB cap), unsupported methods. Returns snapshot 202 after synchronously claiming single-flight admission. Busy 409. No request accepts command/path/version/environment.
- Error envelope `{ "error": "human-readable bounded message", "code": "stable_code" }`.

Snapshot types are mirrored in Bridge cli-updates.ts and UI transport/cliUpdates.ts:

```ts
export type CliId = "claude" | "codex" | "opencode" | "grok" | "antigravity" | "muse";
export type CliUpdateState = "ready" | "missing" | "unsupported" | "busy" | "queued" | "running" | "updated" | "current" | "failed";
export interface CliUpdateRow {
  readonly id: CliId;
  readonly name: string;
  readonly version: string | null;
  readonly previousVersion: string | null;
  readonly installation: string | null;
  readonly state: CliUpdateState;
  readonly detail: string;
  readonly canUpdate: boolean;
  readonly activeSessions: number | null;
}
export interface CliUpdatesSnapshot {
  readonly schema: "meridian-cli-updates/v1";
  readonly checkedAt: string | null;
  readonly running: boolean;
  readonly jobId: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly rows: readonly CliUpdateRow[];
  readonly error: string | null;
}
```

All six rows always present exactly once. `canUpdate` means installation is supported and available to request; it is false for missing/unsupported, running/queued, known busy and unknown session safety. An update rechecks availability so cached eligibility is never authority. Refresh after closing tiles enables retry. `current` means successful updater exit and unchanged verified version, not a general promise about newest upstream release. `updated` requires a changed verified installed version. Nonzero exit/timeout/unverifiable post-version is failed even if some files changed. Different harness failures do not stop subsequent eligible updates. Last job results survive panel close/reopen for the lifetime of the Bridge; no durable history is required.

UI: titlebar **Update CLIs**; shared DismissiblePanel with six cards/rows, installed version, installation path, detail, Update/Retry per row, Refresh versions and Update all. Explain host scope, open-tile skipping and temporary pause on new tile starts. No fake latest version. Poll GET about once per second only while open and snapshot.running; cancel pending requests/timers on close/unmount, fence late results. Reopening fetches current job, never starts another. Do not auto-retry POST after uncertain network failure; GET reconciles. Existing light/dark theme tokens and responsive layout.
