import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../src/bridge/client.js';
import type { Config } from '../src/config.js';
import type { Launcher } from '../src/launcher.js';
import { TOOL_REGISTRY } from '../src/registry.js';
import { registerAllTools, type ToolDeps } from '../src/tools/register.js';

type Handler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

interface TestEnv {
  client: Client;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  call: (name: string, args?: Record<string, unknown>) => Promise<{
    isError: boolean;
    body: any;
  }>;
  close: () => Promise<void>;
}

const config: Config = { confirmMode: 'server', approvalTtlSeconds: 120, configPath: '/tmp/unused' };

function mockBridge(handler: Handler): { bridge: BridgeLike; calls: TestEnv['calls'] } {
  const calls: TestEnv['calls'] = [];
  const bridge: BridgeLike = {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      return (await handler(method, params)) as T;
    },
  };
  return { bridge, calls };
}

async function setup(
  handler: Handler,
  extra: Partial<Omit<ToolDeps, 'bridge' | 'config'>> = {}
): Promise<TestEnv> {
  const { bridge, calls } = mockBridge(handler);
  const server = new McpServer({ name: 'test-server', version: '0.0.1' });
  registerAllTools(server, { bridge, config, ...extra });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    calls,
    call: async (name, args = {}) => {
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

test('builder_status reports connected status, project, approval mode and jobs', async () => {
  const env = await setup(async (method) => {
    assert.equal(method, 'Status');
    return {
      plugin_version: '0.0.1',
      protocol: 1,
      project: { name: 'demo', root: '/tmp/demo' },
      workspace_id: 'primary',
      pages_open: 2,
      jobs: { active: 1 },
    };
  });
  try {
    const { isError, body } = await env.call('builder_status');
    assert.equal(isError, false);
    assert.equal(body.connected, true);
    assert.equal(body.builder_plugin_version, '0.0.1');
    assert.equal(body.bridge_protocol, 1);
    assert.equal(body.protocol_compatible, true);
    assert.equal(body.approval_mode, 'server');
    assert.equal(body.pending_approvals, 0);
    assert.deepEqual(body.project, { name: 'demo', root: '/tmp/demo' });
    assert.equal(body.workspace_id, 'primary');
    assert.equal(body.pages_open, 2);
    assert.deepEqual(body.jobs, { active: 1 });
    assert.equal(env.calls.length, 1);
  } finally {
    await env.close();
  }
});

test('builder_status reports not_connected with recovery hint', async () => {
  const env = await setup(async () => {
    throw new BridgeCallError('not_connected', 'Builder plugin is not reachable');
  });
  try {
    const { isError, body } = await env.call('builder_status');
    assert.equal(isError, false);
    assert.equal(body.connected, false);
    assert.equal(body.approval_mode, 'server');
    assert.equal(body.error.code, 'not_connected');
    assert.match(body.error.message, /not reachable/);
  } finally {
    await env.close();
  }
});

test('builder_open_project opens a directory in a running Builder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-open-'));
  let launched = false;
  const env = await setup(
    async (method, params) => {
      if (method === 'OpenProject') {
        assert.equal(params.path, dir);
        return { opened: true, already_open: false, name: 'temp', root: dir };
      }
      throw new Error(`unexpected ${method}`);
    },
    { launcher: { launchProject: () => (launched = true) } }
  );
  try {
    const { isError, body } = await env.call('builder_open_project', { path: dir });
    assert.equal(isError, false);
    assert.equal(body.opened, true);
    assert.equal(launched, false);
    assert.deepEqual(env.calls.map((c) => c.method), ['OpenProject']);
  } finally {
    await env.close();
  }
});

test('builder_open_project rejects missing or non-directory paths locally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-open-'));
  const env = await setup(async () => {
    throw new Error('bridge should not be called');
  });
  try {
    const missing = await env.call('builder_open_project', { path: join(dir, 'missing') });
    assert.equal(missing.isError, true);
    assert.equal(missing.body.code, 'not_found');
    assert.equal(env.calls.length, 0);
  } finally {
    await env.close();
  }
});

test('builder_open_project starts Builder when disconnected and polls until reachable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-open-'));
  let openCalls = 0;
  let pingCalls = 0;
  const launchedPaths: string[] = [];
  const env = await setup(
    async (method, params) => {
      if (method === 'OpenProject') {
        openCalls += 1;
        if (openCalls === 1) throw new BridgeCallError('not_connected', 'Builder not running');
        assert.equal(params.path, dir);
        return { opened: true, already_open: true, name: 'temp', root: dir };
      }
      if (method === 'Ping') {
        pingCalls += 1;
        if (pingCalls < 3) throw new BridgeCallError('not_connected', 'still starting');
        return { pong: true, plugin_version: '0.0.1', protocol: 1 };
      }
      throw new Error(`unexpected ${method}`);
    },
    {
      launcher: { launchProject: (path: string) => launchedPaths.push(path) },
      sleep: async () => undefined,
      startupTimeoutMs: 100,
      pollIntervalMs: 10,
    }
  );
  try {
    const { isError, body } = await env.call('builder_open_project', { path: dir });
    assert.equal(isError, false);
    assert.equal(body.opened, true);
    assert.equal(body.started_builder, true);
    assert.deepEqual(launchedPaths, [dir]);
    assert.equal(pingCalls, 3);
    assert.equal(openCalls, 2);
  } finally {
    await env.close();
  }
});

test('builder_open_project returns not_connected when Builder never answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-open-'));
  let launched = 0;
  const env = await setup(
    async (method) => {
      if (method === 'OpenProject') throw new BridgeCallError('not_connected', 'Builder not running');
      if (method === 'Ping') throw new BridgeCallError('not_connected', 'still starting');
      throw new Error(`unexpected ${method}`);
    },
    {
      launcher: { launchProject: () => (launched += 1) } satisfies Launcher,
      sleep: async () => undefined,
      startupTimeoutMs: 20,
      pollIntervalMs: 10,
    }
  );
  try {
    const { isError, body } = await env.call('builder_open_project', { path: dir });
    assert.equal(isError, true);
    assert.equal(body.code, 'not_connected');
    assert.equal(body.details.path, dir);
    assert.equal(body.details.timeout_ms, 20);
    assert.equal(launched, 1);
  } finally {
    await env.close();
  }
});

test('R2 tools forward validated params to the bridge', async () => {
  const env = await setup(async (method, params) => ({ echo: method, params }));
  try {
    const info = await env.call('project_info');
    assert.equal(info.isError, false);
    assert.equal(info.body.echo, 'ProjectInfo');

    const files = await env.call('project_files', { path: 'plugin', depth: 2, glob: '*.js' });
    assert.deepEqual(files.body.params, { path: 'plugin', depth: 2, glob: '*.js' });

    const filesDefault = await env.call('project_files');
    assert.deepEqual(filesDefault.body.params, {});

    const ws = await env.call('workbench_state');
    assert.equal(ws.body.echo, 'WorkbenchState');

    const open = await env.call('file_open', { path: 'PROGRESS.md', line: 5, column: 3 });
    assert.equal(open.body.echo, 'FileOpen');
    assert.deepEqual(open.body.params, { path: 'PROGRESS.md', line: 5, column: 3 });

    const focus = await env.call('workbench_focus', { target_id: 'editor:PROGRESS.md' });
    assert.equal(focus.body.echo, 'WorkbenchFocus');
    assert.deepEqual(focus.body.params, { target_id: 'editor:PROGRESS.md' });
  } finally {
    await env.close();
  }
});

test('R3/R5 tools forward params; buffer_read requires buffer_id or path', async () => {
  const env = await setup(async (method, params) => ({ echo: method, params }));
  try {
    const list = await env.call('buffer_list');
    assert.equal(list.body.echo, 'BufferList');

    const range = { start: { line: 1, column: 1 }, end: { line: 2, column: 5 } };
    const read = await env.call('buffer_read', { path: 'PROGRESS.md', ...range });
    assert.equal(read.body.echo, 'BufferRead');
    assert.deepEqual(read.body.params, { path: 'PROGRESS.md', ...range });

    const readById = await env.call('buffer_read', { buffer_id: 'file:///tmp/a.txt' });
    assert.deepEqual(readById.body.params, { buffer_id: 'file:///tmp/a.txt' });

    const before = env.calls.length;
    const missing = await env.call('buffer_read', {});
    assert.equal(missing.isError, true);
    assert.equal(missing.body.code, 'invalid_params');
    assert.equal(env.calls.length, before, 'invalid call must not reach the bridge');

    const diagAll = await env.call('diagnostics_get');
    assert.equal(diagAll.body.echo, 'DiagnosticsGet');
    assert.deepEqual(diagAll.body.params, {});

    const diagFile = await env.call('diagnostics_get', { path: 'plugin/builder-mcp.js', wait_ms: 500 });
    assert.deepEqual(diagFile.body.params, { path: 'plugin/builder-mcp.js', wait_ms: 500 });
  } finally {
    await env.close();
  }
});

test('bridge errors map to documented error codes and details', async () => {
  const env = await setup(async (method) => {
    if (method === 'BufferRead') {
      throw new BridgeCallError('not_in_project', 'Path is outside the active project root: ../x', {
        requested: '../x',
      });
    }
    if (method === 'DiagnosticsGet') {
      throw new BridgeCallError('invalid_range', 'bad range');
    }
    throw new Error('boom');
  });
  try {
    const read = await env.call('buffer_read', { path: '../x' });
    assert.equal(read.isError, true);
    assert.equal(read.body.code, 'not_in_project');
    assert.deepEqual(read.body.details, { requested: '../x' });

    const diag = await env.call('diagnostics_get', { path: 'a.txt' });
    assert.equal(diag.isError, true);
    assert.equal(diag.body.code, 'invalid_range');

    const info = await env.call('project_info');
    assert.equal(info.isError, true);
    assert.equal(info.body.code, 'internal');
    assert.equal(info.body.message, 'boom');
  } finally {
    await env.close();
  }
});

test('tools/list exposes M1-M5 and approval tools with correct annotations', async () => {
  const env = await setup(async () => ({}));
  try {
    const listed = await env.client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    const expected = [
      ...TOOL_REGISTRY.filter((entry) => ['M1', 'M2', 'M3', 'M4', 'M5'].includes(entry.milestone)).map(
        (entry) => entry.name
      ),
      'approval_apply',
      'approval_discard',
      'approval_list',
    ].sort();
    assert.deepEqual(names, expected);

    for (const tool of listed.tools) {
      const entry = TOOL_REGISTRY.find((item) => item.name === tool.name);
      if (!entry) {
        if (tool.name === 'approval_list') {
          assert.equal(tool.annotations?.readOnlyHint, true);
          assert.match(tool.description ?? '', /^Read-only/);
        } else {
          assert.equal(tool.annotations?.readOnlyHint, false, tool.name);
          assert.match(tool.description ?? '', /^Approval action/);
        }
        continue;
      }
      if (entry.kind === 'read') {
        assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
        assert.match(tool.description ?? '', /^Read-only/);
      } else if (entry.kind === 'nav') {
        assert.equal(tool.annotations?.readOnlyHint, false, tool.name);
        assert.equal(tool.annotations?.destructiveHint, false, tool.name);
        assert.match(tool.description ?? '', /^Navigation/);
      } else if (entry.kind === 'mutate') {
        assert.equal(tool.annotations?.readOnlyHint, false, tool.name);
        assert.equal(tool.annotations?.destructiveHint, true, tool.name);
        assert.match(tool.description ?? '', /^Mutating/);
      }
    }
  } finally {
    await env.close();
  }
});
