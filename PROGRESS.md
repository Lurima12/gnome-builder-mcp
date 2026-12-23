# PROGRESS.md — gnome-builder-mcp

```
STATE
milestone:      M0 done → M1 read-only core (not started)   updated: 2026-12-23   by: M0.3 done
done:           M0 feasibility spike: plugin loads + D-Bus ping; TS MCP builder_status (Inspector CLI + SDK client); capability audit; C15 baseline
in flight:      none
next:           M1.1 — shared tool registry + bridge methods for R1/R2 (builder_status enrichment, project_info, project_files, workbench_state)
blocked by:     none
```

## Summary
Goal: an AI agent (OpenCode first) controls a live GNOME Builder 50.0 Flatpak through a TypeScript stdio MCP server backed by an in-app plugin. The full IDE surface (R1–R12) is delivered in milestones; personal tool first.

## Milestones
| Milestone | Scope (R/C IDs) | Exit criteria | Status |
| --- | --- | --- | --- |
| M0 Feasibility spike | D1–D5, R1 skeleton | Plugin loads in installed Builder 50 from the user plugin dir; D-Bus ping works; TS MCP `builder_status` answers through OpenCode or MCP Inspector; libide capability audit for R1–R11 recorded; C15 baseline recorded. | **done** 2026-12-23 |
| M1 Read-only core | R1, R2, R3, R5 | Agent can open a project, inspect workbench, read files/buffers and diagnostics with no confirmations; read-side C6, C14 pass. | next |
| M2 Safe editing | R4, R12 | C1–C7 pass: previews, two-step apply, conflicts, undo; client mode works opt-in. | todo |
| M3 Build, run, terminal | R7, R8 | Jobs read via cursors; C12 holds; mutation checks pass. | todo |
| M4 Search & code intelligence | R6 | Read tools plus gated action/rename/replace; gaps recorded. | todo |
| M5 VCS, debugger, settings | R9, R10, R11 | Git state/actions work; debugger/settings coverage per audit; approved gaps listed. | todo |
| M6 Hardening & personal v0.1.0 | all R/C | Full OpenCode demo (open → inspect → edit/save → build → test → terminal → commit); install/uninstall scripts; README; all C checks. | todo |

## File map
Existing: `AGENTS.md`, `INTERFACE.md`, `ARCHITECTURE.md`, `CRITERIA.md`, `PROGRESS.md`, `CHANGELOG.md`.
Planned (confirm in M0): `plugin/`, `mcp-server/`, `shared/`, `scripts/`.

## Key decisions
| ID | Decision | By / date |
| --- | --- | --- |
| K1 | First-version scope is full IDE control: editor, build/run, terminal, search/LSP, Git, debugger, settings. | user, 2026-12-23 |
| K2 | Architecture: Builder plugin (GJS profile loaded from user plugin dir) + host TS MCP server; no fork. | user, 2026-12-23; install path refined in M0.1 |
| K3 | Target: installed Flatpak Builder 50.0 on this machine. | user, 2026-12-23 |
| K4 | Host server in TypeScript, stdio transport, OpenCode first. | user, 2026-12-23 |
| K5 | Reads/navigation free; writes/commands confirmed. Configurable: server-enforced two-step default or client-side approval. | user, 2026-12-23 |
| K6 | Personal tool first; no distribution/upstream packaging in v1. | user, 2026-12-23 |
| K7 | Internal bridge over session D-Bus; no extra Flatpak permissions needed. Verified in M0.1: sandbox owns `org.gnome.Builder.Mcp`. | technical, verified 2026-12-23 |
| K8 | Milestones M0–M6 and one-slice-first order. | approved by user, 2026-12-23 |
| K9 | Install plugin from user plugin dir `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp` (host); Flatpak extension not needed. | verified 2026-12-23 (D5 resolved) |

## Verification log
| Date | Check | Result |
| --- | --- | --- |
| 2026-12-23 | `flatpak info org.gnome.Builder` | 50.0 stable; runtime `org.gnome.Sdk/x86_64/50`. |
| 2026-12-23 | Flatpak metadata | Extension point `org.gnome.Builder.Plugin`; `merge-dirs=lib/gnome-builder/plugins`; session-bus allowed. |
| 2026-12-23 | libpeas/typelib/header probe | GJS loader only; `Ide-50.typelib`; headers present; 2762 exported `ide_*` symbols; SDK 50 lacks `gnome-builder-50.0.pc`. |
| 2026-12-23 | Builder 50 source (`ide-application-plugins.c`) | Plugin search path includes user data dir `gnome-builder/plugins` in Flatpak; GJS loader enabled when typelibs load; `X-Builder-ABI=50`; plugin enabled default `true`. |
| 2026-12-23 | M0.1 plugin install + Builder launch | GJS plugin loaded from `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp` (symlink to repo `plugin/`); log: `Loaded plugin "builder-mcp"`, `[builder-mcp] loaded plugin 0.0.1`, `exported /org/gnome/Builder/Mcp`. |
| 2026-12-23 | M0.1 D-Bus ping | `gdbus call ... Mcp1.Call Ping '{}'` → `{"ok":true,"result":{"pong":true,"plugin_version":"0.0.1","protocol":1}}`; unknown method → `{"ok":false,"error":{"code":"unsupported",...}}`. |
| 2026-12-23 | M0.2 Node 26 + `dbus-next` probe | `dbus-next` 0.10.2 talks to plugin and maps missing service to `ServiceUnknown`; MCP SDK 1.32.3 on Node 26 works. |
| 2026-12-23 | M0.2 MCP smoke (stdio client) | `tools/list` → `builder_status[read]`; `connected:true`, plugin 0.0.1, protocol 1, mode server. With `BUILDER_MCP_CONFIRM=client` → mode client; invalid value falls back to server. |
| 2026-12-23 | M0.2 MCP Inspector 2.20.0 CLI | `--cli node dist/index.js --method tools/list` shows `builder_status` with readOnlyHint; `--method tools/call --tool-name builder_status` returns `connected:true`, plugin 0.0.1, protocol 1. |
| 2026-12-23 | M0.2 unit tests | `npm test` (tsx --test): 4 pass for config defaults, file/env precedence, invalid-value fail-closed. |
| 2026-12-23 | M0.2 failure path | Dead D-Bus socket → `connected:false`, `code:not_connected` after 2 s connect timeout; server recovers (no restart). Discovered: MCP client strips `DBUS_SESSION_BUS_ADDRESS`; server now falls back to `$XDG_RUNTIME_DIR/bus`. |
| 2026-12-23 | M0.3 capability audit (Builder 50.0 source + installed headers) | Every R group has public libide entry points except noted gaps: R6 search results are opaque and LSP clients are plugin-owned (project search/symbols may be plugin-side); R9 stage/commit/diff/log not in IdeVcs → use `git` in project root; R10 session start via debugger run tool to confirm in M5. Table in `ARCHITECTURE.md`. |
| 2026-12-23 | M0.3 C15 baseline (`mcp-server/scripts/bench-status.mjs`, 40 calls, 35 warm) | `builder_status`: run 1 median 5.6 ms / p95 8.5 ms / max 9.9 ms; run 2 median 4.6 ms / p95 7.2 ms / max 8.7 ms. |

## Assumptions (confirm by / milestone)
| Assumption | Confirm by |
| --- | --- |
| A1 OpenCode is the first MCP client and can launch local stdio servers. | M0 |
| A2 Builder loads a GJS plugin from the user plugin directory without forking or adding permissions. **Verified 2026-12-23 (M0.1).** | done |
| A3 Node 26 runs the TypeScript MCP SDK and a D-Bus client on this machine. **Verified 2026-12-23 (M0.2).** | done |
| A4 libide public APIs cover terminal and debugger control; otherwise gaps are reported before any fallback. Partly verified 2026-12-23: APIs exist (D3/D4); runtime use confirmed M3/M5. | in progress |
| A5 Builder CLI/D-Bus opens a project in the running instance. | M0/M1 |
| A6 Personal use only; a license for future sharing is chosen later. | M6 |

## Open questions / known issues
- No blocking questions; M0 may surface scope gaps (D3/D4) that need a user decision.
- Builder docs mention Python plugins, but the Flatpak ships only the GJS loader; C loader support is unverified.
- Plugin ABI is pinned to Builder 50; Builder upgrades break it until rebuilt.
- Session bus is same-user accessible; the approval gate is not a defense against hostile local processes.

## Build / run / review
Plugin dev: repo `plugin/` symlinked to `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp`; restart Builder to reload. Start: `flatpak run org.gnome.Builder` (optionally `--project <dir>`).
Server: `cd mcp-server && npm install && npm run build`; run `node dist/index.js` (stdio). Checks: `npm run typecheck`, `npm test`, `node scripts/bench-status.mjs`. Registered in OpenCode config `~/.config/opencode/opencode.json` as `gnome-builder-mcp` (takes effect after OpenCode restart; backup saved beside it).
Inspector smoke: `npx -y @modelcontextprotocol/inspector --cli node dist/index.js --method tools/call --tool-name builder_status` (run from `mcp-server/`).

## Measurements (C15)
Measured 2026-12-23 (M0.3), `builder_status` via stdio MCP client → D-Bus → plugin, 40 calls (35 warm): median 4.6–5.6 ms, p95 7.2–8.5 ms.
Targets set before M1: MCP read calls median ≤ 100 ms / p95 ≤ 250 ms; `builder_status` median ≤ 50 ms / p95 ≤ 150 ms; `buffer_apply_edits` median ≤ 200 ms / p95 ≤ 500 ms; `diagnostics_get` median ≤ 150 ms / p95 ≤ 400 ms.
Not yet baselined (tool does not exist): `buffer_read`, `buffer_apply_edits`, `diagnostics_get` — measured in M1/M2 against the targets above; re-checked at M6.

## Credits
GNOME Builder / libide (GNOME; GPL-3.0-or-later with LGPL/MIT components). No external assets yet.
