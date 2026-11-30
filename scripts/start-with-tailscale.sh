#!/bin/sh
set -eu

if [ -z "${TS_AUTHKEY:-}" ]; then
  echo "TS_AUTHKEY must be set to a tagged, reusable, ephemeral Tailscale auth key" >&2
  exit 1
fi
if [ -z "${DB_HOST:-}" ]; then
  echo "DB_HOST must be set to the MySQL host's Tailscale IPv4 address or MagicDNS name" >&2
  exit 1
fi

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd)
TS_BIN_DIR="${TS_BIN_DIR:-$SCRIPT_DIR/../vendor/tailscale}"
TS_DIR="${TS_RUNTIME_DIR:-/tmp/tailscale}"
TS_SOCKET="$TS_DIR/tailscaled.sock"
TS_SOCKS_PORT="${DB_SOCKS_PROXY_PORT:-1055}"
AUTHKEY_FILE="$TS_DIR/authkey"
umask 077
mkdir -p "$TS_DIR"

if [ ! -x "$TS_BIN_DIR/tailscaled" ] || [ ! -x "$TS_BIN_DIR/tailscale" ]; then
  echo "Tailscale binaries are missing; run scripts/install-tailscale.sh during the build" >&2
  exit 1
fi

"$TS_BIN_DIR/tailscaled" \
  --tun=userspace-networking \
  --socks5-server="127.0.0.1:$TS_SOCKS_PORT" \
  --state=mem: \
  --statedir="$TS_DIR" \
  --socket="$TS_SOCKET" &
TAILSCALED_PID=$!

cleanup() {
  rm -f "$AUTHKEY_FILE"
  if [ -n "${APP_PID:-}" ]; then
    kill "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
  fi
  kill "$TAILSCALED_PID" 2>/dev/null || true
  wait "$TAILSCALED_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

attempt=0
until "$TS_BIN_DIR/tailscale" --socket="$TS_SOCKET" status >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    echo "tailscaled did not become ready" >&2
    exit 1
  fi
  sleep 1
done

INSTANCE_SUFFIX="${RENDER_INSTANCE_ID:-service}"
printf '%s' "$TS_AUTHKEY" > "$AUTHKEY_FILE"
"$TS_BIN_DIR/tailscale" --socket="$TS_SOCKET" up \
  --auth-key="file:$AUTHKEY_FILE" \
  --advertise-tags=tag:logsystem-app \
  --hostname="logsystem-render-$INSTANCE_SUFFIX" \
  --accept-dns=false
rm -f "$AUTHKEY_FILE"
unset TS_AUTHKEY

attempt=0
until "$TS_BIN_DIR/tailscale" --socket="$TS_SOCKET" status --json 2>/dev/null \
    | grep -Eq '"Online"[[:space:]]*:[[:space:]]*true'; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 45 ]; then
    echo "Tailscale did not report an online connection" >&2
    exit 1
  fi
  sleep 1
done

echo "Tailscale is online; starting LogSystem"
npm start &
APP_PID=$!
wait "$APP_PID"
