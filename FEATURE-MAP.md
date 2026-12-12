# Meridian feature map

## [Projects and settings](TECHNICAL-GUIDE.md#architecture)

- Create a project, clone a GitHub repository, or open a local folder.
- Connect GitHub, inspect a remote, or link an existing checkout.
- Pin, reorder, switch, or remove projects. Reload to verify the saved list.
- Choose a theme and open project apps from the rail.
- Manage CLI accounts, primary accounts, model defaults and usage meters.

## [Tasks and chat](TECHNICAL-GUIDE.md#project-chat)

- Open project chats and switch between conversations.
- Choose a model and effort, attach files or screenshots, send follow-ups, stop and reconnect.
- Search, filter, group and sort tasks. Check numbered steps and draft prerequisites.
- Start a task or draft in a dedicated Git worktree. Verify copied files and links with [task preparation tests](apps/bridge/src/sessions/prepare-task.test.ts).
- Inspect commits, changes, subagent activity and project status in Details.
- Configure review, review a revision, ask follow-ups, send findings back or post them to a pull request.
- Open a pull request, check conflicts, Ship & Merge, mark done and close a task.

## [Terminals](TECHNICAL-GUIDE.md#architecture)

- Open a CLI or shell in a project or task folder. Select an account, model and Fast mode where supported.
- Arrange the grid, resize panels, search scrollback, take over input, restart or close a terminal.
- Toggle Terminals and reconnect to running sessions. A PC restart leaves the grid empty.

## [Maintenance](TECHNICAL-GUIDE.md#meridian-app-self-updater--private-terms-guard)

- Switch between Stable and Main, check for updates and apply a build.
- [Update CLIs and refresh model lists](TECHNICAL-GUIDE.md#architecture).
- [Inspect service health and export diagnostics](apps/bridge/src/features/diagnostics.ts).
- [Inspect task storage and sweep unused caches](TECHNICAL-GUIDE.md#project-chat).
- [Explore historical assessments and usage in Insights](apps/ui/src/insights/InsightsView.tsx).
