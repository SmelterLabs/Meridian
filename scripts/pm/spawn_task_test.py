import contextlib
import io
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spawn_task  # noqa: E402


class SpawnTaskTests(unittest.TestCase):
    def test_resolve_project_key_by_key_or_folder(self):
        projects = [
            {"key": "meridian", "folder": r"C:\Dev\Meridian"},
            {"key": "arbor", "folder": r"C:\Dev\Arbor"},
        ]
        call_fn = lambda method, path, body=None, timeout=15: projects
        self.assertEqual(spawn_task.resolve_project_key("meridian", call_fn=call_fn), "meridian")
        self.assertEqual(spawn_task.resolve_project_key(r"c:\dev\arbor", call_fn=call_fn), "arbor")
        with self.assertRaises(SystemExit):
            spawn_task.resolve_project_key("unknown", call_fn=call_fn)

    def test_spawn_task_uses_project_chat_model_by_default(self):
        calls = []

        def fake_call(method, path, body=None, timeout=15):
            calls.append((method, path, body))
            if path.startswith("/project-chat/sessions?"):
                return {
                    "sessions": [
                        {"id": "", "model": "antigravity:gemini-4-neon-medium", "effort": "medium"},
                        {"id": "older", "model": "claude:opus[1m]"},
                    ]
                }
            if path == "/project-chat/session/create":
                return {
                    "ok": True,
                    "session": {
                        "id": "sess-1234",
                        "title": body["title"],
                        "model": body["model"],
                        "branch": "task/add-export-sess1234",
                    },
                }
            if path == "/project-chat/send":
                return {"ok": True}
            raise AssertionError(f"Unexpected call: {method} {path}")

        created = spawn_task.spawn_task("meridian", "Add export", "Build CSV export.", call_fn=fake_call)
        self.assertEqual(created["id"], "sess-1234")
        self.assertEqual(calls[1], (
            "POST",
            "/project-chat/session/create",
            {"project": "meridian", "title": "Add export", "model": "antigravity:gemini-4-neon-medium", "effort": "medium"},
        ))
        self.assertEqual(calls[2], (
            "POST",
            "/project-chat/send",
            {"project": "meridian", "session": "sess-1234", "text": "Build CSV export.", "attachments": []},
        ))

    def test_default_project_model_matches_main_id(self):
        def fake_call(method, path, body=None, timeout=15):
            self.assertEqual(method, "GET")
            self.assertEqual(path, "/project-chat/sessions?project=meridian")
            return {
                "sessions": [
                    {"id": "older", "model": "claude:opus[1m]"},
                    {"id": "main", "model": "antigravity:gemini-4-neon-medium"},
                ]
            }

        self.assertEqual(
            spawn_task.default_project_model("meridian", call_fn=fake_call),
            "antigravity:gemini-4-neon-medium",
        )

    def test_project_task_default_precedes_main_chat_model(self):
        def sessions(method, path):
            return {"sessions": [{"id": "main", "model": "claude:opus[1m]", "defaultTaskModel": "codex:gpt"}]}

        self.assertEqual(spawn_task.default_project_model("sample", call_fn=sessions), "codex:gpt")

    def test_project_task_effort_stays_with_the_task_model(self):
        def sessions(*args, **kwargs):
            return {"sessions": [{"id": "main", "model": "claude:opus", "effort": "low",
                                  "defaultTaskModel": "codex:gpt", "defaultTaskEffort": "high"}]}

        self.assertEqual(spawn_task.default_project_choice("sample", call_fn=sessions),
                         {"model": "codex:gpt", "effort": "high"})

    def test_spawn_task_honors_explicit_model_override(self):
        calls = []

        def fake_call(method, path, body=None, timeout=15):
            calls.append((method, path, body))
            if path == "/project-chat/session/create":
                return {"ok": True, "session": {"id": "sess-5678", "title": body["title"], "model": body["model"], "branch": "task/fix-5678"}}
            if path == "/project-chat/send":
                return {"ok": True}
            raise AssertionError(f"Unexpected call: {method} {path}")

        created = spawn_task.spawn_task("meridian", "Fix bug", "Fix it.", model="claude:opus[1m]", call_fn=fake_call)
        self.assertEqual(created["model"], "claude:opus[1m]")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][2]["model"], "claude:opus[1m]")

    def test_draft_passes_all_prerequisites_without_starting(self):
        calls = []

        def create(method, path, body, timeout):
            calls.append((path, body))
            return {"session": {"id": "draft-final"}}

        spawn_task.spawn_task("alpha", "Verify", "Check both.", model="codex:gpt", draft=True,
                              after=["first", "second"], condition="Confirm rollout", call_fn=create)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], "/project-chat/session/create")
        self.assertEqual(calls[0][1]["after"], ["first", "second"])
        self.assertEqual(calls[0][1]["condition"], "Confirm rollout")
        with self.assertRaises(SystemExit):
            spawn_task.spawn_task("alpha", "Verify", "Check both.", after=["first"], call_fn=create)

    def test_hold_goes_with_a_draft_and_only_when_asked_for(self):
        bodies = []

        def create(method, path, body, timeout):
            bodies.append(body)
            return {"session": {"id": "draft-release"}}

        spawn_task.spawn_task("alpha", "Ship it", "Publish.", model="codex:gpt", draft=True, after=["first"], hold=True, call_fn=create)
        spawn_task.spawn_task("alpha", "Next", "Go on.", model="codex:gpt", draft=True, after=["first"], call_fn=create)
        self.assertIs(bodies[0]["hold"], True)
        self.assertNotIn("hold", bodies[1])
        with self.assertRaises(SystemExit):
            spawn_task.spawn_task("alpha", "Ship it", "Publish.", model="codex:gpt", hold=True, call_fn=create)
        self.assertEqual(len(bodies), 2)

    def test_hold_is_read_from_the_command_line(self):
        with patch.object(spawn_task, "resolve_project_key", return_value="alpha"), \
                patch.object(spawn_task, "spawn_task", return_value={"id": "draft-release"}) as spawn, \
                contextlib.redirect_stdout(io.StringIO()):
            spawn_task.main(["--title", "Ship it", "--prompt", "Publish.", "--draft", "--after", "first", "--hold"])
        self.assertIs(spawn.call_args.kwargs["hold"], True)

    def test_spawn_task_draft_creates_without_sending(self):
        calls = []

        def fake_call(method, path, body=None, timeout=15):
            calls.append((method, path, body))
            if path.startswith("/project-chat/sessions?"):
                return {"sessions": [{"id": "main", "model": "claude:opus[1m]"}]}
            if path == "/project-chat/session/create":
                return {
                    "ok": True,
                    "session": {
                        "id": "draft-abcd1234",
                        "title": body["title"],
                        "model": body["model"],
                        "draft": True,
                        "draftPrompt": body["prompt"],
                        "branch": None,
                        "folder": None,
                    },
                }
            raise AssertionError(f"Unexpected call: {method} {path}")

        created = spawn_task.spawn_task(
            "meridian",
            "Follow-up step",
            "Do the follow-up work.",
            draft=True,
            call_fn=fake_call,
        )
        self.assertEqual(created["id"], "draft-abcd1234")
        self.assertTrue(created["draft"])
        self.assertEqual(len(calls), 2)
        self.assertEqual(
            calls[1],
            (
                "POST",
                "/project-chat/session/create",
                {
                    "project": "meridian",
                    "title": "Follow-up step",
                    "model": "claude:opus[1m]",
                    "draft": True,
                    "prompt": "Do the follow-up work.",
                },
            ),
        )


class ConfirmationOutputTest(unittest.TestCase):
    """The confirmation must print on a console whose code page cannot encode the title."""

    def confirmation(self, argv, session):
        raw = io.BytesIO()
        narrow = io.TextIOWrapper(raw, encoding="cp1252", newline="")
        with patch.object(sys, "stdout", narrow),              patch("spawn_task.resolve_project_key", return_value="example"),              patch("spawn_task.spawn_task", return_value=session) as created:
            spawn_task.main(argv)
            narrow.flush()
        created.assert_called_once()
        return raw.getvalue().decode("utf-8")

    def test_live_confirmation_prints_a_title_outside_the_console_code_page(self):
        text = self.confirmation(
            ["--title", "Review → Merge", "--prompt", "Do the work."],
            {"id": "abcd1234", "title": "Review → Merge", "model": "provider:model", "branch": "task/review-merge"},
        )
        self.assertIn('Created task "Review → Merge" (session abcd1234', text)

    def test_draft_confirmation_prints_a_title_outside_the_console_code_page(self):
        text = self.confirmation(
            ["--title", "Review → Merge", "--prompt", "Do the work.", "--draft"],
            {"id": "draft-abcd1234", "title": "Review → Merge", "model": "provider:model"},
        )
        self.assertIn('Created draft task "Review → Merge" (session draft-abcd1234', text)

    def test_spawn_grouped_plan_sends_plan_steps_and_starts_without_separate_send(self):
        calls = []

        def fake_call(method, path, body=None, timeout=15):
            calls.append((method, path, body))
            if path == "/project-chat/session/create":
                return {
                    "ok": True,
                    "session": {
                        "id": "plan-1234",
                        "title": body["title"],
                        "model": body["model"],
                        "branch": "task/grouped-plan-1234",
                    },
                }
            raise AssertionError(f"Unexpected call: {method} {path}")

        steps = [
            {"title": "Step 1", "prompt": "Build schema"},
            {"title": "Step 2", "prompt": "Build UI"},
        ]
        created = spawn_task.spawn_task(
            "meridian", "Grouped plan", model="claude:sonnet", plan_steps=steps, call_fn=fake_call,
        )
        self.assertEqual(created["id"], "plan-1234")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], "/project-chat/session/create")
        self.assertEqual(calls[0][2]["planSteps"], steps)
        self.assertTrue(calls[0][2]["start"])

    def test_read_steps_file_validates_shape_and_bounds(self):
        with patch.object(sys, "stdin", io.StringIO('[{"title": "A", "prompt": "Do A"}, {"title": "B", "prompt": "Do B"}]')):
            parsed = spawn_task.read_steps_file("-")
        self.assertEqual(len(parsed), 2)
        with patch.object(sys, "stdin", io.StringIO('[{"id": "1a", "title": "A", "prompt": "Do A", "dependsOn": []}, {"id": "2", "title": "B", "prompt": "Do B", "dependsOn": ["1a"]}]')):
            parallel = spawn_task.read_steps_file("-")
        self.assertEqual(parallel[0]["id"], "1a")
        self.assertEqual(parallel[0]["dependsOn"], [])
        self.assertEqual(parallel[1]["dependsOn"], ["1a"])
        with patch.object(sys, "stdin", io.StringIO('[{"title": "Only one", "prompt": "Do A"}]')):
            with self.assertRaises(SystemExit):
                spawn_task.read_steps_file("-")


if __name__ == "__main__":
    unittest.main()
