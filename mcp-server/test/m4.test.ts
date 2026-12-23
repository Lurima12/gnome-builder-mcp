import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../src/bridge/client.js';
import type { Config } from '../src/config.js';
import { sha256Hex } from '../src/tools/fsbinding.js';
import { registerAllTools } from '../src/tools/register.js';

const SERVER_CONFIG: Config = { confirmMode: 'server', approvalTtlSeconds: 120, configPath: '/tmp/unused' };
const CLIENT_CONFIG: Config = { ...SERVER_CONFIG, confirmMode: 'client' };

const M4_MUTATION_METHODS = new Set([
  'CodeActionApply',
  'RenameApply',
  'ProjectReplaceApply',
]);

interface FakeState {
  changeCount: number;
  contentHash: string;
  applied: string[];
  codeActionCalls: Array<Record<string, unknown>>;
  renameCalls: Array<Record<string, unknown>>;
  replaceCalls: Array<Record<string, unknown>>;
}

function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

function planReplace(root: string, query: string, replacement: string) {
  const files = [];
  for (const rel of ['src/a.c', 'notes.txt']) {
    const before = readText(root, rel);
    const count = before.split(query).length - 1;
    if (count === 0) continue;
    const after = before.split(query).join(replacement);
    files.push({
      path: rel,
      before_sha256: sha256Hex(before),
      after_sha256: sha256Hex(after),
      replacements: count,
      after_text: after,
    });
  }
  return {
    query,
    replacement,
    regex: false,
    case_sensitive: true,
    glob: null,
    path: '',
    files_scanned: 2,
    files_skipped: 0,
    replacement_count: files.reduce((sum, f) => sum + f.replacements, 0),
    file_count: files.length,
    truncated: false,
    files,
  };
}

function planRename(root: string, rel: string, newName: string) {
  const before = readText(root, rel);
  const ident = /\bint (\w+)/.exec(before)?.[1] ?? 'foo';
  const after = before.replace(new RegExp(`\\b${ident}\\b`, 'g'), newName);
  const edits = [
    {
      start: { line: 1, column: 5 },
      end: { line: 1, column: 8 },
      new_text: newName,
    },
  ];
  return {
    path: rel,
    language: 'c',
    line: 1,
    column: 5,
    new_name: newName,
    edit_count: 1,
    files: [
      {
        path: rel,
        before_sha256: sha256Hex(before),
        after_sha256: sha256Hex(after),
        edits,
        after_text: after,
      },
    ],
  };
}

async function setupM4(config: Config = SERVER_CONFIG) {
  const root = mkdtempSync(join(tmpdir(), 'gbmcp-m4-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/a.c'), 'int foo = 1;\nint bar = foo;\n');
  writeFileSync(join(root, 'notes.txt'), 'foo foo\n');
  const state: FakeState = {
    changeCount: 1,
    contentHash: 'hash-1',
    applied: [],
    codeActionCalls: [],
    renameCalls: [],
    replaceCalls: [],
  };
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const bridge: BridgeLike = {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      return (await handle(method, params)) as T;
    },
  };

  async function handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'Status':
        return {
          plugin_version: '0.0.1',
          protocol: 1,
          project: { name: 'm4', root },
          workspace_id: 'primary',
          pages_open: 1,
          jobs: { active: 0 },
        };
      case 'BufferSnapshot':
        return {
          buffer_id: `file://${root}/src/a.c`,
          path: 'src/a.c',
          change_count: state.changeCount,
          content_hash: state.contentHash,
          dirty: false,
          changed_on_disk: false,
          read_only: false,
          loading: false,
          failed: false,
          size: 40,
          language: 'c',
        };
      case 'SymbolAt':
        return {
          path: 'src/a.c',
          language: 'c',
          line: params.line,
          column: params.column,
          has_symbol: true,
          symbol: {
            name: 'foo',
            kind: 'variable',
            kind_id: 26,
            flags: 0,
            location: { path: 'src/a.c', line: 1, column: 5 },
            header_location: null,
          },
        };
      case 'CodeActionsList':
        return {
          path: 'src/a.c',
          language: 'c',
          change_count: state.changeCount,
          content_hash: state.contentHash,
          count: 2,
          actions: [
            { index: 0, title: 'Fix it' },
            { index: 1, title: 'Explain' },
          ],
        };
      case 'CodeActionApply':
        state.applied.push('CodeActionApply');
        state.codeActionCalls.push(params);
        if (params.expected_change_count !== state.changeCount) {
          throw new BridgeCallError('conflict', 'Buffer change count changed since preview.');
        }
        state.changeCount += 1;
        state.contentHash = 'hash-2';
        return {
          applied: true,
          path: 'src/a.c',
          action: { index: 0, title: 'Fix it' },
          change_count: state.changeCount,
          content_hash: state.contentHash,
          dirty: true,
          changed_on_disk: false,
          size: 42,
        };
      case 'RenamePlan':
        return planRename(root, String(params.path), String(params.new_name));
      case 'RenameApply': {
        state.applied.push('RenameApply');
        state.renameCalls.push(params);
        const plan = planRename(root, String(params.path), String(params.new_name));
        for (const file of plan.files) writeFileSync(join(root, file.path), file.after_text);
        return {
          renamed: true,
          path: plan.path,
          line: plan.line,
          column: plan.column,
          new_name: plan.new_name,
          edit_count: plan.edit_count,
          files: plan.files.map((f) => ({ path: f.path, sha256: f.after_sha256, bytes: f.after_text.length })),
        };
      }
      case 'ProjectReplacePlan':
        return planReplace(root, String(params.query), String(params.replacement));
      case 'ProjectReplaceApply': {
        state.applied.push('ProjectReplaceApply');
        state.replaceCalls.push(params);
        const plan = planReplace(root, String(params.query), String(params.replacement));
        for (const file of plan.files) writeFileSync(join(root, file.path), file.after_text);
        return {
          applied: true,
          replacement_count: plan.replacement_count,
          files: plan.files.map((f) => ({ path: f.path, sha256: f.after_sha256, bytes: f.after_text.length })),
        };
      }
      default:
        throw new Error(`unexpected method ${method}`);
    }
  }

  const server = new McpServer({ name: 'm4-test', version: '0.0.1' });
  registerAllTools(server, { bridge, config });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'm4-client', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    root,
    state,
    calls,
    mutationCalls: () => state.applied,
    call: async (name: string, args: Record<string, unknown> = {}) => {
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

test('R6 read tools forward params and shape hover/definition results', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const bridge: BridgeLike = {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      if (method === 'SymbolAt') {
        return {
          path: 'src/a.c',
          language: 'c',
          line: params.line,
          column: params.column,
          has_symbol: true,
          symbol: {
            name: 'foo',
            kind: 'variable',
            kind_id: 26,
            location: { path: 'src/a.c', line: 1, column: 5 },
            header_location: { path: 'src/a.c', line: 1, column: 5 },
          },
        } as T;
      }
      if (method === 'CodeActionsList') {
        throw new BridgeCallError('unsupported', 'No code action provider registered for language c.');
      }
      return { echo: method, params } as T;
    },
  };
  const server = new McpServer({ name: 'r6-read', version: '0.0.1' });
  registerAllTools(server, { bridge, config: SERVER_CONFIG });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '0.0.1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content as Array<{ type: string; text?: string }>;
    const text = content[0]?.type === 'text' ? (content[0].text ?? '') : '';
    return { isError: res.isError === true, body: text ? JSON.parse(text) : null };
  };
  try {
    const found = await call('files_find', { query: 'a', path: 'src', limit: 5 });
    assert.equal(found.body.echo, 'FilesFind');
    assert.deepEqual(found.body.params, { query: 'a', path: 'src', limit: 5 });

    const search = await call('project_search', {
      query: 'foo',
      regex: false,
      case_sensitive: true,
      glob: '*.c',
      max_results: 10,
    });
    assert.equal(search.body.echo, 'ProjectSearch');
    assert.deepEqual(search.body.params, {
      query: 'foo',
      regex: false,
      case_sensitive: true,
      glob: '*.c',
      max_results: 10,
    });

    const symbols = await call('symbols_get', { path: 'src/a.c', scope: 'file', limit: 20 });
    assert.equal(symbols.body.echo, 'SymbolsGet');
    assert.deepEqual(symbols.body.params, { path: 'src/a.c', scope: 'file', limit: 20 });

    const hover = await call('lsp_hover', { path: 'src/a.c', line: 1, column: 5 });
    assert.equal(hover.isError, false);
    assert.equal(hover.body.has_symbol, true);
    assert.equal(hover.body.symbol.name, 'foo');
    assert.equal(hover.body.source, 'builder_symbol_resolver');
    assert.match(hover.body.note, /raw LSP hover/i);

    const definition = await call('lsp_definition', { path: 'src/a.c', line: 1, column: 5 });
    assert.equal(definition.isError, false);
    assert.equal(definition.body.count, 1, 'duplicate locations must be deduplicated');
    assert.deepEqual(definition.body.locations[0], { path: 'src/a.c', line: 1, column: 5 });

    const actions = await call('lsp_code_actions', { path: 'src/a.c' });
    assert.equal(actions.isError, true);
    assert.equal(actions.body.code, 'unsupported');
    assert.equal(calls.filter((c) => c.method === 'CodeActionsList').length, 1);
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
});

test('C1 server mode blocks every M4 mutation with approval_required and zero side effects', async () => {
  const env = await setupM4();
  try {
    const action = await env.call('lsp_apply_action', { path: 'src/a.c', action_index: 0 });
    assert.equal(action.body.approval_required, true);
    assert.equal(action.body.preview.action.title, 'Fix it');
    assert.equal(action.body.preview.buffer.change_count, 1);
    assert.deepEqual(env.mutationCalls(), []);

    const rename = await env.call('lsp_rename', {
      path: 'src/a.c',
      line: 1,
      column: 5,
      new_name: 'baz',
    });
    assert.equal(rename.body.approval_required, true);
    assert.equal(rename.body.preview.new_name, 'baz');
    assert.match(rename.body.preview.files[0].diff, /-int foo = 1;/);
    assert.match(rename.body.preview.files[0].diff, /\+int baz = 1;/);
    assert.deepEqual(env.mutationCalls(), []);

    const replace = await env.call('project_replace', { query: 'foo', replacement: 'qux' });
    assert.equal(replace.body.approval_required, true);
    assert.equal(replace.body.preview.replacement_count, 4);
    assert.equal(replace.body.preview.file_count, 2);
    const aFile = replace.body.preview.files.find((f: any) => f.path === 'src/a.c');
    assert.match(aFile.diff, /-int foo = 1;/);
    assert.match(aFile.diff, /\+int qux = 1;/);
    assert.deepEqual(env.mutationCalls(), []);
    assert.equal(readText(env.root, 'src/a.c'), 'int foo = 1;\nint bar = foo;\n');

    const dry = await env.call('project_replace', { query: 'foo', replacement: 'qux', dry_run: true });
    assert.equal(dry.body.dry_run, true);
    assert.equal(dry.body.preview.replacement_count, 4);
    assert.deepEqual(env.mutationCalls(), []);

    const status = await env.call('builder_status');
    assert.equal(status.body.pending_approvals, 3);
  } finally {
    await env.close();
  }
});

test('C2/C3 M4 apply executes once, replays fail, discard does nothing, previews match results', async () => {
  const env = await setupM4();
  try {
    const replaceProp = await env.call('project_replace', { query: 'foo', replacement: 'qux' });
    const replaceApply = await env.call('approval_apply', { approval_id: replaceProp.body.approval_id });
    assert.equal(replaceApply.isError, false);
    assert.equal(replaceApply.body.result.applied, true);
    assert.equal(readText(env.root, 'src/a.c'), 'int qux = 1;\nint bar = qux;\n');
    assert.equal(readText(env.root, 'notes.txt'), 'qux qux\n');
    const replay = await env.call('approval_apply', { approval_id: replaceProp.body.approval_id });
    assert.equal(replay.isError, true);
    assert.equal(replay.body.code, 'not_found');

    const renameProp = await env.call('lsp_rename', {
      path: 'src/a.c',
      line: 1,
      column: 5,
      new_name: 'baz',
    });
    assert.match(renameProp.body.preview.files[0].diff, /-int qux = 1;/);
    assert.match(renameProp.body.preview.files[0].diff, /\+int baz = 1;/);
    const discard = await env.call('approval_discard', { approval_id: renameProp.body.approval_id });
    assert.equal(discard.body.executed, false);
    assert.equal(env.mutationCalls().includes('RenameApply'), false);
    const renameProp2 = await env.call('lsp_rename', {
      path: 'src/a.c',
      line: 1,
      column: 5,
      new_name: 'baz',
    });
    const renameApply = await env.call('approval_apply', { approval_id: renameProp2.body.approval_id });
    assert.equal(renameApply.isError, false);
    assert.equal(readText(env.root, 'src/a.c'), 'int baz = 1;\nint bar = baz;\n');

    const twoMatch = await env.call('lsp_apply_action', { path: 'src/a.c', action_title: 'Explain' });
    const actionApply = await env.call('approval_apply', { approval_id: twoMatch.body.approval_id });
    assert.equal(actionApply.isError, false);
    assert.equal(actionApply.body.result.applied, true);
    assert.equal(env.state.changeCount, 2);
    const applied = env.state.codeActionCalls.at(-1);
    assert.equal(applied?.action_index, 1);
    assert.equal(applied?.action_title, 'Explain');
    assert.equal(applied?.expected_action_title, 'Explain');
    assert.equal(applied?.expected_change_count, 1);
    assert.equal(applied?.expected_content_hash, 'hash-1');
  } finally {
    await env.close();
  }
});

test('C4 M4 drift returns conflict with zero writes', async () => {
  const env = await setupM4();
  try {
    const replaceProp = await env.call('project_replace', { query: 'foo', replacement: 'qux' });
    writeFileSync(join(env.root, 'src/a.c'), 'int foo = 1;\nint bar = foo;\nint extra = 0;\n');
    const replaceApply = await env.call('approval_apply', { approval_id: replaceProp.body.approval_id });
    assert.equal(replaceApply.isError, true);
    assert.equal(replaceApply.body.code, 'conflict');
    assert.equal(env.mutationCalls().includes('ProjectReplaceApply'), false);
    assert.equal(readText(env.root, 'src/a.c'), 'int foo = 1;\nint bar = foo;\nint extra = 0;\n');

    const renameProp = await env.call('lsp_rename', {
      path: 'src/a.c',
      line: 1,
      column: 5,
      new_name: 'baz',
    });
    writeFileSync(join(env.root, 'src/a.c'), 'int changed = 2;\n');
    const renameApply = await env.call('approval_apply', { approval_id: renameProp.body.approval_id });
    assert.equal(renameApply.isError, true);
    assert.equal(renameApply.body.code, 'conflict');
    assert.equal(env.mutationCalls().includes('RenameApply'), false);
    assert.equal(readText(env.root, 'src/a.c'), 'int changed = 2;\n');

    const actionProp = await env.call('lsp_apply_action', { path: 'src/a.c', action_index: 0 });
    env.state.changeCount = 9;
    env.state.contentHash = 'hash-9';
    const actionApply = await env.call('approval_apply', { approval_id: actionProp.body.approval_id });
    assert.equal(actionApply.isError, true);
    assert.equal(actionApply.body.code, 'conflict');
    assert.equal(env.mutationCalls().includes('CodeActionApply'), false);
  } finally {
    await env.close();
  }
});

test('C5 client mode executes M4 mutations directly and dry_run still previews', async () => {
  const env = await setupM4(CLIENT_CONFIG);
  try {
    const status = await env.call('builder_status');
    assert.equal(status.body.approval_mode, 'client');
    const dry = await env.call('project_replace', { query: 'foo', replacement: 'qux', dry_run: true });
    assert.equal(dry.body.dry_run, true);
    assert.equal(dry.body.preview.replacement_count, 4);
    assert.deepEqual(env.mutationCalls(), []);

    const direct = await env.call('project_replace', { query: 'foo', replacement: 'qux' });
    assert.equal(direct.isError, false);
    assert.equal(direct.body.applied, true);
    assert.equal(direct.body.tool, 'project_replace');
    assert.equal(readText(env.root, 'notes.txt'), 'qux qux\n');

    const rename = await env.call('lsp_rename', {
      path: 'src/a.c',
      line: 1,
      column: 5,
      new_name: 'zed',
    });
    assert.equal(rename.isError, false);
    assert.equal(rename.body.applied, true);
    assert.equal(readText(env.root, 'src/a.c'), 'int zed = 1;\nint bar = zed;\n');

    const action = await env.call('lsp_apply_action', { path: 'src/a.c', action_index: 0 });
    assert.equal(action.isError, false);
    assert.equal(action.body.applied, true);
    assert.equal(action.body.result.change_count, 2);
  } finally {
    await env.close();
  }
});
