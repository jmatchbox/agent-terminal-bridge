# Phase 0 Manual Test Guide

Phase 0 validates whether VS Code's stable terminal shell execution API can continuously capture interactive SSH output. It does not write files under `.agent-terminal/` and does not implement Agent requests.

## Prerequisites

- VS Code 1.128 or newer.
- Node.js 24 LTS and npm.
- A shell with VS Code shell integration enabled.
- A disposable SSH host for SSH tests. Do not use production BMCs or hosts containing sensitive data.
- Run `npm install`, then `npm run check`.

## Start the Extension Development Host

1. Open this repository in VS Code.
2. Press `F5` and select `Run Agent Terminal Bridge`.
3. In the Extension Development Host, open the Output panel.
4. Select `Agent Terminal Bridge: Raw` or `Agent Terminal Bridge: Sanitized` from the channel list.

Each captured chunk is written as one JSON line. The raw channel preserves escape bytes as JSON escapes; the sanitized channel removes common ANSI CSI, OSC, and two-character escape sequences.

## Basic PowerShell capture

1. Open a PowerShell terminal.
2. Run `Agent Terminal Bridge: Enable Capture for Active Terminal`.
3. Confirm the status bar shows `ATB: Armed`.
4. Run `echo ATB_TEST_P0_CAP_001`.
5. Confirm both output channels contain the marker and the status moves through `Capturing` back to `Armed`.

For the 1,000-line case, run:

```powershell
1..1000 | ForEach-Object { "ATB_TEST_P0_CAP_003_$($_)" }
```

## WSL Bash capture

1. Open a WSL terminal in the Extension Development Host.
2. Enable capture before running a command.
3. Run `printf 'ATB_TEST_P0_CAP_002\n'`.
4. Confirm both channels contain the complete marker once.

## Interactive SSH gate

Run each supported shell combination three times:

1. Open PowerShell or WSL Bash.
2. Enable capture before SSH starts.
3. Run `ssh user@test-host`.
4. On the disposable remote host, run five line-oriented commands with unique markers.
5. Confirm every remote marker continues to appear in the same execution stream.
6. Exit SSH and confirm the execution ends without an unhandled error.

Gate 0 passes when either PowerShell SSH or WSL SSH succeeds three consecutive times and the negative cases below behave correctly.

## Required negative cases

- Start SSH first, then enable capture. Confirm the extension warns that the existing execution cannot be captured; it must not claim it is actively capturing.
- Enable capture in `cmd.exe`. After the configured timeout, confirm the status changes to `Unavailable` and the warning says no output is captured.
- Disable `terminal.integrated.shellIntegration.enabled`, enable capture, and confirm the same unavailable behavior.
- Enable capture only for terminal A, then produce output in A and B. Confirm only A appears in the output channels.
- Close a terminal during a long-running read and confirm the Extension Host reports no unhandled rejection.
- Produce output before enabling capture and confirm it never appears in either capture channel.

## Gate record

Record VS Code, Node.js, PowerShell, OpenSSH, WSL, and extension commit versions together with each result. Do not start Phase 1 if both interactive SSH combinations fail.
