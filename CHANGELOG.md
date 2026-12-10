# Changelog

All notable user-facing changes to Meridian are documented here, newest first.

## [Unreleased]

### Added

- **Start a draft from its row:** the pencil on a draft task in the sidebar is now a button. Click it (or Tab to it and press Enter or Space) to start the draft with its saved brief and model, without opening it first. It shows a spinner while the task is being created, and a failed start leaves the draft in place with the reason shown.

### Changed

- **Task drive warning goes by free space:** the banner now appears when the task drive has under 50 GB free (or under 10% on a small drive) and reads **Task drive low: X GB free**, so a large drive that is mostly full but has plenty of room no longer warns all the time. Dismissing it is remembered across reloads until free space drops a further 10 GB or the warning clears and returns. **Sweep now** appears in the banner only when there is at least 1 GB of task copies to sweep, and the sweep result stays readable: a background refresh no longer clears it, and a sweep that found nothing says **Nothing to sweep**.

## [0.2.0] - 2026-12-09

First public release of **Meridian** — the multi-agent coding cockpit.

### Highlights

- **Meridian App Self-Updater (`Stable` / `Main` channels):**
  - Choose between **Stable (Recommended)** tagged GitHub Releases (default) and **Main (Latest commits)** in **Settings → Updates**.
  - A bright **Update Meridian** pill appears in the top bar whenever an update is available, opening a clear pre-update dialog showing current → target version, release notes/commits, which layers will rebuild or restart, and any active runs in progress.
  - Clearly separated from **CLI & Model Updates** (both in Settings and in the sidebar popover).
- **Automated Cross-Model PR Reviewer:**
  - Dedicated read-only reviewer runs on task PRs with **Standard** and **Deep** effort modes, **per-repo custom review rules**, **guided PR tour**, **nit filtering**, **review timeout & tamper guards**, and **one-shot send-back** to the task agent.
  - Optional live UI check supporting headless or visible browser verification.
- **Parallel Task Sessions & One-Click Ship & Merge:**
  - Isolated git worktree and branch per task, auto-titling from the first prompt, lightweight draft tasks, per-turn auto-commits, and clean worktree + remote-branch teardown after squash merge.
  - Conflict detection with exact conflicting file telemetry and guided conflict resolution.
  - One-click clear for merged tasks in the sidebar and drag-to-reorder pinned projects.
- **Multi-Provider Project Chat:**
  - Direct CLI drivers for Claude Code, Codex, and Antigravity with seamless mid-conversation model/provider switching, sticky auto-scroll during streaming, screenshot/file attachments, idle driver eviction, and full process-tree termination.
- **Cockpit UI & Themes:**
  - Dockview + xterm.js terminal grid powered by the Rust PTY runtime, unified Settings window, Insights workspace, and three themes (Dark Obsidian, Dusk Glass, Celestial Light).
- **Public-Repo Safety Guard:**
  - Added `scripts/check_private_terms.py` wired into `.githooks/` and `pnpm gate` so private terms never slip into commits or PRs.
