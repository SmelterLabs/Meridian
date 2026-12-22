# Start Meridian when you sign in to Windows, and keep it running.
#   powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1            create the tasks
#   powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1 -Force     replace existing ones
#   powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1 -Remove    remove them
# Creates two scheduled tasks for the current user, "Meridian Runtime" and "Meridian Bridge". Each
# runs the hidden launcher (run-service-hidden.vbs) at sign-in, in your own desktop session and
# without administrator rights for the service itself. This step is optional: without the tasks
# Meridian is started by hand, and an update restarts it directly.
# Windows asks for an elevated PowerShell (Run as administrator) to create a sign-in task.
# Nothing running is stopped or started here: the tasks take over at the next sign-in, or when a
# service is next restarted with restart-service.ps1.
param(
  [switch]$Remove,
  [switch]$Force,
  # The node.exe the Bridge task runs with. Default: the first node.exe on PATH in this shell.
  [string]$Node
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'pm\service-readiness.ps1')

$services = @('runtime', 'bridge')
$elevationHint = 'Open PowerShell with "Run as administrator", go to this folder and run the same command again.'

if ($Remove) {
  foreach ($service in $services) {
    $name = $script:MeridianServices[$service].Task
    if (-not (Test-MeridianServiceTask -Service $service)) { Write-Host "No '$name' task to remove."; continue }
    try { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
    catch { throw "Could not remove the '$name' task: $($_.Exception.Message) $elevationHint" }
    Write-Host "Removed the '$name' task. A service it started keeps running until it is stopped or restarted."
  }
  return
}

if (-not (Test-Path $script:MeridianLauncher)) { throw "The service launcher is missing at $script:MeridianLauncher." }
if (-not $Node) {
  $onPath = Get-Command -Name node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath) { $Node = $onPath.Path }
}
if (-not $Node -or -not (Test-Path $Node)) {
  throw 'Node.js (node.exe) was not found. Run this from a shell where "node --version" works, or pass -Node with its full path.'
}

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$created = 0
foreach ($service in $services) {
  $name = $script:MeridianServices[$service].Task
  if ((Test-MeridianServiceTask -Service $service) -and -not $Force) {
    Write-Host "The '$name' task already exists and was left as it is. Use -Force to replace it."
    continue
  }
  $arguments = '"{0}" {1}' -f $script:MeridianLauncher, $service
  # The Bridge task names the Node found now; the launcher falls back to PATH if that file goes.
  if ($service -eq 'bridge') { $arguments += ' "{0}"' -f $Node }
  $action = New-ScheduledTaskAction -Execute $wscript -Argument $arguments -WorkingDirectory $script:MeridianRepoRoot
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  # One instance, no time limit, and not stopped on battery: the launcher runs for the whole session.
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $what = if ($service -eq 'bridge') { 'Bridge (the web app on port 8740)' } else { 'Runtime (terminals)' }
  try {
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
      -Description "Starts the Meridian $what at sign-in and keeps it running." -Force:$Force | Out-Null
  } catch {
    throw "Could not create the '$name' task: $($_.Exception.Message) $elevationHint"
  }
  $created++
  Write-Host "Created the '$name' task for $user."
}
if ($created) {
  Write-Host 'Meridian now starts when you sign in. Services that are running were left alone; the tasks take over'
  Write-Host 'at your next sign-in, or when a service is next restarted (an update, or scripts\restart-service.ps1).'
}
