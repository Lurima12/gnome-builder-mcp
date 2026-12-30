# gnome-builder-mcp

Personal MCP bridge that lets an AI client (OpenCode first) control a live GNOME Builder 50.0 Flatpak on this machine. It consists of a GJS plugin loaded inside Builder (exposing a private session-D-Bus bridge) and a TypeScript stdio MCP server running on the host.

## Requirements

- GNOME Builder 50.0 installed as the `org.gnome.Builder` Flatpak (ABI pinned to 50).
- Node.js >= 22 on the host (tested with Node 26).
- `git` on the host for R9 VCS tools.
- Optional: `clangd`/`gdb` inside the Builder Flatpak for language/debug features (both ship with this Builder).

## Install as MCP Bundle (.mcpb)

Download `gnome-builder-mcp-0.1.1.mcpb` from the GitHub Releases page and open it with any MCPB-capable host (Claude Desktop and other MCP Bundle hosts):

https://github.com/Lurima12/gnome-builder-mcp/releases

The `.mcpb` bundle contains `manifest.json`, an icon, the Builder GJS plugin, the prebuilt MCP server, and runtime `node_modules`. On first start, the server automatically copies its bundled plugin into Builder's user plugin directory (if missing or outdated; an existing symlink is left untouched). Restart GNOME Builder after the first launch so it loads the plugin:

```bash
flatpak kill org.gnome.Builder 2>/dev/null || true
flatpak run org.gnome.Builder --project /path/to/project
```

Requirements for the bundle: Linux with the GNOME Builder 50 Flatpak and Node.js >= 22 available on `PATH`. Validate or unpack the artifact with the official CLI if needed: `npx -y @anthropic-ai/mcpb validate manifest.json` / `npx -y @anthropic-ai/mcpb unpack gnome-builder-mcp-0.1.1.mcpb`.

## Install from a release (universal, offline)

Download the latest `gnome-builder-mcp-<version>-universal.tar.gz` (and `SHA256SUMS.txt`) from the GitHub Releases page:

https://github.com/Lurima12/gnome-builder-mcp/releases

```bash
tar -xzf gnome-builder-mcp-0.1.1-universal.tar.gz
cd gnome-builder-mcp-0.1.1
./install.sh
```

The bundle contains the Builder plugin, the prebuilt MCP server, production `node_modules`, and `install.sh` / `uninstall.sh`. `install.sh` is idempotent; it:

- copies the plugin into `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp`
- installs the self-contained server into `~/.local/share/gnome-builder-mcp/server`
- creates the launcher `~/.local/bin/gnome-builder-mcp`

Restart Builder after installing or changing the plugin:

```bash
flatpak kill org.gnome.Builder 2>/dev/null || true
flatpak run org.gnome.Builder --project /path/to/project
```

Point any MCP-capable agent (OpenCode, Claude Desktop, Cursor, etc.) at the stdio launcher:

```json
{
  "mcpServers": {
    "gnome-builder-mcp": {
      "command": "/home/<you>/.local/bin/gnome-builder-mcp",
      "args": []
    }
  }
}
```

OpenCode form (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "gnome-builder-mcp": {
      "type": "local",
      "command": ["/home/<you>/.local/bin/gnome-builder-mcp"],
      "enabled": true
    }
  }
}
```

The server speaks MCP over stdio only; stdout is reserved for protocol messages, logs go to stderr/state directory, and no network listener is opened.

## Install from git clone

Clone the public repository and install the plugin + build the server locally:

```bash
git clone https://github.com/Lurima12/gnome-builder-mcp.git
cd gnome-builder-mcp
./scripts/install.sh
cd mcp-server
npm ci
npm run build
```

`scripts/install.sh` copies `plugin/` into Builder's user plugin directory (idempotent; replaces old copies/symlinks). Restart Builder as shown above.

Register the built server in OpenCode (`~/.config/opencode/opencode.json`):

```json
{
  "mcp": {
    "gnome-builder-mcp": {
      "type": "local",
      "command": ["node", "/absolute/path/to/gnome-builder-mcp/mcp-server/dist/index.js"],
      "enabled": true
    }
  }
}
```

Generic MCP agent config:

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

Restart the agent after editing its MCP config.

Troubleshooting: if the server exits with `ERR_MODULE_NOT_FOUND` for `@modelcontextprotocol/sdk`, dependencies are missing — run `npm ci` in `mcp-server/` (or use the self-contained universal/`.mcpb` bundle, which includes `node_modules`).

## Uninstall

Universal bundle install:

```bash
~/.local/share/gnome-builder-mcp/uninstall.sh
```

This removes the plugin, installed server, and launcher.

Git clone / repository install:

```bash
./scripts/uninstall.sh
```

This removes the plugin directory. Restart Builder to unload the plugin. Delete `mcp-server/` and the agent config entry to remove the server.

## Configuration & approval modes

- Default `confirm_mode=server`: every mutating tool returns `approval_required` with `{approval_id, tool, preview, expires_at}` and executes nothing until `approval_apply {approval_id}`. `approval_discard` drops a pending approval; replays/unknown ids fail; drift returns `conflict`/`stale_edit` with zero changes.
- `confirm_mode=client` is explicit opt-in (config or `BUILDER_MCP_CONFIRM=client`): mutating tools execute directly and rely on the MCP client's approval prompt. `dry_run:true` still previews.
- Config file: `~/.config/gnome-builder-mcp/config.json` with `confirm_mode` and `approval_ttl_seconds` (default 120).
- Reads and navigation are free; writes/commands are gated. All paths are confined to the active project root (`not_in_project` on traversal/symlink escapes).

## Tool surface (67 tools)

- R1 lifecycle: `builder_status`, `builder_open_project` (starts Builder when closed).
- R2/R3/R5 project, buffers, diagnostics: `project_info`, `project_files`, `workbench_state`, `file_open`, `workbench_focus`, `buffer_list`, `buffer_read`, `diagnostics_get`.
- R4 editing/files (mutate): `buffer_apply_edits`, `buffer_save`, `buffer_save_all`, `buffer_reload`, `buffer_format`, `buffer_undo`, `buffer_redo`, `buffer_close`, `file_create`, `file_rename`, `file_delete`.
- R6 search & code intelligence: `files_find`, `project_search`, `symbols_get`, `lsp_hover`, `lsp_definition`, `lsp_code_actions`, `lsp_apply_action`, `lsp_rename`, `project_replace`.
- R7 build/run/jobs: `build_targets_list`, `build_start`, `build_clean`, `run_commands_list`, `run_start`, `jobs_list`, `job_read`, `job_cancel`.
- R8 terminal: `terminal_list`, `terminal_open`, `terminal_read`, `terminal_resize`, `terminal_input`, `terminal_close`.
- R9 git: `git_status`, `git_diff`, `git_log`, `git_branches`, `git_stage`, `git_unstage`, `git_commit`, `git_branch_create`, `git_switch_branch`, `git_push`.
- R10 debugger: `debug_state`, `debug_breakpoints_list`, `debug_breakpoint_set`, `debug_breakpoint_remove`, `debug_start`, `debug_control`, `debug_stack`.
- R11 settings/notifications: `settings_get`, `settings_set`, `notification_show`.
- R12 approval helpers: `approval_apply`, `approval_discard`, `approval_list`.

Full contracts are in `INTERFACE.md`; internals and verified APIs in `ARCHITECTURE.md`.

## Known gaps (Builder 50 limits)

- **Code actions / rename:** C has no code action provider, so `lsp_code_actions`/`lsp_apply_action` return `unsupported` for C. C's rename provider exists but needs the `clang-rename` binary, which is not in the Builder Flatpak, so `lsp_rename` returns `unsupported`; projects with an LSP rename provider work when the provider succeeds.
- **Hover/definition:** `lsp_hover`/`lsp_definition` expose symbol-resolver data (name, kind, declaration/header location), not raw LSP hover markdown. `symbols_get` project scope scans open buffers (no public project-wide symbol index in libide).
- **Debugger breakpoints:** `debug_breakpoint_set`/`remove` require an active debug session (Builder 50's cached-breakpoint add/remove API is private and not introspectable); breakpoints are session-local. The gdb debugger reports no display name, so the class name (`GbpGdbDebugger`) is used.
- **Build clean:** `build_clean` is project-wide; targeted clean returns `unsupported`.
- **Terminal:** `terminal_resize` is best-effort (Builder layout can re-assert its allocation); `terminal_open` starts `$SHELL -l` and inherits user startup files.
- **Git:** requires the project root to be inside a git worktree; subdirectory prefixes are supported. `git_push` needs an existing remote (no credential prompts; `GIT_TERMINAL_PROMPT=0`).
- **Settings:** only the fixed whitelist in `plugin/builder-mcp.js` is readable/writable; everything else returns `unsupported`.

## Checks & development

```bash
cd mcp-server
npm run typecheck
npm run build
npm test
```

Live checks (Builder open on a project; see script headers):

```bash
node scripts/smoke-reads.mjs PROGRESS.md
node scripts/smoke-mutate.mjs <sandbox-project>
node scripts/smoke-m3.mjs <meson-sandbox-with-hello-slow-chatty-fail>
node scripts/smoke-m4.mjs <project-root>
node scripts/smoke-m5.mjs <git-repo-with-origin-and-C-hello>
node scripts/bench-reads.mjs 40 PROGRESS.md
node scripts/bench-writes.mjs 40
```

`mcp-server/scripts/smoke-open-project.mjs` tests starting Builder when closed. `mcp-server/scripts/demo-workflow.mjs` runs the end-to-end workflow (open → inspect → edit/save → build → run/test → terminal → git commit) through the MCP stdio client. `mcp-server/scripts/demo-timer-app.mjs` is the CR-1 Timer validation trigger: it uses MCP to create/type-code/build/run the GTK 4 + Libadwaita + Rust Timer app in `../timer-app` and leaves it running (stop with `job_cancel`).

Development loop: edit `plugin/builder-mcp.js`, reinstall/copy the plugin (`./scripts/install.sh`) or keep a symlink to `plugin/` in Builder's user plugin dir, then restart Builder. Edit server TypeScript and run `npm run build`.

## Notes

- Personal tool for this machine; no distribution or upstream packaging. Builder is GPL-3.0-or-later with LGPL/MIT components; review licensing before sharing.
- Plugin ABI is pinned to Builder 50 (`X-Builder-ABI=50`); Builder 51+ requires rebuilding/retesting the plugin.
- The D-Bus bridge (`org.gnome.Builder.Mcp`) is session-local and same-user accessible; approval gating lives in the MCP server, not the plugin. Do not treat it as a security boundary against hostile local processes.
