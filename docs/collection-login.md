# DDP Explorer 採集登入

## 開發檢查點

本功能讓 DDP Explorer 用登入時驗證的 AD 帳號與密碼建立 Windows RPC 連線。此文件濃縮開發前盤點，供接手者直接定位程式與驗收條件。

| 必讀入口 | 現有責任 |
| --- | --- |
| `src/main.ts`、`src/schedule.ts` | 手動與每日台北時間 07:30、12:30 採集共用執行入口 |
| `src/http.ts`、`src/session.ts`、`web/index.html`、`web/app.js` | 登入與排程授權、快照查詢、採集按鈕與工作 ID 輪詢 |
| `src/rpc.ts` | 用 Samba `rpcclient` 查詢網域 SID 與 Windows RDP 群組。原流程讀取密碼檔並建立臨時認證檔 |
| `src/zentera.ts`、`src/db.ts`、`src/snapshot.ts` | zCenter API 金鑰、PostgreSQL 認證及快照交易各有獨立責任 |
| `compose.collect.yml`、`.env.example`、`README.md`、`docs/offline-deployment.md` | 內網掛載與部署契約。打包腳本會複製範例設定 |
| `test/collection.test.ts`、`test/database.test.ts` | RPC 假資料、快照正確性、HTTP 操作權限與手動採集關聯 |

## 實作契約

- 啟用採集時，網頁先向配置的 AD 網域控制站驗證登入。只接受該網域的短帳號，密碼原樣交給 Samba。採集模式的資料 API 都要求有效工作階段。純查詢模式維持無 AD 依賴。
- 工作階段使用伺服器記憶體與隨機 cookie ID。有效期為 24 小時。登出、到期、程序重啟會解除授權與排程資格。前端只持有 opaque cookie，密碼不進資料庫、瀏覽器儲存、URL、日誌、環境變數或磁碟。
- Windows RPC 以 Samba 的 `PASSWD_FD` 從子程序管道接收密碼。採用鏡像內 Samba 4.17 可安全讀取的 127 UTF-8 bytes 上限。移除 `AD_USERNAME`、`AD_PASSWORD_FILE`、密碼檔與臨時認證檔這條路徑。既有的 DNS、DC、網域配置用來定位認證服務。
- 手動採集使用觸發操作的登入帳密。設定非空白的 `DDP_OPERATOR_TOKEN` 後，只有 System admin 與 administrator 的有效 AD 工作階段可同源呼叫手動採集、排程與已啟用的唯讀 SQL，無須傳送權杖。若明確提供 Authorization 標頭，仍會驗證 Bearer 權杖。純查詢模式的唯讀 SQL 必須提供有效權杖。操作員可明確指派自己的工作階段給排程。有效排程工作階段只有一個，其他登入者不能取代它。無有效工作階段時等候授權，已開始的採集可以完成。
- 遠端登入需 HTTPS。採集 Compose 預設啟動 Nginx，透過 Docker 網路轉送至 Explorer。離線套件的 `deploy.sh` 可依宿主機 LAN IPv4 產生或沿用憑證，用戶端首次匯入 CA 公開憑證。`DDP_PUBLIC_ORIGIN` 必須與瀏覽器使用的 HTTPS 來源一致，包含非標準埠。純查詢 Compose 預設綁定 loopback，使用 HTTP。
- zCenter 的 `credentials.json` 是 API 金鑰，資料庫密碼屬於服務連線。VMGS Java 登入、LDAP、Local Admin、Flyway 與快照資料表不屬於本功能。

## 開發順序與驗收

1. 先完成本文與根目錄 `AGENTS.md` 的入口，後續開發從本文的短脈絡接續。
2. 前端只接登入、登出、排程授權及既有採集 API。後端負責登入驗證、工作階段、授權、RPC 傳遞及排程身分，兩側依下方 HTTP 契約同步。
3. 驗證匿名存取、錯誤登入、操作權杖、工作階段隔離、失效後排程暫停，以及手動採集仍產生正確 PostgreSQL 快照。比對 Compose、打包素材與文件中的舊密碼檔引用。真實 AD、Windows RPC 與反向代理需 OA／RD 核對。

### 應用程式角色

採集模式以已驗證的 AD 短帳號與部署網域查詢角色。部署設定 `DDP_SYSTEM_ADMIN` 優先，其他指派存於 `ddp.app_access_roles`。帳號不分大小寫。一般權限為 `users`，管理權限為 `administrator` 與 `system_admin`。這些指派不改 AD 群組、VM 幹部、Windows 本機群組或獨立的機器 API v1。

- users 可查看快照、反查、報表及採集狀態。後端拒絕匯出、SQL、SDP、目錄詳情及管理請求，查詢不含請假日期。操作權杖及本機連線皆不會提升權限。
- 兩種管理員可管理 VM 幹部與帳號狀態，也可使用已啟用的採集、排程、SQL 與匯出。SDP 和完整的人員補全仍需本機請求。CSV／XLSX 共同套用本機限制，遠端不查 zCenter 姓名與人員目錄，姓名及 BU 留空。每次匯出補全限時 20 秒，逾時後保留已知資料。
- 只有 System admin 可查詢或更改權限。帳號建議來自最近一次成功或部分成功的快照，依同網域、登入格式、帳號前綴篩選，最多 30 筆。建議清單和手動輸入均無法證明 AD 帳號仍有效。指派前須核對帳號，登入時仍由 AD 驗證。
- 部署指定帳號與當前操作帳號不得由介面變更。指派變更會解除目標帳號在當前程序的工作階段及排程。服務會在受保護的請求和排程執行前重新檢查權限。已開始的採集可以完成。

### HTTP 契約

| API | 行為 |
| --- | --- |
| `GET /api/session` | 回傳 `{ required, username, role, scheduleOwner, ownsSchedule }`。未登入或無排程所有人時相關欄位為 `null` |
| `GET /api/access` | System admin 專用。回傳登入網域、部署管理員與已獲管理權的帳號 |
| `GET /api/access/candidates?prefix=` | System admin 專用。依短帳號前綴提供同網域候選 |
| `POST /api/access` | System admin 專用。同源送出 `{ username, role }`，設定為 users 即撤回指派 |
| `POST /api/session/login` | JSON `{ username, password }`。驗證成功後設定 HttpOnly cookie |
| `POST /api/session/logout` | 清除本工作階段與它的排程授權 |
| `POST /api/session/schedule` | 須設定操作權杖並以管理員 AD 工作階段同源呼叫。授權目前使用者的登入帳密供排程使用，或回報其他工作階段已占用 |
| `POST /api/snapshot/collect` | 須設定操作權杖並以管理員 AD 工作階段同源呼叫。沿用原有工作 ID，使用觸發者的登入帳密 |
| `GET /api/status` | 保留既有欄位，新增 `scheduleReady` 表示是否有可用的排程工作階段 |
| `GET /api/status?progress=1` | 回傳 `{ progress, now }`，採集模式沿用登入檢查。`progress` 為最近一次手動或排程採集的狀態、階段、時間與可用計數。程序尚無採集紀錄時為 `null` |

核對部署版的密碼讀取行為時，可直接查看 [Samba 4.17.12 讀取程式](https://github.com/samba-team/samba/blob/samba-4.17.12/auth/credentials/credentials.c#L1552-L1589) 與 [rpcclient 手冊](https://www.samba.org/samba/docs/current/man-html/rpcclient.1.html)。
