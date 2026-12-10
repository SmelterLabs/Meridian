"""Task/execution-bound reporting. Use the same validated interpreter in worker commands.

begin creates Working; correction begin creates Fixing before instructions.
ready submits evidence, not automatic proof of quiescence. PM confirm/review/ack
require the current revision. No output or commit heuristics establish Ready.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import urllib.request
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlparse

from _bridge import BRIDGE, call, matching_sessions, parse_project, sessions, token

KINDS = ("ready", "needs-input", "working", "reviewing", "unknown", "confirm", "ack")

def slice_metadata(slice_id=None, title=None):
    if slice_id is None and title is None:
        return None
    for value, limit in ((slice_id, 24), (title, 200)):
        # Match JavaScript String.length at the Bridge/UI wire boundary, which
        # counts UTF-16 units rather than Python Unicode code points.
        if not isinstance(value, str) or not value.strip() or len(value.encode("utf-16-le", "surrogatepass")) // 2 > limit or re.search(r"[\x00-\x1f\x7f-\x9f]", value):
            raise ValueError("Slice requires bounded --slice-id and --slice-title without control characters")
    return {"id": slice_id.strip(), "title": title.strip()}

def parse_slice_flags(argv):
    rest = list(argv)
    values = {}
    for key in ("--slice-id", "--slice-title"):
        if key in rest:
            at = rest.index(key)
            if at + 1 >= len(rest) or rest[at + 1].startswith("--"):
                raise ValueError(key + " requires a value")
            values[key] = rest[at + 1]
            del rest[at:at + 2]
    return slice_metadata(values.get("--slice-id"), values.get("--slice-title")), rest


def resolve_interpreter(candidate=None):
    executable = str(Path(candidate or sys.executable).resolve())
    if not Path(executable).is_file():
        raise ValueError("Reporting interpreter is missing: " + executable)
    check = subprocess.run([executable, "-c", "import sys; print(sys.version_info.major)"],
                           capture_output=True, text=True, timeout=10)
    if check.returncode or check.stdout.strip() != "3":
        raise ValueError("Reporting interpreter did not validate: " + executable)
    return executable.replace("\\", "/")


def shell_command(args, shell):
    if shell == "powershell":
        return "& " + " ".join("'" + str(arg).replace("'", "''") + "'" for arg in args)
    if shell == "bash":
        return " ".join(shlex.quote(str(arg)) for arg in args)
    if shell == "cmd":
        # cmd expands percent and delayed-expansion markers even inside quotes.
        if any(any(c in str(arg) for c in '%!\r\n"') for arg in args):
            raise ValueError("Argument cannot be safely represented in cmd; use PowerShell.")
        return " ".join('"' + str(arg) + '"' for arg in args)
    raise ValueError("Unsupported worker shell: " + shell)


def reporting_command(kind, seat, task_id, project=None, execution_id=None,
                      shell=None, interpreter=None, revision=None,
                      token_file=None, session_id=None):
    shell = shell or ("powershell" if os.name == "nt" else "bash")
    args = [interpreter or resolve_interpreter(), Path(__file__).resolve().as_posix(),
            "report", kind, "--project", project or os.getcwd(), seat, "--task", task_id]
    if execution_id:
        args.extend(["--execution", execution_id])
    if revision is not None:
        args.extend(["--revision", str(revision)])
    # The token stays in a file. The command line only names that file.
    if session_id:
        args.extend(["--session", session_id])
    if token_file:
        args.extend(["--token-file", token_file])
    if kind == "ready":
        return shell_command(args + ["--evidence"], shell)
    if kind == "needs-input":
        return shell_command(args + ["--reason"], shell)
    return shell_command(args, shell)


def completion_command(seat, task_id, project=None, **options):
    return reporting_command("ready", seat, task_id, project, **options)


def attention_command(seat, task_id, project=None, **options):
    return reporting_command("needs-input", seat, task_id, project, **options)


def kickoff_suffix(seat, task_id, project=None, **options):
    return ("\n\nTask id: " + task_id + "\nExecution id: " + str(options.get("execution_id", "unknown"))
            + "\nAfter ALL final tests and commit, run this as your LAST action, then acknowledge and STOP:\n"
            + completion_command(seat, task_id, project, **options)
            + "\nIf blocked on a required human decision/permission/credential:\n"
            + attention_command(seat, task_id, project, **options)
            + "\nBoth commands end in a required option with NO value: append your quoted candidate SHA/gate summary or bounded blocking reason before executing. Never run them incomplete."
            + "\nIf reporting fails, keep the error visible and stop; do not claim Ready."
              " Ready submits a candidate; PM confirms handoff separately.\n")


def report_body(kind, session_id, task_id, evidence=None, execution_id=None, revision=None, reason=None):
    if kind not in KINDS:
        raise ValueError("Unsupported report kind")
    if not session_id or not task_id or not execution_id:
        raise ValueError("session, task and execution are required")
    if not isinstance(revision, int) or isinstance(revision, bool) or revision < 0:
        raise ValueError("Current --revision is required")
    body = {"op": "report", "sessionId": session_id, "taskId": task_id,
            "executionId": execution_id, "kind": kind}
    if kind in ("ready", "confirm"):
        text = (evidence or "").strip()
        if not text or len(text) > 280:
            raise ValueError("ready/confirm requires bounded evidence")
        if kind == "ready" and (text == "<commit and gate summary>" or not re.search(r"\b[0-9a-f]{7,40}\b", text, re.I)):
            raise ValueError("ready evidence requires a commit token, not a placeholder")
        body["evidence"] = text
    if revision is not None:
        body["revision"] = revision
    if kind in ("unknown", "needs-input"):
        if not reason or not reason.strip() or len(reason.strip()) > 280:
            raise ValueError("unknown/needs-input requires a bounded reason")
        body["reason"] = reason.strip()
    return body


DRY_RUN_EVIDENCE = "0000000 dry run"
DRY_RUN_REASON = "dry run"


def dry_run_report(kind, session_id, task_id, execution_id, revision, call_fn=call, snapshot=None):
    """Would this report be accepted now? Read-only: no POST, no state change.

    The Bridge has no dry-run route, so the body is built with the same checks a real
    report gets and the guard is compared with the activity snapshot (the Bridge refuses a
    report whose task, execution or revision is not the row's current one). Reads the
    snapshot with the cockpit token, so it is a PM-side check. Raises ValueError with
    the reason a report would be refused.
    """
    report_body(kind, session_id, task_id, DRY_RUN_EVIDENCE if kind in ("ready", "confirm") else None,
                execution_id, revision, DRY_RUN_REASON if kind in ("unknown", "needs-input") else None)
    if snapshot is None:
        snapshot = call_fn("GET", "/worker-activity")
    if not isinstance(snapshot, dict) or snapshot.get("version") != 2:
        raise ValueError("Worker activity protocol v2 required; the running Bridge speaks another version")
    row = next((item for item in snapshot.get("activities", []) if isinstance(item, dict)
                and item.get("sessionId") == session_id), None)
    if row is None:
        raise ValueError("No activity row for this session")
    if row.get("taskId") != task_id or row.get("executionId") != execution_id:
        raise ValueError("Stale task, session or execution")
    if row.get("revision") != revision:
        raise ValueError("Current revision is " + str(row.get("revision")) + ", the command quotes " + str(revision))
    return row


def parse_report_argv(argv):
    if len(argv) < 2:
        raise SystemExit("report needs a kind and a seat")
    kind, seat = argv[:2]
    values = {}
    i = 2
    while i < len(argv):
        key = argv[i]
        if key == "--dry-run":
            values[key] = True
            i += 1
            continue
        if key not in ("--task", "--execution", "--evidence", "--revision", "--reason", "--token-file", "--session") or i + 1 >= len(argv):
            raise SystemExit("unknown or incomplete argument " + key)
        values[key] = argv[i + 1]
        i += 2
    if not values.get("--task") or not values.get("--execution") or not values.get("--revision"):
        raise SystemExit("report needs --task, --execution and --revision")
    return kind, seat, values


def one_session(live, seat, project):
    matches = matching_sessions(live, seat, project)
    if len(matches) != 1 or not matches[0].get("id"):
        raise SystemExit(seat + " needs exactly one identified live session, found " + str(len(matches)))
    return matches[0]["id"]


def verify_activity(body, session_id, task_id=None, execution_id=None, call_fn=call):
    row = body.get("activity") if isinstance(body, dict) else None
    if not isinstance(row, dict) or row.get("sessionId") != session_id or not row.get("taskId") or not row.get("executionId"):
        raise ValueError("Activity acknowledgment lacks current task/execution; Bridge upgrade required")
    if task_id and row["taskId"] != task_id or execution_id and row["executionId"] != execution_id:
        raise ValueError("Activity acknowledgment has mismatched identity")
    snapshot = call_fn("GET", "/worker-activity")
    rows = snapshot.get("activities", []) if isinstance(snapshot, dict) else []
    current = next((item for item in rows if item.get("sessionId") == session_id), None)
    # Freshness is derived from the Bridge clock and can change between requests.
    if current is None or {**current, "freshness": None} != {**row, "freshness": None}:
        raise ValueError("Activity readback differs; stop and inspect current execution")
    return row


SEAT_REPORT_REFUSAL = (
    "No report token (--token-file). A worker seat cannot use the cockpit token. "
    "Re-dispatch so begin writes a report token for this execution."
)


def running_as_pm(project):
    """True only for a PM checkout. A seat folder named wN is not the PM, whatever --project says."""
    root = Path(project).resolve()
    return Path.cwd().resolve() == root and not re.fullmatch(r"w\d+", root.name, re.I)


def read_report_token(path):
    try:
        secret = Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        raise SystemExit(
            "Report token file is missing (" + str(path) + "). "
            "Re-dispatch so begin writes a report token for this execution."
        ) from None
    if not secret or any(c.isspace() for c in secret):
        raise SystemExit("Report token file is empty. Re-dispatch so begin writes a report token for this execution.")
    return secret


def post_bearer(body, bearer, pm=None):
    """POST /worker-activity with an explicit bearer. Does not read the cockpit token."""
    headers = {"Authorization": "Bearer " + bearer, "Content-Type": "application/json"}
    if pm:
        headers["X-Meridian-PM-Token"] = pm
    req = urllib.request.Request(BRIDGE + "/worker-activity", method="POST", data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            raw = response.read()
    except HTTPError as exc:
        try:
            error = json.loads(exc.read())
            if isinstance(error, dict) and isinstance(error.get("error"), str):
                exc.msg += ": " + error["error"]
        except (OSError, ValueError):
            pass
        finally:
            exc.close()
        raise
    return json.loads(raw) if raw else None


def acknowledged_row(body, session_id, task_id, execution_id):
    """Identity check on the POST body. A report token cannot GET the snapshot."""
    row = body.get("activity") if isinstance(body, dict) else None
    if not isinstance(row, dict) or row.get("sessionId") != session_id or row.get("taskId") != task_id or row.get("executionId") != execution_id:
        raise ValueError("Activity acknowledgment lacks current task/execution; Bridge upgrade required")
    return row


def pm_credential(project):
    root = Path(project).resolve()
    if Path.cwd().resolve() != root or re.fullmatch(r"w\d+", root.name, re.I):
        raise ValueError("PM confirmation must be invoked from the project root")
    pm_path = Path(os.environ["APPDATA"]) / "com.smelterlabs.meridian" / "pm-token"
    try:
        credential = pm_path.read_text(encoding="utf-8").strip()
    except OSError:
        raise ValueError("Distinct PM credential is not provisioned") from None
    if not credential or credential == token() or any(c.isspace() for c in credential):
        raise ValueError("Distinct PM credential is not valid")
    return credential


def main(argv):
    # Isolated acceptance only: loopback fixture, no production bearer token.
    call_fn = call
    live_fn = sessions
    isolated = "--isolated" in argv
    if isolated:
        argv = list(argv)
        argv.remove("--isolated")
        at = argv.index("--bridge-url")
        base = argv[at + 1].rstrip("/")
        del argv[at:at + 2]
        url = urlparse(base)
        if url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost") or url.username or url.password or url.path:
            raise ValueError("Isolated activity fixture must use plain loopback HTTP")
        def isolated_call(method, path, body=None, timeout=15):
            data = json.dumps(body).encode() if body is not None else None
            req = urllib.request.Request(base + path, method=method, data=data, headers={"Content-Type": "application/json"})
            return json.loads(urllib.request.urlopen(req, timeout=timeout).read())
        call_fn = isolated_call
        live_fn = lambda timeout=15: call_fn("GET", "/pty/list_sessions", timeout=timeout)
    if not argv or argv[0] not in ("begin", "report"):
        raise SystemExit(__doc__)
    op = argv[0]
    project, rest = parse_project(argv[1:])
    if op == "begin":
        live = live_fn(timeout=15)
        slice, rest = parse_slice_flags(rest)
        if len(rest) != 1:
            raise SystemExit("begin needs one seat; corrections use note.py --fixing")
        sid = one_session(live, rest[0], project)
        begun = call_fn("POST", "/worker-activity", {"op": "begin", "sessionId": sid, **({"slice": slice} if slice else {})})
        print(json.dumps(verify_activity(begun, sid, call_fn=call_fn)))
        return
    kind, seat, values = parse_report_argv(rest)
    if values.get("--session"):
        sid = values["--session"]
    else:
        sid = one_session(live_fn(timeout=15), seat, project)
    if values.get("--dry-run"):
        if values.get("--token-file"):
            read_report_token(values["--token-file"])
        row = dry_run_report(kind, sid, values["--task"], values["--execution"], int(values["--revision"]), call_fn)
        print(seat, kind, "would be accepted (dry run, nothing sent)", row["taskId"], row["executionId"], "revision", row["revision"])
        return
    body = report_body(kind, sid, values["--task"], values.get("--evidence"), values["--execution"],
                       int(values["--revision"]) if "--revision" in values else None, values.get("--reason"))
    token_file = values.get("--token-file")
    if kind in ("confirm", "reviewing", "ack"):
        if isolated:
            raise ValueError("Isolated worker path cannot confirm a PM handoff")
        result = post_bearer(body, token(), pm_credential(project))
        row = verify_activity(result, sid, body["taskId"], body["executionId"], call_fn)
    elif token_file:
        result = post_bearer(body, read_report_token(token_file))
        row = acknowledged_row(result, sid, body["taskId"], body["executionId"])
    else:
        # No report token: the kickoff was written before report tokens existed, or by a
        # Bridge that does not mint them. Those commands must keep working (every project's
        # workers call this one script), so report with the cockpit token as before. The
        # Bridge, not this script, decides when that stops being accepted.
        result = call_fn("POST", "/worker-activity", body)
        row = verify_activity(result, sid, body["taskId"], body["executionId"], call_fn)
    print(seat, row["kind"], row.get("reason") or "", row["taskId"], row["executionId"], "revision", row["revision"])


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as exc:
        raise SystemExit("Activity report failed; retain the error and ask PM to recover: " + str(exc))
