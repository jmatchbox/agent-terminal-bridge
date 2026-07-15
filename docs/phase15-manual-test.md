# Phase 1.5 Manual Test Guide

Phase 1.5 accepts Agent-created terminal input requests, but every valid request requires an Extension-owned modal confirmation. There is no Always Allow option.

## Start

1. Run `npm run check`.
2. Press `F5` and open `Run Agent Terminal Bridge`.
3. Open a PowerShell target terminal and run `Agent Terminal Bridge: Enable Capture for Active Terminal`.
4. Read the live `terminalId` from `.agent-terminal/sessions.json`.
5. Use a second, non-target terminal to create request files.

The following PowerShell helper writes one request using temp-file plus rename. Replace `$terminalId`, `$requestId`, `$text`, and `$mode` for each case.

```powershell
$terminalId = "terminal-replace-me"
$requestId = "req-manual-paste"
$text = "echo ATB_TEST_P15_PASTE_001"
$mode = "pasteOnly"
$now = [DateTime]::UtcNow
$request = [ordered]@{
    version = 1
    requestId = $requestId
    terminalId = $terminalId
    operation = "sendText"
    text = $text
    suggestedMode = $mode
    reason = "Validate Phase 1.5 approval"
    createdAt = $now.ToString("o")
    expiresAt = $now.AddMinutes(5).ToString("o")
}
$directory = ".agent-terminal\requests"
$temporary = Join-Path $directory "$requestId.json.tmp"
$final = Join-Path $directory "$requestId.json"
$request | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding UTF8
Move-Item -LiteralPath $temporary -Destination $final
```

## Paste Only

1. Create `req-manual-paste` with the helper above.
2. Confirm the modal shows the session name, terminal title, terminal ID, reason, mode, and complete text.
3. Select `Paste Only`.
4. Confirm the target terminal contains the text without executing it.
5. Confirm `.agent-terminal/responses/req-manual-paste.json` has `decision: "pasteOnly"`.
6. Press `Ctrl+C` in the target terminal to clear the pasted line before the next test.

## Run

1. Create a new request ID with `text: "echo ATB_TEST_P15_RUN_001"` and `suggestedMode: "run"`.
2. Select `Run`.
3. Confirm the marker executes once and appears in captured output.
4. Confirm the response decision is `run`.

## Reject and dismiss

1. Create a new valid request and select `Reject`.
2. Confirm no text reaches the terminal and the response decision is `rejected`.
3. Repeat with another request and dismiss the modal with Escape; confirm it is also rejected.

## Multiline safety

1. Create a request whose text is `"echo first\necho second"`.
2. Confirm the modal does not offer `Paste Only`.
3. Confirm the available execution button explicitly says it will run multiple lines.
4. Reject the request unless this is an isolated disposable terminal.

## Invalid, expired, and secret-like requests

- Change `version` to `2`; confirm no approval modal appears and the response is `invalid`.
- Use timestamps that are both in the past while keeping `expiresAt` later than `createdAt`; confirm the response is `expired` without a modal.
- Use `text: "export password=correct-horse-battery-staple"`; confirm the response is `invalid` without a modal and no secret text is logged.
- Point a request at a closed or stale terminal ID; confirm the response is `invalid` without sending text elsewhere.

## Duplicate and immutable snapshot

1. While one modal is open, modify its request file.
2. Confirm the existing modal and final action retain the first validated snapshot.
3. Recreate a request file after its response exists.
4. Confirm no second modal appears and the terminal receives the text at most once.

## Queue

Create several valid request files quickly. Confirm only one modal is visible at a time and the next modal appears only after the current request reaches a final decision.
