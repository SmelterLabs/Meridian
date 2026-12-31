"""Create an isolated Meridian task session and send its opening prompt.

    python scripts/pm/spawn_task.py --project <key-or-folder> --title "<title>" --prompt "<brief>" [--model <provider:model>] [--draft]
    python scripts/pm/spawn_task.py --project <key-or-folder> --title "<title>" --prompt-file <path> [--model <provider:model>] [--draft]

When --model is omitted, uses the project task default, falling back to the main Project Chat model.
When --draft is passed, saves a lightweight draft task in the sidebar without creating a worktree or starting a CLI.
A draft with --after starts by itself once those tasks have merged, where the project has "Start waiting drafts
automatically" on. Pass --hold for a release, a deploy, or anything that publishes or cannot be undone.
"""
import argparse
import json
import os
import sys
from urllib.parse import quote

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge import call  # noqa: E402


def use_utf8_output():
    """A title can carry characters the console code page cannot encode. Without this the confirmation
    raised after the task was already created, which reads as a failure and invites a duplicate."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass


def norm_path(path):
    return os.path.normcase(os.path.abspath(path)).rstrip("\\/")


def resolve_project_key(project_arg, call_fn=call):
    rows = call_fn("GET", "/projects")
    if not isinstance(rows, list):
        raise SystemExit("Bridge returned an unexpected /projects response.")
    if project_arg:
        for row in rows:
            if row.get("key") == project_arg:
                return row["key"]
        target = norm_path(project_arg)
    else:
        target = norm_path(os.getcwd())
    for row in rows:
        folder = row.get("folder")
        if isinstance(folder, str) and norm_path(folder) == target:
            return row["key"]
    raise SystemExit(f"Unknown Meridian project: {project_arg or os.getcwd()}")


def default_project_model(project_key, call_fn=call):
    return default_project_choice(project_key, call_fn).get("model")


def default_project_choice(project_key, call_fn=call):
    data = call_fn("GET", f"/project-chat/sessions?project={quote(project_key)}")
    rows = data.get("sessions", []) if isinstance(data, dict) else []
    for row in rows:
        if row.get("id") not in ("", "main", None):
            continue
        model = row.get("defaultTaskModel")
        if isinstance(model, str) and model:
            choice = {"model": model}
            if row.get("defaultTaskEffort"):
                choice["effort"] = row["defaultTaskEffort"]
            return choice
        model = row.get("model")
        if isinstance(model, str) and model:
            # Let the Bridge check an effort-only project default against the inherited model.
            if row.get("defaultTaskEffort") and model.startswith("claude:"):
                return {"model": model}
            return {key: row[key] for key in ("model", "effort") if row.get(key)}
    return {}


def read_prompt(args):
    if args.prompt_file:
        with open(args.prompt_file, encoding="utf-8") as fh:
            text = fh.read().strip()
    elif args.prompt == "-":
        text = sys.stdin.read().strip()
    else:
        text = (args.prompt or "").strip()
    if not text:
        raise SystemExit("A non-empty --prompt or --prompt-file is required.")
    return text


def read_steps_file(path):
    if path == "-":
        raw_text = sys.stdin.read()
    else:
        with open(path, encoding="utf-8") as fh:
            raw_text = fh.read()
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"Invalid JSON in --steps-file: {exc}")
    if not isinstance(data, list) or len(data) < 2 or len(data) > 24:
        raise SystemExit("--steps-file must be a JSON array of 2 to 24 steps.")
    steps = []
    for idx, item in enumerate(data, start=1):
        if not isinstance(item, dict):
            raise SystemExit(f"Step {idx} must be a JSON object with 'title' and 'prompt'.")
        title = (item.get("title") or "").strip() if isinstance(item.get("title"), str) else ""
        prompt = (item.get("prompt") or "").strip() if isinstance(item.get("prompt"), str) else ""
        if not title or not prompt:
            raise SystemExit(f"Step {idx} must have non-empty 'title' and 'prompt' strings.")
        step = {"title": title, "prompt": prompt}
        if "id" in item and item["id"] is not None:
            if not isinstance(item["id"], str) or not item["id"].strip():
                raise SystemExit(f"Step {idx} 'id' must be a non-empty string.")
            step["id"] = item["id"].strip()
        if "dependsOn" in item and item["dependsOn"] is not None:
            if not isinstance(item["dependsOn"], list):
                raise SystemExit(f"Step {idx} 'dependsOn' must be a JSON array of step IDs.")
            deps = []
            for dep in item["dependsOn"]:
                if not isinstance(dep, (str, int)) or not str(dep).strip():
                    raise SystemExit(f"Step {idx} 'dependsOn' entries must be non-empty step IDs.")
                deps.append(str(dep).strip())
            step["dependsOn"] = deps
        steps.append(step)
    return steps


def spawn_task(project_key, title, prompt="", model=None, draft=False, call_fn=call, *, after=None, condition=None, plan_steps=None, hold=False):
    if (after or condition or hold) and not draft:
        raise SystemExit("--after, --condition and --hold require --draft.")
    choice = {"model": model} if model else default_project_choice(project_key, call_fn)
    body = {"project": project_key, "title": title}
    body.update(choice)
    if plan_steps:
        body["planSteps"] = plan_steps
    if draft:
        body["draft"] = True
        if prompt:
            body["prompt"] = prompt
        if after:
            body["after"] = after
        if condition:
            body["condition"] = condition
        if hold:
            body["hold"] = True
    elif plan_steps:
        body["start"] = True
    created = call_fn("POST", "/project-chat/session/create", body, timeout=120)
    session = created.get("session") if isinstance(created, dict) else None
    if not isinstance(session, dict) or not session.get("id"):
        raise SystemExit("Bridge did not return a created task session.")
    if draft or plan_steps:
        return session
    call_fn(
        "POST",
        "/project-chat/send",
        {
            "project": project_key,
            "session": session["id"],
            "text": prompt,
            "attachments": [],
        },
        timeout=30,
    )
    return session


def main(argv=None):
    parser = argparse.ArgumentParser(description="Create a Meridian task session and kick off its first turn.")
    parser.add_argument("--project", default="", help="Registered project key or folder path (default: current directory)")
    parser.add_argument("--title", required=True, help="Short task title (shown in the task sidebar)")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--prompt", help="Opening task brief (or '-' to read from stdin)")
    group.add_argument("--prompt-file", help="Path to a UTF-8 file containing the opening task brief")
    group.add_argument("--steps-file", help="Path to a UTF-8 JSON file of 2–24 {title, prompt} steps for a Grouped Plan Run (or '-' for stdin). "
                       "A step that needs the plan's own branch merged first (a release, a deploy) cannot be a step of that plan, "
                       "because the plan's pull request merges only after every step finishes: make it a separate --draft task with --after")
    parser.add_argument("--model", default="", help="Optional provider:model override (default: project task model, then Project Chat's current model)")
    parser.add_argument("--draft", action="store_true", help="Save as a lightweight draft task without creating a worktree or starting it")
    parser.add_argument("--after", action="append", help="Wait for this project task session ID to merge (repeat for all prerequisites)")
    parser.add_argument("--condition", action="append", help="ONLY for an extra manual check that is not a task merge; it blocks automatic Ready status, so use --after alone for merge order")
    parser.add_argument("--hold", action="store_true", help="With --draft: the draft waits for the user even once everything it waits for has merged. "
                        "Use it for a release, a deploy, or anything that publishes or cannot be undone")
    args = parser.parse_args(argv)
    use_utf8_output()

    title = args.title.strip()
    if not title:
        raise SystemExit("A non-empty --title is required.")
    plan_steps = read_steps_file(args.steps_file) if args.steps_file else None
    prompt = "" if plan_steps else read_prompt(args)
    project_key = resolve_project_key(args.project.strip())
    session = spawn_task(project_key, title, prompt, model=args.model.strip() or None, draft=args.draft,
                         after=args.after, condition=" and ".join(args.condition or []) or None,
                         plan_steps=plan_steps, hold=args.hold)
    if plan_steps and args.draft:
        print(
            f'Created draft grouped plan "{session.get("title", title)}" '
            f'({len(plan_steps)} steps, session {session["id"]}, model {session.get("model", "")})'
        )
    elif plan_steps:
        print(
            f'Created grouped plan "{session.get("title", title)}" '
            f'({len(plan_steps)} steps, session {session["id"]}, model {session.get("model", "")}, branch {session.get("branch", "")})'
        )
    elif args.draft:
        print(
            f'Created draft task "{session.get("title", title)}" '
            f'(session {session["id"]}, model {session.get("model", "")})'
        )
    else:
        print(
            f'Created task "{session.get("title", title)}" '
            f'(session {session["id"]}, model {session.get("model", "")}, branch {session.get("branch", "")})'
        )


if __name__ == "__main__":
    main()
