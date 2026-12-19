[CmdletBinding(SupportsShouldProcess)]
param([Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$Message)

$ErrorActionPreference = "Stop"
function Invoke-ProjectGit {
    & git @args
    if ($LASTEXITCODE -ne 0) { throw "Git failed: $($args[0])" }
}

Push-Location (Join-Path $PSScriptRoot "../..")
try {
    $branch = Invoke-ProjectGit symbolic-ref --short HEAD
    if (Invoke-ProjectGit ls-files --others --exclude-standard) {
        throw "Untracked files found. Stage intended files by name or ignore local-only files before publishing."
    }
    Invoke-ProjectGit status --short
    if (!$PSCmdlet.ShouldProcess("origin/$branch", "Commit tracked and staged changes and push")) { return }
    Invoke-ProjectGit add --update -- .
    Invoke-ProjectGit diff --cached --check
    if (Invoke-ProjectGit diff --cached --name-only) {
        Invoke-ProjectGit commit -m $Message
    }
    Invoke-ProjectGit push -u origin "HEAD:refs/heads/$branch"
    Write-Output "https://github.com/LynxPeng/CloudComputing/actions/workflows/traincloud.yml"
} finally {
    Pop-Location
}
