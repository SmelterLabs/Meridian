"""Block until a seat has finished committing, then say which seats are ready.

    python scripts/pm/wait_commits.py [--project <dir>] [--base <branch>] <seat>[@<sha>] [<seat> ...]

A seat is ready when its branch has a commit not in the base, its worktree is clean, and its head
has not moved for 150 seconds. seat@<sha> ignores a head the seat already had (the last candidate),
so an old commit does not count as new work. The base defaults to the project folder's current
branch. Reads git only; it calls no service.
"""
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _bridge import parse_project, seat_candidates  # noqa: E402

QUIET_SECONDS = 150
POLL_SECONDS = 15


def run_git(folder, *args):
    done = subprocess.run(["git", "-C", folder, *args], capture_output=True, text=True, timeout=30)
    if done.returncode:
        raise RuntimeError((done.stderr or done.stdout).strip() or "git " + " ".join(args) + " failed")
    return done.stdout.strip()


def parse_seats(args):
    seats = []
    for arg in args:
        name, _, ignored = arg.partition("@")
        if not name:
            raise SystemExit("A seat needs a name: " + arg)
        seats.append((name, ignored.strip().lower() or None))
    return seats


def seat_folder(seat, project, exists=os.path.isdir):
    for candidate in seat_candidates(seat, project):
        if exists(candidate):
            return candidate
    raise SystemExit("No folder for seat " + seat + " under " + project)


def observe(folder, base, git):
    head = git(folder, "rev-parse", "HEAD")
    ahead = int(git(folder, "rev-list", "--count", base + "..HEAD") or 0)
    clean = git(folder, "status", "--porcelain") == ""
    return head, ahead, clean


def ignored_head(head, ignored):
    return bool(ignored) and head.lower().startswith(ignored)


def line(seat, state, now):
    quiet = int(now - state["since"])
    status = "ready" if state["ready"] else "waiting"
    return (f"{seat} head {state['head'][:12]} ahead {state['ahead']} {'clean' if state['clean'] else 'dirty'}"
            f" quiet {quiet}s {status}" + (" (head is the ignored one)" if state["ignored"] else ""))


def wait(seats, folders, base, git=run_git, clock=time.monotonic, sleep=time.sleep, out=print,
         quiet_seconds=QUIET_SECONDS, poll_seconds=POLL_SECONDS):
    """Poll until any seat is ready. Returns the ready seat names in the order given."""
    states = {}
    while True:
        now = clock()
        for seat, ignored in seats:
            head, ahead, clean = observe(folders[seat], base, git)
            state = states.get(seat)
            if state is None or state["head"] != head:
                state = states[seat] = {"head": head, "since": now}
            state.update(ahead=ahead, clean=clean, ignored=ignored_head(head, ignored))
            state["ready"] = (ahead > 0 and clean and not state["ignored"]
                              and now - state["since"] >= quiet_seconds)
        ready = [seat for seat, _ in seats if states[seat]["ready"]]
        if ready:
            for seat, _ in seats:
                out(line(seat, states[seat], now))
            out("ready: " + " ".join(ready))
            return ready
        sleep(poll_seconds)


def main(argv, git=run_git, **options):
    args = list(argv)
    base = None
    if "--base" in args:
        at = args.index("--base")
        if at + 1 >= len(args):
            raise SystemExit("--base needs a branch")
        base = args[at + 1]
        del args[at:at + 2]
    project, rest = parse_project(args)
    seats = parse_seats(rest)
    if not seats:
        raise SystemExit(__doc__)
    if base is None:
        base = git(project, "branch", "--show-current")
        if not base:
            raise SystemExit("The project folder is not on a branch; pass --base")
    exists = options.pop("exists", os.path.isdir)
    folders = {seat: seat_folder(seat, project, exists) for seat, _ in seats}
    wait(seats, folders, base, git=git, **options)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
