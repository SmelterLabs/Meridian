"""Pure checks for activity.py. No Bridge."""
import os
import sys
import tempfile
import unittest
import subprocess
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))

import activity


class ActivityTest(unittest.TestCase):
    @patch("activity.sessions", return_value=[{"id": "sid"}])
    @patch("activity.one_session", return_value="sid")
    def test_begin_passes_slice_flags_through_and_verifies_readback(self, *_):
        slice = {"id": "F-S", "title": "Slice strip"}
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 1, "slice": slice}
        calls = []
        def bridge(method, path, body=None):
            calls.append((method, path, body))
            return {"activity": row} if method == "POST" else {"activities": [row]}
        with patch("activity.call", side_effect=bridge):
            activity.main(["begin", "w2", "--slice-id", "F-S", "--slice-title", "Slice strip"])
        self.assertEqual(calls[0][2], {"op": "begin", "sessionId": "sid", "slice": slice})
        self.assertEqual(calls[1][0], "GET")

    def test_begin_slice_flags_are_bounded_and_require_both_fields(self):
        self.assertEqual(activity.slice_metadata("R-G2", "Runtime identity"), {"id": "R-G2", "title": "Runtime identity"})
        for slice_id, title in [("R-G2", None), (None, "Title"), ("x" * 25, "Title"), ("R", "bad\ntext")]:
            with self.assertRaises(ValueError): activity.slice_metadata(slice_id, title)

    def test_slice_limits_match_javascript_utf16_units(self):
        emoji = "\U0001f600"
        self.assertEqual(activity.slice_metadata(emoji * 12, emoji * 100),
                         {"id": emoji * 12, "title": emoji * 100})
        for slice_id, title in [(emoji * 13, "Title"), ("F-S", emoji * 101)]:
            with self.assertRaises(ValueError):
                activity.slice_metadata(slice_id, title)

    def test_worker_context_cannot_read_pm_credential(self):
        with patch("activity.Path.cwd", return_value=activity.Path("C:/Project/w2")), patch("activity.Path.read_text") as read:
            with self.assertRaisesRegex(ValueError, "project root"):
                activity.pm_credential("C:/Project")
            read.assert_not_called()

    def test_placeholder_and_missing_revision_are_rejected(self):
        with self.assertRaises(ValueError):
            activity.report_body("ready", "sid", "tid", "<commit and gate summary>", execution_id="exec", revision=1)
        with self.assertRaises(ValueError):
            activity.report_body("ready", "sid", "tid", "abcdef1", execution_id="exec")
        with self.assertRaises(ValueError):
            activity.report_body("needs-input", "sid", "tid", execution_id="exec", revision=1)

    def test_shell_quoting_executes_with_missing_python_path(self):
        exe = activity.resolve_interpreter()
        shells = [("powershell", ["pwsh", "-NoProfile", "-Command"]), ("cmd", [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c"])]
        git_bash = "C:/Program Files/Git/bin/bash.exe"
        if os.path.isfile(git_bash): shells.append(("bash", [git_bash, "-c"]))
        for shell, launcher in shells:
            command = activity.shell_command([exe, "-c", "print(123)"], shell)
            invocation = launcher + [command] if shell != "cmd" else launcher[0] + ' /d /s /c "' + command + '"'
            result = subprocess.run(invocation, capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), "123")
        with self.assertRaises(ValueError): activity.shell_command(["C:/bad%path/python.exe"], "cmd")

    def test_bad_interpreter_or_failed_ack_is_visible(self):
        with self.assertRaises(ValueError): activity.resolve_interpreter("C:/missing-python.exe")
        with self.assertRaises(ValueError): activity.verify_activity({"taskId": "legacy"}, "sid")
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 1}
        with self.assertRaises(ValueError):
            activity.verify_activity({"activity": row}, "sid", call_fn=lambda *_: {"activities": []})

    def test_readback_allows_age_only_to_change(self):
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 1, "freshness": "fresh"}
        current = {**row, "freshness": "stale"}
        readback = lambda *_: {"activities": [current]}
        self.assertEqual(activity.verify_activity({"activity": row}, "sid", call_fn=readback), row)
        current["revision"] += 1
        with self.assertRaisesRegex(ValueError, "readback differs"):
            activity.verify_activity({"activity": row}, "sid", call_fn=readback)
    def test_verified_interpreter_is_used_without_path_python(self):
        with patch.dict(os.environ, {"PATH": ""}):
            exe = activity.resolve_interpreter()
        self.assertTrue(os.path.isabs(exe))
        for shell in ("powershell", "cmd", "bash"):
            command = activity.completion_command("w2", "task", "C:/Project With Spaces", execution_id="exec", revision=1, shell=shell, interpreter=exe)
            self.assertIn(exe.replace("\\", "/"), command)
            self.assertIn("--execution", command)
            self.assertFalse(command.startswith("python "))
    def test_kickoff_names_the_task_and_both_commands(self):
        text = activity.kickoff_suffix("w8", "task-abc", "C:/Projects/Other Project", execution_id="exec", revision=2)
        self.assertIn("Task id: task-abc", text)
        self.assertIn(
            "'report' 'ready' '--project' 'C:/Projects/Other Project' 'w8' '--task' 'task-abc' '--execution' 'exec' '--revision' '2' '--evidence'",
            text,
        )
        self.assertIn(
            "'report' 'needs-input' '--project' 'C:/Projects/Other Project' 'w8' '--task' 'task-abc' '--execution' 'exec' '--revision' '2' '--reason'",
            text,
        )

    def test_ready_requires_evidence_and_other_kinds_do_not(self):
        with self.assertRaises(ValueError):
            activity.report_body("ready", "pty-1", "task-1", "  ", execution_id="exec")
        body = activity.report_body("ready", "pty-1", "task-1", " abcdef1 slice landed ", execution_id="exec", revision=1)
        self.assertEqual(body["evidence"], "abcdef1 slice landed")
        self.assertEqual(body["op"], "report")
        needs = activity.report_body("needs-input", "pty-1", "task-1", execution_id="exec", revision=1, reason="Credential required")
        self.assertNotIn("evidence", needs)
        self.assertEqual(activity.report_body("ack", "pty-1", "task-1", execution_id="exec", revision=1)["kind"], "ack")
        with self.assertRaises(ValueError):
            activity.report_body("commit", "pty-1", "task-1", execution_id="exec")

    def test_parse_report_argv(self):
        kind, seat, values = activity.parse_report_argv(
            ["ready", "w2", "--task", "tid", "--execution", "exec", "--revision", "1", "--evidence", "done"]
        )
        self.assertEqual((kind, seat, values["--task"], values["--evidence"]), ("ready", "w2", "tid", "done"))
        kind, seat, values = activity.parse_report_argv(
            ["needs-input", "w8", "--task", "tid", "--execution", "exec", "--revision", "4",
             "--token-file", "C:/seat/.meridian/report-token", "--session", "sid", "--reason", "blocked"]
        )
        self.assertEqual(values["--token-file"], "C:/seat/.meridian/report-token")
        self.assertEqual(values["--session"], "sid")
        with self.assertRaises(SystemExit):
            activity.parse_report_argv(["ready", "w2"])

    def test_kickoff_names_the_report_token_file_and_not_the_secret(self):
        text = activity.kickoff_suffix(
            "w8", "task-abc", "C:/Projects/Other Project", execution_id="exec", revision=2,
            token_file="C:/Projects/Other Project/w8/.meridian/report-token", session_id="sid",
        )
        self.assertIn(
            "'--session' 'sid' '--token-file' 'C:/Projects/Other Project/w8/.meridian/report-token' '--evidence'",
            text,
        )
        self.assertNotIn("report-token-secret", text)

    def test_seat_without_token_file_still_reports_the_old_way(self):
        # Kickoff commands written before report tokens existed are still in workers' contexts in
        # every project. Refusing them here stranded finished work on 2026-11-21.
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "kind": "unknown", "revision": 2, "reason": ""}
        calls = []
        def call(method, path, body=None, timeout=15):
            calls.append((method, path, (body or {}).get("kind")))
            return {"activity": row, "activities": [row]} if method == "POST" else {"activities": [row]}
        with patch("activity.Path.cwd", return_value=activity.Path("C:/Project/w8")), patch("activity.call", side_effect=call):
            activity.main(["report", "ready", "--project", "C:/Project", "w8", "--task", "task",
                           "--execution", "exec", "--revision", "1", "--evidence", "abcdef1 gates",
                           "--session", "sid"])
        self.assertIn(("POST", "/worker-activity", "ready"), calls)

    def test_token_file_is_the_bearer_and_the_cockpit_token_is_not_read(self):
        secret = "report-token-value"
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "kind": "unknown", "revision": 2, "reason": ""}
        seen = []
        def post(body, bearer, pm=None):
            seen.append((bearer, pm, body["kind"]))
            return {"activity": row}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "report-token"
            path.write_text(secret + "\n", encoding="utf-8")
            with patch("activity.post_bearer", side_effect=post), patch("activity.token") as cockpit:
                activity.main(["report", "ready", "--project", "C:/Project", "w8", "--task", "task",
                               "--execution", "exec", "--revision", "1", "--session", "sid",
                               "--token-file", str(path), "--evidence", "abcdef1 gates"])
            cockpit.assert_not_called()
        self.assertEqual(seen, [("report-token-value", None, "ready")])

    def test_pm_at_project_root_reports_with_the_cockpit_call(self):
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 2, "kind": "unknown", "reason": "Submitted"}
        calls = []
        def bridge(method, path, body=None):
            calls.append((method, path, body))
            return {"activity": row} if method == "POST" else {"activities": [row]}
        with patch("activity.Path.cwd", return_value=activity.Path("C:/Project")), \
             patch("activity.call", side_effect=bridge), patch("activity.token") as cockpit:
            activity.main(["report", "ready", "--project", "C:/Project", "w2", "--task", "task",
                           "--execution", "exec", "--revision", "1", "--evidence", "abcdef1 gates", "--session", "sid"])
        cockpit.assert_not_called()
        self.assertEqual(calls[0][2]["kind"], "ready")
        self.assertEqual(calls[1][0], "GET")


class DryRunTest(unittest.TestCase):
    ROW = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 3, "kind": "working"}

    def bridge(self, snapshot):
        calls = []
        def call(method, path, body=None):
            calls.append((method, path, body))
            if method != "GET":
                raise AssertionError("a dry run must not POST")
            return snapshot
        return calls, call

    def test_current_guard_is_accepted_with_one_read_and_no_post(self):
        calls, call = self.bridge({"version": 2, "activities": [dict(self.ROW)]})
        for kind in ("ready", "needs-input"):
            self.assertEqual(activity.dry_run_report(kind, "sid", "task", "exec", 3, call)["revision"], 3)
        self.assertEqual([c[:2] for c in calls], [("GET", "/worker-activity")] * 2)

    def test_refusals_name_the_reason(self):
        cases = (
            ({"version": 2, "activities": [dict(self.ROW, revision=4)]}, "Current revision is 4, the command quotes 3"),
            ({"version": 2, "activities": [dict(self.ROW, executionId="other")]}, "Stale task"),
            ({"version": 2, "activities": []}, "No activity row"),
            ({"activities": [dict(self.ROW)]}, "protocol v2"),
        )
        for snapshot, reason in cases:
            with self.subTest(reason=reason):
                _, call = self.bridge(snapshot)
                with self.assertRaisesRegex(ValueError, reason):
                    activity.dry_run_report("ready", "sid", "task", "exec", 3, call)

    def test_body_checks_run_before_the_bridge_is_read(self):
        calls, call = self.bridge({"version": 2, "activities": [dict(self.ROW)]})
        with self.assertRaisesRegex(ValueError, "revision"):
            activity.dry_run_report("ready", "sid", "task", "exec", None, call)
        self.assertEqual(calls, [])

    def test_a_given_snapshot_is_used_instead_of_a_read(self):
        calls, call = self.bridge({"version": 2, "activities": []})
        snapshot = {"version": 2, "activities": [dict(self.ROW)]}
        activity.dry_run_report("needs-input", "sid", "task", "exec", 3, call, snapshot=snapshot)
        self.assertEqual(calls, [])

    def test_cli_dry_run_prints_and_sends_nothing(self):
        calls, call = self.bridge({"version": 2, "activities": [dict(self.ROW)]})
        with patch("activity.call", side_effect=call), patch("builtins.print") as output:
            activity.main(["report", "ready", "--project", "C:/Project", "w2", "--task", "task",
                           "--execution", "exec", "--revision", "3", "--session", "sid", "--dry-run"])
        printed = " ".join(str(arg) for c in output.call_args_list for arg in c.args)
        self.assertIn("would be accepted (dry run, nothing sent)", printed)
        self.assertEqual([c[:2] for c in calls], [("GET", "/worker-activity")])

    def test_cli_dry_run_checks_the_token_file_exists(self):
        _, call = self.bridge({"version": 2, "activities": [dict(self.ROW)]})
        with patch("activity.call", side_effect=call), self.assertRaisesRegex(SystemExit, "Report token file is missing"):
            activity.main(["report", "ready", "--project", "C:/Project", "w2", "--task", "task", "--execution", "exec",
                           "--revision", "3", "--session", "sid", "--token-file", "C:/nowhere/report-token", "--dry-run"])


if __name__ == "__main__":
    unittest.main()
