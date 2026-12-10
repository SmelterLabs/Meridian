"""Shared Bridge access and seat-folder resolution for the PM scripts."""
import json
import os
import re
import sys
import urllib.request
from urllib.error import HTTPError

# Tile screens carry glyphs cp1252 cannot encode; the pre-port watcher died on one mid-dispatch.
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

BRIDGE = "http://127.0.0.1:8740"

# Same strip the old seat scripts used on a tile's screen buffer.
ANSI = re.compile(
    r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b-\x1f]"
)


def token():
    path = os.path.join(os.environ["APPDATA"], "com.smelterlabs.meridian", "daemon-token")
    return open(path, encoding="utf-8").read().strip()


PM_REPORT_KINDS = frozenset({"confirm", "reviewing", "ack"})


def body_needs_pm(body):
    if not isinstance(body, dict):
        return False
    if body.get("op") == "begin":
        return True
    return body.get("op") == "report" and body.get("kind") in PM_REPORT_KINDS


def pm_token():
    """Distinct PM credential. A seat cwd is refused before the file is opened.
    Same-user DPAPI would not stop that user; this only keeps the PM header off worker reports.
    """
    cwd_name = os.path.basename(os.getcwd().rstrip("\\/"))
    if re.fullmatch(r"w\d+", cwd_name, re.I):
        raise ValueError("PM credential is not available from a worker seat. Begin, confirm, review and ack stay with the PM.")
    path = os.path.join(os.environ["APPDATA"], "com.smelterlabs.meridian", "pm-token")
    try:
        credential = open(path, encoding="utf-8").read().strip()
    except OSError:
        raise ValueError("Distinct PM credential is not provisioned") from None
    if not credential or credential == token() or any(c.isspace() for c in credential):
        raise ValueError("Distinct PM credential is not valid")
    return credential


def call(method, path, body=None, timeout=15):
    headers = {"Authorization": f"Bearer {token()}"}
    if body_needs_pm(body):
        headers["X-Meridian-PM-Token"] = pm_token()
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    req = urllib.request.Request(BRIDGE + path, method=method, headers=headers, data=data)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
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


def sessions(timeout=10):
    """Live tiles from GET /pty/list_sessions. Accepts a bare list or {"sessions": [...]}."""
    data = call("GET", "/pty/list_sessions", timeout=timeout)
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        inner = data.get("sessions")
        if isinstance(inner, list):
            return inner
    return []


def parse_project(argv):
    """Pull optional --project <folder> out of argv. Default is the current directory."""
    project = os.getcwd()
    rest = []
    i = 0
    while i < len(argv):
        if argv[i] == "--project":
            if i + 1 >= len(argv):
                raise SystemExit("--project needs a folder")
            project = argv[i + 1]
            i += 2
            continue
        rest.append(argv[i])
        i += 1
    if sys.platform == "win32" and re.match(r"^/[a-zA-Z](?:/|$)", project):
        project = project[1] + ":/" + project[3:]
    return os.path.abspath(project), rest


def norm_folder(path):
    # Registered seats report forward-slash folders (C:/Dev/Meridian/w5); candidates use backslashes.
    return (path or "").replace("/", "\\").lower().rstrip("\\")


def seat_candidates(seat, project):
    """Absolute path as given; else <project>\\<seat>; else <project>-<seat>."""
    if os.path.isabs(seat):
        return [seat]
    project = os.path.abspath(project)
    nested = os.path.join(project, seat)
    sibling = project.rstrip("\\") + "-" + seat
    return [nested, sibling]


def matching_sessions(live, seat, project):
    """Sessions whose folder matches the first candidate that hits."""
    for candidate in seat_candidates(seat, project):
        want = norm_folder(candidate)
        hits = [s for s in live if norm_folder(s.get("folder") or "") == want]
        if hits:
            return hits
    return []


def resolved_folder(seat, project, live=None):
    """Folder for git: the session match, else the first candidate that exists on disk."""
    candidates = seat_candidates(seat, project)
    if live:
        for candidate in candidates:
            want = norm_folder(candidate)
            if any(norm_folder(s.get("folder") or "") == want for s in live):
                return candidate
    for candidate in candidates:
        if os.path.isdir(candidate):
            return candidate
    return candidates[0]
