# Code Review 報告 — Agent Terminal Bridge

- **日期**：2026-07-15
- **範圍**：`agent/phase-2-confirmed-input` 分支相對 `main` 的全部變更（Phase 0–2 完整實作，約 4,800 行），加上未 commit 的工作區變更與三個未追蹤新檔（`src/approvalModel.ts`、`src/requestPreviewProvider.ts`、`test/approvalModel.test.ts`）
- **方法**：8 個獨立掃描角度（逐行掃描、行為移除稽核、跨檔追蹤、重用、簡化、效率、架構層次、慣例）產出 29 個候選，去重為 24 個後逐一驗證（CONFIRMED / PLAUSIBLE / REFUTED），依嚴重度排序取前 10 名

## 整體評價

核心架構站得住：watcher → state machine → bridge 的 exactly-once 流程、原子寫入、identity 前後雙重驗證經逐一追蹤都正確，測試覆蓋紮實。

最需要優先處理的是前 4 項正確性問題：

- 兩個 riskClassifier 回歸均經實測確認，由本次**未 commit** 的改寫（secret regex 加固＋tokenizer 重寫）引入
- 第 3 項會讓 agent 永久等不到回應
- 第 4 項直接違反 spec 中新加的規定（invalid response 的 terminalId 必須為 null）

---

## 前 10 項發現（依嚴重度排序）

### 1. 反斜線吞掉分隔符，破壞性指令躲過風險分類 ⚠️ CONFIRMED（實測）

**位置**：`src/riskClassifier.ts:218`

`splitCommandSegments` 把反斜線當 POSIX escape 吞掉下一個字元，分隔符前有 `\` 時不切段，後面的破壞性指令完全躲過風險分類。

**失敗情境**：`classifyRisk("cd data\; rm -rf /")`（Windows 路徑結尾常有反斜線）→ 只產生一個 segment，`rm -rf /` 不在 segment 開頭 → 不觸發任何 destructive 警告，直接以低風險呈現給使用者。改寫前的舊版 split 會正常切段並標記。

### 2. secret 偵測回歸：裸 `secret` 關鍵字遺失 ⚠️ CONFIRMED（實測）

**位置**：`src/riskClassifier.ts:39`

secret 偵測 regex 改寫時遺失了裸 `secret` 關鍵字（只剩 `client_secret` / `secret_access_key` 等組合），一般 `secret=` 賦值不再被擋。

**失敗情境**：agent 請求 `export secret=correct-horse-battery` 或 `db_secret=hunter2hunter2` → `detectSecretLikeInput` 回傳 undefined（已實測），`rejectSecretLikeInput` 開啟時也不會自動 reject，機密字串一路進到 approval modal。改寫前版本會攔下。

### 3. approval 例外被吞，agent 永久等不到 response ⚠️ CONFIRMED

**位置**：`src/requestStateMachine.ts:139`（觸發點在 `src/approval.ts:21`）

`process()` 的 catch 只呼叫 `onError`（記 log），`requestApproval` 丟例外時不寫任何 response，且 requestId 已進 `seenRequestIds` 不會重試。

**失敗情境**：`previewProvider.show()`（approval.ts:21 新增的 openTextDocument / showTextDocument）任一時刻 reject → 例外被吞、response 檔永不產生、重送同 id 被去重擋掉 → agent 端無限等待。

**建議修法**：catch 裡應 finalize 成 error / invalid response。

### 4. invalid response 回聲未驗證的 terminalId，違反 spec ⚠️ CONFIRMED

**位置**：`src/requestProtocol.ts:72`

version / requestId 檢查排在 `TERMINAL_ID_PATTERN` 驗證之前，invalid response 會原樣回聲未驗證的 terminalId，違反 spec 第 257 行「invalid response 的 terminalId 必須為 null，不得偽造 identity」。

**失敗情境**：惡意請求檔帶 `version: 2` 加任意字串 terminalId → `parseRequestDocument` 在格式驗證前就回傳 `invalid(fileRequestId, terminalId, ...)` → 寫出的 response 含攻擊者提供的 terminalId，偽造了 identity。

### 5. persistToWorkspace 悄悄關掉整個 approval 功能 — CONFIRMED

**位置**：`src/extension.ts:102`

`persistToWorkspace=false` 時 bridge 為 undefined，`RequestManager` 完全不建立——「是否持久化輸出」這個設定悄悄關掉了整個 request/approval 功能。

**失敗情境**：使用者為了避免輸出明文落地而關閉 persistToWorkspace（package.json 描述只說 "Persist captured output"）→ agent 寫的 request 檔沒有任何 watcher 處理、無警告。兩個不相關的關注點被同一個開關綁死。

### 6. expireSeconds / defaultMode 設定完全沒被讀取 — CONFIRMED

**位置**：`src/requestProtocol.ts:111`

package.json 宣告的 `agentTerminal.requests.expireSeconds` 與 `defaultMode` 在 src/ 中完全沒被讀取；`expiresAt` 只驗證 `> createdAt`，agent 給的值照單全收。

**失敗情境**：操作者設 `expireSeconds: 60` 想限制核准時效 → 零效果；request 可把 expiresAt 設在數天後，modal 一直可操作。

**建議修法**：在 parse 時以設定值 clamp `expiresAt - createdAt`。

### 7. 重試判斷靠比對錯誤訊息字串 — CONFIRMED

**位置**：`src/requestWatcher.ts:72`

部分寫入的重試判斷靠 substring 比對人類可讀錯誤訊息 `.includes("incomplete or invalid")`，與 `requestProtocol.ts:66` 的文案硬耦合。

**失敗情境**：任何人改寫那句錯誤文案（潤稿、i18n）→ 重試靜默失效，agent 正常的慢速/非原子寫入在第一次讀取就被 finalize 成 invalid，agent 收到假的硬拒絕。

**建議修法**：改用結構化 reason code。

### 8. 預覽內容洩漏：Map 不清、編輯器不關 — CONFIRMED

**位置**：`src/requestPreviewProvider.ts:27`

`contents` Map 每次 `show()` 新增一筆、只在 `dispose()` 清空，且決策後不關閉 Beside 預覽編輯器——request 全文（可能含敏感內容）在 Reject 後仍留在畫面與記憶體。

**失敗情境**：長工作階段處理數百個 request → 每筆最多 8,192 字元的內容永久留在 Map；使用者按 Reject 表示「什麼都別送」，但含敏感字串的預覽仍開著沒人清。

**建議修法**：finalize 後 delete 該 URI 的條目並關閉預覽。

### 9. seenRequestIds 無上限成長 — CONFIRMED

**位置**：`src/requestStateMachine.ts:33`

`seenRequestIds` 只有 add 沒有 delete，連 `cleanupCompletedRequestHistory` 清檔案時也不動它，長駐視窗中無上限成長。

**建議修法**：在清理對應 response/request 時一併淘汰，或用 historyLimit 大小的 LRU。

### 10. capture 熱路徑每 chunk 重複性工作 — CONFIRMED

**位置**：`src/captureManager.ts:374`（含相關多處）

每個輸出 chunk 都做：

- `syncSession` 全量重寫 sessions.json（temp + rename）只為更新 lastOutputAt（`captureManager.ts:374`）
- `getConfiguration` 每 chunk 查詢（`captureManager.ts:365`、`:404`、`:519`）
- ring buffer 每 chunk 三次 O(maxLines) 複製（`captureManager.ts:399`、`workspaceBridge.ts:200`）
- ansi / lineParser 逐字元字串串接（`ansi.ts:6`、`lineParser.ts:37`）
- 診斷紀錄雙份 JSON.stringify（`captureManager.ts:364`、`:445`）

**失敗情境**：高流量指令（build log、`yes`）每秒觸發數百次 data event → 每次都付出整份 JSON 原子寫入＋設定查詢＋約 6,000 個陣列元素複製，磁碟佇列飽和、extension host GC 抖動。

**建議修法**：把快照與 metadata 寫入併進既有的 debounce flush；設定值快取並用 `onDidChangeConfiguration` 更新。

---

## 已確認但未入前 10 的清理項

| 位置 | 問題 |
|---|---|
| `src/captureManager.ts:199` / `:223` | `resolveRequestTarget` 與 `isRequestTargetCurrent` 重複同一段合法目標判斷式。這是安全閘門，分岔會出事——建議抽成單一 helper |
| `src/captureManager.ts:104` / `:404` | maxLines 在 enable 時與 publishOutput 各讀一次、預設值 2000 寫死兩處；mid-session 改設定會使 buffer 容量與 trim 長度不一致 |
| `src/requestStateMachine.ts:8` | `ApprovalDecision` 與 protocol 的 mode 字面值重複宣告，應改為 `SuggestedMode \| "rejected"` |
| `src/requestProtocol.ts:50` | `TERMINAL_ID_PATTERN` 與 `terminalRegistry.createTerminalId` 各自硬編同一格式，應共用 `isTerminalId` |
| `src/extension.ts:71` + `package.json:23` | phase0 命令別名是死鷹架；activationEvents 有殘留但 contributes.commands 沒有對應項 |
| `src/terminalRegistry.ts:32` | 公開的 `get()` 無人呼叫，死程式碼 |
| `src/lineParser.ts:12` | 單行 32,768 字元上限寫死，無對應設定（其他容量限制都可設定） |
| `src/requestProtocol.ts:138` | `isMultiline` 與 `countLines` 各自定義行界（目前行為一致，低嚴重度），建議 `isMultiline = countLines(text) > 1` |
| `src/approval.ts:41` | PLAUSIBLE：modal 會遮擋 Beside 預覽，決策時無法捲動閱讀（有緩解：全文也嵌在 modal detail 中） |
| `src/captureManager.ts:121` | PLAUSIBLE：spec 4.1 要求區分「enable 時已有執行中指令」的情境，目前只有通用 armed 警告，無法區分 mid-SSH 與 idle |
| `src/workspaceBridge.ts:104` | PLAUSIBLE：`responsesDirectoryPath` 僅測試使用，production 無人呼叫 |

## 被駁回的候選

- `RequestManager.start()` 重入導致 content provider 重複註冊：**不成立**——`start()` 只有 `extension.ts:31`（activate 內）一個呼叫點，每次啟用只跑一次。

---

## Codex 複核與修正結果

複核日期：2026-07-15。以下結論以目前 worktree、spec 與回歸測試為準。

| # | 複核結論 | 處理結果 |
|---|---|---|
| 1 | **成立，但原報告只描述了其中一種 shell。** POSIX shell 中 `\;` 不會執行第二段；PowerShell 中反斜線不是 escape，仍會以 `;` 切段。跨 shell classifier 必須採保守判斷。 | splitter 不再讓反斜線吞掉 `;`、`|`、`&`，新增 PowerShell 型態回歸測試。 |
| 2 | **成立。** `secret=` 與 `db_secret=` 都可繞過原 pattern。 | 補回裸 `secret` 與 `*_secret` assignment 偵測及測試。 |
| 3 | **成立。** approval UI 例外原本只記 log，不寫 response。 | approval UI 失敗會寫 `invalid` response，明確聲明沒有送出 terminal input；新增回歸測試。 |
| 4 | **成立。** 未通過 terminalId 格式驗證的值可能被回聲。 | 只保留通過共用 `isTerminalId` 的 identity；否則 invalid response 使用 `null`。 |
| 5 | **成立。** 設定名稱與描述只承諾控制 captured output，不應關掉 request bridge。 | bridge 永遠保留 sessions/request/response；`persistToWorkspace=false` 只停寫 output，並在 runtime README 說明。 |
| 6 | **成立。** 兩個設定都沒有實際效果。 | `expireSeconds` 改為強制的最大 request lifetime；無法合理套用且會放寬 required schema 的 `defaultMode` 設定已移除。 |
| 7 | **成立。** retry 依賴英文錯誤訊息。 | invalid candidate 新增結構化 `reasonCode`，watcher 只對 `incomplete-json` 重試。 |
| 8 | **成立。** preview Map 與 editor tab 沒有 request-level cleanup。 | 決策後立即清除內容、通知 virtual document 更新並關閉對應 tab；show 失敗也會清理。 |
| 9 | **資源問題成立，但原建議會削弱安全性。** 直接跟著檔案 cleanup 移除所有 tombstone，可能讓仍在處理或剛完成的 request 重送。 | 拆成永不提前淘汰的 in-flight Set，以及依 historyLimit 淘汰的 completed LRU；保留 burst／pending duplicate protection。 |
| 10 | **主要熱路徑問題成立；逐字元 parser 與雙份診斷 JSON 缺乏足夠證據，不能一概視為 bug。** | output snapshot 延後到 debounce flush 才建立；sessions metadata 改為 debounce；maxLines/stripAnsi 每個 session 快取。主要 O(maxLines) 複製與每-chunk atomic write 已移除。 |

其他清理中，target 判斷、maxLines 一致性、ApprovalDecision、terminalId helper、phase0 死別名、未使用 registry API 與 `isMultiline` 重複邏輯已一併整理。以下未修改：

- 32,768 字元 partial-line 上限是 parser 的固定安全界線，不必因其他限制可設定就視為缺陷。
- modal 遮住 Beside preview 是 VS Code modal 互動限制；全文仍在 modal detail，改成非 modal 會破壞既定確認邊界。
- VS Code API 無法可靠辨識 capture 啟用前已開始的 execution；目前對 armed 狀態一律顯示相同限制警告，比猜測 idle／mid-SSH 更安全。
- `responsesDirectoryPath` 雖目前只由測試使用，仍是合法 bridge path API，沒有正確性問題。

驗證結果：`npm run check` 通過，65 tests passed。
