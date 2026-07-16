[CmdletBinding()]
param(
  [ValidateSet("patch", "minor", "major")]
  [string]$Bump = "patch",
  [string]$Remote = "origin",
  [string]$Branch = "main",
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Invoke-CheckedCommand {
  param(
    [string]$Command,
    [string[]]$Arguments
  )

  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command failed with exit code $LASTEXITCODE."
  }
}

function Get-NextVersion {
  param(
    [string]$CurrentVersion,
    [string]$RequestedBump
  )

  if ($CurrentVersion -notmatch '^(\d+)\.(\d+)\.(\d+)$') {
    throw "Only stable semantic versions are supported: $CurrentVersion"
  }

  $major = [int]$Matches[1]
  $minor = [int]$Matches[2]
  $patch = [int]$Matches[3]

  switch ($RequestedBump) {
    "major" { return "$($major + 1).0.0" }
    "minor" { return "$major.$($minor + 1).0" }
    "patch" { return "$major.$minor.$($patch + 1)" }
  }
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
Push-Location $repoRoot
try {
  $currentBranch = (& git branch --show-current).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $currentBranch) {
    throw "The current Git branch could not be determined."
  }
  if ($currentBranch -ne $Branch) {
    throw "Releases must run from '$Branch'. Current branch: '$currentBranch'."
  }

  $status = @(& git status --porcelain --untracked-files=all)
  if ($LASTEXITCODE -ne 0) {
    throw "git status failed."
  }
  if ($status.Count -gt 0) {
    throw "The worktree must be clean before release.`n$($status -join "`n")"
  }

  Invoke-CheckedCommand -Command "git" -Arguments @("fetch", "--quiet", $Remote, $Branch)

  & git show-ref --verify --quiet "refs/remotes/$Remote/$Branch"
  if ($LASTEXITCODE -ne 0) {
    throw "Remote branch was not found: $Remote/$Branch"
  }

  $behind = [int]((& git rev-list --count "HEAD..$Remote/$Branch").Trim())
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to compare the local branch with $Remote/$Branch."
  }
  if ($behind -gt 0) {
    throw "The local branch is behind $Remote/$Branch by $behind commit(s). Pull or rebase first."
  }

  $package = Get-Content -LiteralPath (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json
  $nextVersion = Get-NextVersion -CurrentVersion ([string]$package.version) -RequestedBump $Bump
  $tag = "v$nextVersion"

  & git show-ref --verify --quiet "refs/tags/$tag"
  if ($LASTEXITCODE -eq 0) {
    throw "Local tag already exists: $tag"
  }

  & git ls-remote --exit-code --tags $Remote "refs/tags/$tag" *> $null
  $remoteTagResult = $LASTEXITCODE
  if ($remoteTagResult -eq 0) {
    throw "Remote tag already exists: $tag"
  }
  if ($remoteTagResult -ne 2) {
    throw "Unable to check whether remote tag $tag exists."
  }

  Invoke-CheckedCommand -Command "npm.cmd" -Arguments @("run", "check")

  if ($DryRun) {
    Write-Host ""
    Write-Host "Release dry-run passed." -ForegroundColor Green
    Write-Host "Current version: $($package.version)"
    Write-Host "Next version: $nextVersion"
    Write-Host "Tag: $tag"
    Write-Host "No commit, tag, or push was performed."
    return
  }

  Invoke-CheckedCommand -Command "npm.cmd" -Arguments @("version", $Bump, "--message", "Release v%s")

  $publishedVersion = [string]((Get-Content -LiteralPath (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version)
  if ($publishedVersion -ne $nextVersion) {
    throw "npm version produced $publishedVersion; expected $nextVersion."
  }

  & git push --atomic $Remote "HEAD:refs/heads/$Branch" "refs/tags/$tag"
  if ($LASTEXITCODE -ne 0) {
    throw "Atomic push failed. The release commit and tag remain local; the remote was not partially updated."
  }

  Write-Host ""
  Write-Host "Release $tag was pushed successfully." -ForegroundColor Green
  Write-Host "GitHub Actions will build and publish the Windows and Linux installer bundles."
} finally {
  Pop-Location
}
