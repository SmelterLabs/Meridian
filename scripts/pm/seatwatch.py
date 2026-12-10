"""Watch dispatched seats and emit one line per state change a planner must act on:
committed, started editing, went quiet (no terminal output and no commit for STALL_S), or is showing a
prompt that waits for a human. Usage: python seatwatch.py [--project <folder>] w5 [w2 ...]"""
import re
import subprocess
import sys
import time
from urllib.parse import quote

from _bridge import ANSI, call, matching_sessions, parse_project, resolved_folder

STALL_S = 180
PROMPTS = re.compile(
    r"Would you like to allow|Do you want to|Yes, proceed|\(y/n\)|\[y/N\]|Message not sent|"
    r"Allow this|Enter to select|Esc to cancel|Press enter to continue|approve\?|Permission required",
    re.I,
)


def git(folder, *args):
    # Git emits UTF-8 regardless of the host locale; text=True decoded with
    # cp1252 here and crashed the watcher on em-dashed commit subjects.
    # Replace, never raise: a watcher must survive odd bytes it only echoes.
    done = subprocess.run(["git", "-C", folder, *args], capture_output=True)
    return done.stdout.decode("utf-8", errors="replace").strip()


def update_progress(st, marker, now):
    """Return true only when Runtime reports a new output timestamp."""
    if marker is None or marker == st["last_output_ms"]:
        return False
    st.update(last_output_ms=marker, since=now, stalled=False)
    return True


def is_quiet(st, now):
    return not st["stalled"] and now - st["since"] > STALL_S


def edit_delta(baseline, current):
    return {line for line in set(current) - set(baseline) if "AGENT-TASK" not in line}


def invalidate_changed_candidate(tile, signature, call_fn=call):
    """Tracked candidate evidence, not screen output, can invalidate a handoff."""
    snapshot = call_fn("GET", "/worker-activity")
    row = next((r for r in snapshot.get("activities", []) if r.get("sessionId") == tile["id"]), None)
    if not row or not row.get("submission"):
        return None
    if row["kind"] not in ("ready", "reviewing") and row.get("reason") != "Submitted · activity unverified":
        return None
    key = (row["executionId"], row["submission"]["at"])
    if tile.get("candidate_key") != key:
        tile["candidate_key"] = key
        tile["candidate_signature"] = signature
        return None
    if tile.get("candidate_signature") == signature:
        return None
    result = call_fn("POST", "/worker-activity", {"op": "report", "sessionId": tile["id"],
        "taskId": row["taskId"], "executionId": row["executionId"], "revision": row["revision"],
        "kind": "unknown", "reason": "Candidate changed after submission"})
    return result


def live_matches(tiles, seat, project):
    return matching_sessions(live_tiles(tiles), seat, project)


def live_tiles(tiles):
    return [tile for tile in tiles if tile.get("alive")]


def main():
    project, seats = parse_project(sys.argv[1:])
    try:
        starting = call("GET", "/pty/list_tiles", timeout=10)
        if not isinstance(starting, list):
            starting = []
    except Exception:
        starting = []
    folders = {s: resolved_folder(s, project, live_tiles(starting)) for s in seats}
    state = {
        s: {
            "head": git(folders[s], "rev-parse", "HEAD"),
            "baseline_dirty": set(git(folders[s], "status", "--short").splitlines()),
            "candidate_observation": {},
            "last_output_ms": None,
            "since": time.time(),
            "edited": False,
            "stalled": False,
            "prompt": False,
        }
        for s in seats
    }
    while True:
        try:
            live = call("GET", "/pty/list_tiles", timeout=10)
            if not isinstance(live, list):
                live = []
        except Exception as e:  # the Bridge restarting must not kill the watch
            print(f"watch: cannot read tiles ({e.__class__.__name__})", flush=True)
            time.sleep(30)
            continue
        now = time.time()
        for seat in seats:
            st = state[seat]
            folder = resolved_folder(seat, project, live_tiles(live))
            head = git(folder, "rev-parse", "HEAD")
            if head != st["head"]:
                print(f"{seat} committed: {git(folder, 'log', '--oneline', '-1')}", flush=True)
                st.update(head=head, since=now, stalled=False)
            dirty = edit_delta(st["baseline_dirty"], git(folder, "status", "--short").splitlines())
            if dirty and not st["edited"]:
                print(f"{seat} started editing ({len(dirty)} files)", flush=True)
                st["edited"] = True
            match = live_matches(live, seat, project)
            if not match:
                continue
            tile = match[0]
            # A hash covers writes to already-dirty tracked files too. No transcript parsing.
            import hashlib
            signature = hashlib.sha256((head + git(folder, "diff", "HEAD", "--", ".", ":(exclude)AGENT-TASK.md")).encode()).hexdigest()
            observation = st["candidate_observation"]
            observation["id"] = tile["id"]
            try:
                if invalidate_changed_candidate(observation, signature):
                    print(f"{seat} handoff invalidated: candidate changed after submission", flush=True)
            except Exception as exc:
                print(f"{seat} activity observation failed ({exc.__class__.__name__}); PM verification required", flush=True)
            marker = tile.get("lastOutputMs")
            if marker is not None and marker != st["last_output_ms"]:
                if st["stalled"]:
                    print(f"{seat} is producing output again", flush=True)
                update_progress(st, marker, now)
            # Only fetch a bounded tail for prompt detection and quiet diagnostics.
            try:
                raw = call("GET", f"/pty/read_tail?id={quote(tile['id'], safe='')}&max_bytes=4000", timeout=10)
                if not isinstance(raw, str):
                    raw = ""
            except Exception:
                raw = ""
            tail = re.sub(r"\s+", " ", ANSI.sub(" ", raw[-4000:]))[-700:]
            waiting = bool(PROMPTS.search(tail))
            if waiting and not st["prompt"]:
                print(f"{seat} is WAITING ON A PROMPT: …{tail[-240:]}", flush=True)
            st["prompt"] = waiting
            if is_quiet(st, now):
                print(f"{seat} QUIET for {int(now - st['since'])}s with no commit: …{tail[-240:]}", flush=True)
                st["stalled"] = True
        time.sleep(20)


if __name__ == "__main__":
    main()
