// Code-owned registry of every MCP tool and its policy classification.
// `read` and `nav` are free; `mutate` is gated by the approval layer (R12).
// The approval tools themselves are the only unclassified exceptions.

export type ToolKind = 'read' | 'nav' | 'mutate';

export interface ToolRegistryEntry {
  name: string;
  kind: ToolKind;
  requirement: string;
  milestone: string;
}

export const TOOL_REGISTRY: readonly ToolRegistryEntry[] = [
  // R1 — Connection & lifecycle
  { name: 'builder_status', kind: 'read', requirement: 'R1', milestone: 'M1' },
  { name: 'builder_open_project', kind: 'nav', requirement: 'R1', milestone: 'M1' },
  // R2 — Project & workbench navigation
  { name: 'project_info', kind: 'read', requirement: 'R2', milestone: 'M1' },
  { name: 'project_files', kind: 'read', requirement: 'R2', milestone: 'M1' },
  { name: 'workbench_state', kind: 'read', requirement: 'R2', milestone: 'M1' },
  { name: 'file_open', kind: 'nav', requirement: 'R2', milestone: 'M1' },
  { name: 'workbench_focus', kind: 'nav', requirement: 'R2', milestone: 'M1' },
  // R3 — Buffers & reading
  { name: 'buffer_list', kind: 'read', requirement: 'R3', milestone: 'M1' },
  { name: 'buffer_read', kind: 'read', requirement: 'R3', milestone: 'M1' },
  // R4 — Editing, saving & files (all mutate)
  { name: 'buffer_apply_edits', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_save', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_save_all', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_reload', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_format', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_undo', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_redo', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'buffer_close', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'file_create', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'file_rename', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  { name: 'file_delete', kind: 'mutate', requirement: 'R4', milestone: 'M2' },
  // R5 — Diagnostics
  { name: 'diagnostics_get', kind: 'read', requirement: 'R5', milestone: 'M1' },
  // R6 — Search, symbols & code intelligence
  { name: 'files_find', kind: 'read', requirement: 'R6', milestone: 'M4' },
  { name: 'project_search', kind: 'read', requirement: 'R6', milestone: 'M4' },
  { name: 'symbols_get', kind: 'read', requirement: 'R6', milestone: 'M4' },
  { name: 'lsp_hover', kind: 'read', requirement: 'R6', milestone: 'M4' },
  { name: 'lsp_definition', kind: 'read', requirement: 'R6', milestone: 'M4' },
  { name: 'lsp_code_actions', kind: 'read', requirement: 'R6', milestone: 'M4' },
  { name: 'lsp_apply_action', kind: 'mutate', requirement: 'R6', milestone: 'M4' },
  { name: 'lsp_rename', kind: 'mutate', requirement: 'R6', milestone: 'M4' },
  { name: 'project_replace', kind: 'mutate', requirement: 'R6', milestone: 'M4' },
  // R7 — Build, run & jobs
  { name: 'build_targets_list', kind: 'read', requirement: 'R7', milestone: 'M3' },
  { name: 'build_start', kind: 'mutate', requirement: 'R7', milestone: 'M3' },
  { name: 'build_clean', kind: 'mutate', requirement: 'R7', milestone: 'M3' },
  { name: 'run_commands_list', kind: 'read', requirement: 'R7', milestone: 'M3' },
  { name: 'run_start', kind: 'mutate', requirement: 'R7', milestone: 'M3' },
  { name: 'jobs_list', kind: 'read', requirement: 'R7', milestone: 'M3' },
  { name: 'job_read', kind: 'read', requirement: 'R7', milestone: 'M3' },
  { name: 'job_cancel', kind: 'mutate', requirement: 'R7', milestone: 'M3' },
  // R8 — Terminal
  { name: 'terminal_list', kind: 'read', requirement: 'R8', milestone: 'M3' },
  { name: 'terminal_open', kind: 'nav', requirement: 'R8', milestone: 'M3' },
  { name: 'terminal_read', kind: 'read', requirement: 'R8', milestone: 'M3' },
  { name: 'terminal_resize', kind: 'nav', requirement: 'R8', milestone: 'M3' },
  { name: 'terminal_input', kind: 'mutate', requirement: 'R8', milestone: 'M3' },
  { name: 'terminal_close', kind: 'mutate', requirement: 'R8', milestone: 'M3' },
  // R9 — Version control
  { name: 'git_status', kind: 'read', requirement: 'R9', milestone: 'M5' },
  { name: 'git_diff', kind: 'read', requirement: 'R9', milestone: 'M5' },
  { name: 'git_log', kind: 'read', requirement: 'R9', milestone: 'M5' },
  { name: 'git_branches', kind: 'read', requirement: 'R9', milestone: 'M5' },
  { name: 'git_stage', kind: 'mutate', requirement: 'R9', milestone: 'M5' },
  { name: 'git_unstage', kind: 'mutate', requirement: 'R9', milestone: 'M5' },
  { name: 'git_commit', kind: 'mutate', requirement: 'R9', milestone: 'M5' },
  { name: 'git_branch_create', kind: 'mutate', requirement: 'R9', milestone: 'M5' },
  { name: 'git_switch_branch', kind: 'mutate', requirement: 'R9', milestone: 'M5' },
  { name: 'git_push', kind: 'mutate', requirement: 'R9', milestone: 'M5' },
  // R10 — Debugger
  { name: 'debug_state', kind: 'read', requirement: 'R10', milestone: 'M5' },
  { name: 'debug_breakpoints_list', kind: 'read', requirement: 'R10', milestone: 'M5' },
  { name: 'debug_breakpoint_set', kind: 'mutate', requirement: 'R10', milestone: 'M5' },
  { name: 'debug_breakpoint_remove', kind: 'mutate', requirement: 'R10', milestone: 'M5' },
  { name: 'debug_start', kind: 'mutate', requirement: 'R10', milestone: 'M5' },
  { name: 'debug_control', kind: 'mutate', requirement: 'R10', milestone: 'M5' },
  { name: 'debug_stack', kind: 'read', requirement: 'R10', milestone: 'M5' },
  // R11 — Settings & notifications
  { name: 'settings_get', kind: 'read', requirement: 'R11', milestone: 'M5' },
  { name: 'settings_set', kind: 'mutate', requirement: 'R11', milestone: 'M5' },
  { name: 'notification_show', kind: 'nav', requirement: 'R11', milestone: 'M5' },
];

// The only tools exempt from the three-kind classification (R12).
export const APPROVAL_TOOLS = ['approval_apply', 'approval_discard', 'approval_list'] as const;

export const TOOL_KINDS: Readonly<Record<string, ToolKind>> = (() => {
  const map: Record<string, ToolKind> = {};
  for (const entry of TOOL_REGISTRY) {
    if (map[entry.name]) throw new Error(`duplicate tool registry entry: ${entry.name}`);
    map[entry.name] = entry.kind;
  }
  return Object.freeze(map);
})();

export function requireToolKind(name: string): ToolKind {
  const kind = TOOL_KINDS[name];
  if (!kind) throw new Error(`tool "${name}" is missing from TOOL_REGISTRY`);
  return kind;
}

export function isMutatingTool(name: string): boolean {
  return TOOL_KINDS[name] === 'mutate';
}
