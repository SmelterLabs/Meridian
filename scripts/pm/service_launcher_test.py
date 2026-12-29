"""The service launcher finds Node by itself, wherever it is installed.

Runs the real run-service-hidden.vbs from a throwaway copy of the repository layout, with a
stand-in Bridge that writes down which node.exe ran it. Nothing here touches the real services:
the copy has its own folder, its own log folder and no ports.

The second half covers the restart a Bridge asks for by exiting with the launcher's restart code:
started again at once, a start that fails afterwards written to the restart log and retried on the
usual wait, and the lock file by which a Bridge can tell its launcher is still running.

Everything here is skipped where Windows Script Host cannot run, as in a sandbox whose restricted
token is refused its settings.
"""
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
LAUNCHER = os.path.join(REPO, "scripts", "run-service-hidden.vbs")
CSCRIPT = shutil.which("cscript")
NODE = shutil.which("node")
# Windows PowerShell first: it is what the Bridge runs the restart script with.
POWERSHELL = shutil.which("powershell") or shutil.which("pwsh")
SYSTEM32 = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32")

STAND_IN_BRIDGE = "require('node:fs').writeFileSync(process.env.MERIDIAN_TEST_MARKER, process.execPath);\n"


def script_host_blocked():
    """What went wrong when cscript ran a one-line script, or None when it printed what it should.

    Always cscript, never wscript: a script host that is refused its settings reports it on the
    console from cscript, but in a dialog on the desktop from wscript, even with //B.
    apps/bridge/src/tests/script-host.ts asks the same question for the Bridge's tests.
    """
    with tempfile.TemporaryDirectory(prefix="meridian-script-host-", ignore_cleanup_errors=True) as folder:
        script = os.path.join(folder, "probe.vbs")
        with open(script, "w", encoding="ascii") as handle:
            handle.write('WScript.StdOut.Write "script-host-" & (6 * 7)\n')
        try:
            proc = subprocess.run([CSCRIPT, "//Nologo", script], stdin=subprocess.DEVNULL,
                                  capture_output=True, text=True, errors="replace", timeout=15)
        except (OSError, subprocess.TimeoutExpired) as error:
            return str(error)
    said = (proc.stdout + proc.stderr).strip()
    if proc.returncode == 0 and said == "script-host-42":
        return None
    return f"exit {proc.returncode}, {said or 'no output'}"


def why_skipped():
    """Why the launcher cannot run here, or None. Only the environment is judged, never the launcher."""
    if not (os.name == "nt" and CSCRIPT and NODE):
        return "needs Windows Script Host and Node.js"
    blocked = script_host_blocked()
    return blocked and f"Windows Script Host is blocked in this environment (cscript: {blocked})"


# Asked once, as this file is loaded.
WHY_SKIPPED = why_skipped()
needs_script_host = unittest.skipIf(WHY_SKIPPED, WHY_SKIPPED or "")


def remove_folder(path, seconds=10):
    """Delete a test's folder; a process that was just stopped can hold a file in it a moment longer."""
    deadline = time.time() + seconds
    shutil.rmtree(path, ignore_errors=True)
    while os.path.exists(path) and time.time() < deadline:
        time.sleep(0.1)
        shutil.rmtree(path, ignore_errors=True)


def same_file(a, b):
    return os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))


@needs_script_host
class LauncherFindsNodeTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="meridian-launcher-")
        self.addCleanup(remove_folder, self.root)
        os.makedirs(os.path.join(self.root, "scripts"))
        os.makedirs(os.path.join(self.root, "apps", "bridge", "dist"))
        os.makedirs(os.path.join(self.root, "local"))
        shutil.copy(LAUNCHER, os.path.join(self.root, "scripts"))
        with open(os.path.join(self.root, "apps", "bridge", "dist", "index.js"), "w", encoding="utf-8") as handle:
            handle.write(STAND_IN_BRIDGE)
        self.marker = os.path.join(self.root, "ran-with.txt")
        self.log = os.path.join(self.root, "local", "com.smelterlabs.meridian", "bridge.log")

    def launch(self, path, *extra):
        """Start the launcher with this PATH; it never exits by itself."""
        env = dict(os.environ)
        env.update({
            "PATH": path,
            "LOCALAPPDATA": os.path.join(self.root, "local"),
            "MERIDIAN_TEST_MARKER": self.marker,
        })
        proc = subprocess.Popen(
            [CSCRIPT, "//B", "//Nologo", os.path.join(self.root, "scripts", "run-service-hidden.vbs"), "bridge", *extra],
            env=env, cwd=self.root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(proc.wait, 10)
        self.addCleanup(proc.kill)
        return proc

    def wait_for(self, path, seconds=30):
        deadline = time.time() + seconds
        while time.time() < deadline:
            if os.path.exists(path) and os.path.getsize(path):
                with open(path, encoding="utf-8", errors="replace") as handle:
                    return handle.read()
            time.sleep(0.2)
        self.fail(f"{path} was not written within {seconds} s")

    def test_node_is_found_on_path(self):
        self.launch(os.pathsep.join([os.path.dirname(NODE), SYSTEM32]))
        self.assertTrue(same_file(self.wait_for(self.marker), NODE))

    def test_a_node_named_on_the_command_line_wins_over_path(self):
        # PATH has no Node at all: only the named one can have run the Bridge.
        self.launch(SYSTEM32, NODE)
        self.assertTrue(same_file(self.wait_for(self.marker), NODE))

    def test_a_named_node_that_is_gone_falls_back_to_path(self):
        self.launch(os.pathsep.join([os.path.dirname(NODE), SYSTEM32]), os.path.join(self.root, "gone", "node.exe"))
        self.assertTrue(same_file(self.wait_for(self.marker), NODE))

    def test_no_node_anywhere_is_logged_and_nothing_is_run(self):
        self.launch(SYSTEM32)
        self.assertIn("node.exe) was not found on PATH", self.wait_for(self.log))
        self.assertFalse(os.path.exists(self.marker))

    def test_a_build_stopped_while_being_put_in_place_is_put_back_before_the_start(self):
        # scripts/staged-build.mjs renames dist to dist.previous, then the new build to dist. Stopped
        # between the two there is no dist, and the launcher starts the build that was there.
        bridge = os.path.join(self.root, "apps", "bridge")
        os.rename(os.path.join(bridge, "dist"), os.path.join(bridge, "dist.previous"))
        self.launch(os.pathsep.join([os.path.dirname(NODE), SYSTEM32]))
        self.assertTrue(same_file(self.wait_for(self.marker), NODE))
        self.assertTrue(os.path.isfile(os.path.join(bridge, "dist", "index.js")))
        self.assertFalse(os.path.exists(os.path.join(bridge, "dist.previous")))
        self.assertIn("the build before it was put back", self.wait_for(self.log))

    def test_a_previous_build_is_never_put_over_a_dist_that_exists(self):
        bridge = os.path.join(self.root, "apps", "bridge")
        os.makedirs(os.path.join(bridge, "dist.previous"))
        with open(os.path.join(bridge, "dist.previous", "index.js"), "w", encoding="utf-8") as handle:
            handle.write("throw new Error('the replaced build ran');\n")
        self.launch(os.pathsep.join([os.path.dirname(NODE), SYSTEM32]))
        self.assertTrue(same_file(self.wait_for(self.marker), NODE))
        self.assertTrue(os.path.isfile(os.path.join(bridge, "dist.previous", "index.js")))

    @unittest.skipUnless(POWERSHELL, "needs pwsh or powershell")
    def test_a_direct_start_runs_the_bridge_and_is_found_and_stopped_again(self):
        """The no-scheduled-task path for real: start the launcher, find it by command line, stop it."""
        os.makedirs(os.path.join(self.root, "scripts", "pm"))
        shutil.copy(os.path.join(HERE, "service-readiness.ps1"), os.path.join(self.root, "scripts", "pm"))
        driver = os.path.join(self.root, "drive.ps1")
        with open(driver, "w", encoding="utf-8-sig") as handle:
            handle.write("\n".join([
                "param([string]$Node, [string]$Marker)",
                "$ErrorActionPreference = 'Stop'",
                ". (Join-Path $PSScriptRoot 'scripts\\pm\\service-readiness.ps1')",
                "try {",
                "  Start-MeridianServiceLauncher -Service bridge -HasTask $false -Node $Node",
                "  $deadline = (Get-Date).AddSeconds(30)",
                "  while (-not (Test-Path $Marker) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }",
                "  'ran=' + (Test-Path $Marker)",
                "  'found=' + @(Get-MeridianDirectLauncherPids -Service bridge).Count",
                "  'other=' + @(Get-MeridianDirectLauncherPids -Service runtime).Count",
                "} finally {",
                "  Stop-MeridianServiceLauncher -Service bridge -HasTask $false",
                "}",
                "Start-Sleep -Milliseconds 500",
                "'left=' + @(Get-MeridianDirectLauncherPids -Service bridge).Count",
            ]))
        env = dict(os.environ)
        env.update({"LOCALAPPDATA": os.path.join(self.root, "local"), "MERIDIAN_TEST_MARKER": self.marker})
        proc = subprocess.run(
            [POWERSHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", driver,
             "-Node", NODE, "-Marker", self.marker],
            capture_output=True, text=True, timeout=120, env=env, cwd=self.root)
        out = proc.stdout + proc.stderr
        self.assertEqual(proc.returncode, 0, out)
        self.assertEqual([line for line in proc.stdout.split() if "=" in line],
                         ["ran=True", "found=1", "other=0", "left=0"], out)
        with open(self.marker, encoding="utf-8") as handle:
            self.assertTrue(same_file(handle.read(), NODE))


# A stand-in Bridge that writes down each start (what the launcher told it, and whether the launcher's
# lock file refuses it write access), then does what its turn in MERIDIAN_TEST_PLAN says.
PLANNED_BRIDGE = r"""
const fs = require('node:fs');
const dir = process.env.MERIDIAN_TEST_DIR;
const runs = dir + '/runs.jsonl';
const n = fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').split('\n').filter(Boolean).length : 0;
const plan = (process.env.MERIDIAN_TEST_PLAN || 'stay').split(',');
const step = plan[Math.min(n, plan.length - 1)];
const lock = process.env.MERIDIAN_LAUNCHER_RESTART || '';
let refused = null;
if (lock) { try { fs.closeSync(fs.openSync(lock, 'r+')); refused = false; } catch (e) { refused = e.code; } }
fs.appendFileSync(runs, JSON.stringify({ pid: process.pid, step, started: Date.now(), lock, refused,
  attempt: process.env.MERIDIAN_RESTART_ATTEMPT === undefined ? null : process.env.MERIDIAN_RESTART_ATTEMPT }) + '\n');
const leave = (code) => { fs.appendFileSync(dir + '/exits.jsonl', JSON.stringify({ at: Date.now(), code }) + '\n'); process.exit(code); };
if (step === 'restart') setTimeout(() => leave(75), 2500);
else if (step === 'quick-restart') leave(75);
else if (step === 'ready-crash') { fs.writeFileSync(process.env.MERIDIAN_RESTART_READY, ''); leave(3); }
else if (step === 'crash') leave(3);
else setInterval(() => {}, 1000);
"""


@needs_script_host
class LauncherRestartTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="meridian-launcher-")
        self.addCleanup(remove_folder, self.root)
        os.makedirs(os.path.join(self.root, "scripts"))
        os.makedirs(os.path.join(self.root, "apps", "bridge", "dist"))
        os.makedirs(os.path.join(self.root, "local"))
        shutil.copy(LAUNCHER, os.path.join(self.root, "scripts"))
        with open(os.path.join(self.root, "apps", "bridge", "dist", "index.js"), "w", encoding="utf-8") as handle:
            handle.write(PLANNED_BRIDGE)
        logs = os.path.join(self.root, "local", "com.smelterlabs.meridian")
        self.log = os.path.join(logs, "bridge.log")
        self.restart_log = os.path.join(logs, "bridge-restart.log")
        self.lock = os.path.join(logs, "bridge-launcher.lock")
        # Registered first, so it runs last: the stand-ins are stopped after their launchers.
        self.addCleanup(self.stop_stand_ins)

    def stop_stand_ins(self):
        for run in self.runs():
            subprocess.run(["taskkill", "/F", "/PID", str(run["pid"])], capture_output=True)

    def read_lines(self, name):
        path = os.path.join(self.root, name)
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as handle:
            return [json.loads(line) for line in handle.read().splitlines() if line.strip()]

    def runs(self):
        return self.read_lines("runs.jsonl")

    def exits(self):
        return self.read_lines("exits.jsonl")

    def text(self, path):
        if not os.path.exists(path):
            return ""
        with open(path, encoding="utf-8", errors="replace") as handle:
            return handle.read()

    def launch(self, plan):
        env = dict(os.environ)
        env.update({
            "PATH": os.pathsep.join([os.path.dirname(NODE), SYSTEM32]),
            "LOCALAPPDATA": os.path.join(self.root, "local"),
            "MERIDIAN_TEST_DIR": self.root,
            "MERIDIAN_TEST_PLAN": plan,
        })
        # A launcher started from a Bridge's own shell must not hand the outer launcher's word on.
        env.pop("MERIDIAN_LAUNCHER_RESTART", None)
        env.pop("MERIDIAN_RESTART_ATTEMPT", None)
        proc = subprocess.Popen(
            [CSCRIPT, "//B", "//Nologo", os.path.join(self.root, "scripts", "run-service-hidden.vbs"), "bridge"],
            env=env, cwd=self.root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(proc.wait, 10)
        self.addCleanup(proc.kill)
        return proc

    def wait_for_runs(self, count, seconds=60):
        deadline = time.time() + seconds
        while time.time() < deadline:
            runs = self.runs()
            if len(runs) >= count:
                return runs
            time.sleep(0.1)
        self.fail(f"only {len(self.runs())} of {count} starts within {seconds} s\n{self.text(self.log)}")

    def test_the_restart_code_starts_the_bridge_again_at_once(self):
        self.launch("restart,stay")
        runs = self.wait_for_runs(2)
        gap = (runs[1]["started"] - self.exits()[0]["at"]) / 1000
        # Any other exit waits 5 s first.
        self.assertLess(gap, 4, self.text(self.log))
        self.assertIn("exited with code 75", self.text(self.log))
        self.assertIn("restart requested; starting it again now", self.text(self.log))
        self.assertEqual([run["attempt"] for run in runs], ["0", "1"])
        self.assertNotIn("failed", self.text(self.restart_log))
        time.sleep(1)
        self.assertEqual(len(self.runs()), 2, "exactly one Bridge was started for the restart")

    def test_crash_after_ready_is_an_ordinary_exit(self):
        self.launch("restart,ready-crash,stay")
        runs = self.wait_for_runs(3)
        self.assertEqual([run["attempt"] for run in runs], ["0", "1", "0"])
        self.assertNotIn("restart failed", self.text(self.restart_log))
        self.assertIn("exited with code 3", self.text(self.log))

    def test_a_new_build_that_cannot_start_is_reported_and_retried_on_the_usual_wait(self):
        self.launch("restart,crash,stay")
        runs = self.wait_for_runs(3)
        exits = self.exits()
        self.assertEqual([item["code"] for item in exits], [75, 3])
        self.assertLess((runs[1]["started"] - exits[0]["at"]) / 1000, 4)
        # The failed start is followed by the launcher's first wait, not by an immediate start.
        self.assertGreaterEqual((runs[2]["started"] - exits[1]["at"]) / 1000, 4.5)
        restart_log = self.text(self.restart_log)
        self.assertRegex(restart_log, r"^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\] Bridge restart failed: the new build exited with code 3 after \d+ s \(start 1\)\. Starting it again in 5 s\.")
        self.assertIn("bridge.log", restart_log)
        self.assertEqual(restart_log.count("Bridge restart failed"), 1)
        # The start that stays up is told it is the second of this restart, so it can report the first.
        self.assertEqual([run["attempt"] for run in runs], ["0", "1", "2"])
        self.assertIn("exited with code 3", self.text(self.log))
        self.assertIn("starting it again in 5 s", self.text(self.log))

    def test_a_bridge_that_asks_again_as_it_starts_waits_like_any_other_exit(self):
        self.launch("quick-restart,stay")
        runs = self.wait_for_runs(2)
        self.assertGreaterEqual((runs[1]["started"] - self.exits()[0]["at"]) / 1000, 4.5)
        self.assertIn("exited with code 75", self.text(self.log))
        self.assertIn("starting it again in 5 s", self.text(self.log))
        self.assertNotIn("restart requested", self.text(self.log))
        self.assertEqual(runs[1]["attempt"], "0")

    def test_the_bridge_can_tell_its_launcher_is_running_and_when_it_is_gone(self):
        launcher = self.launch("stay")
        run = self.wait_for_runs(1)[0]
        self.assertTrue(same_file(run["lock"], self.lock))
        # While the launcher lives nothing else may open its lock file for writing.
        self.assertIn(run["refused"], ("EBUSY", "EPERM", "EACCES"))
        with self.assertRaises(OSError):
            open(self.lock, "r+").close()
        # Ending the launcher alone leaves the Bridge running, and the lock file opens.
        launcher.kill()
        launcher.wait(10)
        deadline = time.time() + 10
        while True:
            try:
                open(self.lock, "r+").close()
                break
            except OSError:
                if time.time() > deadline:
                    raise
                time.sleep(0.1)
        self.assertEqual(len(self.runs()), 1)

    def test_a_second_launcher_does_not_tell_its_bridge_it_restarts_on_exit(self):
        self.launch("stay")
        first = self.wait_for_runs(1)[0]
        self.launch("stay")
        second = self.wait_for_runs(2)[1]
        self.assertTrue(first["lock"])
        self.assertEqual(second["lock"], "")


if __name__ == "__main__":
    unittest.main()
