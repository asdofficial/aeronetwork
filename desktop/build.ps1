$ErrorActionPreference = "Stop"
$desktopDir = $PSScriptRoot
$rootDir = Split-Path -Parent $desktopDir
$icoPath = Join-Path $desktopDir "aero-network.ico"
$csPath = Join-Path $desktopDir "AeroNetworkLauncher.cs"
$outExe = Join-Path $rootDir "AeroNetwork.exe"
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"

if (-not (Test-Path $csc)) {
  throw "csc.exe tidak ditemukan di $csc"
}

& (Join-Path $desktopDir "make-icon.ps1") $icoPath

& $csc /nologo /target:winexe /platform:x64 /optimize+ "/win32icon:$icoPath" "/out:$outExe" `
  /reference:System.Windows.Forms.dll `
  /reference:System.Drawing.dll `
  /reference:System.dll `
  $csPath
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe gagal dengan kode keluar $LASTEXITCODE"
}

Write-Output ("Built project launcher: " + $outExe)
