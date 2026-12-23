import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../src/bridge/client.js';
import type { Config } from '../src/config.js';
import { registerAllTools } from '../src/tools/register.js';

interface FakeBuffer {
  id: string;
  abs: string;
  rel: string;
  text: string;
  changeCount: number;
  dirty: boolean;
  changedOnDisk: boolean;
  readOnly: boolean;
  loading: boolean;
  failed: boolean;
  hasEditorPage: boolean;
  formatterAvailable: boolean;
  selection: null | {
    start: { line: number; column: number };
    end: { line: number; column: number };
    empty: boolean;
  };
  undoStack: string[];
  redoStack: string[];
}

const MUTATION_METHODS = new Set([
  'BufferApplyEdits',
  'BufferSave',
  'BufferReload',
  'BufferFormat',
  'BufferUndo',
  'BufferRedo',
  'BufferClose',
  'FileCreate',
  'FileRename',
  'FileDelete',
]);

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function splitLines(text: string) {
  const lines: Array<{ start: number; contentEnd: number; end: number }> = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    const lineEnd = nl === -1 ? text.length : nl;
    let contentEnd = lineEnd;
    if (contentEnd > start && text.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1;
    lines.push({ start, contentEnd, end: lineEnd });
    if (nl === -1) break;
    start = nl + 1;
  }
  return lines;
}

function cpOffset(lineText: string, target: number): number {
  let idx = 0;
  let cp = 0;
  while (idx < lineText.length && cp < target) {
    const code = lineText.codePointAt(idx)!;
    idx += code > 0xffff ? 2 : 1;
    cp += 1;
  }
  return idx;
}

function applySimpleEdits(text: string, edits: any[]): string {
  const lines = splitLines(text);
  const located = edits.map((edit) => {
    const toOffset = (pos: any) => {
      const ln = lines[pos.line - 1]!;
      const lineText = text.slice(ln.start, ln.contentEnd);
      return ln.start + cpOffset(lineText, pos.column - 1);
    };
    const start = toOffset(edit.start);
    const end = toOffset(edit.end);
    if (edit.expected_text !== undefined && text.slice(start, end) !== edit.expected_text) {
      throw new BridgeCallError('stale_edit', 'expected_text mismatch in fake');
    }
    return { start, end, newText: edit.new_text };
  });
  located.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of located) out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  return out;
}

class FakeBuilder {
  root: string;
  buffers = new Map<string, FakeBuffer>();
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(root: string) {
    this.root = root;
  }

  bufferId(rel: string): string {
    return `file://${join(this.root, rel)}`;
  }

  createBuffer(
    rel: string,
    text: string,
    opts: Partial<{
      dirty: boolean;
      diskText: string;
      changedOnDisk: boolean;
      undoStack: string[];
      redoStack: string[];
      selection: FakeBuffer['selection'];
      hasEditorPage: boolean;
    }> = {}
  ): FakeBuffer {
    const abs = join(this.root, rel);
    const buf: FakeBuffer = {
      id: this.bufferId(rel),
      abs,
      rel,
      text,
      changeCount: opts.undoStack?.length ?? 0,
      dirty: opts.dirty ?? false,
      changedOnDisk: opts.changedOnDisk ?? false,
      readOnly: false,
      loading: false,
      failed: false,
      hasEditorPage: opts.hasEditorPage ?? true,
      formatterAvailable: true,
      selection: opts.selection ?? null,
      undoStack: [...(opts.undoStack ?? [])],
      redoStack: [...(opts.redoStack ?? [])],
    };
    this.buffers.set(buf.id, buf);
    writeFileSync(abs, opts.diskText ?? text, 'utf8');
    return buf;
  }

  snapshotOf(buf: FakeBuffer) {
    const content = Buffer.from(buf.text, 'utf8');
    return {
      buffer_id: buf.id,
      path: buf.rel,
      language: 'plaintext',
      change_count: buf.changeCount,
      content_hash: hashText(buf.text),
      size: content.length,
      total_lines: splitLines(buf.text).length,
      dirty: buf.dirty,
      changed_on_disk: buf.changedOnDisk,
      read_only: buf.readOnly,
      loading: buf.loading,
      failed: buf.failed,
      state: 'ready',
      formatter_available: buf.formatterAvailable,
      can_undo: buf.undoStack.length > 0,
      can_redo: buf.redoStack.length > 0,
      has_editor_page: buf.hasEditorPage,
      cursor: { line: 1, column: 1 },
      selection: buf.selection,
      format_options: { tab_width: 4, insert_spaces: true },
    };
  }

  findBuffer(params: Record<string, unknown>): FakeBuffer {
    if (typeof params.buffer_id === 'string') {
      const buf = this.buffers.get(params.buffer_id);
      if (!buf) throw new BridgeCallError('not_found', `No open buffer with id ${params.buffer_id}.`);
      return buf;
    }
    if (typeof params.path === 'string') {
      const rel = params.path.replace(/^\.\//, '');
      for (const buf of this.buffers.values()) if (buf.rel === rel) return buf;
      throw new BridgeCallError('not_found', `No open buffer for path: ${rel}`);
    }
    throw new BridgeCallError('invalid_params', 'Provide buffer_id or path.');
  }

  guard(buf: FakeBuffer, params: Record<string, unknown>): void {
    if (params.expected_change_count !== undefined && buf.changeCount !== params.expected_change_count) {
      throw new BridgeCallError('conflict', 'change count changed in fake');
    }
    if (params.expected_content_hash !== undefined && hashText(buf.text) !== params.expected_content_hash) {
      throw new BridgeCallError('conflict', 'content hash changed in fake');
    }
  }

  mutationMethods(): string[] {
    return this.calls.filter((c) => MUTATION_METHODS.has(c.method)).map((c) => c.method);
  }

  stateSnapshot(): string {
    const buffers = [...this.buffers.values()]
      .map((b) => ({
        id: b.id,
        text: b.text,
        dirty: b.dirty,
        changeCount: b.changeCount,
        undo: b.undoStack.length,
        redo: b.redoStack.length,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const files: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const name of readdirSync(dir).sort()) {
        const p = join(dir, name);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (st.isFile()) files[relative(this.root, p)] = readFileSync(p, 'utf8');
      }
    };
    walk(this.root);
    return JSON.stringify({ buffers, files });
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
          pages_open: this.buffers.size,
          jobs: { active: 0 },
        };
      case 'BufferList':
        return {
          count: this.buffers.size,
          buffers: [...this.buffers.values()].map((b) => ({
            buffer_id: b.id,
            path: b.rel,
            dirty: b.dirty,
            changed_on_disk: b.changedOnDisk,
            read_only: b.readOnly,
            loading: b.loading,
            change_count: b.changeCount,
          })),
        };
      case 'BufferSnapshot':
        return this.snapshotOf(this.findBuffer(params));
      case 'BufferRead': {
        const buf = this.findBuffer(params);
        return {
          source: 'buffer',
          buffer_id: buf.id,
          path: buf.rel,
          text: buf.text,
          truncated: false,
          dirty: buf.dirty,
          change_count: buf.changeCount,
        };
      }
      case 'BufferApplyEdits': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        const edits = params.edits as any[];
        const newText = applySimpleEdits(buf.text, edits);
        buf.undoStack.push(buf.text);
        buf.redoStack = [];
        buf.text = newText;
        buf.changeCount += 1;
        buf.dirty = true;
        return { ...this.snapshotOf(buf), edits_applied: edits.length };
      }
      case 'BufferSave': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        writeFileSync(buf.abs, buf.text, 'utf8');
        buf.dirty = false;
        buf.changedOnDisk = false;
        return { saved: true, ...this.snapshotOf(buf) };
      }
      case 'BufferReload': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        buf.text = readFileSync(buf.abs, 'utf8');
        buf.dirty = false;
        buf.changedOnDisk = false;
        buf.changeCount += 1;
        return { reloaded: true, ...this.snapshotOf(buf) };
      }
      case 'BufferFormat': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        return { formatted: true, ...this.snapshotOf(buf) };
      }
      case 'BufferUndo': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        const prev = buf.undoStack.pop();
        if (prev === undefined) throw new BridgeCallError('conflict', 'nothing to undo in fake');
        buf.redoStack.push(buf.text);
        buf.text = prev;
        buf.changeCount += 1;
        buf.dirty = true;
        return { undone: true, ...this.snapshotOf(buf) };
      }
      case 'BufferRedo': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        const next = buf.redoStack.pop();
        if (next === undefined) throw new BridgeCallError('conflict', 'nothing to redo in fake');
        buf.undoStack.push(buf.text);
        buf.text = next;
        buf.changeCount += 1;
        buf.dirty = true;
        return { redone: true, ...this.snapshotOf(buf) };
      }
      case 'BufferClose': {
        const buf = this.findBuffer(params);
        this.guard(buf, params);
        this.buffers.delete(buf.id);
        return { closed: true, buffer_id: buf.id, path: buf.rel, discarded: buf.dirty, buffer_unloaded: true };
      }
      case 'FileCreate': {
        const rel = String(params.path);
        const abs = join(this.root, rel);
        if (existsSync(abs)) throw new BridgeCallError('conflict', `Path already exists: ${rel}`);
        const content = String(params.content ?? '');
        writeFileSync(abs, content, 'utf8');
        return { created: true, path: rel, bytes: Buffer.byteLength(content, 'utf8') };
      }
      case 'FileRename': {
        const rel = String(params.path);
        const newRel = String(params.new_path);
        const src = join(this.root, rel);
        const dst = join(this.root, newRel);
        if (!existsSync(src)) throw new BridgeCallError('not_found', 'source missing');
        if (existsSync(dst)) throw new BridgeCallError('conflict', 'dest exists');
        writeFileSync(dst, readFileSync(src));
        rmSync(src);
        for (const buf of this.buffers.values()) {
          if (buf.rel === rel) {
            buf.rel = newRel;
            buf.abs = dst;
            const oldId = buf.id;
            buf.id = this.bufferId(newRel);
            this.buffers.delete(oldId);
            this.buffers.set(buf.id, buf);
          }
        }
        return { renamed: true, path: rel, new_path: newRel };
      }
      case 'FileDelete': {
        const rel = String(params.path);
        const abs = join(this.root, rel);
        if (!existsSync(abs)) throw new BridgeCallError('not_found', 'file missing');
        rmSync(abs);
        return { deleted: true, path: rel };
      }
      case 'OpenProject':
        return { opened: true, already_open: false, name: 'other', root: params.path };
      default:
        throw new Error(`fake bridge: unexpected ${method}`);
    }
  }
}

interface Env {
  fake: FakeBuilder;
  root: string;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; body: any }>;
  close: () => Promise<void>;
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return { confirmMode: 'server', approvalTtlSeconds: 120, configPath: '/tmp/unused', ...overrides };
}

async function setup(
  opts: { config?: Partial<Config>; now?: () => number; seed?: (fake: FakeBuilder) => void } = {}
): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'gbmcp-m2-'));
  const fake = new FakeBuilder(root);
  opts.seed?.(fake);
  const config = makeConfig(opts.config);
  const server = new McpServer({ name: 'test-m2', version: '0.0.1' });
  registerAllTools(server, { bridge: fake.bridge, config, now: opts.now });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-m2-client', version: '0.0.1' });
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

const EDIT_ARGS = {
  path: 'a.txt',
  edits: [
    {
      start: { line: 1, column: 1 },
      end: { line: 1, column: 4 },
      expected_text: 'old',
      new_text: 'new',
    },
  ],
};

function seedForTool(fake: FakeBuilder, tool: string): Record<string, unknown> {
  switch (tool) {
    case 'buffer_apply_edits':
    case 'buffer_format':
    case 'buffer_close':
      fake.createBuffer('a.txt', 'old\n');
      return tool === 'buffer_apply_edits' ? EDIT_ARGS : { path: 'a.txt' };
    case 'buffer_save':
    case 'buffer_save_all':
      fake.createBuffer('a.txt', 'changed\n', { dirty: true, diskText: 'old\n' });
      return tool === 'buffer_save' ? { path: 'a.txt' } : {};
    case 'buffer_reload':
      fake.createBuffer('a.txt', 'buffer\n', { dirty: true, diskText: 'disk\n' });
      return { path: 'a.txt' };
    case 'buffer_undo':
      fake.createBuffer('a.txt', 'old\n', { undoStack: ['prev\n'] });
      return { path: 'a.txt' };
    case 'buffer_redo':
      fake.createBuffer('a.txt', 'old\n', { redoStack: ['next\n'] });
      return { path: 'a.txt' };
    case 'file_create':
      return { path: 'new.txt', content: 'hello\n' };
    case 'file_rename':
      writeFileSync(join(fake.root, 'old.txt'), 'move me\n', 'utf8');
      return { path: 'old.txt', new_path: 'renamed.txt' };
    case 'file_delete':
      writeFileSync(join(fake.root, 'del.txt'), 'delete me\n', 'utf8');
      return { path: 'del.txt' };
    default:
      throw new Error(`unknown tool ${tool}`);
  }
}

const R4_TOOLS = [
  'buffer_apply_edits',
  'buffer_save',
  'buffer_save_all',
  'buffer_reload',
  'buffer_format',
  'buffer_undo',
  'buffer_redo',
  'buffer_close',
  'file_create',
  'file_rename',
  'file_delete',
];

test('C1 server mode blocks every R4 mutation with approval_required and zero changes', async () => {
  for (const tool of R4_TOOLS) {
    const env = await setup({ seed: (fake) => seedForTool(fake, tool) });
    try {
      const seededArgs =
        tool === 'file_create'
          ? { path: 'new.txt', content: 'hello\n' }
          : tool === 'file_rename'
            ? { path: 'old.txt', new_path: 'renamed.txt' }
            : tool === 'file_delete'
              ? { path: 'del.txt' }
              : tool === 'buffer_apply_edits'
                ? EDIT_ARGS
                : tool === 'buffer_save_all'
                  ? {}
                  : { path: 'a.txt' };
      const before = env.fake.stateSnapshot();
      const { isError, body } = await env.call(tool, seededArgs);
      assert.equal(isError, false, tool);
      assert.equal(body.approval_required, true, tool);
      assert.equal(body.code, 'approval_required', tool);
      assert.equal(typeof body.approval_id, 'string', tool);
      assert.equal(body.tool, tool);
      assert.ok(body.preview, tool);
      assert.equal(typeof body.expires_at, 'string', tool);
      assert.equal(env.fake.stateSnapshot(), before, `${tool} changed state in server mode`);
      assert.deepEqual(env.fake.mutationMethods(), [], `${tool} called bridge mutation in server mode`);
      const status = await env.call('builder_status');
      assert.equal(status.body.pending_approvals, 1, tool);
      const list = await env.call('approval_list');
      assert.equal(list.body.count, 1, tool);
      assert.equal(list.body.approvals[0].approval_id, body.approval_id);
    } finally {
      await env.close();
    }
  }
});

test('C5 client mode executes directly; dry_run still previews; status shows mode', async () => {
  const env = await setup({ config: { confirmMode: 'client' }, seed: (f) => f.createBuffer('a.txt', 'old\n') });
  try {
    const status = await env.call('builder_status');
    assert.equal(status.body.approval_mode, 'client');
    assert.equal(status.body.pending_approvals, 0);

    const before = env.fake.stateSnapshot();
    const dry = await env.call('buffer_apply_edits', { ...EDIT_ARGS, dry_run: true });
    assert.equal(dry.isError, false);
    assert.equal(dry.body.dry_run, true);
    assert.equal(dry.body.tool, 'buffer_apply_edits');
    assert.match(dry.body.preview.unified_diff, /-old/);
    assert.equal(env.fake.stateSnapshot(), before);
    assert.deepEqual(env.fake.mutationMethods(), []);

    const applied = await env.call('buffer_apply_edits', EDIT_ARGS);
    assert.equal(applied.isError, false);
    assert.equal(applied.body.applied, true);
    assert.equal(applied.body.tool, 'buffer_apply_edits');
    assert.equal(env.fake.buffers.get(env.fake.bufferId('a.txt'))!.text, 'new\n');
    assert.equal((await env.call('approval_list')).body.count, 0);
  } finally {
    await env.close();
  }
});

test('C2 apply executes exactly once; replay/unknown/expired fail; discard executes nothing', async () => {
  let clock = 1_000_000;
  const env = await setup({ now: () => clock, seed: (f) => f.createBuffer('a.txt', 'old\n') });
  try {
    const proposed = await env.call('buffer_apply_edits', EDIT_ARGS);
    assert.equal(proposed.body.approval_required, true);
    const id = proposed.body.approval_id;
    const statusPending = await env.call('builder_status');
    assert.equal(statusPending.body.pending_approvals, 1);

    const applied = await env.call('approval_apply', { approval_id: id });
    assert.equal(applied.isError, false);
    assert.equal(applied.body.applied, true);
    assert.equal(applied.body.approval_id, id);
    assert.equal(env.fake.buffers.get(env.fake.bufferId('a.txt'))!.text, 'new\n');
    assert.equal(env.fake.mutationMethods().length, 1);
    assert.equal((await env.call('builder_status')).body.pending_approvals, 0);

    const replay = await env.call('approval_apply', { approval_id: id });
    assert.equal(replay.isError, true);
    assert.equal(replay.body.code, 'not_found');
    assert.equal(env.fake.mutationMethods().length, 1);

    const unknown = await env.call('approval_apply', { approval_id: 'nope' });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.body.code, 'not_found');

    const beforeDiscard = env.fake.stateSnapshot();
    const toDiscard = await env.call('file_create', { path: 'discard.txt', content: 'x\n' });
    const discard = await env.call('approval_discard', { approval_id: toDiscard.body.approval_id });
    assert.equal(discard.isError, false);
    assert.equal(discard.body.discarded, true);
    assert.equal(discard.body.executed, false);
    assert.equal(existsSync(join(env.root, 'discard.txt')), false);
    assert.equal(env.fake.stateSnapshot(), beforeDiscard);
    assert.equal((await env.call('approval_list')).body.count, 0);
    const discardAgain = await env.call('approval_discard', { approval_id: toDiscard.body.approval_id });
    assert.equal(discardAgain.isError, true);
    assert.equal(discardAgain.body.code, 'not_found');

    const exp = await env.call('file_create', { path: 'expired.txt', content: 'x\n' });
    clock += 121_000;
    const expiredApply = await env.call('approval_apply', { approval_id: exp.body.approval_id });
    assert.equal(expiredApply.isError, true);
    assert.equal(expiredApply.body.code, 'approval_expired');
    assert.equal(existsSync(join(env.root, 'expired.txt')), false);
    assert.equal((await env.call('approval_list')).body.count, 0);
    assert.equal(env.fake.mutationMethods().length, 1);
  } finally {
    await env.close();
  }
});

test('C3 previews match execution for edit, save, reload, close and file ops', async () => {
  const env = await setup({
    seed: (f) => {
      f.createBuffer('a.txt', 'old\n', { dirty: true, diskText: 'old\n' });
      f.createBuffer('reload.txt', 'buffer\n', { dirty: true, diskText: 'disk\n' });
      f.createBuffer('close.txt', 'unsaved\n', { dirty: true, diskText: 'saved\n' });
      writeFileSync(join(f.root, 'old.txt'), 'move me\n', 'utf8');
      writeFileSync(join(f.root, 'del.txt'), 'delete me\n', 'utf8');
    },
  });
  try {
    const editProposal = await env.call('buffer_apply_edits', EDIT_ARGS);
    assert.match(editProposal.body.preview.unified_diff, /-old/);
    assert.match(editProposal.body.preview.unified_diff, /\+new/);
    assert.equal(editProposal.body.preview.lines_added, 1);
    assert.equal(editProposal.body.preview.lines_removed, 1);
    const editApply = await env.call('approval_apply', { approval_id: editProposal.body.approval_id });
    assert.equal(editApply.isError, false);
    assert.equal(env.fake.buffers.get(env.fake.bufferId('a.txt'))!.text, 'new\n');

    const saveProposal = await env.call('buffer_save', { path: 'a.txt' });
    assert.equal(saveProposal.body.preview.path, 'a.txt');
    assert.equal(saveProposal.body.preview.dirty, true);
    assert.equal(saveProposal.body.preview.size_bytes, 4);
    const saveApply = await env.call('approval_apply', { approval_id: saveProposal.body.approval_id });
    assert.equal(saveApply.isError, false);
    assert.equal(saveApply.body.result.saved, true);
    assert.equal(readFileSync(join(env.root, 'a.txt'), 'utf8'), 'new\n');

    const reloadProposal = await env.call('buffer_reload', { path: 'reload.txt' });
    assert.equal(reloadProposal.body.preview.will_discard, true);
    assert.match(reloadProposal.body.preview.unified_diff, /-buffer/);
    assert.match(reloadProposal.body.preview.unified_diff, /\+disk/);
    const reloadApply = await env.call('approval_apply', { approval_id: reloadProposal.body.approval_id });
    assert.equal(reloadApply.isError, false);
    assert.equal(reloadApply.body.result.reloaded, true);
    assert.equal(env.fake.buffers.get(env.fake.bufferId('reload.txt'))!.text, 'disk\n');

    const closeProposal = await env.call('buffer_close', { path: 'close.txt' });
    assert.equal(closeProposal.body.preview.dirty, true);
    assert.equal(closeProposal.body.preview.will_discard, true);
    assert.match(closeProposal.body.preview.discarded.diff, /-unsaved/);
    assert.match(closeProposal.body.preview.discarded.diff, /\+saved/);
    const closeApply = await env.call('approval_apply', { approval_id: closeProposal.body.approval_id });
    assert.equal(closeApply.isError, false);
    assert.equal(closeApply.body.result.closed, true);
    assert.equal(closeApply.body.result.discarded, true);
    assert.equal(env.fake.buffers.has(env.fake.bufferId('close.txt')), false);

    const createProposal = await env.call('file_create', { path: 'new.txt', content: 'hello\n' });
    assert.deepEqual(
      {
        path: createProposal.body.preview.path,
        bytes: createProposal.body.preview.bytes,
        content: createProposal.body.preview.content,
        truncated: createProposal.body.preview.content_truncated,
      },
      { path: 'new.txt', bytes: 6, content: 'hello\n', truncated: false }
    );
    const createApply = await env.call('approval_apply', { approval_id: createProposal.body.approval_id });
    assert.equal(createApply.isError, false);
    assert.equal(readFileSync(join(env.root, 'new.txt'), 'utf8'), 'hello\n');

    const renameProposal = await env.call('file_rename', { path: 'old.txt', new_path: 'renamed.txt' });
    assert.equal(renameProposal.body.preview.path, 'old.txt');
    assert.equal(renameProposal.body.preview.new_path, 'renamed.txt');
    const renameApply = await env.call('approval_apply', { approval_id: renameProposal.body.approval_id });
    assert.equal(renameApply.isError, false);
    assert.equal(existsSync(join(env.root, 'old.txt')), false);
    assert.equal(existsSync(join(env.root, 'renamed.txt')), true);

    const deleteProposal = await env.call('file_delete', { path: 'del.txt' });
    assert.equal(deleteProposal.body.preview.path, 'del.txt');
    assert.equal(deleteProposal.body.preview.recoverable, false);
    const deleteApply = await env.call('approval_apply', { approval_id: deleteProposal.body.approval_id });
    assert.equal(deleteApply.isError, false);
    assert.equal(existsSync(join(env.root, 'del.txt')), false);
  } finally {
    await env.close();
  }
});

test('C4 drift returns stale_edit/conflict with zero writes; failed multi-edit changes nothing', async () => {
  const env = await setup({
    seed: (f) => {
      f.createBuffer('a.txt', 'old\n');
      writeFileSync(join(f.root, 'del.txt'), 'delete me\n', 'utf8');
    },
  });
  try {
    const editProposal = await env.call('buffer_apply_edits', EDIT_ARGS);
    const buf = env.fake.buffers.get(env.fake.bufferId('a.txt'))!;
    buf.text = 'other\n';
    buf.changeCount += 1;
    const beforeDrift = env.fake.stateSnapshot();
    const driftApply = await env.call('approval_apply', { approval_id: editProposal.body.approval_id });
    assert.equal(driftApply.isError, true);
    assert.equal(driftApply.body.code, 'stale_edit');
    assert.equal(env.fake.stateSnapshot(), beforeDrift);
    assert.deepEqual(env.fake.mutationMethods(), []);

    // No expected_text: hash/change-count binding still catches drift.
    const lenientProposal = await env.call('buffer_apply_edits', {
      path: 'a.txt',
      edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 1 }, new_text: 'X' }],
    });
    assert.equal(lenientProposal.isError, false);
    buf.text = 'other!\n';
    buf.changeCount += 1;
    const beforeLenient = env.fake.stateSnapshot();
    const lenientApply = await env.call('approval_apply', { approval_id: lenientProposal.body.approval_id });
    assert.equal(lenientApply.isError, true);
    assert.equal(lenientApply.body.code, 'stale_edit');
    assert.equal(env.fake.stateSnapshot(), beforeLenient);
    assert.deepEqual(env.fake.mutationMethods(), []);

    const badMulti = await env.call('buffer_apply_edits', {
      path: 'a.txt',
      edits: [
        { start: { line: 1, column: 1 }, end: { line: 1, column: 4 }, expected_text: 'oth', new_text: 'AAA' },
        { start: { line: 1, column: 1 }, end: { line: 1, column: 2 }, expected_text: 'o', new_text: 'BBB' },
      ],
    });
    assert.equal(badMulti.isError, true);
    assert.equal(badMulti.body.code, 'invalid_range');
    assert.equal(env.fake.buffers.get(env.fake.bufferId('a.txt'))!.text, 'other!\n');
    assert.deepEqual(env.fake.mutationMethods(), []);

    const wrongExpected = await env.call('buffer_apply_edits', {
      path: 'a.txt',
      edits: [
        { start: { line: 1, column: 1 }, end: { line: 1, column: 4 }, expected_text: 'nope', new_text: 'AAA' },
      ],
    });
    assert.equal(wrongExpected.isError, true);
    assert.equal(wrongExpected.body.code, 'stale_edit');
    assert.equal(env.fake.buffers.get(env.fake.bufferId('a.txt'))!.text, 'other!\n');

    const deleteProposal = await env.call('file_delete', { path: 'del.txt' });
    writeFileSync(join(env.root, 'del.txt'), 'changed externally\n', 'utf8');
    const fileBefore = env.fake.stateSnapshot();
    const deleteApply = await env.call('approval_apply', { approval_id: deleteProposal.body.approval_id });
    assert.equal(deleteApply.isError, true);
    assert.equal(deleteApply.body.code, 'conflict');
    assert.equal(env.fake.stateSnapshot(), fileBefore);
    assert.equal(readFileSync(join(env.root, 'del.txt'), 'utf8'), 'changed externally\n');

    env.fake.createBuffer('r.txt', 'buf\n', { dirty: true, diskText: 'disk\n' });
    const reloadProposal = await env.call('buffer_reload', { path: 'r.txt' });
    assert.equal(reloadProposal.isError, false);
    writeFileSync(join(env.root, 'r.txt'), 'disk changed externally\n', 'utf8');
    const reloadBefore = env.fake.stateSnapshot();
    const reloadApply = await env.call('approval_apply', { approval_id: reloadProposal.body.approval_id });
    assert.equal(reloadApply.isError, true);
    assert.equal(reloadApply.body.code, 'conflict');
    assert.equal(env.fake.stateSnapshot(), reloadBefore);
    assert.equal(env.fake.buffers.get(env.fake.bufferId('r.txt'))!.text, 'buf\n');
    assert.deepEqual(env.fake.mutationMethods(), []);
  } finally {
    await env.close();
  }
});

test('C6 project path scope rejects traversal and symlink escapes with zero writes', async () => {
  const env = await setup();
  try {
    const outside = mkdtempSync(join(tmpdir(), 'gbmcp-outside-'));
    try {
      const relEscape = await env.call('file_create', { path: '../escape.txt', content: 'x' });
      assert.equal(relEscape.isError, true);
      assert.equal(relEscape.body.code, 'not_in_project');
      const absEscape = await env.call('file_create', { path: join(outside, 'abs.txt'), content: 'x' });
      assert.equal(absEscape.isError, true);
      assert.equal(absEscape.body.code, 'not_in_project');

      symlinkSync(outside, join(env.root, 'link'));
      const symEscape = await env.call('file_create', { path: 'link/sym.txt', content: 'x' });
      assert.equal(symEscape.isError, true);
      assert.equal(symEscape.body.code, 'not_in_project');
      assert.equal(existsSync(join(outside, 'sym.txt')), false);

      const delEscape = await env.call('file_delete', { path: 'link/foo.txt' });
      assert.equal(delEscape.isError, true);
      assert.equal(delEscape.body.code, 'not_in_project');
      assert.deepEqual(env.fake.mutationMethods(), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    await env.close();
  }
});

test('approval_apply returns conflict after project switch; opening another project clears pending', async () => {
  const env = await setup({ seed: (f) => f.createBuffer('a.txt', 'old\n') });
  try {
    const proposal = await env.call('buffer_apply_edits', EDIT_ARGS);
    const other = mkdtempSync(join(tmpdir(), 'gbmcp-other-'));
    try {
      env.fake.root = other;
      const applied = await env.call('approval_apply', { approval_id: proposal.body.approval_id });
      assert.equal(applied.isError, true);
      assert.equal(applied.body.code, 'stale_edit');
      assert.equal(env.fake.mutationMethods().length, 0);

      env.fake.root = env.root;
      env.fake.createBuffer('a.txt', 'old\n');
      const pending = await env.call('buffer_save', { path: 'a.txt' });
      assert.equal(pending.body.approval_required, true);
      assert.equal((await env.call('builder_status')).body.pending_approvals, 1);
      const opened = await env.call('builder_open_project', { path: other });
      assert.equal(opened.isError, false);
      assert.equal((await env.call('builder_status')).body.pending_approvals, 0);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    await env.close();
  }
});
