import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from _gitenv import clean_git_env
from seatwatch import STALL_S, git as seatwatch_git, is_quiet, live_matches, update_progress, edit_delta, invalidate_changed_candidate


def init_repo(folder):
    def run(*args):
        subprocess.run(["git", *args], cwd=folder, env=clean_git_env(), capture_output=True, check=True)
    run("init", "-q")
    run("config", "user.email", "seatwatch@example.com")
    run("config", "user.name", "Seat Watch")
    run("config", "commit.gpgsign", "false")
    return run


class SeatwatchGitUnicodeTest(unittest.TestCase):
    """Real git subprocesses: the decoding seam, not a mirror of the source."""

    def test_unicode_commit_subject_decodes_without_locale_crash(self):
        with tempfile.TemporaryDirectory(prefix="seatwatch-unicode-") as tmp:
            folder = Path(tmp)
            run = init_repo(folder)
            (folder / "notes.txt").write_text("hello\n", encoding="ascii")
            run("add", "notes.txt")
            run("commit", "-q", "-m", "Slice I-HYGIENE — café ✓ ümläut")
            with patch.dict(os.environ, clean_git_env(), clear=True):
                line = seatwatch_git(str(folder), "log", "--oneline", "-1")
            self.assertIn("café", line)
            self.assertIn("✓", line)

    def test_non_utf8_diff_bytes_never_raise(self):
        with tempfile.TemporaryDirectory(prefix="seatwatch-raw-") as tmp:
            folder = Path(tmp)
            run = init_repo(folder)
            (folder / "notes.txt").write_bytes(b"plain\n")
            run("add", "notes.txt")
            run("commit", "-q", "-m", "base")
            # A lone 0xe9 is invalid UTF-8; git diff emits it raw.
            (folder / "notes.txt").write_bytes(b"caf\xe9\n")
            with patch.dict(os.environ, clean_git_env(), clear=True):
                diff = seatwatch_git(str(folder), "diff", "--", "notes.txt")
            self.assertIn("caf", diff)

    def test_scratch_repos_leave_inherited_git_directory_untouched(self):
        with tempfile.TemporaryDirectory(prefix="seatwatch-decoy-") as tmp:
            folder = Path(tmp)
            run = init_repo(folder)
            run("commit", "--allow-empty", "-qm", "decoy")
            git_dir = folder / ".git"

            def snapshot():
                return {path.relative_to(folder): path.read_bytes()
                        for path in folder.rglob("*") if path.is_file()}

            before = snapshot()
            with patch.dict(os.environ, {"GIT_DIR": str(git_dir)}):
                self.test_unicode_commit_subject_decodes_without_locale_crash()
                self.test_non_utf8_diff_bytes_never_raise()
                self.assertEqual(os.environ["GIT_DIR"], str(git_dir))
            self.assertEqual(snapshot(), before)


class SeatwatchProgressTest(unittest.TestCase):
    def test_candidate_changes_invalidate_without_inferring_ready(self):
        row = {"sessionId": "s", "taskId": "t", "executionId": "e", "revision": 7,
               "kind": "ready", "submission": {"at": "stamp", "evidence": "commit"}}
        writes = []
        def bridge(method, path, body=None):
            if method == "GET":
                return {"activities": [row]}
            writes.append(body)
            return {"activity": {**row, "kind": "unknown"}}
        tile = {"id": "s"}
        self.assertIsNone(invalidate_changed_candidate(tile, "before", bridge))
        self.assertIsNone(invalidate_changed_candidate(tile, "before", bridge))
        self.assertTrue(invalidate_changed_candidate(tile, "after", bridge))
        self.assertEqual(writes, [{"op": "report", "sessionId": "s", "taskId": "t",
            "executionId": "e", "revision": 7, "kind": "unknown",
            "reason": "Candidate changed after submission"}])

    def test_inherited_untracked_scratch_is_not_a_new_edit(self):
        baseline = {"?? inherited.txt", "?? AGENT-TASK.md"}
        self.assertEqual(edit_delta(baseline, baseline), set())
        self.assertEqual(edit_delta(baseline, baseline | {" M apps/ui/source.ts"}), {" M apps/ui/source.ts"})
    def test_capped_history_with_new_output_is_not_quiet(self):
        state = {"last_output_ms": 1000, "since": 0, "stalled": True}
        retained_length = 262_144
        for tick in range(1, 14):
            self.assertEqual(retained_length, 262_144)
            self.assertTrue(update_progress(state, 1000 + tick, STALL_S + tick))
            self.assertFalse(is_quiet(state, STALL_S + tick))
        self.assertFalse(state["stalled"])

    def test_unchanged_output_eventually_becomes_quiet(self):
        state = {"last_output_ms": 1000, "since": 10, "stalled": False}
        self.assertFalse(update_progress(state, 1000, 10 + STALL_S + 1))
        self.assertTrue(is_quiet(state, 10 + STALL_S + 1))
        self.assertFalse(update_progress(state, None, 10 + STALL_S + 2))

    def test_dead_same_folder_tile_does_not_hide_live_worker(self):
        folder = r"C:\Projects\Meridian\w2"
        tiles = [
            {"id": "old", "folder": folder, "alive": False},
            {"id": "new", "folder": folder, "alive": True},
        ]
        self.assertEqual(live_matches(tiles, "w2", r"C:\Projects\Meridian")[0]["id"], "new")


if __name__ == "__main__":
    unittest.main()
