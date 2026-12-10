import io
import runpy
import sys
import unittest
from pathlib import Path
from urllib.error import HTTPError
from unittest.mock import patch

import _bridge


class BridgeTest(unittest.TestCase):
    def test_begin_attaches_the_pm_credential_and_a_worker_report_does_not(self):
        seen = []
        class Resp:
            def read(self):
                return b'{"ok":true}'
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
        def capture(req, timeout=15):
            seen.append(req)
            return Resp()
        with patch("_bridge.token", return_value="cockpit"), \
             patch("_bridge.pm_token", return_value="pm-secret"), \
             patch("_bridge.urllib.request.urlopen", side_effect=capture):
            _bridge.call("POST", "/worker-activity", {"op": "begin", "sessionId": "s"})
            _bridge.call("POST", "/worker-activity", {"op": "report", "kind": "ready", "sessionId": "s"})
        self.assertEqual(seen[0].get_header("Authorization"), "Bearer cockpit")
        self.assertEqual(seen[0].get_header("X-meridian-pm-token"), "pm-secret")
        self.assertIsNone(seen[1].get_header("X-meridian-pm-token"))

    def test_worker_seat_cannot_attach_the_pm_credential(self):
        with patch("_bridge.os.getcwd", return_value=r"C:\dev\Meridian\w8"), \
             patch("_bridge.token", return_value="cockpit"), \
             patch("_bridge.urllib.request.urlopen") as opened:
            with self.assertRaisesRegex(ValueError, "worker seat"):
                _bridge.call("POST", "/worker-activity", {"op": "begin", "sessionId": "s"})
            opened.assert_not_called()

    def test_http_error_includes_bridge_reason(self):
        error = HTTPError("http://fixture/worker-activity", 409, "Conflict", {},
                          io.BytesIO(b'{"error":"Seat is working"}'))
        with (patch("_bridge.token", return_value="fixture"),
              patch("_bridge.urllib.request.urlopen", side_effect=error)):
            with self.assertRaisesRegex(HTTPError, "409.*Seat is working"):
                _bridge.call("POST", "/worker-activity", {})

    @unittest.skipUnless(sys.platform == "win32", "Windows Git Bash path syntax")
    def test_git_bash_project_spelling_matches_windows_folder(self):
        project, rest = _bridge.parse_project(["--project", "/c/Dev/Example Project", "w2"])
        row = {"id": "sid", "folder": "C:/Dev/Example Project/w2"}
        self.assertEqual(rest, ["w2"])
        self.assertEqual(_bridge.matching_sessions([row], rest[0], project), [row])

    def test_keys_refuses_missing_or_ambiguous_session(self):
        for rows in ([], [{"id": "first"}, {"id": "second"}]):
            with (self.subTest(rows=rows), patch.object(sys, "argv", ["keys.py", "w2", "x"]),
                  patch("_bridge.sessions", return_value=rows),
                  patch("activity.matching_sessions", return_value=rows), patch("_bridge.call") as call):
                with self.assertRaisesRegex(SystemExit, "exactly one"):
                    runpy.run_path(str(Path(__file__).with_name("keys.py")), run_name="__main__")
                call.assert_not_called()
