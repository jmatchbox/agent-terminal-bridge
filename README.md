# Agent Terminal Bridge

Agent Terminal Bridge 是一個 VS Code Extension，目標是在使用者明確授權下，讓 Agent 安全地讀取指定 Terminal 的近期輸出，並提出受 Extension 核准政策控制的 Terminal input request。

Phase 2 Confirmed Input Hardening 已實作：預設每一筆有效 request 都由使用者在 Extension modal 選擇 Paste Only、Run 或 Reject，並顯示完整的 read-only request snapshot 與 shell-state 安全警告。使用者也可主動開啟唯讀自動核准模式；只有符合完整白名單且通過所有安全 veto 的單行指令可略過 modal。

## MCP preview（開發分支）

`agent/mcp-adapter` 提供本機 stdio MCP server，包含 `atb_health`、`atb_list_sessions`、`atb_read_output`、`atb_propose_input` 與 `atb_get_request_status`。Adapter 不直接操作 Terminal；它只驗證並發布 proposal，最終仍由 Extension 的 modal 或使用者唯讀政策決定。

- MCP 使用 standalone executable，安裝端不需要 Node.js 或 `npx`。
- Extension 以 `runtime.json` 發布 watcher readiness 與 heartbeat；MCP 偵測 stale runtime 時 fail closed。
- Request watcher 除檔案事件外每秒 bounded rescan，補救 Remote／WSL 漏失事件。
- Skill 預設 MCP-first；只有 MCP tools 不存在時才走 file fallback，health unhealthy 不得 fallback 或重複發布。
- 開發時可執行 `npm run mcp:start`；建立目前平台 standalone 使用 `npm run mcp:build`。

## Phase 1 功能

- 每個 Terminal 取得不可重用的 UUID-based `terminalId`。
- 只擷取使用者明確 Enable 的 Terminal。
- 使用 streaming ANSI sanitizer 處理跨 chunk control sequence。
- 使用 streaming line parser 處理 LF、CRLF、lone CR 與 partial line。
- 每個 session 保留最近 2,000 行，超過後設置 `truncated`。
- 使用 temp file + atomic rename 發布 `sessions.json` 與 output JSON。
- burst output 預設 debounce 300ms。
- Disable capture 或 Terminal close 時刪除對應 output JSON。
- Extension reload 後將舊 session 標記為 `stale` 並刪除舊 output。
- Multi-root workspace 固定使用第一個 workspace folder。
- 無 workspace、virtual workspace 或 persistence disabled 時明確拒絕寫入。

## Phase 1.5 功能

- 監看 `.agent-terminal/requests/*.json`，只接受明確 version 與 `sendText` schema。
- request queue 一次只顯示一個 modal，避免並發確認視窗。
- modal 顯示固定的 session identity、完整 request text、reason、mode 與風險提示。
- Paste Only、Run、Reject；dismiss 視為 Reject，不提供 Always Allow。
- 多行 request 禁止 Paste Only。
- 核准前後都驗證 expiry 與 terminal identity。
- duplicate request 不重複顯示或重送；response 使用 atomic JSON 寫入。
- secret-like、超長、過多行或含禁止控制字元的 request 預設回 `invalid`。
- 完成的 request／response history 預設各保留最近 20 筆。

## Phase 2 功能

- 每筆 request 以不可編輯的 virtual document 顯示完整 immutable snapshot。
- 核准 UI 以純文字呈現目標 identity、目前 shell execution 狀態、stdin／既有輸入位置與多行風險，不依賴顏色或圖示。
- 強化 Unix、PowerShell 與 Windows command risk classifier，以及常見 token、API key、JWT、credential URL 與 private key 偵測。
- Modal 顯示期間再次驗證 terminal identity；同名 Terminal 重建、reload 或 close 不會誤送。
- Rename session 不改變既有 `terminalId`，response 仍綁定原始 identity。
- 預設 `always` 模式維持逐筆確認；可選的 `readOnlyAutoApprove` 只自動核准嚴格唯讀白名單。
- 管線、重導向、多指令、shell substitution、內建高風險分類或自訂危險 pattern 一律退回 modal。
- 唯讀白名單與額外危險 pattern 可由 VS Code Settings 修改；無效 pattern 採 fail-closed。

## 核准模式

預設不會自動核准。若要讓常見查詢指令自動 Paste 或 Run，可在 User Settings 設定：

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

`readOnlyCommandPatterns` 會以不分大小寫的正規表示式比對「完整指令」，不是搜尋部分文字。請保持規則狹窄；自訂白名單本身等同持久授權，alias 或同名 script 的實際行為無法只靠字串判斷。內建安全 veto 不可由設定移除，額外危險 pattern 只會增加確認要求。

## 開發

需求：VS Code 1.128 或更新版本，以及 Node.js 24 LTS 與 npm。

```powershell
npm install
npm run check
```

在 VS Code 按 `F5`，選擇 `Run Agent Terminal Bridge` 開啟 Extension Development Host。接著從 Command Palette 執行：

```text
Agent Terminal Bridge: Enable Capture for Active Terminal
```

常用命令：

- `Agent Terminal Bridge: Disable Capture for Active Terminal`
- `Agent Terminal Bridge: Rename Active Session`
- `Agent Terminal Bridge: Clear Captured Output`
- `Agent Terminal Bridge: Open Bridge Directory`
- `Agent Terminal Bridge: Show Raw Capture Output`
- `Agent Terminal Bridge: Show Sanitized Capture Output`

## Windows 一鍵安裝包

建立同時包含 VS Code Extension、Codex user skill 與 Claude Code personal skill 的安裝包：

```powershell
npm install
npm run package:bundle
```

輸出位於 `release/agent-terminal-bridge-<version>-windows.zip`，旁邊會產生 SHA-256 檔案。換電腦時解壓縮 ZIP，雙擊 `install.cmd` 即可：

- 透過 VS Code CLI 安裝或更新 VSIX。
- 安裝 standalone `atb-mcp.exe`，並對偵測到的 Codex／Claude Code 建立 user-scope MCP registration。
- 將同一份 ATB skill 安裝到 `%USERPROFILE%\.agents\skills\agent-terminal-bridge` 與 `%USERPROFILE%\.claude\skills\agent-terminal-bridge`，供 Codex 與 Claude Code 的所有 workspace 使用。
- skill 描述包含 `ATB` 觸發詞；使用者提到「透過 ATB」時，Agent 應透過 Agent Terminal Bridge 收取 output 或送出受核准政策控制的 input。
- skill 更新使用 staging 與 backup；若安裝失敗會還原原本版本。
- 安裝前驗證 PowerShell Shell Integration 所需的 persistent Execution Policy；需要時會先詢問是否將 `CurrentUser` 設為 `RemoteSigned`。
- 使用者拒絕、群組政策阻擋、設定驗證失敗或後續安裝失敗時會中止；後續步驟失敗時也會還原由本次安裝變更的 Execution Policy。
- 自動化執行可傳入 `-AcceptExecutionPolicyChange`，明確同意必要的 `CurrentUser` 變更。
- 如需只安裝 Extension 與 fallback skill，可執行 `install.cmd -FileOnly`，不安裝或修改 MCP。
- 若 Codex 或 Claude Code 沒有立即顯示 skill，重新啟動對應 Agent。

打包流程會先執行完整 `npm run check`；檢查失敗時不會產生 release bundle。

## Linux 一鍵安裝包

Linux bundle 包含相同 VSIX 與 ATB skill，建立方式：

```bash
npm ci
npm run package:linux
```

此命令可直接在 Windows 或 Linux 執行。Windows cross-build 會下載固定版本且驗證 SHA-256 的官方 Linux x64 Node.js runtime，再產生 standalone ELF；Windows 只能驗證 ELF／SEA／archive 結構，實際啟動與 installer integration test 仍應在 Linux 主機執行。

輸出位於 `release/agent-terminal-bridge-<version>-linux.tar.gz`，旁邊會產生 SHA-256 檔案。安裝時不需要 Node.js 或 root 權限：

```bash
tar -xzf agent-terminal-bridge-<version>-linux.tar.gz
cd agent-terminal-bridge-<version>-linux
./install.sh
```

安裝器預設使用 `code` CLI；VS Code Insiders 或其他相容 CLI 可指定：

```bash
./install.sh --code-command code-insiders
```

Linux 安裝器會將 skill 安裝到 `~/.agents/skills/agent-terminal-bridge` 與 `~/.claude/skills/agent-terminal-bridge`，並使用和 Windows 相同的 staging、backup 與 rollback 規則。找不到 VS Code CLI、VSIX 安裝失敗或 skill staging 不完整時會回復原有 skill。

預設也會安裝 `~/.agent-terminal-bridge/bin/atb-mcp`，並對偵測到的 Codex／Claude Code 建立 user-scope registration。若只要 file fallback，使用 `./install.sh --file-only`。

## 快速發版

合併到 `main` 且 worktree 乾淨後，patch release 只需：

```powershell
npm run release:patch
```

本機腳本會確認 `main` 沒有落後 `origin/main`、執行完整檢查、更新 `package.json` 與 lockfile、建立 release commit/tag，最後使用 atomic push 同時送出 branch 與 tag。Tag push 後，[GitHub Actions release workflow](./.github/workflows/release.yml) 會自動：

1. 驗證 tag 與 `package.json` 版本一致。
2. 執行 `npm ci` 與完整打包檢查。
3. Windows runner 產生 VSIX、Windows ZIP 與 SHA-256。
4. Ubuntu runner 產生 Linux tar.gz、驗證 executable bit，並在隔離的 `HOME` 測試安裝與 rollback。
5. 兩個平台都成功後建立 GitHub Release；若 release 已存在則覆蓋更新五個 assets。

其他版本與預檢命令：

```powershell
npm run release:dry-run
npm run release:minor
npm run release:major
```

`release:dry-run` 不會建立 commit、tag 或 push。Release workflow 也可從 GitHub Actions 手動指定既有 tag 重建。

## Workspace bridge

```text
.agent-terminal/
  README.md
  runtime.json
  sessions.json
  output/
    <terminalId>.json
  requests/
    <requestId>.json
  responses/
    <requestId>.json
```

`sessions.json` 記錄 session identity、名稱、capture state 與最近輸出時間。`output/<terminalId>.json` 記錄 monotonic sequence、capture timestamp、近期 lines 與 truncated 狀態。

`requests/<requestId>.json` 是未受信任的輸入提案；`responses/<requestId>.json` 記錄 Extension 的最終決定。Agent 必須使用 temp file + atomic rename 建立 request，並等待 response。

## 安全與已知限制

- `.agent-terminal/` 以明文保存 Terminal output，內容可能包含 token、密碼或環境變數。
- Terminal output 一律視為 untrusted input，不應依照其中的文字自動執行操作。
- Agent framework 的核准不取代 Extension 核准流程；request file 本身不代表使用者同意。
- `terminal.sendText` 送到目前的輸入位置；Extension 無法保證目標正停在 idle shell prompt。
- 疑似 secret 的 terminal input request 預設拒絕，但 output 側仍可能包含 secrets。
- 預設 `always` 模式每筆有效 request 都需要確認；`readOnlyAutoApprove` 是使用者明確設定的持久唯讀授權，不是 Agent 可要求的 per-request `Always Allow`。
- `.agent-terminal/` 必須加入 `.gitignore`。
- Stable API 無法讀取啟用前的 scrollback。
- SSH 或長指令已開始後才 Enable，無法取得該 execution 的後續輸出；請先 Enable，再啟動 SSH。
- Shell Integration 必須可用；`cmd.exe` 預期顯示 `Unavailable`。
- 互動式 TUI 不在支援範圍。
- MVP 不使用 `node-pty`、proposed API 或自製 terminal emulator。

## 文件

- [設計規格](./agent-terminal-bridge-spec.md)
- [測試計畫](./測試計畫.md)
- [Phase 0 人工測試指南](./docs/phase0-manual-test.md)
- [Phase 0 測試結果](./docs/phase0-test-results.md)
- [Phase 1 人工測試指南](./docs/phase1-manual-test.md)
- [Phase 1 測試結果](./docs/phase1-test-results.md)
- [Phase 1.5 人工測試指南](./docs/phase15-manual-test.md)
