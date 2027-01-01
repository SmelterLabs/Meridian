# Meridian command-line helpers

Run these from the repository root. Their tests are not part of `pnpm gate`: run `python -m unittest discover -s scripts/pm -p "*_test.py"` after changing one. They act as the OS user who runs the Meridian services, through [the Bridge client](_bridge.py), and are not interchangeable with a browser on a remote device.

## Task entry

`python scripts/pm/spawn_task.py --help` lists the supported inputs without creating work. The [task helper](spawn_task.py) resolves a registered project key or folder (`--project`, by default the current folder) and takes `--title` plus `--prompt` or `--prompt-file`. A prompt of `-` reads standard input.

**Leave the model out unless the user asked for one for this request.** That includes the reasoning effort, and a model chosen for an earlier batch of tasks does not carry over. A model named at creation overrides the project's setting, so the task can run on a different model from the project's other tasks without anyone having chosen that. With no `--model`, the helper uses the first of these that is set:

1. the project's task default (**Settings → Projects**);
2. the model of the project's main Project Chat.

Create tasks with the helper, not a script of your own that calls the Bridge: a model written into a script is reused for work it was never chosen for. After creating a task, tell the user which model it got; the helper prints it. The helper has no effort option. If the user asked for a specific effort, save the task with `--draft` and tell them to choose the effort on the draft before starting it.

By default it creates a task and submits its first turn. `--draft` saves the prompt without a working copy or CLI process. Repeated `--after` values identify prerequisite task sessions in that project; `--condition` records an extra check for a person and is only for checks that are not a task merge: a draft with one never turns Ready on its own, so merge order uses `--after` alone.

**A draft with `--after` may start by itself.** Where the project has **Start waiting drafts automatically** on, Meridian starts it once every task it names has merged. The user filed the work and its order, so nothing is left to ask. Add `--hold` (with `--draft`) when the user must start it whatever has merged: a release, a deploy, or anything that publishes or cannot be undone. As a safety net a draft whose title says release or deploy is held without the flag, but do not rely on the title. The setting is off by default; with it off, and for a draft without `--after` or with `--condition`, the user starts it. Tell the user which it will be.

Check the returned task in the sidebar. A task is made and started in one request. One that is refused before its copy is made leaves no task behind; if its opening message could not be sent, the task is there without it. After any error or lost answer, look at the list before repeating the request. See [Project Chat and tasks](../../docs/chat.md).

### Grouped plan runs

For several steps on one branch and in one pull request, use `--steps-file` in place of `--prompt` or `--prompt-file`: a UTF-8 JSON file, or `-` for standard input, with 2–24 steps.

```json
[
  {"title": "Document installation", "prompt": "Explain the supported installation steps."},
  {"title": "Check the instructions", "prompt": "Check the new instructions against the build scripts."}
]
```

`python scripts/pm/spawn_task.py --title "Installation guide" --steps-file steps.json --draft` saves the plan. Without `--draft` it is made and started.

Steps run in list order when no step has a `dependsOn`. To run independent steps side by side, give steps an `id` and list what each waits for, such as `"dependsOn": ["build", "examples"]`. Once any step has the field, a step without it waits for nothing. A skipped step counts as done. Work that needs the plan's merged result is not a step: make it a separate `--draft --after <the plan's session id>`. See [how a plan runs](../../TECHNICAL-GUIDE.md#grouped-plan-runs) and [its controls](../../USER-GUIDE.md#grouped-plan-runs).

## Service checks

[Readiness](service-readiness.ps1) checks port ownership, expected process and health identity, including the second Runtime listener. It does not test an interactive terminal. The same file holds how a service is stopped and started: through its scheduled task when [install-services.ps1](../install-services.ps1) has created one, otherwise by starting [the launcher](../run-service-hidden.vbs) directly. `service_readiness_test.py` runs the restart, swap and setup scripts against mocked system commands; `service_launcher_test.py` runs the real launcher in a throwaway folder to check that it finds Node. [Runtime replacement](swap_runtime.ps1) is disruptive and can restore a prior executable on failure. See [service boundaries](../../TECHNICAL-GUIDE.md#updates-and-service-boundaries). Neither operation is part of task creation.

[bench-bridge-restart.mjs](bench-bridge-restart.mjs) times a Bridge restart from the outside: it asks a scratch Bridge to restart and reports how long until `/health` answers again and how long the port was closed. It restarts the Bridge on every run, so it refuses the default port.
