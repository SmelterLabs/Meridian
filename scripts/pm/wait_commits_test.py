"""wait_commits.py against a fake git and a fake clock. No real repository, no service."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

import wait_commits

PROJECT = "C:\\Dev\\Meridian"


class FakeGit:
    """Each seat folder answers from a script of states, one per poll: (head, ahead, porcelain)."""

    def __init__(self, scripts, branch="factory/stage0"):
        self.scripts, self.branch, self.polls, self.calls = scripts, branch, {}, []

    def __call__(self, folder, *args):
        self.calls.append((folder, args))
        if args == ("branch", "--show-current"):
            return self.branch
        seat = os.path.basename(folder)
        states = self.scripts[seat]
        index = min(self.polls.get(seat, 0), len(states) - 1)
        head, ahead, porcelain = states[index]
        if args == ("rev-parse", "HEAD"):
            return head
        if args[:2] == ("rev-list", "--count"):
            self.last_range = args[2]
            return str(ahead)
        if args == ("status", "--porcelain"):
            self.polls[seat] = self.polls.get(seat, 0) + 1  # status is the last read of a poll
            return porcelain
        raise AssertionError("unexpected git " + " ".join(args))


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


def run(scripts, argv, **extra):
    git, clock, lines = FakeGit(scripts), Clock(), []
    code = wait_commits.main(["--project", PROJECT, *argv], git=git, clock=clock, sleep=clock.sleep,
                             out=lines.append, exists=lambda path: True, poll_seconds=30, **extra)
    return code, lines, git, clock


class WaitCommitsTest(unittest.TestCase):
    def test_ready_after_a_quiet_clean_head_ahead_of_base(self):
        code, lines, git, clock = run({"w5": [("a" * 40, 2, "")]}, ["w5"])
        self.assertEqual(code, 0)
        self.assertEqual(clock.now, 150)  # 150 s of the same head, polled every 30 s
        self.assertEqual(lines, ["w5 head aaaaaaaaaaaa ahead 2 clean quiet 150s ready", "ready: w5"])
        self.assertEqual(git.last_range, "factory/stage0..HEAD")

    def test_a_moving_head_restarts_the_quiet_window(self):
        states = [("a" * 40, 1, ""), ("b" * 40, 2, "")] + [("b" * 40, 2, "")] * 10
        _, lines, _, clock = run({"w5": states}, ["w5"])
        self.assertEqual(clock.now, 30 + 150)
        self.assertTrue(lines[0].startswith("w5 head bbbbbbbbbbbb ahead 2"))

    def test_dirty_worktree_or_nothing_ahead_waits(self):
        states = [("a" * 40, 0, "")] * 6 + [("a" * 40, 1, " M x.py")] * 6 + [("c" * 40, 1, "")] * 20
        _, lines, _, clock = run({"w5": states}, ["w5"])
        self.assertEqual(clock.now, 360 + 150)
        self.assertIn("ready", lines[-1])

    def test_seat_at_sha_ignores_the_head_it_already_had(self):
        old = "d" * 40
        states = [(old, 3, "")] * 8 + [("e" * 40, 4, "")] * 10
        _, lines, _, clock = run({"w5": states}, ["w5@" + old[:7]])
        self.assertEqual(clock.now, 240 + 150)
        self.assertTrue(lines[0].startswith("w5 head eeeeeeeeeeee ahead 4 clean"))

    def test_any_ready_seat_ends_the_wait_and_every_seat_gets_a_line(self):
        scripts = {"w3": [("1" * 40, 0, "")], "w5": [("2" * 40, 1, "")], "w7": [("3" * 40, 1, "?? new.txt")]}
        _, lines, _, _ = run(scripts, ["w3", "w5", "w7", "--base", "main"])
        self.assertEqual(lines, [
            "w3 head 111111111111 ahead 0 clean quiet 150s waiting",
            "w5 head 222222222222 ahead 1 clean quiet 150s ready",
            "w7 head 333333333333 ahead 1 dirty quiet 150s waiting",
            "ready: w5",
        ])

    def test_base_defaults_to_the_project_branch_and_is_overridable(self):
        _, _, git, _ = run({"w5": [("a" * 40, 1, "")]}, ["w5"])
        self.assertIn((PROJECT, ("branch", "--show-current")), git.calls)
        _, _, git, _ = run({"w5": [("a" * 40, 1, "")]}, ["--base", "main", "w5"])
        self.assertEqual(git.last_range, "main..HEAD")
        self.assertNotIn((PROJECT, ("branch", "--show-current")), git.calls)

    def test_bad_arguments_and_missing_folders_stop(self):
        with self.assertRaises(SystemExit):
            wait_commits.main(["--project", PROJECT], git=FakeGit({}))
        with self.assertRaises(SystemExit):
            wait_commits.main(["--project", PROJECT, "@abc"], git=FakeGit({}))
        with self.assertRaisesRegex(SystemExit, "No folder for seat w9"):
            wait_commits.main(["--project", PROJECT, "w9"], git=FakeGit({}), exists=lambda path: False)
        with self.assertRaisesRegex(SystemExit, "pass --base"):
            wait_commits.main(["--project", PROJECT, "w5"], git=FakeGit({}, branch=""))

    def test_seat_folder_prefers_nested_then_sibling(self):
        nested = os.path.join(PROJECT, "w5")
        sibling = PROJECT + "-w5"
        self.assertEqual(wait_commits.seat_folder("w5", PROJECT, lambda p: True), nested)
        self.assertEqual(wait_commits.seat_folder("w5", PROJECT, lambda p: p == sibling), sibling)


if __name__ == "__main__":
    unittest.main()
