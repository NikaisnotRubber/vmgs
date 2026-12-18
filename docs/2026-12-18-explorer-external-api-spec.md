# DDP Explorer 對外查詢 API 規格報告

| 項目 | 內容 |
| --- | --- |
| 日期 | 2026-12-18 |
| 版本 | API v1，設計提案 0.1 |
| 狀態 | 待確認及實作 |
| 適用對象 | SDP 同步程式、DDP 工單輔助工具、權限盤點及其他內部系統 |
| 資料來源 | Explorer 指定 dataset 的 SQLite 快照、已確認 SDP 申請及即時人員目錄 |

## 1. 設計目的與範圍

本報告以 Explorer 的 `sync SDP`（本次需求所稱 sync ddp）為起點。外部程式可以先確認受益人身分，再按目的 VM、授權群組、參照帳號或直屬主管查出可供人工確認的 Policy、Group、VM 配對。

延伸的查詢場景包含帳號持有的快照關聯、VM 的掃描成員、政策的完整目標及孤兒、Explorer 人員管理狀態，以及已確認的待開通 SDP 申請。這些資料可供工單覆核、去重、權限盤點及既有申請比對。

API v1 的操作範圍為唯讀。工單原文擷取、LLM 判斷、受益人歸屬、申請候選的去重選擇及確認匯入由呼叫端與既有 SDP 流程處理。服務以目前選定的 dataset 回傳查詢證據。資料的開通狀態仍須由實際權限系統確認。

### 1.1 現行同步流程

```mermaid
flowchart TD
    A[SDP 工單及已驗證擷取條件] --> B[查受益人人員資料]
    B --> C{已確認的連線條件}
    C -->|有目的 VM| H[host 逐台查詢]
    C -->|只有授權群組或群組加參照人| G[group 逐組查詢]
    C -->|只有明示參照人| M[member 逐人查詢]
    C -->|確認可使用備援| S[查直屬主管帳號，再以 supervisor 查詢]
    H --> X[同時套用明示群組及參照帳號條件]
    G --> X
    X --> Y{必要查詢均有配對}
    M --> Y
    S --> Y
    Y -->|是| D[保留每位受益人的候選及去重證據]
    Y -->|否| R[工單進入 review]
    D --> E[去重及完整巡檢]
    E --> F[人工確認 SDP 申請]
```

有明示 VM 時，該路徑優先，並同時套用其他明示條件。若任一必要目的查無結果，整張工單進入 `review`。只有原文確實缺少連線條件且已確認 `fallback` 時，才使用直屬主管。來源 NB 屬受益人的來源設備，不參與目的 VM 查詢。多人白名單、每人不同的目的主機及 NB 都由呼叫端按受益人保留。

現行實作由 Node 的 `processTicket()` 呼叫 Python `request_lookup.py`（stdin/stdout JSON），人員資料來自 `getUserInfo()`。GUI 的 `/api/query` 另有顯示、分頁及資料來源篩選。API v1 應直接重用下方查詢層，讓自動化的候選集合與 GUI 版本演進獨立。[workflow.ts](../ddp_assistant/src/workflow.ts)、[request_lookup.py](../ddp_explorer/request_lookup.py)、[Explorer 人員主查詢規格](explorer-user-view.md)

### 1.2 資料語意

| 證據 | 來源 | 可回答的問題 |
| --- | --- | --- |
| 政策目標 | `policy`、`policy_target` | 哪些 Zentera Role 指向哪些 VM，目標是否有掃描資料 |
| 掃描成員 | `rdp_entry`、`rdp_member`、`member` | 哪個 VM 的 Group 包含哪些帳號，或直接授權哪個 User |
| 帳號 Policy | `user_policy` | 快照中帳號與 zCenter Policy 的對應。舊資料可能缺少此關係 |
| 人員管理 | `snapshot_user`、`explorer_user` | 匯入當時擷取的工單與 NB，以及目前 Explorer 管理狀態 |
| SDP 申請 | `sdp_user`、`sdp_vm`、`sdp_request`、`sdp_request_match` | 人工已確認保存的待開通申請配對 |
| 人員目錄 | `UserInfoLookup`、`getUserInfo()` | 即時帳號、姓名、Mail、BG、BU、直屬主管 |

跨政策及掃描的比對一律使用 `(dataset_id, server_key)`，`server_key` 由 `normalize_server()` 產生。即使政策目標的 `server_key` 能對上掃描，仍需保留 `matched_exact` 或 `matched_normalized` 的來源比對狀態。已保存的 SDP 申請依 dataset 名稱查詢，與快照的 Policy、Group、Member 關聯獨立。[schema.sql](../ddp_explorer/db/schema.sql)、[sdp_schema.sql](../ddp_explorer/db/sdp_schema.sql)、[SPEC.md](SPEC.md)

## 2. Endpoint 總覽

建議對外契約使用獨立的 `/api/v1` 前綴。表中路徑皆相對於此 base path，`{dataset}` 須替換為 URL 編碼後的 dataset 名稱。P0 是完整支援現有同步查詢所需的第一批，P1 是對外盤點與覆核的擴充。

| 優先 | Method | Path | 使用情境 | 所需 scope |
| --- | --- | --- | --- | --- |
| P0 | GET | `/health` | 檢查 API 與查詢資料庫是否可用 | 任一有效 API scope |
| P0 | GET | `/datasets` | 列出可用快照、版本及帳號 Policy 證據 | `snapshot:read` 或 `sdp:read` |
| P0 | POST | `/directory/lookups` | 驗證新申請人、同仁、主管；取得人員欄位 | `directory:read` |
| P0 | POST | `/datasets/{dataset}/grant-lookups` | 批次按 VM、Group、參照帳號或主管產生候選 | `snapshot:read` |
| P1 | POST | `/datasets/{dataset}/relations/search` | 查 Policy × VM × Group × Member 的快照關聯明細 | `snapshot:read` |
| P1 | POST | `/datasets/{dataset}/rdp-memberships/search` | 查 VM 的完整掃描成員、帳號所在群組及無 Policy 的掃描 VM | `snapshot:read` |
| P1 | POST | `/datasets/{dataset}/policy-targets/search` | 查指定 Policy 的目標、孤兒、空 To、掃描覆蓋 | `snapshot:read` |
| P1 | POST | `/datasets/{dataset}/snapshot-users/lookups` | 查快照帳號、NB、SDP 擷取欄位及管理狀態 | `snapshot:read` + `people:read` |
| P1 | POST | `/datasets/{dataset}/sdp-requests/search` | 依工單、帳號或 VM 查已確認的待開通申請 | `sdp:read` |

`grant-lookups` 用同一契約涵蓋四種反查，以 `kind` 表達主查詢方式。三個 `search` 快照關聯 endpoint 分別提供不同資料粒度，供稽核時追溯候選配對的來源。查詢既有 SDP 配對也可用於判斷本次工單是否已在 Explorer 保存。

### 2.1 現行入口與 v1 的對應

| 現行入口 | v1 對應 | 外部契約需求 |
| --- | --- | --- |
| `/api/health`、`/api/datasets` | `/health`、`/datasets` | 可用性、授權資料集與快照版本 |
| `request_lookup.py` JSON bridge | `/grant-lookups` | 保留四種查詢規則，增加批次查詢、每項結果與分頁 |
| `/api/snapshot/users`、`/api/sdp/users` | `/directory/lookups` | 查證尚未保存的新受益人及參照人，提供獨立目錄查詢權限 |
| `/api/query`、`/api/server`、`/api/member` | `/relations/search`、`/rdp-memberships/search` | 將關聯列及掃描成員定義為可直接處理的固定粒度。現行 `view=users` 為 GUI 帳號分頁，包含命中帳號的其他 VM 明細時需看命中標記 |
| `/api/reports/orphans`、`/api/reports/no_target` | `/policy-targets/search` | 依原始 target 或 Policy 狀態取得可追溯的逐筆明細 |
| 主表 `view=users` 及 `/api/sdp/requests` | `/snapshot-users/lookups`、`/sdp-requests/search` | 依完整帳號或工單查保存在快照與待開通申請區的人員資料 |

上述 v1 dataset 相關路徑均帶 `/datasets/{dataset}`。現有 GUI 查詢 API 的 `source` 可選 `snapshot`、`sdp` 或 `all`。對外 v1 使用各 endpoint 自身對應的資料來源，讓同步程式及盤點程式可直接依來源解讀資料狀態。[Explorer 現行 API](explorer-ui-ux.md)

## 3. 共通契約

### 3.1 基本規格

| 項目 | 規格 |
| --- | --- |
| Base URL | 本機 `http://127.0.0.1:8787/api/v1`。跨機調用使用核准的內網 HTTPS API 位址 |
| 格式 | UTF-8 JSON，POST 帶 `Content-Type: application/json`，回應 `Cache-Control: no-store` |
| 方法 | GET 用於簡單讀取。POST 用於陣列條件、批次、分頁與身分值查詢，具唯讀語意，可重送 |
| dataset | 必須明確指定名稱，僅接受名稱精確比對。每次查詢只讀一個 dataset |
| 回應鍵 | `snake_case`。人員 `profile` 保留 `UserInfo` 的既有 camelCase 欄位供同步程式直接使用 |
| 空值 | 未知或不適用為 JSON `null`，查無集合為 `[]`。來源明確保存的空字串應原樣保留 |
| 時間 | 服務新產生的時間使用帶時區的 ISO 8601。舊資料的 `imported_at` 等來源時間原樣回傳，可能沒有 offset |
| 錯誤 | HTTP 狀態碼配合穩定 `error.code`；所有回應包含 `trace_id` |

所有查詢預設以授權的 dataset 範圍讀取。對應資料集的 API 回應包含 `dataset: {name, revision, imported_at}`。單筆、批次與分頁的資料庫操作在同一唯讀 transaction 中驗證 dataset 及查詢資料。

外部程式在取得 dataset 版本後，可用以下 HTTP 請求查候選。

```http
POST /api/v1/datasets/demo_20261218/grant-lookups HTTP/1.1
Host: 127.0.0.1:8787
Authorization: Bearer <service-token>
Content-Type: application/json
Accept: application/json
Content-Length: 120

{"snapshot_revision":"fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8","lookups":[{"id":"a1-host-1","kind":"host","value":"VM01"}]}
```

### 3.2 快照版本及一致性

外部呼叫端使用 `/datasets` 取得 `revision`。後續所有帶 `{dataset}` 的 POST 都必須帶 `snapshot_revision`，以固定整批同步使用的政策與掃描快照。

- 建議在 `dataset` 增加 opaque `revision`（例如 UUID），每次成功建立或 replace 時在匯入交易內產生新值。現行 `dataset_id` 與秒級 `imported_at` 僅作為內部識別及來源時間。新版 revision 避免資料庫重用 ID 或同秒重建時出現相同版本識別。
- 若請求中的 revision 與目前 dataset 不符，回傳 `409 SNAPSHOT_CHANGED`。呼叫端需重新取得 dataset，重查該批使用的所有快照證據。服務不靜默切換資料集或版本。
- 三個快照明細 search 及 `grant-lookups` 分頁受 revision 保護。資料集內的 Policy、target、掃描、成員、帳號 Policy 及匯入擷取的人員欄位均使用同一版本。會改變這些查詢事實的資料補建亦須更新 revision。
- `explorer_user` 管理狀態、SDP 申請和即時目錄可獨立更新。回應標示 `observed_at` 或 `fetched_at`；其時間與 snapshot revision 分開解讀。SDP 申請 search 每次以單一交易完整回傳所選範圍，避免跨頁讀到不同確認版本。

### 3.3 正規化、篩選及分頁

- VM 輸入及跨表關聯共用 `normalize_server()`，目前為去前後空白、大小寫折疊及去 `.deltaos.corp` 尾綴。`VM01.deltaos.corp` 的查詢鍵為 `VM01`，回應仍保留實際 `ps_computer_name` 及 `target_server_raw`。
- `member`、`supervisor`、條件中的 `members` 使用完整帳號的 `member_key` 精確比對。帳號及群組的衍生 key 沿用既有匯入規則。候選的 Group 比對沿用現有 SQLite `COLLATE NOCASE`（ASCII 大小寫不敏感），三個盤點 search 用已保存的 group key。Policy Name 篩選使用原始名稱的精確比對，忽略 ASCII 大小寫，回應保留原值。
- Search 的多值條件為 JSON 陣列。同一陣列的相異值採 OR，不同欄位採 AND。條件必須同時成立於單筆關聯。未填某欄表示全選，空陣列、空白識別值、未知欄位、無效 enum 回傳 `400 INVALID_ARGUMENT`。盤點用的原始屬性篩選 `principal_sources`、`object_classes`、`access_policy_types`、`policy_statuses` 另接受 `""` 或 `null`，分別查來源明確空字串或 SQL NULL。
- 快照 search 的 `page` 從 1 開始，`page_size` 預設 200，上限 1,000。回應包含 `page`、`page_size`、`total`、`has_more`、`rows`。`total` 計算指定條件下完整的資料粒度。超過最後一頁的查詢回傳空 `rows`，仍保留原 `total`。
- 頁面排序由 endpoint 固定及提供穩定的同值次序，避免輸入 SQL 或排序運算式。所有條件值使用 SQL 參數。預設不傳大型 `to_raw`、`name_list_raw`，指定 `include_raw=true` 時保留完整原文。
- 建議 JSON 請求上限 2 MiB，一般條件陣列上限 253 值，識別值長度上限 256 字元。所有篩選條件均為完整值。若頁面的 JSON 超過 16 MiB，回 `422 RESULT_LIMIT_EXCEEDED`，呼叫端可減少 `page_size` 或調整 `include_raw`。

### 3.4 來源隔離與呼叫權限

現行 GUI 檢查 loopback、Host、Origin 與 `X-SDP-Request: 1`，保護 SDP、人員資訊和快照寫入操作。新的 v1 使用獨立的服務帳號憑證，`X-SDP-Request` 僅具有現行本機介面的防護語意。[app.py](../ddp_explorer/app.py)

- 每個 v1 呼叫要求 `Authorization: Bearer <service-token>`。伺服器為每個服務帳號設定 scopes 與允許的 dataset 名稱。健康檢查也需有效憑證，沒有權限的 dataset 不出現在清單中。
- 本機服務依既有方式預設綁定 loopback。若要開放跨機調用，由核准的內網 HTTPS gateway 轉送限定的 `/api/v1/*` 路徑，並依部署環境核准呼叫者及憑證管理方式。Bearer token 及目錄服務內部 URL 由伺服器設定。
- `snapshot:read` 提供政策及掃描查詢。`people:read` 額外提供人員管理與快照 SDP 欄位。`sdp:read` 提供待開通申請。只有 `directory:read` 可查即時人員目錄，允許查尚未存在於 Explorer 的新受益人與參照人。
- 所有 v1 查詢使用 `queries.connect_ro()`，DB 路徑由服務端設定。回應不提供實體 SQLite、來源 CSV 檔案絕對路徑或內部編輯 token。外部 API 的方法與路徑採 allowlist，現有 `/api/sql`、同步、匯入、編輯及狀態變更入口均由原本的 GUI 部署策略管理。
- 服務日誌記錄 `trace_id`、服務帳號、endpoint、dataset、筆數、耗時及狀態碼。目錄人員資料、工單原文、完整名單與憑證不寫入一般存取日誌。人員目錄查詢沿用最多四個在途查詢及成功快取五分鐘的限制。

## 4. P0 同步查詢規格

### 4.1 GET `/health`

回應示例。

```json
{
  "trace_id": "t-001",
  "status": "ok",
  "api_version": "v1",
  "database": "ready"
}
```

資料庫能開啟唯讀連線、必要查詢 schema 就緒時回 200。資料庫暫時不可用回 `503 DATABASE_UNAVAILABLE`，需要 schema 升級回 `409 SCHEMA_UPGRADE_REQUIRED`。健康檢查不呼叫人員目錄。

### 4.2 GET `/datasets`

回傳服務帳號有權讀取的 dataset，依 `imported_at` 由新到舊排序，同時間按名稱排序。回傳範圍包含舊快照及新成員 CSV 快照，呼叫端保留本次選定名稱與 revision。

```json
{
  "trace_id": "t-002",
  "datasets": [
    {
      "name": "demo_20261218",
      "revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
      "imported_at": "2026-12-18T09:00:00+08:00",
      "snapshot_type": "member_csv",
      "policy_membership_mode": "enforced"
    }
  ]
}
```

| 欄位 | 語意 |
| --- | --- |
| `name`、`revision`、`imported_at` | dataset 名稱、查詢版本及匯入時間 |
| `snapshot_type` | `member_csv`（現行已查證群組成員 CSV 的來源旗標）、`policy_scan`（政策與掃描 XLSX 快照）、`unknown`（無法判明來源，以既有 lookup 的非 member CSV 規則處理） |
| `policy_membership_mode` | `enforced` 表示該 dataset 存在 `user_policy` 關聯，成員查詢會限制帳號 Policy。`legacy_unrestricted` 表示表不存在或該 dataset 無關聯，沿用掃描成員反查 |

`policy_membership_mode` 描述現行查詢策略。`enforced` 不代表 zCenter 人員及政策資料已通過完整性檢核。來源類型判斷重用 `request_lookup.query_snapshot_grants()` 對 `MEMBER_CSV_SNAPSHOT_NOTE` 及來源欄位的判斷。

### 4.3 POST `/directory/lookups`

用於新受益人及參照人身分查證。現行 `/api/snapshot/users` 和 `/api/sdp/users` 只接受已保存帳號，因此 v1 需要具有專用 scope 的目錄查詢服務，才能支援尚未申請過 DDP 的人員。

請求示例。

```json
{
  "lookups": [
    {"id": "beneficiary-1", "kind": "account", "value": "alpha.user"},
    {"id": "reference-1", "kind": "email", "value": "boss.user@example.test"}
  ]
}
```

`lookups` 必填，1 至 20 項，`id` 為本次請求內唯一的非空字串，供呼叫端對應受益人或參照人。`kind` 可為 `account`、`email` 或 `name`。`value` 是已擷取的完整識別值。僅在來源和目錄確認同一帳號或完整 email 時回傳該帳號。姓名查詢需目錄能查證完整姓名且唯一；若目錄無法證明唯一性，回傳 `unverified`，再由呼叫端以帳號、工單 requester 或其他已確認身分線索核對。

回應示例，兩個輸入各有一筆結果。

```json
{
  "trace_id": "t-003",
  "ttl_seconds": 300,
  "results": [
    {
      "id": "beneficiary-1",
      "status": "ok",
      "profile": {
        "adName": "ALPHA.USER", "cn": "ALPHA.USER 林小安",
        "chineseName": "林小安", "firstName": "林", "lastName": "小安",
        "email": "alpha.user@example.test", "department": "TEST",
        "supervisor": "BOSS.USER", "bg": "TESTBG", "bu": "TESTBU"
      },
      "fetched_at": "2026-12-18T10:00:00+08:00",
      "cached": false,
      "error": null
    },
    {
      "id": "reference-1",
      "status": "unavailable",
      "profile": null,
      "fetched_at": null,
      "cached": false,
      "error": {"code": "DIRECTORY_UNAVAILABLE", "retryable": true}
    }
  ]
}
```

`profile` 包含現行 `UserInfo` 的十個欄位，全部為字串或 `null`，完整的 `adName` 必須經查證。`supervisor` 是目錄回傳的主管識別值，可能缺少資料或仍需解析為帳號。若主管用於 fallback，呼叫端須以 `directory/lookups` 驗證主管身分後，帶有效帳號進行 `supervisor` lookup。若必要的姓名、Mail、BG 或 BU 缺漏，呼叫端仍按既有匯出規則進入 review。

| status | 語意 | `error.code` | `retryable` |
| --- | --- | --- | --- |
| `ok` | 身分已核對，回傳 `profile` | `null`（整個 error 為 null） | 不適用 |
| `not_found` | 上游明確回覆無此身分 | `IDENTITY_NOT_FOUND` | false |
| `ambiguous` | 目錄明確回覆多筆相異身分 | `AMBIGUOUS_IDENTITY` | false |
| `unverified` | 有回應，但完整值或姓名唯一性無法確認 | `IDENTITY_UNVERIFIED` | false |
| `unavailable` | 目錄逾時、網路錯誤、無法解析或無法判斷對方是否查無 | `DIRECTORY_UNAVAILABLE` | true |

有效批次回 200，個別失敗以每筆 `status` 表達。未成功的項目 `profile=null`。目前 GUI 的 `UserInfoLookup` 橋接僅區分 `ok` 和 `error`，並要求輸入與 AD Account 一致。v1 實作需重用既有解析及快取，擴充 email 核對與可證實的錯誤分類。姓名唯一性及查無身分的可辨識性須依實際目錄能力驗收，無法確認時按上表保守回覆。[user_info.py](../ddp_explorer/user_info.py)、[user-info.ts](../ddp_assistant/src/user-info.ts)、[identity.ts](../ddp_assistant/src/identity.ts)

### 4.4 POST `/datasets/{dataset}/grant-lookups`

此 endpoint 是同步程式現有四種查詢的 HTTP 契約。每個 lookup 回傳去重後的候選五欄，並保留該 lookup 的輸入識別，以支援多個必要目的逐一檢核、參照人去重證據與重試。

請求範例（`{dataset}=demo_20261218`）。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "policy_match_status": "mixed",
  "lookups": [
    {
      "id": "a1-host-1", "kind": "host", "value": "vm01.deltaos.corp",
      "conditions": {"groups": ["APP-READ", "APP-WRITE"], "members": ["BOSS.USER"]}
    },
    {
      "id": "a1-host-2", "kind": "host", "value": "VM02",
      "conditions": {"groups": ["APP-READ", "APP-WRITE"], "members": ["BOSS.USER"]}
    }
  ]
}
```

| 請求欄位 | 類型 | 必填及語意 |
| --- | --- | --- |
| `snapshot_revision` | string | 必填，指定快照版本 |
| `policy_match_status` | enum | 預設 `mixed`。`mixed` 表示 Policy 為 `matched` 或 `mixed`，`matched` 僅完整覆蓋，`orphan`、`empty` 按原值查詢，`all` 不限制 Policy 層，對應既有空字串設定 |
| `lookups` | array | 必填 1 至 20 項，保留輸入順序，每項均回傳 result |
| `lookups[].id` | string | 必填，同批唯一識別 |
| `lookups[].kind` | enum | 必填，`host`、`group`、`member`、`supervisor` |
| `lookups[].value` | string | 必填，單一完整 VM、Group 或 Account 值 |
| `lookups[].conditions` | object | 選填，允許 `groups`、`members` 非空字串陣列。未提供的條件不限制 |
| `lookups[].page`、`page_size` | integer | 選填，依 §3.3 分頁，單批所有 `page_size` 總和上限 10,000 |

#### 查詢種類

| `kind` | 主比對條件 | 帳號 Policy 對應 | 適用場景 |
| --- | --- | --- | --- |
| `host` | `target_server_key = normalize_server(value)` | 不套用 | 已明示目的 VM |
| `group` | `group_name` 精確忽略大小寫 | 不套用 | 已明示授權群組 |
| `member` | `member_key = value.strip().upper()` | 套用 `member_policy_filter()` | 只有明示參照同仁或主管、受益人自身關聯查詢 |
| `supervisor` | `member_key = value.strip().upper()` | 不套用 | 無明示連線條件的主管備援、去重所需的主管證據 |

`supervisor` 的 `value` 已是主管帳號，查詢服務無須接收受益人或推斷其主管。`member` 的帳號 Policy 條件在 dataset 有任何 `user_policy` 關聯時生效，要求帳號與 Policy ID 同時符合。若舊 dataset 無對應資料，依現行規則沿用掃描成員與 Policy 目標關聯，並回報 `legacy_unrestricted`。`host` 或 `group` 即使另帶 `members` 條件，也維持掃描成員交集語意，與 `member` 的 Policy 對應查詢不同。

例如 VM01 的 APP-READ 群組包含 `BOSS.USER`，ROLE-A 與 ROLE-B 均指向 VM01，而 `user_policy` 只有 `BOSS.USER → ROLE-A`。在其他候選條件均成立時，對照結果如下。

| Lookup | 回傳 Policy |
| --- | --- |
| `member`, `BOSS.USER` | ROLE-A |
| `supervisor`, `BOSS.USER` | ROLE-A、ROLE-B |
| `host`, `VM01`，`conditions.members=["BOSS.USER"]` | ROLE-A、ROLE-B |

因此使用明示參照人複製權限線索時，呼叫端要保留原本的 `kind`，才能維持現行同步行為。

#### 候選篩選規則

所有 lookup 沿用 `query_snapshot_grants()` 的查詢條件。

- `access_policy_type = 'Remote Desktop Access'`。
- `target_match_status = 'matched_exact'`。即使輸入主機以 FQDN 正規化後成功查詢，來源 target 若為 `matched_normalized` 或 `orphan`，仍不能成為同步候選。`policy_match_status=orphan` 或 `empty` 因此通常沒有候選。
- 在預設 `mixed` 下允許整條 Policy 部分孤兒，但本次查到的 target 必須精確命中掃描。
- XLSX 及非 member CSV 來源要求 `principal_source = 'ActiveDirectory'`。已查證 member CSV 另接受 `principal_source` 為空且 `object_class = 'Group'` 的掃描列，沿用其匯入來源證據。
- 排除 `DDP-IT-ADMIN` 及名稱以 `TRA` 開頭的 Policy，忽略大小寫。同步候選無 `include_it_admin` 參數。
- 只回傳有 Group Name 及 PSComputerName 的配對。Group 可對應 `object_class=Group` 或 `User`，依掃描欄位判讀。`policy_status` 在現行候選查詢未納入篩選，亦未將 `object_class` 限定為 Group。外部呼叫端若需查原始狀態，可讀盤點 endpoints。
- `conditions.groups` 與 `conditions.members` 同欄多值 OR、跨欄 AND，並與 `kind` 的主條件相交。每個 lookup 以其自身條件獨立判斷。
- 候選以五欄 SQL `DISTINCT` 去除成員 fan-out，依 `policy_name`、`group_name`、`ps_computer_name`、`server_key`、`object_class` 固定排序。若現有資料的 Policy Name 或 ObjectClass 為空，保留既有投影的空字串，由同步程式依必要欄位或去重證據規則處理。

回應示例，VM02 查無符合條件的候選。

```json
{
  "trace_id": "t-004",
  "dataset": {
    "name": "demo_20261218",
    "revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
    "imported_at": "2026-12-18T09:00:00+08:00"
  },
  "record_source": "snapshot",
  "policy_match_status": "mixed",
  "results": [
    {
      "id": "a1-host-1", "kind": "host", "value": "vm01.deltaos.corp",
      "status": "found", "policy_membership_mode": "not_applied",
      "page": 1, "page_size": 200, "total": 1, "has_more": false,
      "rows": [
        {"policy_name": "ROLE-APP", "group_name": "APP-READ", "ps_computer_name": "VM01", "server_key": "VM01", "object_class": "Group"}
      ]
    },
    {
      "id": "a1-host-2", "kind": "host", "value": "VM02",
      "status": "no_match", "policy_membership_mode": "not_applied",
      "page": 1, "page_size": 200, "total": 0, "has_more": false,
      "rows": []
    }
  ]
}
```

`rows` 每欄均為 string，欄位名稱與現行 `Grant` 介面及 `request_lookup.py` 一致。`server_key` 和 `object_class` 在 v1 內必須存在，供規則與模型去重使用。`status=found` 表示該 lookup 的 `total>0`，`no_match` 表示 `total=0`。批次條件無效或資料庫查詢失敗時回傳整批 HTTP error，呼叫端重送後再繼續。所有必要查詢須讀取完整頁面，任一必要值 `no_match` 時保留原始輸入條件供 review。明示參照人查無候選時仍須 review。

資料來源及篩選依據見 [request_lookup.py](../ddp_explorer/request_lookup.py)、[queries.py](../ddp_explorer/db/queries.py)、[test_request_lookup.py](../ddp_explorer/test_request_lookup.py)。

## 5. P1 權限盤點及申請查詢規格

下列三個快照 `search` 使用 §3.3 的分頁、條件陣列及回應 `rows`。共同必填 `snapshot_revision`，選填 `filters`、`page`、`page_size`、`include_raw`。`filters` 未提供時回傳該 endpoint 可見的全部快照資料，用於盤點。涉及 Policy 的兩個 endpoint 另接受 `include_admin_roles`（boolean，預設 true），使盤點可保留管理用途的 Policy，設 false 時套用與候選相同的名稱排除規則。

### 5.1 POST `/datasets/{dataset}/relations/search`

粒度為 `v_access_grant` 的 Policy × target × RDP entry × member。適合回答某帳號及主機經哪些 Policy、Group 相連，並在每筆配對中看到交集條件及來源比對狀態。

| `filters` 欄位 | 類型及比對 |
| --- | --- |
| `accounts`、`hosts`、`groups`、`policy_names` | string[]，完整帳號、正規化 VM、group key、Policy 名稱 |
| `object_classes`、`principal_sources`、`access_policy_types`、`policy_statuses` | (string 或 null)[]，對應同名來源欄位的完整值 |
| `policy_match_statuses` | enum[]，`matched`、`mixed`、`orphan`、`empty`。每值皆為 Policy 的原始狀態 |
| `target_match_statuses` | enum[]，`matched_exact`、`matched_normalized`、`orphan` |

頂層 `account_scope=scan_membership`（預設）採完整掃描關聯。若指定 `account_scope=policy_membership`，必須同時提供 `filters.accounts`，依 `member_policy_filter()` 限制帳號 Policy；回應提供 `policy_membership_mode`（`not_applied`、`enforced` 或 `legacy_unrestricted`）。此處 `policy_match_statuses=["mixed"]` 為資料中的實際 mixed 狀態，獨立於 `grant-lookups` 的相容篩選設定。

請求示例。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "filters": {"accounts": ["BOSS.USER"], "hosts": ["VM01", "VM02"]},
  "account_scope": "policy_membership",
  "include_admin_roles": false,
  "page": 1,
  "page_size": 200
}
```

每筆 `rows` 欄位如下。標記 `null` 表示對應 LEFT JOIN 無資料時保留空值。

| 欄位 | 類型與語意 |
| --- | --- |
| `record_source` | string，固定 `snapshot` |
| `policy_row_no`、`target_seq` | integer，target_seq 可 null，來源列號及目標序號 |
| `policy_name`、`from_role`、`access_policy_type`、`policy_status` | string 或 null，政策來源原值／角色投影 |
| `policy_match_status`、`target_match_status` | string，target_match_status 可 null |
| `target_server_raw`、`ps_computer_name`、`server_key` | string 或 null，政策目標原值、掃描原名及關聯鍵 |
| `group_name`、`object_class`、`principal_source` | string 或 null，掃描授權項及類型 |
| `member_name`、`member_key` | string 或 null，原名及完整帳號鍵 |
| `member_count`、`target_count` | integer 或 null，原掃描列成員數及 Policy To token 數 |
| `name_list_raw`、`to_raw` | string 或 null，僅 `include_raw=true` 時回傳，內容完整 |

固定按 Policy 來源列號、target 序號、RDP entry ID、member key 排序，空值置前。保留孤兒、空 To 及無成員掃描列。指定 account filter 時，只有具有該帳號的關聯才會命中。掃描到但無 Policy 對應的 VM 由下一個 endpoint 查詢。

### 5.2 POST `/datasets/{dataset}/rdp-memberships/search`

以掃描為中心，粒度為 `rdp_entry × rdp_member`。適合反查帳號所在 VM 與 Group、指定 VM 的所有成員，以及存在 RDP 掃描但沒有對應 Policy 的項目。Group 必須在同一 VM 的範圍解析，避免將同名的本機群組跨 VM 合併成成員集合。

`filters` 接受 `hosts`、`groups`、`accounts`（string[]）及 `object_classes`、`principal_sources`（string 或 null 的陣列），另可帶 `has_policy`（boolean，未提供表示全部）。`has_policy` 依同 dataset 下 `policy_target.server_key` 是否存在判斷，涵蓋原始 Policy types。此 endpoint 回傳所有掃描種類。

請求示例（查 VM01 的掃描成員）。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "filters": {"hosts": ["VM01"]},
  "include_raw": false
}
```

| `rows` 欄位 | 類型與語意 |
| --- | --- |
| `record_source` | string，`snapshot` |
| `rdp_row_no` | integer，掃描來源列號 |
| `ps_computer_name`、`server_key` | string，掃描名稱及 VM 鍵 |
| `group_name`、`group_key`、`object_class`、`principal_source` | string 或 null，掃描原值及群組鍵 |
| `member_name`、`member_key` | string 或 null，掃描成員；沒有展開成員時保留一列且成員為 null |
| `member_count`、`policy_count` | integer，原掃描列成員數、同 VM 對應的相異 Policy ID 數 |
| `name_list_raw` | string 或 null，僅 `include_raw=true` 時提供完整原始名單 |

`policy_count` 可為 0。Group Name 直接對應 User 時，依 `object_class` 及匯入的 member 關聯展示。排序為 `server_key`、RDP entry ID、member key（空值置前）。資料來源為 `rdp_entry`、`rdp_member`、`member` 及 `v_server_access` 的既有語意。

### 5.3 POST `/datasets/{dataset}/policy-targets/search`

粒度為 Policy × 單個 To token。適合驗證 Zentera Role 的主機清單、查因掃描缺漏而無法形成候選的 VM，或盤點 To 清單為空的政策。空 To 的 Policy 恰好產生一列，target 欄位為 null。

`filters` 接受 `policy_names`、`hosts`、`access_policy_types`、`policy_statuses`、`policy_match_statuses`、`target_match_statuses`，類型與 §5.1 相同。原始 target 的 `server_raw` 完整保留，重複 token 依 `target_seq` 各占一列。

請求示例（盤點孤兒）。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "filters": {"target_match_statuses": ["orphan"]},
  "include_admin_roles": true
}
```

查空 To 使用 `filters.policy_match_statuses=["empty"]`，省略 `target_match_statuses`。查單一 Role 全部目的 VM 使用 `filters.policy_names`。

| `rows` 欄位 | 類型與語意 |
| --- | --- |
| `record_source` | string，`snapshot` |
| `policy_row_no`、`target_seq` | integer，空 To 時 target_seq 為 null |
| `policy_name`、`from_role`、`access_policy_type`、`policy_status` | string 或 null，政策欄位 |
| `policy_match_status`、`target_match_status` | string，空 To 時 target_match_status 為 null |
| `target_count` | integer，原 Policy 的非空 To token 數 |
| `target_server_raw`、`server_key` | string 或 null，單個 To token 原值及 VM 鍵 |
| `matched_rdp_count` | integer 或 null，該 token 命中的掃描列數。孤兒為 0，空 To 為 null |
| `from_raw`、`to_raw` | string 或 null，僅 `include_raw=true` 時回傳完整政策來源欄位 |

固定按 Policy 來源列號、target_seq 排序，空值置前。`total` 計算未展開 Group 與 Member 的目標列數。資料來源為 `policy LEFT JOIN policy_target`，沿用 `v_policy_vm` 的 `server_key` 關係，保留 To token 粒度。

### 5.4 POST `/datasets/{dataset}/snapshot-users/lookups`

用於查 Explorer 內保存的人員資料。與即時目錄分別授權，以帳號查詢 `snapshot_user` 及該帳號在 `explorer_user` 中的目前管理狀態。帳號工單與 NB 取快照匯入當時保存的值。這個接口的管理狀態與 AD 或 zCenter 即時狀態屬不同資料欄位。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "accounts": ["ALPHA.USER", "BOSS.USER"]
}
```

回應 `{trace_id, dataset, record_source:"snapshot", observed_at, rows}`。`accounts` 必填 1 至 100 個完整帳號，忽略大小寫去重後保留首次出現順序。每筆 `rows` 包含以下欄位。

| 欄位 | 類型與語意 |
| --- | --- |
| `user_key` | string，查詢帳號鍵 |
| `found` | boolean，該帳號存在於 `snapshot_user` 或舊快照的 `member` |
| `username` | string 或 null，快照帳號原值 |
| `sdp_request_ids`、`sdp_updated_at`、`nb_hostnames` | string 或 null，快照保存的工單號、SDP 人員更新時間及 NB 字串 |
| `sdp_bg`、`sdp_bu` | string 或 null，快照擷取的來源組織 |
| `management_status` | enum 或 null，`Active`、`Inactive`、`Pending`，對應 `explorer_user.status` |
| `reinstated_time` | string 或 null，管理狀態的保留時間欄位，沿用已存時間 |

查無的帳號保留 `user_key`、`found=false`，其餘皆 null。舊版資料若缺少 `snapshot_user` 或新欄，從 `member` 回傳帳號且缺少欄位為 null。不存在管理狀態時 `management_status=null`。一個批次最多 100 筆，完整回應無需分頁。即時人員欄位經 `/directory/lookups` 另行取得。

### 5.5 POST `/datasets/{dataset}/sdp-requests/search`

提供人工已確認寫入 SDP 申請區的配對。使用 `sdp_import.request_query()` 的現行相容投影，以 dataset 名稱限制來源並回傳每筆申請配對。外部系統可依工單核對既有保存結果、已申請 VM 及 NB 資訊。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "filters": {"request_ids": ["900001", "900002"], "accounts": ["ALPHA.USER"]}
}
```

`filters` 必填，至少一個非空條件，接受 `request_ids`、`accounts`、`hosts`、`groups`、`policy_names`、`bgs`，皆 string[]，同欄 OR、跨欄 AND。Request ID 使用完整十進位數字字串，BG 以完整來源值忽略大小寫比對。NB 保留既有每個 dataset、帳號、BG 共用的名單語意。

回應示例。

```json
{
  "trace_id": "t-005",
  "dataset": {
    "name": "demo_20261218",
    "revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
    "imported_at": "2026-12-18T09:00:00+08:00"
  },
  "observed_at": "2026-12-18T10:05:00+08:00",
  "total": 1,
  "rows": [
    {
      "record_source": "sdp_request", "request_state": "pending_activation",
      "request_id": "900001", "ad_account": "ALPHA.USER", "account_key": "ALPHA.USER",
      "bg": "TESTBG", "bu": "TESTBU", "nb_hostname": "CLIENT-A / CLIENT-B",
      "policy_name": "ROLE-APP", "group_name": "APP-READ", "group_key": "APP-READ",
      "vm_hostname": "VM01", "server_key": "VM01",
      "imported_at": "2026-12-18T10:00:00+08:00", "updated_at": "2026-12-18T10:00:00+08:00"
    }
  ]
}
```

每筆欄位為 string 或 null（`updated_at` 在舊表可為 null），`record_source` 固定 `sdp_request`，`request_state` 固定 `pending_activation`，僅表示 Explorer 的申請區紀錄。按 request_id、account_key、policy_name、server_key、group_key、BG、BU 排序，必要時以內部列識別打破同值次序。無資料為 `total=0, rows=[]`。每次完整回傳符合條件的最多 2,000 筆，超過上限回 `422 RESULT_LIMIT_EXCEEDED`，呼叫端調窄到個別工單或交集條件後再送出。因申請區可能修改，保留每次查詢的 `observed_at`。`snapshot_revision` 仍只代表所選政策與掃描快照版本。若需再次確認申請的最新狀態，重新查詢同一工單。

`pending_activation` 不提供 SDP 實際流程狀態或開通時間。對照查詢所需的 Policy、Group、VM 與帳號已包含在結果中，人員詳細目錄資料由授權的 `/directory/lookups` 查詢。已保存但後續被取代的 SDP 配對無歷史版本可查。[sdp_import.py](../ddp_explorer/sdp_import.py)、[SDP 分表設計](2026-11-10-sdp-storage-alignment.md)

## 6. 呼叫場景與判斷規則

### 6.1 同步及去重的 endpoint 對應

| 來源場景 | 呼叫方式 | 呼叫端判斷 |
| --- | --- | --- |
| 啟動整批巡檢 | `GET /datasets` | 固定 dataset 名稱與 revision |
| 驗證受益人 | `directory/lookups`，kind=account 或 email | 必要匯出欄位齊全，姓名證據與身分一致 |
| 同時要求 VM01、VM02、Group A 或 B，且參照同仁 C | `grant-lookups`，兩項 `host`，各帶 `groups=[A,B]`、`members=[C]` | 每台 VM 各自至少有一筆交集候選，保留各自完整配對 |
| 只有 Group A、B | `grant-lookups`，兩項 `group` | A、B 必須各自查得候選 |
| 只有明示同仁 C、D | 先查人員身分，再各送一項 `member` | 按兩人的帳號 Policy 關聯取候選，兩個必要參照值皆需有結果 |
| 原文確實缺少目的且已確認 fallback | 查受益人目錄的主管，再以 `supervisor` 查詢 | 主管帳號可確認且有候選 |
| 去重需判斷主管的快照證據 | `grant-lookups`，`supervisor` 或沿用明示參照人的 `member` 結果 | 保留 `server_key`、`object_class`、完整 rows、查詢版本與擷取時間。目錄或查詢失敗記為 evidence unavailable |
| 查詢員工既有權限線索（受益人自身） | `grant-lookups`，`member`，必要時呼叫 `relations/search`（policy_membership） | 查看候選及其來源，呈現舊快照缺少帳號 Policy 證據的情況 |
| 取消或重複同步前檢查已存申請 | `sdp-requests/search`，按 request_ids | 以工單、帳號、Policy、Group、正規化 VM 比對。確認匯入仍由目前選擇流程負責 |
| 指定 VM 查無候選 | `policy-targets/search`、`rdp-memberships/search` | 用 target 孤兒、normalized-only、無掃描或無成員等來源狀態協助 review |

多受益人請求可在同批帶不同 `id`，呼叫端依 id 對應回受益人及必要目的。`grant-lookups` 的 `rows` 是可供配對的 Policy、Group、VM。將其轉為 SDP 匯出列時由呼叫端填入已驗證受益人的帳號及 NB，不從參照人或其他受益人搬移個人資料。現行十二欄 SDP 候選及去重流程見 [workflow.ts](../ddp_assistant/src/workflow.ts)、[sdp_import.py](../ddp_explorer/sdp_import.py)、[dedup_rules.py](../ddp_assistant/tools/dedup_rules.py)。

### 6.2 空結果與錯誤

| 情況 | HTTP / 回應 | 呼叫端行為 |
| --- | --- | --- |
| 有效 lookup 查無候選 | 200，該 result `no_match`、`total=0` | 保留具體查詢值及全部條件。必要值查無時 review |
| 盤點沒有符合資料 | 200，`total=0`、`rows=[]` | 按場景呈現查無資料 |
| 目錄離線或逾時 | 200，個別 directory result `unavailable` | 僅重試失敗項目，必要證據未取得時保持 review 或同步 error |
| 批次查詢或資料庫失敗 | 5xx，整批 error | `retryable=true` 時依 §7 重送相同條件及 revision，其他錯誤依 trace_id 診斷 |
| 快照被 replace | 409 `SNAPSHOT_CHANGED` | 停止使用先前配對，重新取決定使用的 dataset revision |

## 7. HTTP 錯誤與運行限制

錯誤格式固定，成功回應的 `trace_id` 亦可用於聯絡服務維護人員。

```json
{
  "trace_id": "t-err-001",
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "lookups[0].conditions.members must be a nonempty string array",
    "retryable": false,
    "field": "lookups[0].conditions.members"
  }
}
```

| HTTP | `error.code` | `retryable` | 情境 |
| --- | --- | --- | --- |
| 400 | `INVALID_ARGUMENT` | false | JSON、必填欄位、重複 id、型別或條件不合法 |
| 401 | `UNAUTHENTICATED` | false | 缺少或無效服務憑證 |
| 403 | `FORBIDDEN` | false | 缺少 endpoint scope 或 dataset 權限 |
| 404 | `DATASET_NOT_FOUND` / `ENDPOINT_NOT_FOUND` | false | 指定資料集或 endpoint 不存在。先檢查資料集 allowlist，再查存在性 |
| 405 | `METHOD_NOT_ALLOWED` | false | HTTP method 不支援 |
| 409 | `SNAPSHOT_CHANGED` / `SCHEMA_UPGRADE_REQUIRED` | false | 指定 revision 已過期，或對外服務需要 schema 升級 |
| 413 | `REQUEST_TOO_LARGE` | false | 請求超過 2 MiB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | false | POST 未使用 JSON |
| 422 | `RESULT_LIMIT_EXCEEDED` | false | 結果超過該 endpoint 完整回應／頁面上限，需調整查詢條件 |
| 429 | `RATE_LIMITED` | true | 併發或速率達服務設定上限，回傳 `Retry-After` |
| 500 | `INTERNAL_ERROR` | false | 非預期伺服器程式錯誤，由 trace_id 診斷 |
| 503 | `DATABASE_UNAVAILABLE` / `SERVICE_UNAVAILABLE` | true | DB busy、暫時不可讀、服務暫停 |
| 504 | `QUERY_TIMEOUT` | true | 查詢逾時，重試或縮小範圍 |

`field` 在參數型錯誤時提供欄位位置，其他錯誤可為 null。服務回傳對呼叫者可用的錯誤描述，內部 exception、憑證與上游回應原文留在受控診斷範圍。有效目錄批次中的項目錯誤按 §4.3 表達。

建議初始部署設定為每服務帳號最多四個同時進行的 HTTP 查詢。目錄服務全局仍限制四個上游工作，成功結果快取 300 秒，35 秒批次 deadline 後以項目狀態回覆未完成查詢。快照查詢預設 30 秒 deadline，客戶端 HTTP timeout 可設定 40 秒（目錄 45 秒）。429 或暫時性 5xx 依 `Retry-After` 或退避重試，最多三次，重試保留相同 revision。回應大小、分頁與索引需透過實際工作負載確認，以上為擬定的初始限制。

## 8. 實作與驗收規劃

| 工作 | 實作依據 |
| --- | --- |
| v1 路由、scope、驗證、錯誤 | 擴充 `ddp_explorer/app.py` 的路由，在處理 v1 前執行雙層權限與 dataset 檢核。沿用 Python 標準庫 HTTP 服務 |
| 版本 | `dataset.revision` 透過專用 migration 新增及回填，匯入或補建時在既有 transaction 內更新；`dataset_id` 繼續作內部 FK |
| 候選批次與分頁 | 共用 `request_lookup.query_snapshot_grants()` 的 where 與 DISTINCT 五欄投影，將 total、排序及分頁放在 SQLite。舊 stdin/stdout bridge 共用同一查詢核心 |
| 人員目錄 | 共用 `getUserInfo()` 解析、既有資料校驗及並行快取，擴充新身分查詢和類型化錯誤狀態 |
| 盤點 | 依 `v_access_grant`、`v_server_access`、`policy_target`、`snapshot_user`、`explorer_user` 與 `request_query()` 投影；仍走 `connect_ro()` |
| 同步串接 | 將 `workflow.ts` 的 `Services.lookupGrants`、`getUserInfo` 對應 HTTP client，保留 LLM、CSV 與既有去重契約。HTTP 使用前先通過候選結果對照測試 |

資料結構上的新增需求為 snapshot revision。升級前建立資料庫備份，在交易內回填每個 dataset 的 revision。全批查詢先讀 revision 再查資料。導入新版後，舊快照原始事實及各種 join 粒度需逐表／view 核對。若回復部署，先停止服務、還原升級前備份及相符程式版本。回填只涉及 dataset 列數，實際空間與耗時須在實作輪量測。

### 8.1 驗收案例

| 案例 | 預期結果 |
| --- | --- |
| 與現行 `lookup_grants()` 比對 host、group、member、supervisor 四種結果 | 在相同 dataset 與篩選狀態下，完整五欄候選集合逐筆一致，包括直接授權 User、XLSX、member CSV |
| `VM01.deltaos.corp`、`vm01`、前後空白與同時多個條件 | 共用 server_key；相同輸入條件集合與現行查詢一致。`IAN.LIN` 不命中 `BRIAN.LIN` |
| Group 多值、Member 多值、host+group+member，含跨 VM 同名 group | 同欄 OR、跨欄 AND；在同一 VM 與掃描列上判斷 |
| 受益人有兩台必要 VM，其中一台查無 | 結果順序及 id 保留，失敗項目獨立回 `no_match`，整張工單保持 review |
| 舊資料無 `user_policy`、新資料有帳號 Policy，某帳號只存在掃描名單 | `member` 正確呈現模式及過濾差異；`supervisor` 仍維持掃描證據結果 |
| DDP-IT-ADMIN、TRA、normalized-only、orphan、空 To、其他 policy type | 同步候選按現行規則排除；盤點 endpoint 可按原狀態查出，所有孤兒保留 |
| 無成員 Group、無 Policy 的掃描 VM | RDP memberships 保留空成員列，無 Policy 的查詢仍可返回 |
| 新受益人不在 dataset，目錄暫時失敗／重名／身分不符 | 符合權限才查目錄，逐項正確回應 status，失敗與查無不混用 |
| 同一 dataset 重匯、同秒重建、分頁途中 replace | revision 更新，舊版本回 409，所有舊版分頁證據停止組合 |
| 兩個不同 dataset 的相同 VM、帳號、Policy、SDP 工單 | 僅回傳所選 dataset 的資料 |
| 未授權人員、目錄及 SDP 查詢、惡意 SQL 片段 | 正確 401/403/400 或按字面值查無；無跨資料集資料及無資料寫入 |
| GET / POST 既有 GUI 路徑回歸以及 `verify.py` | GUI 的原查詢、匯出、SDP 確認維持既有契約；資料庫基準與原始值檢查通過 |

### 8.2 量測目標與本次查證範圍

以實際常用快照及代表性工單的 host、group、member、supervisor、複合條件、候選多頁和稽核明細作為量測樣本。記錄 SQLite 查詢、HTTP 端到端延遲、回傳筆數、JSON 大小、p50 與 p95。初始目標為本機快照單一精確候選查詢 p95 在 2 秒內，20 項候選批次 p95 在 10 秒內，並以無漏失候選、無超時及版本一致性為驗收前提。目錄查詢使用獨立時計。實際數據可用來修訂併發及分頁預設。

2026-12-18 本報告以現行原始碼、資料表與測試核對查詢語意。實際唯讀資料庫驗證涵蓋 166 checks、0 failed。較早的 `real_20260820` 仍有 427 筆孤兒及 28,275 關聯列，`real_202612161` 有 492 筆孤兒及 464,749 關聯列。這些資料規模支持針對候選及稽核分別定義結果粒度與分頁契約。

既有 `test_request_lookup` 全部 10 項通過。工作區缺少 `get_policy` 模組，因此 `test_main_requests_http` 與 `test_user_info` 比照既有介面驗證方式，在程序內以禁止任何 zCenter 呼叫的替身載入，15 項通過。測試使用暫存資料庫、固定人員資料及本機 HTTP。此輪驗證的是現行程式及資料庫，本報告的 v1 endpoints 待實作。回應示例均使用合成資料，限制與效能數字皆為設計目標。

本報告擬定的部署邊界是內部唯讀服務。呼叫方如果還需要直接啟動 SDP 巡檢、確認申請或修改人員狀態，需另行定義操作的授權、工作狀態及交易契約。
