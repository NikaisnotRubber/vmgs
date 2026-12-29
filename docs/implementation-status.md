# VMGS 規格對照與實作狀態

2026-12-18。VMGS 是原 DDP Explorer 的獨立 GitLab 專案，沿用 Ubuntu／Hono v5、Bun／PostgreSQL 與自動採集架構。三份參考規格紀錄 Windows Python／SQLite 版的行為，其中歷史檔案、測試紀錄及截圖連結仍指向舊版來源。現行部署、API 與資料模型以本文件、[架構](architecture.md) 及程式為準。

## 功能對照

| 規格 | 現況 |
| --- | --- |
| 主查詢 | 使用者分頁、每台 VM 一列、同筆配對 AND、帳號搜尋補齊同帳號關聯、逐筆命中標記、特殊 Role 排除 |
| 伺服器 | 單機明細、[VM 盤點](architecture.md#vm-盤點)、共用帳號關聯圖、職系人數上限與超載提示 |
| 搜尋與互動 | 三個搜尋框、模糊／精確／多值、欄下值篩選、首末頁、角色明細、可選結果欄位、格線複製、CSV／XLSX |
| 人員資訊 | 依帳號即時查詢、依序展開、失敗重試、五分鐘成功快取、獨立跨快照狀態及台北日期 |
| SDP | 獨立資料表、已確認資料列表、版本核對、逐筆編輯、共用 NB、快照擷取工單資訊；`source=all/snapshot/sdp` 查詢、摘要與匯出 |
| SDP 同步與候選 | 使用者確認本次不實作 sync SDP，也無需手動新增或 CSV 匯入。僅保留資料模型及既有申請的查詢、編輯 |
| 快照 | 保留現行 Windows RPC 與 zCenter 手動／排程採集，採集成功時保存最近一次確認來源的人員欄位 |
| 舊 Windows CSV／XLSX 匯入 | 待確認是否恢復。現行採集來源要求 SID、VM ID、帳號角色證據，舊檔無法直接保證相同語意 |
| Name List、PrincipalSource、Overlay 類型 | 依 VM／SID 按需讀取 RPC 展開成員名單；新採集以 AD／本機 SID 判定 PrincipalSource，舊資料只能安全補本機來源，未知保留空值。尚無原始 CSV 字串及 Overlay Policy 採集來源 |
| SQL、反查、報表、採集狀態 | PostgreSQL 唯讀角色與 1–5,000 列限制、Windows 成員／有效授權反查、三份報表、比對及來源分佈、採集進度、健康檢查 |

## Migration 2

2026-12-18 使用者核准新增跨快照帳號狀態、快照 SDP 人員欄位與獨立 SDP 申請資料。`db/002_explorer_users_sdp.sql` 隨原 migration 機制在單一交易套用，既有快照與授權 view 保留。

- `explorer_user` 以帶網域或 VM 範圍的帳號鍵保存人工狀態及日期，既有快照帳號預設 Active。
- `rdp_principals.principal_source` 保存由 RPC SID 證據判定的來源。歷史快照來源不完整時，前端採全部來源為預設。
- `snapshot_user_sdp` 以快照及帳號鍵保存工單號、更新時間、NB、BG／BU。與 `users` 分開保存，維持既有唯讀 SQL 角色的可讀欄位範圍。
- `sdp_user`、`sdp_vm`、`sdp_request`、`sdp_request_match` 保存已確認的待開通配對。`sdp_import_state` 記錄最後確認來源，空選擇同樣有記錄。
- `v_explorer_grant` 將快照與申請投影為主查詢資料。既有 `v_access_grant`、伺服器及成員反查仍以現有授權證據查核。
- 既有申請編輯採交易及 SDP 鎖。編輯版本不一致或重複配對回傳 409。新快照在採集交易內擷取最近確認資料，缺少確認紀錄時由既有配對推定最近來源。跨 BG 身分歧義略過，既有快照擷取值不受事後編輯影響。

部署升級前備份 PostgreSQL，使用原 Compose 專案及 volume 啟動。需要回復時，停止新版服務後用升級前備份與相符版本恢復。開發驗證使用獨立資料庫。

## API 與權限

| API | 用途 |
| --- | --- |
| `GET /api/query?view=users` | 帳號分頁、VM 關聯、狀態與個別配對命中 |
| `GET /api/query/values` | 相異欄位候選，忽略本欄原篩選 |
| `GET /api/query/name-list` | 指定 `vm_id`、`rdp_id` 讀取 RPC 展開成員 |
| `GET /api/server?dataset=1&key=VM-A` | 原回應新增 `capacity`，查無 VM 時為 `null`。原 `member_count` 仍為 Windows 成員數 |
| `GET /api/server/inventory?dataset=1&focus=vm-a` | 依已發布快照盤點。所有查詢角色可讀。省略 `focus` 依使用率排序，指定 `host_key` 則依共用帳號重疊率排序 |
| `GET /api/job-limits` | 僅 System admin 可查預設上限、最新已發布快照的職系與既有設定 |
| `POST /api/job-limits` | 僅 System admin 可同源送出 `{"job":"ME","user_limit":12}`。傳入 `null` 上限恢復預設 10 人。純查詢模式禁止寫入 |
| `POST /api/snapshot/user-status` | 人工狀態及日期，支援 `expected_status` |
| `POST /api/snapshot/users`、`POST /api/sdp/users` | 已存且屬於指定來源的帳號目錄查詢 |
| `GET /api/sdp/requests` | 已確認的申請列表與編輯版本 |
| `POST /api/sdp/requests/edit` | 保存一筆待開通配對，NB 依帳號與 BG 共用 |

申請來源查詢、匯出及上述本機操作要求 loopback 連線、localhost／127.0.0.1／[::1] Host、`X-SDP-Request: 1`，POST 另需同源 Origin。採集模式另需管理員 AD 工作階段，詳見[登入與授權契約](collection-login.md)。若經 Docker bridge 或遠端反向代理連入，後端無法認證為 loopback 時，以快照查詢提供服務。本機可直接啟動 Bun 服務並連線至隔離 PostgreSQL 進行驗證。

原 `GET /api/member-profile` 在採集模式僅對管理員開放，維持原有回應欄位。新版主查詢及成員頁的人員補全使用本機專用 POST API。

既有 PostgreSQL SQL reader 持續讀取原授權查核表及 view，新增的 SDP／快照私人資料表未授予該角色讀取權限。

## 驗證紀錄

- Node.js 24.24.0、pnpm 12.23.0：型別檢查及完整 17 項測試通過，0 failures、0 errors、0 skipped。資料庫測試使用獨立 PostgreSQL 17，涵蓋 migration、查詢、SDP 既有資料編輯、狀態、快照擷取與 HTTP／匯出。
- Chromium 使用合成資料及本機測試服務，驗證帳號跨列、完整 VM 關聯、欄位篩選、角色明細、人員展開、申請編輯、狀態日期、RPC 成員名單、跨列複製與 390px 窄畫面。
- 查詢與採集兩種 Docker Compose 設定解析通過。正式 PostgreSQL 16 容器、zCenter、AD／RPC 及人員目錄仍需於 OA／RD 環境驗證。
