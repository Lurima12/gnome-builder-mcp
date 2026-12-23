# INTERFACE.md — MCP tool contract

What the AI client and user experience. Behavioral requirements carry `R` IDs; measurable safety checks live in `CRITERIA.md`.
## Principles
1. The live Builder workbench is the source of truth; tools act on it, not on a shadow copy.
2. Reads and navigation are free; anything that can change data, processes, VCS or settings is gated (R12).
3. Tools map to actions a Builder user recognizes; raw libide internals leak only in error details.
4. Tool names are `snake_case`; descriptions are concise English and marked read-only or mutating via MCP annotations where supported (verify SDK in M0).

Kinds: **read** = query, **nav** = reversible UI navigation, **mutate** = gated by R12.
## R1 — Connection & lifecycle
| Tool | Kind | Behavior |
| --- | --- | --- |
| `builder_status` | read | Connection, Builder/plugin/protocol versions, active project, approval mode, job count. |
| `builder_open_project` | nav | Open a project path in the running Builder (start Builder via Flatpak if absent); returns project info. |

When Builder is closed, the plugin is absent/incompatible, or D-Bus is unreachable, tools return an actionable `not_connected` error. The next call retries the connection.
## R2 — Project & workbench navigation
| Tool | Kind | Behavior |
| --- | --- | --- |
| `project_info` | read | Name, root, build system, build configs/targets summary. |
| `project_files` | read | List a directory or tree under root: `path` (root default), `depth` 1–10 (default 3), `glob` (`*`, `?`, `**`, matched relative to `path`); hides VCS/build noise. |
| `workbench_state` | read | Workspace, open pages (id, kind, title), active page, visible panels. |
| `file_open` | nav | Open a project-relative path in the editor; returns `buffer_id`. |
| `workbench_focus` | nav | Focus a page or panel id from `workbench_state`. |

Paths are project-relative or absolute inside the active project root; traversal outside root is rejected with `not_in_project`.
## R3 — Buffers & reading
| Tool | Kind | Behavior |
| --- | --- | --- |
| `buffer_list` | read | Open buffers: id, path, language, dirty, changed-on-disk, loading/read-only flags. |
| `buffer_read` | read | Read a live buffer by `buffer_id` or `path` (opens nothing); optional range. Returns text, size, language, dirty, cursor/selection, change count. If not open, reads disk and says so. |
## R4 — Editing, saving & files (all mutate)
| Tool | Behavior |
| --- | --- |
| `buffer_apply_edits` | Apply a list of `{start:{line,column}, end:{line,column}, expected_text?, new_text}` to one buffer atomically, as one undo step. |
| `buffer_save` / `buffer_save_all` | Save one buffer / all dirty project buffers. |
| `buffer_reload` | Discard buffer changes and reload from disk; preview names what is discarded. |
| `buffer_format` | Format buffer or selection via Builder's formatter. |
| `buffer_undo` / `buffer_redo` | Undo/redo in the live buffer. |
| `buffer_close` | Close a buffer; if dirty, preview lists the discarded changes. |
| `file_create` / `file_rename` / `file_delete` | Filesystem operations inside the active project root; preview shows exact paths. |

Locations: `line` 1-based, `column` 1-based Unicode code points; ranges are half-open `[start, end)`. At apply time the server re-validates `expected_text` and the buffer change count; drift returns `stale_edit`/`conflict` and applies nothing. UTF-8 text files only in v1; others return `unsupported`. Editing never saves implicitly.
All R4 tools accept `dry_run?: boolean` (preview only, no pending approval). Buffer tools require an open buffer (`buffer_id` or `path`, not both by convention); `buffer_apply_edits` takes 1–1000 non-overlapping edits and validates `expected_text`; previews include unified diffs (long previews set `diff_truncated:true`). `buffer_save` rejects `changed_on_disk` with `conflict`; `buffer_reload` and dirty `buffer_close` preview buffer→disk diffs; `buffer_close` discards unsaved changes and unloads the buffer; `buffer_format` preview states formatter availability, scope (`buffer`/`selection`) and options, with the formatter run at apply; `buffer_undo`/`buffer_redo` return `invalid_params` when nothing to do.
File tools handle regular files only, require an existing parent directory, reject an existing target (`conflict`) and reject symlinks; traversal/symlink escapes return `not_in_project`. Clean open buffers are closed or updated; dirty open buffers block rename/delete with `conflict`.
## R5 — Diagnostics (read)
| Tool | Behavior |
| --- | --- |
| `diagnostics_get` | Errors/warnings/notes for a buffer/path or all open buffers (scope it): message, severity, file, 1-based line range, source; `column` may be null when the provider gives none. Optional `wait_ms` (0–10000) waits for a fresh run. |
## R6 — Search, symbols & code intelligence
| Tool | Kind | Behavior |
| --- | --- | --- |
| `files_find` | read | Fuzzy file lookup under the project (`query`, optional `path`, `limit` default 50 max 500); scored paths, scanned count, truncation flag. |
| `project_search` | read | Literal/regex search with `path`/`glob` filters, `case_sensitive`, `max_results` (default 200 max 1000); matches grouped by file with 1-based line/column, snippet, truncation flag. |
| `symbols_get` | read | Symbols for an open buffer (`scope:file` default) or all open project buffers (`scope:project`) via language symbol resolvers; optional `query` filter and `limit`; project scope scans open buffers (no libide project-wide symbol index). |
| `lsp_hover` | read | Symbol info at 1-based `line`/`column` in an open buffer via symbol resolver: name, kind, declaration/header location (`source:builder_symbol_resolver`); raw LSP hover text is not exposed by Builder 50. |
| `lsp_definition` | read | Deduplicated definition/header locations for the symbol at 1-based `line`/`column` in an open buffer. |
| `lsp_code_actions` | read | Code actions for an open buffer from the language provider; returns `unsupported` when no provider exists. |
| `lsp_apply_action` | mutate | Apply one listed action by `action_index` or unique `action_title`; preview names the action and buffer guard; drift returns `conflict`. |
| `lsp_rename` | mutate | Rename symbol at 1-based `line`/`column` via language rename provider; preview is multi-file unified diffs; apply rewrites files atomically and reloads clean open buffers. Requires a clean open buffer. |
| `project_replace` | mutate | Preview/apply literal or regex replacement across project text files (`path`/`glob`, `case_sensitive`, `max_replacements` default 1000 max 5000); preview shows per-file unified diffs; apply rewrites files atomically and reloads clean open buffers. |

Capabilities depend on language support present in Builder; unsupported requests return `unsupported`, never a guessed result. Live gaps in this Flatpak: no C code action provider; C rename provider exists but `clang-rename` binary is absent (`unsupported`); hover/definition expose symbol-resolver data, not raw LSP payloads. Search/symbol tools skip `SKIP_DIRS`, symlinks, binary/non-UTF-8 and files >2 MiB; refactors require clean open buffers (dirty blocks with `conflict`).
## R7 — Build, run & jobs
| Tool | Kind | Behavior |
| --- | --- | --- |
| `build_targets_list` | read | Build configs/targets Builder discovered, with default markers, current config and `build` flags. |
| `build_start` | mutate | Build `target?` (or rebuild when `rebuild:true`); returns `job_id` immediately. |
| `build_clean` | mutate | Clean project build artifacts; returns `job_id`. Target clean returns `unsupported`. |
| `run_commands_list` | read | Discovered run commands (`id`, `display_name`, argv, cwd) and `default_command_id`. |
| `run_start` | mutate | Run `command_id?` (default when omitted); honors project `install-before-run`; returns `job_id`. |
| `jobs_list` | read | Active/recent jobs: `kind` (`build`/`clean`/`run`), `state`, `exit_code`, target/command, cursor range. |
| `job_read` | read | Incremental output from `cursor` plus state; `max_bytes` caps each chunk and returns `next_cursor`, `eof`, `truncated`, `dropped`/`dropped_bytes`. |
| `job_cancel` | mutate | Cancel a running job; finished job returns `conflict`. |

Long operations never block an MCP request; state is polled with cursors. Job states: `running`, `succeeded`, `failed`, `cancelled`, `interrupted`. Each job keeps a 1 MiB output ring; old bytes trim and reads before `cursor_start` report `dropped`. Project switch/close marks running jobs `interrupted`. `build_start`/`run_start` previews show phase, target/command, argv and cwd; drift since proposal returns `conflict`. `build_clean` is project-wide only (Builder pipeline clean has no target argument). `build_targets_list` reports the live pipeline build system (`Meson` here).
## R8 — Terminal
| Tool | Kind | Behavior |
| --- | --- | --- |
| `terminal_list` | read | Open Builder terminals: id, cwd, title, running state. |
| `terminal_open` | nav | Open a terminal page (optional cwd inside project root); returns id, cwd, columns/rows. |
| `terminal_read` | read | Incremental output from `cursor` plus running state; `max_bytes` caps each chunk, 512 KiB ring with `dropped`/`dropped_bytes`. |
| `terminal_resize` | nav | Resize the PTY grid (`columns`, `rows`); best-effort, Builder layout may re-assert allocation. |
| `terminal_input` | mutate | Send `text` + `keys` (`enter`, `tab`, `escape`, arrows, `home`/`end`, `ctrl-*`); preview shows exact payload, bytes and cwd; cwd drift returns `conflict` with no input sent. |
| `terminal_close` | mutate | Close a terminal page, ending its process. |

Only Builder terminal pages of the active project are listed; terminals are scoped by project root and closed pages return `not_found`. `terminal_open` rejects cwd outside the project with `not_in_project`.
## R9 — Version control
| Tool | Kind | Behavior |
| --- | --- | --- |
| `git_status` | read | Branch, upstream, staged/unstaged/untracked files. |
| `git_diff` | read | Working-tree diff; optional path and staged. |
| `git_log` | read | Recent commits, bounded by `limit`. |
| `git_branches` | read | Local/remote branches and the current one. |
| `git_stage` / `git_unstage` | mutate | Stage/unstage paths. |
| `git_commit` | mutate | Commit staged changes; preview shows message and staged summary. |
| `git_branch_create` / `git_switch_branch` | mutate | Create/switch branch. |
| `git_push` | mutate | Push current branch to its upstream/remote. |

Backed by `git` CLI executed in the project root (no shell; args array; project subdirectories supported via repo prefix). Path params are validated inside project root; stage/unstage/switch/commit/push previews show exact command + cwd + state binding (file snapshots, status/index diff hashes); drift returns `conflict`. `git_push` uses the current upstream, or `origin`/optional `remote` with `--set-upstream`. Non-repos return `not_found`.
## R10 — Debugger
| Tool | Kind | Behavior |
| --- | --- | --- |
| `debug_state` | read | Active session, debugger name/type, running state, selected thread, breakpoint/thread counts, movement capabilities. |
| `debug_breakpoints_list` | read | Breakpoints with id, enabled, mode, file, line, function, condition/spec, thread, address (active backend list when debugging). |
| `debug_breakpoint_set` / `debug_breakpoint_remove` | mutate | Add/remove a breakpoint (by id or path+line, optional condition) in the active debug session. |
| `debug_start` | mutate | Start debugging the default run target via Builder's debugger run tool; returns once the debugger is active. |
| `debug_control` | mutate | `continue | pause | step_over | step_into | step_out | stop`. |
| `debug_stack` | read | Threads/frames plus locals/params for the selected/requested frame; inactive session returns `active:false` with empty lists. |

`debug_start` previews command, argv and cwd; `debug_control` previews action and debugger. Live gap: Builder 50 exposes no public add/remove breakpoint API, so `debug_breakpoint_set`/`remove` work only during an active debug session and breakpoints are session-local; no debugger is simulated.
## R11 — Settings & notifications
| Tool | Kind | Behavior |
| --- | --- | --- |
| `settings_get` | read | Read whitelisted Builder preferences (schema, key, type, value, default, description, scope, range/choices). |
| `settings_set` | mutate | Change a whitelisted preference; preview shows old → new value and binds the old value. |
| `notification_show` | nav | Show a short Builder notification (`title`, optional `body`, `icon_name`, `timeout_seconds` default 5 max 60, `urgent`). |

The whitelist is fixed in the plugin (project/debug/editor/terminal settings: booleans, strings/choices, int/uint ranges); unknown or non-whitelisted keys return `unsupported`. `notification_show` attaches an `Ide.Notification` to the Builder context and auto-withdraws after the timeout.
## R12 — Approval & policy
Every tool is classified `read`/`nav` (free) or `mutate` (gated) in one code-owned registry.

- **Server mode (`confirm_mode=server`, default):** a mutating call without `dry_run` executes nothing; it returns `approval_required` with `{approval_id, tool, preview, expires_at}`. Only `approval_apply {approval_id}` executes it; `approval_discard` drops it.
- **Client mode (`confirm_mode=client`):** mutating tools execute on the first call; safety relies on the MCP client's tool-approval prompt. `dry_run:true` still returns a preview.
- `approval_list` (read) shows pending approvals. Approvals are single-use, expire (default 120 s, configurable) and bind to tool + canonical params + resource state.
- If state changed since proposal (buffer change count/hash, file stat, active project), apply returns `conflict` and executes nothing.
- Previews are truthful: unified diff for edits, exact paths for file ops, exact command + cwd for build/run/git/terminal actions, old → new for settings. Only long diffs may be truncated, with an explicit flag.
- Config file `~/.config/gnome-builder-mcp/config.json` (`confirm_mode`, `approval_ttl_seconds`); env `BUILDER_MCP_CONFIRM` overrides mode.

`approval_apply`, `approval_discard` and `approval_list` are the only unclassified tools: apply consumes an approval, discard only removes a pending entry, list is read.
Mutating results: `dry_run:true` → `{dry_run:true, tool, preview}`; client-mode execution → `{applied:true, tool, result}`; server-mode proposal → `{approval_required:true, code:"approval_required", approval_id, tool, preview, expires_at, message}`; `approval_apply` → `{applied:true, approval_id, tool, result}`. Unknown/replayed ids → `not_found`; expired → `approval_expired` (or `not_found` once pruned). Opening another project clears pending approvals; `buffer_apply_edits` drift returns `stale_edit`, other drift `conflict`.
## Errors & edge cases
Errors return `{code, message, details?}` in the tool result. Codes: `not_connected`, `builder_busy`, `not_found`, `not_in_project`, `invalid_params`, `invalid_range`, `stale_edit`, `approval_required`, `approval_expired`, `conflict`, `unsupported`, `command_failed`, `timeout`, `internal`.

| Situation | Expected behavior |
| --- | --- |
| Builder closed / plugin missing | `builder_status` explains what is missing; mutations never queue silently. |
| No project / greeter open | Project tools return `not_found`; `builder_open_project` is offered. |
| Binary or large file | `unsupported` with reason; reading never hangs the server. |
| Buffer dirty and changed on disk | Reads report both flags; reload preview warns; never auto-overwrite. |
| Plugin ABI/version mismatch | `builder_status` reports mismatch with install hint. |
| Build not configured | `build_start` explains the missing config; no process is spawned. |
| Long output | Cursors + truncation flag; data is never silently dropped. |

Readability for the model: every tool description states read-only vs mutating, units (1-based lines/columns), and whether the call is asynchronous (`job_id`). Nothing relies on screenshots or visual coordinates.
