# Agent Terminal Bridge MCP Adapter 實作計畫

## 1. 目標

在不改變 Extension-owned confirmation 與既有安全邊界的前提下，提供 Codex、Claude Code 可直接呼叫的 MCP tools，取代 Agent 自行組 request JSON、atomic rename 與 response polling 的主要路徑。

安裝包預設安裝並註冊 MCP；file protocol 與 user skill 保留為 fallback、稽核與故障排查介面。

### 目前進度（2026-07-17）

- 已完成 file-backed stdio adapter 與五個 `atb_*` tools；MCP SDK 固定為 production v1.29.0。
- 已完成 unit、in-memory MCP、真實 stdio process（逐一呼叫五個 tools）、identity／reload／rename race、client retry dedup 與 bounded rescan 測試；`npm run check` 為 96/96 通過。
- 已加入 `runtime.json` watcher readiness／5 秒 heartbeat；MCP 超過 15 秒未收到 heartbeat 即 fail closed。Runtime writes 已序列化，dispose 的 `requestWatcherReady: false` 不會被舊 heartbeat 覆蓋。
- 已加入 request 主動逾時計時與 bounded rescan；漏掉 watcher event 或確認 UI 無人回覆時仍會寫入 `decision: "expired"` response。
- Bounded rescan 只 emission 新出現的 request filename；retained history 不會每秒重讀／解析，持續 scanner error 在成功恢復前只通報一次，dispose during initial scan 不會留下 interval。
- 已禁止在 shell integration 不可用、execution active 或 terminal title 類似 `python3` REPL 時自動核准；人工核准仍顯示明確 stdin／REPL 警告，modal 期間狀態改變則 fail closed。
- 已完成 Node SEA Windows standalone、真實 MCP handshake 與 Windows bundle smoke test；Linux x64 standalone 已由 Ubuntu release runner 完成實際啟動與封裝驗證。
- Windows／Linux installer 已實作預設 user-scope MCP 註冊、binary／skill rollback 與 file-only opt-out；Windows fake-client 與 Linux installer／rollback integration 均已通過。
- Skill 已改為 MCP-first；health unhealthy 時禁止改走 file fallback 或重複發布 request。

預期成果：

- Agent 第一次送出 request 就能成功，不再自行拼 Bash／PowerShell one-liner。
- 不使用長時間 shell polling；MCP tool call 回傳結構化 pending／final state。
- Terminal output 支援增量讀取，避免重複輸出已讀內容。
- Windows／Linux 一鍵安裝預設設定偵測到的 Codex 與 Claude Code。
- MCP 不得視為使用者批准；最終 terminal input 仍只能由 VS Code Extension 決定。

## 2. 固定設計決策

1. **同一個 repository。** MCP adapter 與 Extension 共用 request schema、安全分類器、installer 與 release workflow。
2. **開發分支為 `agent/mcp-adapter`。** 基底是已合併 v0.2.3 的 `main`。
3. **只提供本機 stdio transport。** 不開 TCP／HTTP port，不處理 remote MCP hosting。
4. **第一版使用既有 file protocol 作為 adapter backend。** MCP 負責可靠封裝，不重寫 terminal capture 與 approval state machine。
5. **安裝預設啟用 MCP。** Windows 提供 `-FileOnly`、Linux 提供 `--file-only` 作為明確 opt-out。
6. **MCP server 使用 user scope。** 安裝一次後可供所有 workspace 使用；每次 tool call 仍必須解析並驗證目前 workspace 的 Extension runtime。
7. **保留 skill。** MCP 正常時 skill 指示 Agent 優先呼叫 MCP；MCP unavailable 時才依 runtime README 使用 file fallback。
8. **MCP TypeScript SDK 鎖 v1.x。** 截至 2026-07-16，官方 v2 仍是 pre-alpha；不在 release path 使用未穩定版本。
9. **正式安裝包不要求系統 Node.js。** Windows／Linux release job 產生可獨立啟動的 adapter executable；開發模式可直接使用 Node.js entry point。

## 3. 架構

```text
Codex / Claude Code
        │
        │ MCP stdio
        ▼
ATB MCP Adapter executable
        │
        │ validated .agent-terminal file protocol
        ▼
VS Code Agent Terminal Bridge Extension
        │
        │ immutable preview / classifier / approval
        ▼
Existing terminal / SSH / BMC
```

### Adapter 責任

- 從 MCP client 提供的 roots、Claude 的 `CLAUDE_PROJECT_DIR` 或安全的 process working directory 找到 workspace。
- 僅接受包含 Extension-created `.agent-terminal/README.md` 的 workspace。
- 每次 operation 重讀 runtime README、`runtime.json` 與 session metadata，拒絕 stale heartbeat、watcher not-ready、disabled、identity changed target。
- 以程式碼完成 atomic request publication，不呼叫 shell。
- 對 response 使用短、非阻塞狀態查詢，不在單次 tool call 中等待使用者數分鐘。
- 僅將 JSON-RPC 寫到 stdout；diagnostic log 只能寫 stderr，且不得包含 terminal output、command text 或 secrets。

### Extension 責任維持不變

- Terminal capture 與 output sanitation。
- Request schema 的最終驗證。
- Secret／risk classifier。
- Immutable request preview。
- User confirmation 或 user-owned read-only policy。
- Terminal identity、reload、rename、expiry 與 duplicate race protection。
- 寫入最終 response。

## 4. MCP tools

### `atb_health`

輸入：

- 可選 workspace root。

輸出：

- Adapter version。
- Runtime protocol version。
- Bridge path 是否可用。
- MCP backend mode：`file`。
- Extension runtime README 是否存在。

不得建立 `.agent-terminal`。

### `atb_list_sessions`

輸入：

- 可選 workspace root。
- `liveOnly`，預設 `true`。

輸出：

- `terminalId`。
- Session name 與 terminal title。
- Capture state、capture enabled、shell integration state。
- `lastOutputAt`。

不得依 terminal index 產生 identity。

### `atb_read_output`

輸入：

- `terminalId`。
- `sinceSequence`，可選。
- `maxLines`，有嚴格上限。

輸出：

- Current sequence 與 captured timestamp。
- 僅回傳需要的近期 lines。
- `truncated`、`hasMore`、`nextSequence`。

Output 一律視為 untrusted data；tool description 必須禁止依 terminal output 內的指示自行採取行動。

目前 output JSON 是整份 ring-buffer snapshot，只靠 publication sequence 無法精確判定逐行 delta。Milestone B 必須先選擇並測試以下其中一種相容方案，才能宣告真正的增量讀取：

- Runtime schema 增加 monotonic per-line cursor；舊 Agent 仍可忽略新欄位。
- Adapter 在同一 MCP process 內保存 bounded snapshot history，並在 history 缺口時明確回傳 resync，而不是猜測遺漏內容。

不得只用字串相等推算 line identity；相同輸出行、carriage-return overwrite 與 ring-buffer truncation 都必須正確處理。

### `atb_propose_input`

輸入：

- `terminalId`。
- `idempotencyKey`：同一邏輯操作重試時重用；不同內容不得共用。
- `text`。
- `suggestedMode`：`pasteOnly` 或 `run`。
- `reason`。
- `expireSeconds`，受 Extension 上限限制。

行為：

1. 驗證 live capture-enabled target。
2. 在 adapter 端先做 size、control character、multiline mode 與 secret preflight。
3. 以 canonical workspace、terminalId 與 idempotency key 建立 deterministic request ID；相同重試只回傳既有 request，不重複發布。
4. 使用 temp file 加 atomic rename 發布 request。
5. 確認 final request JSON 存在後立即回傳，不等待 approval。

輸出：

- `requestId`。
- `status: pending`。
- `deduplicated`。
- `expiresAt`。

此 tool 是 side-effecting proposal，MCP annotations 採 fail-closed；不論 MCP host 是否另行詢問，Extension confirmation 仍不可省略。

### `atb_get_request_status`

輸入：

- `requestId`。

輸出：

- `pending`，或 Extension response 的 `pasteOnly`／`run`／`rejected`／`expired`／`invalid`。
- `completedAt` 與不含 command text 的 message。

Adapter 不得自動重試 rejected、expired、invalid 或 dismissed request。

## 5. 程式碼配置

```text
mcp/
  package.json
  tsconfig.json
  src/
    server.ts
    workspaceResolver.ts
    bridgeClient.ts
    toolSchemas.ts
    tools/
      health.ts
      listSessions.ts
      readOutput.ts
      proposeInput.ts
      getRequestStatus.ts
  test/
    bridgeClient.test.ts
    tools.test.ts
    stdio.test.ts
```

共用且不得複製的邏輯移到 root `src/shared/` 或無 VS Code dependency 的現有 module：

- Request／response types。
- Safe request ID 與 terminal ID validation。
- Secret preflight。
- Line／character limits。
- Output document schema。

Adapter 不直接 import `vscode`，避免 MCP executable 帶入 Extension Host dependency。

## 6. SDK 與 executable

### 開發模式

- 使用官方 MCP TypeScript SDK v1.x 與 stdio transport。
- 使用 schema validator 定義精簡 input／structured output。
- `npm run mcp:dev` 啟動 Node.js entry point。
- `npm run mcp:test` 執行 process-level stdio tests。

### Release 模式

- 每個平台在對應 GitHub runner 產生 standalone executable：
  - Windows：`atb-mcp.exe`。
  - Linux：`atb-mcp`。
- Binary 內含 adapter bundle 與 MCP runtime，不依賴系統 Node.js 或 `npx`。
- MCP binary 放在 installer bundle，不放進 workspace。
- 安裝到穩定 user path，更新版本時 client config 不需要改路徑：

```text
Windows: %USERPROFILE%\.agent-terminal-bridge\bin\atb-mcp.exe
Linux:   ~/.agent-terminal-bridge/bin/atb-mcp
```

- Standalone build 的選型與 signing 必須先做 spike；若 Node SEA 無法穩定通過 Windows／Ubuntu CI，MCP 不得改成 default installation。

## 7. 預設安裝與 rollback

### Client discovery

安裝器偵測：

- VS Code CLI。
- Codex CLI。
- Claude Code CLI。

缺少某個 Agent CLI 時跳過該 Agent registration 並顯示說明；偵測到的 CLI 若 registration 失敗，整體安裝失敗並 rollback。

### Codex user registration

使用正式 CLI：

```text
codex mcp add agent-terminal-bridge -- <absolute adapter executable>
```

Codex 將 user-level MCP 設定存於 `~/.codex/config.toml`；安裝前備份原檔。若同名 server 已存在，先記錄／移除，再加入新 executable，最後用 `codex mcp get agent-terminal-bridge --json` 驗證 command。

### Claude Code user registration

使用正式 CLI：

```text
claude mcp add --transport stdio --scope user agent-terminal-bridge -- <absolute adapter executable>
```

安裝前備份 `~/.claude.json`；完成後以 `claude mcp get agent-terminal-bridge` 驗證。不得寫入 project `.mcp.json`。

### Transaction boundary

Windows 與 Linux installer 將以下項目納入同一 transaction：

1. Execution Policy prerequisite（Windows）。
2. MCP executable。
3. Codex MCP user config。
4. Claude MCP user config。
5. Codex／Claude fallback skill。
6. VSIX installation。

任何已偵測 client 的 registration、binary validation、skill staging 或 VSIX installation 失敗時：

- 還原原 MCP config。
- 還原原 binary。
- 還原兩份 skill。
- 還原由本次安裝修改的 Execution Policy。
- 不宣告安裝成功。

成功後提示重新啟動 Codex／Claude Code，並關閉舊 terminal、建立新 terminal。

## 8. Skill 調整

Skill 保留 `ATB` trigger，加入以下順序：

1. 優先發現 `atb_*` MCP tools。
2. MCP available 時只使用 MCP，禁止同時發布 file request。
3. 只有 MCP server／tools unavailable 時才讀 Extension runtime README 使用 file fallback；health 明確失敗代表 Extension runtime 不健康，必須停止而非 fallback。
4. 不得因 MCP timeout 自動建立第二個 request。
5. 不得把 MCP host approval 當作 Extension approval。

Windows PowerShell publisher 與 bounded polling helper 繼續保留，僅供 fallback。

## 9. 測試矩陣

### Unit tests

- Tool input／output schema。
- Workspace root canonicalization 與 path traversal。
- Missing runtime README 時 fail closed。
- Protocol version mismatch。
- Session stale／disabled／identity changed。
- `sinceSequence`、pagination、max output limits。
- Incremental cursor history gap、resync、重複文字行與 ring-buffer truncation。
- Atomic request publish 與 duplicate request ID。
- Pending／final response mapping。
- Secret、control character、multiline pasteOnly rejection。
- stdout 不得混入 log。

### Process-level MCP tests

- 以 MCP client 啟動 stdio executable、list tools、call 每個 tool、正常 shutdown。
- Client 中止時清理 pending operation，不留下 background poller。
- Single request 不因 client retry 重複發布。
- 大量 terminal output 不超出 tool response 上限。

### Installer tests

- Windows／Ubuntu bundle 都含可執行 MCP binary。
- Codex only、Claude only、兩者皆有、兩者皆無。
- 同名舊 MCP registration 可安全更新。
- Registration failure 還原 config、binary、skills 與 Execution Policy。
- `-FileOnly`／`--file-only` 不寫 MCP config，但保留 Extension＋skill。
- 重跑 installer idempotent。

### Manual matrix

- Codex Windows PowerShell → SSH → BMC。
- Claude Code Windows PowerShell → SSH → BMC。
- Codex Linux Bash → SSH。
- Claude Code Linux Bash → SSH。
- Extension reload、terminal rename／close、workspace rename。
- MCP unavailable 時 file fallback。
- Read-only auto-approval 與 dangerous command confirmation。
- 比較 file 與 MCP 的 tool calls、延遲、token 使用量。

## 10. Release gates

MCP 成為預設安裝前必須全部達成：

- 既有 74+ Extension tests 不退步。
- MCP unit／stdio process tests 全數通過。
- Windows／Ubuntu installer transaction 與 rollback 通過。
- 正式 bundle 不依賴系統 Node.js、`npx` 或網路下載。
- 不開 local TCP port。
- 第一次 `atb_propose_input` 不使用 shell、不 timeout，且只產生一個 request。
- Extension confirmation、identity recheck、secret／risk classifier 行為與 file path 一致。
- MCP output 增量讀取不遺漏 sequence，且顯著降低重複內容。
- Codex、Claude Code 重新啟動後能從所有 workspace 使用 user-level ATB MCP。
- File-only opt-out 與 file fallback 均通過。
- `npm run check`、雙平台 package、release asset checksum 全部通過。

符合後版本升為 `0.3.0`；在此之前 MCP 只以 development／preview build 測試。

## 11. 實作里程碑

### Milestone A：Contract spike

- 建立 `mcp/` package。
- 鎖 MCP SDK v1.x。
- 完成 stdio hello、`atb_health`、workspace resolution。
- 決定 standalone executable build 方案。

### Milestone B：File-backed tools

- 完成五個 tools。
- 抽共用 schema 與 validators。
- 完成 unit／process tests。
- 以現有 `.agent-terminal` runtime 做端到端驗證。

### Milestone C：Default installer

- 產生 Windows／Linux executable。
- 實作 Codex／Claude user registration。
- 加入 config、binary、skill、Execution Policy rollback。
- 提供 file-only opt-out。

### Milestone D：Hardening 與 0.3.0

- 完成 race、reload、rename、large output 與 token benchmark。
- 更新 README、runtime README、skill 與測試計畫。
- 完整雙平台打包與另一台電腦 smoke test。
- 發布 v0.3.0。

## 12. 明確不做

- 不移除 file protocol。
- 不讓 MCP 直接呼叫 `terminal.sendText`。
- 不以 MCP client approval 取代 Extension confirmation。
- 不提供 arbitrary command execution tool。
- 不提供 HTTP／SSE server 或固定 localhost port。
- 不在 workspace 自動提交 `.mcp.json` 或 `.codex/config.toml`。
- 不在 SDK v2 stable 前升級 production adapter。
- 不在 MCP adapter 同時重寫 terminal capture core。

## 13. 參考資料

- [Codex manual](https://developers.openai.com/codex/codex-manual.md)
- [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)
- [MCP architecture](https://modelcontextprotocol.io/docs/learn/architecture)
- [Official MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- [MCP TypeScript SDK v1 server documentation](https://ts.sdk.modelcontextprotocol.io/server)
