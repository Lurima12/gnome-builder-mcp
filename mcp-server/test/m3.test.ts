import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../src/bridge/client.js';
import type { Config } from '../src/config.js';
import { registerAllTools } from '../src/tools/register.js';

interface FakeJob {
  job_id: string;
  kind: string;
  state: string;
  title: string;
  command_id?: string;
  argv?: string[];
  cwd?: string;
  target?: string;
}

interface FakeTerminal {
  terminal_id: string;
  title: string;
  cwd: string;
  running: boolean;
  columns: number;
  rows: number;
}

const M3_MUTATION_METHODS = new Set([
  'BuildStart',
  'RunStart',
  'JobCancel',
  'TerminalInput',
  'TerminalClose',
]);

class FakeM3 {
  root: string;
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  buildConfigured = true;
  buildBusy = false;
  jobSeq = 1;
  terminalSeq = 2;
  jobs = new Map<string, FakeJob>();
  terminals = new Map<string, FakeTerminal>();
  runPlan = {
    command_id: 'hello@exe',
    display_name: 'hello',
    kind: 'utility',
    argv: ['/bin/echo', 'hi'],
    cwd: '',
    install_before_run: true,
    project_root: '',
    root: '',
  };

  constructor(root: string) {
    this.root = root;
    this.runPlan.cwd = root;
    this.runPlan.project_root = root;
    this.runPlan.root = root;
    this.jobs.set('job-run', {
      job_id: 'job-run',
      kind: 'run',
      state: 'running',
      title: 'echo',
      command_id: 'hello@exe',
      argv: ['/bin/echo', 'hi'],
      cwd: root,
    });
    this.terminals.set('terminal-1', {
      terminal_id: 'terminal-1',
      title: 'Terminal',
      cwd: root,
      running: true,
      columns: 80,
      rows: 24,
    });
  }

  mutationCalls(): string[] {
    return this.calls.filter((c) => M3_MUTATION_METHODS.has(c.method)).map((c) => c.method);
  }

  targetList() {
    return [
      { name: 'hello', display_name: 'hello', kind: 'executable', language: 'c', priority: 0 },
    ];
  }

  newJob(kind: string, fields: Partial<FakeJob> = {}): FakeJob {
    const id = `job-${this.jobSeq++}`;
    const job: FakeJob = { job_id: id, kind, state: 'running', title: kind, ...fields };
    this.jobs.set(id, job);
    return job;
  }

  bridge: BridgeLike = {
    call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      this.calls.push({ method, params });
      return (await this.handle(method, params)) as T;
    },
  };

  async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'Status':
        return {
          plugin_version: '0.0.1',
          protocol: 1,
          project: { name: 'demo', root: this.root },
          workspace_id: 'primary',
          pages_open: 0,
          jobs: { active: [...this.jobs.values()].filter((j) => j.state === 'running').length },
        };
      case 'BuildTargetsList':
        return {
          root: this.root,
          build_system: { id: 'meson', display_name: 'Meson', project_version: '1.0' },
          configs: [{ id: 'default', display_name: 'Default', current: true, ready: true }],
          current_config_id: 'default',
          targets: this.targetList(),
          default_target: null,
          build: { pipeline_ready: true, can_build: true, busy: this.buildBusy },
          target_error: null,
        };
      case 'BuildPlan': {
        const kind = params.kind === 'clean' ? 'clean' : 'build';
        const rebuild = kind === 'build' && params.rebuild === true;
        if (!this.buildConfigured) throw new BridgeCallError('unsupported', 'Build is not configured');
        if (this.buildBusy) throw new BridgeCallError('builder_busy', 'A build is already running.');
        const targetName = typeof params.target === 'string' && params.target ? params.target : null;
        if (kind === 'clean' && targetName) {
          throw new BridgeCallError('unsupported', 'Builder pipeline clean is project-wide');
        }
        let target = null;
        if (targetName) {
          target = this.targetList().find((t) => t.name === targetName) ?? null;
          if (!target) throw new BridgeCallError('not_found', `Unknown build target: ${targetName}`);
        }
        return {
          kind,
          action: kind === 'clean' ? 'clean' : rebuild ? 'rebuild' : 'build',
          phase: kind === 'clean' ? 'clean' : rebuild ? 'rebuild' : 'build',
          rebuild,
          root: this.root,
          build_system: 'Meson',
          config: { id: 'default', display_name: 'Default' },
          target,
          target_name: target?.name ?? null,
          default_target: null,
          builddir: '/builddir',
          srcdir: this.root,
          can_build: true,
          pipeline_ready: true,
          available_targets: this.targetList().map((t) => t.name),
        };
      }
      case 'BuildStart': {
        if (this.buildBusy) throw new BridgeCallError('conflict', 'build started since preview');
        const kind = params.kind === 'clean' ? 'clean' : 'build';
        return this.newJob(kind === 'clean' ? 'clean' : 'build', {
          title: kind === 'clean' ? 'clean' : String(params.rebuild ? 'rebuild' : 'build'),
          target: typeof params.target === 'string' ? params.target : undefined,
        });
      }
      case 'RunCommandsList':
        return {
          root: this.root,
          count: 1,
          default_command_id: 'hello@exe',
          commands: [{ ...this.runPlan, id: 'hello@exe', default: true }],
        };
      case 'RunPlan':
        if (params.command_id !== undefined && params.command_id !== 'hello@exe') {
          throw new BridgeCallError('not_found', `Unknown run command: ${params.command_id}`);
        }
        if (this.runPlan.install_before_run && this.buildBusy) {
          throw new BridgeCallError('builder_busy', 'A build is already running.');
        }
        return { ...this.runPlan, argv: [...this.runPlan.argv] };
      case 'RunStart': {
        if (JSON.stringify(params.expected_argv) !== JSON.stringify(this.runPlan.argv)) {
          throw new BridgeCallError('conflict', 'Run command argv changed since preview.');
        }
        if (params.expected_cwd !== this.runPlan.cwd) {
          throw new BridgeCallError('conflict', 'Run command cwd changed since preview.');
        }
        return this.newJob('run', {
          title: this.runPlan.display_name ?? 'run',
          command_id: this.runPlan.command_id,
          argv: [...this.runPlan.argv],
          cwd: this.runPlan.cwd,
        });
      }
      case 'JobsList':
        return {
          active_count: [...this.jobs.values()].filter((j) => j.state === 'running').length,
          count: this.jobs.size,
          jobs: [...this.jobs.values()],
        };
      case 'JobGet': {
        const job = this.jobs.get(String(params.job_id));
        if (!job) throw new BridgeCallError('not_found', `No job with id ${params.job_id}.`);
        return { ...job };
      }
      case 'JobRead': {
        const job = this.jobs.get(String(params.job_id));
        if (!job) throw new BridgeCallError('not_found', `No job with id ${params.job_id}.`);
        return {
          ...job,
          text: 'chunk',
          cursor: Number(params.cursor ?? 0),
          next_cursor: Number(params.cursor ?? 0) + 5,
          bytes_read: 5,
          truncated: false,
          eof: true,
        };
      }
      case 'JobCancel': {
        const job = this.jobs.get(String(params.job_id));
        if (!job) throw new BridgeCallError('not_found', `No job with id ${params.job_id}.`);
        if (params.expected_state !== undefined && job.state !== params.expected_state) {
          throw new BridgeCallError('conflict', `Job ${job.job_id} is no longer ${params.expected_state}.`);
        }
        if (job.state !== 'running') throw new BridgeCallError('conflict', `Job ${job.job_id} is not running.`);
        job.state = 'cancelled';
        return { job_id: job.job_id, cancel_requested: true, state: job.state };
      }
      case 'TerminalList':
        return {
          count: this.terminals.size,
          terminals: [...this.terminals.values()].map((t) => ({ ...t })),
          project_root: this.root,
        };
      case 'TerminalGet': {
        const term = this.terminals.get(String(params.terminal_id));
        if (!term) throw new BridgeCallError('not_found', `No terminal with id ${params.terminal_id}.`);
        return { ...term };
      }
      case 'TerminalOpen': {
        const cwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : this.root;
        const id = `terminal-${this.terminalSeq++}`;
        const term: FakeTerminal = {
          terminal_id: id,
          title: 'Terminal',
          cwd,
          running: true,
          columns: 80,
          rows: 24,
        };
        this.terminals.set(id, term);
        return { opened: true, ...term };
      }
      case 'TerminalRead': {
        const term = this.terminals.get(String(params.terminal_id));
        if (!term) throw new BridgeCallError('not_found', `No terminal with id ${params.terminal_id}.`);
        return {
          ...term,
          text: 'term output',
          cursor: 11,
          next_cursor: 11,
          bytes_read: 11,
          truncated: false,
          eof: false,
        };
      }
      case 'TerminalResize': {
        const term = this.terminals.get(String(params.terminal_id));
        if (!term) throw new BridgeCallError('not_found', `No terminal with id ${params.terminal_id}.`);
        term.columns = Number(params.columns);
        term.rows = Number(params.rows);
        return { resized: true, terminal_id: term.terminal_id, columns: term.columns, rows: term.rows };
      }
      case 'TerminalInput': {
        const term = this.terminals.get(String(params.terminal_id));
        if (!term) throw new BridgeCallError('not_found', `No terminal with id ${params.terminal_id}.`);
        if (!term.running) throw new BridgeCallError('conflict', 'Terminal has exited.');
        if (params.expected_cwd !== undefined && term.cwd !== params.expected_cwd) {
          throw new BridgeCallError('conflict', 'Terminal cwd changed since preview.');
        }
        return {
          sent: true,
          terminal_id: term.terminal_id,
          cwd: term.cwd,
          bytes: Buffer.byteLength(String(params.payload), 'utf8'),
        };
      }
      case 'TerminalClose': {
        const term = this.terminals.get(String(params.terminal_id));
        if (!term) throw new BridgeCallError('not_found', `No terminal with id ${params.terminal_id}.`);
        this.terminals.delete(term.terminal_id);
        return { closed: true, terminal_id: term.terminal_id, title: term.title, cwd: term.cwd };
      }
      default:
        throw new Error(`fake M3 bridge: unexpected ${method}`);
    }
  }
}

interface Env {
  fake: FakeM3;
  root: string;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; body: any }>;
  close: () => Promise<void>;
}

function makeConfig(confirmMode: 'server' | 'client' = 'server'): Config {
  return { confirmMode, approvalTtlSeconds: 120, configPath: '/tmp/unused' };
}

async function setup(confirmMode: 'server' | 'client' = 'server'): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'gbmcp-m3-'));
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'file.txt'), 'x\n', 'utf8');
  const fake = new FakeM3(root);
  const server = new McpServer({ name: 'test-m3', version: '0.0.1' });
  registerAllTools(server, { bridge: fake.bridge, config: makeConfig(confirmMode) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-m3-client', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    fake,
    root,
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content[0]?.type === 'text' ? (content[0].text ?? '') : '';
      return { isError: result.isError === true, body: text ? JSON.parse(text) : null };
    },
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('M3 read/nav tools forward params; terminal_open enforces project cwd scope', async () => {
  const env = await setup();
  try {
    assert.equal((await env.call('build_targets_list')).body.build_system.id, 'meson');
    assert.equal((await env.call('run_commands_list')).body.default_command_id, 'hello@exe');
    assert.equal((await env.call('jobs_list')).body.count, 1);

    const jobRead = await env.call('job_read', { job_id: 'job-run', cursor: 2, max_bytes: 10 });
    assert.equal(jobRead.isError, false);
    assert.deepEqual(env.fake.calls.at(-1), { method: 'JobRead', params: { job_id: 'job-run', cursor: 2, max_bytes: 10 } });

    const termList = await env.call('terminal_list');
    assert.equal(termList.body.count, 1);
    const termRead = await env.call('terminal_read', { terminal_id: 'terminal-1', cursor: 0, max_bytes: 32 });
    assert.equal(termRead.body.text, 'term output');
    const resize = await env.call('terminal_resize', { terminal_id: 'terminal-1', columns: 100, rows: 30 });
    assert.equal(resize.body.columns, 100);
    assert.equal(resize.body.rows, 30);

    const before = env.fake.calls.length;
    const openDefault = await env.call('terminal_open');
    assert.equal(openDefault.isError, false);
    assert.equal(openDefault.body.terminal_id, 'terminal-2');
    assert.equal(openDefault.body.cwd, env.root);
    assert.deepEqual(env.fake.calls.at(-1), { method: 'TerminalOpen', params: {} });

    const openSub = await env.call('terminal_open', { cwd: 'sub' });
    assert.equal(openSub.isError, false);
    assert.equal(openSub.body.cwd, join(env.root, 'sub'));
    assert.deepEqual(env.fake.calls.at(-1), { method: 'TerminalOpen', params: { cwd: join(env.root, 'sub') } });

    const beforeTerminalOpen = env.fake.calls.filter((c) => c.method === 'TerminalOpen').length;
    const escape = await env.call('terminal_open', { cwd: '../escape' });
    assert.equal(escape.isError, true);
    assert.equal(escape.body.code, 'not_in_project');
    const notDir = await env.call('terminal_open', { cwd: 'file.txt' });
    assert.equal(notDir.isError, true);
    assert.equal(notDir.body.code, 'invalid_params');
    assert.equal(
      env.fake.calls.filter((c) => c.method === 'TerminalOpen').length,
      beforeTerminalOpen,
      'invalid terminal_open cwd must not reach TerminalOpen'
    );
    assert.ok(before > 0);
  } finally {
    await env.close();
  }
});

const M3_C1_CASES: Array<{ tool: string; args: Record<string, unknown>; check: (preview: any, root: string) => void }> = [
  {
    tool: 'build_start',
    args: {},
    check: (p) => {
      assert.equal(p.phase, 'build');
      assert.equal(p.build_system, 'Meson');
      assert.equal(p.target, null);
    },
  },
  {
    tool: 'build_clean',
    args: {},
    check: (p) => {
      assert.equal(p.scope, 'project');
      assert.equal(p.phase, 'clean');
    },
  },
  {
    tool: 'run_start',
    args: {},
    check: (p, root) => {
      assert.deepEqual(p.argv, ['/bin/echo', 'hi']);
      assert.equal(p.cwd, root);
      assert.equal(p.install_before_run, true);
    },
  },
  {
    tool: 'job_cancel',
    args: { job_id: 'job-run' },
    check: (p) => {
      assert.equal(p.job_id, 'job-run');
      assert.equal(p.action, 'terminate run subprocess');
    },
  },
  {
    tool: 'terminal_input',
    args: { terminal_id: 'terminal-1', text: 'echo hi', keys: ['enter'] },
    check: (p, root) => {
      assert.equal(p.payload, 'echo hi\r');
      assert.equal(p.bytes, 8);
      assert.equal(p.cwd, root);
      assert.deepEqual(p.keys, ['enter']);
    },
  },
  {
    tool: 'terminal_close',
    args: { terminal_id: 'terminal-1' },
    check: (p, root) => {
      assert.equal(p.terminal_id, 'terminal-1');
      assert.equal(p.cwd, root);
      assert.equal(p.running, true);
    },
  },
];

test('C1 server mode blocks every M3 mutation with approval_required and zero changes', async () => {
  for (const item of M3_C1_CASES) {
    const env = await setup();
    try {
      const { isError, body } = await env.call(item.tool, item.args);
      assert.equal(isError, false, item.tool);
      assert.equal(body.approval_required, true, item.tool);
      assert.equal(body.code, 'approval_required', item.tool);
      assert.equal(body.tool, item.tool);
      assert.equal(typeof body.approval_id, 'string');
      assert.ok(body.preview, item.tool);
      item.check(body.preview, env.root);
      assert.deepEqual(env.fake.mutationCalls(), [], `${item.tool} mutated in server mode`);
      const status = await env.call('builder_status');
      assert.equal(status.body.pending_approvals, 1, item.tool);
      assert.equal(status.body.jobs.active, 1);
    } finally {
      await env.close();
    }
  }
});

test('M3 previews dry_run, apply once, discard and replay are truthful', async () => {
  const env = await setup();
  try {
    const dryBuild = await env.call('build_start', { target: 'hello', dry_run: true });
    assert.equal(dryBuild.body.dry_run, true);
    assert.equal(dryBuild.body.preview.target.name, 'hello');
    assert.deepEqual(env.fake.mutationCalls(), []);

    const prop = await env.call('build_start', { target: 'hello' });
    const applied = await env.call('approval_apply', { approval_id: prop.body.approval_id });
    assert.equal(applied.isError, false);
    assert.equal(applied.body.result.kind, 'build');
    assert.equal(applied.body.result.target, 'hello');
    const replay = await env.call('approval_apply', { approval_id: prop.body.approval_id });
    assert.equal(replay.isError, true);
    assert.equal(replay.body.code, 'not_found');

    const cleanProp = await env.call('build_clean');
    assert.equal(cleanProp.body.preview.scope, 'project');
    const cleanApply = await env.call('approval_apply', { approval_id: cleanProp.body.approval_id });
    assert.equal(cleanApply.isError, false);
    assert.equal(cleanApply.body.result.kind, 'clean');
    assert.deepEqual(env.fake.calls.filter((c) => c.method === 'BuildStart').at(-1)?.params, {
      kind: 'clean',
      target: null,
      rebuild: false,
    });

    const runDry = await env.call('run_start', { dry_run: true });
    assert.equal(runDry.body.dry_run, true);
    assert.deepEqual(runDry.body.preview.argv, ['/bin/echo', 'hi']);
    assert.equal(runDry.body.preview.cwd, env.root);
    const runProp = await env.call('run_start');
    const runApply = await env.call('approval_apply', { approval_id: runProp.body.approval_id });
    assert.equal(runApply.isError, false);
    assert.equal(runApply.body.result.kind, 'run');
    const runStartCall = env.fake.calls.filter((c) => c.method === 'RunStart').at(-1);
    assert.deepEqual(runStartCall?.params, {
      command_id: 'hello@exe',
      expected_argv: ['/bin/echo', 'hi'],
      expected_cwd: env.root,
    });

    const inputDry = await env.call('terminal_input', {
      terminal_id: 'terminal-1',
      text: 'ls',
      keys: ['enter'],
      dry_run: true,
    });
    assert.equal(inputDry.body.preview.payload, 'ls\r');
    assert.deepEqual(
      env.fake.mutationCalls().filter((m) => m === 'TerminalInput'),
      [],
      'dry_run must not execute'
    );
    const inputProp = await env.call('terminal_input', { terminal_id: 'terminal-1', text: 'ls', keys: ['enter'] });
    const inputApply = await env.call('approval_apply', { approval_id: inputProp.body.approval_id });
    assert.equal(inputApply.isError, false);
    assert.equal(inputApply.body.result.sent, true);
    assert.deepEqual(env.fake.calls.filter((c) => c.method === 'TerminalInput').at(-1)?.params, {
      terminal_id: 'terminal-1',
      payload: 'ls\r',
      expected_cwd: env.root,
    });

    const discardProp = await env.call('terminal_close', { terminal_id: 'terminal-1' });
    const discarded = await env.call('approval_discard', { approval_id: discardProp.body.approval_id });
    assert.equal(discarded.body.executed, false);
    assert.ok(env.fake.terminals.has('terminal-1'));
    const closeProp = await env.call('terminal_close', { terminal_id: 'terminal-1' });
    const closeApply = await env.call('approval_apply', { approval_id: closeProp.body.approval_id });
    assert.equal(closeApply.isError, false);
    assert.equal(closeApply.body.result.closed, true);

    const cancelProp = await env.call('job_cancel', { job_id: 'job-run' });
    assert.equal(cancelProp.body.preview.action, 'terminate run subprocess');
    const cancelApply = await env.call('approval_apply', { approval_id: cancelProp.body.approval_id });
    assert.equal(cancelApply.isError, false);
    assert.equal(cancelApply.body.result.cancel_requested, true);
    assert.equal(env.fake.jobs.get('job-run')?.state, 'cancelled');
    const cancelAgain = await env.call('job_cancel', { job_id: 'job-run' });
    assert.equal(cancelAgain.isError, true);
    assert.equal(cancelAgain.body.code, 'conflict');
  } finally {
    await env.close();
  }
});

test('C4 M3 drift returns conflict with zero writes', async () => {
  const env = await setup();
  try {
    const buildProp = await env.call('build_start');
    env.fake.buildBusy = true;
    const buildApply = await env.call('approval_apply', { approval_id: buildProp.body.approval_id });
    assert.equal(buildApply.isError, true);
    assert.equal(buildApply.body.code, 'conflict');
    env.fake.buildBusy = false;

    const runProp = await env.call('run_start');
    env.fake.runPlan.argv = ['/bin/echo', 'changed'];
    const runApply = await env.call('approval_apply', { approval_id: runProp.body.approval_id });
    assert.equal(runApply.isError, true);
    assert.equal(runApply.body.code, 'conflict');
    env.fake.runPlan.argv = ['/bin/echo', 'hi'];

    const cancelProp = await env.call('job_cancel', { job_id: 'job-run' });
    env.fake.jobs.get('job-run')!.state = 'succeeded';
    const cancelApply = await env.call('approval_apply', { approval_id: cancelProp.body.approval_id });
    assert.equal(cancelApply.isError, true);
    assert.equal(cancelApply.body.code, 'conflict');
    env.fake.jobs.get('job-run')!.state = 'running';

    const inputProp = await env.call('terminal_input', { terminal_id: 'terminal-1', text: 'pwd', keys: ['enter'] });
    env.fake.terminals.get('terminal-1')!.cwd = join(env.root, 'sub');
    const inputApply = await env.call('approval_apply', { approval_id: inputProp.body.approval_id });
    assert.equal(inputApply.isError, true);
    assert.equal(inputApply.body.code, 'conflict');
    env.fake.terminals.get('terminal-1')!.cwd = env.root;

    const closeProp = await env.call('terminal_close', { terminal_id: 'terminal-1' });
    env.fake.terminals.delete('terminal-1');
    const closeApply = await env.call('approval_apply', { approval_id: closeProp.body.approval_id });
    assert.equal(closeApply.isError, true);
    assert.equal(closeApply.body.code, 'conflict');
    assert.deepEqual(env.fake.mutationCalls(), [], 'drift failures must not call bridge mutations');
  } finally {
    await env.close();
  }
});

test('C5 client mode executes M3 mutations directly and still supports dry_run preview', async () => {
  const env = await setup('client');
  try {
    const status = await env.call('builder_status');
    assert.equal(status.body.approval_mode, 'client');
    const before = env.fake.mutationCalls().length;
    const dry = await env.call('terminal_input', {
      terminal_id: 'terminal-1',
      text: 'whoami',
      keys: ['enter'],
      dry_run: true,
    });
    assert.equal(dry.body.dry_run, true);
    assert.equal(dry.body.preview.payload, 'whoami\r');
    assert.equal(env.fake.mutationCalls().length, before);

    const direct = await env.call('terminal_input', { terminal_id: 'terminal-1', text: 'whoami', keys: ['enter'] });
    assert.equal(direct.isError, false);
    assert.equal(direct.body.applied, true);
    assert.equal(direct.body.tool, 'terminal_input');
    assert.equal(direct.body.result.sent, true);

    const build = await env.call('build_start', {});
    assert.equal(build.isError, false);
    assert.equal(build.body.applied, true);
    assert.equal(build.body.result.kind, 'build');
    assert.equal((await env.call('approval_list')).body.count, 0);
  } finally {
    await env.close();
  }
});
