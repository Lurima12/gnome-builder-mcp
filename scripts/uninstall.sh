#!/usr/bin/env bash
# Remove the Builder MCP GJS plugin from GNOME Builder's user plugin directory.
# Idempotent: succeeds even when the plugin is already absent.
set -euo pipefail

DEST_DIR="${BUILDER_MCP_PLUGIN_DIR:-$HOME/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp}"

if [ -e "$DEST_DIR" ] || [ -L "$DEST_DIR" ]; then
  rm -rf "$DEST_DIR"
  echo "Removed Builder MCP plugin from: $DEST_DIR"
else
  echo "Builder MCP plugin already absent from: $DEST_DIR"
fi

echo "Restart GNOME Builder to unload it:"
echo "  flatpak kill org.gnome.Builder 2>/dev/null || true"
