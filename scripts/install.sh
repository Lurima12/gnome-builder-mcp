#!/usr/bin/env bash
# Install the Builder MCP GJS plugin into GNOME Builder's user plugin directory.
# Idempotent: safe to run repeatedly; copies files (replaces an old symlink/copy).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_DIR="$REPO_DIR/plugin"
DEST_DIR="${BUILDER_MCP_PLUGIN_DIR:-$HOME/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp}"

for file in builder-mcp.plugin builder-mcp.js; do
  if [ ! -f "$SRC_DIR/$file" ]; then
    echo "install: missing source file: $SRC_DIR/$file" >&2
    exit 1
  fi
done

mkdir -p "$(dirname "$DEST_DIR")"
rm -rf "$DEST_DIR"
mkdir -p "$DEST_DIR"
cp "$SRC_DIR/builder-mcp.plugin" "$DEST_DIR/builder-mcp.plugin"
cp "$SRC_DIR/builder-mcp.js" "$DEST_DIR/builder-mcp.js"
chmod 0644 "$DEST_DIR/builder-mcp.plugin" "$DEST_DIR/builder-mcp.js"

cmp -s "$SRC_DIR/builder-mcp.plugin" "$DEST_DIR/builder-mcp.plugin"
cmp -s "$SRC_DIR/builder-mcp.js" "$DEST_DIR/builder-mcp.js"

echo "Installed Builder MCP plugin into: $DEST_DIR"
echo "Restart GNOME Builder to load it:"
echo "  flatpak kill org.gnome.Builder 2>/dev/null || true"
echo "  flatpak run org.gnome.Builder --project <project-dir>"
echo "Build the host MCP server if needed:"
echo "  cd \"$REPO_DIR/mcp-server\" && npm install && npm run build"
