import unittest
from unittest.mock import patch
import note

class NoteTest(unittest.TestCase):
    @patch("note.sessions", return_value=[{"id": "sid"}])
    @patch("note.matching_sessions", return_value=[{"id": "sid"}])
    def test_fixing_passes_explicit_slice_to_guarded_dispatch(self, *_):
        with patch("note.dispatch_one", return_value={"executionId": "new"}) as dispatch:
            note.main(["--fixing", "--task", "task", "--execution", "old", "--revision", "1", "--slice-id", "F-S",
                "--slice-title", "Slice strip", "Correction", "w2"])
            self.assertEqual(dispatch.call_args.kwargs["slice"], {"id": "F-S", "title": "Slice strip"})
            self.assertEqual(dispatch.call_args.kwargs["correction"]["kind"], "fixing")

    @patch("note.sessions", return_value=[{"id": "sid", "folder": "C:/Project/w2"}])
    @patch("note.matching_sessions", return_value=[{"id": "sid"}])
    def test_missing_row_refuses_without_delivery(self, *_):
        with patch("note.call", return_value={"version": 2, "activities": []}) as bridge:
            with self.assertRaisesRegex(SystemExit, "--establish"):
                note.main(["--project", "C:/Project", "new instruction", "w2"])
            self.assertEqual(bridge.call_count, 1)

    @patch("note.sessions", return_value=[{"id": "sid", "folder": "C:/Project/w2"}])
    @patch("note.matching_sessions", return_value=[{"id": "sid"}])
    @patch("note.call", return_value={"version": 2, "activities": []})
    def test_establish_starts_guarded_execution_and_reports_identity(self, *_):
        with patch("note.dispatch_one", return_value={"taskId": "task", "executionId": "exec", "revision": 1, "kind": "working"}) as begin:
            with patch("builtins.print") as output:
                note.main(["--establish", "--project", "C:/Project", "new instruction", "w2"])
            begin.assert_called_once()
            self.assertIn("exec", str(output.call_args))
