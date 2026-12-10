"""Dispatch only after verified Working/Fixing state. No scheduler or inferred readiness."""
import os
import subprocess
import sys
import time
import re
from pathlib import Path
from urllib.parse import quote
from _bridge import ANSI, call, matching_sessions, norm_folder, parse_project, pm_token, sessions
from activity import (dry_run_report, kickoff_suffix, parse_slice_flags, read_report_token, reporting_command,
                      resolve_interpreter, shell_command, slice_metadata, verify_activity)
from open_seat import find_seat

TEXT = "Read AGENT-TASK.md in this folder and do exactly what it says. Follow its rules on file ownership, gates and committing, then print your summary and stop."
PM_VIEWER = "pm-automation"
NOT_CONFIRMED = "Instruction not confirmed submitted"
# The kickoff without reporting commands, for a Bridge that would refuse the worker's report.
NO_REPORT_FIRST_LINE = "Kickoff without reporting commands: {reason}."
NO_REPORT_CLOSE = ("When you are done, commit, print the candidate SHA and a short summary, and stop."
                   " The PM watches for your commit.")

# The rendered route includes transcript history. A start is confirmed two ways: the instruction
# echoed in the transcript above a composer that is empty again (any harness layout), or a
# recognized bordered composer with the anchored execution-status line just above it. Menus,
# prose and already-running turns remain unknown. The one retry Enter stays limited to the
# bordered frame: PM inspection is the fallback, not another Enter.
POLL_SECONDS = 2
CONFIRM_POLLS = 5
SCREEN_LINES = 60
CHUNK = 24
UNSEEN = re.compile(r"[\s─-▟]+")  # whitespace, box drawing and block elements
PASTED = re.compile(r"\[Pasted[^\]]{0,80}\]", re.I)
BUSY = re.compile(r"esc(?:ape)?(?:to)?(?:interrupt|cancel|stop)", re.I)
RULE = re.compile(r"^[\s─━═-]{12,}$")
STATUS = re.compile(
    r"^[✻✽✶✢✳✺•]\s+(?:Working|Thinking)(?:…|\.{3})?\s*"
    r"\(\d+(?:[.:]\d+)*(?:ms|s|m|h)(?:\s+\d+(?:s|m))?\s*[·•]\s*esc to interrupt\)$",
    re.I,
)
EMPTY_COMPOSERS = {">", "›", "❯", "› Ask Codex to do anything"}
KNOWN_FOOTERS = {"? for shortcuts", "⏎ send   ⌃J newline"}
PROMPT = re.compile(r"^[>›❯](?:\s|$)")
COMPOSER_TAIL = 6  # a live composer is among the last few non-blank rows; an echo is not


def composer_frame(lines):
    """Recognized last bordered input and adjacent status; no transcript-wide inference."""
    rules = [i for i, line in enumerate(lines) if RULE.fullmatch(line)]
    if len(rules) < 2:
        return None
    start, end = rules[-2:]
    footer = [line.strip() for line in lines[end + 1:] if line.strip()]
    if len(footer) != 1 or footer[0] not in KNOWN_FOOTERS:
        return None
    body = [line.strip() for line in lines[start + 1:end] if line.strip()]
    if not body or not re.match(r"^[>›❯](?:\s|$)", body[0]):
        return None
    preceding = next((line.strip() for line in reversed(lines[:start]) if line.strip()), "")
    return body, preceding


def live_composer(lines):
    """Index of the input row: the last prompt-glyph row, and only when it sits at the bottom of
    the screen. Layout-independent (no borders or footer wording), because every harness draws
    its composer differently and changes it between releases."""
    filled = [i for i, line in enumerate(lines) if line.strip()]
    for i in reversed(filled[-COMPOSER_TAIL:]):
        if PROMPT.match(lines[i].strip()):
            return i
    return None


def echo_started(lines, pieces, base):
    """True when this instruction left the input and entered the transcript: text that was not on
    the baseline screen now shows above a composer that is empty again. Needs no status line, so
    it holds for any harness that echoes the submitted message. Text still in the input, a
    [Pasted …] placeholder, a changed composer or a missing composer are all not a start."""
    at, was = live_composer(lines), live_composer(base)
    if at is None or was is None:
        return False
    composer = lines[at].strip()
    if not (PROMPT.fullmatch(composer) or composer == base[was].strip()):
        return False
    below = compact("".join(lines[at:]))
    if PASTED.search(below) or any(piece in below for piece in pieces):
        return False
    before, above = compact("".join(base)), compact("".join(lines[:at]))
    return any(piece in above and piece not in before for piece in pieces)


class InstructionNotConfirmed(RuntimeError):
    def __init__(self, row, recovery=""):
        super().__init__(NOT_CONFIRMED + "; activity row marked unknown, check the tile"
                         + (("\n" + recovery) if recovery else ""))
        self.row = row
        self.recovery = recovery


def unknown_transition(body, sid, row, call_fn=call):
    """The verified result of marking a dispatch unknown: strict task and
    execution identity plus readback, because recovery commands quote this
    row's CURRENT revision. A transition that changed execution fails loudly
    rather than handing the PM commands for someone else's execution."""
    current = verify_activity(body, sid, row["taskId"], row["executionId"], call_fn=call_fn)
    if current.get("kind") != "unknown":
        raise ValueError("Unknown report did not take effect; stop and inspect the tile")
    if not isinstance(current.get("revision"), int):
        raise ValueError("Unknown row lacks its current revision; Bridge upgrade required")
    return current


def install_report_token(folder, secret):
    """Write the report token inside the seat and keep git from tracking it.
    Restricting the file mode is hygiene for other accounts. The same Windows user
    can still read it; the token's scope is the boundary, not the file.
    """
    path = Path(folder) / ".meridian" / "report-token"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(secret + "\n", encoding="utf-8")
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    listed = subprocess.run(
        ["git", "-C", str(folder), "rev-parse", "--git-path", "info/exclude"],
        capture_output=True, text=True, timeout=15, cwd=str(folder),
    )
    if listed.returncode != 0:
        return str(path)
    exclude_path = Path(listed.stdout.strip())
    if not exclude_path.is_absolute():
        exclude_path = Path(folder) / exclude_path
    marker = ".meridian/report-token"
    current = exclude_path.read_text(encoding="utf-8") if exclude_path.is_file() else ""
    if marker not in current.splitlines():
        exclude_path.parent.mkdir(parents=True, exist_ok=True)
        with exclude_path.open("a", encoding="utf-8") as handle:
            if current and not current.endswith("\n"):
                handle.write("\n")
            handle.write(marker + "\n")
    return str(path)


def recovery_commands(seat, row, project, previous_revision=None, shell=None, interpreter=None,
                      token_file=None, session_id=None):
    """Fresh guarded reporting commands at the row's CURRENT revision. The
    suffix already sent to the worker quoted the pre-transition revision, so
    its ready/needs-input commands are stale; the PM runs one of these. The
    placeholder value goes through the SELECTED shell's quoting helper so it
    stays one literal argument: PowerShell single quotes pass through cmd and
    split multiword evidence, and bare angle brackets can redirect."""
    shell = shell or ("powershell" if os.name == "nt" else "bash")
    options = {"execution_id": row["executionId"], "revision": row["revision"],
               "shell": shell, "interpreter": interpreter, "token_file": token_file, "session_id": session_id}
    stale = "" if previous_revision == row["revision"] else \
        " (the reporting command already sent to the worker quoted revision " + str(previous_revision) + ")"
    def placeholder(text):
        # One literal argument via the shared per-shell quoter. shell_command
        # renders a whole command line, so its PowerShell branch prefixes the
        # call operator for argv[0]; a mid-line value drops exactly that.
        return shell_command([text], shell).removeprefix("& ")
    return ("Row revision is now " + str(row["revision"]) + stale + "; the sent reporting command cannot advance the guard.\n"
            "PM recovery, ready: " + reporting_command("ready", seat, row["taskId"], project, **options)
            + " " + placeholder("<candidate SHA and gate summary>")
            + "\nPM recovery, needs-input: " + reporting_command("needs-input", seat, row["taskId"], project, **options)
            + " " + placeholder("<bounded reason>"))


def compact(raw):
    """Text without ANSI, whitespace or box drawing, so TUI wrapping cannot split a match."""
    return UNSEEN.sub("", ANSI.sub(" ", raw))


def instruction_pieces(text):
    """Fixed-size pieces of the instruction; any one on screen means that text is showing there."""
    flat = compact(text)
    pieces = [flat[i:i + CHUNK] for i in range(0, len(flat), CHUNK)]
    return [p for p in pieces if len(p) >= CHUNK // 2] or ([flat] if flat else [])


def read_screen(sid, call_fn):
    try:
        body = call_fn("GET", f"/tiles/read?id={quote(sid, safe='')}&render=screen")
    except Exception:
        return None
    output = body.get("output") if isinstance(body, dict) else None
    return output.split("\n")[-SCREEN_LINES:] if isinstance(output, str) else None


def screen_state(lines, pieces, base=None, framed=True):
    """One of: started, left (instruction waiting in an idle composer), unclear."""
    if base is not None and echo_started(lines, pieces, base):
        return "started"
    if not framed:
        return "unclear"  # the bordered-frame rules below need a recognized baseline frame
    frame = composer_frame(lines)
    if frame is None:
        return "unclear"
    body, preceding = frame
    if STATUS.fullmatch(preceding):
        return "started" if len(body) == 1 and body[0] in EMPTY_COMPOSERS else "unclear"
    # Any remaining busy/menu hint is ambiguous, including one in history. A false negative is
    # preferable to pressing Enter in a selection dialog or an already-running turn.
    if BUSY.search(compact("".join(lines))):
        return "unclear"
    flat = compact("".join(body))
    return "left" if PASTED.search(flat) or any(piece in flat for piece in pieces) else "unclear"


def idle_composer(lines):
    if lines is None or BUSY.search(compact("".join(lines))):
        return False
    frame = composer_frame(lines)
    if frame is not None:
        return len(frame[0]) == 1 and frame[0][0] in EMPTY_COMPOSERS
    at = live_composer(lines)
    return at is not None and lines[at].strip() in EMPTY_COMPOSERS


def submit_confirmed(sid, text, call_fn=call, sleep=None, escape_if_not_idle=False, activity_note=False):
    """Submit, then True only on an idle-to-busy screen with the composer clear; at most one Enter."""
    sleep = sleep or time.sleep
    base = read_screen(sid, call_fn)
    if escape_if_not_idle and not idle_composer(base):
        call_fn("POST", "/pty/write", {"id": sid, "data": "\x1b", "viewer": PM_VIEWER})
        sleep(1.5)
        base = read_screen(sid, call_fn)
    target = {"id": sid, "viewer": PM_VIEWER}
    if activity_note:
        target["activityNote"] = True
    call_fn("POST", "/pty/send_submit", {**target, "text": text})
    if base is None or BUSY.search(compact("".join(base))):
        return False
    base_frame = composer_frame(base)
    framed = base_frame is not None and len(base_frame[0]) == 1 and base_frame[0][0] in EMPTY_COMPOSERS
    if not framed and live_composer(base) is None:
        return False
    pieces = instruction_pieces(text)
    retried, previous, polls = False, None, 0
    while polls < CONFIRM_POLLS:
        sleep(POLL_SECONDS)
        current = read_screen(sid, call_fn)
        state = screen_state(current, pieces, base, framed) if current is not None else "unclear"
        polls += 1
        if state == "started":
            return True
        if state == "left" and current == previous:
            if retried:
                return False
            call_fn("POST", "/pty/write", {**target, "data": "\r"})
            retried, current, polls = True, None, 0
        previous = current
    return False


def task_slice(folder):
    if not folder:
        return None
    path = Path(folder) / "AGENT-TASK.md"
    if not path.is_file():
        return None
    with path.open(encoding="utf-8-sig") as task:
        heading = next((line.strip() for line in task.read(8192).splitlines() if line.startswith("# ")), "")
    match = re.fullmatch(r"# Slice (\S+)\s+[—–-]\s+(.+)", heading)
    return slice_metadata(*match.groups()) if match else None


def report_mismatch(begun, row, token_file):
    """Why the worker's report would be refused by this Bridge, or None when it matches these scripts.
    The snapshot's protocol version is checked before begin (dispatch stops on anything but v2).
    The Bridge these scripts ship with mints a report token at every begin, and a worker seat cannot
    report with the cockpit token, so a begin without one means an older Bridge."""
    if not isinstance(row.get("revision"), int) or isinstance(row.get("revision"), bool):
        return "the Bridge's activity row has no revision for the report guard"
    secret = begun.get("reportToken") if isinstance(begun, dict) else None
    if not (isinstance(secret, str) and secret.strip()):
        return "the running Bridge returned no report token at begin, so it is older than these scripts"
    if token_file is None:
        return "the seat has no folder to hold its report token"
    return None


def reporting_refusal(sid, row, token_file, call_fn):
    """Dry run of both reporting commands at dispatch time; the reason one would be refused, or None."""
    try:
        if token_file:
            read_report_token(token_file)
        snapshot = call_fn("GET", "/worker-activity")
        for kind in ("ready", "needs-input"):
            dry_run_report(kind, sid, row["taskId"], row["executionId"], row["revision"], call_fn, snapshot=snapshot)
    except (ValueError, SystemExit, OSError) as exc:
        return "the reporting commands failed their dry run (" + str(exc).rstrip(".") + ")"
    return None


def no_report_kickoff(text, row, reason):
    return (NO_REPORT_FIRST_LINE.format(reason=reason) + "\n" + text
            + "\n\nTask id: " + str(row["taskId"]) + "\nExecution id: " + str(row["executionId"])
            + "\n" + NO_REPORT_CLOSE + "\n")


def dispatch_one(seat, session, project, text=TEXT, shell=None, interpreter=None, correction=None,
                 call_fn=None, sleep=time.sleep, slice=None, force=False, report=None, form=None):
    """report: None detects from the Bridge, True forces the reporting commands, False omits them.
    A command that fails its dry run is never sent. form, when a dict, receives the form used."""
    # Resolved at call time (not as a default argument) so tests patching the
    # module-level call affect dispatches launched through note.py, which does
    # not pass call_fn itself.
    if call_fn is None:
        call_fn = call
    if shell is None:
        shell = "bash" if sys.platform != "win32" or session.get("harness") == "claude" else "powershell"
    # Validate both commands before changing state or touching the worker.
    executable = resolve_interpreter(interpreter)
    kickoff_suffix(seat, "validate", project, execution_id="validate", revision=0, shell=shell, interpreter=executable)
    preflight = call_fn("GET", "/worker-activity")
    if not isinstance(preflight, dict) or preflight.get("version") != 2:
        raise ValueError("Worker activity protocol v2 required before dispatch; Bridge upgrade required")
    sid = session["id"]
    previous = next((row for row in preflight.get("activities", []) if row.get("sessionId") == sid), None)
    if not (correction or force) and previous and previous.get("kind") is not None and (
            previous["kind"] in ("working", "fixing") or previous.get("submission")):
        raise ValueError("Seat is working, fixing, or has an unacknowledged submission; use a correction or --force to override.")
    # A correction keeps the row's existing slice unless one is passed explicitly: the seat's
    # AGENT-TASK.md may still carry an older slice's heading and would relabel the row.
    if slice is not None:
        slice = slice_metadata(slice.get("id"), slice.get("title"))
    elif not correction:
        slice = task_slice(session.get("folder"))
    payload = {"op": "begin", "sessionId": sid, **(correction or {})}
    if force:
        payload["force"] = True
    if slice:
        payload["slice"] = slice
    begun = call_fn("POST", "/worker-activity", payload)
    row = verify_activity(begun, sid, (correction or {}).get("taskId"), call_fn=call_fn)
    if row["kind"] != ("fixing" if correction else "working"):
        raise ValueError("Dispatch did not establish Working/Fixing")
    token_file = None
    secret = begun.get("reportToken") if isinstance(begun, dict) else None
    folder = session.get("folder")
    if isinstance(secret, str) and secret.strip() and folder:
        token_file = install_report_token(folder, secret.strip())
    if report is False:
        reason = "the PM asked for none (--no-report)"
    elif report is True:
        reason = None
    else:
        reason = report_mismatch(begun, row, token_file)
    if reason is None:
        reason = reporting_refusal(sid, row, token_file, call_fn)
    if reason is None:
        kickoff = text + kickoff_suffix(seat, row["taskId"], project, execution_id=row["executionId"],
                                        shell=shell, interpreter=executable, revision=row["revision"],
                                        token_file=token_file, session_id=sid if token_file else None)
    else:
        kickoff = no_report_kickoff(text, row, reason)
    if isinstance(form, dict):
        form.update({"reporting": reason is None, "reason": reason})
    try:
        confirmed = submit_confirmed(sid, kickoff, call_fn=call_fn, sleep=sleep, escape_if_not_idle=True)
    except Exception:
        call_fn("POST", "/worker-activity", {"op": "report", "sessionId": sid,
            "taskId": row["taskId"], "executionId": row["executionId"], "revision": row["revision"],
            "kind": "unknown", "reason": "Instruction delivery failed; PM recovery required"})
        raise
    if not confirmed:
        sent_revision = row["revision"]
        reported = call_fn("POST", "/worker-activity", {"op": "report", "sessionId": sid,
            "taskId": row["taskId"], "executionId": row["executionId"], "revision": row["revision"],
            "kind": "unknown", "reason": NOT_CONFIRMED})
        current = unknown_transition(reported, sid, row, call_fn=call_fn)
        raise InstructionNotConfirmed(current, recovery_commands(seat, current, project,
            previous_revision=sent_revision, shell=shell, interpreter=executable,
            token_file=token_file, session_id=sid if token_file else None))
    return row


def main(argv):
    shell = None
    interpreter = None
    slice, argv = parse_slice_flags(argv)
    for key in ("--shell", "--interpreter"):
        if key in argv:
            i = argv.index(key)
            if i + 1 >= len(argv):
                raise SystemExit(key + " requires a value")
            if key == "--shell": shell = argv[i + 1]
            else: interpreter = argv[i + 1]
            del argv[i:i + 2]
    force = "--force" in argv
    if force:
        argv.remove("--force")
    report = None
    if "--report" in argv and "--no-report" in argv:
        raise SystemExit("--report and --no-report cannot be combined")
    for key, value in (("--report", True), ("--no-report", False)):
        if key in argv:
            argv.remove(key)
            report = value
    project, seats = parse_project(argv)
    live = sessions(timeout=15)
    for seat in seats:
        matches = matching_sessions(live, seat, project)
        if len(matches) != 1 or not matches[0].get("id"):
            print(seat, "SKIPPED: expected one live identified session")
            continue
        try:
            form = {}
            row = dispatch_one(seat, matches[0], project, shell=shell, interpreter=interpreter, slice=slice, force=force,
                               report=report, form=form)
            if form.get("reporting") is False:
                print(seat, "instructions submitted", row["taskId"], row["executionId"],
                      "without reporting commands:", form["reason"])
            else:
                print(seat, "instructions submitted", row["taskId"], row["executionId"])
        except InstructionNotConfirmed as exc:
            print(seat, "instruction NOT confirmed submitted; row marked unknown, check the tile:",
                  exc.row.get("taskId"), exc.row.get("executionId"), "revision", exc.row.get("revision"))
            if exc.recovery:
                print(exc.recovery)
        except Exception as exc:
            print(seat, "DISPATCH FAILED; no successful kickoff claimed:", exc)


if __name__ == "__main__":
    main(sys.argv[1:])
