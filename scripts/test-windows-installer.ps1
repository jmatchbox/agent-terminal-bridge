[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BundleDirectory
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-Equal {
  param($Expected, $Actual, [string]$Message)

  if ($Expected -ne $Actual) {
    throw "$Message Expected=$Expected Actual=$Actual"
  }
}

$bundle = [System.IO.Path]::GetFullPath($BundleDirectory)
$policyHelper = Join-Path $bundle 'execution-policy.ps1'
$publishHelper = Join-Path $bundle 'skill\agent-terminal-bridge\scripts\publish-request.ps1'
$waitHelper = Join-Path $bundle 'skill\agent-terminal-bridge\scripts\wait-response.ps1'
foreach ($path in @($policyHelper, $publishHelper, $waitHelper)) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    throw "Missing Windows bundle helper: $path"
  }
}

. $policyHelper

$allUndefined = Get-AtbExecutionPolicyAssessment -Policies @{
  MachinePolicy = 'Undefined'; UserPolicy = 'Undefined'; CurrentUser = 'Undefined'; LocalMachine = 'Undefined'
}
Assert-Equal $false $allUndefined.Allowed 'Undefined policies must fail closed.'
Assert-Equal $true $allUndefined.CanSetCurrentUser 'Undefined policies should allow a CurrentUser repair.'
Assert-Equal 'Restricted' $allUndefined.EffectivePolicy 'Undefined Windows PowerShell policy must resolve to Restricted.'

$currentUserAllowed = Get-AtbExecutionPolicyAssessment -Policies @{
  MachinePolicy = 'Undefined'; UserPolicy = 'Undefined'; CurrentUser = 'RemoteSigned'; LocalMachine = 'Restricted'
}
Assert-Equal $true $currentUserAllowed.Allowed 'CurrentUser RemoteSigned must override LocalMachine.'

$managedBlocked = Get-AtbExecutionPolicyAssessment -Policies @{
  MachinePolicy = 'Restricted'; UserPolicy = 'Undefined'; CurrentUser = 'RemoteSigned'; LocalMachine = 'RemoteSigned'
}
Assert-Equal $false $managedBlocked.Allowed 'MachinePolicy Restricted must block installation.'
Assert-Equal $false $managedBlocked.CanSetCurrentUser 'Managed policy must not be overwritten.'

$allSigned = Get-AtbExecutionPolicyAssessment -Policies @{
  MachinePolicy = 'Undefined'; UserPolicy = 'Undefined'; CurrentUser = 'AllSigned'; LocalMachine = 'Undefined'
}
Assert-Equal $false $allSigned.Allowed 'AllSigned cannot guarantee the VS Code integration script will load.'

$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('.agent-terminal-bridge.windows-test-' + [guid]::NewGuid().ToString('D'))
try {
  $bridge = Join-Path $testRoot '.agent-terminal'
  $requests = Join-Path $bridge 'requests'
  $responses = Join-Path $bridge 'responses'
  New-Item -ItemType Directory -Force -Path $requests, $responses | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $bridge 'README.md'), "runtime`n", [System.Text.UTF8Encoding]::new($false))

  $requestId = 'req-windows-installer-test'
  $draft = Join-Path $requests "$requestId.draft.tmp"
  $draftDocument = [ordered]@{
    requestId = $requestId
    terminalId = '12345678-1234-4234-8234-123456789abc'
    text = 'Get-Date'
    suggestedMode = 'run'
    reason = 'Verify the bundled Windows request publisher.'
  } | ConvertTo-Json
  [System.IO.File]::WriteAllText($draft, $draftDocument, [System.Text.UTF8Encoding]::new($false))

  $published = & $publishHelper -BridgePath $bridge -DraftPath $draft -LifetimeSeconds 60
  $final = Join-Path $requests "$requestId.json"
  Assert-Equal $final $published 'Publisher must report the final request path.'
  Assert-Equal $true (Test-Path -LiteralPath $final -PathType Leaf) 'Publisher must create the final JSON file.'
  Assert-Equal $false (Test-Path -LiteralPath $draft) 'Publisher must remove the draft after success.'
  $request = Get-Content -LiteralPath $final -Raw | ConvertFrom-Json
  Assert-Equal 1 $request.version 'Published request version is invalid.'
  Assert-Equal $requestId $request.requestId 'Published requestId is invalid.'

  $pending = & $waitHelper -BridgePath $bridge -RequestId $requestId -WaitSeconds 0 | ConvertFrom-Json
  Assert-Equal 'pending' $pending.status 'Missing response must return pending without blocking.'

  $responsePath = Join-Path $responses "$requestId.json"
  [System.IO.File]::WriteAllText($responsePath, '{"version":1,"decision":"run"}', [System.Text.UTF8Encoding]::new($false))
  $response = & $waitHelper -BridgePath $bridge -RequestId $requestId -WaitSeconds 1 | ConvertFrom-Json
  Assert-Equal 'run' $response.decision 'Existing response must be returned immediately.'
} finally {
  if (Test-Path -LiteralPath $testRoot) {
    Remove-Item -LiteralPath $testRoot -Recurse -Force
  }
}

Write-Host 'Windows installer and ATB skill helper tests passed.' -ForegroundColor Green
