param([string]$Distribution = 'Ubuntu')
$ErrorActionPreference = 'Stop'
$keepAlive = Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" |
    Where-Object { $_.CommandLine -like "*-d $Distribution *--exec sleep infinity*" }
if (-not $keepAlive) {
    Start-Process -FilePath wsl.exe -ArgumentList '-d', $Distribution, '-u', 'root', '--exec', 'sleep', 'infinity' -WindowStyle Hidden
}
$scriptPath = (Join-Path $PSScriptRoot 'start-project.sh').Replace('\', '/')
$linuxPath = (wsl -d $Distribution -u root -- wslpath -a $scriptPath).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve WSL script path' }
wsl -d $Distribution -u root -- bash $linuxPath
if ($LASTEXITCODE -ne 0) { throw 'TrainCloud startup failed' }
Write-Host 'Workbench: http://127.0.0.1:18089/'
Write-Host 'API docs:  http://127.0.0.1:18088/docs'
