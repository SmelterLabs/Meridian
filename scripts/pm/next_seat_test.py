import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import next_seat  # noqa: E402


def seat_fixture(project, names, standby=()):
    workers = [{"id": name, "folder": str(project / name), "harness": "codex", "model": "gpt-6-sol"}
               for name in names]
    projects = [{"folder": str(project), "key": "example", "workers": list(reversed(workers)),
                 "seat_eligibility": [{"id": name, "standby": name in standby} for name in names]}]
    return projects, [{"id": row["id"], "folder": row["folder"], "alive": True} for row in workers]


def run_main(project, names, argv, roles=None, busy=(), ahead=(), on_arc=False):
    """Run main against real seat folders: `roles` maps seat to reviewer role, `busy` seats are working,
    `ahead` seats have one commit not merged into the integration branch. `on_arc` puts every seat on
    the branch feat/arc, one commit ahead of the project folder's main. Returns stdout."""
    projects, live = seat_fixture(project, names)
    for entry in projects[0]["seat_eligibility"]:
        if entry["id"] in (roles or {}):
            entry["reviewer"] = roles[entry["id"]]
    for name in names:
        (project / name).mkdir(exist_ok=True)

    def git(folder, *args):
        if args == ("branch", "--show-current"):
            return "main"
        if args[0] == "rev-parse":
            return "abc123" if args[-1] == "feat/arc^{commit}" else None
        if args == ("status", "--porcelain"):
            return ""
        # Seats in `ahead` hold a commit that is not in main; every seat sits on feat/arc, which is
        # itself ahead of main, so measured against main they all read as unmerged.
        if args == ("rev-list", "--count", "feat/arc..HEAD"):
            return "1" if Path(folder).name in ahead else "0"
        return "1" if Path(folder).name in ahead or on_arc else "0"

    stdout = io.StringIO()
    with (
        patch.object(next_seat, "parse_project", return_value=(project, [])),
        patch.object(next_seat, "call", side_effect=[
            {"projects": projects}, {"activities": [{"sessionId": name, "kind": "working"} for name in busy]}]),
        patch.object(next_seat, "sessions", return_value=live),
        patch.object(next_seat, "git", side_effect=git),
        redirect_stdout(stdout),
    ):
        next_seat.main(list(argv))
    return stdout.getvalue()


class NextSeatTest(unittest.TestCase):
    def test_eligibility_order_filters_standby_and_dead_or_missing_tiles(self):
        project = Path("Meridian")
        projects, sessions = seat_fixture(project, ["w4", "w2", "w1", "w3"], standby={"w2"})
        sessions[2]["alive"] = False
        sessions.pop()
        # A dead historical tile for the same folder cannot hide a live one.
        sessions.append({**sessions[0], "id": "old", "alive": False})
        rows = next_seat.seat_rows(project, projects, sessions, [{"sessionId": "old", "kind": "working"}])
        self.assertEqual([(row["seat"], row["reasons"]) for row in rows], [
            ("w4", []), ("w2", ["standby"]), ("w1", ["no live tile"]), ("w3", ["no live tile"]),
        ])

    def test_busy_activity_and_acknowledged_submission(self):
        project = Path("Meridian")
        kinds = ["working", "fixing", "reviewing", "needs-input", "ready", "unknown", None]
        names = [f"w{index}" for index in range(1, len(kinds) + 1)]
        projects, sessions = seat_fixture(project, names)
        activities = [{"sessionId": name, "kind": kind, "submission": {"evidence": "old commit"}}
                      for name, kind in zip(names, kinds)]
        rows = next_seat.seat_rows(project, projects, sessions, activities)
        self.assertEqual([row["reasons"] for row in rows], [
            ["working"], ["fixing"], ["reviewing"], ["needs-input"],
            ["ready: awaiting PM review"], ["unknown: awaiting PM review"], [],
        ])

    def test_git_state_checks_dirty_and_unmerged_work(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            projects, sessions = seat_fixture(project, ["w2", "w1", "w3", "w4"])
            for name in ("w2", "w1", "w3"):
                (project / name).mkdir()
            rows = next_seat.seat_rows(project, projects, sessions, [])
            rows[1]["reasons"].append("working")

            def git(folder, *args):
                name = Path(folder).name
                if args == ("status", "--porcelain"):
                    return "?? local.txt" if name == "w2" else ""
                self.assertEqual(args, ("rev-list", "--count", "factory/stage0..HEAD"))
                return "2" if name == "w1" else "0"

            with patch.object(next_seat, "git", side_effect=git) as mocked:
                self.assertIs(next_seat.add_git_state(rows, "factory/stage0"), rows)
            self.assertEqual(mocked.call_count, 6)
            self.assertEqual([row["reasons"] for row in rows], [
                ["uncommitted changes"], ["working", "2 commit(s) not merged into factory/stage0"],
                [], ["no folder"],
            ])

    def test_failed_git_checks_and_missing_base_are_busy(self):
        with tempfile.TemporaryDirectory() as tmp:
            rows = [{"folder": tmp, "reasons": []}]
            with patch.object(next_seat, "git", return_value=None):
                next_seat.add_git_state(rows, "factory/stage0")
            self.assertEqual(rows[0]["reasons"], ["git status unavailable", "git ancestry unavailable"])
            rows[0]["reasons"].clear()
            with patch.object(next_seat, "git", return_value=""):
                next_seat.add_git_state(rows, None)
            self.assertEqual(rows[0]["reasons"], ["integration branch unavailable"])

    def test_count_prints_first_free_seats_in_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            projects, sessions = seat_fixture(project, ["w4", "w3", "w1"], standby={"w4"})
            for worker in projects[0]["workers"]:
                Path(worker["folder"]).mkdir()
            responses = [{"projects": projects}, {"activities": []}]
            stdout = io.StringIO()
            stderr = io.StringIO()
            with (
                patch.object(next_seat, "parse_project", return_value=(project, [])),
                patch.object(next_seat, "call", side_effect=responses),
                patch.object(next_seat, "sessions", return_value=sessions),
                patch.object(next_seat, "git", side_effect=["factory/stage0", "", "0", "", "0", "", "0"]),
                redirect_stdout(stdout),
                redirect_stderr(stderr),
            ):
                next_seat.main(["--count", "1"])
            self.assertEqual(stdout.getvalue(), "w3\n")

    def test_reviewer_is_listed_last_and_never_offered_for_coding_and_the_backup_still_codes(self):
        names = ["w1", "w2", "w8", "w7"]
        roles = {"w8": "backup", "w7": "primary"}
        with tempfile.TemporaryDirectory() as tmp:
            out = run_main(Path(tmp), names, [], roles, busy={"w1", "w2"})
            lines = out.splitlines()
            self.assertIn("w8", lines[2])
            self.assertTrue(lines[2].endswith("backup reviewer, FREE"))
            self.assertIn("w7", lines[3])
            self.assertTrue(lines[3].endswith("REVIEWER, free to review"))
            self.assertEqual(lines[4:], ["Reviewer: w7 (free)", "Backup reviewer: w8 (free)", "Next: w8"])
            self.assertEqual(run_main(Path(tmp), names, ["--count", "4"], roles, busy={"w1"}), "w2\nw8\n")

            # Only the reviewer is free: it is still not offered for coding.
            out = run_main(Path(tmp), names, [], roles, busy={"w1", "w2", "w8"})
            self.assertEqual(out.splitlines()[-3:], [
                "Reviewer: w7 (free)", "Backup reviewer: w8 (busy: working)", "Next: none"])
            self.assertEqual(run_main(Path(tmp), names, ["--count", "4"], roles, busy={"w1", "w2", "w8"}), "\n")

    def test_no_reviewer_set_says_the_pm_reviews_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = run_main(Path(tmp), ["w1", "w2"], [], busy={"w1"})
        self.assertEqual(out.splitlines()[-2:], ["Reviewer: none set (the PM reviews alone)", "Next: w2"])
        self.assertNotIn("Backup reviewer", out)
        self.assertNotIn("REVIEWER", out)

    def test_review_names_one_seat_or_says_it_waits_and_never_the_author(self):
        names = ["w1", "w2", "w8", "w7"]
        both = {"w8": "backup", "w7": "primary"}
        cases = [
            ({}, "w1", (), (), "No reviewer set: the PM reviews"),
            (both, "w1", (), (), "Review on: w7 (reviewer)"),
            (both, "w1", {"w7"}, (), "Review on: w8 (backup reviewer; reviewer w7 is busy)"),
            (both, "w1", (), {"w7"}, "Review on: w8 (backup reviewer; reviewer w7 is busy)"),
            (both, "w1", {"w7", "w8"}, (), "Review waits: reviewer w7 and backup w8 are both busy"),
            ({"w7": "primary"}, "w1", {"w7"}, (), "Review waits: reviewer w7 is busy"),
            ({"w8": "backup"}, "w1", (), (), "Review on: w8 (backup reviewer; no reviewer set)"),
            # The author is skipped even when free.
            (both, "w7", (), (), "Review on: w8 (backup reviewer; reviewer w7 wrote this slice)"),
            (both, "w8", {"w7"}, (), "Review waits: reviewer w7 is busy; backup w8 wrote this slice"),
            ({"w7": "primary"}, "w7", (), (), "Review waits: reviewer w7 wrote this slice"),
            # The author's own finished, unmerged commit is what is being reviewed; it does not matter.
            (both, "w1", {"w1"}, {"w1"}, "Review on: w7 (reviewer)"),
            (both, "w8", {"w7"}, {"w8"}, "Review waits: reviewer w7 is busy; backup w8 wrote this slice"),
        ]
        for roles, author, busy, ahead, expected in cases:
            with self.subTest(roles=roles, author=author, busy=busy, ahead=ahead), tempfile.TemporaryDirectory() as tmp:
                self.assertEqual(run_main(Path(tmp), names, ["--review", author], roles, busy, ahead), expected + "\n")

    def test_base_measures_seats_against_the_arc_branch_instead_of_the_project_folders_branch(self):
        names = ["w1", "w2", "w8", "w7"]
        roles = {"w8": "backup", "w7": "primary"}
        arc = ["--base", "feat/arc"]
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            # Without --base every seat on the arc's branch reads as unmerged work, review seats included.
            self.assertEqual(run_main(project, names, ["--review", "w1"], roles, on_arc=True),
                             "Review waits: reviewer w7 and backup w8 are both busy\n")
            self.assertEqual(run_main(project, names, ["--review", "w1", *arc], roles, on_arc=True),
                             "Review on: w7 (reviewer)\n")
            self.assertEqual(run_main(project, names, [*arc, "--review", "w1"], roles, busy={"w7"}, on_arc=True),
                             "Review on: w8 (backup reviewer; reviewer w7 is busy)\n")
            # A review seat still holding an unmerged receipt is busy against the arc branch too.
            self.assertEqual(run_main(project, names, ["--review", "w1", *arc], roles, ahead={"w7"}, on_arc=True),
                             "Review on: w8 (backup reviewer; reviewer w7 is busy)\n")
            out = run_main(project, names, list(arc), roles, ahead={"w1"}, on_arc=True)
            self.assertIn("1 commit(s) not merged into feat/arc", out.splitlines()[0])
            self.assertEqual(out.splitlines()[-4:], [
                "Reviewer: w7 (free)", "Backup reviewer: w8 (free)",
                "Review first: w1  (finished work; review, merge and refill these before dispatching to a seat below them)",
                "Next: w2"])
            self.assertEqual(run_main(project, names, ["--count", "2", *arc], roles, on_arc=True), "w1\nw2\n")
            self.assertEqual(run_main(project, names, ["--count", "2"], roles, on_arc=True), "\n")

    def test_base_that_does_not_resolve_or_has_no_value_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "--base is not a branch or commit in .*: feat/typo"):
                run_main(Path(tmp), ["w1"], ["--base", "feat/typo"])
            with self.assertRaisesRegex(ValueError, "--base needs a value"):
                run_main(Path(tmp), ["w1"], ["--base"])

    def test_retired_review_only_and_unknown_roles_are_ordinary_seats(self):
        project = Path("Meridian")
        projects, live = seat_fixture(project, ["w7", "w8", "w9"])
        projects[0]["seat_eligibility"] = [
            {"id": "w7", "reviewOnly": True}, {"id": "w8", "reviewer": "lead"}, {"id": "w9", "reviewer": "backup"}]
        rows = next_seat.seat_rows(project, projects, live, [])
        self.assertEqual([row["reviewer"] for row in rows], [None, None, "backup"])
        with tempfile.TemporaryDirectory() as tmp:
            out = run_main(Path(tmp), ["w7", "w8"], [])
        self.assertTrue(out.endswith("Next: w7\n"))


if __name__ == "__main__":
    unittest.main()
