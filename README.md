# VMGS

在 Ubuntu 上以 Docker 執行，HTTP 服務使用 Hono v5 與 Bun。VMGS Explorer 採集 zCenter Policy 與 Windows RDP 成員快照，提供帳號分頁授權搜尋、VM 與使用者反查、報表、CSV／XLSX 匯出及選用的唯讀 SQL。Windows 版的 SDP 同步和文件匯入與現行採集流程的差異，見[規格對照與實作狀態](docs/implementation-status.md)。

## 專案結構

| 目錄 | 用途 |
| --- | --- |
| `src/` | Hono v5／Bun REST API、採集、登入及授權查詢 |
| `web/` | 原生 HTML、CSS、JavaScript 前端 |
| `db/` | PostgreSQL schema migration |
| `test/` | TypeScript 回歸測試 |
| `scripts/` | 離線打包與部署 |
| `docs/` | 功能規格、架構與部署說明 |
| `ref/` | 舊採集流程參考程式 |

本專案的 GitLab checkout 為獨立 Git repository。沿用 Compose 專案名稱 `ddp-explorer`、映像名稱、PostgreSQL schema `ddp` 及原有 volume，以便既有部署升級。

只能連到內網的主機可使用 [離線部署套件](docs/offline-deployment.md)。

## 在 Ubuntu 啟動查詢模式

在本目錄執行下列命令。首次部署時從 `.env.example` 建立 `.env`，填入 `POSTGRES_PASSWORD`，並視需要調整 `POSTGRES_USER` 和 `POSTGRES_DB`。官方 PostgreSQL 映像會在空白 volume 自動建立使用者和資料庫。升級時沿用既有 `.env` 的三個值和 PostgreSQL volume。已有資料的 volume 以原有帳號和資料庫為準。

```sh
cp .env.example .env
DDP_COLLECTION_ENABLED=false docker compose up --build -d --remove-orphans
```

瀏覽器開啟 `http://127.0.0.1:8787`。基本設定會啟動可查詢的網頁與 PostgreSQL 16。外部採集停用，剛建立的資料庫會顯示空清單。Compose 使用獨立的 `ddp-explorer` 專案、資料庫和 volume。沿用 VMGS 的 `postgres:16`、資料目錄與健康檢查做法。

## 本機人員與 SDP 管理

本機直接連線可編輯已存在的帳號狀態與 SDP 申請，並切換快照／申請資料來源。新資料庫的 SDP 清單為空，依確認範圍提供既有資料的管理功能。

開發時可在 PostgreSQL 可連線的本機環境，使用既有 `.env` 注入資料庫設定並啟動 Bun 程序，讓本機管理 API 維持 loopback 限制。

```sh
DDP_COLLECTION_ENABLED=false HOST=127.0.0.1 bun --no-env-file --env-file=.env src/main.ts
```

透過 Docker bridge 或遠端反向代理連入時，敏感操作仍由服務端的本機檢查控制，詳細權限範圍見 [API 與權限](docs/implementation-status.md#api-與權限)。

## 採集模式

採集預設啟用。正常部署時依下列步驟掛載 zCenter API 金鑰並設定 AD 連線。

1. 用 `credentials.example.json` 作為格式範例，在專案根目錄建立 `credentials.json`。所有 zCenter API 都讀取這一份檔案。
2. 建立 `secrets` 目錄，供選用的 zCenter CA 憑證唯讀掛載。讓容器預設使用者 UID 1000 能讀取所掛載的檔案，並限制其他帳號的存取。
3. 在 `.env` 填入 `AD_NETBIOS_DOMAIN`、`DC_IP`、`DNS_SUFFIX`，並以 `DDP_SYSTEM_ADMIN` 指定首位管理員的 AD 短帳號。容器須能解析 zCenter 和 VM 主機名，並可連線至網域控制站及 VM 的 TCP 445。需要指定 VM 解析用 DNS 伺服器時，在 `DDP_DNS_SERVERS` 填入以逗號分隔的位址。
4. 在線狀態的欄位待現場確認。預設採集 zCenter 回傳的可辨識 VM，並在快照中標示「尚未篩選在線狀態」。確認後可用 `ZENTERA_ONLINE_FIELD`、`ZENTERA_ONLINE_VALUE`、`ZENTERA_OFFLINE_VALUE` 啟用在線篩選。詳見 [待辦事項](docs/todo.md)。
5. 如果 zCenter 使用內部 CA，將 PEM 檔放在 `secrets` 內，並把 `DDP_ZCENTER_CA_BUNDLE` 設為容器路徑，例如 `/run/secrets/zcenter-ca.pem`。預設驗證 TLS。與舊版互通時可明確設定 `DDP_ZCENTER_INSECURE_TLS=true`。
6. 在 `.env` 設定瀏覽器實際使用的 `DDP_PUBLIC_ORIGIN`，例如 `https://192.0.2.10:8787`。將瀏覽器信任的完整憑證鏈和私鑰分別放在 `tls/fullchain.pem`、`tls/privkey.pem`。使用 IP 時，憑證的 SAN 必須包含該 IP。限制私鑰檔案的讀取權限。
7. 套用採集設定。需使用支援 `!reset` 的 Docker Compose。離線套件已附相容版本。

```sh
docker compose -f docker-compose.yml -f compose.collect.yml up --build -d
```

採集模式預設啟動 Nginx，將宿主機的 `DDP_PORT`（預設 `8787`）轉送至 Docker 網路內的 Explorer。`DDP_PROXY_BIND_ADDRESS` 預設為 `0.0.0.0`，可改填宿主機的特定內網 IP。請讓用戶端可連線至該 IP 和 TCP 埠，然後用 `DDP_PUBLIC_ORIGIN` 開啟網頁，輸入設定網域的 AD 短帳號。

### AD 登入與權限

首次部署或升級時，請在 `.env` 指定 `DDP_SYSTEM_ADMIN`，例如 `DDP_SYSTEM_ADMIN=ops.owner`，再重建服務容器。該帳號仍須通過 AD 驗證。新部署未設定時，所有帳號預設為 users，首次登入不會自動取得管理權。

| 角色 | 快照查詢、反查、報表、查看採集狀態 | 匯出、人員、VM 幹部、帳號狀態、SDP、採集、排程、唯讀 SQL | 使用者與權限 |
| --- | --- | --- | --- |
| System admin | 可 | 可 | 可 |
| administrator | 可 | 可 | 無 |
| users | 可 | 無 | 無 |

System admin 在「使用者與權限」選取或輸入 AD 短帳號，選擇角色後確認儲存。將帳號改回 users 即收回管理權。變更會解除該帳號在本服務的登入及排程授權。部署指定帳號只能由部署設定變更，不能從介面調整自己。

兩種管理員仍須符合既有部署設定。SDP、完整人員補全及匯出中的姓名與 BU 限本機，遠端管理員可匯出快照，受限欄位留空。詳見[登入與授權契約](docs/collection-login.md)。無 AD 的純查詢模式不提供角色管理，請維持本機部署。

在 `.env` 設定非空白的 `DDP_OPERATOR_TOKEN` 並重新建立服務容器後，已登入的 System admin 與 administrator 可在「採集狀態」直接按「立即採集快照」或授權此登入供排程使用。手動採集成功或部分成功時，頁面會切換至本次快照。失敗會保留原快照。

「採集狀態」會顯示手動或排程採集的目前階段、已處理數量與耗時。重新整理可接回狀態。若顯示「暫時無法取得採集進度」，頁面會自動重試。若某個階段長時間未回報新進度，可查看 `explorer` 容器日誌中的「快照採集階段」，其中 `elapsedMs` 是各段耗時，計數包含已處理數量及遇到問題的數量。

排程以台北時間每天 07:30 和 12:30 執行，每個時段記錄一次結果。當時段內取得有效排程授權時會補跑本時段。工作階段最多保留 24 小時，登出、到期或服務重啟後需重新登入並授權排程。 [採集登入](docs/collection-login.md)

同時設定 `DDP_OPERATOR_TOKEN` 與 `DDP_SQL_PASSWORD` 可開啟唯讀 SQL。採集模式下，只有已登入的 System admin 與 administrator 可直接查詢，伺服器不會把權杖傳給瀏覽器。純查詢模式沒有 AD 工作階段，仍須手動輸入操作權杖。唯讀 SQL 使用專用 PostgreSQL 角色，接受 `SELECT` 或 `WITH`，UI 預設最多 200 列，可設定 1 至 5,000 列。未指定限制的既有 API 預設 500 列。設定 `DDP_USER_INFO_URL` 後，可在使用者反查顯示人員目錄中的姓名、Email 與部門資訊。

## 快照與搜尋

1. 以 zCenter VM 清單為採集範圍。啟用在線篩選時，只採集明確標示在線的 VM。
2. 透過 Windows RPC 讀取每台 VM 的 **Remote Desktop Users** 直接成員，以 SID 分辨群組與使用者。
3. 展開巢狀群組，保留 VM、直接群組和個別使用者的關聯。相同名稱的本機帳號按 VM 隔離。
4. 從 zCenter 取得 RDP Policy、端點 ACL、使用者與角色。搜尋結果中的使用者須同時符合該台 VM 的 Windows RDP 關聯及該 Policy 的 zCenter 角色。

採集失敗會保留先前可查詢的快照。部分完成的快照會在頁面上標示，VM 詳情會顯示成員採集問題。Policy 目標、Windows 成員、兩邊皆吻合的授權列，在伺服器頁面各有對應表格。

欄位內的多值以逗號分隔，跨欄位條件須同時符合。點選欄名可排序。表格可用滑鼠拖曳或 Shift 搭配方向鍵選取，並透過 Ctrl／Cmd+C 複製。匯出使用相同的快照、查詢條件與排序，最多 200,000 筆。

## VM 盤點與職系人數上限

在「伺服器」選擇「VM 盤點」。清單依使用率排序，可輸入主機名稱、職系或勾選「只看超載」。點選主機名稱可查閱單機授權證據。掃描不完整時，已確認的人數可能偏低。

選擇「比對」查看共用帳號關聯圖。線越粗，兩台 VM 的帳號重疊率越高。長條的刻度是上限，紅段是超出的人數。例如 13 人使用上限 10 人的 VM，使用率為 130%，超載 3 人。關聯圖顯示重疊率最高的 8 台，完整結果列在下方。[查看離線排版預覽](docs/vm-inventory-preview.html)。

只有已登入的 System admin 能在「職系人數上限」設定每台 VM 的上限。輸入職系代碼或選擇「編輯」，填入正整數後選擇「儲存上限」。選擇「恢復預設」可取消自訂值。設定套用到所有快照，預設為 **10 人**。滿額及超載只提示，不變更授權。

## 打包離線映像

在有外網、Docker Engine 及 Compose v2 的 Linux 建置主機執行 `./scripts/package-offline.sh`。腳本從 `package.json` 取得版本並輸出至 `dist/`。可傳入版本標籤，或用 `DDP_PACKAGE_DIR` 指定輸出目錄。離線套件的 `deploy.sh` 會自動配置 LAN IP 憑證、載入映像並啟動採集。 [部署步驟](docs/offline-deployment.md)

## 對外唯讀 API

Hono v5 提供九個機器查詢端點，採獨立服務帳號、資料集 allowlist 與唯讀 PostgreSQL 角色。設定方式、契約及驗收範圍見 [對外 API v1](docs/external-api-v1.md)。

## 開發驗證

使用 Bun 1.4.5、Node.js 24（pnpm 工具）及 pnpm 12。

```sh
pnpm install --frozen-lockfile
pnpm build:web
pnpm check
pnpm test
```

要執行 PostgreSQL 整合測試，請指定隔離的測試資料庫和有建表、建角色權限的測試帳號，再執行下列命令。測試會建立測試快照與 `ddp_sql_reader` 角色。

```sh
DDP_TEST_POSTGRES=1 pnpm test
```

本機連線沿用 `DB_HOST`、`DB_PORT`、`POSTGRES_DB`、`POSTGRES_USER`、`POSTGRES_PASSWORD`。資料模型與失敗處理見 [資料模型](docs/architecture.md)。
