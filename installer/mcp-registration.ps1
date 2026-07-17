Set-StrictMode -Version Latest

function Invoke-AtbMcpRegistrationProbe {
  param(
    [Parameter(Mandatory = $true)][string]$Command,
    [Parameter(Mandatory = $true)][object[]]$Arguments
  )

  $probeId = [guid]::NewGuid().ToString('D')
  $tempRoot = [System.IO.Path]::GetTempPath()
  $stdoutPath = Join-Path $tempRoot "atb-mcp-probe-$probeId.stdout"
  $stderrPath = Join-Path $tempRoot "atb-mcp-probe-$probeId.stderr"
  $ErrorActionPreference = 'Continue'
  try {
    # A missing registration is an expected non-zero result. Windows PowerShell
    # otherwise promotes native stderr to a terminating NativeCommandError when
    # the installer uses ErrorActionPreference=Stop.
    & $Command @Arguments 1> $stdoutPath 2> $stderrPath
    $exitCode = $LASTEXITCODE
    return [pscustomobject]@{
      ExitCode = $exitCode
      StandardOutput = @(Get-Content -LiteralPath $stdoutPath -ErrorAction SilentlyContinue)
      StandardError = @(Get-Content -LiteralPath $stderrPath -ErrorAction SilentlyContinue)
    }
  } finally {
    Remove-Item -LiteralPath $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
  }
}

function Test-AtbMissingMcpRegistration {
  param(
    [Parameter(Mandatory = $true)][object]$Probe
  )

  if ($Probe.ExitCode -eq 0) {
    return $false
  }
  $combined = (@($Probe.StandardOutput) + @($Probe.StandardError)) -join "`n"
  $serverName = [regex]::Escape('agent-terminal-bridge')
  return $combined -match "(?i)\bno\s+MCP\s+server\b[^\r\n]*$serverName" -or
    $combined -match "(?i)\bMCP\s+server\b[^\r\n]*$serverName[^\r\n]*\b(not found|does not exist|not configured)\b"
}

function Assert-AtbMcpProbeResult {
  param(
    [Parameter(Mandatory = $true)][object]$Probe,
    [Parameter(Mandatory = $true)][string]$Label
  )

  if ($Probe.ExitCode -eq 0 -or (Test-AtbMissingMcpRegistration -Probe $Probe)) {
    return
  }
  $detail = (@($Probe.StandardError) + @($Probe.StandardOutput)) -join ' '
  if (-not $detail) {
    $detail = 'No diagnostic output was returned.'
  }
  throw "$Label MCP registration could not be checked (exit code $($Probe.ExitCode)): $detail"
}

function Test-AtbOutputContainsExecutablePath {
  param(
    [Parameter(Mandatory = $true)][string]$Output,
    [Parameter(Mandatory = $true)][string]$ExecutablePath
  )

  return $Output.IndexOf(
    $ExecutablePath,
    [System.StringComparison]::OrdinalIgnoreCase
  ) -ge 0
}

function Get-AtbMcpRegistrationPlans {
  param([Parameter(Mandatory = $true)][string]$ExecutablePath)

  $plans = @()
  $codex = Get-Command 'codex' -ErrorAction SilentlyContinue
  if ($codex) {
    Write-Host 'Checking existing Codex MCP registration...'
    $probe = Invoke-AtbMcpRegistrationProbe `
      -Command $codex.Source `
      -Arguments @('mcp', 'get', 'agent-terminal-bridge', '--json')
    Assert-AtbMcpProbeResult -Probe $probe -Label 'Codex'
    $output = @($probe.StandardOutput)
    $exists = $probe.ExitCode -eq 0
    if ($exists) {
      try {
        $configuration = ($output -join "`n") | ConvertFrom-Json
        $registeredCommand = [string]$configuration.transport.command
      } catch {
        throw [System.InvalidOperationException]::new(
          'The existing Codex MCP registration could not be validated.',
          $_.Exception
        )
      }
      if (-not $registeredCommand -or
          [System.IO.Path]::GetFullPath($registeredCommand) -ne [System.IO.Path]::GetFullPath($ExecutablePath)) {
        throw 'Codex already has a different agent-terminal-bridge MCP registration.'
      }
    }
    $plans += [pscustomobject]@{
      Label = 'Codex MCP server'
      Command = $codex.Source
      AddArguments = @('mcp', 'add', 'agent-terminal-bridge', '--', $ExecutablePath)
      RemoveArguments = @('mcp', 'remove', 'agent-terminal-bridge')
      Existing = $exists
      Created = $false
    }
  }

  $claude = Get-Command 'claude' -ErrorAction SilentlyContinue
  if ($claude) {
    Write-Host 'Checking existing Claude Code MCP registration...'
    $probe = Invoke-AtbMcpRegistrationProbe `
      -Command $claude.Source `
      -Arguments @('mcp', 'get', 'agent-terminal-bridge')
    Assert-AtbMcpProbeResult -Probe $probe -Label 'Claude Code'
    $output = @($probe.StandardOutput)
    $exists = $probe.ExitCode -eq 0
    if ($exists -and -not (Test-AtbOutputContainsExecutablePath `
        -Output ($output -join "`n") `
        -ExecutablePath $ExecutablePath)) {
      throw 'Claude Code already has a different agent-terminal-bridge MCP registration.'
    }
    $plans += [pscustomobject]@{
      Label = 'Claude Code MCP server'
      Command = $claude.Source
      AddArguments = @(
        'mcp', 'add', '--transport', 'stdio', '--scope', 'user',
        'agent-terminal-bridge', '--', $ExecutablePath
      )
      RemoveArguments = @('mcp', 'remove', 'agent-terminal-bridge')
      Existing = $exists
      Created = $false
    }
  }

  return $plans
}

function Install-AtbMcpRegistrations {
  param(
    [Parameter(Mandatory = $true)]
    [AllowEmptyCollection()]
    [object[]]$Plans
  )

  foreach ($plan in $Plans) {
    if ($plan.Existing) {
      Write-Host "$($plan.Label) is already registered."
      continue
    }
    Write-Host "Registering $($plan.Label)..."
    & $plan.Command @($plan.AddArguments)
    $registrationExitCode = $LASTEXITCODE
    if ($registrationExitCode -ne 0) {
      throw "$($plan.Label) registration failed with exit code $registrationExitCode."
    }
    $plan.Created = $true
  }
}

function Remove-AtbCreatedMcpRegistrations {
  param(
    [Parameter(Mandatory = $true)]
    [AllowEmptyCollection()]
    [object[]]$Plans
  )

  for ($index = $Plans.Count - 1; $index -ge 0; $index -= 1) {
    $plan = $Plans[$index]
    if (-not $plan.Created) {
      continue
    }
    & $plan.Command @($plan.RemoveArguments)
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "$($plan.Label) rollback failed with exit code $LASTEXITCODE."
    }
    $plan.Created = $false
  }
}
