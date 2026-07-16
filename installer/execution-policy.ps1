function ConvertTo-AtbExecutionPolicyMap {
  param([object[]]$ScopePolicies)

  $policies = @{}
  foreach ($scope in @("MachinePolicy", "UserPolicy", "Process", "CurrentUser", "LocalMachine")) {
    $policies[$scope] = "Undefined"
  }
  foreach ($entry in $ScopePolicies) {
    $scope = [string]$entry.Scope
    if ($policies.ContainsKey($scope)) {
      $policies[$scope] = [string]$entry.ExecutionPolicy
    }
  }
  return $policies
}

function Get-AtbExecutionPolicyAssessment {
  param([hashtable]$Policies)

  $effectiveScope = 'Default'
  $effectivePolicy = 'Restricted'
  foreach ($scope in @('MachinePolicy', 'UserPolicy', 'CurrentUser', 'LocalMachine')) {
    $policy = if ($Policies.ContainsKey($scope)) { [string]$Policies[$scope] } else { 'Undefined' }
    if ($policy -ne 'Undefined') {
      $effectiveScope = $scope
      $effectivePolicy = $policy
      break
    }
  }

  $allowed = $effectivePolicy -in @('RemoteSigned', 'Unrestricted', 'Bypass')
  $managed = $effectiveScope -in @('MachinePolicy', 'UserPolicy')
  return [pscustomobject]@{
    Allowed = $allowed
    CanSetCurrentUser = -not $allowed -and -not $managed
    EffectivePolicy = $effectivePolicy
    EffectiveScope = $effectiveScope
    Managed = $managed
  }
}

function Get-AtbExecutionPolicyState {
  $policies = ConvertTo-AtbExecutionPolicyMap -ScopePolicies @(Get-ExecutionPolicy -List)
  return [pscustomobject]@{
    Assessment = Get-AtbExecutionPolicyAssessment -Policies $policies
    Policies = $policies
  }
}

function Restore-AtbCurrentUserExecutionPolicy {
  param([string]$PreviousPolicy)

  Set-ExecutionPolicy -ExecutionPolicy $PreviousPolicy -Scope CurrentUser -Force -ErrorAction Stop
  if ([string](Get-ExecutionPolicy -Scope CurrentUser) -ne $PreviousPolicy) { throw 'Execution Policy rollback verification failed.' }
}

function Enable-AtbShellIntegrationExecutionPolicy {
  param([switch]$AcceptChange)

  $state = Get-AtbExecutionPolicyState
  if ($state.Assessment.Allowed) {
    Write-Host ('PowerShell Shell Integration prerequisite: {0} ({1}).' -f $state.Assessment.EffectivePolicy, $state.Assessment.EffectiveScope)
    return [pscustomobject]@{
      Changed = $false
      PreviousCurrentUserPolicy = [string]$state.Policies['CurrentUser']
    }
  }

  if (-not $state.Assessment.CanSetCurrentUser) {
    throw ('PowerShell Shell Integration is blocked by {0}={1}. Contact the policy administrator before installing Agent Terminal Bridge.' -f $state.Assessment.EffectiveScope, $state.Assessment.EffectivePolicy)
  }

  Write-Host ''
  Write-Warning ('VS Code cannot load PowerShell Shell Integration while the effective persistent Execution Policy is {0}.' -f $state.Assessment.EffectivePolicy)
  Write-Host 'Agent Terminal Bridge requires Shell Integration to capture terminal output.'
  Write-Host 'The installer can set CurrentUser Execution Policy to RemoteSigned.'
  Write-Host 'This allows local scripts and requires downloaded scripts to be signed or unblocked.'

  if (-not $AcceptChange) {
    if (-not [Environment]::UserInteractive) {
      throw 'Installation requires consent to set CurrentUser Execution Policy to RemoteSigned. Re-run with -AcceptExecutionPolicyChange.'
    }
    try {
      $choice = $Host.UI.PromptForChoice(
        'Enable PowerShell Shell Integration',
        'Set CurrentUser Execution Policy to RemoteSigned and continue?',
        @('&Yes', '&No'),
        1
      )
    } catch {
      throw 'The installer could not request Execution Policy consent. Re-run interactively or pass -AcceptExecutionPolicyChange.'
    }
    if ($choice -ne 0) {
      throw 'Installation cancelled because PowerShell Shell Integration could not be enabled.'
    }
  }

  $previousPolicy = [string]$state.Policies['CurrentUser']
  try {
    Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser -Force -ErrorAction Stop
    $updated = Get-AtbExecutionPolicyState
    if (-not $updated.Assessment.Allowed) {
      throw ('Execution Policy verification failed. Effective policy remains {0} ({1}).' -f $updated.Assessment.EffectivePolicy, $updated.Assessment.EffectiveScope)
    }
  } catch {
    try {
      Restore-AtbCurrentUserExecutionPolicy -PreviousPolicy $previousPolicy
    } catch {
      Write-Warning ('Execution Policy rollback failed: {0}' -f $_.Exception.Message)
    }
    throw
  }

  Write-Host 'CurrentUser Execution Policy is now RemoteSigned.' -ForegroundColor Green
  return [pscustomobject]@{
    Changed = $true
    PreviousCurrentUserPolicy = $previousPolicy
  }
}
