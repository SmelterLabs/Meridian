"""Print a project's seats in the maintainer's eligibility order and say which are free.

    python scripts/pm/next_seat.py [--project C:\\dev\\Atlas] [--base <integration branch>] [--count N]
    python scripts/pm/next_seat.py [--project C:\\dev\\Atlas] [--base <integration branch>] --review <author seat>

The next seat is the first free seat in the registry's eligibility order, top to bottom, every time.
A seat is free when it has a live tile, no activity row in working / fixing / reviewing /
needs-input / ready / unknown (an acknowledged row is free), and a clean worktree with nothing ahead of the
integration branch that has not been merged. Standby seats are skipped.

`--base <branch>` names the integration branch the seats are measured against. Without it the branch
checked out in the project folder is used, which is wrong whenever the arc integrates on another branch
(the root stays on a locked `main`): every seat reset onto the arc's branch then reads as holding
unmerged commits, review seats included. Pass it for every call during such an arc.

A row's `reviewer` role is "primary" (the designated reviewer: it reviews and never codes) or "backup"
(reviews when the reviewer is busy, and still codes). The reviewer is listed last, marked REVIEWER, and
never named by `Next:` or `--count`; the backup is marked and offered for coding like any other seat.
Two lines after the list name the reviewer and the backup with their state.

`--count N` prints up to N free seat names, in order.
`--review <author seat>` prints one line: where that seat's finished slice goes for review. The reviewer
if free, else the backup if free; a seat never reviews its own commit, and a review never interrupts
work in progress, so otherwise the review waits. With no roles set the PM reviews.
"""
import subprocess
import sys
from pathlib import Path

from _bridge import call, parse_project, sessions

BUSY = {"working", "fixing", "reviewing", "needs-input"}


def norm(path):
    return str(path or "").replace("/", "\\").rstrip("\\").lower()


def git(folder, *args):
    result = subprocess.run(["git", "-C", folder, *args], capture_output=True, text=True)
    return result.stdout.strip() if result.returncode == 0 else None


def seat_rows(project_folder, projects, live, activities):
    project = next((p for p in projects if norm(p.get("folder")) == norm(project_folder)), None)
    if project is None:
        raise ValueError("Project is not in the Meridian registry: " + str(project_folder))
    workers = {w.get("id"): w for w in project.get("workers") or []}
    by_folder = {norm(s.get("folder")): s for s in live if s.get("alive") is True}
    by_session = {a.get("sessionId"): a for a in activities}
    rows = []
    for entry in project.get("seat_eligibility") or []:
        worker = workers.get(entry.get("id"))
        if worker is None:
            continue
        folder = worker.get("folder") or ""
        session = by_folder.get(norm(folder))
        activity = by_session.get(session.get("id")) if session else None
        reasons = []
        if entry.get("standby"):
            reasons.append("standby")
        if session is None:
            reasons.append("no live tile")
        if activity:
            kind = activity.get("kind")
            if kind in BUSY:
                reasons.append(kind)
            elif kind is not None:
                # ready / unknown: something was handed over or went wrong and the PM has not
                # acknowledged it yet. An acknowledged row has kind None and is free.
                reasons.append(str(kind) + ": " + str(activity.get("reason") or "awaiting PM review")[:40])
        # Only these two roles exist; anything else (and the retired reviewOnly flag) is an ordinary seat.
        reviewer = entry.get("reviewer") if entry.get("reviewer") in ("primary", "backup") else None
        rows.append({"seat": Path(folder).name, "id": entry.get("id"), "harness": worker.get("harness"),
                     "model": worker.get("model"), "folder": folder, "reasons": reasons, "reviewer": reviewer})
    return rows


def add_git_state(rows, base):
    for row in rows:
        if not Path(row["folder"]).is_dir():
            row["reasons"].append("no folder")
            continue
        dirty = git(row["folder"], "status", "--porcelain")
        if dirty is None:
            row["reasons"].append("git status unavailable")
        elif dirty:
            row["reasons"].append("uncommitted changes")
        if base:
            ahead = git(row["folder"], "rev-list", "--count", base + "..HEAD")
            if ahead is None:
                row["reasons"].append("git ancestry unavailable")
            elif ahead != "0":
                row["reasons"].append(ahead + " commit(s) not merged into " + base)
        else:
            row["reasons"].append("integration branch unavailable")
    return rows


def is_finished(row):
    """Commits not yet merged, a clean worktree, and no row saying the worker is still going."""
    reasons = row["reasons"]
    has_commit = any("not merged into" in r for r in reasons)
    still_going = any(r in BUSY or r.startswith(("standby", "no live tile", "uncommitted")) for r in reasons)
    return has_commit and not still_going


def main(argv):
    options = {}
    for flag in ("--count", "--review", "--base"):
        if flag in argv:
            at = argv.index(flag)
            if at + 1 >= len(argv):
                raise ValueError(flag + " needs a value")
            options[flag] = argv[at + 1]
            del argv[at:at + 2]
    project, _ = parse_project(argv)
    base = options.get("--base")
    if base is None:
        base = git(str(project), "branch", "--show-current")
    elif git(str(project), "rev-parse", "--verify", "--quiet", base + "^{commit}") is None:
        # A mistyped branch would otherwise read as every seat busy ("git ancestry unavailable").
        raise ValueError("--base is not a branch or commit in " + str(project) + ": " + base)
    listed = call("GET", "/projects")
    projects = listed.get("projects", listed) if isinstance(listed, dict) else listed
    rows = seat_rows(project, projects, sessions(timeout=20), call("GET", "/worker-activity").get("activities", []))
    primary = next((row for row in rows if row["reviewer"] == "primary"), None)
    backup = next((row for row in rows if row["reviewer"] == "backup"), None)
    author = options.get("--review")
    if author is not None:
        # Only the review seats' state matters here; the author's own finished commit is what gets reviewed.
        roles = [(label, row) for label, row in (("reviewer", primary), ("backup", backup)) if row]
        if not roles:
            print("No reviewer set: the PM reviews")
            return
        add_git_state([row for _, row in roles], base)
        wrote = lambda row: author in (row["seat"], row["id"])  # noqa: E731
        if primary and not primary["reasons"] and not wrote(primary):
            print(f"Review on: {primary['seat']} (reviewer)")
        elif backup and not backup["reasons"] and not wrote(backup):
            why = (f"reviewer {primary['seat']} wrote this slice" if wrote(primary) else
                   f"reviewer {primary['seat']} is busy") if primary else "no reviewer set"
            print(f"Review on: {backup['seat']} (backup reviewer; {why})")
        elif len(roles) == 2 and not any(wrote(row) for _, row in roles):
            print(f"Review waits: reviewer {primary['seat']} and backup {backup['seat']} are both busy")
        else:
            print("Review waits: " + "; ".join(
                f"{label} {row['seat']} " + ("wrote this slice" if wrote(row) else "is busy") for label, row in roles))
        return
    add_git_state(rows, base)
    for row in rows:
        row["free"] = not row["reasons"]
    # The reviewer reviews and never codes, so it is never offered for coding work.
    free = [row for row in rows if row["free"] and row["reviewer"] != "primary"]
    next_row = free[0] if free else None
    if "--count" in options:
        print("\n".join(row["seat"] for row in free[:int(options["--count"])]))
        return
    finished = [row for row in rows if is_finished(row)]
    for position, row in enumerate(rows, 1):
        if row["free"]:
            state = "free to review" if row["reviewer"] == "primary" else "FREE"
        elif is_finished(row):
            state = "FINISHED, waiting for PM review (" + "; ".join(row["reasons"]) + ")"
        else:
            state = "busy (" + "; ".join(row["reasons"]) + ")"
        role = {"primary": "REVIEWER, ", "backup": "backup reviewer, "}.get(row["reviewer"], "")
        print(f"{position}. {row['seat']:<4} {str(row['harness']):<12} {str(row['model']):<28} {role}{state}")
    for label, row in (("Reviewer", primary), ("Backup reviewer", backup)):
        if row:
            print(f"{label}: {row['seat']} (" + ("free" if row["free"] else "busy: " + "; ".join(row["reasons"])) + ")")
    if primary is None:
        print("Reviewer: none set (the PM reviews alone)")
    if finished:
        # A finished seat is not busy: it is waiting on the PM. Review and merge it, then it is
        # free and takes its place in the order. Dispatching past it leaves it idle (2026-11-21).
        print("Review first: " + " ".join(row["seat"] for row in finished)
              + "  (finished work; review, merge and refill these before dispatching to a seat below them)")
    print("Next: " + (next_row["seat"] if next_row else "none"))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except ValueError as error:
        raise SystemExit(str(error))
