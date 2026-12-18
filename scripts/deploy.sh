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

if [[ $# -lt 1 || $# -gt 2 || ( $# -eq 2 && $2 != --sudo-docker ) ]]; then
  fail '用法：bash deploy.sh <宿主機 LAN IPv4> [--sudo-docker]'
fi
lan_ip=$1
is_ipv4 "$lan_ip" && [[ $lan_ip != 0.* && $lan_ip != 127.* && ${lan_ip%%.*} -lt 224 ]] || fail '請指定宿主機的 LAN IPv4。'
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
[[ -f .env && -r .env ]] || fail '請在套件目錄由 .env.example 建立 .env，並填寫部署設定。'
[[ -s credentials.json && -r credentials.json ]] || fail '請放入可讀的 zCenter credentials.json。'
command -v openssl >/dev/null && command -v curl >/dev/null || fail '宿主機需要 openssl 與 curl。'

docker_cli=(docker)
compose_cli=(./tools/docker-compose)
if [[ ${2:-} == --sudo-docker ]]; then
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

compose=("${compose_cli[@]}" --env-file .env -f docker-compose.yml)
settings=$("${compose[@]}" config --environment | awk -F= '$1 ~ /^(POSTGRES_PASSWORD|AD_NETBIOS_DOMAIN|DC_IP|DNS_SUFFIX|DDP_PORT)$/') || fail '無法讀取 Compose 的 .env 設定。'
db_password= domain= dc= dns_suffix= port=8787
while IFS='=' read -r name value; do
  case "$name" in
    POSTGRES_PASSWORD) db_password=$value ;;
    AD_NETBIOS_DOMAIN) domain=$value ;;
    DC_IP) dc=$value ;;
    DNS_SUFFIX) dns_suffix=$value ;;
    DDP_PORT) port=${value:-8787} ;;
  esac
done <<< "$settings"
[[ -n $db_password && $db_password != replace-with-a-unique-password ]] || fail '請在 .env 設定 PostgreSQL 部署密碼。'
unset settings db_password
[[ $domain =~ ^[a-zA-Z0-9_.-]+$ ]] && is_ipv4 "$dc" || fail '請確認 .env 的 AD_NETBIOS_DOMAIN 與 DC_IP（IPv4）。'
[[ ${dns_suffix,,} =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+\.?$ ]] || fail '請確認 .env 的 DNS_SUFFIX。'
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail 'DDP_PORT 必須是 1 至 65535 的整數。'

origin="https://$lan_ip:$port"
unset DDP_PUBLIC_ORIGIN DDP_PROXY_BIND_ADDRESS DDP_TLS_SHA256
work=$(mktemp -d .ddp-deploy.XXXXXXXX)
trap 'find "$work" -depth -delete' EXIT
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
