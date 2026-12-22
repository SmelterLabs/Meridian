# Swap the staged Runtime build into the live one and restart it. Success requires the full
# readiness contract (service-readiness.ps1); if the new build does not fully recover, the
# backup is restored, restarted, and the script throws. The Runtime is started through its
# scheduled task when there is one and directly otherwise (see service-readiness.ps1).
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service-readiness.ps1')
$repo = (Resolve-Path "$PSScriptRoot\..\..").Path
$live = "$repo\apps\runtime\target\release\meridian-runtime.exe"
$staged = "$repo\apps\runtime\target-staging\release\meridian-runtime.exe"
$backup = "$env:TEMP\meridian-runtime.before-swap.exe"

function Get-MeridianRuntimePids {
  @(Get-Process meridian-runtime -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
}

# Stop the Runtime by PROCESS: every meridian-runtime process (a build that never opened its
# ports included) plus any 8750/8850 listener. Wait on an absolute 20-second deadline and
# verify none remain; the exe is never copied over while one is still running.
function Stop-MeridianRuntime {
  Stop-MeridianServiceLauncher -Service runtime -HasTask $hasTask
  $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 8750, 8850 } | Select-Object -ExpandProperty OwningProcess)
  $targets = @(@(Get-MeridianRuntimePids) + $listeners | Sort-Object -Unique)
  foreach ($p in $targets) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; "stopped pid $p" }
  $deadline = (Get-Date).AddSeconds(20)
  do {
    $alive = @(@($targets | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }) + @(Get-MeridianRuntimePids) | Sort-Object -Unique)
    if (-not $alive) { return }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  throw "runtime pid(s) $($alive -join ', ') still running after 20 s; not copying over a live exe. Previous runtime backup: $backup"
}

# Start the Runtime and poll readiness every 2 seconds until an absolute 90-second deadline,
# checked before every attempt; each attempt's HTTP wait is bounded inside the check.
function Start-MeridianRuntimeReady {
  $startedAfter = Get-Date
  Start-MeridianServiceLauncher -Service runtime -HasTask $hasTask
  $deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $readiness = Test-MeridianServiceReady -Service runtime -StartedAfter $startedAfter -ExpectedExe $live
  } while (-not $readiness.ready -and (Get-Date) -lt $deadline)
  $readiness
}

if (-not (Test-Path $staged)) { throw "no staged build at $staged" }
# Read before anything is stopped: how the Runtime will be started again.
$hasTask = Test-MeridianServiceTask -Service runtime
Assert-MeridianServiceStartable -Service runtime -HasTask $hasTask -Exe $live
Copy-Item $live $backup -Force
"backup: $backup ($((Get-Item $backup).Length) bytes)"
Stop-MeridianRuntime
Copy-Item $staged $live -Force
"swapped in: $((Get-Item $live).LastWriteTime)"
$readiness = Start-MeridianRuntimeReady
if (-not $readiness.ready) {
  $readiness.reasons | ForEach-Object { "not ready: $_" }
  "RESTORING the previous runtime from $backup"
  Stop-MeridianRuntime
  try {
    Copy-Item $backup $live -Force
  } catch {
    "RESTORE FAILED: the previous runtime is still at $backup"
    throw "restore of the previous runtime failed ($($_.Exception.Message)); copy $backup to $live by hand"
  }
  $restored = Start-MeridianRuntimeReady
  $restoredState = if ($restored.ready) { 'the restored build is ready' } else { "the restored build is ALSO not ready: $($restored.reasons -join '; ')" }
  throw "swapped runtime did not fully recover ($($readiness.reasons -join '; ')); backup restored, $restoredState"
}
$readiness.ports | ForEach-Object { "port $($_.port) pid=$($_.pids -join ',')" }
"health: $($readiness.health.service) $($readiness.health.version) (ptyVerified=$($readiness.ptyVerified): $($readiness.note))"
