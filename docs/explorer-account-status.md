# Explorer 帳號 Status 與 Reinstated Date 互動規格

適用於 DDP Explorer 的「主查詢」頁。本文的 Reinstated Date 對應目前網頁欄名 **Reinstated time**，資料欄位為 `reinstated_time`，精度包含日期及時間。依 2026-12-21 的現行程式整理。

## 1. Status 的定義與顯示

| Status | 管理含義 | Reinstated Date |
| --- | --- | --- |
| `Active` | 啟用中的管理狀態，首次登錄帳號的預設值 | 儲存為空值 |
| `Inactive` | 由管理者標示為停用的狀態 | 可記錄恢復時間，也可留空 |
| `Pending` | 由管理者標示為待處理的狀態 | 從 Active 轉入時必填，從 Inactive 轉入時選填 |

Status 是 Explorer 自己的帳號管理紀錄。日期供人工追蹤恢復時間使用，到期後仍須由管理者手動調整 Status。AD 帳號、Zentera Role 及 VM 群組的實際授權依原系統管理，主查詢的授權關聯由政策與掃描資料決定。

- 主查詢的 Status 與 Reinstated time 為帳號層級欄位，同一帳號即使有多台 VM，也只顯示一組狀態及日期。
- 本機介面中的 Status 有值時顯示為可點擊的按鈕。遠端介面顯示唯讀文字。
- 欄位無值時顯示 `-`。所選 dataset 中查無 `snapshot_user` 的帳號（例如只有 SDP 申請的帳號）會顯示空值，無法從該列編輯 Status。

## 2. 手動調整 Status

1. 在所選 dataset 的主查詢表格找到目標帳號，點擊目前的 Status。
2. 開啟「變更〈帳號〉狀態」對話框。Status 預選當前值，選項依序為 Active、Inactive、Pending。Reinstated time 預填已存時間，輸入精度為分鐘。
3. 選擇新 Status 後，表單即時調整日期欄位的顯示、必填及儲存按鈕狀態，規則見下表。
4. 按「儲存」送出變更；按「取消」或 Esc 可關閉表單並放棄輸入。
5. 儲存期間顯示「儲存中…」，Status、日期輸入、儲存及取消均停用，Esc 也無法關閉。成功後關閉對話框，沿用目前的查詢條件及頁碼重查主表。失敗時保留表單與輸入值，顯示錯誤原因並恢復操作。

![帳號狀態編輯對話框（示範帳號選擇 Pending）](assets/explorer-ui/user-status.png)

## 3. Status 與 Reinstated Date 的轉換規則

表中的原 Status 固定為**開啟對話框時的狀態**。切換下拉選單只改變表單暫存值。

| 原 Status | 選擇 Status | 日期欄位 | 儲存 | 實際結果 |
| --- | --- | --- | --- | --- |
| Active | Active | 隱藏、停用 | 停用 | 維持原狀態 |
| Active | Inactive | 顯示、選填 | 可儲存 | 儲存填入日期，留空則日期為空值 |
| Active | Pending | 顯示、必填 | 啟用，空白或無效日期會阻擋提交 | 儲存 Pending 及日期 |
| Inactive | Active | 隱藏、停用 | 可儲存 | 儲存 Active，清除原日期 |
| Inactive | Inactive | 顯示、選填 | 停用 | 單獨修改日期也無法提交 |
| Inactive | Pending | 顯示、選填 | 可儲存 | 可沿用、修改或清除原日期 |
| Pending | Active | 隱藏、停用 | 可儲存 | 儲存 Active，清除原日期 |
| Pending | Inactive | 顯示、選填 | 可儲存 | 可沿用、修改或清除原日期 |
| Pending | Pending | 顯示、選填 | 停用 | 單獨修改日期也無法提交 |

### 同一次編輯中的切換行為

- 從 Active 選 Pending 時，瀏覽器以必填欄位阻擋空白日期的提交，後端也會再次檢查。
- 在同一次對話框中經過 Active、Inactive、Pending 等多次選擇，必填規則始終以開啟時的原狀態判斷。例如原為 Active，先選 Inactive 再選 Pending，日期依然必填。
- 選擇 Active 時日期欄位暫時隱藏，表單中的日期值仍保留。當次切換回其他選項會再次顯示該值。成功儲存 Active 後，資料庫日期才清除。
- 最終選回原 Status 時，儲存按鈕會停用，包含已經修改過日期的情況。現行互動介面可透過狀態轉換一併修改日期。

### Reinstated Date 的輸入與儲存格式

- 輸入元件為日期及時間選擇器（`datetime-local`），畫面標示台北時間（UTC+08:00）。
- 前端將 `2026-12-21T09:30` 轉為 `2026-12-21T09:30:00+08:00` 送出，秒數固定補 `00`。
- 資料庫保存 ISO 8601 日期時間文字，含秒數及台北時區。主表呈現回傳的完整字串，空值顯示 `-`。
- 後端接受含 `T` 的有效 ISO 8601 日期時間。未指定時區時視為台北時間，有時區時換算為台北時間。僅有日期、無效日期或無效時間會被拒絕。現行規則接受過去與未來時間。
- 選填日期的狀態轉換中，清空日期後儲存會寫成 SQLite `NULL`。切換至 Active 時也會寫成 `NULL`。

## 4. 資料保存與跨快照行為

| 資料表 | 識別方式 | 用途 |
| --- | --- | --- |
| `snapshot_user` | `(dataset_id, user_key)` | 記錄帳號是否存在於所選快照 |
| `explorer_user` | `user_key` | 跨快照共享目前的 `status` 與 `reinstated_time` |

- `user_key` 以去除首尾空白並轉大寫後的帳號識別。
- 第一次建立帳號管理紀錄時預設為 Active，日期為 `NULL`。快照中已有帳號且缺少管理紀錄時，讀取也會預設 Active。
- 重新匯入同名 dataset 或建立新日期快照時，已保存的 Status 與日期會繼續沿用。例如同一帳號在快照 A 改為 Pending，其在快照 B 的主查詢也會取得 Pending 及同一日期。
- Status 與日期在同一筆 SQLite 交易更新，`explorer_user` 每個帳號保存目前值。

## 5. API 與驗證規則

讀取帳號層資訊使用 `GET /api/query?view=users&dataset=<dataset 名稱>`，每個帳號回傳 `status` 及 `reinstated_time`。手動修改使用 `POST /api/snapshot/user-status`，限本機同源介面，請求為 JSON 且須包含 `X-SDP-Request: 1`。

以下為將原 Active 的帳號轉為 Pending 的請求範例。

```json
{
  "dataset": "real_202612211",
  "account": "DEMO.USER",
  "expected_status": "Active",
  "status": "Pending",
  "reinstated_time": "2026-12-21T09:30:00+08:00"
}
```

成功時回傳 HTTP 200 及儲存後的狀態和時間。

```json
{
  "status": "Pending",
  "reinstated_time": "2026-12-21T09:30:00+08:00"
}
```

| 驗證情境 | 結果 |
| --- | --- |
| Status 不在 Active、Inactive、Pending 範圍 | HTTP 400 |
| Active → Pending 且日期空白 | HTTP 400，要求填寫 reinstated time |
| 移往 Inactive／Pending 且提供無效日期時間 | HTTP 400 |
| 所選 dataset 中無該帳號 | HTTP 400 |
| dataset 不存在 | HTTP 404 |
| `expected_status` 與資料庫目前狀態不同 | HTTP 400，提示「使用者狀態已變更，請重新載入後再修改」 |
| 尚未升級至含 `explorer_user` 的 schema | HTTP 409，要求執行 `migrate-users` |
| 非允許的本機同源請求 | HTTP 403 |

前端每次會送出開啟時的 `expected_status`，後端在交易內比對資料庫目前 Status。收到狀態已變更的錯誤時，關閉表單、重新查詢後再編輯。此檢查只比較 Status，API 省略 `expected_status` 或送出 `null` 時略過檢查。

### 直接呼叫 API 的日期行為

| 新 Status | `reinstated_time` 送出方式 | 結果 |
| --- | --- | --- |
| Active | 任意值、空字串、`null` 或省略 | 清除日期 |
| Inactive／Pending | 有效日期時間 | 保存新日期時間 |
| Inactive／Pending | 空字串 `""` | 清除日期 |
| Inactive／Pending | `null` 或省略 | 沿用已存日期 |

Active → Pending 的必填驗證優先於上表的保留與清除規則。API 允許保存與目前相同的 Status，因此可直接更新非 Active 狀態的日期；現行網頁在狀態相同時停用儲存按鈕。網頁也一律送出日期字串或空字串。

## 6. 實作與驗證依據

- 互動表單與狀態切換：[index.html](../ddp_explorer/web/index.html)、[query-controls.js](../ddp_explorer/web/query-controls.js)（`showQueryStatus()`）。
- 後端入口與交易：[app.py](../ddp_explorer/app.py)（`_update_user_status()`）。
- 狀態轉換、時間解析及保存：[build_db.py](../ddp_explorer/db/build_db.py)（`update_user_status()`、`_reinstated_stamp()`）、[schema.sql](../ddp_explorer/db/schema.sql)。
- 跨快照讀取：[queries.py](../ddp_explorer/db/queries.py)（`_load_account_metadata()`）。
- 既有測試：[test_snapshot_import.py](../ddp_explorer/test_snapshot_import.py)、[test_main_requests_http.py](../ddp_explorer/test_main_requests_http.py)、[test_table_selection.cjs](../ddp_explorer/test_table_selection.cjs)。本次另外以記憶體 SQLite 核對 27 組原狀態、新狀態與日期輸入組合，以及跨快照共用、台北時區、日期格式和過期狀態驗證，均符合上述紀錄。
