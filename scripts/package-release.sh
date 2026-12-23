#!/usr/bin/env bash
# Build release artifacts:
#   release/gnome-builder-mcp-<version>.tgz                    (npm-installable server package)
#   release/gnome-builder-mcp-<version>-universal.tar.gz       (offline plugin + server bundle)
#   release/SHA256SUMS.txt
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${RELEASE_DIR:-$REPO_DIR/release}"
SERVER_DIR="$REPO_DIR/mcp-server"
cd "$REPO_DIR/mcp-server"
npm run build

VERSION="$(node -p "require('$SERVER_DIR/package.json').version")"
NAME="gnome-builder-mcp"
BUNDLE_NAME="$NAME-$VERSION"
BUNDLE_DIR="$BUNDLE_NAME"
OUT_DIR="$(mkdir -p "$OUT_DIR" && cd "$OUT_DIR" && pwd)"
mkdir -p "$OUT_DIR"
STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/gbmcp-release.XXXXXX")"
cleanup() { rm -rf "$STAGE_ROOT"; }
trap cleanup EXIT

echo "Packaging $NAME $VERSION into $OUT_DIR"

# 1. npm package tarball (built dist + runtime deps declared; install with npm install -g <tgz>).
rm -f "$OUT_DIR/$NAME-$VERSION.tgz"
(cd "$SERVER_DIR" && npm pack --pack-destination "$OUT_DIR" >/dev/null)

# 2. Universal offline bundle: Builder plugin + self-contained server + production deps.
STAGE="$STAGE_ROOT/$BUNDLE_DIR"
mkdir -p "$STAGE/plugin" "$STAGE/server"
cp "$REPO_DIR/plugin/builder-mcp.plugin" "$STAGE/plugin/"
cp "$REPO_DIR/plugin/builder-mcp.js" "$STAGE/plugin/"
cp "$REPO_DIR/README.md" "$STAGE/README.md"
cp "$REPO_DIR/scripts/bundle-install.sh" "$STAGE/install.sh"
cp "$REPO_DIR/scripts/bundle-uninstall.sh" "$STAGE/uninstall.sh"
chmod +x "$STAGE/install.sh" "$STAGE/uninstall.sh"
cp -a "$SERVER_DIR/dist" "$STAGE/server/dist"
cp "$SERVER_DIR/package.json" "$SERVER_DIR/package-lock.json" "$STAGE/server/"
if [ -f "$SERVER_DIR/README.md" ]; then cp "$SERVER_DIR/README.md" "$STAGE/server/README.md"; fi
cp -a "$SERVER_DIR/node_modules" "$STAGE/server/node_modules"
(cd "$STAGE/server" && npm prune --omit=dev --offline >/dev/null 2>&1 || npm prune --omit=dev >/dev/null)
chmod +x "$STAGE/server/dist/index.js"

rm -f "$OUT_DIR/$BUNDLE_NAME-universal.tar.gz"
tar -C "$STAGE_ROOT" -czf "$OUT_DIR/$BUNDLE_NAME-universal.tar.gz" "$BUNDLE_DIR"

# 3. Checksums.
(
  cd "$OUT_DIR"
  sha256sum "$NAME-$VERSION.tgz" "$BUNDLE_NAME-universal.tar.gz" > SHA256SUMS.txt
)

echo "Artifacts:"
ls -lh "$OUT_DIR/$NAME-$VERSION.tgz" "$OUT_DIR/$BUNDLE_NAME-universal.tar.gz" "$OUT_DIR/SHA256SUMS.txt"
cat "$OUT_DIR/SHA256SUMS.txt"
