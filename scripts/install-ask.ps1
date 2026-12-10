<#
.SYNOPSIS
    Unified reproducible installer, updater, and uninstaller for ASK (Agent Supervision Kernel) on Windows.
.DESCRIPTION
    Builds (when running from source), installs or updates stable CLI/MCP launchers under ~/.ask/bin
    (safely migrating legacy ~/.cocrutv data while preserving user state, history, and configs), optionally
    installs the packaged VS Code .vsix extension (removing any legacy extension ID first), optionally syncs
    a generic or external AgentKit profile, and runs ASK diagnostics (doctor).
.EXAMPLE
    .\scripts\install-ask.ps1
    .\scripts\install-ask.ps1 -Update -InstallVsix
    .\scripts\install-ask.ps1 -Profile orchestration -TargetDir C:\path\to\project
    .\scripts\install-ask.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [switch]$Update,
    [switch]$Uninstall,
    [switch]$PurgeData,
    [switch]$SkipBuild,
    [switch]$InstallVsix,
    [string]$VsixPath = "",
    [string]$Profile = "",
    [string]$PackPath = "",
    [string]$TargetDir = "",
    [switch]$AddToUserPath
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DistCli = Join-Path $RepoRoot "dist\cli.js"

function Assert-Command($Name, $Hint) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' not found on PATH. $Hint"
    }
}

Assert-Command "node" "Install Node.js >= 20 (recommended >= 22.5 for native SQLite)."
$NodeVer = (& node -v).Trim()
Write-Host "[ASK] Windows Runtime | Node $NodeVer | Repo: $RepoRoot" -ForegroundColor Cyan

if ($Uninstall) {
    if (-not (Test-Path $DistCli)) {
        throw "dist/cli.js not found. Build first or remove ~/.ask/bin manually."
    }
    $ArgsList = @($DistCli, "uninstall")
    if ($PurgeData) { $ArgsList += "--purge-data" }
    & node @ArgsList
    exit $LASTEXITCODE
}

if (-not $SkipBuild) {
    Assert-Command "npm" "Install Node.js / npm."
    Push-Location $RepoRoot
    try {
        if (-not (Test-Path (Join-Path $RepoRoot "node_modules"))) {
            Write-Host "[ASK] Installing npm dependencies..." -ForegroundColor Yellow
            & npm ci
        }
        Write-Host "[ASK] Building ASK bundles (extension, CLI, MCP)..." -ForegroundColor Yellow
        & npm run package
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path $DistCli)) {
    throw "Expected compiled CLI at $DistCli. Run without -SkipBuild."
}

$Action = if ($Update) { "update" } else { "install" }
Write-Host "[ASK] Running unified '$Action' (preserves existing user state & migrates legacy config)..." -ForegroundColor Yellow
$InstallJson = & node $DistCli $Action --json
if ($LASTEXITCODE -ne 0) {
    throw "ASK $Action failed with exit code $LASTEXITCODE"
}
$InstallObj = $InstallJson | ConvertFrom-Json
Write-Host "[ASK] $($InstallObj.action.ToUpper()) v$($InstallObj.manifest.version) -> $($InstallObj.manifest.binDir)" -ForegroundColor Green

if ($AddToUserPath) {
    $BinDir = $InstallObj.manifest.binDir
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $Parts = ($UserPath -split ";") | Where-Object { $_ -ne "" }
    if ($Parts -notcontains $BinDir) {
        $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
        [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
        Write-Host "[ASK] Added $BinDir to User PATH (restart terminal to activate 'ask' globally)." -ForegroundColor Green
    } else {
        Write-Host "[ASK] $BinDir is already in User PATH." -ForegroundColor DarkGray
    }
}

if ($InstallVsix) {
    if (-not $VsixPath) {
        $LatestVsix = Get-ChildItem -Path $RepoRoot -Filter "ask-agent-supervision-kernel-*.vsix" |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $LatestVsix) {
            Push-Location $RepoRoot
            try {
                Write-Host "[ASK] Packaging VS Code extension (.vsix)..." -ForegroundColor Yellow
                & npm run vsix
            } finally {
                Pop-Location
            }
            $LatestVsix = Get-ChildItem -Path $RepoRoot -Filter "ask-agent-supervision-kernel-*.vsix" |
                Sort-Object LastWriteTime -Descending | Select-Object -First 1
        }
        if ($LatestVsix) { $VsixPath = $LatestVsix.FullName }
    }
    if ($VsixPath -and (Test-Path $VsixPath) -and (Get-Command "code" -ErrorAction SilentlyContinue)) {
        # Uninstall legacy pre-rename extension ID if present so there are no duplicate status-bar items
        $InstalledExts = (& code --list-extensions 2>$null)
        if ($InstalledExts -contains "ProjetResurgence.claude-opencode-usage-tracker") {
            Write-Host "[ASK] Removing legacy VS Code extension ID (ProjetResurgence.claude-opencode-usage-tracker)..." -ForegroundColor Yellow
            & code --uninstall-extension ProjetResurgence.claude-opencode-usage-tracker | Out-Null
        }
        Write-Host "[ASK] Installing VS Code extension from $VsixPath..." -ForegroundColor Yellow
        & code --install-extension $VsixPath --force
    } else {
        Write-Warning "Skipping VSIX install ('code' CLI or VSIX file not found)."
    }
}

if ($Profile) {
    $SyncArgs = @($DistCli, "kit", "sync", "--profile", $Profile)
    if ($PackPath) { $SyncArgs += @("--pack", $PackPath) }
    if ($TargetDir) { $SyncArgs += @("--target", $TargetDir) }
    Write-Host "[ASK] Syncing profile '$Profile'..." -ForegroundColor Yellow
    & node @SyncArgs
}

Write-Host "[ASK] Running installation diagnostics (doctor)..." -ForegroundColor Cyan
& node $DistCli doctor
