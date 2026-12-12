"""Authenticated access to the local Bridge for the command-line helpers."""
import json
import os
import urllib.request
from urllib.error import HTTPError

BRIDGE = "http://127.0.0.1:8740"


def token():
    path = os.path.join(os.environ["APPDATA"], "com.smelterlabs.meridian", "daemon-token")
    return open(path, encoding="utf-8").read().strip()


def call(method, path, body=None, timeout=15):
    headers = {"Authorization": f"Bearer {token()}"}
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
