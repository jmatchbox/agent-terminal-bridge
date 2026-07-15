# Agent Terminal Bridge — VS Code Extension 規格草案

## 1. 目標

建立一個 VS Code 擴充套件，讓 Agent 能夠：

1. 讀取使用者指定 Terminal 的近期輸出。
2. 提議向指定 Terminal 輸入文字或指令。
3. 在任何實際輸入前，讓使用者看見目標與完整內容並確認。
4. 利用 VS Code 語言服務追蹤程式碼的 definition、references 與 call hierarchy。
5. 後續可整合 VS Code Debug API，提供執行期 call stack 與目前停止位置。

本專案暫名為 `Agent Terminal Bridge`。

## 2. 核心原則

- 預設唯讀。
- Terminal 必須由使用者明確啟用 capture，不能暗中監看全部 Terminal。
- 讀取輸出不要求逐次確認；寫入一律要求逐次確認。
- 寫入預設為「貼入但不送出 Enter」。
- Agent 不得直接選擇目前焦點 Terminal；所有操作使用固定 `terminalId`。
- Terminal output 一律視為 untrusted input：遠端主機的輸出可能包含誘導 Agent 的內容（prompt injection）。這是「強制 modal 確認、不提供 Always Allow」的核心理由，後續版本不得為了方便弱化此機制。
- 第一版只使用 VS Code stable API，不依賴 proposed API。
- 第一版避免 `node-pty`、ConPTY native module 與自製 terminal emulator。
- 所有危險判斷只是提示，不是安全邊界；真正的安全邊界是使用者確認。

## 3. MVP 範圍

### 3.1 必須完成

- 列出目前 VS Code Terminal。
- 為 Terminal 配置穩定的 session ID 與使用者可讀名稱，例如：
  - `host`
  - `bmc`
  - `build`
- 使用 `window.onDidStartTerminalShellExecution` 監聽指令開始。
- 在事件發生後立刻呼叫 `execution.read()`，持續擷取 raw terminal output。
- 移除常見 ANSI escape sequence，並保留原始資料供除錯。
- 每個 session 維護固定容量的 ring buffer，預設最近 2,000 行。
- 將 Agent 可讀資料寫入 workspace 內的 `.agent-terminal/`。
- Agent 能提出 terminal input request。
- 擴充套件偵測 request 後顯示確認視窗。
- 確認視窗提供：
  - `Paste Only`：貼入但不送 Enter。
  - `Run`：貼入並送 Enter。
  - `Reject`：拒絕。
- 實作靜態 code trace：definition 與 references。
- 提供清楚的狀態列，顯示目前 capture 是否啟用。

### 3.2 暫不處理

- 擷取啟用前的既有 Terminal scrollback。
- 完整 tmux 相容性。
- 關閉 VS Code 後仍存活的 terminal session。
- 自動輸入密碼、token、private key 或其他 secret。
- 無人確認的 terminal 寫入。
- 完整 runtime tracing、ETM、perf、ftrace 或硬體 trace。
- 跨電腦共享 terminal session。
- 互動式 TUI 程式（vim、htop、進度條等）的輸出還原：ConPTY 與 PSReadLine 會產生大量 cursor 移動與整行重繪，stripAnsi 之後仍是重複錯亂的行。擷取結果只對 line-oriented 輸出有意義，TUI 程式明確不在支援範圍，不視為 bug。

## 4. 重要技術限制

VS Code stable API 並沒有提供任意讀取所有既有 Terminal scrollback 的通用介面。

第一版使用 `TerminalShellExecution.read()`：

- 只能取得第一次呼叫 `read()` 之後寫入的資料。
- 必須在 `onDidStartTerminalShellExecution` 收到事件後立刻開始讀取。
- 需要 VS Code shell integration 正常運作。
- `ssh user@host` 啟動後，理論上 SSH process 後續輸出會持續存在於同一個 execution stream，必須以實測確認 PowerShell、WSL Bash 與 OpenSSH 的行為。
- 若互動式 SSH 無法穩定持續 capture，第二階段才改用 extension-managed terminal，加上 `node-pty`／ConPTY。

### 4.1 指令執行中途啟用 capture 的限制

`onDidStartTerminalShellExecution` 只在**新指令開始**時觸發。若使用者已經在執行長時間指令（例如已 `ssh` 進 BMC）才啟用 capture，該 execution 早已開始，在它結束前不會有任何新事件——**不只是拿不到 scrollback，連未來的輸出也完全收不到**，直到 SSH 退出、下一個指令在外層 shell 開始為止。

因此：

- 啟用 capture 時必須偵測該 terminal 是否有進行中的 execution，若有則明確警告：「需等目前指令結束（或重開 SSH）後才會開始擷取」。
- README 與 status bar 必須反映此狀態。
- 建議使用流程：先啟用 capture，再啟動 SSH。

### 4.2 Shell integration 不存在時的行為

cmd.exe 沒有 shell integration；PowerShell 與 bash 也可能被使用者停用（`terminal.integrated.shellIntegration.enabled: false`），或 terminal 剛啟動尚未 ready。這些情況下啟用 capture 會「看起來成功但永遠沒資料」。

因此：

- Enable capture 時檢查 `terminal.shellIntegration` 是否存在，不存在或逾時未 ready 就立即警告，不得靜默失敗。
- Status bar 需區分三種狀態：已啟用擷取中、已啟用但等待 shell integration、shell integration 不可用。

### 4.3 Window reload 後的 session 失效

VS Code reload 時 extension host 重啟，terminal 因 persistent session 仍然存活，但 `Terminal` 物件與 `terminalId` 的對應會全部遺失，且 stable API 沒有跨 reload 的穩定 terminal 識別。

因此：

- Reload 後所有 session 一律視為失效，`sessions.json` 標記為 stale，使用者需重新 enable。
- 禁止用 terminal 名稱自動重新綁定（讀取與寫入側一致）。
- 重新 enable 後同樣受 4.1 限制：既有 SSH session 內的輸出無法恢復擷取。

## 5. 建議架構

```mermaid
flowchart TD
    T["VS Code Terminal"] --> C["Terminal Capture Service"]
    C --> R["Per-session Ring Buffer"]
    R --> F["Workspace Bridge"]
    F --> A["Agent"]
    A --> Q["Input Request"]
    Q --> P["Approval Dialog"]
    P -->|Paste or Run| T
    L["VS Code Language Services"] --> X["Code Trace Service"]
    X --> F
```

### 5.1 Extension 內部模組

```text
src/
  extension.ts
  terminalRegistry.ts
  terminalCapture.ts
  ringBuffer.ts
  ansi.ts
  workspaceBridge.ts
  requestWatcher.ts
  approval.ts
  riskClassifier.ts
  codeTrace.ts
  types.ts
```

建議責任：

- `terminalRegistry.ts`
  - 管理 VS Code `Terminal` 與自訂 `terminalId` 的對應。
  - Terminal 關閉後使 ID 失效，禁止誤送到新 Terminal。
- `terminalCapture.ts`
  - 訂閱 shell execution start/end event。
  - 立刻呼叫 `execution.read()`。
  - 將 chunk 交給 ANSI parser 與 ring buffer。
- `ringBuffer.ts`
  - 以 line 為單位保存固定容量資料。
  - 不允許無上限增長。
- `workspaceBridge.ts`
  - 將 session metadata 與近期輸出發布到 `.agent-terminal/`。
  - 使用 atomic replace，避免 Agent 讀到半份 JSON。
  - 輸出寫入必須 debounce（預設 300ms），避免每個 chunk 重寫整份 2,000 行 JSON 造成 I/O 放大。
  - Output 檔案一律以 `terminalId` 命名，session name 只存在 JSON 內容中，避免 Rename Session 造成檔案改名或殘留。
  - Capture 停用或 terminal 關閉時，刪除對應的 output 檔。
- `requestWatcher.ts`
  - 監看 `.agent-terminal/requests/`。
  - 驗證 schema、request ID、terminal ID 與 expiry。
  - 處理完成的 request／response 檔案保留最近 N 筆（預設 20），其餘刪除，避免無限累積。
- `approval.ts`
  - 顯示目標 Terminal、完整文字與是否送 Enter。
  - 執行 Paste Only、Run 或 Reject。
  - 內容過長（超過 modal 可讀範圍）時，改以 read-only editor 呈現完整內容後再回到確認按鈕，禁止截斷顯示。
  - 使用者按下核准時若 request 已過 `expiresAt`，作廢並回 `expired`。
- `riskClassifier.ts`
  - 對高風險字串增加警示，不自行決定允許。
- `codeTrace.ts`
  - 呼叫 VS Code definition/reference provider。
  - 將 Location 結果正規化成 Agent 容易使用的 JSON。

## 6. Workspace Bridge

第一版先使用檔案橋接，原因：

- Codex、Copilot 或其他能存取 workspace 的 Agent 都能讀。
- 不需要先綁定某一種 Agent API。
- 容易觀察與除錯。
- 後續可在不更動核心 capture 邏輯的情況下，換成 MCP 或 Language Model Tool。

建議資料夾：

```text
.agent-terminal/
  sessions.json
  output/
    host-01HABC.json
    bmc-01HXYZ.json
  requests/
    <request-id>.json
  responses/
    <request-id>.json
  README.md
```

- Output 檔名使用 `terminalId`，不使用 session name（name 可被 rename）。
- 這個資料夾必須加入 `.gitignore`，避免 Terminal output 被 commit。
- Terminal output 常含 secrets（`env` 輸出、echo 出的 token、`cat` 到的設定檔），會以明文落在 workspace。README.md 必須明確警告此風險；capture 停用或 terminal 關閉時刪除對應 output 檔。
- Multi-root workspace 時，`.agent-terminal/` 固定放在第一個 workspace folder，並在 README 說明。
- Agent 寫入 request 時也必須使用 temp file + rename 的 atomic 寫法，避免 watcher 讀到半份 JSON。

### 6.1 `sessions.json`

```json
{
  "version": 1,
  "sessions": [
    {
      "terminalId": "bmc-01HXYZ",
      "name": "bmc",
      "terminalTitle": "root@10.10.90.50",
      "captureEnabled": true,
      "createdAt": "2026-07-15T08:00:00.000Z",
      "lastOutputAt": "2026-07-15T08:03:10.000Z"
    }
  ]
}
```

### 6.2 Terminal output

`.agent-terminal/output/bmc-01HXYZ.json`：

```json
{
  "version": 1,
  "terminalId": "bmc-01HXYZ",
  "sequence": 42,
  "capturedAt": "2026-07-15T08:03:10.000Z",
  "lines": [
    "root@gnrapd12dno:~# systemctl status mctpd",
    "Active: active (running)"
  ],
  "truncated": false
}
```

### 6.3 Agent input request

`.agent-terminal/requests/<request-id>.json`：

```json
{
  "version": 1,
  "requestId": "req-01HXYZ",
  "terminalId": "bmc-01HXYZ",
  "operation": "sendText",
  "text": "systemctl status mctpd",
  "suggestedMode": "pasteOnly",
  "reason": "確認 MCTP daemon 是否正在執行",
  "createdAt": "2026-07-15T08:04:00.000Z",
  "expiresAt": "2026-07-15T08:09:00.000Z"
}
```

### 6.4 Response

```json
{
  "version": 1,
  "requestId": "req-01HXYZ",
  "terminalId": "bmc-01HXYZ",
  "decision": "pasteOnly",
  "completedAt": "2026-07-15T08:04:08.000Z"
}
```

若 request schema 無法提供可信的 `terminalId`，`invalid` response 的 `terminalId` 必須為 `null`，不得偽造 identity。

允許的 `decision`：

- `pasteOnly`
- `run`
- `rejected`
- `expired`
- `invalid`

## 7. Terminal 寫入與確認流程

1. Agent 建立 request file。
2. Extension 驗證：
   - JSON schema。
   - `requestId` 未處理過。
   - `terminalId` 仍對應原本 Terminal。
   - request 尚未過期。
   - `text` 長度與行數在限制內。
3. Extension 顯示 modal：

```text
Agent requests terminal input

Target: bmc
Title: root@10.10.90.50
Mode requested: Paste only
Reason: 確認 MCTP daemon 是否正在執行

Command:
systemctl status mctpd
```

4. 使用者選擇：
   - Paste Only → `terminal.sendText(text, false)`
   - Run → `terminal.sendText(text, true)`
   - Reject → 不寫入 Terminal
5. Extension 寫 response file。
6. Agent 讀取 response，必要時再讀新的 Terminal output。

### 7.1 強制規則

- **多行內容禁止 Paste Only**：`terminal.sendText(text, false)` 只是不補最後一個換行，`text` 內嵌的 `\n` 在多數 shell（bash、遠端 SSH session）會被當成 Enter，前面的行會直接執行。VS Code `sendText` 沒有 bracketed paste 保護。因此含換行的 request 一律不提供 `Paste Only` 選項，只能 `Run`（醒目警告）或 `Reject`。
- 第一版不提供 `Always Allow`。
- 即使外部 Agent framework 已經核准，Extension modal 仍必須顯示。
- 多行指令完整呈現，不得折疊或只顯示第一行。
- `Run` 按鈕在多行內容下使用更明顯的警告樣式。
- Terminal 已關閉、重建或 ID 不符時，request 必須失敗。
- Window reload 後所有舊 `terminalId` 失效，對應 request 必須失敗。
- 使用者核准當下已超過 `expiresAt` 的 request，作廢並回 `expired`。
- 不接受 Agent 指定 active terminal 或 terminal index。
- 不在 log 中保存使用者鍵盤輸入，只保存 Terminal 實際輸出（注意：shell echo 回顯的輸入屬於輸出的一部分，仍會被擷取）。

## 8. 風險提示

第一版可以用簡單 pattern 標記高風險內容，例如：

```text
rm
dd
mkfs
reboot
shutdown
flash
erase
fw_setenv
systemctl restart
kill
chmod -R
chown -R
git reset --hard
```

注意：

- Pattern 必須使用 word boundary 比對，避免 `grep kill`、`ls firmware` 這類子字串誤報。
- Pattern 只用來顯示警告，不能當成完整 security policy。
- `echo xxx | sh`、shell expansion、alias、script 內容都可能繞過字串判斷。
- 使用者仍需看到完整內容並確認。
- 疑似密碼、access token、private key 的 request 預設拒絕。
- Secret 防護只涵蓋「輸入側」；「輸出側」的 secrets（terminal 印出的 token、env 內容）無法自動偵測，依靠 §6 的落地警告與清除機制。

## 9. 靜態 Code Trace

### 9.1 MVP 工具

#### `traceDefinition`

輸入：

```json
{
  "file": "/absolute/path/to/file.c",
  "line": 120,
  "character": 8
}
```

輸出：

```json
{
  "locations": [
    {
      "file": "/absolute/path/to/definition.c",
      "line": 42,
      "character": 0
    }
  ]
}
```

實作可使用 VS Code definition provider command。

#### `traceReferences`

輸入與 definition 相同，輸出為 reference locations。

### 9.2 第二階段

- Incoming calls。
- Outgoing calls。
- Type definition。
- Implementation。
- Hover information。
- Document symbols 與 workspace symbols。
- 將結果建立成有限深度的 call graph。

### 9.3 限制

- 結果品質取決於目前語言擴充套件與 Language Server。
- C/C++ 專案若 compile commands、include path 或 defines 不正確，結果可能不完整。
- 必須限制遞迴深度與節點數，避免 call graph 爆炸。

## 10. Runtime Debug 整合（第二階段）

可透過 VS Code Debug API 與 Debug Adapter Protocol 取得：

- active debug session。
- 目前 focused thread／stack frame。
- breakpoints。
- debugger start/stop event。
- DAP request/response/custom event。

本功能不等同於硬體 instruction trace。Cortex-Debug、GDB、OpenOCD 能提供多少資料，取決於 debug adapter 與 target 狀態。

## 11. VS Code Commands

建議 contribution commands：

```text
Agent Terminal: Enable Capture for Active Terminal
Agent Terminal: Disable Capture for Active Terminal
Agent Terminal: Rename Session
Agent Terminal: Show Captured Output
Agent Terminal: Clear Captured Output
Agent Terminal: Review Pending Requests
Agent Terminal: Open Bridge Directory
Agent Terminal: Run Self Test
```

## 12. Settings

```json
{
  "agentTerminal.capture.maxLines": 2000,
  "agentTerminal.capture.persistToWorkspace": true,
  "agentTerminal.capture.stripAnsi": true,
  "agentTerminal.capture.writeDebounceMs": 300,
  "agentTerminal.requests.maxCharacters": 8192,
  "agentTerminal.requests.maxLines": 50,
  "agentTerminal.requests.expireSeconds": 300,
  "agentTerminal.requests.defaultMode": "pasteOnly",
  "agentTerminal.requests.historyLimit": 20,
  "agentTerminal.security.rejectSecretLikeInput": true
}
```

## 13. 建議實作順序

### Phase 0 — Spike

- 建立最小 extension。
- 訂閱 `onDidStartTerminalShellExecution`。
- 呼叫 `execution.read()` 並寫到 Extension Output Channel。
- 在以下環境驗證：
  - Windows PowerShell。
  - WSL Bash。
  - PowerShell 執行 `ssh` 後的互動輸出。
  - WSL 執行 `ssh` 後的互動輸出。
  - 在 `ssh` 已進行中才啟用 capture（預期收不到任何輸出，確認 4.1 的限制與警告行為）。
  - cmd.exe（預期 shell integration 不可用，確認警告行為）。
- 若 SSH 互動輸出無法持續取得，停止後續工作並評估 managed terminal。

### Phase 1 — Read-only MVP

- Terminal registry。
- Capture opt-in。
- Ring buffer。
- ANSI stripping。
- `.agent-terminal` workspace bridge。
- `sessions.json` 與 output JSON。
- Status bar 與基本命令。

### Phase 1.5 — Request State Machine

- Request schema 與 watcher。
- Terminal identity validation。
- Modal approval。
- Paste Only／Run／Reject。
- Response JSON。
- Expiry 與 duplicate request protection。
- Immutable snapshot 與 serial queue。
- Exactly-once protection within the live terminal identity lifetime。

### Phase 2 — Confirmed Input Hardening

- 長內容 read-only preview。
- 完整 input validation 與 risk/secret classifier hardening。
- Shell state 對抗測試。
- Modal 顯示期間的 identity、reload 與 active-terminal race hardening。
- History、crash recovery 與 accessibility polish。

### Phase 3 — Static Code Trace

- Definition。
- References。
- 統一 Location JSON schema。
- Call hierarchy 可用性研究。

### Phase 4 — Agent-native Integration

完成檔案橋接並驗證需求後，再選擇：

- VS Code Language Model Tool：適合 VS Code 內建 Agent workflow。
- MCP server：適合 Codex、其他 IDE 與跨環境重用。
- 兩者共用相同 core service，避免重寫 terminal 與 trace 邏輯。

## 14. 測試

### 14.1 Unit tests

- Ring buffer 正確截斷舊資料。
- Chunk 跨行組合。
- CR、LF、CRLF 處理。
- ANSI sequence 移除。
- Invalid request schema。
- Expired request。
- Duplicate request。
- Terminal ID stale／closed。
- 多行內容的 request 不得出現 Paste Only 選項。
- 核准當下已過期的 request 回 `expired`。
- Risk classification（含 word boundary，`grep kill` 不得誤報）。
- Secret-like input rejection。
- Output 寫入 debounce 行為。
- Request／response 歷史檔案保留上限。

### 14.2 Manual tests

1. 啟動 PowerShell Terminal，啟用 capture，執行 `echo TEST_123`。
2. 確認 Agent 能從 output JSON 讀到 `TEST_123`。
3. 使用 PowerShell SSH 進 Host，執行多筆指令並確認持續 capture。
4. 使用 WSL SSH 進 BMC，執行多筆指令並確認持續 capture。
5. 建立 Paste Only request，確認文字出現在正確 Terminal，但尚未執行。
6. 建立 Run request，確認跳出 modal，核准後才執行。
7. 關閉 Terminal 後重建同名 Terminal，確認舊 terminal ID 不可使用。
8. 建立多行與高風險 request，確認完整顯示與醒目警告，且多行 request 沒有 Paste Only 選項。
9. 在已進行中的 SSH session 內啟用 capture，確認顯示「需等目前指令結束」警告，且不誤報為擷取中。
10. 對 cmd.exe（無 shell integration）啟用 capture，確認立即警告而非靜默失敗。
11. Reload window 後確認所有 session 標記 stale、舊 `terminalId` 的 request 失敗，重新 enable 可恢復。
12. 執行 `env` 等含敏感資訊指令後停用 capture，確認對應 output 檔已刪除。

## 15. 完成條件

MVP 完成需同時滿足：

- Agent 能讀到使用者啟用 capture 後的 Terminal output。
- PowerShell 或 WSL 中至少一種互動式 SSH 可穩定 capture。
- Agent 無法在沒有使用者 modal 確認的情況下輸入 Terminal。
- Paste Only 是預設操作，且多行內容不提供 Paste Only。
- 不會因 Terminal 重建而誤送到同名的新 Terminal。
- Window reload 後舊 session 一律失效，不會誤綁定到持久化的 terminal。
- 在指令執行中途啟用 capture、或 shell integration 不可用時，使用者會收到明確警告，不會靜默失敗。
- Terminal log 不會被 Git 追蹤，且停用 capture 後對應 output 檔會被刪除。
- Definition 與 References 至少支援目前安裝 Language Server 能處理的 C/C++ 專案。

## 16. 建議給 VS Code Agent 的第一個 Prompt

```text
請閱讀 agent-terminal-bridge-spec.md。

先只實作 Phase 0 spike，不要直接完成整個專案：
1. 建立最小可執行的 VS Code extension。
2. 只使用 stable VS Code API。
3. 監聽 window.onDidStartTerminalShellExecution。
4. 在事件發生後立即呼叫 execution.read()。
5. 將 raw chunks 與去除 ANSI 後的文字輸出到獨立 Output Channel。
6. 提供一個 Enable Capture for Active Terminal 命令。
7. 加入最小 README，說明如何用 Extension Development Host 測試。

先檢查本機 VS Code 與 Node.js 版本，再設定 package.json 的 engines.vscode。
不要加入 node-pty、MCP、Language Model Tool 或 Debug API。
完成後執行編譯與 lint，列出手動驗證 PowerShell、WSL、互動式 SSH 的步驟。
如果 stable API 無法取得互動式 SSH 的持續輸出，停止並清楚回報限制，不要自行改用 proposed API。
```

## 17. 參考資料

- VS Code Terminal API：<https://code.visualstudio.com/api/references/vscode-api#TerminalShellExecution>
- VS Code Language Model Tool API：<https://code.visualstudio.com/api/extension-guides/ai/tools>
- VS Code Debugger Extension：<https://code.visualstudio.com/api/extension-guides/debugger-extension>
- VS Code AI Extensibility：<https://code.visualstudio.com/api/extension-guides/ai/ai-extensibility-overview>
