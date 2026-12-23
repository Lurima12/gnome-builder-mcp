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

## Capability audit (M0.3, from Builder 50.0 source + installed public headers)
| Req | Public libide surface found | Status / risk |
| --- | --- | --- |
| R2 | `ide_workbench_get_project_info`, `ide_workbench_get_current_workspace`, `ide_workspace_foreach_page`, `ide_workbench_open_async`, `ide_context_ref_workdir`; `IdeProjectInfo` fields | covered; `project_files` via Gio inside root |
| R3 | `ide_buffer_manager_foreach/find_buffer`, `ide_buffer_dup_content`, `ide_buffer_get_change_count`, `changed_on_volume`, `get_read_only`, `get_language_id` | covered; **use `foreach`**: `find_buffer` is annotated transfer-full but returns a borrowed pointer, so GJS unrefs and destroys live buffers (Builder crash, reproduced M1.1); reads never open pages |
| R4 | `IdeTextEdit` + `ide_buffer_manager_apply_edits_async` (auto-saves → **not used**), GtkTextBuffer edits on `IdeBuffer` with `ide_buffer_get_iter_at_location`, `ide_buffer_save_file_async`, `save_all_async`, `ide_buffer_format_selection_async`, `IdeEditorPage.discard_changes`; file ops via Gio; `ide_project_rename_file_async` | covered; per-buffer reload API to confirm in M2 |
| R5 | `ide_diagnostics_manager_get_diagnostics_for_file/get_busy/rediagnose` + change signals | covered |
| R6 | `ide_search_engine_search_async` returns opaque `IdeSearchResult`s; `ide_buffer_get_symbol_resolvers` + `IdeSymbolResolver` lookup; `ide_buffer_code_action_query_async` + `IdeCodeAction.execute_async`; `ide_buffer_get_rename_provider`; `ide_lsp_client_call_async` but clients are owned by private language plugins | partial; project-wide search/symbols likely plugin-side scan; confirm M4 |
| R7 | `ide_build_manager_{list_targets,build,rebuild,clean,cancel}_async`, `ide_run_manager_{list_commands,run,cancel}_async`, `IdeRunCommand` argv/cwd; `IdeBuildLog` exists | actions covered; incremental output capture design confirmed M3 |
| R8 | `IdeTerminalPage` (`get_terminal` → `IdeTerminal` extends VteTerminal, `get_pty`, `has_exited`, `feed`); VTE exports `feed_child`, `get_text_format`, `get_text_range_format`; workspace actions `terminal-in-pipeline`, `terminal-in-runtime` | covered for read/input; `terminal_open/resize` wiring confirmed M3 |
| R9 | `IdeVcs` list_status/branches/tags/push/switch; no stage/commit/diff/log | partial; those use `git` in project root (as spec allows) |
| R10 | `ide_debug_manager_get_debugger/get_active/get_breakpoints_for_file`; `IdeDebugger` breakpoints insert/remove/list, frames/locals/registers async, `move_async` (start/continue/step-in/over/finish), `interrupt_async`; start via debugger run tool + `ide_run_manager_run_async` | mostly covered; session start wiring confirmed M5 |
| R11 | `IdeNotification(s)` add/attach; preferences via allowlisted `Gio.Settings` schemas | covered |

GJS type availability for individual classes is confirmed when each tool is written; a missing introspection entry is reported before any C-plugin fallback (D1).

## Scope
In: live control of the installed Flatpak Builder 50 by one local AI client over stdio MCP; tool groups R1–R12; local install scripts.
Out: public distribution/upstreaming, other editors, remote/HTTP transport, non-Flatpak or non-50 Builder builds, replacing Builder's own UI.

## Components
| Component | Location | Role |
| --- | --- | --- |
| Builder plugin | `plugin/` (GJS `Ide.ApplicationAddin`, installed in Builder's user plugin dir `$XDG_DATA_HOME/gnome-builder/plugins/builder-mcp/`) | Loads inside Builder; owns session D-Bus object `org.gnome.Builder.Mcp` at `/org/gnome/Builder/Mcp`; executes libide calls on the GTK main thread; keeps the job registry and output ring buffers for build, run and terminal. |
| Host MCP server | `mcp-server/` (TypeScript, Node) | Speaks MCP over stdio to OpenCode; validates params; classifies tools; runs the approval/policy engine; calls the bridge over session D-Bus; maps errors; logs to stderr. |
| Shared protocol | `mcp-server/src/registry.ts` | Tool classification (`read`/`nav`/`mutate`) for every R1–R11 tool; plugin bridge method names and error codes match `INTERFACE.md` and this doc. |
| Scripts | `scripts/` | Install/uninstall plugin into Builder's user plugin dir, dev loop, smoke checks. |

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
3. Mutate tool, server mode: server queries current state for a preview (buffer text/change count, file stat, build target, git state, settings value), stores the pending action with canonical-params hash, state binding and expiry, returns `approval_required`.
4. `approval_apply`: re-check TTL and binding; on match execute the bridge call; drift returns `conflict`. The pending entry is removed before execution (single use).
5. Job tools (`build_start`, `build_clean`, `run_start`, etc.) return a `job_id`; output is read by cursor from ring buffers.

## State & conflicts
- Plugin holds live jobs and output buffers; if Builder exits they vanish and jobs report `interrupted`/`lost`.
- Proposals and pending approvals live in MCP server memory; a server restart drops them (safe).
- Binding tokens: buffers → change count + content hash; files → existence + size + mtime + inode; project/VCS/build → active project root + relevant state snapshot.
- Switching projects invalidates pending actions tied to the previous project.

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
plugin/                      .plugin metadata, GJS bridge (M1 read/nav methods)
mcp-server/src/{tools,bridge,approval,config}.ts, launcher.ts, registry.ts
mcp-server/test/             unit tests (mock bridge)
mcp-server/scripts/          bench, smoke
scripts/                     install, uninstall, dev loop (M6)
```
License for personal use is not chosen yet; review before sharing (Builder is GPL-3.0-or-later with mixed LGPL/MIT components).

## Open decisions (recorded in PROGRESS)
| ID | Decision | Trade-off | Status |
| --- | --- | --- | --- |
| D1 | Plugin runtime | GJS: loader ships, `Ide-50` typelib available, no compile; proven for ping in M0.1. C: full headers/API if introspection gaps appear, SDK lacks builder dev files (vendor headers/pkgconfig). | decided: GJS; switch to C only if a blocking introspection gap is found and approved. |
| D2 | Node D-Bus client | `dbus-next` vs spawning `gdbus` per call. | resolved M0.2: `dbus-next` 0.10.2 works on Node 26; `gdbus` not needed. |
| D3 | Terminal backend | libide terminal/VTE access vs plugin-owned PTY if API insufficient. | resolved (source audit): libide terminal (`IdeTerminal`/VteTerminal + VtePty) is sufficient in principle; runtime confirmed M3. |
| D4 | Debugger depth | Public `IdeDebugManager`/`IdeDebugger` surface vs gaps. | decided: expose libide debugger APIs; session-start wiring confirmed M5, gdb/MI fallback needs approval. |
| D5 | ~~Install recipe~~ | Resolved M0.1: user plugin dir + GJS loader works; remove/re-add symlink or restart Builder to reload. | done |
