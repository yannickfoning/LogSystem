#!/bin/sh
set -eu

TS_VERSION="${TAILSCALE_VERSION:-1.104.7}"
case "$TS_VERSION" in
  ''|*[!0-9.]* )
    echo "TAILSCALE_VERSION must contain only digits and dots" >&2
    exit 1
    ;;
esac

case "$(uname -m)" in
  x86_64|amd64) TS_ARCH=amd64 ;;
  aarch64|arm64) TS_ARCH=arm64 ;;
  *)
    echo "Unsupported architecture for Tailscale: $(uname -m)" >&2
    exit 1
    ;;
esac

INSTALL_DIR="${TS_BIN_DIR:-vendor/tailscale}"
ARCHIVE="${TMPDIR:-/tmp}/tailscale-${TS_VERSION}-${TS_ARCH}.tgz"
mkdir -p "$INSTALL_DIR"

curl -fsSL "https://pkgs.tailscale.com/stable/tailscale_${TS_VERSION}_${TS_ARCH}.tgz" -o "$ARCHIVE"
tar -xzf "$ARCHIVE" -C "$INSTALL_DIR" --strip-components=1
rm -f "$ARCHIVE"
chmod 755 "$INSTALL_DIR/tailscaled" "$INSTALL_DIR/tailscale"

echo "Installed Tailscale ${TS_VERSION} (${TS_ARCH}) into ${INSTALL_DIR}"
