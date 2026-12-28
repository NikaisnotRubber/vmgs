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

## Hono v5 與迭代開發策略

- **前後端單一事實來源與型別安全 RPC**：GUI API DTO 與路由契約集中定義於純型別、零 Node/DB 相依的 `src/api-contract.ts`（`web-src/types.ts` 僅重匯出，維持 `tsconfig.web.json` 的 `"types": []`）。後端 `src/http.ts` 以 `createFactory<HttpEnv>()`（`defineHandler`／`defineMiddleware`）、`hono/cookie` 與鏈式路由註冊並匯出 `AppType`；前端統一透過 `web-src/api.ts`（`hc<GuiApiApp>` + `parseResponse` + `DetailedError`）存取 API，不得散落手寫 `fetch` 或任意 `as T` 轉型。新／改 GUI 路由須由 `test/rpc-contract.test.ts` 的編譯期型別檢查與 `testClient` 驗證覆蓋。
- **Hono v5 `/jsx/signal` 與 `/jsx/dom` 去樣板化**：優先復用 `web-src/signals.ts` 的 `useStableRef`、`bindInput`、`bindSelect`、`bindCheck`、`useIndeterminate` 與 `useDialogController`；善用 Hono v5 原生接受 `SignalLike` 屬性與元件作用域 `signal()`／`effect()`（登出卸載自動清理敏感草稿與操作權杖），避免新增全域 `document.getElementById`、`document.addEventListener` 或重複的事件轉型樣板。頂層介面維持以 `ErrorBoundary` 保護。
- **穩定 ref 與 DOM 副作用**：傳給 `effect`／`bindTableSelection` 的 ref 回呼須以 `useStableRef` 固定參考；清理函式須完整還原所寫入的 DOM 屬性與樣式，避免重繪時殘留狀態。
- **主題與可讀性**：全站預設光明模式（`<meta name="color-scheme" content="light">`），色票統一於 `web/style.css` 的 `:root` 定義光明預設值，並於 `:root[data-theme="dark"]` 與 `:root:has(> head > meta[name="color-scheme"][content="dark"])` 直接覆寫黑暗色票（避免在嵌合 WebView 中依賴 `light-dark()` 間接解析）；主題狀態與跨分頁同步由 `web-src/theme.ts` 集中維護。
- **窄欄排版與最小化迭代**：變更採最小化可行修改（先減去冗餘複雜度再新增）；修 UI 問題時同時更新獨立預覽檔並驗證語法、`pnpm check`、`pnpm test`、`git diff --check`。若使用者要求「先報告不修改」，僅輸出根因與修正建議，未確認前不得直接更動程式。

## 權限與資料完整性

- AD 登入、Explorer 應用程式角色、VM 幹部與 Windows Administrators 分開處理。僅以已驗證的工作階段與伺服器端指派決定權限。新增 GUI 路由時核對 `src/http.ts` 的唯讀清單，同時驗證直接請求、同源與本機限制。操作權杖不得替一般帳號升權。
- 僅 System admin 可管理權限與查詢建議帳號。角色變更須撤銷該帳號的工作階段及排程授權。登出時清除前一帳號的查詢來源及私有資料，驗證由管理員切換為 users 的流程。
- CSV 與 XLSX 共用人員補全閘門和整次匯出時限。人員服務無回應時應續傳已知欄位。禁止將 AD 密碼或人員目錄回應寫入角色表。
- 只有完整的 Administrators 採集才能判定非成員。部分成功仍保留已確認的成員，其餘為未知。主查詢、反查、篩選、複製及匯出須維持三態一致。
- 已發行的 migration 保留原檔，新增版本並登錄於 `src/db.ts`。測試採用隔離的新資料庫。先執行 `pnpm build:web` 再測試，避免靜態資源測試使用過期的前端。
