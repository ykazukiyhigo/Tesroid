#!/usr/bin/env bash
# Sets up Tesroid for use from the car over WebRTC (docs/specs/13-remote-installer.md):
# Cloudflare login, signaling Worker, TURN key, the home Tesroid, PIN and the admin phone.
# Run it again to update; names, URLs and keys stay the same.
#
#   scripts/install-remote.sh               install or update
#   scripts/install-remote.sh --invite      also show a new admin-phone QR code
#   scripts/install-remote.sh --keep-login  keep the Cloudflare login afterwards
#   scripts/install-remote.sh --uninstall [--purge]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

MODE="install"
INVITE=0
KEEP_LOGIN=0
PURGE=0
for arg in "$@"; do
  case "${arg}" in
    --uninstall) MODE="uninstall" ;;
    --invite) INVITE=1 ;;
    --keep-login) KEEP_LOGIN=1 ;;
    --purge) PURGE=1 ;;
    -h | --help)
      sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      exit 1
      ;;
  esac
done

REMOTE_KEYS=(SIGNAL_URL SIGNAL_HOME_SECRET TESROID_IMAGE)

step() {
  printf '\n==> %s\n' "$1"
}

die() {
  printf '\n[中止] %s\n' "$1" >&2
  exit 1
}

check_host() {
  [[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]] || die "Linux x86_64 だけに対応しています。"
  command -v docker >/dev/null 2>&1 || die "Docker が見つかりません。Docker Engine と Compose v2 を入れてください。"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2（docker compose）が必要です。"
  docker info >/dev/null 2>&1 || die "Docker デーモンに接続できません（起動しているか、権限があるか確かめてください）。"
  [[ -f signaling/compose.yaml && -f docker-compose.yml ]] || die "Tesroid のリポジトリの中で実行してください。"
}

# The signaling tool container (Node 24 + cf). -T when there is no terminal.
tool() {
  local tty=()
  [[ -t 0 && -t 1 ]] || tty=(-T)
  (cd signaling && env UID="$(id -u)" GID="$(id -g)" docker compose run --rm "${tty[@]}" tool "$@") 2> >(grep -v -E '^ ?Container ' >&2)
}

# A cache directory owned by the user (a named volume would be root-owned).
NPM_CACHE="${XDG_CACHE_HOME:-${HOME}/.cache}/tesroid-installer-npm"

node22() {
  mkdir -p "${NPM_CACHE}"
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/npm-cache \
    -v "${NPM_CACHE}:/npm-cache" -v "${ROOT}:/repo" -w /repo node:22-bookworm "$@"
}

env_value() {
  local file="$1" key="$2"
  [[ -f "${file}" ]] || return 0
  awk -F= -v k="${key}" '$1 == k { sub(/^[^=]*=/, ""); v = $0 } END { if (v != "") print v }' "${file}"
}

# Replaces or appends KEY=VALUE pairs given as environment entries, keeping every other line.
upsert_root_env() {
  local tmp
  tmp="$(mktemp)"
  awk -v keys="$*" '
    BEGIN { n = split(keys, list, " "); for (i = 1; i <= n; i++) want[list[i]] = ENVIRON["UP_" list[i]] }
    {
      split($0, kv, "=")
      if (kv[1] in want && !(kv[1] in done)) { print kv[1] "=" want[kv[1]]; done[kv[1]] = 1; next }
      print
    }
    END { for (k in want) if (!(k in done)) print k "=" want[k] }
  ' .env >"${tmp}"
  cat "${tmp}" >.env
  rm -f "${tmp}"
  chmod 0600 .env
}

remove_root_env_keys() {
  [[ -f .env ]] || return 0
  local tmp pattern
  tmp="$(mktemp)"
  pattern="^($(
    IFS='|'
    echo "$*"
  ))="
  grep -v -E "${pattern}" .env >"${tmp}" || true
  cat "${tmp}" >.env
  rm -f "${tmp}"
}

tesroid_port() {
  local port
  port="$(env_value .env TESROID_PORT)"
  echo "${port:-9001}"
}

wait_for_health() {
  local port="$1" i
  for ((i = 0; i < 150; i++)); do
    if curl -fsS "http://127.0.0.1:${port}/api/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  die "Tesroid が起動しません（docker compose logs で確かめてください）。"
}

# Spec: docs/specs/13-remote-installer.md#2.8 — the PIN goes through stdin, never the command line.
setup_pin() {
  local port="$1" status pin="" again=""
  status="$(curl -fsS "http://127.0.0.1:${port}/api/status")"
  if grep -q '"isSetupCompleted":true' <<<"${status}"; then
    echo "PIN は設定済みです。"
    return 0
  fi
  if [[ -n "${TESROID_SETUP_PIN:-}" ]]; then
    pin="${TESROID_SETUP_PIN}"
  elif [[ -t 0 ]]; then
    while :; do
      read -r -s -p "PIN を決めてください（4〜8 桁の数字）: " pin
      echo
      read -r -s -p "もう一度入力してください: " again
      echo
      [[ "${pin}" =~ ^[0-9]{4,8}$ ]] || {
        echo "4〜8 桁の数字にしてください。"
        continue
      }
      [[ "${pin}" == "${again}" ]] && break
      echo "一致しません。もう一度どうぞ。"
    done
  else
    echo "PIN が未設定です。車で最初に開いたときのセットアップ画面で決めてください。"
    return 0
  fi
  [[ "${pin}" =~ ^[0-9]{4,8}$ ]] || die "TESROID_SETUP_PIN は 4〜8 桁の数字にしてください。"
  printf '{"pin":"%s"}' "${pin}" |
    curl -fsS -o /dev/null -X POST -H 'content-type: application/json' --data-binary @- \
      "http://127.0.0.1:${port}/api/setup" || die "PIN を設定できませんでした。"
  unset pin again
  echo "PIN を設定しました。"
}

install() {
  step "1/6 準備（道具コンテナ）"
  (cd signaling && env UID="$(id -u)" GID="$(id -g)" docker compose build -q tool)
  [[ -d signaling/node_modules ]] || tool npm ci --no-audit --no-fund

  step "2/6 車に配る画面のビルド"
  node22 sh -c 'npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null' ||
    die "ビルドに失敗しました。"

  step "3/6 Cloudflare（ログイン・TURN キー・Worker のデプロイ）"
  tool node scripts/remote-setup.mjs cloudflare
  local origin home_secret
  origin="$(env_value signaling/.env TESROID_PUBLIC_ORIGIN)"
  home_secret="$(env_value signaling/.secrets.env HOME_SECRET)"
  [[ -n "${origin}" && -n "${home_secret}" ]] || die "Cloudflare 側の設定が完了していません。"

  step "4/6 自宅の Tesroid（同じ版をビルドして起動）"
  local commit image
  commit="$(git rev-parse --short HEAD 2>/dev/null || echo local)"
  image="tesroid-remote:${commit}"
  docker build -q -t "${image}" . >/dev/null || die "Tesroid のイメージをビルドできませんでした。"
  if [[ ! -f .env ]]; then
    TESROID_INSTALL_SKIP_START=1 bash scripts/install.sh
  fi
  export UP_SIGNAL_URL="${origin/https:/wss:}/ws" UP_SIGNAL_HOME_SECRET="${home_secret}" UP_TESROID_IMAGE="${image}"
  upsert_root_env "${REMOTE_KEYS[@]}"
  unset home_secret UP_SIGNAL_URL UP_SIGNAL_HOME_SECRET UP_TESROID_IMAGE
  docker compose up -d --remove-orphans || die "起動できませんでした。.env の TESROID_PORT が使用中でないか確かめてください。"
  local port
  port="$(tesroid_port)"
  echo "起動を待っています（初回は Chrome の取得で数分かかります）…"
  wait_for_health "${port}"

  step "5/6 PIN"
  setup_pin "${port}"

  step "6/6 管理用スマホ"
  if [[ "${INVITE}" == "1" || "$(env_value signaling/.env TESROID_ADMIN_INVITED)" != "1" ]]; then
    tool node scripts/remote-setup.mjs invite
  else
    echo "登録済みです（新しい QR コードが必要なら --invite を付けて実行してください）。"
  fi

  if [[ "${KEEP_LOGIN}" != "1" ]]; then
    tool node scripts/remote-setup.mjs logout
  fi

  cat <<EOF

完了しました。
  車で開く URL : ${origin}/
  車での手順   : URL を開く → 6 桁のコードが出る → 管理用スマホで同じ数字を承認 → 初回だけ PIN
  端末の管理   : ${origin}/pair/admin/（管理用スマホで開く）
EOF
}

uninstall() {
  step "Cloudflare 側の削除（Worker・TURN キー）"
  tool node scripts/remote-setup.mjs uninstall
  tool node scripts/remote-setup.mjs logout
  step "自宅の Tesroid の停止"
  if [[ -f .env ]]; then
    if [[ "${PURGE}" == "1" ]]; then
      docker compose down -v
    else
      docker compose down
    fi
  fi
  remove_root_env_keys "${REMOTE_KEYS[@]}"
  echo "後始末が終わりました。"
}

check_host
if [[ "${MODE}" == "uninstall" ]]; then
  uninstall
else
  install
fi
