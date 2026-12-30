# gnome-builder-mcp (server package)

MCP stdio server for controlling a live GNOME Builder 50 Flatpak through the `builder-mcp` in-app plugin.

This npm package contains the built server (`dist/`) and its runtime dependencies. It still needs the GNOME Builder plugin installed from the repository or universal release bundle:

- Repository: https://github.com/Lurima12/gnome-builder-mcp
- Releases: https://github.com/Lurima12/gnome-builder-mcp/releases (includes `.mcpb` MCP Bundle, universal offline tarball, and npm `.tgz`)

For MCPB-capable hosts, download `gnome-builder-mcp-<version>.mcpb`; it bundles this server, the Builder plugin, and runtime dependencies, and installs the plugin automatically on first start.

Quick install from the repository:

```bash
git clone https://github.com/Lurima12/gnome-builder-mcp.git
cd gnome-builder-mcp
./scripts/install.sh
(cd mcp-server && npm ci && npm run build)
```

Then configure any MCP-capable agent to run:

```json
{
  "mcpServers": {
    "gnome-builder-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/gnome-builder-mcp/mcp-server/dist/index.js"]
    }
  }
}
```

The universal release bundle (`gnome-builder-mcp-<version>-universal.tar.gz`) includes the plugin, server, production dependencies, and `install.sh`, so no npm install is required.

Full documentation, tool list, approval modes, and known gaps are in the repository README.
