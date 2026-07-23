[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BundleDirectory,
  [string]$McpRegistrationHelper = ''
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
$packageFile = Join-Path $PSScriptRoot '..\package.json'
$packageVersion = [string]((Get-Content -LiteralPath $packageFile -Raw | ConvertFrom-Json).version)
$policyHelper = Join-Path $bundle 'execution-policy.ps1'
$mcpRegistrationHelper = if ($McpRegistrationHelper) {
  [System.IO.Path]::GetFullPath($McpRegistrationHelper)
} else {
  Join-Path $bundle 'mcp-registration.ps1'
}
$publishHelper = Join-Path $bundle 'skill\agent-terminal-bridge\scripts\publish-request.ps1'
$waitHelper = Join-Path $bundle 'skill\agent-terminal-bridge\scripts\wait-response.ps1'
$mcpExecutable = Join-Path $bundle 'mcp\atb-mcp.exe'
foreach ($path in @($policyHelper, $mcpRegistrationHelper, $publishHelper, $waitHelper, $mcpExecutable)) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    throw "Missing Windows bundle helper: $path"
  }
}

$mcpVersion = (& $mcpExecutable --version).Trim()
if ($LASTEXITCODE -ne 0) {
  throw "Bundled MCP executable failed with exit code $LASTEXITCODE."
}
Assert-Equal "agent-terminal-bridge-mcp $packageVersion" $mcpVersion 'Bundled MCP version is invalid.'

. $policyHelper
. $mcpRegistrationHelper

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
  $fakeBin = Join-Path $testRoot 'fake-bin'
  New-Item -ItemType Directory -Force -Path $fakeBin | Out-Null
  $fakeLog = Join-Path $testRoot 'mcp.log'
  $fakeCodex = Join-Path $fakeBin 'codex.cmd'
  $fakeCodexLines = @(
    '@echo off',
    'rem Regression tripwire: registration discovery must not call the slow mcp list command.',
    'if "%1"=="mcp" if "%2"=="list" exit /b 99',
    'if "%1"=="mcp" if "%2"=="get" if "%ATB_FAKE_MCP_MODE%"=="broken-get" goto broken_get',
    'if "%1"=="mcp" if "%2"=="get" if "%ATB_FAKE_MCP_MODE%"=="existing-with-warning" goto existing_get',
    'if "%1"=="mcp" if "%2"=="get" goto missing_get',
    'if "%1"=="mcp" if "%2"=="add" if "%ATB_FAKE_MCP_MODE%"=="add-fail" exit /b 7',
    ('echo %*>>"{0}"' -f $fakeLog),
    'exit /b 0',
    ':broken_get',
    'echo MCP configuration is unreadable. 1>&2',
    'exit /b 2',
    ':existing_get',
    'echo Update available. 1>&2',
    'echo {"transport":{"command":"C:\\Users\\test\\.agent-terminal-bridge\\bin\\atb-mcp.exe"}}',
    'exit /b 0',
    ':missing_get',
    "echo Error: No MCP server named 'agent-terminal-bridge' found. 1>&2",
    'exit /b 1'
  )
  [System.IO.File]::WriteAllText(
    $fakeCodex,
    ($fakeCodexLines -join "`r`n") + "`r`n",
    [System.Text.Encoding]::ASCII
  )
  $previousPath = $env:PATH
  $previousFakeMcpMode = $env:ATB_FAKE_MCP_MODE
  try {
    $env:PATH = $fakeBin
    $env:ATB_FAKE_MCP_MODE = ''
    $plans = @(Get-AtbMcpRegistrationPlans -ExecutablePath 'C:\Users\test\.agent-terminal-bridge\bin\atb-mcp.exe')
    Assert-Equal 1 $plans.Count 'Exactly one fake MCP client must be detected.'
    Install-AtbMcpRegistrations -Plans $plans
    Assert-Equal $true $plans[0].Created 'MCP registration must be tracked for rollback.'
    Remove-AtbCreatedMcpRegistrations -Plans $plans
    Assert-Equal $false $plans[0].Created 'MCP rollback must clear the created marker.'
    $registrationLog = Get-Content -LiteralPath $fakeLog -Raw
    if ($registrationLog -notmatch 'mcp add agent-terminal-bridge' -or
        $registrationLog -notmatch 'mcp remove agent-terminal-bridge') {
      throw 'MCP add/remove commands were not issued as expected.'
    }

    $env:ATB_FAKE_MCP_MODE = 'existing-with-warning'
    $existingPlans = @(Get-AtbMcpRegistrationPlans -ExecutablePath 'C:\Users\test\.agent-terminal-bridge\bin\atb-mcp.exe')
    Assert-Equal $true $existingPlans[0].Existing 'Probe stderr must not corrupt valid Codex JSON stdout.'

    $env:ATB_FAKE_MCP_MODE = 'broken-get'
    $brokenProbe = Invoke-AtbMcpRegistrationProbe `
      -Command $fakeCodex `
      -Arguments @('mcp', 'get', 'agent-terminal-bridge', '--json')
    Assert-Equal 2 $brokenProbe.ExitCode 'The fake broken probe must return its native exit code.'
    Assert-Equal $true (
      ($brokenProbe.StandardError -join "`n") -like '*configuration is unreadable*'
    ) 'The probe must capture native stderr separately.'
    $probeFailedClosed = $false
    $probeFailureMessage = ''
    try {
      $null = Get-AtbMcpRegistrationPlans -ExecutablePath 'C:\Users\test\.agent-terminal-bridge\bin\atb-mcp.exe'
    } catch {
      $probeFailureMessage = $_.Exception.Message
      $probeFailedClosed = $probeFailureMessage -like '*could not be checked*'
    }
    if (-not $probeFailedClosed) {
      throw "Unexpected MCP probe failures must fail closed. Observed: $probeFailureMessage"
    }

    $env:ATB_FAKE_MCP_MODE = ''
    $failedAddPlans = @(Get-AtbMcpRegistrationPlans -ExecutablePath 'C:\Users\test\.agent-terminal-bridge\bin\atb-mcp.exe')
    $env:ATB_FAKE_MCP_MODE = 'add-fail'
    try {
      Install-AtbMcpRegistrations -Plans $failedAddPlans
      throw 'A failed MCP add command must terminate installation.'
    } catch {
      if ($_.Exception.Message -notlike '*registration failed with exit code 7*') {
        throw
      }
    }
    Assert-Equal $false $failedAddPlans[0].Created 'A failed add must not be removed as a created registration.'

    $literalPath = 'C:\Users\Test [1]\.agent-terminal-bridge\bin\atb-mcp.exe'
    Assert-Equal $true (
      Test-AtbOutputContainsExecutablePath -Output "Command: $literalPath" -ExecutablePath $literalPath
    ) 'Executable path matching must treat wildcard characters literally.'
  } finally {
    $env:PATH = $previousPath
    $env:ATB_FAKE_MCP_MODE = $previousFakeMcpMode
  }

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
