# Agent Terminal Bridge

Agent Terminal Bridge 是一個 VS Code Extension，目標是在使用者明確授權下，讓 Agent 安全地讀取指定 Terminal 的近期輸出，並提出需要逐筆確認的 Terminal input request。

Phase 1.5 Request State Machine 已實作：除了 Phase 1 的 read-only capture，Agent 可透過 workspace request file 提出 Terminal input；每一筆有效 request 都必須由使用者在 Extension modal 選擇 Paste Only、Run 或 Reject。Code trace 尚未實作。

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

## Workspace bridge

```text
.agent-terminal/
  README.md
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
- Agent framework 的核准不取代 Extension modal；request file 本身不代表使用者同意。
- `terminal.sendText` 送到目前的輸入位置；Extension 無法保證目標正停在 idle shell prompt。
- 疑似 secret 的 terminal input request 預設拒絕，但 output 側仍可能包含 secrets。
- 第一版沒有 Always Allow，每筆有效 request 都需要確認。
- `.agent-terminal/` 必須加入 `.gitignore`。
- Stable API 無法讀取啟用前的 scrollback。
- SSH 或長指令已開始後才 Enable，無法取得該 execution 的後續輸出；請先 Enable，再啟動 SSH。
- Shell Integration 必須可用；`cmd.exe` 預期顯示 `Unavailable`。
- 互動式 TUI 不在支援範圍。
- Phase 1.5 不使用 `node-pty`、proposed API、MCP、Language Model Tool 或 Debug API。

## 文件

- [設計規格](./agent-terminal-bridge-spec.md)
- [測試計畫](./測試計畫.md)
- [Phase 0 人工測試指南](./docs/phase0-manual-test.md)
- [Phase 0 測試結果](./docs/phase0-test-results.md)
- [Phase 1 人工測試指南](./docs/phase1-manual-test.md)
- [Phase 1 測試結果](./docs/phase1-test-results.md)
- [Phase 1.5 人工測試指南](./docs/phase15-manual-test.md)
