"""Open a registered seat the way the cockpit's Open does: POST /seats/open on the Bridge.

    python scripts/pm/open_seat.py [--project <folder>] <seat> [--dry-run] [--resume latest|<session id>]

<seat> is the seat's registry id (atlas-w2) or its folder name as the other PM
scripts take it (w2: <project>\\w2, else <project>-w2). The Bridge resolves the
profile, model, effort, account and fast lane server-side and starts the seat
through the registered /pty/start path, which is idempotent: a seat already
running answers with its existing session. --dry-run prints the resolution and
starts nothing.
"""
import sys
from urllib.error import HTTPError

import _bridge


def parse_args(argv):
    project, rest = _bridge.parse_project(argv)
    dry_run = False
    resume = None
    seats = []
    i = 0
    while i < len(rest):
        arg = rest[i]
        if arg == "--dry-run":
            dry_run = True
        elif arg == "--resume":
            if i + 1 >= len(rest):
                raise SystemExit("--resume needs latest or a session id")
            resume = rest[i + 1]
            i += 1
        elif arg.startswith("--"):
            raise SystemExit(f"unknown option {arg}")
        else:
            seats.append(arg)
        i += 1
    if len(seats) != 1:
        raise SystemExit("usage: open_seat.py [--project <folder>] <seat> [--dry-run] [--resume latest|<id>]")
    return project, seats[0], dry_run, resume


def find_seat(rows, seat, project):
    """(project folder, seat id) for a registry id or a seat folder name in this project."""
    want_project = _bridge.norm_folder(project)
    in_project = [row for row in rows if isinstance(row, dict) and _bridge.norm_folder(row.get("folder")) == want_project]
    if not in_project:
        raise SystemExit(f"no registered project at {project}")
    row = in_project[0]
    workers = [w for w in row.get("workers") or [] if isinstance(w, dict) and isinstance(w.get("id"), str)]
    by_id = [w for w in workers if w["id"] == seat]
    if by_id:
        return row["folder"], by_id[0]["id"]
    for candidate in _bridge.seat_candidates(seat, project):
        want = _bridge.norm_folder(candidate)
        hits = [w for w in workers if _bridge.norm_folder(w.get("folder")) == want]
        if len(hits) == 1:
            return row["folder"], hits[0]["id"]
        if len(hits) > 1:
            raise SystemExit(f"{seat}: more than one registered seat uses {candidate}")
    raise SystemExit(f"{seat}: no registered seat in {row['folder']}")


def describe(seat, reply):
    launch = reply.get("launch") or {}
    parts = [launch.get("harness") or "?"]
    if launch.get("model"):
        parts.append(launch["model"])
    if launch.get("effort"):
        parts.append(f"effort {launch['effort']}")
    if launch.get("profileId"):
        parts.append(f"profile {launch['profileId']}")
    if launch.get("accountId"):
        source = launch.get("accountSource")
        parts.append(f"account {launch['accountId']}" + (f" ({source})" if source else ""))
    parts.append("fast on" if launch.get("fast") else "fast off")
    line = f"{seat} -> " + " · ".join(parts)
    if reply.get("dryRun"):
        return line + "  [dry run: nothing started]"
    state = "already running" if reply.get("reused") else "started"
    return f"{line}\n{state}: session {reply.get('sessionId')}"


def main(argv):
    project, seat, dry_run, resume = parse_args(argv)
    rows = _bridge.call("GET", "/projects")
    project_folder, seat_id = find_seat(rows if isinstance(rows, list) else [], seat, project)
    body = {"seatId": seat_id, "projectFolder": project_folder}
    if dry_run:
        body["dryRun"] = True
    if resume:
        body["resume"] = resume
    try:
        reply = _bridge.call("POST", "/seats/open", body, timeout=30)
    except HTTPError as exc:
        print(f"{seat}: the Bridge refused the open (HTTP {exc.code}): {exc.msg}", file=sys.stderr)
        return 1
    print(describe(seat, reply or {}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
