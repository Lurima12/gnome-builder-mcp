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

Unverified until later in M0: GJS introspection coverage of all target APIs; Node D-Bus library compatibility; libide coverage for terminal/debugger/settings. Resolved in M0.1: plugin install path = user plugin dir (no Flatpak extension needed) and sandbox ownership of `org.gnome.Builder.Mcp` works.

## Scope
In: live control of the installed Flatpak Builder 50 by one local AI client over stdio MCP; tool groups R1–R12; local install scripts.
Out: public distribution/upstreaming, other editors, remote/HTTP transport, non-Flatpak or non-50 Builder builds, replacing Builder's own UI.

## Components
| Component | Location | Role |
| --- | --- | --- |
| Builder plugin | `plugin/` (GJS `Ide.ApplicationAddin`, installed in Builder's user plugin dir `$XDG_DATA_HOME/gnome-builder/plugins/builder-mcp/`) | Loads inside Builder; owns session D-Bus object `org.gnome.Builder.Mcp` at `/org/gnome/Builder/Mcp`; executes libide calls on the GTK main thread; keeps the job registry and output ring buffers for build, run and terminal. |
| Host MCP server | `mcp-server/` (TypeScript, Node) | Speaks MCP over stdio to OpenCode; validates params; classifies tools; runs the approval/policy engine; calls the bridge over session D-Bus; maps errors; logs to stderr. |
| Shared protocol | `shared/` | Internal method names, params/result JSON schemas, error codes and the tool registry (`read`/`nav`/`mutate`): one source for both sides. |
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

## Suggested organization (confirm in M0)
```
plugin/      .plugin metadata, GJS bridge, job manager
mcp-server/  src/{tools,bridge,approval,config}/, test/
shared/      protocol schemas, tool-classification registry
scripts/     install, uninstall, smoke
```
License for personal use is not chosen yet; review before sharing (Builder is GPL-3.0-or-later with mixed LGPL/MIT components).

## Open decisions (decide in M0, record in PROGRESS)
| ID | Decision | Trade-off | Default |
| --- | --- | --- | --- |
| D1 | Plugin runtime | GJS: loader ships, `Ide-50` typelib available, no compile; proven for ping in M0.1. C: full headers/API if introspection gaps appear, SDK lacks builder dev files (vendor headers/pkgconfig). | GJS; switch to C only if the capability audit finds blocking introspection gaps. |
| D2 | Node D-Bus client | `dbus-next` vs spawning `gdbus` per call; check Node 26 compatibility and signal support. | `dbus-next`; fallback `gdbus`. |
| D3 | Terminal backend | libide terminal/VTE access vs plugin-owned PTY shown in Builder if the API is insufficient. | Prefer libide terminal; fallback needs approval. |
| D4 | Debugger depth | Public `IdeDebugManager`/debugger surface vs gaps. | Expose what libide supports; gdb/MI fallback needs approval. |
| D5 | ~~Install recipe~~ | Resolved M0.1: user plugin dir + GJS loader works; remove/re-add symlink or restart Builder to reload. | done |
