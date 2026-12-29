# VMGS Explorer 資料模型

使用獨立 PostgreSQL 16，資料集中在 `ddp` schema。啟動時以單筆交易依序套用 `src/db.ts` 登錄的 migration，並在 `ddp.schema_migrations` 紀錄版本。原 Spring Boot 專案的 PostgreSQL 容器與 Flyway migration 屬於另一個部署。

帳號狀態、SDP 申請與主查詢投影的資料邊界、migration 及 API 說明見 [規格對照與實作狀態](implementation-status.md)。

| 表 | 一筆資料的意義 |
| :--- | :--- |
| `snapshots` | 一次採集結果與完整度。由採集時段防止排程重複執行 |
| `vms` | 快照內一個待查詢的 zCenter End Server |
| `rdp_principals` | 一台 VM 的一個 RDP 直接成員，以 Windows SID 識別 |
| `users` | 快照內一個 Windows 或 zCenter 帳號 |
| `rdp_group_users` | 一個 VM 內的 RDP 直接群組與一個展開後的使用者 |
| `policies` | 快照內一條 zCenter RDP Policy 及其角色 |
| `policy_targets` | 一個 Policy 的一筆端點 ACL |
| `user_policies` | 一位 zCenter 使用者因角色而與一個 Policy 相關 |

以快照 ID、zCenter End Server ID、群組 SID 和加上網域的帳號維護關聯。ACL 有 End Server ID 時，用 ID 比對。清單中沒有該 ID 時，保留為孤兒。沒有 ID 的 ACL 使用 DNS 尾綴正規化後的唯一主機名。單一名稱解析指向多個 IP，或同一快照有多個端點對應同一主機名時，記錄問題，避免用不確定的對應建立授權關聯。

`v_vm_user` 統一呈現 Windows 直接使用者與群組成員。`v_access_grant` 以相同快照、相同 VM 和相同使用者的 `user_policies` 關聯限制每一筆授權列。沒有使用者證據的 Policy 和目標仍可供查核，使用者欄為空。同一群組可出現在多台 VM，某台 VM 的本機帳號只會出現在該台 VM。zCenter 未加網域的帳號以設定的 AD NetBIOS 網域解讀。

採集期間以短交易分批寫入 `RUNNING` 快照。先寫入 VM、RDP 與 Administrators 直接成員，再寫入展開的群組成員，最後寫入 zCenter Policy、ACL 與角色關聯。個別主機或群組查詢失敗時，只保留已取得證據的關聯，快照標示為部分完成。跨網域群組若無法以設定的單一網域控制站展開，也會標示為部分完成。

歷史快照累積後，單次採集的新增筆數可能低於 PostgreSQL 自動分析門檻。最後一批資料提交後，服務先對上述快照資料表及 `users` 執行 `ANALYZE`，再於發布交易內擷取帳號資料並將快照標示為 `SUCCESS` 或 `PARTIAL`。採集、統計更新或發布發生錯誤時，服務只清理本次快照並記錄 `FAILED`，先前已發布的快照仍可查詢。

手動採集與排程共用 PostgreSQL 採集鎖與同一快照流程。手動請求回傳工作 ID，頁面依 ID 查詢結果並切換到指定快照。工作追蹤保留在服務記憶體。服務重啟後可從採集紀錄查閱已提交的快照。

群組成員、Policy 與 ACL 目標使用 `jsonb_to_recordset` 批次寫入。使用者角色在 PostgreSQL 連接同一快照的 Policy，沿用原有交易和關聯限制。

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
