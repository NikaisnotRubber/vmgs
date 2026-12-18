# VMGS Explorer Hono v5／Bun 遷移與對外 API 評估

評估日期 2026-12-18 · 修訂版 0.2 · 設計提案

以 [DDP Explorer 對外查詢 API 規格報告](2026-12-18-explorer-external-api-spec.md) 為業務依據，將其同步及盤點契約落實到本專案的 PostgreSQL、zCenter／Windows RPC 採集與 Hono v5／Bun 目標架構。參考文件描述的 Python／SQLite 與 Node/Python bridge 屬原 Explorer。現行 VMGS 的實作以 [implementation-status.md](implementation-status.md) 及 [architecture.md](architecture.md) 為準。

[端點總覽](#2-端點設計) · [同步候選](#4-p0-同步查詢) · [盤點查詢](#5-p1-盤點與申請覆核) · [Hono 與 Bun](#7-hono-v5-與-bun-的採用方式) · [驗收與估算](#9-實施順序與驗收)

## 1. 結論與應用場景

第一階段應完整支援 SDP/DDP 同步程式的查詢鏈，涵蓋身分確認、明示目的 VM、授權群組、參照同仁及主管備援。第二階段提供來源追溯、既有申請比對及人員盤點。

| 決策 | 設計 |
| --- | --- |
| 對外契約 | 採參考規格的 `/api/v1`，P0 四個端點、P1 五個端點。陣列與身分查詢使用唯讀 POST |
| 查詢核心 | 依四種 lookup 的原始語意查候選。使用 Policy 目標、VM、RDP 成員及帳號 Policy 的指定證據，保持 `v_access_grant` 的現有交集規則 |
| 一致性 | 呼叫端固定 `dataset` 及 `snapshot_revision`，以每項 lookup ID、分頁及完整候選結果供工單覆核 |
| 技術架構 | 目標為單一 Hono v5／Bun 服務，兩組獨立路由契約，共用取得已發布快照與人員目錄的底層服務。保留 `pg`、ExcelJS 與原生 HTML／CSS／JS |
| 安全邊界 | 機器服務帳號依 dataset allowlist 與 scope 查詢。既有 AD、操作員、本機管理檢查持續管理瀏覽器入口 |
| 遷移方式 | 先完成 P0 的查詢層與契約測試，再移轉 HTTP 與 Bun runtime，依 OA／RD 驗收切換既有部署。P1 依使用順序交付 |

P0 的重點是外部程式取得可交付給人工確認的五欄候選，保留每位受益人的必要目的與去重證據。工單原文擷取、LLM、fallback 判斷、多受益人分配、來源 NB、候選去重和確認匯入都屬呼叫端的業務流程。

```mermaid
flowchart TD
    A[外部同步程式選定 dataset 與 revision] --> B[驗證受益人及必要參照人]
    B --> C{已確認的連線條件}
    C -->|有目的 VM| H[host 逐台 lookup 並附明示群組及參照人]
    C -->|只有授權群組| G[group 逐組 lookup 並附參照人]
    C -->|只有明示參照人| M[member 逐人 lookup]
    C -->|已確認可 fallback| S[驗證主管帳號後 supervisor lookup]
    H --> R{所有必要查詢與頁面完整}
    G --> R
    M --> R
    S --> R
    R -->|是| D[呼叫端按各受益人組候選與去重]
    R -->|否| E[保留原條件供 review]
    D --> F[人工確認申請]
```

## 2. 端點設計

統一 base path `/api/v1`。所有請求使用獨立服務帳號 Bearer Token，所有 dataset 路徑指定名稱，帶 dataset 的 POST 皆要求 `snapshot_revision`。以下路徑相對於 base path。

| 優先 | 方法與路徑 | 使用情境 | Scope |
| --- | --- | --- | --- |
| P0 | `GET /health` | 檢查 v1 服務、唯讀 DB、必要 schema | 任一有效 scope |
| P0 | `GET /datasets` | 列出可用快照、固定名稱及版本 | `snapshot:read` 或 `sdp:read` |
| P0 | `POST /directory/lookups` | 驗證新受益人、參照人及主管 | `directory:read` |
| P0 | `POST /datasets/{dataset}/grant-lookups` | 依 VM、Group、同仁、主管批次取工單候選 | `snapshot:read` |
| P1 | `POST /datasets/{dataset}/relations/search` | Policy × target × RDP 項目 × member，追溯候選與帳號 Policy 證據 | `snapshot:read` |
| P1 | `POST /datasets/{dataset}/rdp-memberships/search` | 完整掃描成員、空群組、無 Policy 的掃描項目 | `snapshot:read` |
| P1 | `POST /datasets/{dataset}/policy-targets/search` | Policy 全部目標、孤兒、空 To 及掃描覆蓋 | `snapshot:read` |
| P1 | `POST /datasets/{dataset}/snapshot-users/lookups` | 快照人員欄位與目前 Explorer 管理狀態 | `snapshot:read` ＋ `people:read` |
| P1 | `POST /datasets/{dataset}/sdp-requests/search` | 既有工單及已確認待開通配對 | `sdp:read` |

`POST` 查詢可以安全重送。有效批次中的每個輸入保留順序與對應 ID。P0 的候選結果只從快照證據計算，申請配對專由 P1 SDP 端點提供。實際授權狀態仍由實際權限系統確認。

## 3. 共通契約與 PostgreSQL 對應

### 3.1 Dataset 與版本

現有 `snapshots.id` 為 BIGSERIAL，每次採集建立新的快照，`runSnapshot()` 在同一交易儲存來源事實、擷取 SDP 人員欄位及發布狀態。現有 GUI 以數字 ID 字串選擇快照，僅可查 `SUCCESS`、`PARTIAL`。來源見 [snapshot.ts](../src/snapshot.ts) 及 [http.ts](../src/http.ts)。

| 外部欄位 | VMGS 實作提案 |
| --- | --- |
| `name` | 以 `snapshot-<id>` 提供穩定名稱，例如 `snapshot-42`。呼叫端從清單取得後原樣保存，路徑精確比對。若未來需保留歷史 dataset 的自訂名稱，再評估匯入對應 |
| `revision` | 提議在 `snapshots` 增加 UUID，既有快照一次回填。每個新快照建立時產生；若日後補建或修正既有快照事實，在同一寫入交易更新 |
| `imported_at` | 已發布快照的 `finished_at`，ISO 8601 UTC |
| `snapshot_type` | 原契約的 `policy_scan` 可涵蓋已確認為 Policy 搭配 Windows 掃描的來源，新增 `collection_method: "zentera_rpc"` 描述現行來源。無可靠來源證據時回 `unknown`。`member_csv` 僅留給有核准匯入及來源證據的資料 |
| `policy_membership_mode` | 現行 PostgreSQL 快照皆為 `enforced`，即使沒有任何 `user_policies` 列也維持交集。`legacy_unrestricted` 為日後相容已查證舊匯入來源而保留的 enum，現行資料不使用 |
| `status`、`coverage` | 增加既有採集發布狀態與完整度。由 `diagnostics` 投影 `inventory_scope`（ONLINE／INVENTORY）、`candidate_vm_count`、`failed_vm_count`、`incomplete_vm_count`、`rejected_vm_count`。缺值為 null |

`GET /datasets` 只列可讀且已發布快照，按 `finished_at DESC, name ASC` 排序，不提供自動切換的 latest 別名。`sdp:read` 單獨具備時可讀自己授權的 dataset 版本資訊，採集涵蓋及帳號 Policy 模式欄位需 `snapshot:read`，未授予該 scope 時這些欄位回 null。範例使用虛構資料。

```json
{
  "trace_id": "t-001",
  "datasets": [
    {
      "name": "snapshot-42",
      "revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
      "imported_at": "2026-12-18T09:00:00Z",
      "snapshot_type": "policy_scan",
      "collection_method": "zentera_rpc",
      "policy_membership_mode": "enforced",
      "status": "SUCCESS",
      "coverage": {
        "inventory_scope": "ONLINE",
        "candidate_vm_count": 25,
        "failed_vm_count": 0,
        "incomplete_vm_count": 0,
        "rejected_vm_count": 0
      }
    }
  ]
}
```

快照相關 POST 在單一 `pg.PoolClient` 的 `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` 交易中查可見 dataset、驗 revision、計 total 與取得 rows。版本不符回 409 `SNAPSHOT_CHANGED`，呼叫端重新取得版本及重查使用舊版本的整批證據。新快照發布後既有已發布版本仍可查詢。採集失敗保留先前已發布資料。

`explorer_user`、SDP 申請與人員目錄有各自更新時點。管理與 SDP 查詢於同一唯讀交易回 `observed_at`。人員目錄回 `fetched_at`。快照擷取的 `snapshot_user_sdp` 受 revision 保護，後續編輯 SDP 維持原快照值。SDP 一次完整回傳，避免跨頁讀取不同申請版本。

UUID migration、資料庫角色及新增 scope 皆為待核准的實作設計。現有 `db/001_initial.sql`、`db/002_explorer_users_sdp.sql` 與 GUI 契約沿用。

### 3.2 查詢值與來源事實

- VM 輸入沿用 `src/zentera.ts` 的 `hostKey(value, suffix)`，接受短名或已設定 DNS 尾綴的完整主機名、大小寫與前後空白。內部使用小寫，對外 `server_key` 使用 ASCII 大寫的相容投影，`ps_computer_name` 保留原名。ACL 已保存的 `vm_id` 為跨表關聯依據。有端點 ID 卻未對應的 ACL 維持孤兒，按主機名搜尋亦不可重新配對。
- 帳號以完整 namespace 的 `user_key` 比對。已設定 AD 網域的短帳號（例如 BOSS.USER）映射為 `example\boss.user`。帶網域或 `local:vm02\boss.user` 則按指定範圍精確比對。無法確定短帳號預設網域時回 400，避免跨網域及本機同名者被合併。對外 `member_key`、`user_key`、`account_key` 使用完整正規化鍵，舊客戶端若保存短帳號須核准轉換方式。
- 全名、電子郵件由目錄先確認，取得帳號後才送 candidate lookup。輸入群組和 Policy 以完整顯示值忽略 ASCII 大小寫比對。群組短名沿用現行 `group_name` 投影，關聯仍使用 `(snapshot_id, vm_id, sid)`。
- 同義輸入共用同一正規化結果，資料集使用穩定的 DNS 尾綴與預設 AD namespace。若變更設定會改變歷史快照查詢語意，須在核准資料版本更新後才能生效。P1 回應保留原始顯示值及 native ID。
- 快照原始來源欄位以資料所保存的值為準。現在只採集 Remote Desktop Access。`principal_kind` 的 GROUP／USER 對外映射至舊契約的 Group／User。未確定的 `principal_source` 為 null。來源見 [zentera.ts](../src/zentera.ts)、[rpc.ts](../src/rpc.ts) 及 [資料表](../db/001_initial.sql)。

### 3.3 共同格式、分頁與限制

| 項目 | 採用規格 |
| --- | --- |
| 請求／回應 | UTF-8 JSON，POST 要求 application/json（允許合法 charset 參數）。`snake_case`、`trace_id`、`Cache-Control: no-store`。目錄 profile 保留既有十個 camelCase 欄位 |
| 篩選 | 同欄多值 OR、不同欄 AND，於同筆關聯成立。未提供欄位表示全選。空陣列、空白識別值、未知欄位、非法 enum 或型別回 400 |
| 原始屬性 | `object_classes`、`principal_sources`、`access_policy_types`、`policy_statuses` 允許 null 或空字串篩選。null 查 SQL NULL，空字串查來源保存的空字串 |
| 分頁 | `page` 從 1 開始、`page_size` 預設 200 上限 1,000。`total` 按端點規定粒度計算，`has_more` 依 total 和分頁計算。超過末頁回空 rows 且保留 total |
| 批次 | lookups 1–20 項、id 同批唯一。授權候選單批 page_size 合計 ≤10,000。一般陣列上限 253 值、識別值 ≤256 字元、整數及 offset 須在安全範圍 |
| 大小 | JSON 請求最多 2 MiB，完整 JSON 回應最多 16 MiB。超限分別回 413／422。SDP search 另設最多 2,000 筆完整結果 |
| 原文 | `include_raw=true` 才提供原始長內容，現有來源未保存的欄位回 null。SQL 只接受參數化值及預先定義的欄位與固定排序 |

## 4. P0 同步查詢

### 4.1 Health 與 datasets

`GET /health` 回 `{trace_id, status:"ok", api_version:"v1", database:"ready"}`。使用 integrator 唯讀連線檢查必要 schema 與資料可讀性，DB 無法使用回 503 `DATABASE_UNAVAILABLE`，缺 migration 回 409 `SCHEMA_UPGRADE_REQUIRED`。有效目錄-only Token 也可檢查 health。現有 Docker 使用的 `/api/health` 維持健康檢查用途。

`GET /datasets` 採 `3.1` 的名稱及版本契約。呼叫方選定可接受的 SUCCESS／PARTIAL 及資料年齡。缺少已發布快照時回空 datasets。若為 PARTIAL，候選仍保留已觀測到的資料，無候選的必要查詢則進 review。

### 4.2 Directory lookups

目前 `src/profile.ts` 的 `directoryProfile()` 會先查 `v_vm_user` 或 `v_sdp_request` 是否有該帳號，再向已配置的人員目錄送 `action=account`，驗證回傳的帳號與 CN，回傳失敗時統一為 null。新受益人常未存在於任何快照，因此必須新增獨立 `directory:read` 的查詢入口，拆出上游查詢、身份核對、解析、成功快取及有型別的結果。既有 GUI 仍先檢查來源隸屬。

```json
{
  "lookups": [
    {"id": "beneficiary-1", "kind": "account", "value": "alpha.user"},
    {"id": "reference-1", "kind": "email", "value": "boss.user@example.test"}
  ]
}
```

每個有效輸入有自己的結果，整批回 200。回應 envelope 為 `{trace_id, ttl_seconds:300, results}`，每項包含 `id, status, profile, fetched_at, cached, error`，及下述新增 `account_key`。

| 狀態 | 判定及錯誤 |
| --- | --- |
| `ok` | 已證實帳號或完整 email 與同一人。`profile` 返回 `adName, cn, chineseName, firstName, lastName, email, department, supervisor, bg, bu` 十欄。附 `fetched_at`、`cached` 與建議新增的完整 `account_key` |
| `not_found` | 上游明確證實無該身分，`IDENTITY_NOT_FOUND` |
| `ambiguous` | 上游明確證實多個不同身分，`AMBIGUOUS_IDENTITY` |
| `unverified` | 帳號不符、完整 email 或姓名唯一性缺少足夠證據，`IDENTITY_UNVERIFIED` |
| `unavailable` | 網路、逾時、格式異常，或無法可靠判斷查無，`DIRECTORY_UNAVAILABLE`，可重試 |

成功項目 `error=null`。失敗項目 `profile=null, account_key=null, fetched_at=null, cached=false`，並回 `error: {code, retryable}`，只有 unavailable 可重試。以下為虛構回應。

```json
{
  "trace_id": "t-directory-example",
  "ttl_seconds": 300,
  "results": [
    {
      "id": "beneficiary-1", "status": "ok",
      "account_key": "example\\alpha.user",
      "profile": {
        "adName": "ALPHA.USER", "cn": "ALPHA.USER 林小安",
        "chineseName": "林小安", "firstName": "林", "lastName": "小安",
        "email": "alpha.user@example.test", "department": "TEST",
        "supervisor": "BOSS.USER", "bg": "TESTBG", "bu": "TESTBU"
      },
      "fetched_at": "2026-12-18T10:00:00+08:00", "cached": false, "error": null
    },
    {
      "id": "reference-1", "status": "unavailable",
      "account_key": null, "profile": null,
      "fetched_at": null, "cached": false,
      "error": {"code": "DIRECTORY_UNAVAILABLE", "retryable": true}
    }
  ]
}
```

現行上游契約已知可用的是短帳號查詢。email／姓名需要上游實際支援完整值搜尋或可靠解析及唯一性確認。第一階段可以用完整 email 的同一帳號及 email 相符證據驗證，但須先核對該目錄的實際識別能力。缺乏可靠解析時回 `unverified`。`cn` 對應已核對的 CN；`chineseName` 使用可證實的專用欄位或經核准的 CN 解析規則，缺值回 null。主管經呼叫端驗證後再用 supervisor lookup。主要欄位的既有資料來源見 [profile.ts](../src/profile.ts)。

採共享的上游併發限制（全程序最多四個在途查詢）、依身份與來源鍵記錄成功結果 300 秒快取、35 秒整批 deadline。單項錯誤回 `profile:null` 及原 id。使用固定伺服器設定的上游 URL、限制讀取大小與逾時，保留既有身份核對及 TLS 規則。P0 上線前需以實際目錄驗證新受益人、email、姓名與主管解析，確認呼叫端所需十欄都能準確取得或正確表示缺值。

### 4.3 Grant lookups

此端點是同步程式的核心。依 lookup 的 `kind` 選定查詢規則，每個 lookup 各自計算候選五欄全集與分頁。

| kind | 主條件 | 帳號 Policy 對應 | 使用情境 |
| --- | --- | --- | --- |
| `host` | 已對應 VM 的正規化主機鍵 | `not_applied` | 明示目的 VM，可加 groups、members |
| `group` | 掃描 `group_name` 精確比對 | `not_applied` | 明示授權群組，可加 members |
| `member` | 展開或直接成員 `user_key` 精確比對 | `enforced` | 明示參照同仁、受益人自身的既有關聯 |
| `supervisor` | 同 member 的 Windows 成員比對 | `not_applied` | 已核實主管的備援或去重證據 |

`conditions.groups`、`conditions.members` 依同欄 OR、跨欄 AND 與主條件取交集。成員條件限制在同一 VM、同一 SID 的同一會員列。即使 host/group 帶明示參照帳號，其 Policy 對應模式仍為 `not_applied`。只送 member／supervisor 需要完整帳號（或可安全轉換的 AD 短帳號）。top-level `policy_match_status` 預設 mixed，允許 matched 或 mixed；matched、orphan、empty 依原值，all 為全選。全部模式都保留 target 的精確命中限制。

候選共用條件依參考規格設計。

- Remote Desktop Access，`target_match_status='matched_exact'`；Policy mixed 可以有其他孤兒目標。
- Native RPC 要求 `principal_source='ActiveDirectory'`，直接 User 與 Group 都保留。未知來源及 Local 排除。`member_csv` 的特殊放寬只在未來已核准匯入及可證實來源下啟用。
- 排除 `DDP-IT-ADMIN` 與 `TRA` 開頭的 Policy 名稱。保留原 `policy_status` 所有值，後續覆核可查 P1。
- 回傳 `policy_name, group_name, ps_computer_name, server_key, object_class` 五個 string，以完整五欄 DISTINCT 去除多成員及 ACL 展開重複，固定依該順序排序。物件類型為 User 或 Group。空的 Group Name 或 VM 名稱排除。

```http
POST /api/v1/datasets/snapshot-42/grant-lookups HTTP/1.1
Host: integration.example.test
Authorization: Bearer <service-token>
Content-Type: application/json

{"snapshot_revision":"fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8","lookups":[{"id":"a1-host-1","kind":"host","value":"VM01","conditions":{"groups":["APP-READ","APP-WRITE"],"members":["BOSS.USER"]}},{"id":"a1-host-2","kind":"host","value":"VM02","conditions":{"groups":["APP-READ","APP-WRITE"],"members":["BOSS.USER"]}}]}
```

```json
{
  "trace_id": "t-002",
  "dataset": {
    "name": "snapshot-42",
    "revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
    "imported_at": "2026-12-18T09:00:00Z",
    "status": "SUCCESS"
  },
  "record_source": "snapshot",
  "policy_match_status": "mixed",
  "results": [
    {
      "id": "a1-host-1", "kind": "host", "value": "VM01",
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

此工單有兩個必要目的。第二筆無候選，整張工單保留 review。`status` 依完整 total 判斷，即使頁碼超過末頁而 rows 為空，只要 total 大於 0 仍為 found。目錄個別失敗可以單獨重試，候選批次若參數錯誤或 DB 失敗則整批回 HTTP error。

### 4.4 PostgreSQL 候選查詢方式

現行 `v_access_grant` 對所有有帳號的關聯強制 `user_policies`。同步中的 host、group、supervisor 需要原始掃描關係以產生申請候選，因此新增專用唯讀查詢，使用同一份 Policy 目標與 VM 證據，再依 kind 決定帳號 Policy 條件。

```mermaid
flowchart LR
    P[policies + v_policy_status] --> T[policy_targets]
    T --> V[vms 依快照與 vm_id]
    V --> R[rdp_principals 依 VM 與 SID]
    R --> M[LEFT JOIN v_vm_user]
    M --> H[host / group / supervisor]
    M --> U[member]
    Q[user_policies] --> U
    H --> C[候選條件與五欄 DISTINCT]
    U --> C
    M --> I[relations scan_membership]
    U --> J[relations policy_membership]
```

RDP 項目與 v_vm_user 使用 LEFT JOIN，使無成員的 AD Group 仍能在 host/group 無成員條件時供候選。member、supervisor 或 conditions.members 需要對應成員。`member` 必須額外存在同一快照、同一 user_key、同一 policy_id 的 `user_policies` 關係。計數與分頁針對已套用各自條件並 DISTINCT 的候選結果。所有 SQL 都有 `snapshot_id` 及可見範圍約束。

假設 VM01 的 APP-READ 群組有 BOSS.USER，ROLE-A 與 ROLE-B 都指向 VM01，但只有 ROLE-A 出現在 BOSS.USER 的帳號 Policy。

| 查詢 | 候選／證據 |
| --- | --- |
| `member(BOSS.USER)` | ROLE-A |
| `supervisor(BOSS.USER)` | ROLE-A、ROLE-B |
| `host(VM01)` + groups=APP-READ + members=BOSS.USER | ROLE-A、ROLE-B |
| `group(APP-READ)` + members=BOSS.USER | ROLE-A、ROLE-B |
| 既有 `v_access_grant` 的 BOSS.USER 授權證據 | ROLE-A |

由前四種查詢產生的候選經呼叫端配給已驗證的受益人。`policy_membership_mode` 使呼叫端可明確辨識參照人實際 Policy 關聯是否已套用。GUI、既有授權查核與採集交易照常使用原 view。

## 5. P1 盤點與申請覆核

三個快照 search 共用 `snapshot_revision`、`filters`、`page`、`page_size`、`include_raw` 及 `rows/total/has_more`。未提供 filters 時可盤點完整授權 dataset。涉及 Policy 的 `relations/search` 與 `policy-targets/search` 接受 `include_admin_roles`，預設 true，false 沿用候選名稱排除規則。具 `snapshot:read` 的呼叫方可以盤點管理用途 Policy，需在服務帳號核准範圍中確認。

### 5.1 POST /datasets/{dataset}/relations/search

保留 Policy × ACL target × RDP principal × member 粒度，含孤兒、空 To、無掃描及無成員的列。`account_scope` 預設 `scan_membership`，回 `policy_membership_mode=not_applied`，以原始 Windows 成員及 Policy 目標供候選查核。指定 `policy_membership` 必須帶 `filters.accounts`，增加同一列的帳號 Policy 證據，回 `enforced`。在 scan 模式新增 `has_account_policy`（boolean 或 null），使呼叫方可以逐列核對是否存在該帳號的 Policy 關聯。無帳號的列為 null。

| filters | 條件 |
| --- | --- |
| `accounts`、`hosts`、`groups`、`policy_names` | 完整帳號、VM 鍵、Group 鍵、原始 Policy 名稱 |
| `object_classes`、`principal_sources`、`access_policy_types`、`policy_statuses` | 原始欄位完整值或 null |
| `policy_match_statuses` | matched、mixed、orphan、empty，各表示來源的實際狀態 |
| `target_match_statuses` | matched_exact、matched_normalized、orphan |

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

查詢從 `policies LEFT JOIN policy_targets LEFT JOIN vms LEFT JOIN rdp_principals LEFT JOIN v_vm_user` 取得 scan 來源。從 `user_policies` 判斷同筆帳號／Policy 關係。來源的原始 ACL 與 RDP SID 保持各自粒度。`policy_membership` 與有使用者的 `v_access_grant` 在相同篩選下保持相同的授權證據集合。

| rows 欄位 | 內容 |
| --- | --- |
| `record_source` | snapshot |
| `policy_id, target_id, vm_id, rdp_id` | Native Policy、ACL、VM、SID 識別碼，未對應欄位為 null |
| `policy_name, from_role, access_policy_type, policy_status, policy_match_status, target_match_status` | 已保存的政策、角色、來源類型及比對狀態 |
| `target_server_raw, target_server_key, ps_computer_name, server_key, scan_status` | 原始 ACL 與已配對 VM 的名稱、鍵、掃描狀態 |
| `group_name, group_key, principal_name, object_class, principal_source, member_name, member_key, has_account_policy` | RDP 項目及逐列帳號 Policy 證據 |
| `member_count, target_count` | 相同 VM/SID 的已存成員數、Policy 已存 ACL 數 |
| `policy_row_no, target_seq, name_list_raw, to_raw` | 依 §5.6，缺少歷史原始資料時為 null，raw 欄位僅在 include_raw=true 時回傳 |

固定按 `policy_id, target_id, vm_id, rdp_id, member_key` 排序，空值置前，target_id 依 BIGINT 排序後序列化為十進位字串。空 To 的 target_id 為 null。total 計符合條件的原始關聯列數。

### 5.2 POST /datasets/{dataset}/rdp-memberships/search

以 `rdp_principals LEFT JOIN v_vm_user` 為核心，按 VM／SID 與單個會員逐列回應。掃描項目沒有 Policy 或沒有展開成員仍可查。`filters` 接受 `hosts, groups, accounts, object_classes, principal_sources, has_policy`。`has_policy` 是同一 `snapshot_id, vm_id` 是否有已對應的 ACL，忽略 Policy 類型。孤兒即使名稱相同也不計入。

每列提供 `record_source="snapshot", vm_id, rdp_id, rdp_row_no, ps_computer_name, server_key, scan_status, principal_name, group_name, group_key, object_class, principal_source, member_name, member_key, member_count, policy_count`，及 include_raw=true 時的 `name_list_raw`。無展開成員時 member 欄為 null，歷史來源欄位依 §5.6。member_count 依該 VM/SID 已保存的展開成員計算，直接 User 為 1，policy_count 計相異 Policy ID。固定按 VM 鍵、SID、member key、VM ID 排序，空值置前。

建議另回 `host_results`（僅明示 hosts 時），逐主機提供 `server_key, vm_id, scan_status`，無 VM 時 vm_id 與 scan_status 為 null。這讓呼叫方能解讀已成功掃描但沒有 RDP 項目、掃描失敗或範圍外的 VM。此欄位獨立於以 principal/member 為粒度的 rows 與 total。

### 5.3 POST /datasets/{dataset}/policy-targets/search

使用 `policies LEFT JOIN policy_targets` 與 `v_policy_status`，每筆 ACL 或空 To 各一列。每列提供 `record_source="snapshot", policy_id, target_id, policy_row_no, target_seq, target_server_raw, target_server_key, vm_id, policy_name, from_role, policy_status, access_policy_type, policy_match_status, target_match_status, target_count, matched_rdp_count`，以及可取得的 `server_key, scan_status`。include_raw=true 時的 from_raw、to_raw 與歷史列號依 §5.6。filters 接受 `policy_names, hosts, access_policy_types, policy_statuses, policy_match_statuses, target_match_statuses`。host 條件比對已存的正規化目標鍵，matched 的實際 VM 鍵另回應。原始 ACL 沒有匹配的 VM 時列為 orphan。空 To 保留 null，`matched_rdp_count` 在孤兒為 0、空 To 為 null，已配對則計該 VM 的 RDP 直接項目數。total 計 ACL 目標粒度，依 Policy ID 與 target ID 固定排序。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "filters": {"target_match_statuses": ["orphan"]},
  "include_admin_roles": true
}
```

以 `filters.policy_match_statuses=["empty"]` 查空 To。規格要求的原始目標序號及長字串在 native RPC 來源的支援情況見 `5.6`。

### 5.4 POST /datasets/{dataset}/snapshot-users/lookups

`accounts` 必填 1–100 項，按正規化完整帳號去重並保持首次出現次序。以所選快照的 `users` 為主，LEFT JOIN `snapshot_user_sdp` 和按帳號鍵的 `explorer_user`。查無帳號仍回 `user_key`、`found=false`，其餘 null，亦不讀其他快照的管理狀態。每筆包括 `user_key, found, username, sdp_request_ids, sdp_updated_at, nb_hostnames, sdp_bg, sdp_bu, management_status, reinstated_time`。

| 對外欄位 | PostgreSQL 來源 |
| --- | --- |
| `user_key`、`username`、`found` | users.account_key、username 及該快照存在性 |
| `sdp_request_ids`、`nb_hostnames` | snapshot_user_sdp 的 TEXT[]。依契約輸出字串，工單號以 `", "` 連接且保留前置零，NB 以 `" / "` 連接。無擷取列為 null，已保存空陣列為空字串 |
| `sdp_updated_at`、`sdp_bg`、`sdp_bu` | snapshot_user_sdp.sdp_updated_at、source_bg、source_bu |
| `management_status`、`reinstated_time` | explorer_user.status、reinstated_time，對應目前狀態及台北時間操作的保存值 |

回應使用 `{trace_id, dataset, record_source:"snapshot", observed_at, rows}`。完整正規化帳號與串接分隔符屬呼叫方相容性驗收項目，既有 UI 的陣列欄位照常維持。

### 5.5 POST /datasets/{dataset}/sdp-requests/search

以 `v_sdp_request` 讀取人工已確認配對，每個 match 為一列。`filters` 必填且至少一個非空條件，接受 `request_ids, accounts, hosts, groups, policy_names, bgs`。工單號保留完整十進位字串與前置零，帳號、VM、Group 與 BG 採完整值比對。NB 取同 snapshot/account/BG 的共用名單。

```json
{
  "snapshot_revision": "fec114d3-cb41-4b21-8b4e-ffcfa1fa38a8",
  "filters": {"request_ids": ["000001", "000002"], "accounts": ["ALPHA.USER"]}
}
```

回應包含 `trace_id, dataset, observed_at, total, rows`。逐筆欄位 `record_source="sdp_request", request_state="pending_activation", request_id, ad_account, account_key, bg, bu, nb_hostname, policy_name, group_name, group_key, vm_hostname, server_key, imported_at, updated_at`；對應 v_sdp_request.account、user_key、hostname、host_key 與時間及組織欄，NB 陣列依 `" / "` 相容格式連接。`group_key` 與 `server_key` 依完整名稱及正規化 VM 衍生，不公開 edit、version、user_version。固定按工單號、帳號鍵、Policy、VM 鍵、Group 鍵、BG、BU、match_id 排序。一個唯讀交易完整回傳最多 2,000 筆，超限回 422，呼叫方縮小條件重查。

`pending_activation` 表示 Explorer 的申請配對紀錄，當下實際工單狀態及開通時間需另行確認。現有 VMGS 只有既有申請查閱和編輯流程，新資料庫申請表可能為空，接入同步程式後的確認匯入仍由使用者已選定的流程處理。來源見 [sdp.ts](../src/sdp.ts)、[第二版 migration](../db/002_explorer_users_sdp.sql)。

### 5.6 舊 SQLite 契約與 native RPC 資料差異

業務端點、資料粒度及查詢篩選保留參考規格。以下欄位需要相容投影或契約核准，才能忠實回傳現行資料。

| 參考規格 | 現有資料可提供內容 | 建議 |
| --- | --- | --- |
| `dataset.name`、`revision` | snapshots.id、發布狀態與時間 | 採 `3.1` 名稱及 UUID migration |
| `member_key`／`account_key` | 帶 namespace 的 users.account_key | 保留完整鍵。僅在設定網域下接受舊短帳號輸入 |
| `policy_row_no`、`rdp_row_no`、`target_seq` | native Policy ID、ACL ID、VM ID、SID | 沿用欄名但允許 null，新增 native ID 字串；來源缺少歷史檔案列號時不合成列號 |
| `target_count` | 已保存 policy_targets 列數 | 現有採集已對相同 endServerId／hostname 的 ACL 去重，按保存的 ACL 計數；原始重複 CSV To token 不可重建 |
| `name_list_raw`、`from_raw`、`to_raw` | 原始 target hostname、Policy role name、已展開的成員等 | include_raw 時缺少真正原文的欄位回 null；target_server_raw 與 principal_name 保留現存來源值。展開成員以 memberships 列取得 |
| `group_name`、`group_key`、`object_class` | principal_name、SID、GROUP／USER | group_name 為既有短名投影，group_key 以 ASCII 大寫短名相容，object_class 映射 Group／User。另以完整 principal_name 及 SID 區分同名字群組 |
| `has_policy`、`server_key` | policy_targets.vm_id、vms.host_key、原始 target_server_key | 用 native 已解析的 VM ID 關聯。API 可提供原始目標鍵，保留 normalized、orphan |
| `snapshot_type`、`policy_membership_mode`、Overlay | Native RPC、嚴格 user_policies 交集、Remote Desktop Access | 依 `3.1` 與 `4.3`；歷史來源及其他 Policy 類型需真實採集或核准匯入後擴充 |
| `updated_at`、`imported_at` | PostgreSQL timestamptz、來源共用 NB 與配對建立時間 | UTC ISO 8601，保留來源各自意義 |
| `UserInfo` 的十欄與目錄狀態 | 既有 Profile 的 account/name/姓、名、email、部門、主管、BG、BU | `4.2` 的獨立入口與型別化結果，姓名唯一性、中文名及 email 查詢待確認實際上游 |

此版本需要 OA／RD 特別核對現有同步 client 是否可接受 `snapshot-<id>`、full account key、政策來源列號 nullable 與 native ID。這些屬新版服務的具體契約差異，須在發布 OpenAPI 前定案。

## 6. 認證、錯誤與運行限制

### 6.1 服務帳號與路由邊界

- v1 每個服務帳號有獨立 Token、scopes、dataset allowlist、到期／撤銷狀態。設定由環境或唯讀掛載注入，存摘要，固定時間比對。支援逐帳號撤銷，預設未配置即關閉 v1。先檢查功能 scope 和 dataset allowlist，再查存在性。不接受 GUI Cookie、操作權杖或 `X-SDP-Request` 充當 v1 憑證。
- 設計提議專用唯讀 DB role 與 `pg.Pool`。授予核准查詢所需的表與欄位，唯讀交易，獨立連線預算。現有 `ddp_sql_reader` 的 operator SQL 權限維持既有範圍。`people:read` 與 `sdp:read` 的欄位隔離由固定 endpoint 投影及授權檢查維持，具 snapshot scope 仍不得透過 query 讀取 SDP／人員擷取欄。
- 機器入口預設 loopback。遠端調用經核准的專用 HTTPS hostname／port 或代理路徑 allowlist，僅轉送 v1 endpoint。現有瀏覽器服務的同源檢查、AD session、loopback 管理防護與 operator token 保留。即使關閉採集也要驗證 v1 服務帳號。
- 服務端產生 `trace_id` 並回 HTTP header `X-Request-Id`，日誌記錄 trace_id、服務帳號代碼、endpoint、dataset、筆數、耗時及狀態。遮罩 token、帳號、完整名單、工單內容、目錄網址等敏感值。依 OWASP 的物件、欄位授權與資源限制核對。[OWASP API Security Top 10](https://api-security.owasp.org/editions/2023/en/0x11-t10/)

### 6.2 錯誤格式

沿用參考規格的 HTTP codes、`trace_id` 與巢狀 `error`。成功回應與每項目錄結果的欄位依各端點規格。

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

| HTTP | error.code | retryable |
| --- | --- | --- |
| 400 | INVALID_ARGUMENT | false |
| 401 | UNAUTHENTICATED | false |
| 403 | FORBIDDEN | false |
| 404 | DATASET_NOT_FOUND / ENDPOINT_NOT_FOUND | false |
| 405 | METHOD_NOT_ALLOWED | false |
| 409 | SNAPSHOT_CHANGED / SCHEMA_UPGRADE_REQUIRED | false |
| 413 | REQUEST_TOO_LARGE | false |
| 415 | UNSUPPORTED_MEDIA_TYPE | false |
| 422 | RESULT_LIMIT_EXCEEDED | false |
| 429 | RATE_LIMITED | true |
| 500 | INTERNAL_ERROR | false |
| 503 | DATABASE_UNAVAILABLE / SERVICE_UNAVAILABLE | true |
| 504 | QUERY_TIMEOUT | true |

未授權 dataset 回 403。授權範圍內但不存在的 dataset 回 404。`field` 表示參數位置，其他情況為 null。422 結果限制需要縮小範圍或降低 page_size，409 版本變更需要重取整批證據。HEAD 等沒有回應本文的方法仍以 X-Request-Id 提供追蹤識別。

### 6.3 批次及效能

初始每服務帳號最多四個並行 HTTP 查詢，快照查詢 deadline 30 秒，客戶端 timeout 40 秒，目錄批次 35 秒，客戶端 timeout 45 秒。429 回 `Retry-After`，暫時性錯誤最多三次退避重試，保留相同 revision。限制依核准的實際工作負載調整。

快照批次在同一 client 內以參數化條件查詢。先依 snapshot、VM、帳號等索引縮小範圍，套用 kind、DISTINCT、total 及分頁，避免將整份關聯表傳進 JavaScript 處理。P0 先以 20 項 lookup 和實際資料量量測，可用 JSONB 批次查詢或同一交易內受控查詢。使用剩餘 deadline 限制每次 SQL 的 statement_timeout，逾時後結束交易與釋放連線。回應在序列化前控制列數及大型欄位，序列化後核對 16 MiB，避免傳到一半才失敗。必要索引用隔離 PostgreSQL 的查詢計畫評估；修改索引或 schema 須先核准。

## 7. Hono v5 與 Bun 的採用方式

### 7.1 目標架構

```mermaid
flowchart LR
    S[SDP 同步程式及稽核工具] --> X[HTTPS gateway /api/v1]
    W[Explorer 瀏覽器] --> Y[現行 HTTP /api 及 web]
    X --> A[Hono v5 / Bun.serve]
    Y --> A
    A --> I[v1 scope / dataset / validation]
    A --> L[GUI session / operator / local operation]
    I --> Q[唯讀候選與盤點查詢]
    L --> G[既有查詢與管理流程]
    I --> D[共享人員目錄查詢及併發限制]
    L --> D
    Q --> P[(PostgreSQL ddp)]
    G --> P
    L --> C[手動採集與排程]
    C --> P
    C --> Z[zCenter / AD / Windows RPC]
```

Hono 應用集中註冊現有 GUI 路由與 v1 子路由。v1 優先依專用路徑判斷身份，GUI 子路由執行原工作階段及同源檢查。通用中介層提供安全標頭、trace ID 及路由錯誤映射。實際部署目標為單一應用程序，保留 Compose 專案、PostgreSQL volume 與離線套件的三映像交付模型，減少兩份目錄快取及排程狀態的維護。

| 遷移策略 | 評估 |
| --- | --- |
| 單一 Hono／Bun 服務 | 目標。P0、P1 可共享資料庫、人員目錄及路由測試核心，各自使用核准身份與資料庫連線 |
| 同一應用先透過 Node adapter 試行 | 在 Hono HTTP 契約及既有 Node 相容性驗證時可用，降低同時切換框架和 runtime 的風險。確認版本配對再轉 Bun |
| 臨時獨立 Bun 整合入口 | P0 需提前試行時可採，須有獨立唯讀角色及入口。目錄四併發限制、離線映像、連線數及整合切回方案需共同檢核 |

原生 HTTP 服務目前無 Hono 依賴，屬引入 v5。套件為 ESM、TypeScript NodeNext、Node ≥24。首輪沿用 pnpm 鎖檔、`pg` 8.20.0 及 ExcelJS 4.4.0。完整遷移後再考慮 Bun package manager、Bun SQL 等獨立改造。

### 7.2 v5 功能與 API 契約

前次評估已使用 Context7 查閱 Hono、Bun 官方資料，並以 Hono 5.0.3、Bun 1.4.5 進行相容性實測。本修訂聚焦 POST 批次查詢與查詢契約。版本依據為 [Hono v5 發行說明](https://github.com/honojs/hono/releases/tag/v5.0.0)、[v5 遷移指南](https://hono.dev/docs/guides/migrating-to-v5)及[安全修補版 5.0.3](https://github.com/honojs/hono/releases/tag/v5.0.3)。交付時鎖定通過回歸及安全審查的版本。

| 功能 | 對本案的用途 |
| --- | --- |
| `defineHandler()` ＋ Standard Schema | 適合複合 POST body、discriminated union kind、每項 lookup 對應結果及 response schema。可同時核對輸入與候選字段投影，實驗性 API 建議先以一個 route 試用。正式端點亦可採穩定 `validator` 搭配 schema 與明確 `c.json()`。[Handler](https://hono.dev/docs/helpers/handler) |
| `defineMiddleware()`、`composeHandlers()` | 套用 scope、資料集授權與統一錯誤契約。中介層注入已驗證 client、trace_id、dataset context，業務 SQL 函式接收已驗證資料 |
| `app.route()`、`onError()`、`notFound()` | 將 `/api/v1` 機器路由和 GUI 分組，統一 v1 的 nested error 與 trace_id。固定明確路徑及 method allowlist |
| `bodyLimit`、`requestId`、`bearerAuth` | 實作 2 MiB、服務生成的 trace ID、機器身份驗證。權杖實際比對與 scope 由本服務管理；調整預設錯誤符合 `6.2` |
| `app.request()`、Hono CLI 1.0 | 使用 request、routes、batch、snapshot、diff 核對路由、JSON 與 scope。建立無啟動副作用的 app，CLI 僅載入合成資料或隔離 DB。[Testing](https://hono.dev/docs/guides/testing) |
| ESM-only 與獨立 adapter | 可直接 `Bun.serve({fetch: app.fetch})`；若採 `getConnInfo` 或 `serveStatic`，使用獨立 `@hono/bun`，依原靜態資源白名單控制。Node 過渡階段驗證 `@hono/node-server` |
| `respondWith()`、JSX Signals | v5 另提供呈現方式重用與 JSX 狀態功能。本案採原生 HTML／JS 與既有前端契約 |

v5 遷移細節對 v1 有直接影響。JSON 解析結果預設 unknown，所有批次及巢狀欄位都需 runtime 驗證。`defineHandler()` 無 response schema 時回 null 會得到 204，`c.json(undefined)` 會丟例外。本案空集合固定回 200 與 `[]`。錯誤型別統一映射，輸出 schema 錯誤回 500。直接回傳 Response 可跳過 handler 的 response schema，成功 body 應走欄位白名單及輸出驗證。

前次行為探測也確認 Hono 的 GET 會自動處理 HEAD，未知方法可能回 404，Bearer 格式錯誤預設可能為 400。v1 註冊各路徑的 GET／POST allowlist，HEAD 等未核准方法回 405 與 Allow，未知路徑回 404。依規格把所有缺少或無效 Token 映射為 401 並帶 WWW-Authenticate。停用客戶端提供的 Request ID 作為權威 ID，由服務端產生並寫入 header 及 body。參考 [Request ID](https://hono.dev/docs/middleware/builtin/request-id) 與 [Bearer Auth](https://hono.dev/docs/middleware/builtin/bearer-auth)。

`@hono/bun`、Hono 本體、schema 套件及 OpenAPI 產生方案需要實際版本相容性測試。第一輪可從共用 schema 與契約測試產生或核對 OpenAPI 文件，避免同時維護不一致的欄位定義。

### 7.3 Bun 遷移風險

| 風險 | 專案改動與驗證 |
| --- | --- |
| 本機與工作階段 | `localRequest` 目前取 node:http socket，Bun 可取 `server.requestIP(req)`。按實際直連位址、Host、Origin、X-SDP-Request、AD 工作階段及操作權杖保留全部條件。代理與 Docker bridge 防止誤認 loopback |
| 逾時與取消 | Bun 原生伺服器預設 idle timeout 10 秒，v1 快照允許 30 秒、目錄批次 35 秒。明確配置大於路由 deadline 的 runtime 與代理期限，驗證 SQL rollback、連線歸還與上游查詢取消。[Bun HTTP server](https://bun.com/docs/runtime/http/server) |
| 採集相容性 | Samba `PASSWD_FD=0`／127 UTF-8 bytes、`execFile` 與 stdin pipe、DNS 指定 resolver、zCenter HMAC、TLS CA/驗證需實測。保持現行採集鎖、失敗回滾、07:30／12:30 排程以及手動工作所有權。[採集登入](collection-login.md) · [Bun Node 相容性](https://bun.com/docs/runtime/nodejs-compat) |
| HTTP 與匯出 | 既有 CSV BOM、公式防護及 ExcelJS Node Writable 需驗證 Web Stream 回應、背壓、下載中斷與大量列記憶體。登入／SQL／本機操作本文限制保持原字串長度與狀態碼 |
| 設定與離線 | Bun 可能自動載入 .env，部署和測試明確使用 `--no-env-file` 及注入設定。Docker 改 Bun 版本與非 root 使用者、保留 CA/Samba 掛載、調整 `node -e` healthcheck。重新驗證 Linux amd64 離線映像及腳本。[Bun 環境設定](https://bun.com/docs/runtime/environment-variables) |

## 8. 建議檔案與資料改動

| 區域 | 實作內容及影響 |
| --- | --- |
| `src/integration/app.ts`、`schemas.ts` | 新增 v1 子路由、Zod/Valibot 等 schema 候選方案、scope、驗證順序、回應與錯誤映射 |
| `src/integration/datasets.ts`、`queries.ts` | 版本讀取、唯讀交易、候選四模式、三種盤點粒度、人員與 SDP 固定投影 |
| `src/profile.ts` | 抽出可供 v1 使用的已驗證查詢及 typed outcome、共用併發快取。既有 GUI 的來源歸屬與回應欄位持續驗證 |
| `src/http.ts`、`src/main.ts` | 改為 Hono 組裝及 Bun 監聽，將現有 GUI 路由與 v1 分組。保留現行採集和 session 實作，驗證啟動關閉及遷移順序 |
| `src/db.ts`、新 migration | 提案增加 snapshots.revision 及 integration reader 的最小授權。在採集／修正交易更新版本。新連線預算、private view 欄位策略及 schema 需先取得核准 |
| `test/*` | 現有 17 項回歸，新增 v1 查詢、契約、權限、來源與 revision 測試。Node／Bun 共用合成 fixture |
| `package.json`、`tsconfig.json`、pnpm-lock.yaml、Dockerfile、Compose、proxy.conf | 增加鎖定的框架及型別依賴、Bun 入口與健康檢查、內網 v1 路徑隔離 |
| 離線部署文件、打包腳本、OpenAPI | 同步映像版本、設定前提及呼叫方契約，沿用原 Compose 專案與既有 volume |

既有資料模型的 `v_access_grant`、`v_explorer_grant` 與 SDP 寫入規則以原行為為準。此次候選／盤點可用新查詢完成，是否建立專用 view、補充索引或新增其他來源格式，需要在實際 SQL 量測後評估。

## 9. 實施順序與驗收

### 9.1 時程估算

估算以一位熟悉專案的工程師與已核准的一個同步呼叫方為前提，含開發與工程驗證。需確認目錄 upstream 的搜尋能力、遷移及 Scope，並待實際舊 client 對照結果才能定案。

| 階段 | 交付 | 人日 |
| --- | --- | ---: |
| 1　業務契約與資料版本 | 九端點 OpenAPI、欄位差異、來源權限及 revision 核准 | 2–3 |
| 2　P0 快照查詢 | 四種 lookup、批次、候選條件、版本與固定排序、完整測試 | 4–6 |
| 3　P0 目錄查詢 | 新受益人、身分類型、主管、快取與失敗狀態 | 3–5 |
| 4　Hono v1 與試行 | scope、錯誤、大小限制及隔離設定、P0 client 對照 | 3–5 |
| **P0 小計** | **可交付同步試行** | **12–19** |
| 5　P1 盤點與覆核 | 三種來源粒度、snapshot-users 及 sdp-requests | 5–8 |
| 6　原服務完整遷移 | GUI 路由、HTTP 本機操作、匯出、Bun 採集登入、離線部署及回復驗收 | 9–16 |
| **全案估計** | **P0 ＋ P1 ＋ HTTP/runtime 完整切換** | **26–43** |

人日不包含權限審核等待、外部 client 改動、現場網路排障及超出現有採集來源的歷史 CSV/XLSX 復原。P0 驗收可在隔離 Hono app 及測試部署完成。完整遷移以同一正式程序切換，避免重複採集及記憶體 session 無法共享。

### 9.2 必要的契約測試

| 驗收情境 | 預期 |
| --- | --- |
| 兩台必要 VM、每台有 groups 及 members | 保留 lookup id 與順序，同列 OR／AND；任何必要 VM no_match 使外部工單 review |
| member 與 supervisor、host+members | member 僅已有帳號 Policy；其他模式回各自完整掃描配對 |
| 無任何 user_policies 的 native 快照 | member 不產生授權候選，即使 supervisor 可取得掃描證據 |
| 正規化、同名不同網域／本機、直接 User、跨 VM 同 SID／Group | 不跨範圍混用資料；五欄保持 Group 或 User，候選集合與原規則一致 |
| ADMIN／TRA、normalized-only、orphan、Local、未知來源、空 To | P0 候選依條件排除，P1 原始明細可查；有空成員 Group 的 host/group 候選依其明示條件 |
| 孤兒、無 Policy、VM 掃描失敗、空 To／Group | relations、memberships、policy-targets 分別保持粒度和掃描狀態 |
| 新受益人／email／姓名／主管、逾時及不符 | 逐項狀態，成功快取／全域併發與身分核對，必要資料不足進 review |
| revision 變更、多頁、PARTIAL、新快照失敗 | 同一交易 total/rows；過期 revision 回 409；舊發布資料不被失敗取代 |
| SDP 已確認配對、共用 NB、管理狀態事後修改 | 查詢保留來源與時間，SDP 不成為快照候選，快照擷取值不受事後修改 |
| 惡意輸入、未核准 scope/dataset、任意 SQL、超限 | 依 `6.2` 回錯誤，無跨來源或個資洩漏，唯讀程式與 DB 角色無寫入 |
| 既有 GUI、AD 登入、操作權杖、SQL、匯出、手動／排程 | 現有測試與瀏覽器行為回歸，採集交易及來源隔離通過 |

同步程式的正式接入前，應使用相同來源資料與舊 lookup 的完整五欄結果逐一對照。舊 Python 的 `request_lookup.py`、`dedup_rules.py`、`workflow.ts` 與其 SQLite 實際快照未位於本 checkout，需要 OA／RD 透過原系統及去識別樣本進行對照。對於 `5.6` 已明示不同的資料來源或鍵、欄位投影，先確認 client 能接受對應契約。業務基準來自使用者提供的 [2026-12-18 API 規格](2026-12-18-explorer-external-api-spec.md)。

### 9.3 效能與現場驗證

沿用參考規格的初始設計目標。本機單項精確候選 p95 ≤2 秒，20 項候選批次 p95 ≤10 秒，並滿足候選完整、版本一致與無逾時。記錄 SQL 與 HTTP 端到端耗時、p50/p95/p99、筆數、JSON 大小、DB 連線等待、CPU/RSS，目錄獨立量測。與實際採集並行時確認既有服務無異常。

- RD 使用正式規格的隔離 PostgreSQL 16、Linux amd64、Nginx 和 Bun 映像驗證 API 正反例、revision migration、scope、延遲及大檔，完成離線安裝與回復演練。
- OA 提供具代表性的 host／group／member／supervisor 工單查詢，確認五欄候選、姓名及 email 查證、去重證據、review 行為與 SDP 對照。完整遷移前驗證 AD、Samba、DNS、zCenter CA／在線條件及目錄。
- 應用程式交付前執行 `pnpm check`、`pnpm test`、Bun 對應測試、`git diff --check`、`git status --short`。資料庫測試均用隔離 PostgreSQL 並設 `DDP_TEST_POSTGRES=1`。

### 9.4 本次及前次實測範圍

本次修訂用 PGlite 0.6.3 的記憶體 PostgreSQL 19.0 引擎載入專案 migration 1、2，設 `DDP_TEST_POSTGRES=1` 並建立兩份全新合成快照。用參數化 SQL 試驗 `4.4` 的候選關聯及依 kind 的 Policy 條件，**13 項斷言通過**。

| 合成情境 | 查詢結果 |
| --- | --- |
| VM01 的 BOSS.USER、APP-READ，ROLE-A 是帳號 Policy、ROLE-B 少帳號關聯 | member 得 ROLE-A；supervisor、host 加 group 與 member、group 查詢均得 ROLE-A 和 ROLE-B |
| VM01 的空 AD 群組 APP-WRITE | 無成員條件的 group 候選可得 ROLE-A、ROLE-B |
| VM02 同名本機群組、VM03 同名 AD 群組但無 Policy | 帶 AD BOSS.USER 的 VM02 查詢及 VM03 host 查詢均無候選 |
| 第二份快照有掃描資料但無任何 user_policies | member 無候選，supervisor 有 ROLE-A |
| member 與 conditions.members 為相異帳號、直接 User | 相異帳號無交集，直接成員可回 User |
| 既有 v_access_grant 與待開通 SDP | BOSS.USER 的既有授權仍只含 ROLE-A，ROLE-SDP 未進 v_access_grant |

fixture 同時包含特殊 Policy、normalized-only、孤兒及 Local 來源，候選集合均符合預期。PGlite 是記憶體 SQL 語意驗證，正式 PostgreSQL 16 的交易、索引效能、連線及所有 v1 endpoint 仍須完成驗收。

前次原型的結果保留作 runtime 相容性基線。

- Node 24.24.0／pnpm 12.23.0，`pnpm check` 與 17/17 測試通過。
- Bun 1.4.5 執行同一份原服務測試 17/17 通過，兩個環境各使用獨立 PostgreSQL 17.12 測試庫。
- Hono 5.0.3 行為探測 9 組，原型 `Bun.serve` 本機 HTTP 驗證 14 次。
- 舊原型針對前一版兩個快照查核端點；新版四種候選模式、directory scope、revision、九端點與批次契約須依本報告新增 HTTP 驗收。前次 HTTP 測試及本次 SQL 試驗目前都屬原型。

### 9.5 回復與核准項目

切換前確認應用與新增 migration 相容，備份 PostgreSQL、保留舊映像與代理設定。試行若候選或目錄契約未達預期，停用 v1、復原原 client 查詢流程，保留既有快照。完整 runtime 切換失敗時排空採集、恢復原 Node 版本與部署設定，重新登入並授權排程。依核准的 migration 回復步驟處理 revision 或 DB grants，保留既有資料與 volume。

實作前需確認以下設計決策。

1. 採用 `/api/v1` 九端點及 P0/P1 優先順序。同步 client 能否接受 native dataset 名稱、完整帳號鍵、來源欄位的 null 及保留 native ID？
2. 核准機器服務帳號 scope、可見 dataset、盤點管理 Policy、目錄新受益人查詢範圍，以及專用 PostgreSQL 唯讀角色與必要欄位權限。
3. 核准 `snapshots.revision` migration 及變更快照事實時的版本更新方式。舊 SQLite／CSV/XLSX 匯入相容與 `legacy_unrestricted` 情境可另行評估。
4. 確認 directory 的 email／姓名解析、唯一性與十欄來源能力，取得舊同步 client 的去識別查詢／去重案例，以相同資料對照候選完整集合。
5. 確認 P0 試行及整體 Bun 切換的部署時程、實際資料量與 OA／RD 現場驗收窗口。
