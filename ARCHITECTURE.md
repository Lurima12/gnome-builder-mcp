# ARCHITECTURE.md — live Builder plugin + host MCP server

## Verified environment (checked 2026-12-23 on this machine)
| Fact | Status |
| --- | --- |
| Installed app | `org.gnome.Builder` 50.0, branch stable, system Flatpak; runtime `org.gnome.Sdk/x86_64/50`; SDK 50 installed; `org.flatpak.Builder` installed. |
| App permissions | Flatpak metadata grants `session-bus`, `system-bus`, `host` filesystem, `devel`; no network listener needed. |
| Extension point | `[Extension org.gnome.Builder.Plugin]`: `directory=extensions`, `merge-dirs=lib/gnome-builder/plugins`, `version=stable`, `subdirectories=true`, `add-ld-path=lib`. |
| Plugin runtime | `libpeas-2` present; `loaders/` contains only `libgjsloader.so`; app has `gjs`; `Ide-50.typelib` exists. Docs mention C/Vala/Python plugins, partly outdated versus shipped loaders. |
| libide surface | Headers under `.../include/gnome-builder-50/libide/{core,code,gui,foundry,projects,editor,search,vcs,terminal,debugger,lsp,...}`; binary exports 2762 `ide_*` symbols. Confirmed public APIs for workbench, buffers, diagnostics, build manager, run manager, search engine, VCS, debug manager. |
| SDK dev files | `gnome-builder-50.0.pc` exists only in the app bundle (`prefix=/app`), not found in `org.gnome.Sdk/x86_64/50`. |
| CLI | `gnome-builder --help` supports `-p/--project`, `--clone`, `-e`, `-g`, `--preferences`, `--index`. |
| Session bus | D-Bus name `org.gnome.Builder` is activatable on the session bus. |
| User plugins (verified M0.1) | Builder 50 source adds `$XDG_DATA_HOME/gnome-builder/plugins` (= `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins` on host) to the Peas search path; a GJS plugin there loaded successfully and owned `org.gnome.Builder.Mcp` from inside the sandbox. |

Resolved in M0: plugin install path = user plugin dir (no Flatpak extension needed); sandbox ownership of `org.gnome.Builder.Mcp`; Node 26 runs MCP SDK 1.32.3 + `dbus-next` 0.10.2 (D2); MCP client strips `DBUS_SESSION_BUS_ADDRESS`, so the server falls back to `$XDG_RUNTIME_DIR/bus` with a 2 s connect timeout. GJS API reachability above the ping is expected from the public headers/GIR but still confirmed per tool in its milestone.

Verified at runtime in M1 (GJS, Builder 50.0): `Ide.Application.get_active_workbench()`, `workbench.open_at_async(file, hint, line, offset, flags, Panel.Position, cancellable, cb)` (`hint` `"editorui"`, non-null `Panel.Position`), `IdeWorkbench.get_project_info`, `IdeWorkspace` pages/panels, `IdeBufferManager.foreach`, `IdeBuffer` content/iter/change count/state, `IdeDiagnosticsManager.from_context().get_diagnostics_for_file/for_buffer`; `IdeBuildManager.list_targets_async` returns null (project reports build system `fallback`). Diagnostics may carry no column (codespell) → `column: null`. `BufferRead` uses live buffers when open via `foreach` lookup and reads disk otherwise without opening pages; the server runs `flatpak run org.gnome.Builder --project <abs>` and polls `Ping` when `OpenProject` reports `not_connected`.
Verified at runtime in M2 (GJS, Builder 50.0): `BufferSnapshot` (change count, SHA-256 content hash, dirty/changed_on_disk, selection, `get_can_undo`/`get_can_redo`, formatter availability/options), batch GtkTextBuffer edits inside `begin_user_action`/`end_user_action`, `IdeEditorPage.save_async`/`discard_changes_async`, `Ide.Buffer.format_selection_async` + `Ide.FormatterOptions` (GNU fallback clang-format worked), page `force_close` + drop JS wrappers + `system.gc()` + wait for buffer unload (no criticals), `Ide.Project.rename_file_async`, `Gio.File.create/delete`. `builder_open_project` in a running Builder needs `Ide.PrimaryWorkspace.$gtype`; passing numeric `0` / `G_TYPE_NONE` fails GJS GType checks. `ide_buffer_save_file_async` has an out-param; save uses the editor page path instead.
Verified at runtime in M3 (GJS, Builder 50.0): `IdeBuildManager.build_async/rebuild_async/clean_async(Ide.PipelinePhase.BUILD, targets, null, cb)` with `IdePipeline.add_log_observer(cb)` (1 arg; remove with returned id), `IdeRunManager` command discovery + `Ide.RunContext` + `cmd.prepare_to_run(rc, ctx)` + `IdeSubprocessLauncher` pipes (`STDOUT_PIPE|STDERR_PIPE|STDIN_PIPE`), project `install-before-run` setting, direct `Ide.TerminalPage` construction with `Ide.RunCommand` (`argv=[shell,'-l']`, `setenv('PROMPT_COMMAND', OSC 7 cwd)`) + `Ide.TerminalLauncher.new(ctx, cmd)` + `ws.add_page`, VTE `feed_child(Uint8Array)` / `get_text_format(Vte.Format.TEXT)`. `build_clean` is project-wide only (pipeline clean has no target arg); `terminal.set_size` is re-asserted by Builder's layout, so `terminal_input` waits briefly after a resize to avoid a VTE reflow race. Job monitor timer marks running jobs `interrupted` on project switch; job/terminal output ring buffers use absolute byte cursors. CR-1 fix: run contexts call `runContext.push_host()` before `cmd.prepare_to_run` so host tools (cargo etc.) execute via `flatpak-spawn --host` like Builder's host runtime; bridge default call timeout is 15 s (project open/build-start can exceed 5 s while Builder introspects targets).
Verified at runtime in M4 (GJS, Builder 50.0): `IdeBuffer.get_symbol_resolvers` (returns array; last-to-first fallback), `IdeSymbolResolver.get_symbol_tree_async/finish` (`IdeClangSymbolResolver` worked; other resolvers returned unsupported/no index), `IdeSymbolTree.get_n_children/get_nth_child` + `IdeSymbolNode.get_location_async/finish`, `IdeBuffer.get_symbol_at_location_async/finish` → `IdeSymbol` name/kind/location/header_location (hover/definition), `IdeBuffer.get_code_action_provider` (false for C → `unsupported`), `IdeBuffer.get_rename_provider` (clang provider exists but spawns missing `clang-rename` → `unsupported`), `ide_buffer_code_action_query_async` + `IdeCodeAction.execute_async` wired for providers that exist. Search/replace are plugin-side async chunked scans (`IdeSearchEngine` results are opaque); workspace refactors return per-file `after_text` plans, server builds unified diffs and re-validates hashes, plugin rewrites atomically with rollback and reloads clean open buffers.
Verified at runtime in M5 (GJS + host Node, Builder 50.0): `IdeDebugManager.from_context`/`get_debugger/get_active/get_breakpoints_for_file/supports_language`, `Ide.RunManager.set_run_tool_from_plugin_info(Peas.Engine.get_default().get_plugin_info('debuggerui'))` + `run_async` for debug start (returns once debugger active; gdb `get_display_name` is null → constructor name fallback), `Ide.Debugger.list_breakpoints_async/insert_breakpoint_async/remove_breakpoint_async/move_async/interrupt_async`, `list_frames_async/list_locals_async/list_params_async`, `Ide.DebuggerBreakpoint` setters, `Ide.RunManager.cancel` for stop. Breakpoints add/remove work only while a session is active because `_ide_debug_manager_add_breakpoint/remove_breakpoint` are private (not in typelib); `insert-breakpoint-at-main` pauses at main. `Ide.Settings` via `ctx.ref_settings` for relocatable project/debug schemas + `Gio.Settings` for global editor/terminal schemas (whitelist in plugin); `Ide.Notification` set fields + `attach(ctx)` + `withdraw_in_seconds`. R9 runs host `git` CLI from the MCP server (no shell; project subdirectory prefix via `--show-prefix`; no libide VCS stage/commit/diff/log APIs).

## Capability audit (M0.3, from Builder 50.0 source + installed public headers)
| Req | Public libide surface found | Status / risk |
| --- | --- | --- |
| R2 | `ide_workbench_get_project_info`, `ide_workbench_get_current_workspace`, `ide_workspace_foreach_page`, `ide_workbench_open_async`, `ide_context_ref_workdir`; `IdeProjectInfo` fields | covered; `project_files` via Gio inside root |
| R3 | `ide_buffer_manager_foreach/find_buffer`, `ide_buffer_dup_content`, `ide_buffer_get_change_count`, `changed_on_volume`, `get_read_only`, `get_language_id` | covered; **use `foreach`**: `find_buffer` is annotated transfer-full but returns a borrowed pointer, so GJS unrefs and destroys live buffers (Builder crash, reproduced M1.1); reads never open pages |
| R4 | `IdeTextEdit` + `ide_buffer_manager_apply_edits_async` (auto-saves → **not used**), GtkTextBuffer edits on `IdeBuffer`, `IdeEditorPage.save_async`/`discard_changes_async`, `Ide.Buffer.format_selection_async` + `Ide.FormatterOptions`, undo/redo, page `force_close`, `Ide.Project.rename_file_async`; file ops via Gio | covered and verified live M2; server previews/diffs, plugin re-validates expected change count/hash/text before writing; dirty open buffers block rename/delete |
| R5 | `ide_diagnostics_manager_get_diagnostics_for_file/get_busy/rediagnose` + change signals | covered |
| R6 | `ide_search_engine_search_async` returns opaque `IdeSearchResult`s; `ide_buffer_get_symbol_resolvers` + `IdeSymbolResolver` lookup; `ide_buffer_code_action_query_async` + `IdeCodeAction.execute_async`; `ide_buffer_get_rename_provider`; `ide_lsp_client_call_async` but clients are owned by private language plugins | partial, verified live M4: plugin-side `files_find`/`project_search`/`project_replace`; symbols/hover/definition via symbol resolver (clang live); code actions via buffer provider (none for C); rename via rename provider (needs missing `clang-rename`); gaps listed in INTERFACE |
| R7 | `ide_build_manager_{list_targets,build,rebuild,clean,cancel}_async`, `ide_run_manager_{list_commands,run,cancel}_async`, `IdeRunCommand` argv/cwd; `IdeBuildLog` exists | covered and verified live M3; build/rebuild/target, project-wide clean, run commands + install-before-run, log observer + ring cursors |
| R8 | `IdeTerminalPage` (`get_terminal` → `IdeTerminal` extends VteTerminal, `get_pty`, `has_exited`, `feed`); VTE exports `feed_child`, `get_text_format`, `get_text_range_format`; workspace actions `terminal-in-pipeline`, `terminal-in-runtime` | covered and verified live M3; direct `TerminalPage` open/read/input/resize/close; cwd tracked via OSC 7 |
| R9 | `IdeVcs` list_status/branches/tags/push/switch; no stage/commit/diff/log | covered via host `git` CLI in project root (verified M5): status/diff/log/branches/stage/unstage/commit/create/switch/push with previews and drift binding; subdir prefix supported |
| R10 | `ide_debug_manager_get_debugger/get_active/get_breakpoints_for_file`; `IdeDebugger` breakpoints insert/remove/list, frames/locals/registers async, `move_async` (start/continue/step-in/over/finish), `interrupt_async`; start via debugger run tool + `ide_run_manager_run_async` | partial, verified live M5: gdb debugger start/state/control(continue/pause/step/stop)/stack/breakpoints during active session; add/remove only while active (private libide API not introspectable); breakpoints session-local |
| R11 | `IdeNotification(s)` add/attach; preferences via allowlisted `Gio.Settings` schemas | covered and verified live M5: whitelisted `Ide.Settings`/`Gio.Settings` get/set + `Ide.Notification` attach/withdraw |

GJS type availability for individual classes is confirmed when each tool is written; a missing introspection entry is reported before any C-plugin fallback (D1).

## Scope
In: live control of the installed Flatpak Builder 50 by one local AI client over stdio MCP; tool groups R1–R12; local install scripts.
Out: public distribution/upstreaming, other editors, remote/HTTP transport, non-Flatpak or non-50 Builder builds, replacing Builder's own UI.

## Components
| Component | Location | Role |
| --- | --- | --- |
| Builder plugin | `plugin/` (GJS `Ide.ApplicationAddin`, installed in Builder's user plugin dir `$XDG_DATA_HOME/gnome-builder/plugins/builder-mcp/`) | Loads inside Builder; owns session D-Bus object `org.gnome.Builder.Mcp` at `/org/gnome/Builder/Mcp`; executes libide calls on the GTK main thread; keeps the job registry and output ring buffers for build, run and terminal. |
| Host MCP server | `mcp-server/` (TypeScript, Node) | Speaks MCP over stdio to any MCP client; validates params; classifies tools; runs the approval/policy engine; calls the bridge over session D-Bus; maps errors; logs to stderr; auto-installs the bundled plugin from `.mcpb` when `BUILDER_MCP_BUNDLED_PLUGIN_DIR` is set. |
| Shared protocol | `mcp-server/src/registry.ts` | Tool classification (`read`/`nav`/`mutate`) for every R1–R11 tool; plugin bridge method names and error codes match `INTERFACE.md` and this doc. |
| Scripts | `scripts/` | `install.sh` / `uninstall.sh` (idempotent plugin install/remove), `package-release.sh` (builds `.mcpb` + universal offline bundle + npm tgz + checksums), `bundle-install.sh` / `bundle-uninstall.sh` (bundle payload), `packaging/mcpb/` (manifest + icon); smoke/bench scripts live in `mcp-server/scripts/`. |

No binary assets or credentials.

## Bridge protocol (internal)
- Destination `org.gnome.Builder.Mcp`, object `/org/gnome/Builder/Mcp`, interface `org.gnome.Builder.Mcp1`.
- `Call(method: s, params_json: s) -> (result_json: s)` request/response; `Event(event_json: s)` signal for job state changes (optional in M0; polling is the fallback).
- Envelope: `{protocol: 1, method, params}` → `{ok: true, result}` or `{ok: false, error:{code,message,details}}`.
- The D-Bus surface is narrow: one dispatch method plus typed internal methods per capability. Only same-user session processes can reach it; it is a trusted internal boundary. Approval gating is enforced in the MCP server, not in the plugin.
- Calls touching libide/GTK run on the main context (`g_main_context_invoke`/idle); async libide operations complete the D-Bus reply or populate job output. Nothing blocks the main thread.

## Request flow
1. Client calls an MCP tool → server validates against the shared schema and looks up its classification.
2. Read/nav tool → bridge call → libide → JSON result. Free.
3. Mutate tool, server mode: server `prepare` resolves the target, enforces C6 path scope, reads live state, builds a truthful preview (unified diff for edits/reload/close; exact paths/content for files; scope/options for format) and binding; stores `{tool, params, preview, binding, expires_at}` in `ApprovalEngine` and returns `approval_required`. Nothing is executed. `dry_run` returns the preview only; client mode executes directly.
4. `approval_apply`: engine consumes the id once (TTL enforced), server re-runs `prepare`, compares binding, and the plugin re-checks expected change count/hash (and `expected_text` for edits) before writing; drift returns `stale_edit`/`conflict` with zero writes.
5. Job tools (`build_start`, `build_clean`, `run_start`, etc.) return a `job_id`; output is read by cursor from ring buffers.

## State & conflicts
- Plugin holds live jobs and output buffers; if Builder exits they vanish and jobs report `interrupted`/`lost`.
- Approvals live in MCP server memory (`mcp-server/src/approval.ts`, `ApprovalEngine`); a server restart drops them (safe). `src/diff.ts` builds line-based unified diffs with explicit `diff_truncated`.
- Binding tokens: buffers → `buffer_id`, change count, SHA-256 content hash, dirty/changed_on_disk/read_only; files → existence + size + mtime + inode (+ SHA-256 for reload preview); file rename/delete also bind an open buffer snapshot; all include active project root.
- Opening another project via `builder_open_project` clears pending approvals; any unnoticed project switch fails binding with `stale_edit`/`conflict`. R4 close/unload uses page `force_close`, releases JS wrappers, `system.gc()` and waits for buffer removal; no double-dispose warnings.

## Packaging & install
- Install path (verified M0.1): Builder scans `$XDG_DATA_HOME/gnome-builder/plugins` in Flatpak, i.e. host `~/.var/app/org.gnome.Builder/data/gnome-builder/plugins/`. The repo `plugin/` dir is symlinked (dev) or copied (install) there; `.plugin` has `Loader=gjs`, `X-Builder-ABI=50`. No Flatpak extension or permission change is needed. The declared extension point `org.gnome.Builder.Plugin` remains an unused alternative.
- No new Flatpak permissions are planned. If a later stage needs one, stop and ask before changing app overrides.
- The MCP server runs on the host (Node 26 installed) and never runs inside the Builder sandbox.
- Builder updates to 51+ require updating the plugin ABI and retesting (ABI pinned to 50).

## Security model
- Trust boundary is the OS user/session: any same-user process can call the D-Bus object. The approval layer protects against unintended AI actions, not a hostile local user.
- Default `confirm_mode=server` is a hard gate in the server; `client` mode is explicit opt-in (config/env) and shown by `builder_status`.
- The mutating-tool registry is code-owned; a mutating tool that is not classified fails unit tests.
- Previews show exact changes/commands with no hidden defaults. Logs never include file contents or environment values.

## Versioning & compatibility
- Internal bridge protocol version and MCP server version are separate; `builder_status` reports both and refuses mismatched protocol majors.
- Plugin metadata pins `X-Builder-ABI=50`; mismatch must fail visibly with an install hint.

## Organization
```
plugin/                      .plugin metadata, GJS bridge (M1 read/nav, M2 R4 writes, M3 R7/R8 build/run/jobs/terminal, M4 R6 search/code-intel, M5 R10/R11 debug/settings/notify)
mcp-server/src/{approval,diff,errors,config,registry,launcher,git}.ts, tools/*.ts, bridge/
mcp-server/test/             unit tests (mock bridge + real git repo; approval/diff/R4/M3/M4/M5 C1–C5)
mcp-server/scripts/          bench-reads, bench-writes, smoke-reads, smoke-mutate, smoke-m3, smoke-m4, smoke-m5, smoke-open-project
scripts/, README.md          install.sh, uninstall.sh; usage, gaps, checks
```
License for personal use is not chosen yet; review before sharing (Builder is GPL-3.0-or-later with mixed LGPL/MIT components).

## Open decisions (recorded in PROGRESS)
| ID | Decision | Trade-off | Status |
| --- | --- | --- | --- |
| D1 | Plugin runtime | GJS: loader ships, `Ide-50` typelib available, no compile; proven for ping in M0.1. C: full headers/API if introspection gaps appear, SDK lacks builder dev files (vendor headers/pkgconfig). | decided: GJS; switch to C only if a blocking introspection gap is found and approved. |
| D2 | Node D-Bus client | `dbus-next` vs spawning `gdbus` per call. | resolved M0.2: `dbus-next` 0.10.2 works on Node 26; `gdbus` not needed. |
| D3 | Terminal backend | libide terminal/VTE access vs plugin-owned PTY if API insufficient. | resolved (source audit): libide terminal (`IdeTerminal`/VteTerminal + VtePty) is sufficient in principle; runtime confirmed M3. |
| D4 | Debugger depth | Public `IdeDebugManager`/`IdeDebugger` surface vs gaps. | resolved M5: debugger run tool + libide debugger APIs work (start/state/control/stack/breakpoints while active); private breakpoint cache API not introspectable → gap listed in INTERFACE; no gdb/MI fallback needed. |
| D5 | ~~Install recipe~~ | Resolved M0.1: user plugin dir + GJS loader works; remove/re-add symlink or restart Builder to reload. | done |
