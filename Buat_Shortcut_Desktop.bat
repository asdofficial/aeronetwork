@echo off
setlocal
set "AERO_ROOT=%~dp0"
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $lnk = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\Aero Network.lnk'); $lnk.TargetPath = Join-Path $env:AERO_ROOT 'AeroNetwork.exe'; $lnk.WorkingDirectory = $env:AERO_ROOT; $lnk.IconLocation = Join-Path $env:AERO_ROOT 'AeroNetwork.exe'; $lnk.Save()"
echo Shortcut Aero Network berhasil dibuat di Desktop.
pause
