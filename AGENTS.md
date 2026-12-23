# AGENTS.md — gnome-builder-mcp

**Role:** Personal MCP bridge so an AI client (OpenCode first) can control a live GNOME Builder 50 on this machine.
**Deliverable:** In-app Builder plugin + host TypeScript MCP server (stdio) + local install scripts.
**Done when:** an agent can inspect a project, edit/build/run/test, use terminal, Git and debugger from chat, and every mutation is gated by confirmation.

## Read order
1. `PROGRESS.md` — STATE block first; then milestones and open decisions.
2. `INTERFACE.md` — tool surface, approval flow, errors.
3. `ARCHITECTURE.md` — plugin, D-Bus bridge, host server, packaging.
4. `CRITERIA.md` — checks and Definition of Done.
Skip files the task does not touch. Read `CHANGELOG.md` only before editing it.

## Precedence
| Rank | File | Owns |
| --- | --- | --- |
| 1 | `CRITERIA.md` | measurable quality, safety gates, Definition of Done |
| 2 | `INTERFACE.md` | observable MCP behavior and tool contracts |
| 3 | `ARCHITECTURE.md` | internal structure, packaging, environment facts |
| 4 | `PROGRESS.md` / `CHANGELOG.md` | current state and history |

A change that breaks a higher rank is not made silently: report the conflict with an alternative and wait for a decision.

## Start
- No STATE in `PROGRESS.md`: read the spec, plan, wait for approval.
- Resuming: restate STATE in five lines, name the exact next step, continue without redoing finished work or reopening settled decisions.

## Rules
- One milestone at a time; smallest end-to-end slice first (M0 ping before feature tools).
- Verify Builder/libide/Flatpak facts in this environment or label them `unverified`; never invent APIs, options, versions, numbers or sources.
- Use scripts in `scripts/` once they exist; record every verification result in `PROGRESS.md`.
- Keep `stdout` reserved for MCP protocol in the server; logs go to `stderr` or the state directory.
- Ask one focused question when a decision is unknowable or scope would grow.

## Stop and ask
- A needed libide capability is missing or private and a fallback changes scope (e.g. terminal, debugger).
- Scope would grow beyond the approved brief, or a decision needs a non-default choice.
- The same check fails twice, or safety criteria C1–C8 would be weakened.

## After each stage
1. Run the checks in `CRITERIA.md`.
2. Update `PROGRESS.md` (STATE block, verification log) and `CHANGELOG.md`.
3. One commit in Conventional Commits. Unverified work is committed as `wip(scope): ...`, never as finished.

## Checkpoint & documentation discipline
- STATE block is the live checkpoint: update it before starting work, after every verified step, before/after long or risky operations, and before any pause/handoff. It always shows milestone, done, in flight (exact files/step), next, blocked by.
- Log every verification run in `PROGRESS.md` immediately (date, command, short result; failures too) — never defer to stage end. Update known issues in the same turn.
- Any behavior, tool contract, environment fact, decision or gap change updates its owning doc in the same change: `INTERFACE.md` (contract), `ARCHITECTURE.md` (internals/facts), `PROGRESS.md` (STATE/decisions/log), `CHANGELOG.md` (history). `CRITERIA.md` checks are never weakened.
- On resume or context loss, re-read STATE and verify it against `git status`, recent commits and a fresh check before acting; fix stale STATE first.
- Never claim done/fixed/passing without fresh command output recorded; unverified work stays `wip`.
- Before commit run `wc -l` on the six pack files: each ≤150, total ≤500.

## Change control
- New wish → `CR-n` with cost and affected R/C IDs; get explicit yes; log it; then build.
- Docs and code disagree → fix one and update the other in the same change.

## Security
- No secrets in files or logs; no network listener; only session D-Bus.
- Mutations never bypass the approval layer; confirm destructive steps with the user before running them.
