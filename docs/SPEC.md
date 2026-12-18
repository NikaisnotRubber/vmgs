# ddp_explorer 規格書

> 此文件保留舊 Python／SQLite 版功能規格。獨立 VMGS 專案的 Node.js／PostgreSQL 實作差異、migration 和待確認項目見[規格對照與實作狀態](implementation-status.md)。

現行網頁的分頁、欄位、操作和截圖見 [Explorer 介面設計與互動規格](explorer-ui-ux.md)。人員狀態與快照欄位見 [Explorer 人員主查詢規格](explorer-user-view.md)。
主查詢以帳號分頁，每個帳號下每台 VM 各一列，帳號欄位跨列顯示。下方保留原有逐筆關聯查詢與匯出規格。

2026-11-11 不規整輸入：依[十二個核准案例](2026-11-11-irregular-input-cases.md)進行 TDD，
LLM 提示及 schema description 明確分開受益人／報案人、機器用途與完整授權條件。
原文校驗允許中文說明後的標點分隔，不因題頭黏接拒絕完整帳號；仍禁止截短其他識別值並保留目錄查證。
分類、去重、DB／匯入及每單一次 LLM 請求契約不變。

2026-11-10 重複同步預選：本次候選中、同 dataset 的已存申請配對預先勾選；新增配對維持未勾。
用既有 candidate_id()（含共用 server_key 正規化）比對，不因人名／NB 文字更新而取消原選擇。
確認匯入仍 replace 本次涵蓋工單，不是永久 append；明確取消舊配對仍會移除。
SDP 申請與政策／掃描快照分開保存；本機主查詢預設同時展示兩者，逐列標示來源，申請不代表開通。
統計保留原快照數字，另列已確認申請的配對、工單、帳號、VM 數及最後匯入時間。

2026-11-10 主查詢整合：`source=all|snapshot|sdp` 同時作用於主查詢、統計及 CSV／XLSX 匯出。
舊 API 未提供 source 仍為 snapshot；本機 GUI 預設 all，遠端 GUI 固定 snapshot。
包含申請的 query／summary／export API 沿用本機／同源／X-SDP-Request 防護。
ObjectClass、PrincipalSource 與 Policy Type 僅篩選快照。申請的兩種 match_status 保持空值，查詢指定任一比對狀態時會排除這些申請。
申請可依受益帳號、VM、群組及自由文字（含工單號）查詢；快照專屬 view、assistant lookup 與原基準不變。
展示與授權來源邊界見 [ADR 0004](adr/0004-main-query-requests.md)。

2026-11-04 Review 回報：見 [失敗階段與具體查詢值](2026-11-04-review-details.md)。分類未決列模型選項／信心／門檻及未執行階段；授權查無列出該受益人所有未匹配主機／參考帳號，不將未執行的查詢宣稱為查無。

2026-11-04 DDP 決策核心重構：見 [核准設計](superpowers/specs/2026-11-03-decision-refactor-design.md) 與 [執行紀錄](superpowers/plans/2026-11-03-decision-refactor.md)。
以下舊決策補救流程由新核心取代：取消第二次意圖判斷、全案重複角色複核與整輪重試；一次來源盤點、按受益歸屬合併多值，必要缺口才局部補證。JSON／匯出及唯讀 DB 契約保持。

2026-11-02 人員參考姓名：見 [英文姓名查詢正規化](2026-11-02-reference-name-normalization.md)。
已確認的人員參考以完整英文詞正規化，避免空白截短；正常查詢與主管去重快照共用規則。

2026-11-02 連線證據與查詢：見 [複核職責與多值查詢](2026-11-02-connection-evidence-query.md)。
保留必要欄位門檻及強衝突檢查；已確認明確連線不受低信心重複複核否決。多值查詢與精確模式一致地忽略大小寫。

2026-11-02 身分對應與候選組合：見 [單／多值與身分查證](2026-11-02-identity-selection.md)。
每人 username 單值取最高已驗證候選；電腦／目的多值合併，email 與拼字備援需可查證的同人證據。

2026-10-30 長表單修正：見 [意圖路由與完整欄位](2026-10-30-access-form-routing.md)。
低信心分類最多追加一次動作判斷；身分每批證據有界，完整表單以完整欄值判角色，目的仍以原文值定位及完整核對。

2026-10-30 連線欄位修正：見 [連線欄位解析](2026-10-30-connection-fields.md)。
機器用途以完整來源欄位判斷；來源複核只能解除該來源的未決目的，其他必要主機未決仍需人工確認。

2026-10-30 username 重構：見 [身分解析設計](2026-10-30-username-design.md)。
程式保留來源片段並判中英字元，模型只判身分角色，必要信心門檻維持 0.5；
`extractRequests`／單人相容介面、後續主機查詢、去重與匯出契約不變。

2026-10-29 新增 sync SDP：設計與確認決定見
[同步設計](2026-10-29-sdp-sync-discovery.md)、[ADR 0001](adr/0001-sdp-requests-separate-from-grants.md)。
下文的唯讀約束仍適用於政策／掃描快照及所有查詢；新增的唯一寫入例外為專用申請匯入器，
只寫 SDP 申請區，不將待處理申請混入既有授權 view。

2026-11-10 使用者確認的[分表設計](2026-11-10-sdp-storage-alignment.md)將申請拆成
`sdp_user`（dataset／來源 BG／帳號及 NB 集合）、`sdp_vm`（獨立 VM）、
`sdp_request`（工單／使用者／VM 與來源組織）、`sdp_request_match`（Policy／Group／VM 原值與來源時間）。
姓名、FirstName／LastName、Mail 不持久化，查詢由 join 投影十二欄，再以即時人員資訊補全。
同 dataset、工單、帳號、Policy、Group、VM 仍沿用 candidate_id() 識別；舊資料由專用入口備份後交易式升級。
申請以 dataset 名稱歸屬，不綁定 replace 後會變動的 dataset_id。

新增 API：`POST /api/sdp/sync`（`{dataset}`）、`GET /api/sdp/sync`、
`POST /api/sdp/import`（`{job_id, selected_ids}`）、`GET /api/sdp/requests?dataset=`。
四個 API 均要求本機、同源及 `X-SDP-Request: 1`；POST 使用 JSON。
另新增 `POST /api/sdp/users`（`{dataset, accounts}`），只接受該 dataset 已存申請中的帳號；
成功快取 300 秒、最多四個人員查詢並行，不寫 DB。UI 先顯示申請，姓名／Mail 等非同步補全；
人員服務錯誤會明示且可重試，來源 BG／BU 不被即時目錄資料覆寫。
候選暫存、確認後單一 transaction replace 涵蓋工單；同步失敗、取消或零候選不修改已存申請。
明確確認零選擇則清除涵蓋工單的舊選擇。既有 BASELINES 不更動。

2026-10-15 新增的 DDP 工單輔助應用規格見
[DDP_ASSISTANT_DESIGN.md](DDP_ASSISTANT_DESIGN.md)，啟動方式見
[ddp_assistant/README.md](../ddp_assistant/README.md)。輔助應用重用本查詢層，不新增 DB 寫入路徑。
2026-10-19 擴充：支援跨行 Ex 值及同張報案多人，逐人保留帳號、NB、連線目標配對。

| | |
|---|---|
| 版本 | 1.0 |
| 日期 | 2026-10-13 |
| 狀態 | 已實作並驗證通過（`verify.py`: 45 checks, 0 failed） |
| 術語 | 見 `GLOSSARY.md` |
| 程式碼 | `ddp_explorer/` |

---

# 1. 需求

## 1.1 背景與問題

組織用群組原則／存取政策控管「誰可以 RDP 進哪台機器」，同時每台機器本機的
Remote Desktop Users 群組也有自己的成員。兩邊是分開維護的，於是出現三個沒人能回答的問題：

1. 某台機器**實際上**誰能進來？是直接被授權，還是透過群組？
2. 某個人**總共**能進哪些機器？
3. 有哪些政策指向的機器**根本不在**掃描清單裡？（政策開了，機器卻沒了）

兩份來源檔各自只回答一半：政策檔說「這條規則把某角色授權到這些機器」，掃描檔說
「這台機器的 Remote Desktop Users 裡有這些項目、展開後是這些人」。
把它們接起來的關鍵是 **To → PSComputerName** 這條對應關係。

## 1.2 功能需求

| 編號 | 需求 | 驗收方式 |
|---|---|---|
| R1 | 以 To ↔ PSComputerName 強關聯 join 多表 | 聚合 view 存在，且每條命中的 policy 都 join 出非 NULL 的 PSComputerName |
| R2 | 資料存於 SQLite（可多表） | 6 張表 + 5 個 view |
| R3 | 網頁 GUI 可互動查詢 | 6 個分頁，瀏覽器實測可用 |
| R4 | 可對 PSComputerName 查詢 | 三種比對模式，跨表 join 出結果 |
| R5 | 可對 Group Name 查詢 | 同上 |
| R6 | 可對 Name List 查詢 | 精確比對不得有子字串誤命中（展開成成員表） |
| R7 | 以聚合 view 為查詢入口 | 主查詢走 `v_access_grant` |
| R8 | 可匯出查詢結果 | CSV 與 XLSX，欄位順序與畫面一致 |
| R9 | 可重複匯入 | 以 dataset 為單位 replace，idempotent |
| R10 | 可驗證資料完整性 | `verify.py` 逐項檢查並回傳非 0 |

## 1.3 已定案決策（含理由）

這些是設計過程中逐項談定的，動它們之前先讀理由。

**匯入與資料處理**

| 決策 | 理由 |
|---|---|
| 匯入器寫成通用，假資料僅為 seed | 同一支程式要能直接吃真實檔，否則 schema 的正規化問題不會被真實資料逼出來 |
| 正規化 join key 為 `UPPER(TRIM)` 加去網域尾綴 | 政策端可能寫 FQDN、掃描端只有短名 |
| **孤兒不丟棄**，標記後保留 | 「政策指向不存在的機器」是這份資料最該被看見的問題，不是要清的錯誤 |
| 原始字串全部保留 | 正規化是衍生的，不能吃掉資訊 |
| 空 To **不**產生 bridge row | 維持「一個 bridge row = 一個目標」的不變式；空目標用 `NOT EXISTS` 反查 |
| XLSX 的 group / member 輔助表不匯入 | Name List 已是展開後的成員清單，這兩張表對主用途冗餘 |
| 以 dataset 為單位 replace（非增量、非整庫重建） | 語意單純且 idempotent，同庫其他 dataset 不受影響 |

**查詢與呈現**

| 決策 | 理由 |
|---|---|
| 聚合 view 以 policy 為中心全展開 | To 的 join 天然 fan-out；這也是使用者要的查詢入口 |
| 主 view 用 **LEFT** JOIN | 孤兒與空目標都保留靠 `match_status` 區分；想只看命中的再篩即可，反過來做不到 |
| Name List **展開成獨立成員表** | 否則「查 Name List」只能 `LIKE '%x%'`，會有子字串誤命中（IAN.LIN 誤中 BRIAN.LIN） |
| target match_status 分 4 態 | `matched_normalized` 是有價值的資料品質訊號，要能單獨篩 |
| 暴露 `object_class` 並可篩選 | 區分「直接被授權」與「透過群組被授權」是最常問的問題 |
| 三個欄位各自獨立輸入框，可選模糊／精確／多值 | 支援「PSComputerName 精確 = X」且「Name List 模糊 = Y」這種組合 |
| 同框多值 OR、跨框 AND、預設模糊 | 符合使用者直覺 |
| ID 欄位排到最後 | 業務欄位優先，由左往右就是推導鏈 |
| 單頁分頁式 UI、原生 JS | 零框架、不連 CDN，維持離線 |

**技術與安全**

| 決策 | 理由 |
|---|---|
| 只用 Python 標準庫 + openpyxl | 環境沒有 Flask/FastAPI 且安裝需連網；與既有工具鏈一致，交付即可雙擊執行 |
| SQL console 採唯讀連線 | 唯讀前提下成本最低、威力最大的查詢出口 |
| 預設綁 `127.0.0.1:8787`，加 `--host` 才放寬 | 預設最安全；要分享再自己下參數 |
| GUI 是獨立服務，不動 DSH 的 Web GUI | 兩者無關，不應互相影響 |

## 1.4 範圍外

- 編輯政策或成員（工具是唯讀的）
- 寫回原始 CSV／XLSX
- 身分驗證與授權（僅本機使用）
- 匯入 AD 群組→成員對照（XLSX 的 group / member 表）
- 比較兩個 dataset 的差異

---

# 2. 規格

## 2.1 資料來源

位於專案上層目錄 `D:\doc4work\DDPAutometa\`。

| 檔案 | 角色 | 規模 |
|---|---|---|
| `Access_Policies_202610051022.csv` | **現用**政策快照 | 814 資料列 |
| `Access_Policies_202610021724.csv` | 較早的政策快照（未匯入） | 814 資料列 |
| `RDP_20260820_all servers.xlsx` | **現用**掃描結果 | 2037 列 / 723 台 |
| ↳ 同檔 `group` / `member` 工作表 | AD 群組→成員對照（不匯入） | 809 / 6345 列 |
| `get_rdu/server.txt` | 掃描清單 | 765 台 |
| `get_rdu/get_rdu.ps1` | 掃描腳本（`Invoke-Command` + `Get-LocalGroupMember`） | — |
| `get_rdu/RDP_2026100216*.csv` | 測試跑的原始輸出 | 0 B 與 3 列 |

**三個伺服器集合並不相同**，理解資料時務必分清：

    server.txt 掃描清單      765 台
    XLSX 實際掃到            723 台
    政策 To 的相異名稱       932 個

政策 CSV 欄位：`Policy Name, Access Policy Type, From, To, From Geo, To Geo, Status`
（資料列每個欄位都加引號、CRLF、UTF-8 BOM）。
掃描 XLSX 欄位：`PSComputerName, RunspaceId, PSShowComputerName, Group Name, SID,
PrincipalSource, ObjectClass, Name List`。

> `get_rdu/` 裡那兩個原始 CSV 是測試跑的產物（一個 0 byte、一個只有 2 台），
> **不是** 2037 列 XLSX 的來源。別把它們當成上游。

## 2.2 資料模型

政策快照的表、索引與 view 定義在 `ddp_explorer/db/schema.sql`。

**dataset** — 匯入單位

| 欄位 | 說明 |
|---|---|
| `dataset_id` | PK |
| `name` | UNIQUE，例如 `fake_20` / `real_20260820` |
| `source_csv` `source_xlsx` `source_sheet` | 來源路徑 |
| `imported_at` `note` | 匯入時間與備註 |

GUI 與 CLI 的 zCenter 快照依台北日期及當日序號命名為 `real_{yyyymmdd}{n}`，序號從 `1` 開始。舊版的 `real_{yyyymmdd}` 按當日第 1 份計算，保留原名。

**policy** — 政策檔一列。`UNIQUE(dataset_id, row_no)`

`policy_id`(PK), `dataset_id`(FK→dataset, CASCADE), `row_no`, `policy_name`,
`access_policy_type`, `from_raw`, `from_role`, `to_raw`, `from_geo`,
`to_geo`, `status`, `target_count`, `match_status`

**policy_target** — To 拆開後的單一目標，連到 PSComputerName 的橋接表。
`UNIQUE(policy_id, seq)`

`policy_target_id`(PK), `policy_id`(FK→policy, CASCADE), `seq`, `server_raw`,
`server_key`, `match_status`, `matched_rdp_count`

**rdp_entry** — 掃描 XLSX 一列 = 一組 (PSComputerName, Group Name)。
`UNIQUE(dataset_id, ps_computer_name, group_name)`

`rdp_id`(PK), `dataset_id`(FK→dataset, CASCADE), `row_no`, `ps_computer_name`,
`server_key`, `runspace_id`, `ps_show_computer_name`, `group_name`,
`group_key`, `sid`, `principal_source`, `object_class`, `name_list_raw`,
`member_count`

**member** — dataset 內的相異成員。`UNIQUE(dataset_id, member_key)`

`member_id`(PK), `dataset_id`(FK→dataset, CASCADE), `member_key`, `member_name`

**rdp_member** — rdp_entry × member（Name List 展開）。`PK(rdp_id, member_id)`

`rdp_id`(FK→rdp_entry, CASCADE), `member_id`(FK→member, CASCADE), `seq`

快照關聯以 `policy`、`vm`、`rdp_group`、`snapshot_user` 為主表。`vm` 的主鍵為
`(dataset_id, server_key)`，涵蓋掃描及政策目標，包含孤兒。`rdp_group` 的主鍵為
`(dataset_id, server_key, group_key)`，使各 VM 的同名群組保有各自的成員。
`snapshot_user` 的主鍵為 `(dataset_id, user_key)`，涵蓋匯入檔成員與 zCenter 帳號。

| 關聯 | SQLite 入口 | 資料來源 |
| --- | --- | --- |
| Policy → VM | `v_policy_vm` | `policy_target.server_key` |
| VM → 群組 | `rdp_group` | `rdp_entry` 的 `ObjectClass=Group` |
| 群組 → 使用者 | `v_group_user` | `rdp_member` 與 `member` |
| 使用者 → Policy | `user_policy` | zCenter 使用者與 RDP 政策的 `userRoleId` |

`user_policy` 的主鍵為 `(dataset_id, user_key, policy_id)`。複合外鍵要求兩端屬於同一資料集。
同一角色可對應多條 RDP 政策。角色名稱用於 `from_role` 顯示。
新舊檔案匯入皆建立前三組關聯，當日 zCenter 快照另保存第四組。

## 2.3 正規化與 join

唯一的正規化函式，位於 `db/build_db.py`：

    normalize_server(raw):
        text = TRIM(raw).lower()
        移除 DOMAIN_SUFFIXES 中的尾綴（目前只有 ".deltaos.corp"）
        return text.upper()

**強關聯的實作**：`policy_target.server_key` ↔ `rdp_entry.server_key`。
所有跨表比對都走這個 key，不要在 SQL 或 Python 裡另寫字串比對。

**身分判定**：匯入時以 Python 的 Unicode `.upper()` 從 `member_name`、`group_name` 產生 `member_key`、`group_key`。
同名帳號在不同來源會被視為同一人。

**成員展開**：`Name List` 依逗號拆開、去空白、大小寫去重（保留首次出現的拼法），
逐筆寫入 `member` 與 `rdp_member`；原始逗號字串留在 `name_list_raw`。
當 `Name List` 為空且 `ObjectClass='User'` 時，成員就是 `Group Name` 自己
（真實資料有 16 列 Name List 為空，皆為 Group，故 `member_count=0`）。

## 2.4 比對狀態

**policy_target.match_status**（判定順序：先判 orphan）

| 值 | 條件 |
|---|---|
| `orphan` | 正規化後的 key 不在該 dataset 掃描到的 `server_key` 集合裡 |
| `matched_exact` | 命中，且 token 原樣就等於某個 `ps_computer_name` |
| `matched_normalized` | 命中，但需要大小寫折疊或去網域尾綴才對上 |

**policy.match_status**

| 值 | 條件 |
|---|---|
| `empty` | To 是空的，沒有 target |
| `orphan` | 所有 target 都是 orphan |
| `mixed` | 部分 orphan、部分命中 |
| `matched` | 全部命中 |

## 2.5 聚合 view

**`v_access_grant`** — 主查詢入口。Grain = policy × target × 機器 × 群組 × 成員。

    FROM policy p
    JOIN      dataset d          ON d.dataset_id = p.dataset_id
    LEFT JOIN policy_target pt   ON pt.policy_id = p.policy_id
    LEFT JOIN rdp_entry r        ON r.dataset_id = p.dataset_id
                                AND r.server_key = pt.server_key
    LEFT JOIN rdp_member rm      ON rm.rdp_id = r.rdp_id
    LEFT JOIN member m           ON m.member_id = rm.member_id

全 LEFT JOIN 的後果（刻意）：孤兒 target 產生一列且機器欄位為 NULL；
空 To 的 policy 產生**恰好一列**；沒有成員的 rdp_entry 也產生**恰好一列**。
這三條是列數不變式，`verify.py` 會獨立重算比對。

**`v_server_access`** — 機器為中心，一列 = rdp_entry × 成員，附
`policy_count` 與 `policies`（`GROUP_CONCAT` 彙總）子查詢。

**`v_member_access`** — 成員為中心的反查：這個人能存取哪些機器。

**`v_orphan_target`** — 孤兒 target。
**`v_policy_without_target`** — To 為空的 policy。

## 2.6 顯示欄位順序

`db/queries.py` 的 `GRANT_COLUMNS` 決定主表格與 CSV／XLSX 的相對順序。
`/api/query` 的 `filter_columns` 依此順序列出主表格預設可見且提供欄下篩選的欄位。使用者可在「選項」顯示其他結果欄位。
匯出使用完整的 `columns` 並保留原始欄位名稱及資料。

| 欄位 | 主表格標籤 | 顯示內容 |
|---|---|---|
| `policy_name` | Zentera Role | 政策名稱 |
| `to_raw` | 其他可訪問主機 | 同一政策的其餘目標。以 `server_key` 去重並排除本列目標；個別帳號權限須逐台查詢。 |
| `group_name` | Group Name | 群組或直接授權的使用者 |
| `ps_computer_name` | VM Hostname | 掃描主機或申請 VM。掃描無對應時顯示本列政策的目標原名。 |
| `member_name` | User(s) | 成員或 SDP 受益人 |
| `name_list_raw` | Name List | 掃描提供的完整原始名單，畫面預覽長字串。 |
| `target_count` | 目標數 | 該政策的 `To` 以半形逗號切分後，去除前後空白及空項目的筆數。包含重複與未匹配目標。空清單為 0，SDP 申請列為 NULL。 |
| `record_source` | 資料來源 | 政策／掃描快照，或尚未開通的 SDP 申請。 |

## 2.7 API

`app.py`，全部回傳 JSON（除靜態檔與匯出）。

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/`, `/app.js`, `/style.css` | 靜態 UI（限 `web/` 內，有路徑穿越檢查） |
| GET | `/api/health` | `{ok, db}` |
| GET | `/api/datasets` | `{datasets:[...]}` |
| GET | `/api/summary` | 各項計數與狀態分佈 |
| GET | `/api/query` | 主聚合查詢（見 2.8） |
| GET | `/api/query/values` | 主表格指定欄位的所有候選值 |
| GET | `/api/server` | `{key, entries[], grants[], members[]}` |
| GET | `/api/member` | `{key, servers[], server_count, rows[]}` |
| GET | `/api/reports/orphans` | 孤兒目標，依出現次數排序 |
| GET | `/api/reports/no_target` | To 為空的 policy |
| GET | `/api/reports/multi_server_members` | 出現在多台機器的成員 |
| POST | `/api/sql` | 唯讀 SQL（見 2.11） |
| GET | `/api/export.csv` / `/api/export.xlsx` | 匯出（不吃分頁） |

`dataset` 參數接受 dataset **名稱**或數字 id；省略時取第一筆。
名稱查不到回 404。

`/api/query` 回應形狀：

    { total, page, page_size, page_count, rows[], columns[], dataset{},
      filter_columns[], sortable_columns[], policy_hosts{} }

`policy_hosts` 以本頁的 `policy_id` 為鍵，值為依政策目標原始順序排列的
`[{key, hostname}]`。每個主機保留第一次出現的拼法。呼叫端可排除本列的
`target_server_key`，取得該列的其他目標。

## 2.8 查詢語意

`/api/query` 參數：

| 參數 | 說明 |
|---|---|
| `ps` / `group` / `member` | VM Hostname、Group Name、User(s) 的搜尋值 |
| `ps_mode` / `group_mode` / `member_mode` | `like`（預設）/ `exact` / `multi` |
| `q` | 舊 API 的自由文字參數，OR 涵蓋上述三欄。SDP 亦搜尋工單號。 |
| `source` | `snapshot`（API 預設）、`all` 或 `sdp` |
| `object_class` `principal_source` `access_policy_type` | 精確篩選 |
| `policy_match_status` `target_match_status` | Policy 狀態與單一目標狀態篩選 |
| `include_it_admin` | 設為 `1` 時納入 `DDP-IT-ADMIN` 和名稱以 `TRA` 開頭的 Zentera Role |
| `filters` | URL 編碼的 JSON 物件，例如 `{"group_name":{"include":["MyGroup"]},"record_source":{"exclude":["sdp_request"]}}` |
| `page` (1) / `page_size` (50, 上限 2000) | 分頁 |
| `sort` / `dir` | 依 `SORTABLE` 允許的欄位排序 |

語意規則：

- **同框多值 = OR**：以半形逗號、全形逗號或換行分隔，去重後 `IN (...) COLLATE NOCASE`。
- **跨框 = AND**。
- `filters` 的欄名可用 `filter_columns`、`policy_match_status` 和 `target_match_status`，每欄指定 `include` 或 `exclude`。
  同欄選項是 OR，跨欄與查詢表單條件是 AND。值可以是字串或 `null`，其中
  `target_count` 使用整數或 `null`。值採精確比對。空的 `include` 排除所有列，空的 `exclude` 保留所有列。
- `to_raw` 欄下使用其他目標的正規化主機鍵作為候選值。只要有任一其他目標符合勾選範圍，該列就會保留。
  `null` 對應沒有其他目標的結果列。匯出的 `to_raw` 仍是完整的政策目標原文。
- `/api/query/values?column=<欄名>` 接受相同查詢條件，回傳 `{column, values[]}`。
  候選值涵蓋所有分頁。查候選值時會省略該欄在 `filters` 中的條件，方便重新勾選。
- `source=all` 或 `source=sdp` 的查詢、候選值、摘要與匯出均要求本機同源及 `X-SDP-Request: 1`。
- GUI 首次載入與「重設」預設為 `PrincipalSource=ActiveDirectory`、
  `Access Policy Type=Remote Desktop Access`、`policy_match_status=mixed`、
  `target_match_status=matched_exact`。可手動改為「全部」。API 預設排除 `DDP-IT-ADMIN` 和名稱以 `TRA` 開頭的 Zentera Role，名稱比對不分大小寫，其餘篩選依傳入參數。
- 無論是否指定 PSComputerName，`policy_match_status=matched` 只涵蓋整體為 `matched` 的政策，
  `mixed` 涵蓋整體為 `matched` 或 `mixed` 的政策，`orphan` 和 `empty` 採精確比對。
  `target_match_status` 是獨立的精確條件，輸出保留整條政策的原狀態。
- sync SDP 的主機、群組及參考帳號反查沿用啟動時的政策主機掃描覆蓋，固定排除 `DDP-IT-ADMIN` 和名稱以 `TRA` 開頭的 Zentera Role。單一目標仍要求 `target_match_status=matched_exact`。
- `like` 用 `LIKE ? ESCAPE '\\'`，`%` 與 `_` 會被跳脫。
- `exact` 與 `multi` 皆不分大小寫。
- `ps` 搜尋、VM Hostname 排序與欄下篩選都使用表格顯示的名稱。掃描缺少對應主機時，使用該列政策目標的原始名稱。
- `member` 比對的是**展開後的成員**（`v_access_grant.member_name`），
  不是原始逗號字串——這保證精確比對不會有子字串誤命中。
- `sortable_columns` 列出主表格中可排序的欄位。API 接受 `SORTABLE` 界定的欄位，無效欄名會退回 `policy_name`。
- 排序值為 NULL 時排在最後。
- 預設排序 = `policy_name ASC`，配合第 1 欄。

## 2.9 報表

| 報表 | 定義 |
|---|---|
| 孤兒目標 | `policy_target.match_status='orphan'`，依 `server_key` 分組，附出現次數與涉及 policy 數 |
| 無目標 Policy | 沒有任何 `policy_target` 的 policy |
| 跨多台成員 | 出現在 >1 台 `server_key` 的成員，附機器清單（上限 500 列） |

## 2.10 匯出

| 格式 | 實作 | 備註 |
|---|---|---|
| CSV | 標準庫 `csv` | `utf-8-sig`（Excel 開中文不亂碼）、CRLF、**不吃分頁**（上限 200000 列） |
| XLSX | `openpyxl` | 單一工作表 `access_grant`，欄寬依欄名調整 |

兩者欄位順序都等於 `GRANT_COLUMNS`。

## 2.11 唯讀保證

四層，全部在 `db/queries.py`：

1. 連線用 URI `file:<path>?mode=ro`。
2. `PRAGMA query_only = ON`。
3. SQL console 只允許**單一語句**（含 `;` 直接拒絕）、開頭必須是
   `SELECT` / `WITH` / `EXPLAIN` / `PRAGMA`。
4. `sqlite3` authorizer 只放行 `SELECT` / `READ` / `FUNCTION` / `RECURSIVE`。

回傳上限 `MAX_SQL_ROWS = 5000`（預設 500）。實測 `DELETE` 與多語句都被擋下。

## 2.12 啟動與 CLI

**app.py**

    python app.py [--db PATH] [--host 127.0.0.1] [--port 8787] [--open]

啟動前會先確認 DB 存在且 schema 可用（缺 `dataset` 表就 exit 2），
並印出 dataset 清單。`--host 0.0.0.0` 時提示已對外開放。

**build_db.py**

    python db/build_db.py --db PATH import --dataset NAME --csv PATH --xlsx PATH
                                                   [--sheet NAME] [--note TEXT]
    python db/build_db.py --db PATH list

`--sheet` 省略時自動挑第一個含 `PSComputerName` 欄的工作表（因此
`group` / `member` 會被自動跳過）。

---

# 3. 實現

## 3.1 檔案結構

    ddp_explorer/
      app.py                HTTP server + API（標準庫 http.server，ThreadingHTTPServer）
      verify.py             45 項完整性檢查 + 基準數字斷言
      make_fake_data.py     產生自洽的 20 筆假資料（seed 20261005）
      run_gui.cmd           啟動 GUI
      import_data.cmd       重建 DB 並自動驗證
      ddp.sqlite            產出的資料庫
      db/
        schema.sql          6 表 + 12 索引 + 5 view
        build_db.py         匯入器（標準庫 csv + openpyxl）
        queries.py          查詢層、報表、唯讀 SQL console
      web/
        index.html          單頁 + 6 分頁
        app.js              原生 JS，無框架、無 CDN
        style.css

## 3.2 匯入流程

單一 transaction，分兩趟（順序有意義）：

1. **建 schema**（`executescript(schema.sql)`，全部 `IF NOT EXISTS`）。
2. **刪除同名 dataset**（子表靠 `ON DELETE CASCADE` 連帶清掉）。
3. **插入 dataset 列**。
4. **第一趟：讀 XLSX 建伺服器與成員。** 必須先建立 `server_key` 集合，
   政策端才知道誰是孤兒。同時：
   - 記下 `ps_computer_name` 的**字面集合**（用來區分 exact 與 normalized）
   - 記下 `server_key → rdp_entry 列數`（填 `matched_rdp_count`）
   - 展開 Name List → `member`（`INSERT` 一次，後續查表取 id）與 `rdp_member`
5. **第二趟：讀 CSV 建 policy 與 target。** 每個 token 先正規化、判狀態，全部算完
   才寫 `policy`（因為 `policy.match_status` 要等所有 target 判完），再寫 `policy_target`。
6. **commit**，印出統計。

`cell()` 負責把 openpyxl 的 `None` / `float` / `bool` 正規化成乾淨字串
（`1.0 → "1"`）。

## 3.3 技術選擇

| 選擇 | 理由 |
|---|---|
| Python 標準庫 `http.server` | 環境無 Flask/FastAPI 且安裝需連網；ThreadingHTTPServer 足夠應付本機單人使用 |
| 標準庫 `sqlite3` | 內建；`mode=ro` 與 authorizer 讓唯讀保證變成可強制，而非約定 |
| 標準庫 `csv`（非 pandas） | 見地雷：pandas 的 `na_values` 會把字面 `"N/A"` 變成 NaN |
| `openpyxl` 讀 XLSX | 逐列串流（`read_only=True`），且能自動挑有 `PSComputerName` 的工作表 |
| 原生 JS、無框架 | 離線；UI 只有表格與表單，框架的邊際價值低於其上下文成本 |
| dataset 名稱解析而非寫死 id | replace 會換 id，名稱才穩定 |

## 3.4 驗證

`python ddp_explorer/verify.py --db ddp_explorer/ddp.sqlite` → 目前 **45 checks, 0 failed**。

13 項全域（6 表存在、5 view 存在、`foreign_key_check` 無違規、至少一個 dataset）
+ 每個 dataset 16 項：

| 檢查 | 內容 |
|---|---|
| 基準數字 ×5 | policies / rdp_entries / servers / orphan_targets / empty_target_policies |
| `policy.target_count` | 等於實際 `policy_target` 列數 |
| 非孤兒 target 可解析 | 一定對得上 ≥1 台掃描到的機器 |
| 孤兒 target 不可解析 | 一定對不上任何機器（反向驗證） |
| `server_key` 一致性 ×2 | `policy_target.server_raw` 與 `rdp_entry.ps_computer_name` 正規化後都等於存的 key |
| `member_count` | 等於 `rdp_member` 實際列數 |
| `member_key` | 等於 Python 的 `member_name.upper()` |
| Name List 展開 | 與原始逗號清單一致（去重後） |
| **view 列數獨立重算** | `v_access_grant` 列數 == 用 base table 重算的 fan-out |
| `v_server_access` 覆蓋 | 涵蓋每一個 `rdp_entry` |
| join 可達性 | 每個 fully-matched policy 都能 join 出非 NULL 的 PSComputerName |

---

# 4. 注意事項

## 4.1 資料品質的既定事實（real_20260820）

| 項目 | 數量 |
|---|---|
| policy | 814 |
| To token（policy_target） | 2292 |
| ├ `matched_exact` | 1865 |
| ├ `matched_normalized` | **0** |
| └ `orphan` | **427**（209 個相異名稱） |
| To 為空的 policy | 355 |
| policy 狀態分佈 | matched 304 / mixed 27 / orphan 128 / empty 355 |
| rdp_entry | 2037 |
| 相異伺服器 | 723 |
| 相異成員 | 5607 |
| rdp_member 連結 | 10316 |
| `v_access_grant` 列數 | 28275 |
| Access Policy Type | Remote Desktop Access 810 / Overlay Network Access 4 |
| ObjectClass | Group 1072 / User 965 |
| PrincipalSource | ActiveDirectory 1818 / Local 218 / 空白 1 |
| Name List 為空的 rdp_entry | 16（皆為 Group，`member_count=0`） |

對照組 **fake_20**：20 policy / 33 target / 全部 `matched_exact` / 0 孤兒 /
20 rdp_entry / 20 台 / 56 成員 / 113 連結 / 156 列。

### 兩個必須講清楚的結論

**(1) 427 筆孤兒是這份資料最重要的產出。**
2292 個 To token 有 427 個（18.6%）指向掃描結果中不存在的機器，散在 209 個相異名稱上。
這些政策是 Enabled 狀態但實際指不到機器。GUI「報表 → 孤兒目標」可直接列出。

**(2) 正規化在這份資料上完全沒有作用。**
`twtaoubiassm01.deltaos.corp` 正規化後是 `TWTAOUBIASSM01`，但掃描結果裡本來就
沒有這台機器——它是孤兒，不是命名不一致。政策端（932 個相異名稱）與掃描端（723 台）
是兩個幾乎不相交的集合，因此 `matched_normalized` 觸發 **0** 次。
邏輯保留（成本為零，未來掃描清單變動時會用到），但不要誤以為它修好了什麼，
也不要因為看到 0 就刪掉它。

## 4.2 開發地雷

- **不要用 pandas 讀來源檔。** pandas 預設把 `"N/A"` 當成 NA 值，會讓
  `From Geo` / `To Geo` 看起來全空，實際上 814 列**全部**是字面 `"N/A"`。
  匯入器刻意用標準庫 `csv`。驗證資料時也要用原始 parser 複驗，不要相信 pandas 的
  預設 NA 處理。
- **`dataset_id` 每次重新匯入都會變。** replace 會配新 id（實測從 1/2 → 3/4）。
  SQL console 的範例語句由前端依當前 dataset 動態產生；手寫查詢請用名稱解析，
  不要寫死 id。
- **`to_raw` 的量級。** 單一 policy `DDP-IT-ADMIN` 帶 926 個目標，該欄約 10 KB。
  任何把查詢結果直接傾倒到畫面的地方都要考慮截斷。
- **`policy_name` 含真實的 tab 與空白**（例如 `AP_` + tab + `TWTAOJKIAAM01`），
  畫面上會看到較寬的間隙。原始資料如此，未清洗。
- **`Group Name` 身兼兩職**：可能是 AD 群組，也可能是直接被授權的使用者。
  判斷要看 `ObjectClass`。
- **假資料必須自洽。** `Fake_*.csv` 的每個 To token 都要能在 `Fake_*.xlsx` 的
  `PSComputerName` 裡找到。這條關係在第一版假資料裡是**壞的**（36 個 target 有 35 個
  孤兒，因為 To 抽自真實的 723 台清單、但假 XLSX 放的是另外 20 台）。
  現在由 `make_fake_data.py` 從同一組伺服器推導兩份檔案，並在寫檔前斷言；
  改假資料請改那支腳本，不要手改輸出檔。
- **這台沒有 `py` 啟動器**，一律用 `python`（Python 3.13.15）。

## 4.3 限制

- **唯讀**。GUI 不能改資料；要改就重新匯入。
- **無驗證機制**。預設綁 `127.0.0.1`；`--host 0.0.0.0` 等於對內網公開。
- `member` 只有帳號字串，**沒有**「這個人屬於哪些群組」以外的來源資訊；
  同名帳號跨來源被視為同一人。
- XLSX 的 `group` / `member` 輔助表未匯入。
- 沒有多語系、沒有深層連結（無法分享一個帶查詢條件的 URL）。

## 4.4 已知的下一步

- **追 427 筆孤兒。** 209 個名稱裡有些看起來是舊機名或已退役主機；比對 CMDB 或
  `server.txt` 的歷史版本是最有價值的方向。這需要外部資料，目前刻意不做猜測。
- 若真有需求，再把 `group` / `member` 兩張輔助表匯入成
  `ad_group` / `ad_group_member`，做巢狀群組的獨立驗證。
- 把查詢條件寫進 URL query string，讓結果可分享。
