[CmdletBinding()]
param(
  [switch]$AcceptExecutionPolicyChange,
  [switch]$FileOnly,
  [string]$CodeCommand = ""
)

Set-StrictMode -Version Latest
$executionPolicyHelper = Join-Path $PSScriptRoot 'execution-policy.ps1'
if (-not (Test-Path -LiteralPath $executionPolicyHelper -PathType Leaf)) {
  throw 'The bundled Execution Policy helper is missing.'
}
. $executionPolicyHelper
$mcpRegistrationHelper = Join-Path $PSScriptRoot 'mcp-registration.ps1'
if (-not (Test-Path -LiteralPath $mcpRegistrationHelper -PathType Leaf)) {
  throw 'The bundled MCP registration helper is missing.'
}
. $mcpRegistrationHelper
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

function Assert-SafeMcpFilePath {
  param(
    [string]$Path,
    [string]$ExpectedParent,
    [switch]$Destination
  )

  $resolvedParent = [System.IO.Path]::GetFullPath($ExpectedParent).TrimEnd([char]92)
  $resolvedPath = [System.IO.Path]::GetFullPath($Path)
  $actualParent = [System.IO.Path]::GetDirectoryName($resolvedPath).TrimEnd([char]92)
  $leaf = [System.IO.Path]::GetFileName($resolvedPath)
  $validLeaf = if ($Destination) {
    $leaf -eq 'atb-mcp.exe'
  } else {
    $leaf -match '^\.atb-mcp\.(install|backup)-[a-f0-9-]+\.exe$'
  }
  if ($actualParent -ne $resolvedParent -or -not $validLeaf) {
    throw "Refusing to modify an unexpected MCP path: $resolvedPath"
  }
}

function Remove-SafeMcpFile {
  param([string]$Path, [string]$ExpectedParent, [switch]$Destination)

  Assert-SafeMcpFilePath -Path $Path -ExpectedParent $ExpectedParent -Destination:$Destination
  if (Test-Path -LiteralPath $Path) {
    Remove-Item -LiteralPath $Path -Force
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
$mcpSource = Join-Path $bundleRoot 'mcp\atb-mcp.exe'
if (-not (Test-Path -LiteralPath $mcpSource -PathType Leaf)) {
  throw 'The bundled MCP executable is missing.'
}

$userProfile = [Environment]::GetFolderPath("UserProfile")
if (-not $userProfile) {
  throw "The current user profile directory could not be resolved."
}

$transactionId = [guid]::NewGuid().ToString("D")
$code = Resolve-CodeCommand -RequestedCommand $CodeCommand
$mcpInstallRoot = Join-Path $userProfile '.agent-terminal-bridge\bin'
$mcpDestination = Join-Path $mcpInstallRoot 'atb-mcp.exe'
$mcpStaging = Join-Path $mcpInstallRoot ".atb-mcp.install-$transactionId.exe"
$mcpBackup = Join-Path $mcpInstallRoot ".atb-mcp.backup-$transactionId.exe"
$mcpActivated = $false
$mcpRegistrationPlans = @()
if (-not $FileOnly) {
  Assert-SafeMcpFilePath -Path $mcpDestination -ExpectedParent $mcpInstallRoot -Destination
  Assert-SafeMcpFilePath -Path $mcpStaging -ExpectedParent $mcpInstallRoot
  Assert-SafeMcpFilePath -Path $mcpBackup -ExpectedParent $mcpInstallRoot
  $mcpRegistrationPlans = @(Get-AtbMcpRegistrationPlans -ExecutablePath $mcpDestination)
}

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

  if (-not $FileOnly) {
    New-Item -ItemType Directory -Force -Path $mcpInstallRoot | Out-Null
    Copy-Item -LiteralPath $mcpSource -Destination $mcpStaging
    Unblock-File -LiteralPath $mcpStaging
    $mcpVersion = (& $mcpStaging --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $mcpVersion -notmatch '^agent-terminal-bridge-mcp ') {
      throw 'The staged MCP executable failed validation.'
    }
    if (Test-Path -LiteralPath $mcpDestination -PathType Leaf) {
      Move-Item -LiteralPath $mcpDestination -Destination $mcpBackup
    }
    Move-Item -LiteralPath $mcpStaging -Destination $mcpDestination
    $mcpActivated = $true
    Install-AtbMcpRegistrations -Plans $mcpRegistrationPlans
  }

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
  if (-not $FileOnly -and (Test-Path -LiteralPath $mcpBackup)) {
    Remove-SafeMcpFile -Path $mcpBackup -ExpectedParent $mcpInstallRoot
  }

  Write-Host ""
  Write-Host "Agent Terminal Bridge was installed successfully." -ForegroundColor Green
  Write-Host "Extension: $($vsixFiles[0].Name)"
  foreach ($installation in $skillInstallations) {
    Write-Host "$($installation.Label): $($installation.Destination)"
  }
  if ($FileOnly) {
    Write-Host 'MCP: skipped by -FileOnly'
  } else {
    Write-Host "MCP executable: $mcpDestination"
    foreach ($plan in $mcpRegistrationPlans) {
      Write-Host "$($plan.Label): registered"
    }
    if ($mcpRegistrationPlans.Count -eq 0) {
      Write-Warning 'Codex and Claude Code were not found; the MCP executable was installed but not registered.'
    }
  }
  Write-Host "Restart Codex or Claude Code if the skill does not appear immediately."
} catch {
  if (-not $FileOnly) {
    Remove-AtbCreatedMcpRegistrations -Plans $mcpRegistrationPlans
    if ($mcpActivated -and (Test-Path -LiteralPath $mcpDestination)) {
      Remove-SafeMcpFile -Path $mcpDestination -ExpectedParent $mcpInstallRoot -Destination
    }
    if (Test-Path -LiteralPath $mcpBackup) {
      Move-Item -LiteralPath $mcpBackup -Destination $mcpDestination
    }
    if (Test-Path -LiteralPath $mcpStaging) {
      Remove-SafeMcpFile -Path $mcpStaging -ExpectedParent $mcpInstallRoot
    }
  }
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
