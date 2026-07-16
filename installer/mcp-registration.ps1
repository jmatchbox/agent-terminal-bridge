Set-StrictMode -Version Latest

function Get-AtbMcpRegistrationPlans {
  param([Parameter(Mandatory = $true)][string]$ExecutablePath)

  $plans = @()
  $codex = Get-Command 'codex' -ErrorAction SilentlyContinue
  if ($codex) {
    & $codex.Source mcp list --json *> $null
    if ($LASTEXITCODE -ne 0) {
      throw 'Codex MCP configuration could not be read.'
    }
    $output = @(& $codex.Source mcp get agent-terminal-bridge --json 2>&1)
    $exists = $LASTEXITCODE -eq 0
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
    & $claude.Source mcp list *> $null
    if ($LASTEXITCODE -ne 0) {
      throw 'Claude Code MCP configuration could not be read.'
    }
    $output = @(& $claude.Source mcp get agent-terminal-bridge 2>&1)
    $exists = $LASTEXITCODE -eq 0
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
      continue
    }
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
