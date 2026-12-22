"""The service launcher finds Node by itself, wherever it is installed.

Runs the real run-service-hidden.vbs from a throwaway copy of the repository layout, with a
stand-in Bridge that writes down which node.exe ran it. Nothing here touches the real services:
the copy has its own folder, its own log folder and no ports.
"""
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


def same_file(a, b):
    return os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))


@unittest.skipUnless(os.name == "nt" and CSCRIPT and NODE, "needs Windows Script Host and Node.js")
class LauncherFindsNodeTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="meridian-launcher-")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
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


if __name__ == "__main__":
    unittest.main()
