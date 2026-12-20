#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '部署失敗：%s\n' "$*" >&2; exit 1; }

is_ipv4() {
  local octet
  [[ $1 =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]] || return 1
  for octet in "${BASH_REMATCH[@]:1}"; do
    (( octet <= 255 )) || return 1
  done
}

is_pg_ident() {
  [[ $1 =~ ^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$ ]]
}

# 以安全單引號或雙引號格式將設定寫入 .env，避免密碼中的 $、/、&、\ 被誤展開。
format_env_value() {
  local value=$1
  if [[ $value != *"'"* ]]; then
    printf "'%s'" "$value"
  else
    local escaped=${value//\\/\\\\}
    escaped=${escaped//\"/\\\"}
    escaped=${escaped//\$/\$\$}
    printf '"%s"' "$escaped"
  fi
}

set_env_var() {
  local key=$1 value=$2 formatted
  formatted=$(format_env_value "$value")
  ENV_KEY="$key" ENV_LINE="${key}=${formatted}" awk '
    BEGIN { key = ENVIRON["ENV_KEY"]; line = ENVIRON["ENV_LINE"]; updated = 0 }
    index($0, key "=") == 1 {
      if (!updated) { print line; updated = 1 }
      next
    }
    { print }
    END { if (!updated) print line }
  ' .env > "$work/.env.next" || fail "無法更新 .env 的 $key。"
  mv -f -- "$work/.env.next" .env
}

prompt_value() {
  local label=$1 default_val=$2 validator=$3 error_msg=$4 input
  while true; do
    if [[ -n $default_val ]]; then
      printf '%s [%s]: ' "$label" "$default_val" >&2
    else
      printf '%s: ' "$label" >&2
    fi
    IFS= read -r input || fail '輸入已中斷。'
    input=${input:-$default_val}
    if "$validator" "$input"; then
      printf '%s' "$input"
      return 0
    fi
    printf '  %s\n' "$error_msg" >&2
  done
}

prompt_password() {
  local first second
  while true; do
    printf '請輸入 POSTGRES_PASSWORD（不顯示輸入內容）: ' >&2
    IFS= read -r -s first || fail '輸入已中斷。'
    printf '\n' >&2
    if [[ -z $first || $first == replace-with-a-unique-password ]]; then
      printf '  密碼不可為空或維持預設範例值。\n' >&2
      continue
    fi
    if [[ $first == *$'\r'* || $first == *$'\n'* ]]; then
      printf '  密碼不可包含換行字元。\n' >&2
      continue
    fi
    printf '請再次輸入 POSTGRES_PASSWORD 確認: ' >&2
    IFS= read -r -s second || fail '輸入已中斷。'
    printf '\n' >&2
    if [[ $first != "$second" ]]; then
      printf '  兩次輸入的密碼不一致，請重新輸入。\n' >&2
      continue
    fi
    printf '%s' "$first"
    return 0
  done
}

is_domain() { [[ $1 =~ ^[a-zA-Z0-9_.-]+$ ]]; }
is_dns_suffix() { [[ ${1,,} =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+\.?$ ]]; }

if [[ $# -lt 1 || $# -gt 3 ]]; then
  fail '用法：bash deploy.sh <宿主機 LAN IPv4> [--sudo-docker] [--init]'
fi
lan_ip=$1
shift
use_sudo=false
force_init=false
for arg in "$@"; do
  case "$arg" in
    --sudo-docker) use_sudo=true ;;
    --init) force_init=true ;;
    *) fail '用法：bash deploy.sh <宿主機 LAN IPv4> [--sudo-docker] [--init]' ;;
  esac
done

is_ipv4 "$lan_ip" && [[ $lan_ip != 0.* && $lan_ip != 127.* && ${lan_ip%%.*} -lt 224 ]] || fail '請指定宿主機的 LAN IPv4。'
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
[[ -s credentials.json && -r credentials.json ]] || fail '請放入可讀的 zCenter credentials.json。'
command -v openssl >/dev/null && command -v curl >/dev/null || fail '宿主機需要 openssl 與 curl。'

docker_cli=(docker)
compose_cli=(./tools/docker-compose)
if [[ $use_sudo == true ]]; then
  docker_cli=(sudo docker)
  compose_cli=(sudo docker compose)
fi
"${docker_cli[@]}" info --format '{{.ServerVersion}}' >/dev/null || fail '無法使用 Docker。若主機授權 sudo docker，請用 --sudo-docker。'
"${compose_cli[@]}" version >/dev/null || fail '無法使用 Compose。--sudo-docker 需要主機的 Docker Compose plugin 與執行授權。'

shopt -s nullglob
images=(images/ddp-explorer-*.tar images/postgres-16.tar images/nginx-1.30-alpine.tar)
[[ ${#images[@]} -eq 3 ]] || fail '套件中必須包含一份 Explorer 映像。'
for image in "${images[@]}"; do
  [[ -s $image && -r $image ]] || fail "無法讀取映像 $image。請用一般帳號重新解壓完整套件。"
done

work=$(mktemp -d .ddp-deploy.XXXXXXXX)
trap 'find "$work" -depth -delete' EXIT

if [[ ! -f .env ]]; then
  if [[ -f .env.example && -r .env.example && -t 0 ]]; then
    cp -- .env.example .env
    printf '找不到 .env，已從 .env.example 建立 .env 並進入初始化設定。\n'
  else
    fail '請在套件目錄由 .env.example 建立 .env，並填寫部署設定。'
  fi
fi
[[ -r .env ]] || fail '無法讀取 .env。'

compose=("${compose_cli[@]}" --env-file .env -f docker-compose.yml)
read_env_settings() {
  local settings name value
  settings=$("${compose[@]}" config --environment | awk -F= '$1 ~ /^(POSTGRES_DB|POSTGRES_USER|POSTGRES_PASSWORD|AD_NETBIOS_DOMAIN|DC_IP|DNS_SUFFIX|DDP_PORT)$/') || fail '無法讀取 Compose 的 .env 設定。'
  db_name= db_user= db_password= domain= dc= dns_suffix= port=8787
  while IFS='=' read -r name value; do
    case "$name" in
      POSTGRES_DB) db_name=$value ;;
      POSTGRES_USER) db_user=$value ;;
      POSTGRES_PASSWORD) db_password=$value ;;
      AD_NETBIOS_DOMAIN) domain=$value ;;
      DC_IP) dc=$value ;;
      DNS_SUFFIX) dns_suffix=$value ;;
      DDP_PORT) port=${value:-8787} ;;
    esac
  done <<< "$settings"
}

read_env_settings

need_pg_init=false
if [[ $force_init == true || -z $db_name || -z $db_user || -z $db_password || $db_password == replace-with-a-unique-password ]] ||
  ! is_pg_ident "$db_name" || ! is_pg_ident "$db_user"; then
  need_pg_init=true
fi

need_ad_init=false
if [[ $force_init == true ]] || ! is_domain "$domain" || ! is_ipv4 "$dc" || ! is_dns_suffix "$dns_suffix"; then
  need_ad_init=true
fi

if [[ -t 0 && ( $need_pg_init == true || $need_ad_init == true ) ]]; then
  [[ -w .env ]] || fail '.env 無法寫入，請調整權限後再執行初始化設定。'
  if [[ $need_pg_init == true ]]; then
    printf '\n=== PostgreSQL 初始化設定 ===\n'
    printf '提示：空白資料庫 volume 會依下列三個值建立；升級既有 volume 時請填入原本的設定。\n'
    db_name=$(prompt_value '請輸入 POSTGRES_DB（資料庫名稱）' "${db_name:-ddp_explorer}" is_pg_ident '僅支援英數、底線與連字號，且須以英文字母或底線開頭（最多 63 字元）。')
    db_user=$(prompt_value '請輸入 POSTGRES_USER（資料庫帳號）' "${db_user:-ddp_app}" is_pg_ident '僅支援英數、底線與連字號，且須以英文字母或底線開頭（最多 63 字元）。')
    db_password=$(prompt_password)
    set_env_var POSTGRES_DB "$db_name"
    set_env_var POSTGRES_USER "$db_user"
    set_env_var POSTGRES_PASSWORD "$db_password"
    printf '已寫入 PostgreSQL 設定至 .env。\n'
  fi
  if [[ $need_ad_init == true ]]; then
    printf '\n=== AD 與 DNS 採集設定 ===\n'
    if [[ $force_init == true ]] || ! is_domain "$domain"; then
      domain=$(prompt_value '請輸入 AD_NETBIOS_DOMAIN（例如 EXAMPLE）' "$domain" is_domain '請輸入有效的 AD NetBIOS 網域名稱。')
      set_env_var AD_NETBIOS_DOMAIN "$domain"
    fi
    if [[ $force_init == true ]] || ! is_ipv4 "$dc"; then
      dc=$(prompt_value '請輸入 DC_IP（網域控制站 IPv4）' "$dc" is_ipv4 '請輸入有效的 IPv4 位址。')
      set_env_var DC_IP "$dc"
    fi
    if [[ $force_init == true ]] || ! is_dns_suffix "$dns_suffix"; then
      dns_suffix=$(prompt_value '請輸入 DNS_SUFFIX（例如 corp.example.com）' "$dns_suffix" is_dns_suffix '請輸入有效的完整網域尾綴。')
      set_env_var DNS_SUFFIX "$dns_suffix"
    fi
  fi
  read_env_settings
fi

is_pg_ident "$db_name" || fail '請在 .env 設定有效的 POSTGRES_DB。'
is_pg_ident "$db_user" || fail '請在 .env 設定有效的 POSTGRES_USER。'
[[ -n $db_password && $db_password != replace-with-a-unique-password ]] || fail '請在 .env 設定 PostgreSQL 部署密碼（或以互動終端執行 deploy.sh 輸入）。'
unset db_password
is_domain "$domain" && is_ipv4 "$dc" || fail '請確認 .env 的 AD_NETBIOS_DOMAIN 與 DC_IP（IPv4）。'
is_dns_suffix "$dns_suffix" || fail '請確認 .env 的 DNS_SUFFIX。'
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail 'DDP_PORT 必須是 1 至 65535 的整數。'

origin="https://$lan_ip:$port"
unset DDP_PUBLIC_ORIGIN DDP_PROXY_BIND_ADDRESS DDP_TLS_SHA256
printf 'DDP_PROXY_BIND_ADDRESS=%s\nDDP_PUBLIC_ORIGIN=%s\n' "$lan_ip" "$origin" > "$work/compose.env"
compose+=(--env-file "$work/compose.env" -f compose.collect.yml)
"${compose[@]}" config -q || fail '採集 Compose 設定無效。'

mkdir -p -- tls secrets
cert=tls/fullchain.pem
key=tls/privkey.pem
ca_dir=.ddp-ca
ca="$ca_dir/ca.pem"
ca_key="$ca_dir/ca.key"
curl_ca=()

valid_tls_pair() {
  local cert_key private_key
  cert_key=$(openssl x509 -in "$cert" -pubkey -noout) &&
    private_key=$(openssl pkey -in "$key" -passin pass: -pubout) &&
    [[ $cert_key == "$private_key" ]] &&
    openssl x509 -in "$cert" -noout -checkend 86400 >/dev/null &&
    openssl x509 -in "$cert" -noout -checkip "$lan_ip" | grep -q ' does match certificate$'
}

if [[ -d $ca_dir || ( ! -e $cert && ! -e $key ) ]]; then
  if [[ ! -d $ca_dir ]]; then
    mkdir -- "$work/ca"
    openssl req -x509 -newkey rsa:2048 -nodes -days 1825 -subj '/CN=DDP Explorer LAN CA' \
      -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign' \
      -keyout "$work/ca/ca.key" -out "$work/ca/ca.pem" 2> "$work/openssl.log" || fail '無法產生 LAN CA。'
    mv -T -- "$work/ca" "$ca_dir"
  fi
  [[ -s $ca && -s $ca_key ]] || fail 'LAN CA 不完整，請還原原本的 .ddp-ca 目錄。'
  openssl x509 -in "$ca" -noout -checkend 86400 >/dev/null || fail 'LAN CA 即將或已到期，須更新用戶端信任。'
  if [[ ! -s $cert || ! -s $key ]] || ! valid_tls_pair ||
    ! openssl verify -purpose sslserver -verify_ip "$lan_ip" -CAfile "$ca" "$cert" >/dev/null 2>&1; then
    openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$lan_ip" \
      -keyout "$work/server.key" -out "$work/server.csr" 2> "$work/openssl.log" || fail '無法產生伺服器私鑰。'
    printf 'subjectAltName=IP:%s\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n' "$lan_ip" > "$work/server.ext"
    openssl x509 -req -in "$work/server.csr" -CA "$ca" -CAkey "$ca_key" -CAcreateserial \
      -CAserial "$work/ca.srl" -days 365 -extfile "$work/server.ext" -out "$work/server.pem" \
      2> "$work/openssl.log" || fail '無法簽發 LAN IP 憑證。'
    openssl verify -purpose sslserver -verify_ip "$lan_ip" -CAfile "$ca" "$work/server.pem" >/dev/null || fail 'LAN IP 憑證驗證失敗。'
    mv -f -- "$work/server.pem" "$cert"
    mv -f -- "$work/server.key" "$key"
  fi
  curl_ca=(--cacert "$ca")
else
  [[ -s $cert && -s $key ]] && valid_tls_pair || fail '既有 TLS 憑證與私鑰須成對、未到期且涵蓋指定的 LAN IP。'
fi

for image in "${images[@]}"; do
  "${docker_cli[@]}" load -i "$image" || fail "載入映像失敗：$image"
done
# 保留這份無帳密的連線設定，供同一目錄後續執行 Compose 指令。
cert_sha256=$(sha256sum -- "$cert")
printf 'DDP_TLS_SHA256=%s\n' "${cert_sha256%% *}" >> "$work/compose.env"
mv -f -- "$work/compose.env" .env.deploy
compose=("${compose_cli[@]}" --env-file .env --env-file .env.deploy -f docker-compose.yml -f compose.collect.yml)
if ! "${compose[@]}" up -d --pull never --no-build --wait --wait-timeout 180; then
  "${compose[@]}" ps >&2 || true
  "${compose[@]}" logs --tail 20 >&2 || true
  fail '容器未就緒，請查閱上方服務日誌。'
fi
curl --noproxy '*' --fail --silent --show-error --retry 3 --retry-all-errors --max-time 10 \
  "${curl_ca[@]}" "$origin/api/health" >/dev/null || fail "HTTPS 健康檢查失敗：$origin/api/health"
printf '部署完成。登入網址 %s\n' "$origin"
if [[ -s $ca ]]; then
  printf '首次使用的電腦請匯入 CA 公開憑證 %s/%s\n' "$PWD" "$ca"
  openssl x509 -in "$ca" -noout -sha256 -fingerprint
fi
