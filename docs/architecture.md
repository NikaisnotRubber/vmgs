# VMGS Explorer 資料模型

使用獨立 PostgreSQL 16，資料集中在 `ddp` schema。啟動時以單筆交易依序套用 `src/db.ts` 登錄的 migration，並在 `ddp.schema_migrations` 紀錄版本。原 Spring Boot 專案的 PostgreSQL 容器與 Flyway migration 屬於另一個部署。

查詢與同步用語見 [VMGS Explorer 用語](../CONTEXT.md)。帳號狀態、SDP 申請與主查詢投影的資料邊界、migration 及 API 說明見 [規格對照與實作狀態](implementation-status.md)。

| 表 | 一筆資料的意義 |
| :--- | :--- |
| `snapshots` | 目前發布的即時快照、完整度與版本，`is_live` 部分唯一索引限制最多一份 |
| `sync_runs` | 一次同步的時間、狀態、診斷及異動摘要，排程依 `scheduled_for` 去重 |
| `sync_changes` | 一次同步的單筆異動明細，由 `run_id` 關聯執行紀錄 |
| `vms` | 快照內一個待查詢的 zCenter End Server |
| `rdp_principals` | 一台 VM 的一個 RDP 直接成員，以 Windows SID 識別 |
| `users` | 快照內一個 Windows 或 zCenter 帳號 |
| `rdp_group_users` | 一個 VM 內的 RDP 直接群組與一個展開後的使用者 |
| `vm_admin_principals`、`vm_admin_group_users` | 每台 VM 的 Administrators 直接成員與群組展開證據 |
| `policies` | 快照內一條 zCenter RDP Policy 及其角色 |
| `policy_targets` | 一個 Policy 的一筆端點 ACL |
| `user_policies` | 一位 zCenter 使用者因角色而與一個 Policy 相關 |

以快照 ID、zCenter End Server ID、群組 SID 和加上網域的帳號維護關聯。ACL 有 End Server ID 時，用 ID 比對。清單中沒有該 ID 時，保留為孤兒。沒有 ID 的 ACL 使用 DNS 尾綴正規化後的唯一主機名。單一名稱解析指向多個 IP，或同一快照有多個端點對應同一主機名時，記錄問題，避免用不確定的對應建立授權關聯。

`v_vm_user` 統一呈現 Windows 直接使用者與群組成員。`v_access_grant` 以相同快照、相同 VM 和相同使用者的 `user_policies` 關聯限制每一筆授權列。沒有使用者證據的 Policy 和目標仍可供查核，使用者欄為空。同一群組可出現在多台 VM，某台 VM 的本機帳號只會出現在該台 VM。zCenter 未加網域的帳號以設定的 AD NetBIOS 網域解讀。

## 同步與發布

手動採集和排程共用 PostgreSQL 會話鎖。取得鎖後，服務先在 `sync_runs` 登記一筆 `RUNNING`。手動採集回傳的工作 ID 供前端輪詢，服務重啟後可從資料庫查閱同步紀錄。

1. 採集時，同一連線以短交易寫入私有暫存表 `_stg_*`。等待 Windows RPC 和 zCenter 回應期間不開交易。RDP 與 Administrators 分表保留證據，群組成員按 VM、群組 SID 和帳號識別。跨 VM 累積的群組關聯或主機狀態達 5,000 筆就批次寫入，展開結束後寫入剩餘資料。部分 VM 或群組查詢失敗會保留正向證據並標記 `PARTIAL`。
2. 分析暫存表後，`src/snapshot.ts` 開啟發布交易並鎖定即時快照。`src/sync-merge.ts` 依外鍵順序增刪證據。寫入前先用反連接排除相同列，避免 `ON CONFLICT` 鎖住未變動的資料。主機名唯一性延至交易提交時檢查，允許兩台 VM 交換名稱。
3. 首次同步、證據有變動或物化結果失效時，更新證據表統計、重建 `snapshot_grants` 並重算摘要。證據或完成狀態改變才更新 `revision`。`total_changes` 加總九張原始證據表的變動，衍生授權交集另計於 `grants`。摘要與異動明細隨快照一起提交。
4. 採集、統計或發布交易失敗時，保留上次已發布的快照，將本次執行記為 `FAILED`。提交失敗同樣不回傳已回滾的異動摘要。

## 查詢生命週期

後端先檢查路由權限，再依驗證後的快照 ID 查找已發布資料。前端以 `AbortSignal.any()` 結合工作階段和個別查詢的取消訊號。相同面板重查時取消前次請求，登出時取消整個工作階段。回應寫入畫面前再次確認請求仍有效，避免較慢的舊結果覆寫新選擇。

## 採集進度與掃描併發

Windows 直接成員掃描最多同時查詢兩台 VM。任一查詢完成即補下一台，避免快的 VM 等待同批慢的 VM。掃描結果依清單順序寫入，再逐台展開群組。群組與 Policy ACL 階段提供實際工作計數，用於估算各段成本。

手動和排程共用程序內的採集狀態。計數、階段與時間供畫面輪詢，階段耗時供容器日誌排查。服務重啟後，畫面從 PostgreSQL 讀取已提交的採集紀錄。

## 應用程式權限與 VM 管理員狀態

`db/008_access_roles.sql` 新增按網域、短帳號識別的應用程式管理員指派。由後端管理，未授予唯讀 SQL 或機器 API 帳號查閱。登入角色和 VM 的班長、副班長、Windows Administrators 分別管理。

`db/009_admin_scan_coverage.sql` 在每台 VM 保存 `admin_scan_complete`。Administrators 直接成員和群組展開均完整，才能判定未命中為否。舊快照、RPC 失敗與部分展開的未命中為 `NULL`，已取得的正向證據仍為真。原有的授權交集與申請投影保留於 `v_explorer_grant_evidence`，查詢、反查與匯出使用 `v_explorer_grant`。成員反查僅取快照。前端與兩種匯出格式用「未知」區別未驗證與已確認非成員。

## VM 盤點

`db/010_vm_job_limits.sql` 新增跨快照的 `vm_job_limits(job, user_limit)`，每個職系只保存一個自訂正整數上限。部署時由既有 migration 機制套用，不修改 `vms` 或歷史快照，不需要 PostgreSQL 擴充套件。唯讀 SQL 與機器 API 帳號均無此表讀取權。

1. 依快照與 VM 的 `policy_targets` 找出 `policies.policy_name`，也就是畫面上的 Zentera Role。接受三段或四段以底線分隔的名稱，段內為英數字，可用連字號分隔。末段是職系，最多 64 字元。例如 `ICTBG_TWTAO_TISBU_ME` 和 `ICTBG_TISBU_ME` 各投 ME 一票。名稱去頭尾空白、不分大小寫去重。略過 `DDP-IT-ADMIN` 與非標準名稱。每個有效名稱各計一次，不依 ACL 筆數、群組或帳號數加權。
2. 最高票職系套用目前上限。未設定、無有效名稱、最高票並列時均用預設 10 人，並列時不指定職系。調整上限後，重新查詢舊快照也會套用新值。
3. 盤點從 `v_access_grant` 取得同一快照的相異 `(vm_id, user_key)`。單機明細直接對吻合的授權列去重。兩者都保留管理 Role 的已證實授權，不計單獨的 Windows 成員或 SDP 待開通配對。每台 VM 都列出，包含零人或掃描失敗的主機。
4. 使用率是已確認可訪問人數除以上限。以實際人數比較，等於上限才是滿額，超過才警示超載。低於上限且掃描不完整時顯示「待確認」。主機重疊率採 Jaccard 指數，分子為共用帳號數，分母為兩台合併去重帳號數。空集合、未選基準或與自身比對時回傳 0。

查詢只比對選定的基準 VM 與其他 VM，不建立所有 VM 的兩兩配對。資料庫回傳彙總後的人數及目標名稱，盤點 API 不傳回人員名單。列表每頁顯示 100 台，圖示前 8 台有共用帳號的 VM。
