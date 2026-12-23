# PROGRESS.md — gnome-builder-mcp

```
STATE
milestone:      M5 VCS, debugger, settings (done)   updated: 2026-12-23   by: M5 verified
done:           M0 spike; M1 read-only core (4c35b74); M2 safe editing (de845c6); M3 build/run/terminal (a0004a4); CR-2 docs rule (dcd9156); M4 R6 code intelligence (22ff8fb); M5 R9/R10/R11 git, debugger, settings/notifications, 44 tests, live smoke, docs
in flight:      none (M5 committed with this change)
next:           M6 hardening & personal v0.1.0: all C checks, full OpenCode workflow demo, install/uninstall scripts, README, gap review, then CR-1 Timer app validation
blocked by:     none
```

## Summary
Goal: an AI agent (OpenCode first) controls a live GNOME Builder 50.0 Flatpak through a TypeScript stdio MCP server backed by an in-app plugin. The full IDE surface (R1–R12) is delivered in milestones; personal tool first.

## Milestones
| Milestone | Scope (R/C IDs) | Exit criteria | Status |
| --- | --- | --- | --- |
| M0 Feasibility spike | D1–D5, R1 skeleton | Plugin loads in installed Builder 50 from the user plugin dir; D-Bus ping works; TS MCP `builder_status` answers through OpenCode or MCP Inspector; libide capability audit for R1–R11 recorded; C15 baseline recorded. | **done** 2026-12-23 |
| M1 Read-only core | R1, R2, R3, R5 | Agent can open a project, inspect workbench, read files/buffers and diagnostics with no confirmations; read-side C6, C14 pass. | **done** 2026-12-23 |
| M2 Safe editing | R4, R12 | C1–C7 pass: previews, two-step apply, conflicts, undo; client mode works opt-in. | **done** 2026-12-23 |
| M3 Build, run, terminal | R7, R8 | Jobs read via cursors; C12 holds; mutation checks pass. | **done** 2026-12-23 |
| M4 Search & code intelligence | R6 | Read tools plus gated action/rename/replace; gaps recorded. | **done** 2026-12-23 |
| M5 VCS, debugger, settings | R9, R10, R11 | Git state/actions work; debugger/settings coverage per audit; approved gaps listed. | **done** 2026-12-23 |
| M6 Hardening & personal v0.1.0 | all R/C | Full OpenCode demo (open → inspect → edit/save → build → test → terminal → commit); install/uninstall scripts; README; all C checks. | todo |

## File map
Existing: `AGENTS.md`, `INTERFACE.md`, `ARCHITECTURE.md`, `CRITERIA.md`, `PROGRESS.md`, `CHANGELOG.md`; `plugin/` (GJS addin + bridge); `mcp-server/` (`src/`, `test/`, `scripts/`). `shared/` not used: registry lives at `mcp-server/src/registry.ts`. `scripts/` (install/uninstall) planned M6.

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
| CR-1 | User wish (2026-12-23): after M3–M6 are complete, use the MCP to build, run and control a modern simple GTK + Libadwaita + Rust Timer app; MCP trigger auto-opens/runs the app and can type code/control it. Not started before M6. Cost: post-M6 validation demo; affects R1–R12 demo, C1–C5, C12. Approved: yes (user). | user, 2026-12-23 |
| CR-2 | User rule (2026-12-23): tighten routine documentation updates and checkpoint behavior — live STATE checkpoint, immediate verification logging, same-change doc ownership, resume verification against repo state, pack line-budget check, evidence before done. Cost: process only; affects AGENTS.md rules and every R/C evidence trail. Approved: yes (user). | user, 2026-12-23 |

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
| 2026-12-23 | M1.1 plugin bridge methods (live Builder 50) | `Status`, `ProjectInfo`, `ProjectFiles`, `WorkbenchState`, `FileOpen`, `WorkbenchFocus`, `BufferList`, `BufferRead`, `DiagnosticsGet` respond over D-Bus; path escape (`../`, absolute outside root, symlink) returns `not_in_project`; missing → `not_found`; bad glob depth/range → `invalid_params`/`invalid_range`; unknown method → `unsupported`. |
| 2026-12-23 | M1.1 crash isolation (`buffer_read` ×40) | First run killed Builder after ~14 calls (`Releasing IdeBuffer`). Root cause in libide 50: `ide_buffer_manager_find_buffer` is annotated transfer-full but returns a borrowed pointer, so GJS unrefs open buffers. Plugin now finds buffers via `ide_buffer_manager_foreach` + path match; 40× status + 40× `buffer_read` + 40× `diagnostics_get` completed with Builder alive. |
| 2026-12-23 | M1.1 typecheck + unit tests | `npm run typecheck` clean; `npm test` 18 pass: config 4, registry 4 (matches INTERFACE.md tables incl. M1 slice = 10 tools), tools 10 (stdio in-memory client, mock bridge: status connected/disconnected, open_project running/start-poll/failure, param forwarding, error mapping, annotations). |
| 2026-12-23 | M1.1 live smoke (`scripts/smoke-reads.mjs PROGRESS.md`) | `tools/list` 10; connected true; project `gnome-builder-mcp`; `project_files` 6 md files at depth 1; `file_open` opens + `workbench_focus` true; `buffer_list` 1; `buffer_read` source `buffer` `"# PROG"`, disk fallback `AGENTS.md` source `disk` `"# AGAN"`; `diagnostics_get` file count 0, all open buffers count 0; escapes return `not_in_project`. |
| 2026-12-23 | M1.1 live start (`scripts/smoke-open-project.mjs`, Builder closed) | `builder_open_project` returned `opened:true`, `already_open:true`, `started_builder:true` in 2144 ms; subsequent direct `Status` reachable. |
| 2026-12-23 | M1.1 read benchmark (`scripts/bench-reads.mjs 40 PROGRESS.md`, 35 warm each) | `builder_status` median 2.6 / p95 4.8 / max 6.5 ms; `buffer_read` median 3.4 / p95 5.9 / max 7.6 ms; `diagnostics_get` median 2.7 / p95 4.4 / max 5.7 ms. All within M1 targets. |
| 2026-12-23 | M2.1 approval/diff/R4 server + plugin bridge methods | `src/{approval,diff,errors}.ts`, `src/tools/{fsbinding,mutate,r4,approval}.ts`, updated `register.ts`/`status.ts`; plugin adds `BufferSnapshot/ApplyEdits/Save/Reload/Format/Undo/Redo/Close/FileCreate/FileRename/FileDelete`; `builder_status.pending_approvals` is live; `builder_open_project` clears pending and was fixed for live GType (`Ide.PrimaryWorkspace.$gtype`). |
| 2026-12-23 | M2.1 typecheck + unit tests (`npm run typecheck && npm run build && npm test`) | Clean; 28 pass: config 4, approval/diff 2, registry 5, tools 10, mutations 7. Covers C1 all R4 tools zero changes, C2 single-use/replay/expiry/discard/list/pending, C3 preview truthfulness, C4 stale_edit/conflict zero writes + failed multi-edit unchanged, C5 client mode direct/dry_run, C6 traversal/symlink escapes, project switch, preview truncation, registry M2 slice. |
| 2026-12-23 | M2 live smoke (`scripts/smoke-mutate.mjs <sandbox>`, Builder 50 + plugin) | 24 tools. Server mode: proposal changes nothing; multi-edit diff 2/2 matches apply; editing never saves; replay `not_found`; undo restores original for whole multi-edit, redo restores; drift `stale_edit` zero writes; failed multi-edit `invalid_range` unchanged; save writes disk dirty false; reload preview+apply; save_all 2 dirty buffers; clang-format fallback formatted C (options 8/space); close dirty discarded+unloaded; file_create/rename/delete previews match disk; delete clean open buffer closes+deletes; discard no write; `../` and symlink escapes `not_in_project`; existing create/rename dest `conflict`; file drift `conflict`; pending 0. TTL=1s config expiry `approval_expired`. Client mode direct apply + dry_run preview. Builder log: no JS errors/criticals. |
| 2026-12-23 | M2 live open-project + M1 read regression | `builder_open_project` from running Builder opened repo (`opened:true, already_open:false`); `scripts/smoke-reads.mjs PROGRESS.md` passed (24 tools, 6 md files, buffer/disk reads, diagnostics, escapes). |
| 2026-12-23 | M2 C15 write benchmark (`scripts/bench-writes.mjs 40`, 35 warm, 2 runs) | client-mode direct `buffer_apply_edits`: median 11.6/11.5 ms, p95 30.2/15.1 ms, max 30.6/15.3 ms; server-mode pair (`buffer_apply_edits`+`approval_apply`): median 17.0/16.8 ms, p95 22.8/21.2 ms; propose median 6.5/7.1 ms, apply median 10.7/9.9 ms. All under target median ≤200 / p95 ≤500 ms. |
| 2026-12-23 | M3.1 typecheck + unit tests (`npm run typecheck && npm run build && npm test`) | Clean; 34 pass: config 4, approval/diff 2, registry 6 (M3 slice = 13 tools), tools 10, mutations 7, M3 5. Covers R7/R8 read/nav forwarding, build/run/cancel/terminal previews and C1–C5 (zero side effects on proposal, single-use apply, preview truthfulness, drift conflict, client mode), cursor chunking/dropped flags, job/terminal scoping, error mapping, annotations. |
| 2026-12-23 | M3 live smoke (`scripts/smoke-m3.mjs /home/amr/.../m3-live-sandbox`, Builder 50 + plugin) | 38 tools. Rebuild job `succeeded` (5946 bytes, 6 chunks, apply 9.5 ms, `builder_status` 3.9 ms during build, `jobs.active` live). Targets `chatty,fail,hello,slow`, 1 config; 4 run commands, default `hello@exe`. Targeted `hello` build ok; target clean `unsupported`; project clean + rebuild ok. Run `hello` with install-before-run: `hello from builder`, exit 0, 3 chunks of ≤8 bytes. Second MCP server saw running `slow` job; cancel → `cancelled`; cancel again → `conflict`; early output captured. `fail` exit 3 + stderr `failing on purpose`. `chatty` 1,440,000 bytes; ring trimmed 391,424 (`dropped:true`, tail read ok). Terminal: open `sub` cwd, resize 120x35, input `echo TERMINAL_OK` + incremental `echo SECOND_OK` (no repeat), cwd drift `cd ..` → stale input `conflict` with no `STALE` sent, escape cwd `not_in_project`, close ended shell pid + list 0 + read `not_found`. Project switch marked active job `interrupted`. Final pending 0, active jobs 0. Builder log: no JS errors/criticals. |
| 2026-12-23 | M3 C12/C15 latency | `builder_status` during rebuild 3.9 ms, during run 6.6 ms; build apply 9.5 ms, run apply 8.8 ms; all MCP calls returned without waiting for job completion. Well within read/write targets. |
| 2026-12-23 | CR-2 docs rule added | `AGENTS.md` gains Checkpoint & documentation discipline (6 rules); CR-2 logged in PROGRESS/CHANGELOG; `wc -l` pack = 485 total, max file 144 ≤150. |
| 2026-12-23 | M4.1 typecheck + unit tests (`npm run typecheck && npm run build && npm test`) | Clean; 40 pass: config 4, approval/diff 2, registry 7 (M4 slice = 9 tools), tools 10, mutations 7, M3 5, M4 5. Covers R6 read forwarding/hover/definition transforms/unsupported mapping, C1 zero side effects for `lsp_apply_action`/`lsp_rename`/`project_replace`, C2 single-use/replay/discard, C3 truthful previews, C4 drift conflict zero writes, C5 client mode + dry_run. |
| 2026-12-23 | M4 live smoke (`scripts/smoke-m4.mjs /home/amr/.../m3-live-sandbox`, Builder 50 + plugin) | 47 tools. `files_find` main.c (2 matches/7 scanned); `project_search` literal + regex + glob (4 files scanned), no matches, `../` escapes `not_in_project`. `symbols_get` main function via `IdeClangSymbolResolver`, query filter, project scope open buffers, non-open `not_found`. `lsp_hover` printf header `/run/host/usr/include/stdio.h`, main symbol; `lsp_definition` main location. `lsp_code_actions`/`lsp_apply_action` `unsupported` (no C code action provider); `lsp_rename` `unsupported` (`clang-rename` missing in Flatpak). `project_replace`: dry-run no write, literal preview matches apply (3 replacements), replay `not_found`, regex capture `item(\d)`→`thing$1`, drift `conflict` with zero overwrite, no matches `not_found`, `max_replacements` guard; pending 0; Builder log no JS errors/criticals. |
| 2026-12-23 | M5.1 typecheck + unit tests (`npm run typecheck && npm run build && npm test`) | Clean; 44 pass: config 4, approval/diff 2, registry 8 (M5 slice = 20 tools), tools 10, mutations 7, M3 5, M4 5, M5 3. Covers R9 reads/mutations on a real temp git repo (stage/unstage/commit/branch/switch/push to bare remote, path escape), R9 C1–C5 previews/drift/client mode, R10/R11 read/nav forwarding and C1–C5 for debug_breakpoint_set/remove, debug_start, debug_control, settings_set with mock bridge. |
| 2026-12-23 | M5 live smoke (`scripts/smoke-m5.mjs /home/amr/.../m5-live-sandbox`, Builder 50 + plugin) | 67 tools. Git: clean status main/origin/main, branches/log, `../` `not_in_project`; untracked detected; stage dry-run/proposal staged nothing, apply staged + diff, replay `not_found`; unstage; commit drift `conflict` with HEAD unchanged, apply committed (`add scratch`), replay `not_found`; branch create/switch, push to bare remote verified by remote rev-parse, switch back main. Settings: get whitelisted value, non-whitelisted `unsupported`, dry-run preview, second client-mode server changed value → drift `conflict`, apply + verify + restore; notification shown. Debugger: inactive state/stack, breakpoint set inactive `unsupported`; enable `insert-breakpoint-at-main`, `debug_start` stops at main, breakpoint set `main.c:6`, duplicate `conflict`, continue hits breakpoint (stack frame main.c:6, locals/params arrays), step_over, breakpoint remove by id, stop; restore setting. Direct plugin probe also verified pause/interrupt + paused state. Pending 0; Builder log no JS errors/criticals. |

## Assumptions (confirm by / milestone)
| Assumption | Confirm by |
| --- | --- |
| A1 OpenCode is the first MCP client and can launch local stdio servers. | M0 |
| A2 Builder loads a GJS plugin from the user plugin directory without forking or adding permissions. **Verified 2026-12-23 (M0.1).** | done |
| A3 Node 26 runs the TypeScript MCP SDK and a D-Bus client on this machine. **Verified 2026-12-23 (M0.2).** | done |
| A4 libide public APIs cover terminal and debugger control; otherwise gaps are reported before any fallback. **Verified 2026-12-23: terminal M3; debugger M5 (breakpoints active-session only, gap recorded in INTERFACE).** | done |
| A5 Builder CLI/D-Bus opens a project in the running instance. **Verified 2026-12-23 (M1.1): `OpenProject` in running instance; server launches Flatpak `--project` when closed and polls `Ping`.** | done |
| A6 Personal use only; a license for future sharing is chosen later. | M6 |

## Open questions / known issues
- No blocking questions for M5. D4 debugger runtime wiring still to confirm in M5.
- M4 gaps (live-verified): C has no code action provider; C rename provider exists but `clang-rename` is absent from the Builder Flatpak, so `lsp_rename` returns `unsupported`; `lsp_hover`/`lsp_definition` expose symbol-resolver data, not raw LSP payloads; `symbols_get` project scope scans open buffers (no public project-wide symbol index in libide).
- M5 gaps (live-verified): `debug_breakpoint_set`/`remove` work only during an active debug session because Builder 50's `_ide_debug_manager_add_breakpoint/remove_breakpoint` are private (not in typelib); breakpoints are session-local; gdb debugger `get_display_name` is null so `debugger` reports the class name (`GbpGdbDebugger`); R9 git tools require the project root inside a git worktree (subdirectory prefix supported).
- `terminal_resize` sets the VTE grid via `set_size`, but Builder's layout can re-assert its allocation on later redraw; `terminal_input` waits 400 ms after resize to avoid a VTE reflow race.
- `terminal_open` starts `$SHELL -l`; user `.bashrc` prints `sh: npm: command not found` in the Flatpak login environment (harmless, host nvm not loaded).
- Builder docs mention Python plugins, but the Flatpak ships only the GJS loader; C loader support is unverified.
- Plugin ABI is pinned to Builder 50; Builder upgrades break it until rebuilt.
- Session bus is same-user accessible; the approval gate is not a defense against hostile local processes.
- Builder 50 `ide_buffer_manager_find_buffer` is unsafe from GJS (transfer-full annotation on borrowed pointer); plugin uses `foreach` lookup — do not reintroduce.
- In this project `IdeBuildManager.list_targets_async` returned null, so `project_info` reports build system `fallback`; check in M3.
- `diagnostics_get` columns are null when the provider reports none (codespell); `wait_ms` may wait the full timeout even when `fresh` is already true (observed 1191 ms for 1200 ms).
- `buffer_close`/open-buffer `file_delete` close pages with `force_close`, release JS page/buffer wrappers, call `system.gc()` and wait for buffer unload; manually destroying the `IdeObjectBox` while a page wrapper lived caused double-dispose criticals — do not reintroduce.
- `buffer_format` live check covered whole-buffer formatting (selection uses the same `format_selection_async` path; not separately exercised).

## Build / run / review
Plugin dev: repo `plugin/` symlinked to `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp`; restart Builder to reload. Start: `flatpak run org.gnome.Builder` (optionally `--project <dir>`).
Server: `cd mcp-server && npm install && npm run build`; run `node dist/index.js` (stdio). Checks: `npm run typecheck`, `npm test`, live `node scripts/smoke-reads.mjs PROGRESS.md`, live M2 `node scripts/smoke-mutate.mjs <project-root>` (project open in Builder; scratch files cleaned), live M3 `node scripts/smoke-m3.mjs <project-root>` (Meson project with `hello`, `slow`, `chatty`, `fail` executables open in Builder), live M4 `node scripts/smoke-m4.mjs <project-root>` (project open in Builder; scratch files cleaned), live M5 `node scripts/smoke-m5.mjs <project-root>` (git repo with origin remote and C/hello default run command open in Builder), start test `node scripts/smoke-open-project.mjs` (Builder closed), latency `node scripts/bench-reads.mjs 40 PROGRESS.md`, write latency `node scripts/bench-writes.mjs 40`. Registered in OpenCode config `~/.config/opencode/opencode.json` as `gnome-builder-mcp` (takes effect after OpenCode restart; backup saved beside it).
Inspector smoke: `npx -y @modelcontextprotocol/inspector --cli node dist/index.js --method tools/call --tool-name builder_status` (run from `mcp-server/`).

## Measurements (C15)
Measured 2026-12-23 (M0.3), `builder_status` via stdio MCP client → D-Bus → plugin, 40 calls (35 warm): median 4.6–5.6 ms, p95 7.2–8.5 ms.
Targets set before M1: MCP read calls median ≤ 100 ms / p95 ≤ 250 ms; `builder_status` median ≤ 50 ms / p95 ≤ 150 ms; `buffer_apply_edits` median ≤ 200 ms / p95 ≤ 500 ms; `diagnostics_get` median ≤ 150 ms / p95 ≤ 400 ms.
M1.1 measured 2026-12-23 via stdio MCP client → D-Bus → plugin, 40 calls (35 warm) (`scripts/bench-reads.mjs`): `builder_status` median 2.6 ms / p95 4.8 ms; `buffer_read` median 3.4 ms / p95 5.9 ms; `diagnostics_get` median 2.7 ms / p95 4.4 ms. All meet the targets above.
M2.2 measured 2026-12-23 (`scripts/bench-writes.mjs 40`, 35 warm, 2 runs): client-mode direct `buffer_apply_edits` median 11.6/11.5 ms, p95 30.2/15.1 ms; server-mode proposal+`approval_apply` pair median 17.0/16.8 ms, p95 22.8/21.2 ms. Meets `buffer_apply_edits` median ≤200 ms / p95 ≤500 ms; all re-checked at M6.

## Credits
GNOME Builder / libide (GNOME; GPL-3.0-or-later with LGPL/MIT components). No external assets yet.
