# VMGS Explorer 開發規範

- 本專案是獨立的 Ubuntu／Bun 1.5／Hono v5／PostgreSQL 服務，前端採純 CSR（`web-src/*.tsx`，使用 `hono/jsx/dom` 與 `hono/jsx/signal`，建置期經 `bun build` 產出離線靜態 `web/dist/app.js`）與 REST API。前端只負責輸入、呈現和 API 呼叫。
- 依 `docs/SPEC.md`、`docs/explorer-ui-ux.md`、`docs/explorer-user-view.md` 及現行的 `docs/architecture.md` 開發。舊 Python／SQLite 規格與現行實作差異記於 `docs/implementation-status.md`。
- 修改前說明檔案、API、資料模型、影響、測試及 OA／RD 驗證範圍。資料庫 schema 與登入／權限規則變更須經使用者確認。
- 保留原始 Policy、VM、Windows 成員和帳號角色的授權證據交集。SDP 申請代表待開通配對，只可進入專用申請區及主查詢的來源投影。
- 修改登入、Windows RPC 認證、手動採集或排程前，先讀 `docs/collection-login.md`；失敗快照須保留先前已發布的資料。
- 所有外部整合設定由環境變數或掛載檔注入，採集停用時仍可啟動查詢。禁止提交實際 `.env`、`credentials.json`、憑證、資料庫或任何公司內部秘密。
- 業務名稱、必要註解及文件採繁體中文，穩定 API／DB 代碼可保留英文。共用 UI、驗證及查詢規則優先沿用既有元件。
- 保留與業務相符的 API 契約、資料一致性及測試。程式修改後執行 `pnpm check`、`pnpm test`、`git diff --check`、`git status --short`。整合測試只使用隔離 PostgreSQL，設定 `DDP_TEST_POSTGRES=1`。
- 未經授權不得 commit、push、清除資料庫、刪除 Docker volume 或修改真實環境設定。測試限制與真實環境待驗證事項須據實回報。
