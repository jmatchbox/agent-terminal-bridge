[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BridgePath,
  [Parameter(Mandatory = $true)]
  [string]$DraftPath,
  [ValidateRange(1, 300)]
  [int]$LifetimeSeconds = 240
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$bridge = [System.IO.Path]::GetFullPath($BridgePath)
$requests = Join-Path $bridge 'requests'
$responses = Join-Path $bridge 'responses'
$runtimeReadme = Join-Path $bridge 'README.md'
$draft = [System.IO.Path]::GetFullPath($DraftPath)

if (-not (Test-Path -LiteralPath $runtimeReadme -PathType Leaf)) {
  throw 'The Extension-created runtime README is missing.'
}
if ([System.IO.Path]::GetDirectoryName($draft) -ne [System.IO.Path]::GetFullPath($requests)) {
  throw 'The request draft must be inside the runtime requests directory.'
}
$draftName = [System.IO.Path]::GetFileName($draft)
if ($draftName -notmatch '^(req-[A-Za-z0-9_-]{1,116})\.draft\.tmp$') {
  throw 'The request draft filename is invalid.'
}
$requestId = $Matches[1]
$temporary = $null

try {
  $draftDocument = Get-Content -LiteralPath $draft -Raw | ConvertFrom-Json
  if ([string]$draftDocument.requestId -ne $requestId) {
    throw 'requestId must match the draft filename.'
  }
  if (-not ($draftDocument.terminalId -is [string]) -or -not $draftDocument.terminalId) {
    throw 'terminalId is required.'
  }
  if (-not ($draftDocument.text -is [string]) -or -not $draftDocument.text.Trim()) {
    throw 'Request text is required.'
  }
  if (-not ($draftDocument.reason -is [string]) -or -not $draftDocument.reason.Trim()) {
    throw 'Request reason is required.'
  }
  if ($draftDocument.suggestedMode -notin @('pasteOnly', 'run')) {
    throw 'suggestedMode must be pasteOnly or run.'
  }
  if ($draftDocument.suggestedMode -eq 'pasteOnly' -and $draftDocument.text -match "`r|`n") {
    throw 'Multiline text cannot use Paste Only.'
  }

  $final = Join-Path $requests "$requestId.json"
  $response = Join-Path $responses "$requestId.json"
  if ((Test-Path -LiteralPath $final) -or (Test-Path -LiteralPath $response)) {
    throw 'A request or response with this requestId already exists.'
  }

  $createdAt = [DateTime]::UtcNow
  $document = [ordered]@{
    version = 1
    requestId = $requestId
    terminalId = [string]$draftDocument.terminalId
    operation = 'sendText'
    text = [string]$draftDocument.text
    suggestedMode = [string]$draftDocument.suggestedMode
    reason = [string]$draftDocument.reason
    createdAt = $createdAt.ToString('o')
    expiresAt = $createdAt.AddSeconds($LifetimeSeconds).ToString('o')
  }
  $temporary = "$final.$PID.$([guid]::NewGuid().ToString('D')).tmp"
  $json = $document | ConvertTo-Json
  [System.IO.File]::WriteAllText($temporary, "$json`n", [System.Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $temporary -Destination $final
  $temporary = $null

  if (-not (Test-Path -LiteralPath $final -PathType Leaf)) {
    throw 'Atomic request publication verification failed.'
  }
  Remove-Item -LiteralPath $draft -Force
  Write-Output $final
} finally {
  if ($null -ne $temporary -and (Test-Path -LiteralPath $temporary)) {
    Remove-Item -LiteralPath $temporary -Force
  }
  if (Test-Path -LiteralPath $draft) {
    Remove-Item -LiteralPath $draft -Force
  }
}
