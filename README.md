# Agent Terminal Bridge

Agent Terminal Bridge 是一個 VS Code Extension 的設計專案，目標是在使用者明確授權下，讓 Agent 能安全地讀取指定 Terminal 的輸出、請求輸入，並使用 VS Code Language Services 追蹤程式碼。

目前此 repository 收錄設計與驗證文件，尚未包含 Extension 實作。

## 文件

- [設計規格](./agent-terminal-bridge-spec.md)
- [測試計畫](./測試計畫.md)

## 核心原則

- Terminal capture 必須由使用者主動啟用。
- 所有 Terminal 輸入都必須經過使用者確認。
- Terminal output 視為不受信任的資料。
- 優先使用 VS Code stable API，避免依賴 proposed API。
- 對疑似密碼、token 與 private key 的輸入採安全預設。

## 狀態

Draft：目前處於規格與測試規劃階段。
