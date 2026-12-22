# Readiness contract for a restarted Meridian service. Dot-source, then:
#   Test-MeridianServiceReady -Service runtime -StartedAfter $t -ExpectedExe $exe
# Ready means ALL of: every port in the service's set is listening; every listener is
# owned by the service's process (started after -StartedAfter, at -ExpectedExe when
# given); /health answers 200 with the service name and version the repo sources
# declare; and, for the Runtime, the WebSocket port accepts a TCP connection. One
# check, no retries and no restarts: callers poll and decide. A ready result never
# proves working PTYs, and says so (ptyVerified = $false).

$script:MeridianRepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

$script:MeridianLauncher = Join-Path $script:MeridianRepoRoot 'scripts\run-service-hidden.vbs'

$script:MeridianServices = @{
  bridge  = @{ Task = 'Meridian Bridge'; Ports = @(8740); ProcessName = 'node'; HealthUrl = 'http://127.0.0.1:8740/health' }
  runtime = @{ Task = 'Meridian Runtime'; Ports = @(8750, 8850); ProcessName = 'meridian-runtime'; HealthUrl = 'http://127.0.0.1:8750/health'; WsPort = 8850 }
}

# How a service is started again after it is stopped. With its scheduled task (created by
# scripts\install-services.ps1) the task is stopped and started. Without one, the same hidden
# launcher the task would run is started directly. Either way the launcher keeps the service up.
# A lookup that fails for any reason other than "no such task" throws: guessing "no task" on an
# install that has one would start a second launcher beside the task's.
function Test-MeridianServiceTask {
  param([Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service)
  $name = $script:MeridianServices[$Service].Task
  try {
    [bool](Get-ScheduledTask -TaskName $name -ErrorAction Stop)
  } catch {
    if ($_.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::ObjectNotFound) { return $false }
    throw "This shell cannot read Windows scheduled tasks ($($_.Exception.Message)) Nothing was stopped. If this is a sandboxed CLI shell, run the same command again outside the sandbox."
  }
}

# The node.exe that runs the Bridge: the one running it now, so a restart keeps the same Node
# whichever folder it is installed in, otherwise the first node.exe on PATH. $null when neither.
function Resolve-MeridianNode {
  $owners = @(Get-NetTCPConnection -State Listen -LocalPort 8740 -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique)
  foreach ($procId in $owners) {
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node' -and $proc.Path) { return $proc.Path }
  }
  $onPath = Get-Command -Name node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath) { return $onPath.Path }
  $null
}

# The executable a healthy listener of the service runs.
function Get-MeridianServiceExe {
  param([Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service)
  if ($Service -eq 'bridge') { return Resolve-MeridianNode }
  Join-Path $script:MeridianRepoRoot 'apps\runtime\target\release\meridian-runtime.exe'
}

# Throws, before anything is stopped, when the service could not be started again without its
# scheduled task. With a task the task owns the start, as it always has.
function Assert-MeridianServiceStartable {
  param(
    [Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service,
    [bool]$HasTask,
    [string]$Exe
  )
  if ($HasTask) { return }
  $why = $null
  if (-not (Test-Path $script:MeridianLauncher)) { $why = "the service launcher is missing at $script:MeridianLauncher" }
  elseif ($Service -eq 'bridge' -and -not $Exe) { $why = 'Node.js (node.exe) was not found: no Bridge is running and none is on PATH' }
  elseif ($Service -eq 'bridge' -and -not (Test-Path (Join-Path $script:MeridianRepoRoot 'apps\bridge\dist\index.js'))) { $why = 'the Bridge is not built (run pnpm build)' }
  elseif ($Service -eq 'runtime' -and -not (Test-Path $Exe)) { $why = "the Runtime is not built at $Exe" }
  if ($why) { throw "Cannot restart $($script:MeridianServices[$Service].Task): $why. Nothing was stopped." }
}

# Launchers of this checkout that were started directly, not by a scheduled task.
function Get-MeridianDirectLauncherPids {
  param([Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service)
  @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'wscript.exe'" -ErrorAction SilentlyContinue | Where-Object {
      $line = [string]$_.CommandLine
      $line.IndexOf($script:MeridianLauncher, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $line -match "(?i)\s$Service(\s|$)"
    } | ForEach-Object { [int]$_.ProcessId })
}

# Stop whatever would start the service again by itself: the scheduled task, and any launcher
# started directly (one can be left from before the tasks were created). The service's own
# processes are the caller's to stop.
function Stop-MeridianServiceLauncher {
  param([Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service, [bool]$HasTask)
  if ($HasTask) { Stop-ScheduledTask -TaskName $script:MeridianServices[$Service].Task -ErrorAction SilentlyContinue }
  foreach ($procId in @(Get-MeridianDirectLauncherPids -Service $Service)) {
    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
  }
}

function Start-MeridianServiceLauncher {
  param(
    [Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service,
    [bool]$HasTask,
    [string]$Node
  )
  if ($HasTask) { Start-ScheduledTask -TaskName $script:MeridianServices[$Service].Task; return }
  $arguments = '//B //Nologo "{0}" {1}' -f $script:MeridianLauncher, $Service
  if ($Service -eq 'bridge' -and $Node) { $arguments += ' "{0}"' -f $Node }
  Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\wscript.exe') -ArgumentList $arguments -WorkingDirectory $script:MeridianRepoRoot -WindowStyle Hidden
}

# The name and version a healthy service reports, read from the sources that
# produce them: Bridge config.ts SERVICE_NAME/SERVICE_VERSION; Runtime health_body
# in termhost.rs and the crate version (CARGO_PKG_VERSION) in Cargo.toml.
function Get-MeridianServiceIdentity {
  param([Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service)
  if ($Service -eq 'bridge') {
    $config = Get-Content -Raw (Join-Path $script:MeridianRepoRoot 'apps\bridge\src\config.ts')
    $name = [regex]::Match($config, 'SERVICE_NAME\s*=\s*"([^"]+)"').Groups[1].Value
    $version = [regex]::Match($config, 'SERVICE_VERSION\s*=\s*"([^"]+)"').Groups[1].Value
  } else {
    # termhost became a module folder on 2026-11-21; an older checkout still has the single file.
    $termhostPath = Join-Path $script:MeridianRepoRoot 'apps\runtime\src\termhost\health.rs'
    if (-not (Test-Path $termhostPath)) { $termhostPath = Join-Path $script:MeridianRepoRoot 'apps/runtime/src/termhost.rs' }
    $termhost = Get-Content -Raw $termhostPath
    $name = [regex]::Match($termhost, 'fn health_body[\s\S]*?"service":\s*"([^"]+)"').Groups[1].Value
    $cargo = Get-Content -Raw (Join-Path $script:MeridianRepoRoot 'apps\runtime\Cargo.toml')
    $version = [regex]::Match($cargo, '(?ms)^\[package\].*?^version\s*=\s*"([^"]+)"').Groups[1].Value
  }
  if (-not $name -or -not $version) { throw "cannot read the $Service service identity from the repo sources" }
  [pscustomobject]@{ Service = $name; Version = $version }
}

function Test-MeridianServiceReady {
  param(
    [Parameter(Mandatory = $true)][ValidateSet('bridge', 'runtime')][string]$Service,
    [datetime]$StartedAfter,
    [string]$ExpectedExe
  )
  $spec = $script:MeridianServices[$Service]
  $reasons = [System.Collections.Generic.List[string]]::new()
  $expectedPath = if ($ExpectedExe) { [IO.Path]::GetFullPath($ExpectedExe) } else { $null }

  # Every port, and every listener on it, belongs to the service's own process.
  $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalPort -in $spec.Ports })
  $ports = foreach ($port in $spec.Ports) {
    $owners = @($listeners | Where-Object { $_.LocalPort -eq $port } |
        Select-Object -ExpandProperty OwningProcess -Unique)
    if (-not $owners) { $reasons.Add("port $port is not listening") }
    [pscustomobject]@{ port = $port; listening = [bool]$owners; pids = @($owners) }
  }
  $pids = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique | Sort-Object)
  foreach ($procId in $pids) {
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if (-not $proc) { $reasons.Add("listener pid $procId has no readable process"); continue }
    if ($proc.ProcessName -ne $spec.ProcessName) {
      $reasons.Add("listener pid $procId is '$($proc.ProcessName)', not $($spec.ProcessName)")
    }
    if ($StartedAfter -and -not ($proc.StartTime -gt $StartedAfter)) {
      $reasons.Add("listener pid $procId started $($proc.StartTime.ToString('o')), before $($StartedAfter.ToString('o'))")
    }
    if ($expectedPath) {
      $actual = if ($proc.Path) { [IO.Path]::GetFullPath($proc.Path) } else { $null }
      if ($actual -ine $expectedPath) {
        $reasons.Add("listener pid $procId runs '$actual', not '$expectedPath'")
      }
    }
  }

  # Semantic health: the right service at the version the sources declare.
  $identity = Get-MeridianServiceIdentity -Service $Service
  $health = [ordered]@{ url = $spec.HealthUrl; status = $null; service = $null; version = $null; ok = $false }
  try {
    $response = Invoke-WebRequest -Uri $spec.HealthUrl -UseBasicParsing -TimeoutSec 5
    $health.status = [int]$response.StatusCode
    $body = $response.Content | ConvertFrom-Json
    $health.service = $body.service
    $health.version = $body.version
    if ($health.status -ne 200) {
      $reasons.Add("health answered $($health.status)")
    } elseif ($body.service -ne $identity.Service -or $body.version -ne $identity.Version) {
      $reasons.Add("health reports '$($body.service)' $($body.version), expected '$($identity.Service)' $($identity.Version)")
    } else {
      $health.ok = $true
    }
  } catch {
    $reasons.Add("health check failed: $($_.Exception.Message)")
  }

  if ($spec.WsPort) {
    $connected = Test-NetConnection -ComputerName 127.0.0.1 -Port $spec.WsPort -InformationLevel Quiet -WarningAction SilentlyContinue
    if (-not $connected) { $reasons.Add("WebSocket port $($spec.WsPort) refused a TCP connection") }
  }

  [pscustomobject]@{
    service     = $Service
    ready       = ($reasons.Count -eq 0)
    ptyVerified = $false
    note        = 'Sockets and /health only: a ready service is not proof that PTYs start or stream.'
    reasons     = @($reasons)
    ports       = @($ports)
    pids        = @($pids)
    health      = [pscustomobject]$health
  }
}
