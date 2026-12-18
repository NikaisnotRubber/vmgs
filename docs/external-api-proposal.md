# DDP Explorer 對外 API 討論稿（歷史方案）

> 本稿的 `/api/integration/v1` 方案已由 2026-12-18 的新版設計取代。以 [同步與盤點業務 API 規格](2026-12-18-explorer-external-api-spec.md) 及 [Hono v5／Bun 與 PostgreSQL 對外 API 評估](hono-v5-bun-api-assessment.md) 為後續設計依據。新版採 `/api/v1`，P0 四個、P1 五個端點。本稿保留原 SA 討論過程。

狀態為 SA 討論中。路徑、權限與門檻是提案。本文的「對外」指提供給 DDP Explorer 之外的系統，例如 VMGS 或內網稽核服務。對外介面的網路範圍仍由部署環境決定。

## 現有流程與可對外提供的資料

| 現有互動 | 目前行為 | 對外需求 |
| --- | --- | --- |
| 選取快照 | 介面可選成功或部分完成的已發布快照 | 取得快照識別碼、時間及資料完整度 |
| 搜尋、伺服器及人員反查 | 依快照比對 zCenter Policy、VM 與 Windows RDP 成員 | 依明確的帳號或 VM 查詢已觀測到的授權關聯 |
| 採集與工作狀態 | 操作員以 AD 工作階段和操作權杖觸發，頁面輪詢該工作 | 若呼叫方需要即時更新，需定義機器可代表哪個帳號採集 |
| 匯出、報表及人員資料 | 頁面提供 CSV、XLSX、例外報表與選用的人員目錄 | 有批次或稽核用途時再確認欄位、權限及資料量 |

DDP Explorer 是採集結果的來源。對外讀取由 PostgreSQL 的已發布快照提供。快照的發布仍沿用現有交易與採集鎖。採集時程、瀏覽器登入與操作員授權依現行流程運作。 [資料模型](architecture.md) · [採集登入](collection-login.md)

## 建議第一版先提供唯讀查詢

沿用 VMGS 的整合路徑慣例，在 **DDP Explorer 的服務位址** 提供 `/api/integration/v1`。整合系統以個別 Bearer Token 呼叫。瀏覽器繼續使用目前的 `/api/*`。VMGS 的整合客戶端設計可供參考，DDP Explorer 自行管理自己的 Token 與權限。每個整合客戶端可單獨撤銷。 [VMGS 整合設計](../../docs/decisions.md)

| 方法與路徑 | 用途 | 建議權限 |
| --- | --- | --- |
| `GET /api/integration/v1/snapshots` | 依完成時間倒序列出已發布快照。可用 `status=SUCCESS` 只找完整資料 | `DDP_SNAPSHOT_READ` |
| `GET /api/integration/v1/snapshots/{snapshotId}` | 取得快照的時間、狀態與採集涵蓋範圍。以 `latest` 取得最近發布的快照 | `DDP_SNAPSHOT_READ` |
| `GET /api/integration/v1/snapshots/{snapshotId}/rdp-grants` | 依帳號或 VM 查詢指定快照的授權關聯 | `DDP_RDP_GRANT_READ` |

對外唯讀認證與採集開關獨立。停用採集後，已授權的整合客戶端仍可查詢歷史快照。快照的授權範圍由服務端核對，不能由呼叫方自行擴張。Samba、AD 工作階段、zCenter API 金鑰及操作權杖均留在 DDP Explorer 的操作流程。

### 快照選取與分頁

- `snapshotId` 是不透明字串，在同一部署及使用中的資料集內識別快照。呼叫方保存完整字串即可。
- `latest` 可回傳 `SUCCESS` 或 `PARTIAL`。回應一律帶實際 `snapshotId`。如果業務只採用完整快照，可從清單選第一筆 `status=SUCCESS`。
- `coverage.inventoryScope` 為 `ONLINE` 或 `INVENTORY`。前者表示採集用已設定的在線條件篩選端點。後者表示採集使用清單，未依在線條件篩選。
- 只有快照詳情接受 `latest`。查詢及後續分頁都使用同一個實際 ID，避免剛發布的快照使結果跨頁混用。
- 兩個清單端點都建議使用 `limit` 與 `cursor`。暫定預設 50、上限 200。服務用固定排序並以 `nextCursor` 指向下一頁。Cursor 綁定原始篩選與快照，呼叫方更換條件時從第一頁開始。

快照詳情示例使用虛構資料，`startedAt` 與 `finishedAt` 為 UTC。

```json
{
  "snapshotId": "snap_example_01",
  "status": "PARTIAL",
  "startedAt": "2026-11-30T04:30:00Z",
  "finishedAt": "2026-11-30T04:32:00Z",
  "coverage": {
    "inventoryScope": "ONLINE",
    "candidateVmCount": 25,
    "failedVmCount": 1,
    "incompleteVmCount": 2,
    "rejectedVmCount": 0
  }
}
```

### RDP 授權查詢的資料語意

第一版暫定至少指定 `accountKey` 或 `vmId`，兩者皆填時取交集，採精確比對。`accountKey` 帶命名範圍，例如 `example\\alex`，可區分不同網域或 VM 上的同名帳號。`vmId` 是快照中 zCenter 端點的識別碼。

每列表示指定快照中，同一個帳號在同一台 VM 同時具備 Windows RDP 成員關聯及 zCenter Policy 關聯。多個 Policy 或群組各自保留關聯。群組成員和直接授權各自標明類型。回應使用穩定識別碼及顯示名稱，每一頁附上快照的狀態與涵蓋範圍。

這是「在快照內有兩邊資料佐證的授權」，可用於稽核與查核。未命中的結果表示快照中無匹配證據。部分採集、範圍外端點及採集後的異動，都會影響能否據此判定當下的登入權限。

請求示例

```http
GET /api/integration/v1/snapshots/snap_example_01/rdp-grants?accountKey=example%5Calex
Authorization: Bearer <integration-token>
```

回應示例

```json
{
  "snapshot": {
    "snapshotId": "snap_example_01",
    "status": "PARTIAL",
    "finishedAt": "2026-11-30T04:32:00Z",
    "coverage": {
      "inventoryScope": "ONLINE",
      "candidateVmCount": 25,
      "failedVmCount": 1,
      "incompleteVmCount": 2,
      "rejectedVmCount": 0
    }
  },
  "items": [
    {
      "accountKey": "example\\alex",
      "vmId": "end-100",
      "hostname": "vm-100.example.test",
      "policyId": "policy-20",
      "policyName": "Example RDP policy",
      "principalKind": "GROUP",
      "principalName": "EXAMPLE\\RDP-Users"
    }
  ],
  "nextCursor": null
}
```

有權讀取快照但沒有符合的關聯時回 `200` 和空的 `items`，仍附快照資訊。若呼叫方需要確認某台 VM 是否在快照涵蓋範圍內，應一併評估 VM 採集狀態查詢端點，避免用空結果代替判定。

### 認證、錯誤與稽核

- 對外 API 要求 HTTPS。Token 對應單一整合客戶端，建議以雜湊保存、可撤銷。初版可比照 VMGS 的唯讀 scope，按客戶端授權。
- 稽核至少記錄客戶端、端點、結果及 request ID。帳號與 VM 查詢值涉及權限資料，是否寫入可查核的稽核紀錄待確認。記錄禁止包含 Token、AD 密碼或上游金鑰。
- 錯誤採固定結構 `{ "code": "...", "message": "...", "requestId": "..." }`。呼叫方以 `code` 判斷。建議識別非法篩選 `400 INVALID_FILTER`、錯誤的分頁資訊 `400 INVALID_CURSOR`、無有效 Token `401 AUTHENTICATION_REQUIRED`、權限不足 `403 PERMISSION_DENIED`、查無可讀快照 `404 SNAPSHOT_NOT_FOUND`，以及資料庫暫不可用 `503 SERVICE_UNAVAILABLE`。
- 保留同一路徑版本的欄位與語意。新增可選欄位可留在 v1，會破壞既有呼叫方的調整應使用新版本。

## 待討論的第二階段

如果需要由系統發起採集，可考慮 `POST /api/integration/v1/collection-jobs` 與 `GET /api/integration/v1/collection-jobs/{jobId}`。啟動回 `202`，由工作狀態回報結果與實際快照 ID。沿用目前全域採集鎖和發布交易。呼叫方重送同一個 `Idempotency-Key` 時應取得原工作，同鍵異內容及其他採集占用則回明確的衝突代碼。

此方案需要先定義工作所有權、重啟後的查詢期限與採集身分。整合 Token 只能授權呼叫，Windows RPC 採集仍需要受授權的 AD 帳密。若沿用現有登入授權，先確認操作員是否同意授權給外部系統，以及登出或到期後如何回報無法採集。若要求無人值守，需先由 SA／SD 確認獨立的認證方案，以及是否需要工作紀錄的資料表與 migration。

## 本輪優先確認

1. 第一個呼叫方是誰，會用資料做稽核、查核個別帳號，還是直接驅動授權判斷？
2. 第一版是否只讀快照與查詢關聯，或也要能從外部觸發採集？
3. 整合系統可查全部 VM 與帳號，或需按環境、VM 範圍或帳號限制？
4. 呼叫方可接受部分完成的快照嗎？若需對某台 VM 做肯定或否定判斷，是否要在同一版提供 VM 採集狀態？
5. 有固定的資料同步量、CSV 匯出或稽核保留期限嗎？若有，再依需求決定是否擴充 API。
