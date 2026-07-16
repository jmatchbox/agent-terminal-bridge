[CmdletBinding()]
param(
  [switch]$AcceptExecutionPolicyChange,
  [string]$CodeCommand = ""
)

Set-StrictMode -Version Latest
$executionPolicyHelper = Join-Path $PSScriptRoot 'execution-policy.ps1'
if (-not (Test-Path -LiteralPath $executionPolicyHelper -PathType Leaf)) {
  throw 'The bundled Execution Policy helper is missing.'
}
. $executionPolicyHelper
$ErrorActionPreference = "Stop"

function Resolve-CodeCommand {
  param([string]$RequestedCommand)

  if ($RequestedCommand) {
    $requested = Get-Command $RequestedCommand -ErrorAction SilentlyContinue
    if (-not $requested) {
      throw "VS Code command was not found: $RequestedCommand"
    }
    return $requested.Source
  }

  foreach ($name in @("code.cmd", "code")) {
    $command = Get-Command $name -ErrorAction SilentlyContinue
    if ($command) {
      return $command.Source
    }
  }

  $candidates = @(
    (Join-Path $env:LOCALAPPDATA "Programs\Microsoft VS Code\bin\code.cmd"),
    (Join-Path $env:ProgramFiles "Microsoft VS Code\bin\code.cmd")
  )

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }

  throw "VS Code was not found. Install VS Code, then run install.cmd again."
}

function Assert-SafeTransientPath {
  param(
    [string]$Path,
    [string]$ExpectedParent
  )

  $resolvedParent = [System.IO.Path]::GetFullPath($ExpectedParent).TrimEnd("\")
  $resolvedPath = [System.IO.Path]::GetFullPath($Path)
  $actualParent = [System.IO.Path]::GetDirectoryName($resolvedPath).TrimEnd("\")
  $leaf = [System.IO.Path]::GetFileName($resolvedPath)

  if ($actualParent -ne $resolvedParent -or $leaf -notmatch '^\.agent-terminal-bridge\.(install|backup)-[a-f0-9-]+$') {
    throw "Refusing to modify an unexpected transient path: $resolvedPath"
  }
}

function Remove-SafeTransientPath {
  param(
    [string]$Path,
    [string]$ExpectedParent
  )

  Assert-SafeTransientPath -Path $Path -ExpectedParent $ExpectedParent
  if (Test-Path -LiteralPath $Path) {
    Remove-Item -LiteralPath $Path -Recurse -Force
  }
}

$bundleRoot = $PSScriptRoot
$vsixFiles = @(Get-ChildItem -LiteralPath $bundleRoot -Filter "*.vsix" -File)
if ($vsixFiles.Count -ne 1) {
  throw "The bundle must contain exactly one VSIX file. Found: $($vsixFiles.Count)"
}

$skillSource = Join-Path $bundleRoot "skill\agent-terminal-bridge"
$sourceSkillFile = Join-Path $skillSource "SKILL.md"
$sourceMetadataFile = Join-Path $skillSource "agents\openai.yaml"
if (-not (Test-Path -LiteralPath $sourceSkillFile -PathType Leaf) -or
    -not (Test-Path -LiteralPath $sourceMetadataFile -PathType Leaf)) {
  throw "The bundled Agent Terminal Bridge skill is incomplete."
}

$userProfile = [Environment]::GetFolderPath("UserProfile")
if (-not $userProfile) {
  throw "The current user profile directory could not be resolved."
}

$transactionId = [guid]::NewGuid().ToString("D")
$code = Resolve-CodeCommand -RequestedCommand $CodeCommand

$skillInstallations = @(
  [pscustomobject]@{
    Label = "Codex user skill"
    Root = Join-Path $userProfile ".agents\skills"
    Destination = Join-Path $userProfile ".agents\skills\agent-terminal-bridge"
    Staging = Join-Path $userProfile ".agents\skills\.agent-terminal-bridge.install-$transactionId"
    Backup = Join-Path $userProfile ".agents\skills\.agent-terminal-bridge.backup-$transactionId"
    HadExisting = $false
    Activated = $false
  },
  [pscustomobject]@{
    Label = "Claude Code user skill"
    Root = Join-Path $userProfile ".claude\skills"
    Destination = Join-Path $userProfile ".claude\skills\agent-terminal-bridge"
    Staging = Join-Path $userProfile ".claude\skills\.agent-terminal-bridge.install-$transactionId"
    Backup = Join-Path $userProfile ".claude\skills\.agent-terminal-bridge.backup-$transactionId"
    HadExisting = $false
    Activated = $false
  }
)

foreach ($installation in $skillInstallations) {
  Assert-SafeTransientPath -Path $installation.Staging -ExpectedParent $installation.Root
  Assert-SafeTransientPath -Path $installation.Backup -ExpectedParent $installation.Root
}

$policyChange = $null
try {
  $policyChange = Enable-AtbShellIntegrationExecutionPolicy -AcceptChange:$AcceptExecutionPolicyChange

  foreach ($installation in $skillInstallations) {
    New-Item -ItemType Directory -Force -Path $installation.Root | Out-Null
    Copy-Item -LiteralPath $skillSource -Destination $installation.Staging -Recurse
    Get-ChildItem -LiteralPath (Join-Path $installation.Staging 'scripts') -Filter '*.ps1' -File |
      Unblock-File

    if (-not (Test-Path -LiteralPath (Join-Path $installation.Staging "SKILL.md") -PathType Leaf)) {
      throw "$($installation.Label) staging validation failed."
    }

    $installation.HadExisting = Test-Path -LiteralPath $installation.Destination
    if ($installation.HadExisting) {
      Move-Item -LiteralPath $installation.Destination -Destination $installation.Backup
    }

    Move-Item -LiteralPath $installation.Staging -Destination $installation.Destination
    $installation.Activated = $true
  }

  Write-Host "Installing VS Code extension from $($vsixFiles[0].Name)..."
  & $code --install-extension $vsixFiles[0].FullName --force
  if ($LASTEXITCODE -ne 0) {
    throw "VS Code extension installation failed with exit code $LASTEXITCODE."
  }

  foreach ($installation in $skillInstallations) {
    if (Test-Path -LiteralPath $installation.Backup) {
      Remove-SafeTransientPath -Path $installation.Backup -ExpectedParent $installation.Root
    }
  }

  Write-Host ""
  Write-Host "Agent Terminal Bridge was installed successfully." -ForegroundColor Green
  Write-Host "Extension: $($vsixFiles[0].Name)"
  foreach ($installation in $skillInstallations) {
    Write-Host "$($installation.Label): $($installation.Destination)"
  }
  Write-Host "Restart Codex or Claude Code if the skill does not appear immediately."
} catch {
  foreach ($installation in $skillInstallations) {
    if ($installation.Activated -and (Test-Path -LiteralPath $installation.Destination)) {
      Remove-Item -LiteralPath $installation.Destination -Recurse -Force
    }

    if (Test-Path -LiteralPath $installation.Backup) {
      Move-Item -LiteralPath $installation.Backup -Destination $installation.Destination
    }

    if (Test-Path -LiteralPath $installation.Staging) {
      Remove-SafeTransientPath -Path $installation.Staging -ExpectedParent $installation.Root
    }
  }

  if ($null -ne $policyChange -and $policyChange.Changed) {
    try {
      Restore-AtbCurrentUserExecutionPolicy -PreviousPolicy $policyChange.PreviousCurrentUserPolicy
    } catch {
      Write-Warning ('Execution Policy rollback failed: {0}' -f $_.Exception.Message)
    }
  }

  throw
}
