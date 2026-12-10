import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from urllib.error import HTTPError
from unittest.mock import patch

import open_seat

PROJECT = "C:\\Dev\\Atlas"
ROWS = [
    {"folder": "C:\\Dev\\Other", "workers": [{"id": "other-w2", "folder": "C:\\Dev\\Other\\w2"}]},
    {
        "folder": "C:/Dev/Atlas",
        "workers": [
            {"id": "atlas-w2", "folder": "C:/Dev/Atlas/w2", "harness": "claude"},
            {"id": "atlas-codex", "folder": "C:\\Dev\\Atlas-codex", "harness": "codex"},
        ],
    },
]
DRY_REPLY = {
    "ok": True,
    "dryRun": True,
    "seat": {"projectFolder": "C:/Dev/Atlas", "seatId": "atlas-w2", "folder": "C:/Dev/Atlas/w2"},
    "launch": {
        "harness": "claude",
        "model": "claude-opus-5-5",
        "effort": "high",
        "profileId": "claude",
        "accountId": "claude_work",
        "accountSource": "seat-choice",
        "fast": False,
    },
    "resume": "",
}


def fake_bridge(reply):
    calls = []

    def call(method, path, body=None, timeout=15):
        calls.append((method, path, body))
        if path == "/projects":
            return ROWS
        if isinstance(reply, Exception):
            raise reply
        return reply

    return calls, call


class OpenSeatTest(unittest.TestCase):
    def run_main(self, argv, reply):
        calls, call = fake_bridge(reply)
        out, err = io.StringIO(), io.StringIO()
        with patch("open_seat._bridge.call", side_effect=call), redirect_stdout(out), redirect_stderr(err):
            code = open_seat.main(argv)
        return code, calls, out.getvalue(), err.getvalue()

    def test_dry_run_resolves_the_seat_folder_and_starts_nothing(self):
        code, calls, out, _ = self.run_main(["--project", PROJECT, "w2", "--dry-run"], DRY_REPLY)
        self.assertEqual(code, 0)
        self.assertEqual(calls[-1], ("POST", "/seats/open", {"seatId": "atlas-w2", "projectFolder": "C:/Dev/Atlas", "dryRun": True}))
        self.assertIn("w2 -> claude · claude-opus-5-5 · effort high · profile claude · account claude_work (seat-choice) · fast off", out)
        self.assertIn("dry run: nothing started", out)

    def test_a_registry_id_and_a_sibling_folder_both_resolve(self):
        _, calls, _, _ = self.run_main(["--project", PROJECT, "atlas-w2", "--dry-run"], DRY_REPLY)
        self.assertEqual(calls[-1][2]["seatId"], "atlas-w2")
        _, calls, _, _ = self.run_main(["--project", PROJECT, "codex", "--dry-run"], DRY_REPLY)
        self.assertEqual(calls[-1][2]["seatId"], "atlas-codex")

    def test_a_real_open_reports_the_session_and_passes_resume(self):
        started = dict(DRY_REPLY, dryRun=False, sessionId="sid-1", reused=False)
        code, calls, out, _ = self.run_main(["--project", PROJECT, "w2", "--resume", "latest"], started)
        self.assertEqual(code, 0)
        self.assertEqual(calls[-1][2], {"seatId": "atlas-w2", "projectFolder": "C:/Dev/Atlas", "resume": "latest"})
        self.assertIn("started: session sid-1", out)
        reused = dict(started, reused=True, sessionId="sid-0")
        _, _, out, _ = self.run_main(["--project", PROJECT, "w2"], reused)
        self.assertIn("already running: session sid-0", out)

    def test_a_bridge_refusal_is_printed_and_fails(self):
        error = HTTPError("http://fixture/seats/open", 409, "Conflict: This seat has no harness on its row", {}, None)
        code, _, out, err = self.run_main(["--project", PROJECT, "w2"], error)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("HTTP 409", err)
        self.assertIn("no harness on its row", err)

    def test_an_unknown_seat_or_project_never_calls_the_route(self):
        for argv, message in ((["--project", PROJECT, "w9"], "no registered seat"),
                              (["--project", "C:\\Dev\\Nowhere", "w2"], "no registered project")):
            with self.subTest(argv=argv):
                calls, call = fake_bridge(DRY_REPLY)
                with patch("open_seat._bridge.call", side_effect=call):
                    with self.assertRaisesRegex(SystemExit, message):
                        open_seat.main(argv)
                self.assertEqual([path for _, path, _ in calls], ["/projects"])

    def test_arguments(self):
        for argv in ([], ["w1", "w2"], ["w1", "--resume"], ["w1", "--force"]):
            with self.subTest(argv=argv):
                with self.assertRaises(SystemExit):
                    open_seat.parse_args(argv)


if __name__ == "__main__":
    unittest.main()
