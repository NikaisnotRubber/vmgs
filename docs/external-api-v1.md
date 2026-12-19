# VMGS Explorer 對外 API v1

本版使用 Hono 5.0.3、Bun 1.4.5 及 PostgreSQL。九個端點的業務規則見 [遷移與對外 API 評估](hono-v5-bun-api-assessment.md)，機器可讀契約見 [OpenAPI 3.1](external-api-v1.openapi.json)。

## 啟用與授權

未配置服務帳號時，所有 v1 路徑都回應 401。現有瀏覽器、AD 登入、操作權杖及本機 SDP 操作使用原有權限。

1. 在核准的環境生成每個服務帳號的高熵隨機 Token，例如 `openssl rand -hex 32`，透過核准的管道提供給呼叫端。
2. 對完整 Token 計算 SHA-256。服務端設定只保存十六進位摘要，呼叫端每次使用 `Authorization: Bearer <token>`。
3. 以環境變數 `DDP_INTEGRATION_ACCOUNTS` 注入 JSON 陣列，包含帳號 ID、摘要、範圍、固定資料集名稱、到期時間及選填撤銷狀態。例如以下虛構設定的摘要需換成實際摘要。

```json
[
  {
    "id": "sdp-sync",
    "token_sha256": "0000000000000000000000000000000000000000000000000000000000000000",
    "scopes": ["snapshot:read", "directory:read", "sdp:read"],
    "datasets": ["snapshot-42"],
    "expires_at": "2027-01-01T00:00:00Z",
    "revoked": false
  }
]
```

4. 注入專用密碼 `DDP_INTEGRATION_DB_PASSWORD`。Migration 自動建立 `ddp_integration_reader` 並授予固定查詢所需的 SELECT 權限。資料庫所有者需具備建角色權限。
5. 本機直連時預設只允許 loopback。經 Docker bridge 或 HTTPS 代理查詢時，需由部署管理者核准入口及網路範圍並設定 `DDP_INTEGRATION_ALLOW_REMOTE=true`。採集模式沿用 HTTPS Nginx。此設定須在核准的 HTTPS 入口下使用，Explorer HTTP 埠必須保持 loopback 或私有代理網路，避免直接對外發布 HTTP。
6. 設定更新、撤銷及輪替透過環境注入後重啟服務生效；到期時間每次請求即時核對。服務帳號的資料集 allowlist 必須明確列出已核准的快照名稱。

## 查詢

| 方法 | 路徑（相對於 /api/v1） | Scope |
| --- | --- | --- |
| GET | /health | 任一有效 scope |
| GET | /datasets | snapshot:read 或 sdp:read |
| POST | /directory/lookups | directory:read |
| POST | /datasets/{dataset}/grant-lookups | snapshot:read |
| POST | /datasets/{dataset}/relations/search | snapshot:read |
| POST | /datasets/{dataset}/rdp-memberships/search | snapshot:read |
| POST | /datasets/{dataset}/policy-targets/search | snapshot:read |
| POST | /datasets/{dataset}/snapshot-users/lookups | snapshot:read 與 people:read |
| POST | /datasets/{dataset}/sdp-requests/search | sdp:read |

先取得 `/datasets` 的 name 及 revision，再為每次 dataset POST 指定 `snapshot_revision`。Revision 過期回 409。舊快照在 migration 3 回填 UUID，並使用升級時的 AD 網域及 DNS 尾綴作為歷史正規化設定。新快照在發布交易保存實際設定。現行快照事實發布後保持唯讀，日後如新增修正流程應在同一交易更新 revision。

候選查詢保留 lookup ID、輸入值、分頁和五欄候選。member 模式要求 Windows 成員與 zCenter 帳號 Policy 的證據交集；host、group、supervisor 模式查可用於工單確認的掃描候選。SDP 申請查詢只讀取已確認的待開通配對。

目錄目前依既有上游的短帳號介面驗證。email 使用其帳號部分查找，並核對目錄回傳的完整 email。姓名唯一性目前無可靠上游契約，回應 unverified。上游未提供明確查無或多身分狀態時，依證據回 unverified 或 unavailable。中文姓名僅使用已保存的專用欄位。成功結果共享 300 秒快取。

## 運行、驗收與回復

v1 服務帳號每個最多四個並行請求，全程序目錄最多四個上游查詢。本文最多 2 MiB，回應最多 16 MiB，SDP 查詢最多 2,000 筆。快照查詢使用 PostgreSQL repeatable-read read-only 交易及 30 秒查詢期限；目錄批次期限 35 秒。服務端建立 X-Request-Id，並透過 trace_id 回應追蹤識別。

開發環境執行 `pnpm check` 及 `DDP_TEST_POSTGRES=1 pnpm test` 時，需指定獨立 PostgreSQL 測試資料庫。OA／RD 需核對正式 PostgreSQL 16、實際 AD／RPC、zCenter TLS、目錄十欄與 email 身分唯一性、候選五欄與原同步程式的對照、代理、Docker 離線映像及負載目標。

停用 v1 時清空服務帳號設定並重啟服務。Runtime 回復需排空採集並恢復相符舊映像，使用既有 PostgreSQL volume；額外 revision 欄位與舊程式相容。正式切換前建立受控備份。
