"""PM instructions. --fixing keeps the slice but starts a guarded execution before submit.

note.py --project ROOT --fixing --task ID --execution ID --revision N TEXT SEAT
Ordinary notes preserve the activity row and the existing reporting commands.
"""
import sys
from _bridge import call, matching_sessions, parse_project, sessions
from activity import parse_slice_flags
from dispatch import InstructionNotConfirmed, NOT_CONFIRMED, dispatch_one, submit_confirmed


def main(argv):
    try:
        deliver(argv)
    except InstructionNotConfirmed as exc:
        raise SystemExit(str(exc)) from None


def deliver(argv):
    slice, argv = parse_slice_flags(argv)
    fixing = "--fixing" in argv
    if fixing: argv.remove("--fixing")
    establish = "--establish" in argv
    if establish: argv.remove("--establish")
    if fixing and establish:
        raise SystemExit("Choose --fixing or --establish")
    values = {}
    for key in ("--task", "--execution", "--revision", "--shell", "--interpreter"):
        if key in argv:
            i = argv.index(key)
            values[key] = argv[i + 1]
            del argv[i:i + 2]
    project, args = parse_project(argv)
    if len(args) < 2:
        raise SystemExit(__doc__)
    text, seats = args[0], args[1:]
    live = sessions(timeout=15)
    for seat in seats:
        matches = matching_sessions(live, seat, project)
        if len(matches) != 1 or not matches[0].get("id"):
            raise SystemExit(seat + " needs exactly one live session")
        sid = matches[0]["id"]
        if establish:
            row = dispatch_one(seat, matches[0], project, text=text,
                shell=values.get("--shell"),
                interpreter=values.get("--interpreter"), slice=slice)
            print(seat, "Established instructions submitted", row["taskId"], row["executionId"], "revision", row["revision"])
        elif fixing:
            if any(key not in values for key in ("--task", "--execution", "--revision")):
                raise SystemExit("Correction requires --task, --execution and --revision")
            row = dispatch_one(seat, matches[0], project, text=text,
                shell=values.get("--shell"),
                interpreter=values.get("--interpreter"), slice=slice, correction={"kind": "fixing",
                "taskId": values["--task"], "executionId": values["--execution"], "revision": int(values["--revision"])})
            print(seat, "Fixing instructions submitted", row["executionId"])
        else:
            if slice:
                raise SystemExit("Slice metadata requires --fixing or --establish")
            snapshot = call("GET", "/worker-activity")
            row = next((r for r in snapshot.get("activities", []) if r.get("sessionId") == sid), None)
            if not row:
                raise SystemExit("No activity row for " + seat + "; use --establish to begin a guarded execution before instructions")
            if not submit_confirmed(sid, text, call_fn=call, activity_note=True):
                raise SystemExit(seat + " " + NOT_CONFIRMED + "; check the tile")
            print("instructions submitted to", seat)


if __name__ == "__main__":
    main(sys.argv[1:])
