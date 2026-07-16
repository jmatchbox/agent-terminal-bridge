# Phase 1 Test Results

- Date: 2026-07-15
- Result: Gate 1 Pass for local file workspaces
- VS Code: 1.128.1 (x64)
- Node.js: 24.18.0
- npm: 11.16.0
- Windows PowerShell: 5.1.26100.8655
- SSH target: Local WSL SSH server through `matchbox@localhost`

## Automated validation

- TypeScript compilation: Pass
- ESLint: Pass
- Unit and component tests: 25/25 Pass
- Ring buffer, streaming line parser, and streaming ANSI sanitizer: Pass
- Debounced workspace publication and monotonic sequence: Pass
- Atomic JSON replacement under concurrent reads: Pass
- Debounced write failure propagation: Pass
- Secret-pattern scan of changed project files: Pass

## Manual validation

| Case | Result | Evidence summary |
|---|---|---|
| Capture opt-in and basic publication | Pass | The bridge remained empty before Enable; after Enable, the marker was published with schema version 1, sequence 1, and a UUID terminal ID. |
| P1-RB-002 overflow | Pass | 2,100 lines retained exactly the newest 2,000 lines, from marker 101 through 2100, with `truncated=true`. |
| P1-WB-002 rename identity | Pass | Renaming the session to `host` changed only the readable name; terminal ID and output filename remained unchanged. |
| P1-WB-005 sequence | Pass | Published output sequence increased monotonically across basic, burst, and SSH captures. |
| P1-WB-006 disable cleanup | Pass | Session changed to disabled, capture was false, and the output file count became zero. |
| P1-WB-007 terminal close cleanup | Pass | Closing the terminal removed both the live session entry and output file. |
| P1-WB-008 multi-root workspace | Pass | Output was written only under the first `token_monitor` folder; the second folder received no `.agent-terminal` directory. |
| P1-WB-009 no workspace | Pass | Enable was rejected in an empty window and did not create bridge data outside a workspace. |
| P1-WB-011 `.gitignore` | Pass | `git check-ignore -v` confirmed `.agent-terminal/README.md` and `sessions.json` were ignored. |
| P1-REG-001 same-name terminals | Pass | Two terminals named `powershell` received different UUIDs and isolated output markers. |
| P1-REG-002 rename session | Pass | User-readable name changed without changing identity. |
| P1-REG-003 close and recreate | Pass | A newly created same-name terminal did not reuse the closed terminal ID. |
| P1-REG-004 active terminal switching | Pass | Output remained bound to each fixed terminal ID and did not follow focus. |
| P1-REG-005 window reload | Pass | The old session became stale and its output file was removed. |
| P1-REG-006 re-enable after reload | Pass | The persistent terminal received a new UUID while the old stale record remained disabled. |
| PowerShell interactive SSH | Pass | Capture enabled before SSH published the remote marker only to the correct session output. |
| Enable after SSH start | Pass | The late marker was absent and the new session had no `lastOutputAt`. |
| cmd.exe without shell integration | Pass | Session became unavailable and no output marker was published. |
| Runtime plaintext warning | Pass | Runtime README warns that terminal output is plaintext, sensitive, and untrusted. |

## Compatibility notes

- Virtual workspaces were not exercised with a live provider. The implementation rejects non-`file` workspace schemes before persistence.
- A read-only local filesystem was covered by the component-level write failure simulation. The capture session now receives an explicit error state and user-visible error instead of claiming publication.
- Stable VS Code APIs cannot capture an execution that started before Enable. Capture must be enabled before SSH or another long-running command.

## Gate decision

Gate 1 passes for the supported local file workspace environment. Opt-in capture, bounded output, ANSI handling, atomic publication, cleanup, stale-session invalidation, identity isolation, workspace boundaries, and error reporting all passed their automated or manual evidence checks.
