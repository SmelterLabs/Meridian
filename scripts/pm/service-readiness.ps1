# Readiness contract for a restarted Meridian service. Dot-source, then:
#   Test-MeridianServiceReady -Service runtime -StartedAfter $t -ExpectedExe $exe
# Ready means ALL of: every port in the service's set is listening; every listener is
# owned by the service's process (started after -StartedAfter, at -ExpectedExe when
# given); /health answers 200 with the service name and version the repo sources
# declare; and, for the Runtime, the WebSocket port accepts a TCP connection. One
# check, no retries and no restarts: callers poll and decide. A ready result never
# proves working PTYs, and says so (ptyVerified = $false).

$script:MeridianRepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

$script:MeridianServices = @{
  bridge  = @{ Ports = @(8740); ProcessName = 'node'; HealthUrl = 'http://127.0.0.1:8740/health' }
  runtime = @{ Ports = @(8750, 8850); ProcessName = 'meridian-runtime'; HealthUrl = 'http://127.0.0.1:8750/health'; WsPort = 8850 }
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
