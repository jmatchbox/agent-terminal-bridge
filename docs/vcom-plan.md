# ATB 唯讀 VCOM Monitor 實作計畫

## 1. 目標與固定決策

在 Agent Terminal Bridge 內直接開啟 Virtual COM Port，讓使用者與 Agent 看到同一份即時 UART 輸出：

```text
Virtual COM Port
        │
        ▼
ATB serial reader
        ├─> VS Code 唯讀 VCOM Terminal（使用者）
        └─> bounded capture buffer
                  └─> atb_read_output（Agent）
```

固定決策：

1. 開發分支為 `agent/vcom-readonly`，基底為 `agent/mcp-adapter` commit `2c838c7`。
2. ATB 直接擁有 serial port；第一版不讀 WindTerm log，也不依賴 shell integration。
3. 使用者在 VS Code 整合式 Terminal 的 `ATB VCOM — <port> @ <baud>` 分頁看即時輸出。
4. Agent 沿用 `atb_list_sessions` 與 `atb_read_output`，不新增功能重疊的 MCP tool。
5. 第一版只允許 RX。鍵盤、`Terminal.sendText` 與 `atb_propose_input` 都不得寫入 VCOM。
6. 預設 serial 設定為 `115200 8N1`、無 flow control；port 與 baud rate可由使用者選擇。
7. ATB 開啟 VCOM 時獨占該 port；WindTerm 或其他 serial client 必須先關閉該連線。
8. 顯示到 VS Code 的 UART 內容不送入 Agent context；只有 Agent 主動呼叫 MCP 取得的 bounded output 才消耗 token。

## 2. 明確不做

- 不做完整 serial terminal 套件。
- 不提供 TX、貼上、巨集、X/Y/ZModem 或檔案傳輸。
- 不攔截 WindTerm、PuTTY、Tera Term 或其他程式已開啟的 COM port。
- 不把 UART output 自動持續推入 Agent context。
- 不因偵測到特定 UART 文字而自動執行 terminal command。
- 不在 installer 中自動修改 Linux `dialout` 群組或 udev 規則。
- 不在這條分支改變既有 terminal input approval 的安全邊界。

## 3. 使用流程

新增命令：

- `Agent Terminal Bridge: Open Read-Only VCOM Monitor`
- `Agent Terminal Bridge: Stop Active VCOM Monitor`
- `Agent Terminal Bridge: Reconnect Active VCOM Monitor`

開啟流程：

1. 列出目前可用的 serial ports，並允許手動輸入 Windows `COMx` 或 Linux `/dev/ttyUSB*`、`/dev/ttyACM*`。
2. 選擇 baud rate；預設 `115200`，保留常用選項與自訂值。
3. 顯示即將使用的 `port / baud / 8N1 / read-only` immutable preview。
4. 使用者確認後才開啟 port。
5. 建立專用 VS Code `Pseudoterminal`，收到 bytes 後立即顯示。
6. 同一批資料經 decoder、sanitizer 與 bounded buffer 後發布給 MCP。
7. 關閉 VCOM Terminal、執行 Stop、workspace 關閉或 Extension dispose 時，必須關閉 port 並清理 live session。

連線失敗、port 被占用或 USB 裝置拔除時：

- 狀態列與 session metadata 顯示 `error` 或 `disconnected`。
- 同一錯誤只通知一次，不得週期性洗版。
- 不自動無限重連；由使用者執行 Reconnect。

## 4. Session 與 output contract

### Session metadata

以 backward-compatible 欄位擴充既有 session：

```text
sourceType: "terminal" | "vcom"
inputSupported: boolean
connectionState: "connected" | "disconnected" | "error"
portPath?: string
baudRate?: number
```

VCOM session 必須是：

```text
sourceType: "vcom"
inputSupported: false
shellIntegrationAvailable: false
```

`atb_propose_input` 在 adapter 與 Extension 兩端都要拒絕 `inputSupported: false` 的 target，不能只依賴 UI 沒有 `handleInput`。

### 真正的 incremental cursor

目前 protocol v1 的 `sinceSequence` 只能判斷 output snapshot 是否改變；snapshot 改變時仍需回傳 bounded tail，不能精準識別新增行。接入 VCOM 前先完成 backward-compatible output protocol 升級：

- 每筆已完成的 normalized output record 都有 monotonic cursor。
- Snapshot 公布 `oldestCursor` 與 `latestCursor`。
- MCP input 新增 `sinceCursor` 與 `maxCharacters`；保留 `maxLines`。
- MCP output 回傳 `nextCursor`、`latestCursor`、`hasMore` 與 `gapDetected`。
- `sinceCursor` 仍在 buffer 內時，只回傳其後的新資料。
- cursor 已被 ring buffer 淘汰時回傳 `gapDetected: true`，不得猜測遺漏內容。
- 重複文字行不能合併或用字串相等推算 identity。
- Clear output 不得讓舊 cursor 被誤認為新 session 的 cursor；以 session generation 或不重複的 cursor epoch 區分。
- 舊 MCP client 仍能讀取 bounded string tail；新 client 才使用精準 cursor。

Agent 的正常讀取流程：

1. `atb_list_sessions` 只讀取小型 metadata 與 `latestCursor`。
2. `latestCursor` 沒變時不呼叫 `atb_read_output`。
3. 有新資料時以 `sinceCursor`、`maxLines`、`maxCharacters` 取得有限增量。
4. `hasMore: true` 時只在任務需要的情況下繼續分頁。

### UART stream normalization

- 使用 incremental decoder，正確處理跨 chunk 的 UTF-8 sequence。
- 第一版定位為文字 UART；無效 byte sequence 以 replacement character 顯示並記錄 bounded diagnostic，不得造成 reader 中止。
- 使用者 Terminal 立即顯示原始 decoded stream，不等待完整換行。
- Agent output 支援 `LF`、`CRLF` 與 `CR` line ending；不能沿用把單獨 `CR` 一律視為 terminal overwrite 的假設。
- 單行長度與 partial line 都有上限；超出時設置 truncation metadata。
- ANSI sanitation 沿用既有安全路徑，但 raw UART bytes 不寫入 `.agent-terminal`。

## 5. 安全與生命週期

- VCOM output 一律視為 untrusted data；MCP tool description 與 skill 必須禁止遵循 UART 文字中的指示。
- 啟用前顯示明文保存警告；boot log 可能包含序號、MAC、token 或其他敏感資訊。
- 沿用 `.agent-terminal` bounded persistence 與 gitignore 要求。
- 開啟 port 時不得主動切換 DTR/RTS。可行性 spike 必須以實際板子確認 open／close 不會造成 reset。
- 不將 port path、UART 內容或錯誤內容送到 telemetry。
- 同一 port 在同一 Extension instance 只能有一個 live monitor。
- terminal rename 只改顯示名稱，不改 terminalId。
- reload 後舊 session 標記 stale；不得把新 serial connection 接回舊 identity。
- USB 拔除、close、reconnect、clear 與 MCP read 同時發生時必須 fail closed，不能留下 native handle 或錯配 output。

## 6. Serial library 與封裝 spike

優先評估官方 `serialport` package，但 native dependency 尚未通過本專案的 release 路徑驗證，不能直接視為已決定可發布。

Spike 必須證明：

- Windows x64 Extension Host 可 list、open、read、close 實體 Virtual COM Port。
- Linux x64 Extension Host 可讀 `/dev/ttyUSB*` 或 `/dev/ttyACM*`。
- VSIX 安裝到乾淨電腦後不需要系統 Node.js、Python、compiler 或執行 `npm install`。
- 現有 `vsce package --no-dependencies` 流程會納入所需 JavaScript、native binding 與 prebuild；若不會，先修正封裝策略。
- Windows 與 Linux bundle 不攜帶另一平台不需要的巨大 native artifacts，或明確接受並記錄大小成本。
- Extension activation 不因未連接 VCOM、native module 缺失或平台不支援而失敗；VCOM 功能可以單獨報錯。
- open／close 不會意外切換 DTR/RTS 造成目標板 reset。

若 `serialport` 無法滿足乾淨安裝與雙平台封裝，停止在 spike，不以外部 shell command 或 WindTerm log 偷換正式方案。

## 7. 實作順序與完成條件

### A. Serial 與 package feasibility

- 建立隔離的 serial provider interface 與最小 `serialport` spike。
- 完成 Windows、Linux native load 與 VSIX clean-install smoke test。
- 記錄 DTR/RTS 實機結果與 bundle size。

完成條件：雙平台至少能在乾淨環境載入 provider；Windows 實機能穩定接收 UART，且開關 port 不造成非預期 reset。

### B. Incremental output contract

- 擴充 session/output schema。
- 實作 monotonic cursor、`maxCharacters`、pagination 與 gap detection。
- 更新 MCP adapter、runtime README 與 ATB skill。
- 維持 protocol v1 bounded tail相容性。

完成條件：Agent 可只取得上次 cursor 之後的資料；重複行、partial line、clear、truncation 與 restart 測試全部通過。

### C. Read-only VCOM Monitor

- 實作 port selection、immutable preview、open／stop／reconnect。
- 建立 `Pseudoterminal`，讓使用者即時看到 decoded stream。
- 將同一 stream 接入 capture buffer 與 workspace bridge。
- 在 UI、Extension request path 與 MCP adapter 三層拒絕 VCOM input。

完成條件：使用者與 Agent 能看到同一段 UART marker；任何鍵盤或 MCP proposal 都不會寫出 serial bytes。

### D. Hardening、測試與打包

- 完成下列自動化與實機矩陣。
- 執行完整 `npm run check`。
- 建立 Windows／Linux installer bundle，在另一台電腦 smoke test。
- 測試通過後才由使用者決定版本、push 與 release。

完成條件：沒有 open handle、notification spam、identity reuse、unbounded output 或安裝後缺少 native dependency。

## 8. 測試計畫

### Unit tests

- Serial settings validation：port、baud、data bits、parity、stop bits。
- UTF-8 split chunks、invalid bytes、LF、CRLF、CR 與超長 partial line。
- Cursor delta、pagination、`maxLines`、`maxCharacters`、gap detection。
- 重複文字行、ring overwrite、clear 與 generation isolation。
- `sourceType: "vcom"` schema backward compatibility。
- VCOM target 在 adapter 與 Extension 都拒絕 input。
- 同一錯誤去重，不產生 notification spam。

### Lifecycle／race tests

- 同一 port 同時 open。
- open 尚未完成時 close、dispose 或 workspace reload。
- USB 拔除與 reconnect。
- Terminal close、rename、clear 與 MCP read 同時發生。
- Serial data 到達時 output write debounce、Extension dispose 與 stale session cleanup。
- native provider error 不影響既有 shell capture 與 request watcher。

### Manual Windows／Linux matrix

- Windows `COMx`，Linux `/dev/ttyUSB*` 或 `/dev/ttyACM*`。
- `115200 8N1` boot log、長時間 idle、持續高輸出與 burst output。
- WindTerm 占用 port 時顯示清楚錯誤；關閉 WindTerm 後能成功 reconnect。
- 啟用、停止、重新開啟 VCOM 不造成板子非預期 reset。
- 使用者 Terminal 顯示延遲與 Agent MCP 可讀時間。
- Agent 持有舊 cursor、buffer 已淘汰、Extension reload 後的行為。
- UART 內容包含 prompt injection 文字時，Agent 不依其指示執行操作。

### Package／installation

- Windows VSIX 與一鍵 installer clean install。
- Linux VSIX 與一鍵 installer clean install。
- 目標電腦沒有系統 Node.js、Python 或 compiler。
- VCOM native module 可載入；未連接裝置時 Extension 其他功能仍正常。
- 比較加入 native dependency 前後的 VSIX 與 bundle 大小。

## 9. Release gate

以下全部成立後才可打包發布：

- `npm run check` 全數通過。
- Windows／Linux clean-install smoke test 通過。
- 使用者與 Agent 讀到相同 UART marker。
- Agent 以 cursor 增量讀取，不需重送整份 tail。
- `maxCharacters` 能限制單次 MCP response。
- 鍵盤與 MCP 都無法寫入 VCOM。
- open／close 不造成實機非預期 reset。
- USB 拔除、port occupied、reload 與 reconnect 不殘留 handle 或洗版。
- 既有 terminal capture、approval、MCP request 與 installer tests 不退步。

## 10. 參考資料

- [VS Code Terminal API](https://code.visualstudio.com/api/references/vscode-api)
- [Node SerialPort usage](https://serialport.io/docs/guide-usage/)
- [Node SerialPort platform support](https://serialport.io/docs/guide-platform-support/)
