import unittest
import os
import subprocess
import tempfile
import runpy
import shlex
import sys
import textwrap
from pathlib import Path
from unittest.mock import patch
import dispatch
from dispatch import NOT_CONFIRMED, TEXT, InstructionNotConfirmed, dispatch_one
import note

# Tile screens as GET /tiles/read?render=screen returns them: the runtime's vt100 rendering, one
# string per row. Layout follows the harnesses: transcript, busy line, composer, footer.
RULE = "─" * 60
HISTORY = ["● Done. Committed abc1234.", ""]
FOOTER = "? for shortcuts"
PLACEHOLDER = "> [Pasted Content 1834 chars]"
WRAPPED = ["> " + line for line in textwrap.wrap(TEXT, 70)]


def screen(above=(), status=None, composer=("> ",), footer=FOOTER):
    lines = HISTORY + list(above)
    if status:
        lines += [status, ""]
    return lines + [RULE, *composer, RULE, footer]


def working(n):
    return "✻ Working… (" + str(n) + "s · esc to interrupt)"


IDLE = screen()
PASTED_SCREEN = screen(composer=(PLACEHOLDER,))
UNSENT_SCREEN = screen(composer=WRAPPED)


def running(n):
    """Claude Code style start: the pasted message echoed above the spinner, composer empty."""
    return screen(above=("> [Pasted text #1 +24 lines]",), status=working(n))


def unchanged(n):
    return None


ANSWERS = object()  # Tile(fail=...) default: the screen read answers normally


class Tile:
    """The tile as the rendered screen shows it: base before the submit, pasted once the paste
    lands, then frames(n) for the nth read after the submit (None leaves the screen as it is)."""

    def __init__(self, base=IDLE, pasted=PASTED_SCREEN, frames=running, entered=None,
                 fail=ANSWERS, fail_after_submit=False):
        self.lines, self.pasted, self.frames, self.entered = base, pasted, frames, entered
        self.fail, self.fail_after_submit = fail, fail_after_submit
        self.submitted, self.reads = False, 0

    def __call__(self, method, path, body=None):
        if path == "/pty/send_submit":
            self.submitted = True
            self.lines = self.pasted
        elif path == "/pty/write" and body.get("data") == "\r" and self.entered is not None:
            self.frames, self.reads = self.entered, 0
        elif path.startswith("/tiles/read?"):
            if self.fail is not ANSWERS and (self.submitted or not self.fail_after_submit):
                if isinstance(self.fail, Exception): raise self.fail
                return self.fail
            if self.submitted:
                self.reads += 1
                frame = self.frames(self.reads)
                if frame is not None:
                    self.lines = frame
            return {"id": "sid", "output": "\n".join(self.lines)}
        return {}


class DispatchTest(unittest.TestCase):
    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_slice_is_derived_from_task_heading_and_explicit_flags_override(self, _resolve):
        base = Path(os.environ["LOCALAPPDATA"]) / "hermes/cache/scratch"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="meridian-slice-", dir=base) as folder:
            Path(folder, "AGENT-TASK.md").write_text("# Slice R-G2 — Runtime build identity\n\nOther text", encoding="utf-8")
            calls, row, call = self.fixture()
            dispatch_one("w2", {"id": "sid", "folder": folder}, folder, call_fn=call, sleep=lambda _: None)
            self.assertEqual(calls[1][2]["slice"], {"id": "R-G2", "title": "Runtime build identity"})
            calls, row, call = self.fixture()
            dispatch_one("w2", {"id": "sid", "folder": folder}, folder, slice={"id": "F-S", "title": "Slice strip"}, call_fn=call, sleep=lambda _: None)
            self.assertEqual(calls[1][2]["slice"], {"id": "F-S", "title": "Slice strip"})

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_correction_never_relabels_from_a_stale_task_heading(self, _resolve):
        # A correction keeps the row's existing slice: the seat's AGENT-TASK.md can still
        # carry an older slice's heading (live S-D row was relabelled S-C this way).
        base = Path(os.environ["LOCALAPPDATA"]) / "hermes/cache/scratch"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="meridian-slice-", dir=base) as folder:
            Path(folder, "AGENT-TASK.md").write_text("# Slice S-C — Old slice\n", encoding="utf-8")
            calls, row, call = self.fixture()
            dispatch_one("w8", {"id": "sid", "folder": folder}, folder, call_fn=call, sleep=lambda _: None,
                         correction={"kind": "fixing", "taskId": "task", "executionId": "old", "revision": 1})
            self.assertNotIn("slice", calls[1][2])
            calls, row, call = self.fixture()
            dispatch_one("w8", {"id": "sid", "folder": folder}, folder, call_fn=call, sleep=lambda _: None,
                         correction={"kind": "fixing", "taskId": "task", "executionId": "old", "revision": 1},
                         slice={"id": "S-D", "title": "Usage facts"})
            self.assertEqual(calls[1][2]["slice"], {"id": "S-D", "title": "Usage facts"})

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_begin_writes_the_report_token_outside_argv_and_git(self, _resolve):
        secret = "scoped-report-token"
        base = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir())) / "hermes" / "cache" / "scratch"
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="meridian-token-", dir=base) as folder:
            subprocess.run(["git", "init", "--quiet", folder], check=True, timeout=30)
            calls = []
            row = {"sessionId": "sid", "taskId": "task", "executionId": "new", "revision": 2, "kind": None}
            tile = Tile()
            def call(method, path, body=None):
                calls.append((method, path, body))
                if path == "/worker-activity" and method == "GET":
                    return {"version": 2, "activities": [dict(row)]}
                if path == "/worker-activity" and isinstance(body, dict) and body.get("op") == "begin":
                    row["kind"] = "working"
                    row["revision"] = row["revision"] + 1
                    return {"activity": dict(row), "reportToken": secret}
                return tile(method, path, body)
            dispatch_one("w8", {"id": "sid", "folder": folder}, folder, call_fn=call, sleep=lambda _: None)
            token_path = Path(folder) / ".meridian" / "report-token"
            self.assertEqual(token_path.read_text(encoding="utf-8").strip(), secret)
            exclude = subprocess.run(["git", "-C", folder, "rev-parse", "--git-path", "info/exclude"],
                                     capture_output=True, text=True, timeout=15, cwd=folder, check=True)
            exclude_path = Path(exclude.stdout.strip())
            if not exclude_path.is_absolute():
                exclude_path = Path(folder) / exclude_path
            self.assertIn(".meridian/report-token", exclude_path.read_text(encoding="utf-8").splitlines())
            submit = next(body for _, path, body in calls if path == "/pty/send_submit")
            self.assertNotIn(secret, submit["text"])
            self.assertIn("--token-file", submit["text"])
            self.assertIn("--session", submit["text"])
            self.assertIn(str(token_path).replace("\\", "/"), submit["text"].replace("\\", "/"))

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_v1_preflight_stops_before_begin(self, _resolve):
        calls = []
        def old(method, path, body=None):
            calls.append((method, path, body))
            return {"activities": []}
        with self.assertRaisesRegex(ValueError, "protocol"):
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=old)
        self.assertEqual(calls, [("GET", "/worker-activity", None)])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_busy_preflight_refuses_before_begin_or_terminal_input(self, _resolve):
        for state in ({"kind": "working"}, {"kind": "fixing"},
                      {"kind": "unknown", "submission": {"evidence": "abc1234"}}):
            with self.subTest(state=state):
                calls, row, call = self.fixture()
                row.update(state)
                with self.assertRaisesRegex(ValueError, "--force"):
                    dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call)
                self.assertEqual(calls, [("GET", "/worker-activity", None)])
                dispatch_one("w2", {"id": "sid"}, "C:/Project", force=True, call_fn=call, sleep=lambda _: None)
                self.assertIs(calls[2][2]["force"], True)

    @patch("dispatch.resolve_interpreter", return_value="C:/Python With Spaces/python.exe")
    def test_window_shell_follows_harness_and_explicit_override(self, _resolve):
        for harness, override, bash in (("claude", None, True), ("codex", None, False),
                                         ("claude", "powershell", False), ("codex", "bash", True)):
            with self.subTest(harness=harness, override=override), patch("dispatch.sys.platform", "win32"):
                calls, _, call = self.fixture()
                # This fixture's Bridge mints no report token; force the reporting form under test.
                dispatch_one("w2", {"id": "sid", "harness": harness}, "C:/Project With Spaces",
                             shell=override, call_fn=call, sleep=lambda _: None, report=True)
                submit = next(body for _, path, body in calls if path == "/pty/send_submit")
                ready = next(line for line in submit["text"].splitlines() if line.endswith(("--evidence", "'--evidence'")))
                if bash:
                    self.assertEqual(shlex.split(ready)[0], "C:/Python With Spaces/python.exe")
                    self.assertIn("C:/Project With Spaces", shlex.split(ready))
                else:
                    self.assertTrue(ready.startswith("& "))

    def fixture(self, tile=None):
        # By default the tile goes from an idle screen to a running harness with an empty composer.
        calls = []
        row = {"sessionId": "sid", "taskId": "task", "executionId": "new", "revision": 2, "kind": None}
        tile = tile or Tile()
        def call(method, path, body=None):
            calls.append((method, path, body))
            if path == "/worker-activity":
                if method == "GET": return {"version": 2, "activities": [dict(row)]}
                row["revision"] = row.get("revision", 0) + 1  # the guard advances on every report
                row["kind"] = body.get("kind", "working")
                if body.get("reason"): row["reason"] = body["reason"]
                return {"activity": dict(row)}
            return tile(method, path, body)
        return calls, row, call

    @staticmethod
    def enters(calls):
        return [body for _, path, body in calls if path == "/pty/write" and body.get("data") == "\r"]

    @staticmethod
    def reads_after_submit(calls):
        i = next(i for i, call in enumerate(calls) if call[1] == "/pty/send_submit")
        return [path for _, path, _ in calls[i + 1:] if path.startswith("/tiles/read?")]

    def dispatch(self, tile):
        calls, row, call = self.fixture(tile)
        try:
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call, sleep=lambda _: None)
            confirmed = True
        except InstructionNotConfirmed as exc:
            self.assertEqual(exc.row["executionId"], "new")
            self.assertNotIn("instructions submitted", str(exc))
            confirmed = False
        if confirmed:
            self.assertNotEqual(row["kind"], "unknown")
        else:
            self.assertEqual((row["kind"], row["reason"]), ("unknown", NOT_CONFIRMED))
        return confirmed, calls

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_idle_to_busy_start_is_confirmed_without_an_enter(self, _resolve):
        confirmed, calls = self.dispatch(Tile())
        self.assertTrue(confirmed)
        self.assertEqual(self.enters(calls), [])
        self.assertEqual(self.reads_after_submit(calls), ["/tiles/read?id=sid&render=screen"])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_plain_echo_above_the_busy_line_is_confirmed(self, _resolve):
        # Codex style: the whole instruction echoed in history, status line, empty composer.
        frames = lambda n: screen(above=WRAPPED, status="• Working (" + str(n) + "s • esc to interrupt)",
                                  composer=("› Ask Codex to do anything",), footer="⏎ send   ⌃J newline")
        confirmed, calls = self.dispatch(Tile(pasted=UNSENT_SCREEN, frames=frames))
        self.assertTrue(confirmed)
        self.assertEqual(self.enters(calls), [])

    # Bottom rows of real idle tiles, captured 2026-11-18 from GET /tiles/read?render=screen.
    # None of them is the bordered "? for shortcuts" frame: every dispatch that night was
    # reported "not confirmed" while the workers ran, which also left them holding report
    # commands for a stale revision.
    LIVE_IDLE = {
        "claude": [RULE, "❯", RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"],
        "codex": ["  Worked for 6m 10s • 9:30 PM", "", "", "› Ask Codex to do anything", "",
                  "  GPT-6.1-Sol medium fast · C:\\dev\\Notifier\\w3", "  ← for agents · ? for shortcuts"],
        "grok": ["minimal · /help", ">", "Grok 4.7 (high) · always-approve · 1.8k / 256k (1%) · ctrl+o …"],
        "antigravity": [" ┃ esc to dismiss", RULE, "> Auto mode: edits & safe commands auto-approved (shift+ta...",
                        RULE, "agy 0% of 1,048,576"],
        "muse": ["── Voice input (Alt+V to start) " + "─" * 30, "❯", RULE, "  muse-wonder-1.0 · high · C:\\dev\\Notifier\\w5 · YOLO"],
    }

    @staticmethod
    def echoed():
        """The submitted message as a transcript shows it: wrapped, including the unique suffix."""
        return ["> " + line for line in textwrap.wrap(TEXT + " execution new revision 2", 58)]

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_echo_above_an_empty_composer_confirms_on_every_live_layout(self, _resolve):
        for harness, idle in self.LIVE_IDLE.items():
            with self.subTest(harness=harness):
                self.assertIsNone(dispatch.composer_frame(HISTORY + idle))  # the old rule's blind spot
                after = lambda n, idle=idle: HISTORY + self.echoed() + ["", "spinner " + str(n), ""] + idle
                unsent = HISTORY + idle[:-1] + self.echoed()
                confirmed, calls = self.dispatch(Tile(base=HISTORY + idle, pasted=unsent, frames=after))
                self.assertTrue(confirmed)
                self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_live_layout_without_an_echo_stays_unknown_and_gets_no_enter(self, _resolve):
        echoed = self.echoed()
        for harness, idle in self.LIVE_IDLE.items():
            at = next(i for i, line in enumerate(idle) if dispatch.PROMPT.match(line.strip()))
            typed = HISTORY + idle[:at] + echoed + idle[at + 1:]          # still sitting in the input
            placeholder = HISTORY + idle[:at] + [PLACEHOLDER] + idle[at + 1:]
            hidden = HISTORY + echoed + ["✻ Prestidigitating… (5s · ↓ 1k tokens)"]  # composer not drawn
            dialog = HISTORY + echoed + idle[:at] + ["> 1. Yes, allow"] + idle[at + 1:]
            churn = lambda n, idle=idle: HISTORY + ["spinner " + str(n), ""] + idle  # nothing echoed
            for name, frames in (("typed", lambda n, f=typed: f), ("placeholder", lambda n, f=placeholder: f),
                                 ("hidden", lambda n, f=hidden: f), ("dialog", lambda n, f=dialog: f), ("churn", churn)):
                with self.subTest(harness=harness, case=name):
                    confirmed, calls = self.dispatch(Tile(base=HISTORY + idle, pasted=typed, frames=frames))
                    self.assertFalse(confirmed)
                    self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_text_already_on_the_baseline_screen_is_not_a_fresh_echo(self, _resolve):
        # A re-dispatch: the same instruction is still in the transcript from the last attempt.
        idle = self.LIVE_IDLE["grok"]
        stale = HISTORY + self.echoed() + idle
        confirmed, calls = self.dispatch(Tile(base=stale, pasted=stale, frames=lambda n: stale))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_placeholder_left_in_composer_gets_one_enter_then_confirms(self, _resolve):
        confirmed, calls = self.dispatch(Tile(frames=unchanged, entered=running))
        self.assertTrue(confirmed)
        self.assertEqual(self.enters(calls), [{"id": "sid", "data": "\r", "viewer": "pm-automation"}])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_text_still_unsent_after_retry_reports_unknown(self, _resolve):
        confirmed, calls = self.dispatch(Tile(pasted=UNSENT_SCREEN, frames=unchanged))
        self.assertFalse(confirmed)
        self.assertEqual(len(self.enters(calls)), 1)

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_screen_read_failure_never_claims_success(self, _resolve):
        for failure in (OSError("offline"), {"error": "no such tile"}, None, {"id": "sid", "output": 5}):
            for after_submit in (False, True):
                with self.subTest(failure=failure, after_submit=after_submit):
                    confirmed, calls = self.dispatch(Tile(fail=failure, fail_after_submit=after_submit))
                    self.assertFalse(confirmed)
                    self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_partial_repaint_of_an_old_busy_line_is_not_a_start(self, _resolve):
        # Old "Working 41" on screen; the paste lands; a cursor-addressed repaint rewrites only the
        # busy line ("Working 42") and leaves the composer untouched.
        old = lambda n, composer=("> ",): screen(status=working(41 + n), composer=composer)
        tile = Tile(base=old(0), pasted=old(0, (PLACEHOLDER,)), frames=lambda n: old(n, (PLACEHOLDER,)))
        confirmed, calls = self.dispatch(tile)
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])
        self.assertEqual(self.reads_after_submit(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_busy_line_drawn_above_an_untouched_placeholder_is_not_a_start(self, _resolve):
        frames = lambda n: screen(status=working(n), composer=(PLACEHOLDER,))
        confirmed, calls = self.dispatch(Tile(frames=frames))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_fresh_busy_line_followed_by_unsent_plain_instruction_is_not_a_start(self, _resolve):
        frames = lambda n: screen(status=working(n), composer=WRAPPED)
        confirmed, calls = self.dispatch(Tile(pasted=UNSENT_SCREEN, frames=frames))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_prior_busy_screen_is_ambiguous_without_polling_or_enter(self, _resolve):
        # A turn still running (or a note queued behind one) cannot attribute a start to this text.
        busy = lambda n: screen(above=("> earlier note",), status=working(9 + n))
        confirmed, calls = self.dispatch(Tile(base=busy(0), pasted=busy(0), frames=busy))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])
        self.assertEqual(self.reads_after_submit(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_ansi_only_output_on_an_idle_prompt_is_not_a_start(self, _resolve):
        # Cursor and colour changes do not change the rendered screen; the paste never showed.
        confirmed, calls = self.dispatch(Tile(pasted=IDLE, frames=unchanged))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_unrelated_footer_churn_is_not_a_start(self, _resolve):
        for composer in (("> ",), (PLACEHOLDER,)):
            with self.subTest(composer=composer):
                churn = lambda n: screen(composer=composer, footer="ctx " + str(90 - n) + "% · 12:00:0" + str(n))
                confirmed, calls = self.dispatch(Tile(pasted=screen(composer=composer), frames=churn))
                self.assertFalse(confirmed)
                self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_dialog_and_transcript_busy_quotes_cannot_confirm_or_press_enter(self, _resolve):
        frames = [
            screen(above=("Select a model", "1. Current model", "2. Another model"),
                   status="Esc to cancel", composer=("Enter to select",)),
            screen(above=("The documentation says: press esc to interrupt the process.",)),
            screen(above=(working(1), "That was an example quoted in the transcript.")),
            screen(status=working(1), composer=("> Choose a model",)),
        ]
        for frame in frames:
            with self.subTest(frame=frame):
                confirmed, calls = self.dispatch(Tile(frames=lambda n: frame))
                self.assertFalse(confirmed)
                self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_unfamiliar_unbordered_screen_stays_unknown(self, _resolve):
        frame = [working(1), ">", "? for shortcuts"]
        confirmed, calls = self.dispatch(Tile(frames=lambda n: frame))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_unrecognized_baseline_cannot_confirm_a_later_busy_screen(self, _resolve):
        confirmed, calls = self.dispatch(Tile(base=["Select a model", "Enter to select"]))
        self.assertFalse(confirmed)
        self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_prompt_after_border_blocks_confirmation_and_retry(self, _resolve):
        for frame in (running(1), PASTED_SCREEN):
            decorated = frame + ["Select a model", "1. Current", "Enter to select / Esc to go back"]
            confirmed, calls = self.dispatch(Tile(pasted=decorated, frames=unchanged))
            self.assertFalse(confirmed)
            self.assertEqual(self.enters(calls), [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_confirmation_window_is_bounded(self, _resolve):
        # A composer that never settles gets no Enter and ends as unknown instead of polling forever.
        frames = lambda n: screen(composer=WRAPPED[:-1] + [WRAPPED[-1] + " " + str(n)])
        confirmed, calls = self.dispatch(Tile(pasted=UNSENT_SCREEN, frames=frames))
        self.assertFalse(confirmed)
        self.assertEqual(len(self.reads_after_submit(calls)), dispatch.CONFIRM_POLLS)
        self.assertEqual(self.enters(calls), [])

    def test_main_never_prints_submitted_without_confirmation(self):
        failure = InstructionNotConfirmed({"taskId": "task", "executionId": "new"})
        with (
            patch("dispatch.sessions", return_value=[{"id": "sid"}]),
            patch("dispatch.matching_sessions", return_value=[{"id": "sid"}]),
            patch("dispatch.dispatch_one", side_effect=failure),
            patch("builtins.print") as output,
        ):
            dispatch.main(["--project", "C:/Project", "w2"])
        printed = " ".join(str(arg) for call in output.call_args_list for arg in call.args)
        self.assertNotIn("instructions submitted", printed)
        self.assertIn("NOT confirmed", printed)

    def test_main_prints_recovery_commands_with_the_current_revision(self):
        failure = InstructionNotConfirmed(
            {"taskId": "task", "executionId": "new", "revision": 75},
            "Row revision is now 75; ready: '...report' 'ready' ... '--revision' '75' '--evidence'")
        with (
            patch("dispatch.sessions", return_value=[{"id": "sid"}]),
            patch("dispatch.matching_sessions", return_value=[{"id": "sid"}]),
            patch("dispatch.dispatch_one", side_effect=failure),
            patch("builtins.print") as output,
        ):
            dispatch.main(["--project", "C:/Project", "w2"])
        printed = " ".join(str(arg) for call in output.call_args_list for arg in call.args)
        self.assertNotIn("instructions submitted", printed)
        self.assertIn("NOT confirmed", printed)
        self.assertIn("revision", printed)
        self.assertIn("'--revision' '75'", printed)

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_unconfirmed_row_carries_current_revision_and_fresh_recovery_commands(self, _resolve):
        calls, row, call = self.fixture(Tile(pasted=UNSENT_SCREEN, frames=unchanged))
        with self.assertRaises(InstructionNotConfirmed) as caught:
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call, sleep=lambda _: None)
        current = caught.exception.row
        self.assertEqual(current["kind"], "unknown")
        self.assertEqual(current["revision"], 4)  # begin advanced 2→3, the unknown report 3→4
        self.assertEqual((current["taskId"], current["executionId"]), ("task", "new"))
        message = str(caught.exception)
        self.assertIn("'--revision' '4'", message)
        self.assertIn("'--execution' 'new'", message)
        self.assertIn("'--task' 'task'", message)
        self.assertIn("'--evidence'", message)
        self.assertIn("'--reason'", message)
        self.assertIn("quoted revision 3", message)  # the stale sent revision is named, not reused
        self.assertNotIn("'--revision' '3'", message)
        self.assertNotIn("instructions submitted", message)

    def test_recovery_placeholders_stay_one_literal_argument_per_shell(self):
        row = {"taskId": "task", "executionId": "new", "revision": 75}
        cmd_recovery = dispatch.recovery_commands("w2", row, "C:/Project", shell="cmd",
                                                  interpreter="C:/Python/python.exe")
        ready = next(line for line in cmd_recovery.splitlines() if "PM recovery, ready:" in line)
        blocked = next(line for line in cmd_recovery.splitlines() if "PM recovery, needs-input:" in line)
        # cmd quotes its whole argument vector; the value token must be one
        # double-quoted literal, not the PowerShell single-quote form.
        self.assertEqual(ready.split('"--evidence"', 1)[1].strip(), '"<candidate SHA and gate summary>"')
        self.assertEqual(blocked.split('"--reason"', 1)[1].strip(), '"<bounded reason>"')
        ps_recovery = dispatch.recovery_commands("w2", row, "C:/Project", shell="powershell",
                                                 interpreter="C:/Python/python.exe")
        self.assertIn("'--evidence' '<candidate SHA and gate summary>'", ps_recovery)
        self.assertIn("'--reason' '<bounded reason>'", ps_recovery)
        if sys.platform != "win32":
            self.skipTest("real cmd argv probe is Windows-only")
        # A real CMD probe: a batch file runs the interpreter with the exact
        # generated token, and argv proves it arrived as ONE literal argument.
        def argv_repr(token):
            with tempfile.TemporaryDirectory(prefix="recovery-cmd-probe-") as tmp:
                probe = Path(tmp) / "probe.cmd"
                probe.write_text('@echo off\r\n"%s" -c "import sys; print(sys.argv[1:])" %s\r\n'
                                 % (sys.executable.replace("\\", "/"), token), encoding="ascii")
                done = subprocess.run([str(probe)], capture_output=True, text=True,
                                      timeout=30, cwd=tmp)
                return done.stdout.strip()
        self.assertEqual(argv_repr(ready.split('"--evidence"', 1)[1].strip()),
                         "['<candidate SHA and gate summary>']")
        self.assertEqual(argv_repr(blocked.split('"--reason"', 1)[1].strip()),
                         "['<bounded reason>']")
        # The probe can tell the old bug apart: PowerShell-style quotes under
        # cmd split the evidence (or trip the unquoted angle brackets), never
        # producing one clean argument.
        self.assertNotEqual(argv_repr("'<candidate SHA and gate summary>'"),
                            "['<candidate SHA and gate summary>']")

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_unknown_transition_fails_when_execution_changed(self, _resolve):
        calls, row, call = self.fixture(Tile(pasted=UNSENT_SCREEN, frames=unchanged))
        def swapped(method, path, body=None):
            result = call(method, path, body)
            if path == "/worker-activity" and method == "POST" and body.get("kind") == "unknown":
                return {"activity": {**result["activity"], "executionId": "someone-elses"}}
            return result
        with self.assertRaisesRegex(ValueError, "mismatched identity"):
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=swapped, sleep=lambda _: None)

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_unknown_transition_fails_when_report_did_not_take(self, _resolve):
        calls, row, call = self.fixture(Tile(pasted=UNSENT_SCREEN, frames=unchanged))
        def swapped(method, path, body=None):
            result = call(method, path, body)
            if path == "/worker-activity" and method == "POST" and body.get("kind") == "unknown":
                return {"activity": {**result["activity"], "kind": "working"}}
            return result
        with self.assertRaisesRegex(ValueError, "readback differs|did not take effect"):
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=swapped, sleep=lambda _: None)

    @patch("dispatch.resolve_interpreter", return_value="C:/Python With Spaces/python.exe")
    def test_fixing_precedes_submit_with_a_new_execution_command(self, _resolve):
        calls, row, call = self.fixture()
        dispatch_one("w2", {"id": "sid"}, "C:/Project With Spaces", correction={"kind": "fixing", "taskId": "task", "executionId": "old", "revision": 1}, call_fn=call, sleep=lambda _: None, report=True)
        self.assertEqual(calls[0][:2], ("GET", "/worker-activity"))
        self.assertEqual(calls[1][2]["kind"], "fixing")
        self.assertEqual(calls[2][:2], ("GET", "/worker-activity"))
        submit = next(body for _, path, body in calls if path == "/pty/send_submit")
        self.assertIn("'--execution' 'new'", submit["text"])
        self.assertIn("LAST action", submit["text"])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_dispatch_terminal_writes_use_pm_automation_identity(self, _resolve):
        calls, row, call = self.fixture()
        dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call, sleep=lambda _: None)
        deliveries = [
            (path, body.get("viewer"))
            for _, path, body in calls
            if path in ("/pty/write", "/pty/send_submit", "/pty/resize")
        ]
        self.assertEqual(deliveries, [
            ("/pty/send_submit", "pm-automation"),
        ])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_dispatch_keeps_escape_when_composer_contains_draft(self, _resolve):
        calls, _, call = self.fixture(Tile(base=screen(composer=("> existing draft",)),
                                           frames=lambda _: screen(above=("> " + TEXT,))))
        dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call, sleep=lambda _: None)
        writes = [(path, body.get("data")) for _, path, body in calls if path.startswith("/pty/")]
        self.assertEqual(writes, [("/pty/write", "\x1b"), ("/pty/send_submit", None)])

    def test_keys_script_stamps_pm_automation_identity(self):
        with (
            patch.object(sys, "argv", ["keys.py", "w2", "x"]),
            patch("_bridge.parse_project", return_value=("C:/Project", ["w2", "x"])),
            patch("_bridge.sessions", return_value=[{"id": "sid"}]),
            patch("activity.matching_sessions", return_value=[{"id": "sid"}]),
            patch("_bridge.call") as call_fn,
        ):
            runpy.run_path(str(Path(__file__).with_name("keys.py")), run_name="__main__")
        call_fn.assert_called_once_with(
            "POST", "/pty/write", {"id": "sid", "data": "x", "viewer": "pm-automation"}
        )

    def run_note(self, tile=None):
        row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 1}
        tile = tile or Tile(pasted=screen(composer=("> instruction",)),
                            frames=lambda n: screen(above=("> instruction",), status=working(n)))
        def call_impl(method, path, body=None):
            if path == "/worker-activity":
                if method == "GET": return {"activities": [dict(row)]}
                row["revision"] += 1
                row["kind"] = body.get("kind", "working")
                if body.get("reason"): row["reason"] = body["reason"]
                return {"activity": dict(row)}
            if path.startswith(("/pty/", "/tiles/")):
                return tile(method, path, body)
            return {"activity": dict(row)}

        with (
            patch("note.parse_project", return_value=("C:/Project", ["instruction", "w2"])),
            patch("note.sessions", return_value=[{"id": "sid"}]),
            patch("note.matching_sessions", return_value=[{"id": "sid"}]),
            patch("note.call", side_effect=call_impl) as call_fn,
            patch("_bridge.token", side_effect=AssertionError("note test must use the fixture Bridge")),
            patch("dispatch.time.sleep"),
            patch("builtins.print") as output,
        ):
            try:
                note.main(["instruction", "w2"])
                outcome = None
            except SystemExit as exc:
                outcome = exc
        printed = " ".join(str(arg) for call in output.call_args_list for arg in call.args)
        return call_fn, printed, outcome

    def test_note_submit_stamps_pm_automation_identity(self):
        call_fn, printed, outcome = self.run_note()
        submit = next(call for call in call_fn.call_args_list if call.args[1] == "/pty/send_submit")
        self.assertEqual(submit.args[2], {
            "id": "sid", "text": "instruction", "viewer": "pm-automation", "activityNote": True
        })
        self.assertFalse(any(call.args[:2] == ("POST", "/worker-activity") for call in call_fn.call_args_list))
        self.assertIsNone(outcome)
        self.assertIn("instructions submitted", printed)

    def test_note_unconfirmed_submit_is_not_reported_as_submitted(self):
        call_fn, printed, outcome = self.run_note(Tile(pasted=screen(composer=("> instruction",)), frames=unchanged))
        enters = [call for call in call_fn.call_args_list
                  if call.args[1] == "/pty/write" and call.args[2].get("data") == "\r"]
        self.assertEqual(len(enters), 1)
        self.assertEqual(enters[0].args[2]["viewer"], "pm-automation")
        self.assertIs(enters[0].args[2]["activityNote"], True)
        self.assertIsNotNone(outcome)
        self.assertNotIn("instructions submitted", printed + str(outcome.code))
        self.assertIn("check the tile", str(outcome.code))
        self.assertFalse(any(call.args[:2] == ("POST", "/worker-activity") for call in call_fn.call_args_list))

    def test_note_establish_and_fixing_unconfirmed_exit_with_fresh_recovery_commands(self):
        for mode, extra in (("establish", []),
                            ("fixing", ["--task", "task", "--execution", "exec", "--revision", "5"])):
            with self.subTest(mode=mode):
                row = {"sessionId": "sid", "taskId": "task", "executionId": "exec", "revision": 74}
                tile = Tile(pasted=screen(composer=("> instruction",)), frames=unchanged)
                def call_impl(method, path, body=None):
                    if path == "/worker-activity":
                        if method == "GET": return {"version": 2, "activities": [dict(row)]}
                        row["revision"] += 1
                        row["kind"] = body.get("kind", "working")
                        if body.get("reason"): row["reason"] = body["reason"]
                        return {"activity": dict(row)}
                    return tile(method, path, body)
                with (
                    patch("note.parse_project", return_value=("C:/Project", ["instruction", "w2"])),
                    patch("note.sessions", return_value=[{"id": "sid"}]),
                    patch("note.matching_sessions", return_value=[{"id": "sid"}]),
                    patch("dispatch.call", side_effect=call_impl),
                    patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe"),
                    patch("dispatch.time.sleep"),
                    patch("builtins.print") as output,
                ):
                    with self.assertRaises(SystemExit) as caught:
                        note.main(["--" + mode, *extra, "instruction", "w2"])
                code = str(caught.exception.code)
                self.assertIn("not confirmed submitted", code)
                self.assertIn("'--revision' '76'", code)  # begin 74→75, unknown report 75→76
                self.assertIn("'--execution' 'exec'", code)
                self.assertIn("'--evidence'", code)
                self.assertIn("'--reason'", code)
                printed = " ".join(str(arg) for call in output.call_args_list for arg in call.args)
                self.assertNotIn("instructions submitted", printed)

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_old_api_or_readback_failure_sends_no_instruction(self, _resolve):
        calls, row, call = self.fixture()
        row.pop("executionId")
        with self.assertRaises(ValueError):
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call, sleep=lambda _: None)
        self.assertFalse(any(path.startswith("/pty/") for _, path, _ in calls))

    @patch("dispatch.resolve_interpreter", side_effect=ValueError("missing interpreter"))
    def test_missing_interpreter_stops_before_begin(self, _resolve):
        calls, row, call = self.fixture()
        with self.assertRaisesRegex(ValueError, "missing interpreter"):
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=call)
        self.assertEqual(calls, [])

    @patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe")
    def test_delivery_failure_leaves_unknown_and_raises(self, _resolve):
        calls, row, call = self.fixture()
        def fail(method, path, body=None):
            if path == "/pty/send_submit": raise OSError("offline")
            return call(method, path, body)
        with self.assertRaises(OSError):
            dispatch_one("w2", {"id": "sid"}, "C:/Project", call_fn=fail, sleep=lambda _: None)
        self.assertEqual(row["kind"], "unknown")


class KickoffFormTest(unittest.TestCase):
    """Decision S6-K: the kickoff carries reporting commands only when the Bridge would accept them."""

    def setUp(self):
        base = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir())) / "hermes" / "cache" / "scratch"
        base.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="meridian-kickoff-", dir=base)
        self.folder = self.temp.name
        self.addCleanup(self.temp.cleanup)

    def bridge(self, token="scoped-report-token", move_on_get=None):
        """A Bridge that matches these scripts (it mints a report token at begin). move_on_get=n
        bumps the row's revision on the nth snapshot read, as a PM note in between would."""
        calls, gets = [], [0]
        row = {"sessionId": "sid", "taskId": "task", "executionId": "new", "revision": 2, "kind": None}
        tile = Tile()
        def call(method, path, body=None):
            calls.append((method, path, body))
            if path == "/worker-activity" and method == "GET":
                gets[0] += 1
                if gets[0] == move_on_get:
                    row["revision"] += 1
                return {"version": 2, "activities": [dict(row)]}
            if path == "/worker-activity":
                row["revision"] += 1
                row["kind"] = body.get("kind", "working")
                answer = {"activity": dict(row)}
                if body.get("op") == "begin" and token:
                    answer["reportToken"] = token
                return answer
            return tile(method, path, body)
        return calls, row, call

    @staticmethod
    def kickoff(calls):
        return next(body for _, path, body in calls if path == "/pty/send_submit")["text"]

    def run_dispatch(self, call, **options):
        form = {}
        with patch("dispatch.resolve_interpreter", return_value="C:/Python/python.exe"):
            dispatch_one("w2", {"id": "sid", "folder": self.folder}, "C:/Project", shell="powershell",
                         call_fn=call, sleep=lambda _: None, form=form, **options)
        return form

    def test_matching_bridge_kickoff_is_byte_for_byte_the_reporting_form(self):
        calls, row, call = self.bridge()
        form = self.run_dispatch(call)
        token_file = str(Path(self.folder) / ".meridian" / "report-token")
        expected = TEXT + dispatch.kickoff_suffix(
            "w2", "task", "C:/Project", execution_id="new", shell="powershell", interpreter="C:/Python/python.exe",
            revision=row["revision"], token_file=token_file, session_id="sid")
        self.assertEqual(self.kickoff(calls), expected)
        self.assertEqual(self.kickoff(calls).splitlines()[0], TEXT)
        self.assertEqual(form, {"reporting": True, "reason": None})
        self.assertFalse(any(method == "POST" and path == "/worker-activity" and body.get("op") == "report"
                             for method, path, body in calls), "the dry run must not report")

    def test_bridge_without_report_token_gets_the_commit_only_kickoff(self):
        calls, _, call = self.bridge(token=None)
        form = self.run_dispatch(call)
        text = self.kickoff(calls)
        first, rest = text.split("\n", 1)
        self.assertEqual(first, "Kickoff without reporting commands: the running Bridge returned no report token at begin,"
                                " so it is older than these scripts.")
        self.assertTrue(rest.startswith(TEXT))
        self.assertIn("\nWhen you are done, commit, print the candidate SHA and a short summary, and stop."
                      " The PM watches for your commit.\n", text)
        self.assertIn("Task id: task\nExecution id: new", text)
        for command in ("activity.py", "--evidence", "--reason", "report ready"):
            self.assertNotIn(command, text)
        self.assertFalse(form["reporting"])

    def test_no_report_forces_the_commit_only_kickoff_on_a_matching_bridge(self):
        calls, _, call = self.bridge()
        form = self.run_dispatch(call, report=False)
        self.assertTrue(self.kickoff(calls).startswith("Kickoff without reporting commands: the PM asked for none (--no-report)."))
        self.assertNotIn("--evidence", self.kickoff(calls))
        self.assertEqual(form["reason"], "the PM asked for none (--no-report)")

    def test_report_forces_the_commands_even_without_a_token(self):
        calls, _, call = self.bridge(token=None)
        form = self.run_dispatch(call, report=True)
        self.assertIn("'--evidence'", self.kickoff(calls))
        self.assertNotIn("--token-file", self.kickoff(calls))
        self.assertTrue(form["reporting"])

    def test_a_command_that_fails_its_dry_run_is_never_sent(self):
        # Third snapshot read is the dry run (preflight, begin readback, dry run): the revision moved.
        for report in (None, True):
            with self.subTest(report=report):
                calls, _, call = self.bridge(move_on_get=3)
                form = self.run_dispatch(call, report=report)
                text = self.kickoff(calls)
                self.assertTrue(text.startswith("Kickoff without reporting commands: the reporting commands failed their dry run"
                                                " (Current revision is 4, the command quotes 3)."), text.splitlines()[0])
                self.assertNotIn("--evidence", text)
                self.assertFalse(form["reporting"])
                gets = [c for c in calls if c[:2] == ("GET", "/worker-activity")]
                self.assertEqual(len(gets), 3)

    def test_main_flags_choose_the_form_and_print_it(self):
        for argv, expected in (([], None), (["--report"], True), (["--no-report"], False)):
            with self.subTest(argv=argv):
                def fake(seat, session, project, form=None, report="unset", **_):
                    self.assertEqual(report, expected)
                    form.update({"reporting": report is not False, "reason": None if report is not False else "the PM asked for none (--no-report)"})
                    return {"taskId": "task", "executionId": "new"}
                with (
                    patch("dispatch.sessions", return_value=[{"id": "sid"}]),
                    patch("dispatch.matching_sessions", return_value=[{"id": "sid"}]),
                    patch("dispatch.dispatch_one", side_effect=fake),
                    patch("builtins.print") as output,
                ):
                    dispatch.main(["--project", "C:/Project", *argv, "w2"])
                printed = " ".join(str(arg) for call in output.call_args_list for arg in call.args)
                self.assertIn("instructions submitted", printed)
                self.assertEqual("without reporting commands" in printed, expected is False)
        with self.assertRaises(SystemExit):
            dispatch.main(["--report", "--no-report", "w2"])


if __name__ == "__main__": unittest.main()
