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
