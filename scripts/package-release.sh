#!/usr/bin/env bash
# Build release artifacts:
#   release/gnome-builder-mcp-<version>.mcpb                  (MCP Bundle for MCPB hosts)
#   release/gnome-builder-mcp-<version>.tgz                   (npm-installable server package)
#   release/gnome-builder-mcp-<version>-universal.tar.gz      (offline plugin + server bundle)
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
OUT_DIR="$(mkdir -p "$OUT_DIR" && cd "$OUT_DIR" && pwd)"
STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/gbmcp-release.XXXXXX")"
cleanup() { rm -rf "$STAGE_ROOT"; }
trap cleanup EXIT

if [ -n "${MCPB_BIN:-}" ]; then
  MCPB_CMD=("$MCPB_BIN")
elif command -v mcpb >/dev/null 2>&1; then
  MCPB_CMD=(mcpb)
else
  MCPB_CMD=(npx -y @anthropic-ai/mcpb@2.1.2)
fi

echo "Packaging $NAME $VERSION into $OUT_DIR"

# Shared production server copy (built dist + runtime deps only).
PROD_SERVER="$STAGE_ROOT/server-prod"
mkdir -p "$PROD_SERVER"
cp -a "$SERVER_DIR/dist" "$PROD_SERVER/dist"
cp "$SERVER_DIR/package.json" "$SERVER_DIR/package-lock.json" "$PROD_SERVER/"
if [ -f "$SERVER_DIR/README.md" ]; then cp "$SERVER_DIR/README.md" "$PROD_SERVER/README.md"; fi
cp -a "$SERVER_DIR/node_modules" "$PROD_SERVER/node_modules"
(cd "$PROD_SERVER" && npm prune --omit=dev --offline >/dev/null 2>&1 || npm prune --omit=dev >/dev/null)
chmod +x "$PROD_SERVER/dist/index.js"

# 1. MCP Bundle (.mcpb): manifest + icon + plugin + self-contained server.
MCPB_STAGE="$STAGE_ROOT/mcpb"
mkdir -p "$MCPB_STAGE/plugin" "$MCPB_STAGE/server"
cp "$REPO_DIR/packaging/mcpb/icon.png" "$MCPB_STAGE/icon.png"
cp "$REPO_DIR/README.md" "$MCPB_STAGE/README.md"
cp "$REPO_DIR/plugin/builder-mcp.plugin" "$MCPB_STAGE/plugin/"
cp "$REPO_DIR/plugin/builder-mcp.js" "$MCPB_STAGE/plugin/"
cp -a "$PROD_SERVER/." "$MCPB_STAGE/server/"
node - "$VERSION" "$REPO_DIR/packaging/mcpb/manifest.json" "$MCPB_STAGE/manifest.json" <<'NODE'
const fs = require('fs');
const [version, src, dst] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(src, 'utf8'));
manifest.version = version;
fs.writeFileSync(dst, JSON.stringify(manifest, null, 2) + '\n');
NODE
"${MCPB_CMD[@]}" validate "$MCPB_STAGE/manifest.json" >/dev/null
rm -f "$OUT_DIR/$NAME-$VERSION.mcpb"
"${MCPB_CMD[@]}" pack "$MCPB_STAGE" "$OUT_DIR/$NAME-$VERSION.mcpb" >/dev/null
"${MCPB_CMD[@]}" info "$OUT_DIR/$NAME-$VERSION.mcpb" >/dev/null

# 2. npm package tarball (built dist; install with npm install -g <tgz>).
rm -f "$OUT_DIR/$NAME-$VERSION.tgz"
(cd "$SERVER_DIR" && npm pack --pack-destination "$OUT_DIR" >/dev/null)

# 3. Universal offline bundle: Builder plugin + self-contained server + install scripts.
UDIR="$STAGE_ROOT/$BUNDLE_NAME"
mkdir -p "$UDIR/plugin" "$UDIR/server"
cp "$REPO_DIR/plugin/builder-mcp.plugin" "$UDIR/plugin/"
cp "$REPO_DIR/plugin/builder-mcp.js" "$UDIR/plugin/"
cp "$REPO_DIR/README.md" "$UDIR/README.md"
cp "$REPO_DIR/scripts/bundle-install.sh" "$UDIR/install.sh"
cp "$REPO_DIR/scripts/bundle-uninstall.sh" "$UDIR/uninstall.sh"
chmod +x "$UDIR/install.sh" "$UDIR/uninstall.sh"
cp -a "$PROD_SERVER/." "$UDIR/server/"
rm -f "$OUT_DIR/$BUNDLE_NAME-universal.tar.gz"
tar -C "$STAGE_ROOT" -czf "$OUT_DIR/$BUNDLE_NAME-universal.tar.gz" "$BUNDLE_NAME"

# 4. Checksums.
(
  cd "$OUT_DIR"
  sha256sum "$NAME-$VERSION.mcpb" "$NAME-$VERSION.tgz" "$BUNDLE_NAME-universal.tar.gz" > SHA256SUMS.txt
)

echo "Artifacts:"
ls -lh "$OUT_DIR/$NAME-$VERSION.mcpb" "$OUT_DIR/$NAME-$VERSION.tgz" "$OUT_DIR/$BUNDLE_NAME-universal.tar.gz" "$OUT_DIR/SHA256SUMS.txt"
cat "$OUT_DIR/SHA256SUMS.txt"
