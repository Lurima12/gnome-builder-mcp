# CRITERIA.md — quality gates and Definition of Done

A stage is finished only when its checks pass and the evidence is in `PROGRESS.md` (verification log). Anything marked *baseline* is set after measuring in M0; no performance number is invented before that.

## Traceability
- Every `R1–R12` in `INTERFACE.md` has tools and at least one check below, or an explicit gap recorded in `INTERFACE.md` and approved by the user.
- `CRITERIA.md` limits win over convenience; never weaken a check in the same change that implements a feature.

## Safety checks (required for every mutating feature)
- **C1 Server mode blocks:** with `confirm_mode=server`, calling each mutating tool without `dry_run` returns `approval_required`; a before/after snapshot proves no file, buffer, process, VCS state or setting changed.
- **C2 Approval apply:** `approval_apply` executes exactly once; a second apply, replay or expired id returns `approval_expired`/`not_found`; `approval_discard` executes nothing.
- **C3 Preview truthfulness:** preview content matches what actually executes (diff, path, exact command + cwd, setting change).
- **C4 Drift/conflict:** if the buffer or file changes between proposal and apply, apply returns `conflict` with zero partial writes; a failed multi-edit call leaves the buffer unchanged.
- **C5 Client mode:** with `confirm_mode=client`, mutating tools execute directly; `dry_run:true` still previews; the active mode is shown by `builder_status` and only changes via config/env.
- **C6 Path scope:** reads/writes outside the active project root (including `..` and symlink escapes) return `not_in_project`; shell/git actions preview their cwd.
- **C7 Undo:** each successful `buffer_apply_edits` is one Builder undo step (manual check in M2).
- **C8 Boundaries:** no TCP listener; stdout carries only MCP protocol; logs contain no file contents or secrets; the plugin exposes only session D-Bus.

## Compatibility & install checks
- **C9 Builder load:** the plugin loads in the installed `org.gnome.Builder` 50.0 Flatpak with `X-Builder-ABI=50`; `builder_status` confirms protocol and plugin versions.
- **C10 Packaging:** install script is idempotent (copies plugin into Builder's user plugin dir); uninstall removes it; reloading after a plugin change works with documented commands.
- **C11 Clean failures:** Builder closed, plugin missing, wrong ABI or D-Bus timeout each produce the documented error code, and the server recovers on the next call without a restart.

## Reliability & responsiveness
- **C12 No main-loop stall:** long actions (build, run, terminal, search) are asynchronous; Builder accepts input during them; MCP calls return without waiting for jobs.
- **C13 Lifecycle:** MCP server restart reconnects to the running Builder; Builder exit or project close mid-job yields an explicit terminal job state, never a hang.
- **C14 Tests:** TypeScript strict typecheck plus unit tests for the approval engine, conflict binding, error mapping and cursor logic pass with a mock bridge; live integration checks are scripted where possible, otherwise a checklist recorded in M0/M1.
- **C15 Performance baseline:** M0 records median/p95 latency for `builder_status` and writes latency targets into `PROGRESS.md` before M1. `buffer_read`, `buffer_apply_edits` and `diagnostics_get` cannot be timed before they exist; each is baselined in the milestone that first ships it, against the target written in M0, and re-checked at M6.

## Checks by milestone
| Milestone | Must pass |
| --- | --- |
| M0 | End-to-end `builder_status` in OpenCode or MCP Inspector; C9, C11, C14 smoke; capability audit covers R1–R11; C15 baseline recorded. |
| M1 | Read-side C6, C14; R1, R2, R3, R5 checks (mutations do not exist yet). |
| M2 | C1–C7; R4 and R12 checks. |
| M3 | C1–C5, C12 for build/run/terminal tools; R7, R8. |
| M4 | R6 read tools; C1–C5 for `lsp_apply_action`, `lsp_rename`, `project_replace`. |
| M5 | R9, R10, R11; debugger/settings gaps listed in `INTERFACE.md` and approved. |
| M6 | All C checks, full OpenCode workflow demo, README/install docs verified in a clean shell, gap list current. |

## Definition of Ready (per stage)
- Previous milestone exit criteria met and committed.
- Needed libide capability verified, or the stage starts with the spike that proves it.
- Local SDK, Builder, `flatpak`/`flatpak-builder`, Node and an MCP client launch path work.
- Any new user decision is logged under Key decisions in `PROGRESS.md`.

## Definition of Done (per stage)
- Checks above pass and evidence (command + short output) is in the `PROGRESS.md` verification log.
- `INTERFACE.md` updated for any tool/behavior change; `ARCHITECTURE.md` for structural change; `PROGRESS.md` STATE and `CHANGELOG.md` updated.
- One commit (`feat|fix|docs|test|chore(scope): ...`); unverified work is committed as `wip`.
