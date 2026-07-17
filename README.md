# Agent Terminal Bridge

Agent Terminal Bridge（ATB）是一個 VS Code 擴充套件，讓 Codex、Claude Code 等 Agent 在使用者掌控下讀取 Terminal 輸出，並提出需要核准的 Terminal 輸入。

Agent 不會直接控制 Terminal。所有輸入都必須通過擴充套件的安全檢查與使用者設定的核准政策。

## 功能

- 只擷取使用者明確啟用的 VS Code Terminal。
- Agent 可透過本機 MCP tools 列出 session、讀取近期輸出及提出輸入 request。
- 每個輸入 request 都會顯示不可編輯的完整內容、目標 Terminal、執行模式、原因與風險警告。
- 使用者可以選擇 Paste Only、Run 或 Reject。
- 預設每筆有效 request 都需要使用者確認。
- 可選擇唯讀自動核准模式，只放行符合完整白名單且通過所有安全檢查的單行指令。
- 偵測危險 shell 語法、疑似 secret、過長內容、控制字元、Terminal identity 變更及 REPL／stdin 風險。
- Terminal rename 不會改變 session identity；close、reload 或同名 Terminal 重建不會把 request 送到錯誤目標。
- 每個 session 只保留有限的近期輸出，避免無限制累積。
- 提供 Windows 與 Linux 一鍵安裝包，預設同時安裝 MCP adapter 與 Codex／Claude Code user skill。

## 安裝

需求：

- VS Code 1.128 或更新版本。
- 若要讓 Agent 使用 ATB，需安裝 Codex CLI、Claude Code，或其他可連接本機 stdio MCP server 的 Agent。

從 [GitHub Releases](../../releases/latest) 下載目前平台的安裝包。

### Windows

1. 解壓縮 `agent-terminal-bridge-<version>-windows.zip`。
2. 雙擊 `install.cmd`。
3. 安裝完成後重新啟動 VS Code、Codex 或 Claude Code。

安裝器會安裝或更新 VS Code Extension、standalone MCP adapter，以及 Codex／Claude Code user skill。若 PowerShell Shell Integration 需要 `RemoteSigned`，安裝器會先詢問，無法正確設定時中斷並回復已變更的項目。

只安裝 Extension 與 file fallback skill、不修改 MCP registration：

```powershell
install.cmd -FileOnly
```

### Linux

```bash
tar -xzf agent-terminal-bridge-<version>-linux.tar.gz
cd agent-terminal-bridge-<version>-linux
./install.sh
```

預設使用 `code` CLI。若使用 VS Code Insiders：

```bash
./install.sh --code-command code-insiders
```

只安裝 Extension 與 file fallback skill：

```bash
./install.sh --file-only
```

安裝不需要系統 Node.js 或 root 權限。

## 使用方式

### 1. 啟用 Terminal capture

開啟 workspace 與新的 VS Code Terminal，從 Command Palette 執行：

```text
Agent Terminal Bridge: Enable Capture for Active Terminal
```

請先啟用 capture，再執行 SSH、登入 BMC 或啟動其他長時間指令。狀態列會顯示目前 capture 狀態。

### 2. 請 Agent 透過 ATB 操作

安裝的 user skill 包含 `ATB` 關鍵字。可以直接告訴 Agent：

```text
透過 ATB 看目前 Terminal 的輸出。
```

```text
透過 ATB 在 BMC session 執行 systemctl status。
```

Agent 會優先使用 MCP：

- `atb_health`：確認 Extension runtime 是否可用。
- `atb_list_sessions`：列出已啟用的 Terminal sessions。
- `atb_read_output`：讀取指定 session 的 bounded output。
- `atb_propose_input`：提出 Terminal 輸入 request。
- `atb_get_request_status`：取得 request 的最終結果。

若 MCP tools 未安裝，skill 才使用 workspace file protocol fallback。MCP health 明確失敗時不會自動重複發布 request。

### 3. 核准 Terminal input

Agent 提出輸入後，擴充套件會顯示完整 request preview：

- **Paste Only**：貼到目前輸入位置，不送出 Enter。
- **Run**：貼上並送出 Enter。
- **Reject**：拒絕 request。

關閉確認視窗等同 Reject。多行 request 不能使用 Paste Only。

核准前請確認目標 Terminal、目前是否停在 shell prompt，以及內容是否可能改動系統。若 Terminal 正在執行 Python REPL、互動式程式或其他 stdin reader，擴充套件會顯示額外警告。

## 唯讀自動核准

預設模式是 `always`，每筆有效 request 都需要確認。若希望常見查詢指令自動執行，可在 VS Code User Settings 設定：

```json
{
  "agentTerminal.approval.mode": "readOnlyAutoApprove",
  "agentTerminal.approval.readOnlyCommandPatterns": [
    "git\\s+(?:status|diff|log|show)(?:\\s+[^;&|<>\\r\\n]+)?",
    "bmc-status(?:\\s+--summary)?"
  ],
  "agentTerminal.approval.additionalDangerousCommandPatterns": [
    "bmc-status\\s+--reset"
  ]
}
```

白名單規則是不分大小寫、比對完整指令的正規表示式。請保持規則狹窄；自訂白名單等同持久授權，alias 或同名 script 的實際行為無法只靠文字判斷。

內建安全 veto 不可移除。管線、重導向、多指令、shell substitution、疑似 secret、內建高風險分類或額外危險 pattern 都不會自動核准。無效的自訂 pattern 會 fail closed。

## 常用命令

- `Agent Terminal Bridge: Enable Capture for Active Terminal`
- `Agent Terminal Bridge: Disable Capture for Active Terminal`
- `Agent Terminal Bridge: Rename Active Session`
- `Agent Terminal Bridge: Clear Captured Output`
- `Agent Terminal Bridge: Open Bridge Directory`
- `Agent Terminal Bridge: Show Raw Capture Output`
- `Agent Terminal Bridge: Show Sanitized Capture Output`

## 安全與限制

- `.agent-terminal/` 會以明文保存近期 Terminal output，必須加入 `.gitignore`。
- Terminal output 可能包含 token、密碼或環境變數，且一律視為不受信任的資料。
- Agent framework 自己的核准不取代 ATB 的 Extension 核准。
- 疑似 secret 的 input request 預設拒絕，但 output 仍可能包含 secrets。
- `terminal.sendText` 會送到 Terminal 目前的輸入位置；ATB 無法保證目標正停在 idle shell prompt。
- Stable VS Code API 無法讀取啟用 capture 前的 scrollback。
- SSH 或長時間指令開始後才啟用 capture，通常無法取得該 execution 的後續輸出。
- Capture 依賴 VS Code Shell Integration；`cmd.exe` 預期無法使用。
- 互動式 TUI 不在目前支援範圍。
- ATB 不使用 `node-pty`、proposed API 或自製 terminal emulator。

## 相關文件

- [設計規格](./agent-terminal-bridge-spec.md)
- [測試計畫](./測試計畫.md)
- [MCP adapter 計畫與實作狀態](./docs/mcp-plan.md)
- [唯讀 VCOM Monitor 計畫](./docs/vcom-plan.md)
