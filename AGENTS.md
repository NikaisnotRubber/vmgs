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

- **前後端單一事實來源與型別安全 RPC**：GUI API DTO 與路由契約集中定義於純型別、零 Node/DB 相依的 `src/api-contract.ts`（`web-src/types.ts` 僅重匯出，維持 `tsconfig.web.json` 的 `"types": []`），禁止以 `Record<string, unknown>` 取代明確領域 DTO（包含 `SnapshotSummaryData`、`GrantRecord`、`ServerDetailResponse`、`MemberDetailResponse`、`ReportRowByType`）。後端 `src/http.ts` 作為組合根，以 `createFactory<HttpEnv>()`（`defineHandler`／`defineMiddleware`）、`hono/cookie` 與 `.route('/', ...)` 鏈式掛載 `src/http/{context,assets,auth,admin,explorer}.ts` 並匯出 `AppType`；前端統一透過 `web-src/api.ts`（`hc<GuiApiApp>` + `parseResponse` + `DetailedError`）存取 API，不得散落手寫 `fetch` 或任意 `as T` 轉型。新／改 GUI 路由須由 `test/rpc-contract.test.ts` 的編譯期雙向 `Matches<...>` 型別檢查與 `testClient` 驗證覆蓋。
- **Hono v5 中介層邊界與驗證契約**：GUI 路由採用 `hono/secure-headers`（明確限定 CSP、`Referrer-Policy: same-origin`、`X-Content-Type-Options: nosniff` 並停用本地 HTTP 不適用的預設標頭）、`hono/compress`（略過已壓縮的 `/api/export.xlsx`）與 UTF-8 位元組上限讀取；整合 API `/api/v1` 採用 `hono/body-limit` 與 Valibot 1.6 Standard Schema，但**不得**在 `/api/v1` 套用 `hono/method-not-allowed`（其自動放行 `HEAD` 會違反 `HEAD /api/v1/health` 須回 405 之契約）與 `hono/request-id`（其信任客戶端標頭會違反伺服器主導 `trace_id` 規範）。Valibot 物件與日期驗證保留非陣列檢核（`plainObject`／`plainStrictObject`）及 UTC 日曆檢核。
- **共用後端原語與模組邊界**：Samba `PASSWD_FD=0` 執行與憑證檢核集中於 `src/samba.ts`；CSV／XLSX 串流匯出與背壓控制集中於 `src/export.ts`；交易與 Advisory Lock 連線清理集中於 `src/db.ts`（`withTransaction`／`withAdvisoryLock`）；批次人員目錄查詢統一走 `src/profile.ts` 的 `directoryProfiles()`（單次 `ANY($2::text[])` 查詢、`inFlight` 去重與 4 併發信號量）。PostgreSQL 客戶端維持使用 `pg`（需 `rowMode: 'array'`、cursor 與 `release(destroy)`），排程維持 `src/schedule.ts`（依時段當下計算 UTC offset 以支援跨 DST）。
- **Hono v5 `/jsx/signal` 與前端模組化**：前端全域狀態依無循環有向圖拆分於 `web-src/state/{dialogs,session,dataset,query,sdp}.ts`（以生命週期回呼解除循環相依，不保留萬能 `store.ts`）；各業務面板獨立成元件（`query/{SearchField,QueryForm,QueryResultsTable}`、`dialogs/{ModalDialog,DetailDialogs,FilterDialog,StatusDialog,SdpEditDialog}`、`ServerPanel`、`MemberPanel`、`ReportsPanel`、`StatusPanel`、`SqlPanel`、`SdpPanel` 等），共用 `web-src/storage.ts`、`FlagCell`、`runDatasetQuery` 與 `web-src/signals.ts` 原語（`useStableRef`、`bindInput`、`bindSelect`、`bindCheck`、`useIndeterminate`、`useDialogController`）。派生表格資料（主查詢分組列、VM 盤點篩選）須以 `computed()` 快取；表單輸入使用元件作用域個別 `signal()`，避免單鍵輸入重繪整張表格。登出卸載自動清理敏感草稿與操作權杖，頂層介面維持以 `ErrorBoundary` 保護。
- **穩定 ref、Modern Web Guidance 與無障礙**：傳給 `effect`／`bindTableSelection` 的 ref 回呼須以 `useStableRef` 固定參考；`enableTableSelection` 清理函式須完整還原 `aria-selected`、`.cell-anchor` 與 `tabindex`，拖曳僅在捲動邊界啟用 `requestAnimationFrame`。遵循 Modern Web Guidance：`aria-pressed`／`aria-selected` 顯式傳字串、`role="tablist"`／`role="tabpanel"` 支援 `ArrowLeft`/`ArrowRight`/`Home`/`End`、`input:focus` 僅於 `:not(:focus-visible)` 移除 outline、`.table-region` 套用 `scrollbar-gutter: stable`、純平表格列於 `.flat-table tbody tr` 套用 `content-visibility: auto`、原生 `<dialog>` 搭配 `html:has(dialog:modal) { overflow: hidden; }` 及 `@starting-style` + `overlay` + `transition-behavior: allow-discrete` 頂層進退場轉場（並於 `useDialogController` 提供 `data-closing` + `getAnimations()` 跨瀏覽器回退與 `prefers-reduced-motion` 保護）。
- **主題與可讀性**：全站預設光明模式（`<meta name="color-scheme" content="light">`），色票統一於 `web/style.css` 的 `:root` 定義光明預設值，並於 `:root[data-theme="dark"]` 與 `:root:has(> head > meta[name="color-scheme"][content="dark"])` 直接覆寫黑暗色票（避免在嵌合 WebView 中依賴 `light-dark()` 間接解析）；主題狀態與跨分頁同步由 `web-src/theme.ts` 集中維護。
- **窄欄排版與最小化迭代**：變更採最小化可行修改（先減去冗餘複雜度再新增）；修 UI 問題時同時更新獨立預覽檔並驗證語法、`pnpm check`、`pnpm test`、`git diff --check`。若使用者要求「先報告不修改」，僅輸出根因與修正建議，未確認前不得直接更動程式。

## PostgreSQL 與託管資料庫效能規範

- **外部託管資料庫相容性**：所有 migration 須同時相容自架 Docker PostgreSQL 與外部託管服務（AWS RDS／Aurora、GCP Cloud SQL／AlloyDB、Azure Flexible Server、Supabase）。僅允許內建或 `trusted` 擴充（如 `pg_trgm`），且建立擴充與其 GIN 索引須透過 `DO $$` 偵測既有安裝 schema 並容錯 `insufficient_privilege`／`undefined_file`，禁止依賴非標準或近似統計擴充（如 `postgresql-hll`、`roaringbitmap`）。
- **單一即時快照與集合式增量同步**：資料庫僅保留一份即時發布快照（`snapshots.is_live = true`，以部分唯一索引 `uk_snapshots_single_live` 保證），每次同步執行紀錄與結構化異動明細獨立存放於 `sync_runs` 與 `sync_changes`（前端透過 `/api/sync/changes` 查詢）。採集階段寫入連線私有的 `_stg_*` `TEMP TABLE`（零即時表鎖、零 WAL），完成後於單一交易內（`SET CONSTRAINTS uk_vms_snapshot_host DEFERRED` 支援主機名互換）透過 `src/sync-merge.ts` 以集合式 `ON CONFLICT ... DO UPDATE ... WHERE (...) IS DISTINCT FROM (...)` 與反連接 `DELETE`/`INSERT` 執行 FK 安全增量合併。若無任何證據異動且已物化，直接走無異動快路徑（略過 `ANALYZE`、物化重建、摘要重算與 `revision` 旋轉）；任何採集或合併錯誤均完整回滾且不影響既有即時快照，僅於 `sync_runs` 記錄 `FAILED`。
- **快照讀取模型與防禦性失效**：單一即時快照的 9 張證據表於同步發布交易內由 `ddp.materialize_snapshot_grants(snapshot_id)` 將 `Policy ∩ VM ∩ Windows RDP` 交集與 `is_admin` 三態物化至 `snapshot_grants` 並標記 `snapshots.grants_materialized = true`（並比對交易前 `_stg_prev_grants` 產出 `grant` 異動明細）；`v_explorer_grant` 與 `v_access_grant` 透過 `LATERAL` 隔離未物化 fallback 分支（確保已物化快照對 `rdp_group_users` 為 `never executed`），跨同步可變之 `vm_role_assignments`（`is_leader`／`is_deputy`）維持即時 LEFT JOIN。原始證據表全部保留並附語句級防禦性觸發器，若測試或緊急修補直接異動證據表將自動把 `grants_materialized` 歸零切回即時檢視，避免讀取過期物化列。
- **精確去重使用者統計**：快照摘要區分 `authorized_users`（Policy ∩ Windows RDP 交集去重帳號數）、`members`（所有 VM 的 Windows RDP 去重成員數）、`ad_members` 與 `local_members`（本機逐機帳號數），避免與未交集之廣域 AD 群組或本機帳號混淆。由 `snapshot_summary` 於發布交易內（`materialize_snapshot_grants` 之後）預計算並提供 O(1) 查詢；舊快照缺列時自動以精確半連接查詢回填。
- **查詢計畫與連線治理**：`rdp_principals.member_count` 由語句級 trigger 維護，禁止在 `v_explorer_grant` 等寬 view 中加入逐列相關子查詢或雙重 `EXISTS`。連線池與資料庫容器統一設定 `idle_in_transaction_session_timeout=30000`；新增或改寫熱點 SQL 須於隔離 PostgreSQL 以 `EXPLAIN (ANALYZE, BUFFERS)` 實測驗證。

## 權限與資料完整性

- AD 登入、Explorer 應用程式角色、VM 幹部與 Windows Administrators 分開處理。僅以已驗證的工作階段與伺服器端指派決定權限。新增 GUI 路由時核對 `src/http.ts` 的唯讀清單，同時驗證直接請求、同源與本機限制。操作權杖不得替一般帳號升權。
- 僅 System admin 可管理權限與查詢建議帳號。角色變更須撤銷該帳號的工作階段及排程授權。登出時清除前一帳號的查詢來源及私有資料，驗證由管理員切換為 users 的流程。
- CSV 與 XLSX 共用人員補全閘門和整次匯出時限。人員服務無回應時應續傳已知欄位。禁止將 AD 密碼或人員目錄回應寫入角色表。
- 只有完整的 Administrators 採集才能判定非成員。部分成功仍保留已確認的成員，其餘為未知。主查詢、反查、篩選、複製及匯出須維持三態一致。
- 已發行的 migration 保留原檔，新增版本並登錄於 `src/db.ts`。測試採用隔離的新資料庫。先執行 `pnpm build:web` 再測試，避免靜態資源測試使用過期的前端。
