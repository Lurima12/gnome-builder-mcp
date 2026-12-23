#!/usr/bin/env bash
# Uninstall gnome-builder-mcp installed by the universal release bundle.
# Idempotent: succeeds even when nothing is installed.
set -euo pipefail

INSTALL_DIR="${GNOME_BUILDER_MCP_HOME:-$HOME/.local/share/gnome-builder-mcp}"
BIN_DIR="${GNOME_BUILDER_MCP_BIN_DIR:-$HOME/.local/bin}"
PLUGIN_DEST="${BUILDER_MCP_PLUGIN_DIR:-$HOME/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp}"
LAUNCHER="$BIN_DIR/gnome-builder-mcp"
LAUNCHER_TARGET="$INSTALL_DIR/server/dist/index.js"

if [ -e "$PLUGIN_DEST" ] || [ -L "$PLUGIN_DEST" ]; then
  rm -rf "$PLUGIN_DEST"
  echo "Removed Builder plugin: $PLUGIN_DEST"
else
  echo "Builder plugin already absent: $PLUGIN_DEST"
fi

if [ -L "$LAUNCHER" ] && [ "$(readlink "$LAUNCHER" 2>/dev/null || true)" = "$LAUNCHER_TARGET" ]; then
  rm -f "$LAUNCHER"
  echo "Removed launcher: $LAUNCHER"
fi

if [ -e "$INSTALL_DIR" ] || [ -L "$INSTALL_DIR" ]; then
  rm -rf "$INSTALL_DIR"
  echo "Removed installed server: $INSTALL_DIR"
else
  echo "Server already absent: $INSTALL_DIR"
fi

echo "Restart GNOME Builder to unload the plugin:"
echo "  flatpak kill org.gnome.Builder 2>/dev/null || true"
