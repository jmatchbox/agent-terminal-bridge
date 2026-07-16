[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BridgePath,
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^req-[A-Za-z0-9_-]{1,116}$')]
  [string]$RequestId,
  [ValidateRange(0, 30)]
  [int]$WaitSeconds = 20
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$bridge = [System.IO.Path]::GetFullPath($BridgePath)
if (-not (Test-Path -LiteralPath (Join-Path $bridge 'README.md') -PathType Leaf)) {
  throw 'The Extension-created runtime README is missing.'
}
$response = Join-Path (Join-Path $bridge 'responses') "$RequestId.json"
$deadline = [DateTime]::UtcNow.AddSeconds($WaitSeconds)
do {
  if (Test-Path -LiteralPath $response -PathType Leaf) {
    Get-Content -LiteralPath $response -Raw
    return
  }
  if ([DateTime]::UtcNow -ge $deadline) {
    break
  }
  Start-Sleep -Milliseconds 250
} while ($true)

[ordered]@{ status = 'pending'; requestId = $RequestId } | ConvertTo-Json -Compress
