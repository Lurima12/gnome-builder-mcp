import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../src/bridge/client.js';
import type { Config } from '../src/config.js';
import { registerAllTools } from '../src/tools/register.js';

const SERVER_CONFIG: Config = { confirmMode: 'server', approvalTtlSeconds: 120, configPath: '/tmp/unused' };
const CLIENT_CONFIG: Config = { ...SERVER_CONFIG, confirmMode: 'client' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): { repo: string; bare: string } {
  const base = mkdtempSync(join(tmpdir(), 'gbmcp-m5-'));
  const repo = join(base, 'repo');
  const bare = join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['init', '-q', '--bare', bare]);
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  writeFileSync(join(repo, 'a.txt'), 'first\n');
  writeFileSync(join(repo, 'b.txt'), 'second\n');
  git(repo, 'add', 'a.txt', 'b.txt');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  return { repo, bare };
}

type Handler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

async function setup(handler: Handler, config: Config = SERVER_CONFIG) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const bridge: BridgeLike = {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      return (await handler(method, params)) as T;
    },
  };
  const server = new McpServer({ name: 'm5-test', version: '0.0.1' });
  registerAllTools(server, { bridge, config });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'm5-client', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    calls,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content[0]?.type === 'text' ? (content[0].text ?? '') : '';
      return { isError: result.isError === true, body: text ? JSON.parse(text) : null };
    },
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

function statusBridge(repo: string): Handler {
  return async (method) => {
    if (method === 'Status') {
      return {
        plugin_version: '0.0.1',
        protocol: 1,
        project: { name: 'repo', root: repo },
        workspace_id: 'primary',
        pages_open: 0,
        jobs: { active: 0 },
      };
    }
    throw new Error(`unexpected bridge method ${method}`);
  };
}

test('R9 reads and git mutations execute against a real repository', async () => {
  const { repo, bare } = makeRepo();
  const env = await setup(statusBridge(repo));
  try {
    const st0 = await env.call('git_status');
    assert.equal(st0.isError, false);
    assert.equal(st0.body.branch, 'main');
    assert.equal(st0.body.upstream, 'origin/main');
    assert.equal(st0.body.clean, true);

    const branches = await env.call('git_branches');
    assert.equal(branches.body.current, 'main');
    assert.equal(branches.body.local.length, 1);
    assert.ok(branches.body.remotes.includes('origin/main'));

    const log0 = await env.call('git_log', { limit: 5 });
    assert.equal(log0.body.count, 1);
    assert.equal(log0.body.commits[0].subject, 'init');

    writeFileSync(join(repo, 'a.txt'), 'first\nchanged\n');
    writeFileSync(join(repo, 'new.txt'), 'new file\n');
    const st1 = await env.call('git_status');
    assert.deepEqual(st1.body.unstaged, [{ path: 'a.txt', status: 'M' }]);
    assert.deepEqual(st1.body.untracked, ['new.txt']);

    const diff = await env.call('git_diff', { path: 'a.txt' });
    assert.match(diff.body.diff, /\+changed/);
    const escapeDiff = await env.call('git_diff', { path: '../outside' });
    assert.equal(escapeDiff.isError, true);
    assert.equal(escapeDiff.body.code, 'not_in_project');

    const stageProp = await env.call('git_stage', { paths: ['a.txt', 'new.txt'] });
    assert.equal(stageProp.body.approval_required, true);
    assert.equal(stageProp.body.preview.cwd, repo);
    assert.equal(stageProp.body.preview.paths.length, 2);
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '', 'proposal must not stage');
    const stageApply = await env.call('approval_apply', { approval_id: stageProp.body.approval_id });
    assert.equal(stageApply.isError, false);
    assert.equal(stageApply.body.result.staged, true);
    assert.deepEqual(git(repo, 'diff', '--cached', '--name-only').split('\n').sort(), ['a.txt', 'new.txt']);

    const stagedDiff = await env.call('git_diff', { staged: true, path: 'new.txt' });
    assert.match(stagedDiff.body.diff, /\+new file/);

    const unstageProp = await env.call('git_unstage', { paths: ['new.txt'] });
    const unstageApply = await env.call('approval_apply', { approval_id: unstageProp.body.approval_id });
    assert.equal(unstageApply.isError, false);
    assert.equal(git(repo, 'diff', '--cached', '--name-only').split('\n').sort().join(','), 'a.txt');

    const commitProp = await env.call('git_commit', { message: 'update a' });
    assert.equal(commitProp.body.approval_required, true);
    assert.equal(commitProp.body.preview.message, 'update a');
    assert.deepEqual(commitProp.body.preview.staged, [{ path: 'a.txt', status: 'M' }]);
    assert.match(commitProp.body.preview.shortstat, /1 file changed/);
    const commitApply = await env.call('approval_apply', { approval_id: commitProp.body.approval_id });
    assert.equal(commitApply.isError, false);
    assert.equal(git(repo, 'log', '-1', '--format=%s'), 'update a');

    const createProp = await env.call('git_branch_create', { name: 'feature-x' });
    const createApply = await env.call('approval_apply', { approval_id: createProp.body.approval_id });
    assert.equal(createApply.isError, false);
    assert.ok(git(repo, 'branch', '--list', 'feature-x'));

    const switchProp = await env.call('git_switch_branch', { name: 'feature-x' });
    const switchApply = await env.call('approval_apply', { approval_id: switchProp.body.approval_id });
    assert.equal(switchApply.isError, false);
    assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature-x');

    writeFileSync(join(repo, 'b.txt'), 'third\n');
    git(repo, 'add', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'feature commit');
    const pushProp = await env.call('git_push', { remote: 'origin' });
    assert.equal(pushProp.body.preview.remote, 'origin');
    assert.equal(pushProp.body.preview.remote_url, bare);
    assert.equal(pushProp.body.preview.set_upstream, true);
    const pushApply = await env.call('approval_apply', { approval_id: pushProp.body.approval_id });
    assert.equal(pushApply.isError, false);
    assert.equal(git(bare, 'rev-parse', 'refs/heads/feature-x'), git(repo, 'rev-parse', 'HEAD'));
  } finally {
    await env.close();
    rmSync(join(repo, '..'), { recursive: true, force: true });
  }
});

test('C1-C5 R9 mutations block, apply once, detect drift and support client mode', async () => {
  const { repo } = makeRepo();
  const env = await setup(statusBridge(repo));
  try {
    writeFileSync(join(repo, 'a.txt'), 'draft\n');
    const headBefore = git(repo, 'rev-parse', 'HEAD');
    const stageProp = await env.call('git_stage', { paths: ['a.txt'] });
    assert.equal(stageProp.body.approval_required, true);
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '', 'proposal must not stage');
    const discard = await env.call('approval_discard', { approval_id: stageProp.body.approval_id });
    assert.equal(discard.body.executed, false);
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');

    const driftStage = await env.call('git_stage', { paths: ['a.txt'] });
    writeFileSync(join(repo, 'a.txt'), 'changed after proposal\n');
    const driftApply = await env.call('approval_apply', { approval_id: driftStage.body.approval_id });
    assert.equal(driftApply.isError, true);
    assert.equal(driftApply.body.code, 'conflict');
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), '', 'drift must not stage');

    const applyStageProp = await env.call('git_stage', { paths: ['a.txt'] });
    const applyStage = await env.call('approval_apply', { approval_id: applyStageProp.body.approval_id });
    assert.equal(applyStage.isError, false);
    const replay = await env.call('approval_apply', { approval_id: applyStageProp.body.approval_id });
    assert.equal(replay.isError, true);
    assert.equal(replay.body.code, 'not_found');

    const dryCommit = await env.call('git_commit', { message: 'dry', dry_run: true });
    assert.equal(dryCommit.body.dry_run, true);
    assert.equal(dryCommit.body.preview.message, 'dry');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore);

    const driftCommit = await env.call('git_commit', { message: 'commit drift' });
    writeFileSync(join(repo, 'a.txt'), 'restaged change\n');
    git(repo, 'add', 'a.txt');
    const driftCommitApply = await env.call('approval_apply', { approval_id: driftCommit.body.approval_id });
    assert.equal(driftCommitApply.isError, true);
    assert.equal(driftCommitApply.body.code, 'conflict');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore, 'drift commit must not commit');

    const driftBranch = await env.call('git_branch_create', { name: 'temp-branch' });
    git(repo, 'branch', 'temp-branch');
    const driftBranchApply = await env.call('approval_apply', { approval_id: driftBranch.body.approval_id });
    assert.equal(driftBranchApply.isError, true);
    assert.equal(driftBranchApply.body.code, 'conflict');

    const driftSwitch = await env.call('git_branch_create', { name: 'other-branch' });
    const switchProp = await env.call('git_switch_branch', { name: 'other-branch' });
    assert.equal(switchProp.isError, true, 'another branch cannot be created after proposal');
    assert.equal(driftSwitch.body.approval_required, true);
    // discard the unused approval to leave zero pending
    await env.call('approval_discard', { approval_id: driftSwitch.body.approval_id });
  } finally {
    await env.close();
  }

  const clientEnv = await setup(statusBridge(repo), CLIENT_CONFIG);
  try {
    const status = await clientEnv.call('builder_status');
    assert.equal(status.body.approval_mode, 'client');
    const dry = await clientEnv.call('git_commit', { message: 'x', dry_run: true });
    assert.equal(dry.body.dry_run, true);
    const direct = await clientEnv.call('git_commit', { message: 'client commit' });
    assert.equal(direct.isError, false);
    assert.equal(direct.body.applied, true);
    assert.equal(git(repo, 'log', '-1', '--format=%s'), 'client commit');
  } finally {
    await clientEnv.close();
    rmSync(join(repo, '..'), { recursive: true, force: true });
  }
});

test('R10/R11 reads, nav, and gated mutations honor C1-C5 with a mock bridge', async () => {
  let settingsValue = true;
  const applied: string[] = [];
  const debuggerName = 'GbpGdbDebugger';
  const breakpoints: Array<Record<string, unknown>> = [];
  const env = await setup(async (method, params) => {
    switch (method) {
      case 'Status':
        return { plugin_version: '0.0.1', protocol: 1, project: { name: 'demo', root: '/tmp/demo' }, jobs: { active: 0 } };
      case 'DebugState':
        return { active: true, debugger: { display_name: debuggerName, is_running: false }, c_language_supported: true };
      case 'DebugBreakpointsList':
        return { active: true, debugger: debuggerName, count: breakpoints.length, breakpoints };
      case 'DebugStack':
        return { active: true, threads: [{ id: '1', group: 'i1' }], frames: [{ depth: 0, function: 'main' }], locals: [], params: [] };
      case 'DebugBreakpointPlan': {
        assert.equal(params.line, 5);
        return { mode: 'set', active: true, debugger: debuggerName, path: 'main.c', line: 5, condition: null, breakpoints };
      }
      case 'DebugBreakpointRemovePlan':
        return {
          mode: 'remove',
          active: true,
          debugger: debuggerName,
          breakpoint: { id: '1', file: 'main.c', line: 5 },
          breakpoints,
        };
      case 'DebugStartPlan':
        return {
          command_id: 'hello@exe',
          display_name: 'hello',
          kind: 'utility',
          argv: ['/bin/echo', 'hi'],
          cwd: '/tmp/demo',
          install_before_run: true,
          project_root: '/tmp/demo',
          active: false,
          debug_tool_available: true,
          c_language_supported: true,
        };
      case 'DebugControlPlan':
        return {
          action: params.action,
          movement: params.action === 'continue' ? 1 : null,
          active: true,
          debugger: debuggerName,
          is_running: false,
          project_root: '/tmp/demo',
        };
      case 'DebugBreakpointSet':
        applied.push('DebugBreakpointSet');
        breakpoints.push({ id: '1', file: 'main.c', line: 5, condition: null });
        return { set: true, path: 'main.c', line: 5, count: 1, breakpoints };
      case 'DebugBreakpointRemove':
        applied.push('DebugBreakpointRemove');
        breakpoints.length = 0;
        return { removed: true, count: 0, breakpoints: [] };
      case 'DebugStart':
        applied.push('DebugStart');
        return { started: true, active: true, command_id: 'hello@exe' };
      case 'DebugControl':
        applied.push(`DebugControl:${params.action}`);
        return { action: params.action, moved: true };
      case 'SettingsGet': {
        const list = [
          {
            schema: 'org.gnome.builder.editor',
            key: 'show-line-numbers',
            type: 'boolean',
            value: settingsValue,
            default: true,
            description: 'Show line numbers in the editor.',
            scope: 'global',
          },
        ];
        return { schema: params.schema ?? null, key: params.key ?? null, count: 1, settings: list };
      }
      case 'SettingsPlan':
        return {
          schema: params.schema,
          key: params.key,
          type: 'boolean',
          scope: 'global',
          description: 'Show line numbers in the editor.',
          old_value: settingsValue,
          new_value: params.value,
          changed: settingsValue !== params.value,
        };
      case 'SettingsSet':
        applied.push('SettingsSet');
        if (params.expected_old !== settingsValue) {
          throw new BridgeCallError('conflict', 'Setting changed since preview.');
        }
        {
          const oldValue = settingsValue;
          settingsValue = params.value as boolean;
          return { changed: true, schema: params.schema, key: params.key, type: 'boolean', old_value: oldValue, new_value: settingsValue };
        }
      case 'Notify':
        applied.push('Notify');
        return { shown: true, notification_id: 'n1', title: params.title };
      default:
        throw new Error(`unexpected method ${method}`);
    }
  });
  try {
    const state = await env.call('debug_state');
    assert.equal(state.body.active, true);
    assert.equal(state.body.debugger.display_name, debuggerName);
    const bpList = await env.call('debug_breakpoints_list');
    assert.equal(bpList.body.count, 0);
    const stack = await env.call('debug_stack', { thread_id: '1', frame_index: 0 });
    assert.equal(stack.body.active, true);
    assert.equal(stack.body.frames[0].function, 'main');

    const settingsRead = await env.call('settings_get', { schema: 'org.gnome.builder.editor', key: 'show-line-numbers' });
    assert.equal(settingsRead.body.settings[0].value, true);
    const notify = await env.call('notification_show', { title: 'Hi', body: 'there' });
    assert.equal(notify.body.shown, true);
    assert.deepEqual(applied, ['Notify'], 'notification_show is nav and executes directly');

    // C1: every M5/R10-R11 mutation proposes without executing.
    const bpProp = await env.call('debug_breakpoint_set', { path: 'main.c', line: 5 });
    assert.equal(bpProp.body.approval_required, true);
    assert.equal(bpProp.body.preview.path, 'main.c');
    const removeProp = await env.call('debug_breakpoint_remove', { breakpoint_id: '1' });
    assert.equal(removeProp.body.approval_required, true);
    const startProp = await env.call('debug_start');
    assert.equal(startProp.body.approval_required, true);
    assert.deepEqual(startProp.body.preview.argv, ['/bin/echo', 'hi']);
    const controlProp = await env.call('debug_control', { action: 'continue' });
    assert.equal(controlProp.body.approval_required, true);
    const setProp = await env.call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: false,
    });
    assert.equal(setProp.body.approval_required, true);
    assert.equal(setProp.body.preview.old_value, true);
    assert.equal(setProp.body.preview.new_value, false);
    assert.deepEqual(applied, ['Notify'], 'proposals must not execute mutations');

    // C4: drift before apply returns conflict with zero execution.
    settingsValue = false;
    const driftSet = await env.call('approval_apply', { approval_id: setProp.body.approval_id });
    assert.equal(driftSet.isError, true);
    assert.equal(driftSet.body.code, 'conflict');
    assert.equal(applied.includes('SettingsSet'), false);
    settingsValue = true;

    // C2/C3: apply once; replay fails. The drifted approval was consumed by the failed apply.
    const setProp2 = await env.call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: false,
    });
    assert.equal(setProp2.body.approval_required, true);
    const setApply = await env.call('approval_apply', { approval_id: setProp2.body.approval_id });
    assert.equal(setApply.isError, false);
    assert.equal(setApply.body.result.new_value, false);
    assert.equal(settingsValue, false);
    const setReplay = await env.call('approval_apply', { approval_id: setProp2.body.approval_id });
    assert.equal(setReplay.isError, true);
    assert.equal(setReplay.body.code, 'not_found');

    for (const prop of [bpProp, removeProp, startProp, controlProp]) {
      const res = await env.call('approval_apply', { approval_id: prop.body.approval_id });
      assert.equal(res.isError, false, JSON.stringify(res.body));
    }
    assert.deepEqual(applied, [
      'Notify',
      'SettingsSet',
      'DebugBreakpointSet',
      'DebugBreakpointRemove',
      'DebugStart',
      'DebugControl:continue',
    ]);

    const drySet = await env.call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: true,
      dry_run: true,
    });
    assert.equal(drySet.body.dry_run, true);
    assert.equal(drySet.body.preview.old_value, false);
  } finally {
    await env.close();
  }

  const clientEnv = await setup(
    async (method, params) => {
      if (method === 'Status') return { project: { name: 'demo', root: '/tmp/demo' }, jobs: { active: 0 } };
      if (method === 'SettingsPlan') {
        return {
          schema: params.schema,
          key: params.key,
          type: 'boolean',
          scope: 'global',
          description: 'desc',
          old_value: true,
          new_value: params.value,
          changed: true,
        };
      }
      if (method === 'SettingsSet') return { changed: true, new_value: params.value };
      if (method === 'DebugControlPlan') {
        return { action: params.action, movement: 1, active: true, debugger: 'Gbis', is_running: false, project_root: '/tmp/demo' };
      }
      if (method === 'DebugControl') return { action: params.action, moved: true };
      if (method === 'Notify') return { shown: true, title: params.title };
      throw new Error(`unexpected ${method}`);
    },
    CLIENT_CONFIG
  );
  try {
    const status = await clientEnv.call('builder_status');
    assert.equal(status.body.approval_mode, 'client');
    const direct = await clientEnv.call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: false,
    });
    assert.equal(direct.isError, false);
    assert.equal(direct.body.applied, true);
    const directDebug = await clientEnv.call('debug_control', { action: 'step_over' });
    assert.equal(directDebug.isError, false);
    assert.equal(directDebug.body.applied, true);
  } finally {
    await clientEnv.close();
  }
});
