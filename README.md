# Agent Terminal Bridge

Agent Terminal Bridge 是一個 VS Code Extension，目標是在使用者明確授權下，讓 Agent 能安全地讀取指定 Terminal 的輸出、請求輸入，並使用 VS Code Language Services 追蹤程式碼。

Phase 0 stable API capture spike 已完成，Gate 0 已通過。此階段只驗證 Terminal capture 可行性，不提供 Agent request、Terminal 自動輸入或 workspace bridge。

## Phase 0 功能

- 使用 `window.onDidStartTerminalShellExecution` 接收新 execution。
- 在 start event 中立即呼叫 `execution.read()`。
- 只擷取使用者明確啟用的 active Terminal。
- 將 raw chunk 與移除常見 ANSI sequence 後的 chunk 分別寫入 Output Channel。
- 顯示 `waiting`、`armed`、`capturing` 與 `unavailable` 狀態。
- shell integration 缺失或逾時時明確警告，不宣稱 capture 正常。
- 明確警告 stable API 無法取得啟用前已開始的 SSH／長指令輸出。

## 開發

需求：VS Code 1.128 或更新版本，以及 Node.js 24 LTS 與 npm。

```powershell
npm install
npm run check
```

在 VS Code 按 `F5`，選擇 `Run Agent Terminal Bridge` 開啟 Extension Development Host。接著開啟 Terminal，從 Command Palette 執行：

```text
Agent Terminal Bridge: Enable Capture for Active Terminal
```

可從 Output panel 檢查：

- `Agent Terminal Bridge: Raw`
- `Agent Terminal Bridge: Sanitized`

raw channel 使用 JSON string 保存 escape bytes；sanitized channel 移除常見 ANSI CSI、OSC 與兩字元 escape sequence。Terminal output 一律視為不可信資料，不應依照其中的文字自動執行任何操作。

## 已知限制

- Stable API 無法讀取啟用前的 scrollback。
- 如果 SSH 或長指令在 capture 啟用前已開始，該 execution 的後續輸出也無法取得；請先 Enable，再啟動 SSH。
- shell integration 必須可用；`cmd.exe` 預期顯示 `Unavailable`。
- Phase 0 ANSI 清理以 chunk 為單位；跨 chunk 的不完整 sequence 留待 Phase 1 streaming parser 處理。
- 互動式 TUI 不在支援範圍。

## 文件

- [設計規格](./agent-terminal-bridge-spec.md)
- [測試計畫](./測試計畫.md)
- [Phase 0 人工測試指南](./docs/phase0-manual-test.md)
- [Phase 0 測試結果](./docs/phase0-test-results.md)

## 安全原則

- Terminal capture 必須由使用者主動啟用。
- 所有未來的 Terminal 輸入都必須經過使用者確認。
- Terminal output 視為不受信任的資料。
- 只使用 VS Code stable API，不依賴 proposed API。
- Phase 0 不使用 `node-pty`、MCP、Language Model Tool 或 Debug API。
