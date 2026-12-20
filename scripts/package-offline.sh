#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
version=${1:-$(sed -nE 's/^  "version": "([^"]+)",$/\1/p' package.json)}
if [[ $# -gt 1 || ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-][a-zA-Z0-9.-]+)?$ ]]; then
  printf '用法：%s [版本]\n' "$0" >&2
  exit 2
fi

bundle="ddp-explorer-$version-linux-amd64-offline"
output=${DDP_PACKAGE_DIR:-"$PWD/dist"}
mkdir -p -- "$output"
output=$(cd -- "$output" && pwd)
docker info --format '{{.ServerVersion}}' >/dev/null

work=$(mktemp -d "$output/.ddp-package.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
release="$work/$bundle"
mkdir -p -- "$release/images" "$release/tools" "$release/docs"

export DDP_IMAGE_TAG="$version" DOCKER_DEFAULT_PLATFORM=linux/amd64
docker compose --env-file .env.example build --pull explorer
docker pull --platform linux/amd64 postgres:16
docker pull --platform linux/amd64 nginx:1.30-alpine
docker image save --platform linux/amd64 -o "$release/images/ddp-explorer-$version.tar" "ddp-explorer:$version"
docker image save --platform linux/amd64 -o "$release/images/postgres-16.tar" postgres:16
docker image save --platform linux/amd64 -o "$release/images/nginx-1.30-alpine.tar" nginx:1.30-alpine
chmod 644 "$release"/images/*.tar

compose_version=v2.40.3
compose_url="https://github.com/docker/compose/releases/download/$compose_version/docker-compose-linux-x86_64"
compose_source="https://raw.githubusercontent.com/docker/compose/$compose_version"
curl --fail --silent --show-error --location "$compose_url" --output "$release/tools/docker-compose"
curl --fail --silent --show-error --location "$compose_url.sha256" --output "$work/compose.sha256"
read -r expected _ < "$work/compose.sha256"
printf '%s  %s\n' "$expected" "$release/tools/docker-compose" | sha256sum -c -
chmod 755 "$release/tools/docker-compose"
for file in LICENSE NOTICE; do
  curl --fail --silent --show-error --location "$compose_source/$file" --output "$release/tools/docker-compose.$file"
done

# 跟隨開發用 Compose 的設定，離線套件只允許使用本機映像。
awk '
  /^    build: \.$/ { next }
  /^    image: ddp-explorer:/ { print "    image: ddp-explorer:" version; print "    pull_policy: never"; next }
  /^    image: / { print; print "    pull_policy: never"; next }
  { print }
' version="$version" docker-compose.yml > "$release/docker-compose.yml"
awk '
  /^    image: / { print; print "    pull_policy: never"; next }
  { print }
' compose.collect.yml > "$release/compose.collect.yml"
cp -- .env.example config.example.yml credentials.example.json proxy.conf "$release/"
cp -- docs/external-api-v1.md docs/external-api-v1.openapi.json docs/hono-v5-bun-api-assessment.md docs/2026-12-18-explorer-external-api-spec.md "$release/docs/"
install -m 755 scripts/deploy.sh "$release/deploy.sh"
sed -e "s/^VERSION=.*/VERSION=$version/" -e '/^<!-- end-offline-guide -->$/,$d' -e 's|(external-api-v1|(docs/external-api-v1|g' docs/offline-deployment.md > "$release/README.md"
compose_validate=("$release/tools/docker-compose")
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
  compose_validate=(docker compose)
fi
"${compose_validate[@]}" --project-directory "$release" --env-file "$release/.env.example" config -q
AD_NETBIOS_DOMAIN=EXAMPLE DC_IP=192.0.2.1 DNS_SUFFIX=example.test DDP_PUBLIC_ORIGIN=https://192.0.2.10:8787 \
  "${compose_validate[@]}" --project-directory "$release" --env-file "$release/.env.example" \
  -f "$release/docker-compose.yml" -f "$release/compose.collect.yml" config -q

find "$release" -name '._*' -delete
COPYFILE_DISABLE=1 tar --exclude='._*' -C "$work" -czf "$work/$bundle.tar.gz" "$bundle"
(cd -- "$work" && sha256sum -b "$bundle.tar.gz" > "$bundle.tar.gz.sha256")
chmod 644 "$work/$bundle.tar.gz" "$work/$bundle.tar.gz.sha256"
mv -- "$work/$bundle.tar.gz" "$work/$bundle.tar.gz.sha256" "$output/"
printf '%s\n' "$output/$bundle.tar.gz" "$output/$bundle.tar.gz.sha256"
