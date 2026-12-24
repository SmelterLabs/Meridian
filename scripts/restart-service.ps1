# Restart a Meridian service after a rebuild.
#   pwsh -File scripts\restart-service.ps1 bridge
#   pwsh -File scripts\restart-service.ps1 runtime
# With the service's scheduled task (scripts\install-services.ps1) the task is stopped and started.
# Without one the hidden launcher is started directly, so the service always comes back.
# Everything a start needs is checked before anything is stopped.
# Kill any listener left after stopping the hidden launcher before starting it again.
# Success requires the full readiness contract (scripts\pm\service-readiness.ps1): every port,
# owned by the freshly started service process, with matching /health. Partial recovery throws.
param(
  [Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service,
  [switch]$DeferredBridgeRestart,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'pm\service-readiness.ps1')
$task = $script:MeridianServices[$Service].Task
$ports = $script:MeridianServices[$Service].Ports
# Read before anything is stopped: whether a scheduled task starts the service, and the executable
# the restarted listener must run (for the Bridge, the Node that runs it now, else the one on PATH).
$hasTask = Test-MeridianServiceTask -Service $Service
$exe = Get-MeridianServiceExe -Service $Service
Assert-MeridianServiceStartable -Service $Service -HasTask $hasTask -Exe $exe

$logPath = $null
if ($Service -eq 'bridge') {
  $logDir = Join-Path $env:LOCALAPPDATA 'com.smelterlabs.meridian'
  $bridgeRestartLog = Join-Path $logDir 'bridge-restart.log'
  if (-not $DeferredBridgeRestart) {
    # A sandboxed CLI shell is denied CIM, which every step below needs. Without this check the
    # lookup below finds no listener, the hand-off is skipped, and the script spends a minute on
    # CIM timeouts before failing with an error that names none of this.
    try { Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop | Out-Null }
    catch {
      throw "This shell cannot query Windows processes ($($_.Exception.Message)) Nothing was stopped. If this is a sandboxed CLI shell, run the same command again outside the sandbox."
    }
    $bridgeOwners = @(Get-NetTCPConnection -State Listen -LocalPort 8740 -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique)
    $ancestors = [System.Collections.Generic.HashSet[int]]::new()
    $procId = $PID
    while ($bridgeOwners.Count -and $procId -gt 0 -and $ancestors.Add($procId)) {
      if ($procId -in $bridgeOwners) {
        # WMI creates the replacement outside the Bridge task's process tree.
        $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $forceFlag = if ($Force) { ' -Force' } else { '' }
        $command = '"{0}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{1}" -Service bridge -DeferredBridgeRestart{2}' -f $powershell, $PSCommandPath, $forceFlag
        $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command }
        if ($created.ReturnValue -ne 0 -or -not $created.ProcessId) {
          throw "Bridge restart handoff failed: Win32_Process.Create returned $($created.ReturnValue)."
        }
        if ($Force) {
          Write-Host "Bridge restart handed off to PID $($created.ProcessId). It runs when Project Chat, review and pull request turns end, or in ten minutes (-Force). Running tasks and plan steps are cut off and resume afterwards."
        } else {
          Write-Host "Bridge restart handed off to PID $($created.ProcessId). It runs when Project Chat, review and pull request turns end (aborts safely after ten minutes if still active). Running tasks and plan steps are cut off and resume afterwards."
        }
        Write-Host 'End your turn now. Do not wait for the restart or run it again. Check /health on your next turn.'
        Write-Host "Log: $bridgeRestartLog"
        return
      }
      $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $procId"
      $procId = $process.ParentProcessId
    }
  } else {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    $logPath = $bridgeRestartLog
  }
}

function Write-RestartLog([string]$Message) {
  if ($logPath) { Add-Content -LiteralPath $logPath -Value "[$((Get-Date).ToString('o'))] $Message" -Encoding UTF8 }
}

try {
  if ($logPath) {
    # The wait is for work that would not start again by itself: Project Chat, review and pull request
    # turns (restartBlocking). Task turns and plan steps are resumed by the next Bridge, so they are not
    # waited for. A Bridge built before that count existed reports only chatTurns, every turn in flight.
    Write-RestartLog 'Deferred Bridge restart started. Waiting up to ten minutes for Project Chat, review and pull request turns.'
    $healthUrl = $script:MeridianServices.bridge.HealthUrl
    # The Bridge tells what it is doing only to a caller with its token.
    $dataDir = if ($env:MERIDIAN_APP_DATA) { $env:MERIDIAN_APP_DATA } elseif ($env:APPDATA) { Join-Path $env:APPDATA 'com.smelterlabs.meridian' } else { $null }
    $headers = @{}
    try {
      if ($dataDir) { $headers['Authorization'] = 'Bearer ' + (Get-Content -LiteralPath (Join-Path $dataDir 'daemon-token') -Raw -ErrorAction Stop).Trim() }
    } catch {
      Write-RestartLog 'The Bridge token could not be read, so the work in flight may be unknown.'
    }
    $chatDeadline = (Get-Date).AddMinutes(10)
    $reason = 'the ten-minute wait expired'
    $timedOutWithActiveWork = $false
    while ($true) {
      $remaining = [Math]::Floor(($chatDeadline - (Get-Date)).TotalSeconds)
      if ($remaining -lt 1) {
        $timedOutWithActiveWork = $true
        break
      }
      try {
        $response = Invoke-WebRequest -Uri $healthUrl -Headers $headers -UseBasicParsing -TimeoutSec ([Math]::Min(3, $remaining))
        $health = $response.Content | ConvertFrom-Json
      } catch {
        $reason = 'Bridge health is unavailable'
        break
      }
      $blocking = if ($null -ne $health.restartBlocking) { $health.restartBlocking } else { $health.chatTurns }
      if ($null -eq $blocking) {
        $reason = 'Bridge health does not report chat turns'
        break
      }
      if ($blocking -le 0) {
        $reason = 'no Project Chat, review or pull request turns are in flight'
        break
      }
      $remainingMs = [Math]::Floor(($chatDeadline - (Get-Date)).TotalMilliseconds)
      if ($remainingMs -le 0) {
        $timedOutWithActiveWork = $true
        break
      }
      Start-Sleep -Milliseconds ([Math]::Min(3000, $remainingMs))
    }
    if ($timedOutWithActiveWork -and -not $Force) {
      Write-RestartLog 'Deferred Bridge restart aborted: Project Chat, review or pull request turns are still running after 10 minutes.'
      return
    }
    Write-RestartLog "Restarting Bridge because $reason."
  }

  Stop-MeridianServiceLauncher -Service $Service -HasTask $hasTask
  $owners = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalPort -in $ports } | Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($procId in $owners) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue; Write-Host "stopped pid $procId" }
  Start-Sleep -Seconds 2
  $startedAfter = Get-Date
  Start-MeridianServiceLauncher -Service $Service -HasTask $hasTask -Node $exe
  if (-not $hasTask) {
    Write-Host "No '$task' scheduled task: the service was started directly. To start Meridian at sign-in, run scripts\install-services.ps1."
    Write-RestartLog "No '$task' scheduled task: started the launcher directly."
  }
  # The hidden launcher can take 30+ seconds to start the child: poll readiness every 2 seconds
  # until an absolute 90-second deadline, then judge the final state.
  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $readiness = Test-MeridianServiceReady -Service $Service -StartedAfter $startedAfter -ExpectedExe $exe
  } while (-not $readiness.ready -and (Get-Date) -lt $deadline)
  if (-not $readiness.ready) {
    $readiness.reasons | ForEach-Object { Write-Host "not ready: $_" }
    throw "$task did not fully recover: $($readiness.reasons -join '; ')"
  }
  foreach ($port in $readiness.ports) { Write-Host "port $($port.port) pid=$($port.pids -join ',')" }
  Write-Host "health: $($readiness.health.service) $($readiness.health.version) (ptyVerified=$($readiness.ptyVerified): $($readiness.note))"
  Write-RestartLog "Bridge is ready. Listener PID: $($readiness.pids -join ','). Version: $($readiness.health.version)."
} catch {
  Write-RestartLog "Bridge restart failed: $($_.Exception.Message)"
  throw
}
