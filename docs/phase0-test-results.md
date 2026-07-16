# Phase 0 Test Results

- Date: 2026-07-15
- Result: Gate 0 Pass
- VS Code: 1.128.1 (x64)
- Node.js: 24.18.0
- npm: 11.16.0
- Windows PowerShell: 5.1.26100.8655
- OpenSSH client: OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2
- SSH target: Local WSL SSH server through `localhost`

## Automated validation

- TypeScript compilation: Pass
- ESLint: Pass
- ANSI unit tests: 4/4 Pass
- npm audit with normal TLS verification: 0 vulnerabilities

## Manual validation

| Case | Result | Evidence summary |
|---|---|---|
| P0-CAP-001 PowerShell basic output | Pass | Start event, sanitized marker, end event, and exit code 0 were observed. |
| P0-CAP-003 multi-chunk output | Pass | 1,000 unique lines arrived across 10 data chunks with no missing or duplicate lines. |
| P0-CAP-004 PowerShell interactive SSH | Pass | PowerShell to local WSL SSH succeeded three consecutive times; five remote markers remained in the same SSH execution stream. |
| P0-CAP-006 enable after SSH start | Pass | The extension warned about the existing execution and did not claim or emit captured marker output. |
| P0-CAP-008 cmd.exe | Pass | Capture changed to unavailable after the shell integration timeout. |
| P0-CAP-009 missing shell integration | Pass | Blocked PowerShell shell integration produced an explicit unavailable state instead of a false capturing state. |
| P0-CAP-014 terminal isolation | Pass | Only enabled terminal `ATB-A` was captured; disabled terminal `ATB-B` produced no capture event. |

## Gate decision

Gate 0 passes because PowerShell interactive SSH capture succeeded three consecutive times and all required negative Gate cases reported their limitations without silently claiming successful capture.

The project retains the stable API constraint that capture must be enabled before starting SSH or another long-running command. Extension-managed terminals are intentionally deferred.
