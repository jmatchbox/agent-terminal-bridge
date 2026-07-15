# Phase 1 Manual Test Guide

Phase 1 publishes recent sanitized terminal output to `.agent-terminal/` in the first workspace folder. Runtime files contain plaintext terminal output and must never be committed.

## Start

1. Run `npm run check`.
2. Press `F5` and open `Run Agent Terminal Bridge`.
3. In the Extension Development Host, open a PowerShell terminal.
4. Run `Agent Terminal Bridge: Enable Capture for Active Terminal`.
5. Confirm `.agent-terminal/sessions.json` contains one live session with a UUID-based `terminalId`.

## Output publication

Run:

```powershell
echo ATB_TEST_P1_OUTPUT_001
```

Within the configured debounce interval, `.agent-terminal/output/<terminalId>.json` must contain the sanitized marker, version 1, a positive sequence, and a valid timestamp.

Run a burst:

```powershell
1..2100 | ForEach-Object { "ATB_TEST_P1_RING_$($_)" }
```

The output document must retain at most 2,000 lines, contain the newest marker, and set `truncated` to `true`.

## Identity and rename

1. Run `Agent Terminal Bridge: Rename Active Session` and enter `host`.
2. Confirm only `sessions.json.name` changes.
3. Confirm `terminalId` and the output filename remain unchanged.
4. Enable two terminals with the same VS Code title and confirm they receive different terminal IDs and output files.

## Cleanup

1. Run `Agent Terminal Bridge: Disable Capture for Active Terminal`.
2. Confirm its output JSON is deleted and its session metadata is disabled.
3. Re-enable capture, produce output, then close the terminal.
4. Confirm the output JSON and live session entry are removed.

## Reload behavior

1. Enable capture and produce output.
2. Run `Developer: Reload Window`.
3. Confirm previous session metadata is marked `stale` and old output JSON is deleted.
4. Enable the persistent terminal again and confirm it receives a new terminal ID.

## Workspace boundaries

- In a multi-root workspace, confirm `.agent-terminal/` exists only in the first workspace folder.
- Open an empty VS Code window without a workspace and confirm Enable Capture reports an error without writing elsewhere.
- Confirm `.gitignore` contains `.agent-terminal/`; remove it temporarily and confirm the Extension warns before capture.
- Confirm `.agent-terminal/README.md` warns that output is plaintext and untrusted.

## Shell integration limitations

- Enable capture in `cmd.exe` and confirm the state becomes unavailable.
- Start SSH before enabling capture and confirm the existing execution is not falsely reported as captured.
- Enable capture before SSH and confirm remote output is written to the session output JSON.
