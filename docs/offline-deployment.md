# DDP Explorer 離線部署

離線套件適用於已有 Docker Engine 與 Docker CLI 的 Linux x86-64 主機。套件內含 Hono v5／Bun 版 DDP Explorer、PostgreSQL 16、Nginx 及可直接執行的 Docker Compose。

## 傳輸與解壓

1. 用 FTP 二進位模式傳輸 `ddp-explorer-<版本>-linux-amd64-offline.tar.gz` 與同名的 `.sha256`。在命令列 FTP 用戶端輸入 `binary` 再傳輸。
2. 在目的主機以一般帳號校驗，並解壓至自己可寫的新目錄。

```sh
VERSION=1.1.0
BUNDLE="ddp-explorer-$VERSION-linux-amd64-offline"
sha256sum -c "$BUNDLE.tar.gz.sha256"
tar --no-same-owner -xzf "$BUNDLE.tar.gz"
cd "$BUNDLE"
```

## 查詢模式

首次部署時以 `.env.example` 建立 `.env`，設定 `POSTGRES_PASSWORD`，並視需要調整 `POSTGRES_USER`、`POSTGRES_DB`。PostgreSQL 會依這三個值初始化空白 volume，自動建立帳號和資料庫。更新時沿用既有 PostgreSQL volume 與原本的三個值。已有資料的 volume 以原有帳號和資料庫為準。

```sh
docker load -i "images/ddp-explorer-$VERSION.tar"
docker load -i images/postgres-16.tar
DDP_COLLECTION_ENABLED=false ./tools/docker-compose up -d --pull never --no-build --remove-orphans --wait
./tools/docker-compose ps
```

網頁預設位於 `http://127.0.0.1:8787`。套件內的 Compose 可直接執行，只使用已載入的本機映像。

## 啟動內網採集

`deploy.sh` 會檢查設定、建立 LAN IP 憑證、載入本機映像、啟動採集和 HTTPS 代理，並驗證 HTTPS 的 `/api/health`。宿主機需有 Docker、OpenSSL 和 curl。

首次部署及升級都請在 `.env` 設定 `DDP_SYSTEM_ADMIN`，填入同網域的 AD 短帳號。新部署未指定時所有使用者僅有查閱權限。首次登入後可在「使用者與權限」指派其他管理員。[角色與限制](collection-login.md)

在套件根目錄放入實際的 zCenter `credentials.json`，並讓容器使用者 UID 1000 可讀取。連線至 zCenter 需要內部 CA 時，將憑證放入 `secrets`，並設定對應容器路徑。

用 `.env.example` 建立 `.env`，或直接以互動終端執行 `deploy.sh`：若缺少 `.env` 或尚未設定 `POSTGRES_DB`、`POSTGRES_USER`、`POSTGRES_PASSWORD`、`AD_NETBIOS_DOMAIN`、`DC_IP`（IPv4）、`DNS_SUFFIX`，腳本會於執行期間引導輸入（密碼隱藏輸入並二次確認）並安全寫回 `.env`；也可加上 `--init` 主動重新輸入初始化設定。若需改用其他 HTTPS 埠，在 `.env` 設定 `DDP_PORT`。讓容器可用內網 DNS 解析 zCenter 及 VM，並可連線內網 zCenter 與 Windows RPC。

在套件目錄執行下列其中一種方式，將範例 IP 換成宿主機的 LAN IPv4。腳本會在 `.env.deploy` 設定代理監聽 IP 和登入來源。請讓用戶端可連線至該 IP 及 TCP 埠（預設 `8787`）。

```sh
bash deploy.sh 192.0.2.10
```

若主機授權 `sudo docker`，使用下列方式。主機須已安裝可執行的 Docker Compose plugin。

```sh
bash deploy.sh 192.0.2.10 --sudo-docker
```

首次自動部署後，在每台 POC 用戶端依公司政策匯入 `.ddp-ca/ca.pem`，並核對腳本印出的 SHA-256 指紋，再以 AD 短帳號登入。`ca.key` 是部署主機的私鑰，應留在主機上。若已有可信的 IP 憑證，可先放入 `tls/fullchain.pem`、`tls/privkey.pem`。在 `.ddp-ca/` 存在時，腳本會沿用該 CA 管理伺服器憑證。

升級時，將既有 `.env`、`credentials.json`、`secrets/`、`tls/` 與 `.ddp-ca/` 安全搬到新套件目錄，再執行同一條部署指令。Compose 沿用現有 PostgreSQL volume。持續沿用 `.ddp-ca/` 可保留用戶端的信任。

如需手動查狀態或停止服務，使用相同的部署設定。例如以 `sudo docker` 部署時可執行下列指令，並將 `ps` 換成 `down` 來停止容器、保留資料庫 volume。

```sh
sudo docker compose --env-file .env --env-file .env.deploy \
  -f docker-compose.yml -f compose.collect.yml ps
```

採集時段為台北時間 07:30、12:30。確認在線狀態欄位後，可透過 `ZENTERA_ONLINE_FIELD`、`ZENTERA_ONLINE_VALUE` 與 `ZENTERA_OFFLINE_VALUE` 開啟在線篩選。

Nginx 透過 Docker 網路轉送至 Explorer，只有 Nginx 對宿主機發布埠。可從用戶端開啟腳本印出的登入網址，確認 HTTPS 與 AD 登入。

設定非空白的 `DDP_OPERATOR_TOKEN` 後，只有已登入的 System admin 與 administrator 能免輸入權杖使用已啟用的唯讀 SQL，也可從「採集狀態」執行手動採集，或授權目前登入供排程使用。登出、工作階段到期或服務重啟後，需重新登入並授權排程。

## 對外唯讀 API v1

預設未啟用。經核准的 HTTPS 代理入口可使用服務帳號 JSON 與獨立唯讀資料庫密碼啟用九個機器查詢端點。設定及查詢方式見 [對外 API v1](external-api-v1.md)，契約見 [OpenAPI](external-api-v1.openapi.json)。保留舊映像及 PostgreSQL 備份供切換回復使用。

<!-- end-offline-guide -->

範例一（以下姓名及信箱皆為虛構資料）
範例專案 A
Jira 權限申請
Example User 01 user01@example.com
Example User 02 user02@example.com
Example User 03 user03@example.com

範例二（以下姓名及信箱皆為虛構資料）
範例專案 B
Jira 權限申請
Example User 04 user04@example.com
Example User 05 user05@example.com
Example User 06 user06@example.com
