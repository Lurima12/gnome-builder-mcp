#!/usr/bin/env bash
# Install gnome-builder-mcp from the universal release bundle.
# Installs the Builder plugin, the self-contained MCP server (with production
# node_modules), and a launcher at ~/.local/bin/gnome-builder-mcp.
# Idempotent: safe to run repeatedly.
set -euo pipefail

BUNDLE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${GNOME_BUILDER_MCP_HOME:-$HOME/.local/share/gnome-builder-mcp}"
BIN_DIR="${GNOME_BUILDER_MCP_BIN_DIR:-$HOME/.local/bin}"
PLUGIN_DEST="${BUILDER_MCP_PLUGIN_DIR:-$HOME/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp}"
SERVER_SRC="$BUNDLE_DIR/server"
PLUGIN_SRC="$BUNDLE_DIR/plugin"

for needed in \
  "$PLUGIN_SRC/builder-mcp.plugin" \
  "$PLUGIN_SRC/builder-mcp.js" \
  "$SERVER_SRC/dist/index.js" \
  "$SERVER_SRC/package.json" \
  "$SERVER_SRC/node_modules"; do
  if [ ! -e "$needed" ]; then
    echo "install: bundle is missing: $needed" >&2
    exit 1
  fi
done

# 1. Builder GJS plugin.
mkdir -p "$(dirname "$PLUGIN_DEST")"
rm -rf "$PLUGIN_DEST"
mkdir -p "$PLUGIN_DEST"
cp "$PLUGIN_SRC/builder-mcp.plugin" "$PLUGIN_DEST/builder-mcp.plugin"
cp "$PLUGIN_SRC/builder-mcp.js" "$PLUGIN_DEST/builder-mcp.js"
chmod 0644 "$PLUGIN_DEST/builder-mcp.plugin" "$PLUGIN_DEST/builder-mcp.js"

# 2. Self-contained MCP server + uninstall script.
rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
cp -a "$SERVER_SRC" "$INSTALL_DIR/server"
chmod +x "$INSTALL_DIR/server/dist/index.js"
if [ -f "$BUNDLE_DIR/uninstall.sh" ]; then
  cp "$BUNDLE_DIR/uninstall.sh" "$INSTALL_DIR/uninstall.sh"
  chmod +x "$INSTALL_DIR/uninstall.sh"
fi

# 3. Launcher command usable by any MCP-capable agent.
mkdir -p "$BIN_DIR"
ln -sfn "$INSTALL_DIR/server/dist/index.js" "$BIN_DIR/gnome-builder-mcp"
chmod +x "$INSTALL_DIR/server/dist/index.js" 2>/dev/null || true

if ! command -v node >/dev/null 2>&1; then
  echo "Warning: node was not found on PATH; the server requires Node.js >= 22." >&2
fi

echo "Installed GNOME Builder plugin into: $PLUGIN_DEST"
echo "Installed MCP server into: $INSTALL_DIR/server"
echo "Launcher: $BIN_DIR/gnome-builder-mcp"
echo
echo "Restart GNOME Builder to load the plugin:"
echo "  flatpak kill org.gnome.Builder 2>/dev/null || true"
echo "  flatpak run org.gnome.Builder --project <project-dir>"
echo
echo "Point any MCP-capable agent at the stdio command:"
echo "  $BIN_DIR/gnome-builder-mcp"
echo
echo "Generic MCP config:"
cat <<EOF
{
  "mcpServers": {
    "gnome-builder-mcp": {
      "command": "$BIN_DIR/gnome-builder-mcp",
      "args": []
    }
  }
}
EOF
echo
echo "Uninstall with: $INSTALL_DIR/uninstall.sh"
