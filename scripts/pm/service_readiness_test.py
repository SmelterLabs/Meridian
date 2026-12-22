"""Readiness contract for restart-service.ps1 and swap_runtime.ps1, run entirely against mocks.

Every PowerShell run goes through a driver that shadows each OS command the scripts
touch (scheduled tasks, processes, sockets, HTTP, sleeps, file copies) with a
recording function, and refuses to start unless every one of them resolves to that
mock. Nothing here can reach a real scheduled task, port or binary.
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
READINESS = os.path.join(HERE, "service-readiness.ps1")
RESTART = os.path.join(REPO, "scripts", "restart-service.ps1")
SWAP = os.path.join(HERE, "swap_runtime.ps1")
LIVE_EXE = os.path.join(REPO, "apps", "runtime", "target", "release", "meridian-runtime.exe")
INSTALL = os.path.join(REPO, "scripts", "install-services.ps1")
LAUNCHER = os.path.join(REPO, "scripts", "run-service-hidden.vbs")
NODE_EXE = r"C:\Program Files\nodejs\node.exe"
SHELL = shutil.which("pwsh") or shutil.which("powershell")
SCRATCH_ROOT = os.path.join(os.environ.get("LOCALAPPDATA", tempfile.gettempdir()), "hermes", "cache", "scratch")

MOCKED = [
    "Get-NetTCPConnection", "Get-Process", "Invoke-WebRequest", "Invoke-RestMethod",
    "Test-NetConnection", "Stop-ScheduledTask", "Start-ScheduledTask", "Stop-Process",
    "Start-Sleep", "Copy-Item", "Test-Path", "Get-Item", "Get-Date",
    "Get-CimInstance", "Invoke-CimMethod", "New-Item", "Add-Content",
    "Get-ScheduledTask", "Start-Process", "Register-ScheduledTask", "Unregister-ScheduledTask",
    "New-ScheduledTaskAction", "New-ScheduledTaskTrigger", "New-ScheduledTaskSettingsSet",
    "New-ScheduledTaskPrincipal",
]

PRELUDE = r"""
$ErrorActionPreference = 'Stop'
$global:Calls = [System.Collections.Generic.List[string]]::new()
$fresh = (Get-Date).AddHours(1)
$old = (Get-Date).AddHours(-1)
# Fake clock: Get-Date reads it, Start-Sleep and a hanging health check advance it.
$global:Clock = Get-Date
$global:Dead = [System.Collections.Generic.HashSet[int]]::new()
$global:Stuck = @()
$global:HealthHangs = $false
$global:FailRestoreCopy = $false
$global:BridgeParent = $false
$global:CimDenied = $false
$global:RestartStarted = $false
$global:DrainHealthUnavailable = $false
$global:ChatTurns = [System.Collections.Generic.Queue[int]]::new()
$global:RestartBlocking = $null
$global:Tasks = @()
$global:TaskLookupDenied = $false
$global:RegisterDenied = $false
$global:Launchers = @()
$global:MissingPaths = @()
function global:Get-Date { $global:Clock }
function global:Get-NetTCPConnection { [CmdletBinding()] param([string]$State, [int[]]$LocalPort)
  $global:Calls.Add('Get-NetTCPConnection')
  $global:Listeners | Where-Object { -not $LocalPort -or $_.LocalPort -in $LocalPort } }
function global:Get-CimInstance { [CmdletBinding()] param([string]$ClassName, [string]$Filter)
  if ($ClassName -ne 'Win32_Process') { throw "unexpected CIM class: $ClassName" }
  $global:Calls.Add("Get-CimInstance $Filter")
  if ($global:CimDenied) { throw 'Access to a CIM resource was not available to the client.' }
  # Launchers started directly: only the ones still alive are listed.
  if ($Filter -eq "Name = 'wscript.exe'") { return @($global:Launchers | Where-Object { -not $global:Dead.Contains([int]$_.ProcessId) }) }
  if ($global:BridgeParent -and $Filter -eq "ProcessId = $PID") { return @{ ParentProcessId = 223 } }
  if ($global:BridgeParent -and $Filter -eq 'ProcessId = 223') { return @{ ParentProcessId = 222 } }
  return @{ ParentProcessId = 0 } }
function global:Invoke-CimMethod { [CmdletBinding()] param([string]$ClassName, [string]$MethodName, [hashtable]$Arguments)
  $global:Calls.Add("Invoke-CimMethod $ClassName $MethodName $($Arguments.CommandLine)")
  [pscustomobject]@{ ReturnValue = 0; ProcessId = 444 } }
function global:New-Item { [CmdletBinding()] param([string]$ItemType, [string]$Path, [switch]$Force)
  $global:Calls.Add("New-Item $ItemType $Path") }
function global:Add-Content { [CmdletBinding()] param([string]$LiteralPath, [string]$Value, [string]$Encoding)
  $global:Calls.Add("Add-Content $LiteralPath $Value") }
function global:Get-Process { [CmdletBinding()] param([string]$Name, [int]$Id)
  $global:Calls.Add($(if ($Name) { "Get-Process $Name" } else { "Get-Process -Id $Id" }))
  if ($Name) { return @($global:Procs.Values | Where-Object { $_.ProcessName -eq $Name -and -not $global:Dead.Contains([int]$_.Id) }) }
  $p = $global:Procs[$Id]
  if (-not $p -or $global:Dead.Contains($Id)) { Write-Error "no process $Id"; return }
  $p }
function global:Invoke-WebRequest { [CmdletBinding()] param([string]$Uri, [switch]$UseBasicParsing, [int]$TimeoutSec)
  $global:Calls.Add("Invoke-WebRequest $Uri")
  if ($global:HealthHangs) { $global:Clock = $global:Clock.AddSeconds($TimeoutSec); throw "timed out after $TimeoutSec s: $Uri" }
  if (-not $global:RestartStarted -and $Uri -eq 'http://127.0.0.1:8740/health') {
    if ($global:DrainHealthUnavailable) { throw "connection refused: $Uri" }
    if ($global:ChatTurns.Count) {
      $turns = if ($global:ChatTurns.Count -gt 1) { $global:ChatTurns.Dequeue() } else { $global:ChatTurns.Peek() }
      $blocking = if ($null -ne $global:RestartBlocking) { ',"restartBlocking":' + $global:RestartBlocking } else { '' }
      return [pscustomobject]@{ StatusCode = 200; Content = '{"chatTurns":' + $turns + $blocking + '}' }
    }
  }
  if ($global:Health.ContainsKey($Uri)) { return [pscustomobject]@{ StatusCode = 200; Content = $global:Health[$Uri] } }
  throw "connection refused: $Uri" }
function global:Invoke-RestMethod { throw 'unexpected Invoke-RestMethod' }
function global:Test-NetConnection { [CmdletBinding()] param([string]$ComputerName, [int]$Port, [string]$InformationLevel)
  $global:Calls.Add("Test-NetConnection $Port"); [bool]$global:TcpOpen[$Port] }
function global:Stop-ScheduledTask { [CmdletBinding()] param([string]$TaskName) $global:Calls.Add("Stop-ScheduledTask $TaskName") }
# Starting the task brings the scenario's processes (back) to life.
function global:Start-ScheduledTask { [CmdletBinding()] param([string]$TaskName)
  $global:Calls.Add("Start-ScheduledTask $TaskName"); $global:Dead.Clear(); $global:RestartStarted = $true }
function global:Stop-Process { [CmdletBinding()] param([int]$Id, [switch]$Force)
  $global:Calls.Add("Stop-Process $Id"); if ($Id -notin $global:Stuck) { [void]$global:Dead.Add($Id) } }
function global:Start-Sleep { [CmdletBinding()] param([int]$Seconds, [int]$Milliseconds)
  $global:Calls.Add('Start-Sleep'); $global:Clock = $global:Clock.AddSeconds($Seconds).AddMilliseconds($Milliseconds) }
function global:Copy-Item { [CmdletBinding()] param([string]$Path, [string]$Destination, [switch]$Force)
  $global:Calls.Add("Copy-Item $Path -> $Destination")
  if ($global:FailRestoreCopy -and $Path -like '*before-swap*' -and $Destination -like '*target\release*') { throw "access denied: $Destination" } }
function global:Test-Path { [CmdletBinding()] param([string]$Path)
  -not ($global:MissingPaths | Where-Object { $Path -like $_ }) }
# Scheduled tasks: the scenario says which exist; a missing one fails the way the real cmdlet does.
function global:Get-ScheduledTask { [CmdletBinding()] param([string]$TaskName)
  $global:Calls.Add("Get-ScheduledTask $TaskName")
  if ($global:TaskLookupDenied) { throw 'Access is denied.' }
  if ($TaskName -in $global:Tasks) { return [pscustomobject]@{ TaskName = $TaskName } }
  Write-Error -Message "No MSFT_ScheduledTask objects found with property 'TaskName' equal to '$TaskName'." -Category ObjectNotFound }
# Starting the launcher directly brings the scenario's processes (back) to life, as the task does.
function global:Start-Process { [CmdletBinding()] param([string]$FilePath, [string]$ArgumentList, [string]$WorkingDirectory, [string]$WindowStyle)
  $global:Calls.Add("Start-Process $FilePath $ArgumentList"); $global:Dead.Clear(); $global:RestartStarted = $true }
function global:New-ScheduledTaskAction { [CmdletBinding()] param([string]$Execute, [string]$Argument, [string]$WorkingDirectory)
  [pscustomobject]@{ Execute = $Execute; Argument = $Argument } }
function global:New-ScheduledTaskTrigger { [CmdletBinding()] param([switch]$AtLogOn, [string]$User) [pscustomobject]@{ AtLogOn = [bool]$AtLogOn; User = $User } }
function global:New-ScheduledTaskSettingsSet { [CmdletBinding()] param([string]$MultipleInstances, [timespan]$ExecutionTimeLimit,
    [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries, [switch]$StartWhenAvailable)
  [pscustomobject]@{ MultipleInstances = $MultipleInstances; Limit = $ExecutionTimeLimit.TotalSeconds } }
function global:New-ScheduledTaskPrincipal { [CmdletBinding()] param([string]$UserId, [string]$LogonType, [string]$RunLevel)
  [pscustomobject]@{ LogonType = $LogonType; RunLevel = $RunLevel } }
function global:Register-ScheduledTask { [CmdletBinding()] param([string]$TaskName, $Action, $Trigger, $Settings, $Principal, [string]$Description, [switch]$Force)
  if ($global:RegisterDenied) { throw 'Access is denied.' }
  $global:Calls.Add("Register-ScheduledTask $TaskName | $($Action.Execute) $($Action.Argument) | logon=$($Trigger.AtLogOn) instances=$($Settings.MultipleInstances) limit=$($Settings.Limit) $($Principal.LogonType)/$($Principal.RunLevel) force=$([bool]$Force)") }
function global:Unregister-ScheduledTask { [CmdletBinding()] param([string]$TaskName, [switch]$Confirm)
  $global:Calls.Add("Unregister-ScheduledTask $TaskName") }
function global:Get-Item { [CmdletBinding()] param([string]$Path) [pscustomobject]@{ Length = 1; LastWriteTime = $global:Clock } }
foreach ($name in @(__MOCKED__)) {
  if ((Get-Command $name).CommandType -ne 'Function') { throw "unmocked OS command: $name" }
}
. '__READINESS__'
function Health-Body([string]$service, [string]$version) { @{ service = $service; version = $version } | ConvertTo-Json -Compress }
"""


def ps_quote(text):
    return "'" + text.replace("'", "''") + "'"


class Scenario:
    """One mocked machine: listeners, processes, health answers and the 8850 connect."""

    def __init__(self, service="runtime"):
        self.service = service
        self.listeners = []  # (port, pid)
        self.procs = {}  # pid -> (name, path, "fresh"|"old")
        self.health = "fresh"  # fresh | stale | wrong-service | missing
        self.tcp_8850 = True
        self.stuck = []  # pids Stop-Process cannot kill
        self.health_hangs = False  # every health check burns its full timeout
        self.fail_restore_copy = False
        self.bridge_parent = False
        self.cim_denied = False
        self.drain_health_unavailable = False
        self.chat_turns = []
        self.restart_blocking = None  # what a newer Bridge reports beside chatTurns
        self.tasks = ["Meridian Bridge", "Meridian Runtime"]  # scheduled tasks that exist
        self.task_lookup_denied = False
        self.register_denied = False
        self.launchers = []  # (pid, command line) of launchers started directly
        self.missing_paths = []  # -like patterns Test-Path answers false for

    def without_tasks(self):
        self.tasks = []
        return self

    def runtime_healthy(self):
        self.listeners = [(8750, 111), (8850, 111)]
        self.procs = {111: ("meridian-runtime", LIVE_EXE, "fresh")}
        return self

    def bridge_healthy(self):
        self.service = "bridge"
        self.listeners = [(8740, 222)]
        self.procs = {222: ("node", NODE_EXE, "fresh")}
        return self

    def script(self):
        lines = [
            "$global:Listeners = @(" + ", ".join(
                f"[pscustomobject]@{{ LocalPort = {port}; OwningProcess = {pid}; State = 'Listen' }}"
                for port, pid in self.listeners) + ")",
            "$global:Procs = @{" + "; ".join(
                f"{pid} = [pscustomobject]@{{ Id = {pid}; ProcessName = {ps_quote(name)}; Path = {ps_quote(path)}; StartTime = ${when} }}"
                for pid, (name, path, when) in self.procs.items()) + "}",
            f"$global:TcpOpen = @{{ 8850 = ${str(self.tcp_8850).lower()} }}",
            "$global:Stuck = @(" + ", ".join(str(p) for p in self.stuck) + ")",
            f"$global:HealthHangs = ${str(self.health_hangs).lower()}",
            f"$global:FailRestoreCopy = ${str(self.fail_restore_copy).lower()}",
            f"$global:BridgeParent = ${str(self.bridge_parent).lower()}",
            f"$global:CimDenied = ${str(self.cim_denied).lower()}",
            f"$global:DrainHealthUnavailable = ${str(self.drain_health_unavailable).lower()}",
            *[f"$global:ChatTurns.Enqueue({turns})" for turns in self.chat_turns],
            *([] if self.restart_blocking is None else [f"$global:RestartBlocking = {self.restart_blocking}"]),
            "$global:Tasks = @(" + ", ".join(ps_quote(t) for t in self.tasks) + ")",
            f"$global:TaskLookupDenied = ${str(self.task_lookup_denied).lower()}",
            f"$global:RegisterDenied = ${str(self.register_denied).lower()}",
            "$global:Launchers = @(" + ", ".join(
                f"[pscustomobject]@{{ ProcessId = {pid}; CommandLine = {ps_quote(line)} }}"
                for pid, line in self.launchers) + ")",
            "$global:MissingPaths = @(" + ", ".join(ps_quote(p) for p in self.missing_paths) + ")",
            f"$identity = Get-MeridianServiceIdentity -Service {self.service}",
            "$global:Health = @{}",
        ]
        url = "http://127.0.0.1:8740/health" if self.service == "bridge" else "http://127.0.0.1:8750/health"
        if self.health == "fresh":
            lines.append(f"$global:Health[{ps_quote(url)}] = Health-Body $identity.Service $identity.Version")
        elif self.health == "stale":
            lines.append(f"$global:Health[{ps_quote(url)}] = Health-Body $identity.Service '0.0.0-stale'")
        elif self.health == "wrong-service":
            lines.append(f"$global:Health[{ps_quote(url)}] = Health-Body 'some-other-service' $identity.Version")
        return "\n".join(lines)


def run_ps(scenario, body):
    """Run `body` after the mocking prelude; return (exit code, output, result JSON or None)."""
    os.makedirs(SCRATCH_ROOT, exist_ok=True)
    prelude = PRELUDE.replace("__MOCKED__", ", ".join(ps_quote(n) for n in MOCKED)).replace(
        "__READINESS__", READINESS.replace("'", "''"))
    driver = "\n".join([prelude, scenario.script(), body,
                        "'@@CALLS@@' + ($global:Calls | ConvertTo-Json -Compress)"])
    fd, path = tempfile.mkstemp(suffix=".ps1", prefix="readiness-", dir=SCRATCH_ROOT)
    try:
        with os.fdopen(fd, "w", encoding="utf-8-sig") as handle:
            handle.write(driver)
        proc = subprocess.run([SHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path],
                              capture_output=True, text=True, timeout=120)
    finally:
        os.remove(path)
    out = proc.stdout + proc.stderr
    result = None
    match = re.search(r"@@RESULT@@(.*)", proc.stdout)
    if match:
        result = json.loads(match.group(1))
    calls = []
    match = re.search(r"@@CALLS@@(.*)", proc.stdout)
    if match and match.group(1).strip():
        calls = json.loads(match.group(1))
        calls = calls if isinstance(calls, list) else [calls]
    return proc.returncode, out, result, calls


def readiness(scenario, extra=""):
    exe = LIVE_EXE if scenario.service == "runtime" else NODE_EXE
    code, out, result, _ = run_ps(scenario, (
        f"$r = Test-MeridianServiceReady -Service {scenario.service} -StartedAfter (Get-Date) "
        f"-ExpectedExe {ps_quote(exe)} {extra}\n"
        "'@@RESULT@@' + ($r | ConvertTo-Json -Depth 6 -Compress)"))
    assert code == 0 and result is not None, out
    return result


@unittest.skipUnless(SHELL, "needs pwsh or powershell")
class ReadinessFunctionTest(unittest.TestCase):
    def assert_not_ready(self, result, fragment):
        self.assertFalse(result["ready"], result)
        self.assertFalse(result["ptyVerified"])
        self.assertTrue(any(fragment in reason for reason in result["reasons"]), result["reasons"])

    def test_identity_is_read_from_the_sources(self):
        with open(os.path.join(REPO, "apps", "bridge", "src", "config.ts"), encoding="utf-8") as f:
            version = re.search(r'SERVICE_VERSION = "([^"]+)"', f.read()).group(1)
        code, out, result, _ = run_ps(Scenario("bridge"), (
            "'@@RESULT@@' + (@{ b = (Get-MeridianServiceIdentity -Service bridge); "
            "r = (Get-MeridianServiceIdentity -Service runtime) } | ConvertTo-Json -Compress)"))
        self.assertEqual(code, 0, out)
        self.assertEqual(result["b"], {"Service": "meridian-bridge", "Version": version})
        self.assertEqual(result["r"]["Service"], "meridian-runtime")
        self.assertRegex(result["r"]["Version"], r"^\d+\.\d+\.\d+")

    def test_http_only_runtime_is_not_ready(self):
        scenario = Scenario().runtime_healthy()
        scenario.listeners = [(8750, 111)]
        scenario.tcp_8850 = False
        self.assert_not_ready(readiness(scenario), "8850")

    def test_both_ports_but_an_older_listener_is_not_ready(self):
        scenario = Scenario().runtime_healthy()
        scenario.listeners = [(8750, 111), (8850, 333)]
        scenario.procs[333] = ("meridian-runtime", LIVE_EXE, "old")
        self.assert_not_ready(readiness(scenario), "333")

    def test_both_ports_but_a_foreign_listener_is_not_ready(self):
        scenario = Scenario().runtime_healthy()
        scenario.listeners = [(8750, 111), (8850, 444)]
        scenario.procs[444] = ("python", r"C:\Python\python.exe", "fresh")
        self.assert_not_ready(readiness(scenario), "444")

    def test_listener_from_another_executable_is_not_ready(self):
        scenario = Scenario().runtime_healthy()
        scenario.procs[111] = ("meridian-runtime", r"C:\elsewhere\meridian-runtime.exe", "fresh")
        self.assert_not_ready(readiness(scenario), "elsewhere")

    def test_stale_or_foreign_health_body_is_not_ready(self):
        scenario = Scenario().runtime_healthy()
        scenario.health = "stale"
        self.assert_not_ready(readiness(scenario), "0.0.0-stale")
        scenario.health = "wrong-service"
        self.assert_not_ready(readiness(scenario), "some-other-service")
        scenario.health = "missing"
        self.assert_not_ready(readiness(scenario), "health")

    def test_websocket_port_must_accept_a_connection(self):
        scenario = Scenario().runtime_healthy()
        scenario.tcp_8850 = False
        self.assert_not_ready(readiness(scenario), "8850")

    def test_healthy_runtime_is_ready_but_ptys_are_unverified(self):
        result = readiness(Scenario().runtime_healthy())
        self.assertTrue(result["ready"], result["reasons"])
        self.assertEqual(result["reasons"], [])
        self.assertFalse(result["ptyVerified"])
        self.assertIn("PTY", result["note"])
        self.assertEqual(result["pids"], [111])
        self.assertEqual(sorted(p["port"] for p in result["ports"]), [8750, 8850])
        self.assertTrue(result["health"]["ok"])

    def test_bridge_ready_and_not_ready(self):
        self.assertTrue(readiness(Scenario().bridge_healthy())["ready"])
        scenario = Scenario().bridge_healthy()
        scenario.listeners = []
        self.assert_not_ready(readiness(scenario), "8740")


@unittest.skipUnless(SHELL, "needs pwsh or powershell")
class ScriptContractTest(unittest.TestCase):
    def test_restart_service_fails_on_http_only_recovery(self):
        scenario = Scenario().runtime_healthy()
        scenario.listeners = [(8750, 111)]
        scenario.tcp_8850 = False
        code, out, _, calls = run_ps(scenario, (
            f"try {{ & {ps_quote(RESTART)} runtime; '@@RESULT@@\"completed\"' }} "
            "catch { '@@RESULT@@' + (ConvertTo-Json -Compress ('threw: ' + $_.Exception.Message)) }"))
        self.assertEqual(code, 0, out)
        self.assertIn("@@RESULT@@\"threw: ", out)
        self.assertIn("8850", out)
        self.assertIn("Start-ScheduledTask Meridian Runtime", calls)

    def test_restart_service_succeeds_on_full_recovery(self):
        code, out, _, calls = run_ps(Scenario().runtime_healthy(), (
            f"& {ps_quote(RESTART)} runtime; '@@RESULT@@\"completed\"'"))
        self.assertEqual(code, 0, out)
        self.assertIn('@@RESULT@@"completed"', out)
        self.assertIn("Start-ScheduledTask Meridian Runtime", calls)

    def test_swap_restores_the_backup_when_readiness_fails(self):
        scenario = Scenario().runtime_healthy()
        scenario.health = "stale"
        code, out, _, calls = run_ps(scenario, (
            f"try {{ & {ps_quote(SWAP)}; '@@RESULT@@\"completed\"' }} "
            "catch { '@@RESULT@@' + (ConvertTo-Json -Compress ('threw: ' + $_.Exception.Message)) }"))
        self.assertEqual(code, 0, out)
        self.assertIn("@@RESULT@@\"threw: ", out)
        copies = [c for c in calls if c.startswith("Copy-Item ")]
        self.assertEqual(len(copies), 3, copies)
        self.assertTrue(copies[0].endswith("meridian-runtime.before-swap.exe"), copies)  # backup
        self.assertIn("target-staging", copies[1])  # swap in
        self.assertTrue(copies[2].startswith("Copy-Item ") and "before-swap" in copies[2].split(" -> ")[0]
                        and copies[2].endswith(os.path.join("release", "meridian-runtime.exe")), copies)  # restore
        self.assertEqual(calls.count("Start-ScheduledTask Meridian Runtime"), 2)

    def test_swap_keeps_the_new_build_when_ready(self):
        code, out, _, calls = run_ps(Scenario().runtime_healthy(), (
            f"& {ps_quote(SWAP)}; '@@RESULT@@\"completed\"'"))
        self.assertEqual(code, 0, out)
        self.assertIn('@@RESULT@@"completed"', out)
        self.assertEqual(len([c for c in calls if c.startswith("Copy-Item ")]), 2, calls)



def run_script(scenario, script_call):
    """Run a script under the mocks; result = {threw, message, elapsed} on the fake clock."""
    return run_ps(scenario, (
        "$t0 = $global:Clock\n"
        f"try {{ & {script_call}; $threw = $false; $message = '' }} "
        "catch { $threw = $true; $message = $_.Exception.Message }\n"
        "'@@RESULT@@' + (@{ threw = $threw; message = $message; "
        "elapsed = ($global:Clock - $t0).TotalSeconds } | ConvertTo-Json -Compress)"))


@unittest.skipUnless(SHELL, "needs pwsh or powershell")
class BridgeRestartHandoffTest(unittest.TestCase):
    def test_outside_the_bridge_tree_restarts_inline(self):
        scenario = Scenario().bridge_healthy()
        scenario.chat_turns = [1]
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual(result["elapsed"], 4, out)
        stop = calls.index("Stop-ScheduledTask Meridian Bridge")
        start = calls.index("Start-ScheduledTask Meridian Bridge")
        self.assertLess(stop, calls.index("Stop-Process 222"))
        self.assertLess(start, calls.index("Invoke-WebRequest http://127.0.0.1:8740/health"))
        self.assertIn("health: meridian-bridge", out)
        self.assertFalse(any(call.startswith(("Invoke-CimMethod", "Add-Content")) for call in calls))

    def test_a_shell_denied_cim_fails_at_once_and_touches_nothing(self):
        scenario = Scenario().bridge_healthy()
        scenario.bridge_parent = True
        scenario.cim_denied = True
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertTrue(result["threw"], out)
        self.assertEqual(result["elapsed"], 0, out)
        self.assertIn("outside the sandbox", result["message"])
        self.assertIn("Nothing was stopped", result["message"])
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask", "Stop-Process", "Invoke-CimMethod"))
                             for call in calls), calls)

    def test_descendant_hands_off_without_stopping_the_bridge(self):
        scenario = Scenario().bridge_healthy()
        scenario.bridge_parent = True
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual(result["elapsed"], 0, out)
        self.assertIn("Get-CimInstance ProcessId = 223", calls)
        handoffs = [call for call in calls if call.startswith("Invoke-CimMethod Win32_Process Create ")]
        self.assertEqual(len(handoffs), 1, calls)
        self.assertIn(f'-File "{RESTART}" -Service bridge -DeferredBridgeRestart', handoffs[0])
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask", "Stop-Process", "Invoke-WebRequest"))
                             for call in calls), calls)
        self.assertIn("Bridge restart handed off to PID 444", out)
        self.assertIn("aborts safely after ten minutes", out)
        self.assertIn("End your turn now", out)
        self.assertIn("Check /health on your next turn", out)
        self.assertIn("bridge-restart.log", out)

    def test_deferred_restart_waits_until_chat_is_idle(self):
        scenario = Scenario().bridge_healthy()
        scenario.chat_turns = [2, 1, 0]
        self.assert_deferred_restart(scenario, 6, 3, "no Project Chat, review or pull request turns are in flight")

    def test_deferred_restart_does_not_wait_for_tasks_that_resume(self):
        # Three turns in flight, none of them holding the restart: tasks and plan steps resume afterwards.
        scenario = Scenario().bridge_healthy()
        scenario.chat_turns = [3]
        scenario.restart_blocking = 0
        self.assert_deferred_restart(scenario, 0, 1, "no Project Chat, review or pull request turns are in flight")

    def test_deferred_restart_waits_for_work_that_would_not_resume(self):
        scenario = Scenario().bridge_healthy()
        scenario.chat_turns = [3]
        scenario.restart_blocking = 1
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge -DeferredBridgeRestart")
        self.assertEqual(code, 0, out)
        self.assertEqual(result["elapsed"], 600, out)
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask", "Stop-Process"))
                             for call in calls), calls)

    def test_deferred_restart_aborts_safely_after_ten_minutes_when_active(self):
        scenario = Scenario().bridge_healthy()
        scenario.chat_turns = [1]
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge -DeferredBridgeRestart")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual(result["elapsed"], 600, out)
        self.assertEqual(calls.count("Invoke-WebRequest http://127.0.0.1:8740/health"), 200)
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask", "Stop-Process"))
                             for call in calls), calls)
        log_lines = [call for call in calls if call.startswith("Add-Content ")]
        self.assertEqual(len(log_lines), 2, log_lines)
        self.assertIn(
            "Deferred Bridge restart aborted: Project Chat, review or pull request turns are still running after 10 minutes.",
            log_lines[1],
        )

    def test_deferred_restart_forces_after_ten_minutes_with_force_flag(self):
        scenario = Scenario().bridge_healthy()
        scenario.chat_turns = [1]
        self.assert_deferred_restart(
            scenario, 600, 200, "the ten-minute wait expired", extra_args=" -Force"
        )

    def test_deferred_restart_does_not_wait_for_legacy_or_unavailable_health(self):
        for unavailable, reason in [
            (False, "Bridge health does not report chat turns"),
            (True, "Bridge health is unavailable"),
        ]:
            with self.subTest(unavailable=unavailable):
                scenario = Scenario().bridge_healthy()
                scenario.drain_health_unavailable = unavailable
                self.assert_deferred_restart(scenario, 0, 1, reason)

    def assert_deferred_restart(self, scenario, wait, polls, reason, extra_args=""):
        code, out, result, calls = run_script(
            scenario, f"{ps_quote(RESTART)} bridge -DeferredBridgeRestart{extra_args}"
        )
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual(result["elapsed"], wait + 4, out)
        stop = calls.index("Stop-ScheduledTask Meridian Bridge")
        self.assertEqual(calls[:stop].count("Invoke-WebRequest http://127.0.0.1:8740/health"), polls)
        # The deferred run does not repeat the handoff: no walk up the process tree, no second create.
        self.assertFalse(any(call.startswith(("Get-CimInstance ProcessId", "Invoke-CimMethod")) for call in calls), calls)
        log_lines = [call for call in calls if call.startswith("Add-Content ")]
        self.assertEqual(len(log_lines), 3, log_lines)
        self.assertRegex(log_lines[1], r"bridge-restart\.log \[\d{4}-\d\d-\d\dT")
        self.assertIn(reason, log_lines[1])
        self.assertIn("Bridge is ready", log_lines[2])


@unittest.skipUnless(SHELL, "needs pwsh or powershell")
class RollbackAndDeadlineTest(unittest.TestCase):
    def test_rollback_stops_a_portless_runtime_by_name_before_restoring(self):
        # The new build is alive but never listens: a listener-only stop would miss it.
        scenario = Scenario().runtime_healthy()
        scenario.listeners = []
        code, out, result, calls = run_script(scenario, ps_quote(SWAP))
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        self.assertIn("backup restored", result["message"])
        restore = next(i for i, c in enumerate(calls)
                       if c.startswith("Copy-Item ") and "before-swap" in c.split(" -> ")[0])
        first_start = calls.index("Start-ScheduledTask Meridian Runtime")
        stops = [i for i, c in enumerate(calls) if c == "Stop-Process 111" and first_start < i < restore]
        self.assertTrue(stops, f"rollback restored without stopping the new runtime: {calls}")
        self.assertIn("Get-Process meridian-runtime", calls[first_start:restore])

    def test_runtime_that_will_not_exit_blocks_the_copy_and_names_the_backup(self):
        scenario = Scenario().runtime_healthy()
        scenario.stuck = [111]
        code, out, result, calls = run_script(scenario, ps_quote(SWAP))
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        self.assertIn("111", result["message"])
        self.assertIn("meridian-runtime.before-swap.exe", result["message"])
        copies = [c for c in calls if c.startswith("Copy-Item ")]
        self.assertEqual(len(copies), 1, f"copied over a running exe: {copies}")  # the backup only
        self.assertLessEqual(result["elapsed"], 21, "the exit wait is not bounded")

    def test_failed_restore_copy_names_the_backup_and_fails(self):
        scenario = Scenario().runtime_healthy()
        scenario.health = "stale"
        scenario.fail_restore_copy = True
        code, out, result, _ = run_script(scenario, ps_quote(SWAP))
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        self.assertIn("meridian-runtime.before-swap.exe", result["message"])
        self.assertIn("restore", result["message"].lower())

    def test_restart_polling_stops_at_the_deadline(self):
        # Every attempt costs a 2 s sleep plus a 5 s hung health check.
        scenario = Scenario().runtime_healthy()
        scenario.health_hangs = True
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} runtime")
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        attempts = len([c for c in calls if c.startswith("Invoke-WebRequest")])
        # 2 s settle before start + 90 s deadline + at most one 7 s attempt past it.
        self.assertLessEqual(result["elapsed"], 2 + 90 + 7, out)
        self.assertGreaterEqual(result["elapsed"], 2 + 90, out)
        self.assertLessEqual(attempts, 14, attempts)

    def test_swap_polling_stops_at_the_deadline_for_both_starts(self):
        scenario = Scenario().runtime_healthy()
        scenario.health_hangs = True
        code, out, result, calls = run_script(scenario, ps_quote(SWAP))
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        # Swapped start + restored start, each bounded by 90 s + one 7 s attempt.
        self.assertLessEqual(result["elapsed"], 2 * (90 + 7), out)
        self.assertLessEqual(len([c for c in calls if c.startswith("Invoke-WebRequest")]), 28)


STOPS_AND_STARTS = ("Stop-ScheduledTask", "Start-ScheduledTask", "Stop-Process", "Start-Process")


def direct_launcher(service, node=None):
    line = f'"C:\\Windows\\System32\\wscript.exe" //B //Nologo "{LAUNCHER}" {service}'
    return line + (f' "{node}"' if node else "")


@unittest.skipUnless(SHELL, "needs pwsh or powershell")
class NoScheduledTaskTest(unittest.TestCase):
    """An install started by hand has no scheduled tasks: a restart must still bring the service back."""

    def test_bridge_restart_starts_the_launcher_directly(self):
        scenario = Scenario().bridge_healthy().without_tasks()
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask")) for call in calls), calls)
        starts = [call for call in calls if call.startswith("Start-Process ")]
        self.assertEqual(len(starts), 1, calls)
        self.assertIn("wscript.exe", starts[0])
        self.assertTrue(starts[0].endswith(f'"{LAUNCHER}" bridge "{NODE_EXE}"'), starts[0])
        self.assertLess(calls.index("Stop-Process 222"), calls.index(starts[0]))
        self.assertIn("health: meridian-bridge", out)
        self.assertIn("install-services.ps1", out)

    def test_the_restarted_bridge_keeps_the_node_it_was_running_on(self):
        # Node from a version manager, in a folder no script names.
        node = r"D:\tools\nodes\v22\node.exe"
        scenario = Scenario().bridge_healthy().without_tasks()
        scenario.procs = {222: ("node", node, "fresh")}
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertTrue(any(call.startswith("Start-Process ") and call.endswith(f'bridge "{node}"') for call in calls), calls)

    def test_with_a_task_the_bridge_may_run_on_any_node(self):
        node = r"D:\tools\nodes\v22\node.exe"
        scenario = Scenario().bridge_healthy()
        scenario.procs = {222: ("node", node, "fresh")}
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertIn("Start-ScheduledTask Meridian Bridge", calls)
        self.assertFalse(any(call.startswith("Start-Process") for call in calls), calls)

    def test_runtime_restart_starts_the_launcher_directly(self):
        scenario = Scenario().runtime_healthy().without_tasks()
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} runtime")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        starts = [call for call in calls if call.startswith("Start-Process ")]
        self.assertEqual(len(starts), 1, calls)
        self.assertTrue(starts[0].endswith(f'"{LAUNCHER}" runtime'), starts[0])
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask")) for call in calls), calls)

    def test_deferred_bridge_restart_starts_the_launcher_directly(self):
        scenario = Scenario().bridge_healthy().without_tasks()
        scenario.chat_turns = [0]
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge -DeferredBridgeRestart")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual(len([call for call in calls if call.startswith("Start-Process ")]), 1, calls)
        log_lines = [call for call in calls if call.startswith("Add-Content ")]
        self.assertTrue(any("started the launcher directly" in line for line in log_lines), log_lines)
        self.assertIn("Bridge is ready", log_lines[-1])

    def test_a_launcher_started_directly_is_stopped_before_the_service(self):
        # Without this the old launcher starts the Bridge again by itself, beside the new one.
        scenario = Scenario().bridge_healthy().without_tasks()
        other_checkout = direct_launcher("bridge").replace(LAUNCHER, r"D:\other\scripts\run-service-hidden.vbs")
        scenario.launchers = [(900, direct_launcher("bridge", NODE_EXE)), (901, direct_launcher("runtime")), (902, other_checkout)]
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertLess(calls.index("Stop-Process 900"), calls.index("Stop-Process 222"))
        self.assertNotIn("Stop-Process 901", calls)
        self.assertNotIn("Stop-Process 902", calls)

    def test_a_leftover_direct_launcher_is_stopped_when_the_task_takes_over(self):
        scenario = Scenario().bridge_healthy()
        scenario.launchers = [(900, direct_launcher("bridge", NODE_EXE))]
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertLess(calls.index("Stop-Process 900"), calls.index("Start-ScheduledTask Meridian Bridge"))
        self.assertFalse(any(call.startswith("Start-Process") for call in calls), calls)

    def test_nothing_is_stopped_when_the_service_could_not_be_started_again(self):
        for service, missing, fragment in [
            ("bridge", "*run-service-hidden.vbs", "launcher is missing"),
            ("bridge", r"*apps\bridge\dist\index.js", "not built"),
            ("runtime", "*meridian-runtime.exe", "not built"),
        ]:
            with self.subTest(service=service, missing=missing):
                scenario = (Scenario().bridge_healthy() if service == "bridge" else Scenario().runtime_healthy()).without_tasks()
                scenario.missing_paths = [missing]
                code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} {service}")
                self.assertEqual(code, 0, out)
                self.assertTrue(result["threw"], out)
                self.assertIn(fragment, result["message"])
                self.assertIn("Nothing was stopped", result["message"])
                self.assertFalse(any(call.startswith(STOPS_AND_STARTS + ("Invoke-CimMethod",)) for call in calls), calls)

    def test_an_unreadable_task_list_stops_nothing(self):
        # "No task" must be known, not guessed: a guess would start a second launcher beside a task's.
        scenario = Scenario().bridge_healthy()
        scenario.task_lookup_denied = True
        code, out, result, calls = run_script(scenario, f"{ps_quote(RESTART)} bridge")
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        self.assertIn("Nothing was stopped", result["message"])
        self.assertFalse(any(call.startswith(STOPS_AND_STARTS) for call in calls), calls)

    def test_swap_starts_the_runtime_directly_and_restores_the_same_way(self):
        code, out, result, calls = run_script(Scenario().runtime_healthy().without_tasks(), ps_quote(SWAP))
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual(len([c for c in calls if c.startswith("Start-Process ")]), 1, calls)
        self.assertFalse(any(call.startswith(("Stop-ScheduledTask", "Start-ScheduledTask")) for call in calls), calls)

        scenario = Scenario().runtime_healthy().without_tasks()
        scenario.health = "stale"
        code, out, result, calls = run_script(scenario, ps_quote(SWAP))
        self.assertTrue(result["threw"], out)
        self.assertIn("backup restored", result["message"])
        self.assertEqual(len([c for c in calls if c.startswith("Start-Process ")]), 2, calls)

    def test_swap_copies_nothing_when_the_runtime_could_not_be_started_again(self):
        scenario = Scenario().runtime_healthy().without_tasks()
        scenario.missing_paths = ["*run-service-hidden.vbs"]
        code, out, result, calls = run_script(scenario, ps_quote(SWAP))
        self.assertEqual(code, 0, out)
        self.assertTrue(result["threw"], out)
        self.assertIn("Nothing was stopped", result["message"])
        self.assertFalse(any(call.startswith(STOPS_AND_STARTS + ("Copy-Item",)) for call in calls), calls)


@unittest.skipUnless(SHELL, "needs pwsh or powershell")
class InstallServicesTest(unittest.TestCase):
    def install(self, scenario, args=""):
        return run_script(scenario, f"{ps_quote(INSTALL)} -Node {ps_quote(NODE_EXE)}{args}")

    def test_creates_both_tasks_running_the_launcher_at_sign_in(self):
        code, out, result, calls = self.install(Scenario().without_tasks())
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        registered = [call for call in calls if call.startswith("Register-ScheduledTask ")]
        self.assertEqual(len(registered), 2, calls)
        self.assertIn(f'Register-ScheduledTask Meridian Runtime | C:\\Windows\\System32\\wscript.exe "{LAUNCHER}" runtime |',
                      registered[0].replace(os.environ.get("SystemRoot", r"C:\Windows"), r"C:\Windows"))
        self.assertIn(f'"{LAUNCHER}" bridge "{NODE_EXE}" |', registered[1])
        for line in registered:
            self.assertIn("logon=True instances=IgnoreNew limit=0 Interactive/Limited", line)
        # Setting up the tasks never stops or starts a running service.
        self.assertFalse(any(call.startswith(STOPS_AND_STARTS) for call in calls), calls)
        self.assertIn("next sign-in", out)

    def test_existing_tasks_are_left_alone_unless_forced(self):
        code, out, result, calls = self.install(Scenario())
        self.assertFalse(result["threw"], out)
        self.assertFalse(any(call.startswith("Register-ScheduledTask") for call in calls), calls)
        self.assertIn("already exists", out)

        code, out, result, calls = self.install(Scenario(), " -Force")
        self.assertFalse(result["threw"], out)
        registered = [call for call in calls if call.startswith("Register-ScheduledTask ")]
        self.assertEqual(len(registered), 2, calls)
        self.assertTrue(all(line.endswith("force=True") for line in registered), registered)

    def test_only_the_missing_task_is_created(self):
        scenario = Scenario()
        scenario.tasks = ["Meridian Runtime"]
        code, out, result, calls = self.install(scenario)
        self.assertFalse(result["threw"], out)
        registered = [call for call in calls if call.startswith("Register-ScheduledTask ")]
        self.assertEqual(len(registered), 1, calls)
        self.assertIn("Meridian Bridge", registered[0])

    def test_a_refusal_says_to_run_elevated(self):
        scenario = Scenario().without_tasks()
        scenario.register_denied = True
        code, out, result, calls = self.install(scenario)
        self.assertTrue(result["threw"], out)
        self.assertIn("Run as administrator", result["message"])

    def test_remove_deletes_only_tasks_that_exist(self):
        scenario = Scenario()
        scenario.tasks = ["Meridian Bridge"]
        code, out, result, calls = run_script(scenario, f"{ps_quote(INSTALL)} -Remove")
        self.assertEqual(code, 0, out)
        self.assertFalse(result["threw"], out)
        self.assertEqual([call for call in calls if call.startswith("Unregister-ScheduledTask")],
                         ["Unregister-ScheduledTask Meridian Bridge"])
        self.assertFalse(any(call.startswith(STOPS_AND_STARTS) for call in calls), calls)


if __name__ == "__main__":
    unittest.main()
