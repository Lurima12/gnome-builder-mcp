import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { APPROVAL_TOOLS, TOOL_KINDS, TOOL_REGISTRY } from '../src/registry.js';

interface InterfaceTool {
  kind: string;
  requirement: string;
}

function parseInterfaceTools(): Map<string, InterfaceTool> {
  const text = readFileSync(new URL('../../INTERFACE.md', import.meta.url), 'utf8');
  const lines = text.split(/\r?\n/);
  const tools = new Map<string, InterfaceTool>();
  let section: string | null = null;

  for (const line of lines) {
    const heading = /^## (R\d+)\b/.exec(line);
    if (heading) {
      section = heading[1] ?? null;
      continue;
    }
    if (/^## /.test(line)) {
      section = null;
      continue;
    }
    if (!section || section === 'R12') continue;
    if (!line.startsWith('| `')) continue;

    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    const names = [...(cells[0] ?? '').matchAll(/`([a-z0-9_]+)`/g)].map((m) => m[1] ?? '');
    if (names.length === 0) continue;

    let kind = cells[1] ?? '';
    if (section === 'R4') kind = 'mutate';
    if (section === 'R5') kind = 'read';
    for (const name of names) {
      if (tools.has(name)) throw new Error(`duplicate tool in INTERFACE.md: ${name}`);
      tools.set(name, { kind, requirement: section });
    }
  }
  return tools;
}

test('registry classifies every INTERFACE.md tool with the documented kind', () => {
  const expected = parseInterfaceTools();
  assert.ok(expected.size > 50, 'parser should find all R1-R11 tools');

  const actual: Record<string, string> = {};
  for (const entry of TOOL_REGISTRY) actual[entry.name] = entry.kind;

  const expectedKinds: Record<string, string> = {};
  for (const [name, info] of expected) expectedKinds[name] = info.kind;

  assert.deepEqual(actual, expectedKinds);
});

test('every registry entry is unique with a valid kind and requirement', () => {
  const seen = new Set<string>();
  for (const entry of TOOL_REGISTRY) {
    assert.match(entry.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(!seen.has(entry.name), `duplicate ${entry.name}`);
    seen.add(entry.name);
    assert.ok(['read', 'nav', 'mutate'].includes(entry.kind), `bad kind for ${entry.name}`);
    assert.match(entry.requirement, /^R(?:[1-9]|1[0-2])$/);
    assert.match(entry.milestone, /^M[0-6]$/);
  }
});

test('approval tools are the only unclassified tools', () => {
  const text = readFileSync(new URL('../../INTERFACE.md', import.meta.url), 'utf8');
  for (const name of APPROVAL_TOOLS) {
    assert.ok(text.includes(`\`${name}\``), `${name} must be documented`);
    assert.equal(TOOL_KINDS[name], undefined, `${name} must not be in TOOL_KINDS`);
  }
});

test('M1 registry slice is exactly the read-only core', () => {
  const m1 = TOOL_REGISTRY.filter((entry) => entry.milestone === 'M1');
  assert.deepEqual(
    m1.map((entry) => entry.name).sort(),
    [
      'buffer_list',
      'buffer_read',
      'builder_open_project',
      'builder_status',
      'diagnostics_get',
      'file_open',
      'project_files',
      'project_info',
      'workbench_focus',
      'workbench_state',
    ]
  );
  assert.ok(m1.every((entry) => entry.kind === 'read' || entry.kind === 'nav'));
});

test('M2 registry slice is exactly the R4 mutating tools', () => {
  const m2 = TOOL_REGISTRY.filter((entry) => entry.milestone === 'M2');
  assert.deepEqual(
    m2.map((entry) => entry.name).sort(),
    [
      'buffer_apply_edits',
      'buffer_close',
      'buffer_format',
      'buffer_redo',
      'buffer_reload',
      'buffer_save',
      'buffer_save_all',
      'buffer_undo',
      'file_create',
      'file_delete',
      'file_rename',
    ]
  );
  assert.ok(m2.every((entry) => entry.kind === 'mutate' && entry.requirement === 'R4'));
});

test('M3 registry slice is exactly R7 jobs and R8 terminal tools', () => {
  const m3 = TOOL_REGISTRY.filter((entry) => entry.milestone === 'M3');
  assert.deepEqual(
    m3.map((entry) => entry.name).sort(),
    [
      'build_clean',
      'build_start',
      'build_targets_list',
      'job_cancel',
      'job_read',
      'jobs_list',
      'run_commands_list',
      'run_start',
      'terminal_close',
      'terminal_input',
      'terminal_list',
      'terminal_open',
      'terminal_read',
      'terminal_resize',
    ]
  );
  assert.ok(m3.every((entry) => entry.requirement === 'R7' || entry.requirement === 'R8'));
  assert.equal(TOOL_KINDS.terminal_open, 'nav');
  assert.equal(TOOL_KINDS.terminal_resize, 'nav');
  assert.equal(TOOL_KINDS.terminal_input, 'mutate');
  assert.equal(TOOL_KINDS.build_start, 'mutate');
});

test('M4 registry slice is exactly R6 search and code-intelligence tools', () => {
  const m4 = TOOL_REGISTRY.filter((entry) => entry.milestone === 'M4');
  assert.deepEqual(
    m4.map((entry) => entry.name).sort(),
    [
      'files_find',
      'lsp_apply_action',
      'lsp_code_actions',
      'lsp_definition',
      'lsp_hover',
      'lsp_rename',
      'project_replace',
      'project_search',
      'symbols_get',
    ]
  );
  assert.ok(m4.every((entry) => entry.requirement === 'R6'));
  assert.equal(TOOL_KINDS.lsp_apply_action, 'mutate');
  assert.equal(TOOL_KINDS.lsp_rename, 'mutate');
  assert.equal(TOOL_KINDS.project_replace, 'mutate');
  assert.equal(TOOL_KINDS.project_search, 'read');
});

test('M5 registry slice is exactly R9 git, R10 debugger and R11 settings tools', () => {
  const m5 = TOOL_REGISTRY.filter((entry) => entry.milestone === 'M5');
  assert.deepEqual(
    m5.map((entry) => entry.name).sort(),
    [
      'debug_breakpoint_remove',
      'debug_breakpoint_set',
      'debug_breakpoints_list',
      'debug_control',
      'debug_stack',
      'debug_start',
      'debug_state',
      'git_branch_create',
      'git_branches',
      'git_commit',
      'git_diff',
      'git_log',
      'git_push',
      'git_stage',
      'git_status',
      'git_switch_branch',
      'git_unstage',
      'notification_show',
      'settings_get',
      'settings_set',
    ]
  );
  assert.equal(m5.length, 20);
  assert.ok(m5.every((entry) => ['R9', 'R10', 'R11'].includes(entry.requirement)));
  assert.equal(TOOL_KINDS.notification_show, 'nav');
  assert.equal(TOOL_KINDS.settings_set, 'mutate');
  assert.equal(TOOL_KINDS.git_commit, 'mutate');
  assert.equal(TOOL_KINDS.debug_control, 'mutate');
});
