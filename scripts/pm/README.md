# Meridian command-line helpers

Run these from the repository root. Their tests are not part of `pnpm gate`: run `python -m unittest discover -s scripts/pm -p "*_test.py"` after changing one. They act as the OS user who runs the Meridian services, through [the Bridge client](_bridge.py), and are not interchangeable with a browser on a remote device.

## Task entry

`python scripts/pm/spawn_task.py --help` lists the supported inputs without creating work. The [task helper](spawn_task.py) resolves a registered project key or folder (`--project`, by default the current folder) and takes `--title` plus `--prompt` or `--prompt-file`. A prompt of `-` reads standard input. Without a model override it uses the project's task default when configured, then its main chat selection.

By default it creates a task and submits its first turn. `--draft` saves the prompt without a working copy or CLI process. Repeated `--after` values identify prerequisite task sessions in that project; `--condition` records an extra check for a person and is only for checks that are not a task merge: a draft with one never turns Ready on its own, so merge order uses `--after` alone. Check the returned task in the sidebar. Creation and first delivery are separate operations: inspect the list before repeating a failed request. See [Project Chat and tasks](../../docs/chat.md).

## Service checks

[Readiness](service-readiness.ps1) checks port ownership, expected process and health identity, including the second Runtime listener. It does not test an interactive terminal. The same file holds how a service is stopped and started: through its scheduled task when [install-services.ps1](../install-services.ps1) has created one, otherwise by starting [the launcher](../run-service-hidden.vbs) directly. `service_readiness_test.py` runs the restart, swap and setup scripts against mocked system commands; `service_launcher_test.py` runs the real launcher in a throwaway folder to check that it finds Node. [Runtime replacement](swap_runtime.ps1) is disruptive and can restore a prior executable on failure. See [service boundaries](../../TECHNICAL-GUIDE.md#updates-and-service-boundaries). Neither operation is part of task creation.

[bench-bridge-restart.mjs](bench-bridge-restart.mjs) times a Bridge restart from the outside: it asks a scratch Bridge to restart and reports how long until `/health` answers again and how long the port was closed. It restarts the Bridge on every run, so it refuses the default port.
