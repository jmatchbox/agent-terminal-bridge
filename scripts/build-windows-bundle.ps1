[CmdletBinding()]
param(
  [string]$OutputDirectory = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$packageFile = Join-Path $repoRoot "package.json"
$package = Get-Content -LiteralPath $packageFile -Raw | ConvertFrom-Json
$version = [string]$package.version
if ($version -notmatch '^\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$') {
  throw "package.json contains an invalid version: $version"
}

$releaseRoot = if ($OutputDirectory) {
  [System.IO.Path]::GetFullPath($OutputDirectory)
} else {
  Join-Path $repoRoot "release"
}

$bundleName = "agent-terminal-bridge-$version-windows"
$bundleDirectory = Join-Path $releaseRoot $bundleName
$zipPath = Join-Path $releaseRoot "$bundleName.zip"
$hashPath = "$zipPath.sha256"
$vsixName = "agent-terminal-bridge-$version.vsix"
$vsixPath = Join-Path $bundleDirectory $vsixName

function Assert-BundleOutputPath {
  param([string]$Path)

  $resolvedRoot = [System.IO.Path]::GetFullPath($releaseRoot).TrimEnd("\")
  $resolvedPath = [System.IO.Path]::GetFullPath($Path)
  $parent = [System.IO.Path]::GetDirectoryName($resolvedPath).TrimEnd("\")
  if ($parent -ne $resolvedRoot -or [System.IO.Path]::GetFileName($resolvedPath) -notlike "$bundleName*") {
    throw "Refusing to replace an unexpected output path: $resolvedPath"
  }
}

function Get-Sha256Hash {
  param([string]$Path)

  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    try {
      return ([System.BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace("-", "").ToLowerInvariant()
    } finally {
      $algorithm.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

foreach ($path in @($bundleDirectory, $zipPath, $hashPath)) {
  Assert-BundleOutputPath -Path $path
  if (Test-Path -LiteralPath $path) {
    Remove-Item -LiteralPath $path -Recurse -Force
  }
}

New-Item -ItemType Directory -Force -Path $bundleDirectory | Out-Null

Push-Location $repoRoot
try {
  & npm.cmd exec -- vsce package --skip-license --no-dependencies --out $vsixPath
  if ($LASTEXITCODE -ne 0) {
    throw "VSIX packaging failed with exit code $LASTEXITCODE."
  }
} finally {
  Pop-Location
}

Copy-Item -LiteralPath (Join-Path $repoRoot 'installer\execution-policy.ps1') -Destination $bundleDirectory
Copy-Item -LiteralPath (Join-Path $repoRoot 'installer\mcp-registration.ps1') -Destination $bundleDirectory

Copy-Item -LiteralPath (Join-Path $repoRoot "installer\install.cmd") -Destination $bundleDirectory
Copy-Item -LiteralPath (Join-Path $repoRoot "installer\install.ps1") -Destination $bundleDirectory

$mcpDirectory = Join-Path $bundleDirectory 'mcp'
New-Item -ItemType Directory -Force -Path $mcpDirectory | Out-Null
$mcpExecutable = Join-Path $mcpDirectory 'atb-mcp.exe'
& node (Join-Path $repoRoot 'scripts\build-mcp-standalone.mjs') $mcpExecutable
if ($LASTEXITCODE -ne 0) {
  throw "Standalone MCP build failed with exit code $LASTEXITCODE."
}

$skillDestinationRoot = Join-Path $bundleDirectory "skill"
New-Item -ItemType Directory -Force -Path $skillDestinationRoot | Out-Null
Copy-Item -LiteralPath (Join-Path $repoRoot "skills\agent-terminal-bridge") -Destination $skillDestinationRoot -Recurse

Compress-Archive -Path (Join-Path $bundleDirectory "*") -DestinationPath $zipPath -CompressionLevel Optimal
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'scripts\test-windows-installer.ps1') -BundleDirectory $bundleDirectory
if ($LASTEXITCODE -ne 0) {
  throw ('Windows installer tests failed with exit code {0}.' -f $LASTEXITCODE)
}

$hash = Get-Sha256Hash -Path $zipPath
Set-Content -LiteralPath $hashPath -Value "$hash  $([System.IO.Path]::GetFileName($zipPath))" -Encoding ascii

Write-Host ""
Write-Host "Windows installer bundle created:" -ForegroundColor Green
Write-Host $zipPath
Write-Host "SHA-256: $hash"
