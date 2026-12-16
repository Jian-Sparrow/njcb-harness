param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\njcb harness'),
  [Parameter(Mandatory = $true)][string]$SnapshotDir,
  [string]$LogDir = (Join-Path $env:LOCALAPPDATA 'njcb-updater\installer-logs')
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$script:logPath = Join-Path $LogDir 'preinstall-plugins.log'

function Write-SeedLog {
  param([string]$Message)
  $line = "$(Get-Date -Format o) $Message"
  try { Add-Content -LiteralPath $script:logPath -Value $line -Encoding utf8 } catch { }
  Write-Host $line
}

# The desktop CLI resolves the same home the app uses. Honour DSH_HOME so a
# clean-room install can be redirected into a scratch tree (the smoke test uses
# this); otherwise it is the ordinary %USERPROFILE%\.dsh.
$dshHome = if ($env:DSH_HOME -and $env:DSH_HOME.Trim()) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$profileDir = Join-Path $dshHome (Join-Path 'profiles' 'desktop')
$cli = Join-Path $InstallDir (Join-Path 'resources\runtime\cli\bin' 'dsh.cmd')
$exe = Join-Path $InstallDir 'njcb harness.exe'
$serve = Join-Path $SnapshotDir 'serve.mjs'
$registryFile = Join-Path $SnapshotDir 'registry.json'
$selectionFile = Join-Path $SnapshotDir 'selection.json'
$preinstallFile = Join-Path $SnapshotDir 'preinstall.json'

foreach ($required in @($cli, $exe, $serve, $registryFile, $selectionFile, $preinstallFile)) {
  if (!(Test-Path -LiteralPath $required)) { throw "Missing installer payload component: $required" }
}

# A profile is the user's own data. Only a machine with no desktop profile is
# seeded; an upgrade that already has one is left exactly as it was.
if (Test-Path -LiteralPath (Join-Path $profileDir 'package.json')) {
  Write-SeedLog "Existing desktop profile at $profileDir; skipping plugin seeding."
  exit 0
}

$preinstall = Get-Content -LiteralPath $preinstallFile -Raw | ConvertFrom-Json
$selection = Get-Content -LiteralPath $selectionFile -Raw | ConvertFrom-Json
$specs = @($selection.plugins.PSObject.Properties | ForEach-Object { "$($_.Name)@$($_.Value)" })
if ($specs.Count -eq 0) { throw 'Preinstall selection is empty' }
Write-SeedLog "Seeding $($specs -join ', ')"

# Ask the OS for a free loopback port. A fixed port would either collide with
# an operator's own offline registry or, worse, let that registry answer for
# this snapshot with a different set of packages.
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$url = "http://127.0.0.1:$port/"

$server = $null
$profileCreated = $false
try {
  $env:ELECTRON_RUN_AS_NODE = '1'
  $env:NJCB_OFFLINE_PORT = "$port"
  $env:NO_PROXY = '127.0.0.1,localhost'
  $stdoutPath = Join-Path $LogDir 'preinstall-registry.out.log'
  $stderrPath = Join-Path $LogDir 'preinstall-registry.err.log'
  $server = Start-Process -FilePath $exe -ArgumentList "`"$serve`"" -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Remove-Item Env:NJCB_OFFLINE_PORT -ErrorAction SilentlyContinue

  $ready = $false
  for ($attempt = 0; $attempt -lt 60; $attempt++) {
    if ($server.HasExited) { throw "Offline registry exited early with code $($server.ExitCode)" }
    try {
      $health = Invoke-RestMethod -Uri ($url + '-/ping') -TimeoutSec 2
      if ($health.service -eq 'njcb-offline-plugins') { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 250
  }
  if (!$ready) { throw 'Offline registry did not become ready; see preinstall-registry.err.log' }
  Write-SeedLog "Offline registry ready at $url"

  # Initialize the reserved desktop profile without launching the GUI, using
  # the same bundle layers the app itself writes on first launch.
  & $cli plugin --profile desktop seed-profile
  if ($LASTEXITCODE -ne 0) { throw "Profile initialization failed ($LASTEXITCODE)" }
  $profileCreated = $true

  # Remove inherited Corepack dispatch context only for these child processes;
  # the bundled pnpm is the one the desktop app itself uses.
  Remove-Item Env:COREPACK_ROOT -ErrorAction SilentlyContinue
  Remove-Item Env:COREPACK_HOME -ErrorAction SilentlyContinue
  $env:DO_NOT_TRACK = '1'
  & $cli plugin --profile desktop add --save-exact "--registry=$url" @specs
  if ($LASTEXITCODE -ne 0) { throw "Plugin installation failed ($LASTEXITCODE); see profile .plugin-manager logs" }

  # The market's own patch already carries `offline: true`, so no profile
  # patch is written here. Its default registry is 127.0.0.1:4873; starting
  # the bundled offline snapshot with that port is what enables later
  # on-demand installs from the market UI.

  $marker = [ordered]@{
    hash       = $preinstall.hash
    specs      = $specs
    installedAt = (Get-Date -Format o)
  } | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText((Join-Path $profileDir '.dsh-preinstall-marker.json'), $marker, [System.Text.UTF8Encoding]::new($false))
  Write-SeedLog 'Preinstall complete.'
}
catch {
  Write-SeedLog "ERROR: $($_.Exception.Message)"
  # A half-seeded profile would make the next installer run skip seeding
  # forever, because its package.json now exists. Remove what this run made.
  if ($profileCreated -and (Test-Path -LiteralPath $profileDir)) {
    Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-SeedLog 'Removed the partially seeded profile.'
  }
  exit 1
}
finally {
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Remove-Item Env:NJCB_OFFLINE_PORT -ErrorAction SilentlyContinue
  if ($server -and !$server.HasExited) {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  }
}
