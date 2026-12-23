# CHANGELOG.md

All notable changes to this project are recorded here. Format follows Keep a Changelog; code releases use SemVer, docs use dated labels.

## [Unreleased]
### Added
- 2026-12-23 — Kickoff spec pack (`AGENTS.md`, `INTERFACE.md`, `ARCHITECTURE.md`, `CRITERIA.md`, `PROGRESS.md`, `CHANGELOG.md`) for the GNOME Builder MCP bridge.
  - Decisions K1–K8: full IDE scope, Builder plugin + TypeScript stdio MCP server, installed Flatpak 50 target, configurable confirmation modes, personal-first.
  - Requirement IDs R1–R12 and checks C1–C15 defined; milestones M0–M6 proposed.
- 2026-12-23 — M0.1: minimal GJS Builder plugin (`plugin/`) loads from Builder's user plugin dir and answers D-Bus `Ping` (`org.gnome.Builder.Mcp`). Install path decided (K9), D5 resolved, A2 verified.
- 2026-12-23 — M0.2: TypeScript MCP server (`mcp-server/`) with `builder_status` over D-Bus bridge; session-bus fallback and connect timeout; registered in OpenCode config.
- 2026-12-23 — M0.3: capability audit for R1–R11 recorded in `ARCHITECTURE.md`; D1–D4 decided/resolved; C15 baseline for `builder_status` and latency targets; config unit tests; MCP Inspector smoke; M0 complete.
- 2026-12-23 — M1: read-only core complete. Plugin bridge implements `Status`, `OpenProject`, `ProjectInfo`, `ProjectFiles`, `WorkbenchState`, `FileOpen`, `WorkbenchFocus`, `BufferList`, `BufferRead`, `DiagnosticsGet`; workaround for unsafe libide `ide_buffer_manager_find_buffer` via `foreach`; MCP server registers 10 tools (`builder_status`, `builder_open_project`, `project_info`, `project_files`, `workbench_state`, `file_open`, `workbench_focus`, `buffer_list`, `buffer_read`, `diagnostics_get`) with read/nav annotations, launcher startup polling, code-owned registry, mock-bridge tests, live smoke and latency benchmark. `invalid_params` added to INTERFACE error codes; `project_files` glob/depth and null diagnostic columns documented.
- 2026-12-23 — M2: safe editing complete. Server `ApprovalEngine` (server/client modes, single-use, TTL, discard/list, pending count), unified diff previews with truncation, state binding/drift checks, and 11 R4 mutation tools (`buffer_apply_edits/save/save_all/reload/format/undo/redo/close`, `file_create/rename/delete`); plugin adds buffer snapshot/guard/atomic edit/save/reload/format/undo/redo/close and file ops (project rename, clean-buffer close, symlink/traversal guards); fixed live `builder_open_project` GType call; 28 unit tests, live smoke (`smoke-mutate.mjs`) for C1–C7, and write latency benchmark (`bench-writes.mjs`).
