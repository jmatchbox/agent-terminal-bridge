Set-StrictMode -Version Latest

function Invoke-AtbMcpRegistrationProbe {
  param(
    [Parameter(Mandatory = $true)][string]$Command,
    [Parameter(Mandatory = $true)][object[]]$Arguments
  )

  $previousErrorActionPreference = $ErrorActionPreference
  try {
    # A missing registration is an expected non-zero result. Windows PowerShell
    # otherwise promotes native stderr to a terminating NativeCommandError when
    # the installer uses ErrorActionPreference=Stop.
    $ErrorActionPreference = 'Continue'
    $output = @(& $Command @Arguments 2>&1)
    $exitCode = $LASTEXITCODE
    return [pscustomobject]@{
      ExitCode = $exitCode
      Output = $output
    }
  } finally {
    $ErrorActionPreference = $previousErrorActionPreference
  }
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
    $output = @($probe.Output)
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
    $output = @($probe.Output)
    $exists = $probe.ExitCode -eq 0
    if ($exists -and ($output -join "`n") -notlike "*$ExecutablePath*") {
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
    $plan.Created = $true
    if ($registrationExitCode -ne 0) {
      throw "$($plan.Label) registration failed with exit code $registrationExitCode."
    }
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
