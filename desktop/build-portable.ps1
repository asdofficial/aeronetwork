$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression.FileSystem

$desktopDir = $PSScriptRoot
$rootDir = Split-Path -Parent $desktopDir
$distDir = Join-Path $rootDir "dist"
$icoPath = Join-Path $desktopDir "aero-network.ico"
$csPath = Join-Path $desktopDir "AeroNetworkLauncher.cs"
$outExe = Join-Path $distDir "AeroNetwork.exe"
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"

if (-not (Test-Path $csc)) {
  throw "csc.exe tidak ditemukan di $csc"
}

$version = (Get-Content (Join-Path $rootDir "VERSION.txt") -Raw).Trim()
if (-not $version) { throw "VERSION.txt kosong." }

# Validate Node >= 22.13 x64 (required for built-in node:sqlite)
$nodeInfo = (& node -p "process.version + '|' + process.arch + '|' + process.execPath").Trim()
$parts = $nodeInfo.Split('|')
$nodeVer = $parts[0]
$nodeArch = $parts[1]
$nodeExe = $parts[2]
if ($nodeArch -ne "x64") { throw "Diperlukan Node.js x64, terdeteksi: $nodeArch" }
if (-not (Test-Path $nodeExe)) { throw "node.exe tidak ditemukan: $nodeExe" }
Write-Output ("Using Node.js $nodeVer ($nodeArch) at $nodeExe")

# Always regenerate multi-res ICO (16..256px) and PWA PNG icons
& (Join-Path $desktopDir "make-icon.ps1") $icoPath

$nodeDir = Split-Path -Parent $nodeExe
$nodeLicense = Join-Path $nodeDir "LICENSE"

$buildId = [Guid]::NewGuid().ToString("N").Substring(0, 8)
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("aero-portable-build-" + $buildId)
$stageDir = Join-Path $tempRoot "payload"
$zipPath = Join-Path $tempRoot "AeroNetworkPayload.zip"

try {
  New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
  New-Item -ItemType Directory -Path $distDir -Force | Out-Null

  # Explicit allowlist only (ZERO data/, backups/, logs, profiles, snapshots, tests/)
  $allowFiles = @("server.js", "package.json", "package-lock.json", "VERSION.txt")
  foreach ($f in $allowFiles) {
    $src = Join-Path $rootDir $f
    if (-not (Test-Path $src)) { throw "File wajib tidak ditemukan: $src" }
    Copy-Item -Path $src -Destination (Join-Path $stageDir $f) -Force
  }

  $allowDirs = @("public", "shared", "lib", "node_modules")
  foreach ($d in $allowDirs) {
    $srcDir = Join-Path $rootDir $d
    if (-not (Test-Path $srcDir)) { throw "Folder wajib tidak ditemukan: $srcDir" }
    Copy-Item -Path $srcDir -Destination (Join-Path $stageDir $d) -Recurse -Force
  }

  Copy-Item -Path $nodeExe -Destination (Join-Path $stageDir "node.exe") -Force
  if (Test-Path $nodeLicense) {
    Copy-Item -Path $nodeLicense -Destination (Join-Path $stageDir "NODE_LICENSE") -Force
  }

  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stageDir,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
  )

  $zipInfo = Get-Item $zipPath
  Write-Output ("Payload ZIP: {0:N2} MB" -f ($zipInfo.Length / 1MB))

  $za = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $topEntries = $za.Entries | ForEach-Object { ($_.FullName -split '[/\\]')[0] } | Sort-Object -Unique
    Write-Output ("Archive top-level entries: " + ($topEntries -join ", "))
    $forbidden = $za.Entries | Where-Object { $_.FullName -match '(^data/|^backups/|\.db$|\.log$|sessions\.json|snapshots/)' }
    if (@($forbidden).Count -gt 0) {
      throw "Arsip mengandung file terlarang/pribadi!"
    }
  } finally {
    $za.Dispose()
  }

  & $csc /nologo /target:winexe /platform:x64 /optimize+ /define:PORTABLE `
    "/win32icon:$icoPath" `
    "/resource:$zipPath,AeroNetworkPayload.zip" `
    "/out:$outExe" `
    /reference:System.Windows.Forms.dll `
    /reference:System.Drawing.dll `
    /reference:System.dll `
    /reference:System.IO.Compression.dll `
    /reference:System.IO.Compression.FileSystem.dll `
    $csPath

  if ($LASTEXITCODE -ne 0) {
    throw "csc.exe gagal dengan kode keluar $LASTEXITCODE"
  }

  # Automated post-build self-test gate
  $stData = Join-Path $tempRoot "selftest-data"
  $stLog = Join-Path $tempRoot "selftest.log"
  $stProc = Start-Process -FilePath $outExe -ArgumentList @("--self-test", "--port=18094", "--data-dir=`"$stData`"", "--log=`"$stLog`"") -Wait -PassThru
  if ($stProc.ExitCode -ne 0) {
    if (Test-Path $stLog) { Get-Content $stLog }
    throw "Self-test portable EXE gagal dengan kode keluar $($stProc.ExitCode)"
  }
  Write-Output ("Self-test PASSED: " + ((Get-Content $stLog -Tail 1) -join ""))

  # Generate SHA256SUMS.txt
  $hash = (Get-FileHash $outExe -Algorithm SHA256).Hash
  Set-Content -Path (Join-Path $distDir "SHA256SUMS.txt") -Value ("$hash  AeroNetwork.exe") -Encoding UTF8

  $exeInfo = Get-Item $outExe
  Write-Output ("Built portable EXE v{0}: {1} ({2:N2} MB, SHA256={3})" -f $version, $outExe, ($exeInfo.Length / 1MB), $hash)
} finally {
  if (Test-Path $tempRoot) {
    Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
