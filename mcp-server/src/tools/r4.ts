import { lstatSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { ToolCallError } from '../errors.js';
import { unifiedDiff } from '../diff.js';
import {
  MAX_FILE_BYTES,
  MAX_READ_CHARS,
  readDiskText,
  rejectFinalSymlink,
  resolveProjectPath,
  statSnapshot,
  truncatePreview,
  type StatSnapshot,
} from './fsbinding.js';
import type { MutationContext, MutationDefinition } from './mutate.js';

const position = z.object({
  line: z.number().int().min(1),
  column: z.number().int().min(1),
});

const editSchema = z.object({
  start: position,
  end: position,
  expected_text: z.string().optional(),
  new_text: z.string(),
});

interface PluginStatus {
  project: { name: string | null; root: string | null } | null;
}

interface BufferListEntry {
  buffer_id: string;
  path: string | null;
  dirty?: boolean;
  loading?: boolean;
  read_only?: boolean;
}

interface BufferPosition {
  line: number | null;
  column: number | null;
}

interface Selection {
  start: BufferPosition;
  end: BufferPosition;
  empty: boolean;
}

interface BufferSnapshotData {
  buffer_id: string;
  path: string | null;
  change_count: number;
  content_hash: string;
  dirty: boolean;
  changed_on_disk: boolean;
  read_only: boolean;
  loading: boolean;
  failed: boolean;
  size: number;
  language?: string | null;
  formatter_available?: boolean;
  can_undo?: boolean;
  can_redo?: boolean;
  has_editor_page?: boolean;
  cursor?: BufferPosition | null;
  selection?: Selection | null;
  format_options?: { tab_width: number; insert_spaces: boolean };
}

interface BufferReadResult {
  source: string;
  truncated: boolean;
  text: string;
}

async function requireProjectRoot(ctx: MutationContext): Promise<string> {
  const status = await ctx.bridge.call<PluginStatus>('Status', {});
  const root = status?.project?.root ?? null;
  if (!root) {
    throw new ToolCallError('not_found', 'No project is open in Builder. Use builder_open_project to open one.');
  }
  return root;
}

async function getBufferSnapshot(
  ctx: MutationContext,
  args: { buffer_id?: unknown; path?: unknown }
): Promise<{ root: string; snap: BufferSnapshotData }> {
  const root = await requireProjectRoot(ctx);
  const params: Record<string, unknown> = {};
  if (args.buffer_id !== undefined) params.buffer_id = args.buffer_id;
  else if (args.path !== undefined) params.path = args.path;
  else throw new ToolCallError('invalid_params', 'Provide buffer_id or path.');
  const snap = await ctx.bridge.call<BufferSnapshotData>('BufferSnapshot', params);
  if (!snap?.buffer_id) throw new ToolCallError('not_found', 'No open buffer matched.');
  return { root, snap };
}

function assertReady(snap: BufferSnapshotData): void {
  if (snap.loading) {
    throw new ToolCallError('builder_busy', `Buffer ${snap.path ?? snap.buffer_id} is still loading.`);
  }
  if (snap.failed) {
    throw new ToolCallError('command_failed', `Buffer ${snap.path ?? snap.buffer_id} failed to load.`);
  }
  if (!snap.path) {
    throw new ToolCallError('unsupported', 'Buffer is not attached to a project file.');
  }
}

function ensureBufferInProject(
  root: string,
  snap: BufferSnapshotData
): { abs: string; rel: string; lexical: string } {
  if (!snap.path) throw new ToolCallError('unsupported', 'Buffer is not attached to a project file.');
  if (snap.path.startsWith('/')) {
    throw new ToolCallError('not_in_project', `Buffer path is outside the active project root: ${snap.path}`);
  }
  const resolved = resolveProjectPath(root, snap.path, { mustExist: false });
  if (resolved.rel !== snap.path) {
    // Display path should already be canonical; reject anything ambiguous.
    throw new ToolCallError('not_in_project', `Buffer path is not canonical inside the project root: ${snap.path}`);
  }
  return { abs: resolved.abs, rel: resolved.rel, lexical: resolved.lexical };
}

function bufferBinding(root: string, snap: BufferSnapshotData): Record<string, unknown> {
  return {
    project_root: root,
    buffer_id: snap.buffer_id,
    path: snap.path,
    change_count: snap.change_count,
    content_hash: snap.content_hash,
    dirty: snap.dirty,
    changed_on_disk: snap.changed_on_disk,
    read_only: snap.read_only,
  };
}

async function readFullBufferText(ctx: MutationContext, snap: BufferSnapshotData): Promise<string> {
  const read = await ctx.bridge.call<BufferReadResult>('BufferRead', { buffer_id: snap.buffer_id });
  if (read.source !== 'buffer') {
    throw new ToolCallError('conflict', `Buffer is no longer open: ${snap.path ?? snap.buffer_id}`);
  }
  if (read.truncated) {
    throw new ToolCallError(
      'unsupported',
      `Buffer is larger than the ${MAX_READ_CHARS}-character preview limit; split the change or use a smaller file.`,
      { path: snap.path, size: snap.size }
    );
  }
  if (read.text.includes('\0')) {
    throw new ToolCallError('unsupported', `Binary buffer (contains NUL characters): ${snap.path ?? snap.buffer_id}`);
  }
  return read.text;
}

interface LineInfo {
  start: number;
  contentEnd: number;
  end: number;
}

function splitLinesInfo(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let start = 0;
  const len = text.length;
  for (;;) {
    const nl = text.indexOf('\n', start);
    const lineEnd = nl === -1 ? len : nl;
    let contentEnd = lineEnd;
    if (contentEnd > start && text.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1;
    lines.push({ start, contentEnd, end: lineEnd });
    if (nl === -1) break;
    start = nl + 1;
  }
  return lines;
}

function cpOffset(lineText: string, targetCp: number): number {
  let idx = 0;
  let cp = 0;
  while (idx < lineText.length && cp < targetCp) {
    const code = lineText.codePointAt(idx)!;
    idx += code > 0xffff ? 2 : 1;
    cp += 1;
  }
  return idx;
}

function positionToOffset(
  text: string,
  lines: LineInfo[],
  pos: { line: number; column: number },
  label: string
): number {
  if (!pos || typeof pos !== 'object') {
    throw new ToolCallError('invalid_range', `${label} must be {line, column}.`);
  }
  const { line, column } = pos;
  if (!Number.isInteger(line) || !Number.isInteger(column)) {
    throw new ToolCallError('invalid_range', `${label} line and column must be integers.`);
  }
  if (line < 1 || line > lines.length) {
    throw new ToolCallError('invalid_range', `${label} line ${line} is outside 1..${lines.length}.`);
  }
  const ln = lines[line - 1]!;
  const lineText = text.slice(ln.start, ln.contentEnd);
  const cpLen = Array.from(lineText).length;
  if (column < 1 || column > cpLen + 1) {
    throw new ToolCallError(
      'invalid_range',
      `${label} column ${column} is outside 1..${cpLen + 1} on line ${line}.`
    );
  }
  return ln.start + cpOffset(lineText, column - 1);
}

interface EditInput {
  start: { line: number; column: number };
  end: { line: number; column: number };
  expected_text?: string;
  new_text: string;
}

interface NormalizedEdit {
  start: { line: number; column: number };
  end: { line: number; column: number };
  expected_text?: string;
  new_text: string;
}

function normalizeEdits(raw: unknown): NormalizedEdit[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ToolCallError('invalid_params', 'edits must be a non-empty array.');
  }
  if (raw.length > 1000) {
    throw new ToolCallError('invalid_params', 'edits must contain at most 1000 entries.');
  }
  return raw.map((item, idx) => {
    const e = item as Partial<EditInput> | null;
    if (!e || typeof e !== 'object') throw new ToolCallError('invalid_params', `edits[${idx}] must be an object.`);
    if (typeof e.new_text !== 'string') {
      throw new ToolCallError('invalid_params', `edits[${idx}].new_text must be a string.`);
    }
    if (e.expected_text !== undefined && typeof e.expected_text !== 'string') {
      throw new ToolCallError('invalid_params', `edits[${idx}].expected_text must be a string.`);
    }
    if (!e.start || !e.end) throw new ToolCallError('invalid_params', `edits[${idx}] needs start and end.`);
    const out: NormalizedEdit = {
      start: { line: e.start.line, column: e.start.column },
      end: { line: e.end.line, column: e.end.column },
      new_text: e.new_text,
    };
    if (e.expected_text !== undefined) out.expected_text = e.expected_text;
    return out;
  });
}

function applyEditsToText(text: string, edits: NormalizedEdit[]): string {
  const lines = splitLinesInfo(text);
  const located: Array<{ startJs: number; endJs: number; newText: string; index: number }> = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    const startJs = positionToOffset(text, lines, edit.start, `edits[${i}].start`);
    const endJs = positionToOffset(text, lines, edit.end, `edits[${i}].end`);
    if (endJs < startJs) {
      throw new ToolCallError('invalid_range', `edits[${i}] end is before start.`);
    }
    if (edit.expected_text !== undefined) {
      const actual = text.slice(startJs, endJs);
      if (actual !== edit.expected_text) {
        const exp = truncatePreview(edit.expected_text, 200);
        const act = truncatePreview(actual, 200);
        throw new ToolCallError('stale_edit', `expected_text does not match at edits[${i}].`, {
          edit_index: i,
          expected_text: exp.text,
          actual_text: act.text,
          expected_truncated: exp.truncated,
          actual_truncated: act.truncated,
        });
      }
    }
    located.push({ startJs, endJs, newText: edit.new_text, index: i });
  }
  const sorted = [...located].sort((a, b) => a.startJs - b.startJs || a.index - b.index);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    const zeroSame =
      prev.startJs === prev.endJs && cur.startJs === cur.endJs && cur.startJs === prev.startJs;
    if (cur.startJs < prev.endJs || zeroSame) {
      throw new ToolCallError('invalid_range', `edits[${prev.index}] and edits[${cur.index}] overlap.`);
    }
  }
  let out = text;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const e = sorted[i]!;
    out = out.slice(0, e.startJs) + e.newText + out.slice(e.endJs);
  }
  return out;
}

function lexists(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

function requireParentDirectory(abs: string, rel: string): void {
  const parent = dirname(abs);
  let st;
  try {
    st = statSync(parent);
  } catch {
    throw new ToolCallError('not_found', `Parent directory does not exist for: ${rel}`);
  }
  if (!st.isDirectory()) {
    throw new ToolCallError('invalid_params', `Parent is not a directory for: ${rel}`);
  }
}

async function findOpenBufferForPath(
  ctx: MutationContext,
  rel: string
): Promise<BufferSnapshotData | null> {
  const list = await ctx.bridge.call<{ buffers: BufferListEntry[] }>('BufferList', {});
  const found = list.buffers.find((b) => b.path === rel);
  if (!found) return null;
  const snap = await ctx.bridge.call<BufferSnapshotData>('BufferSnapshot', { buffer_id: found.buffer_id });
  return snap ?? null;
}

function requireBufferDirtyConflict(snap: BufferSnapshotData, action: string, rel: string): void {
  if (snap.loading) {
    throw new ToolCallError('builder_busy', `Buffer ${rel} is still loading.`);
  }
  if (snap.failed) {
    throw new ToolCallError('command_failed', `Buffer ${rel} failed to load.`);
  }
  if (snap.dirty) {
    throw new ToolCallError(
      'conflict',
      `Open buffer has unsaved changes; save or discard it before ${action}: ${rel}`,
      { buffer_id: snap.buffer_id, path: rel, dirty: true }
    );
  }
}

async function prepareApplyEdits(args: any, ctx: MutationContext) {
  const edits = normalizeEdits(args.edits);
  const { root, snap } = await getBufferSnapshot(ctx, args);
  assertReady(snap);
  if (snap.read_only) throw new ToolCallError('unsupported', `Buffer is read-only: ${snap.path}`);
  ensureBufferInProject(root, snap);
  const text = await readFullBufferText(ctx, snap);
  const newText = applyEditsToText(text, edits);
  const diff = unifiedDiff(text, newText, { oldLabel: snap.path!, newLabel: snap.path! });
  const preview = {
    tool: 'buffer_apply_edits',
    buffer_id: snap.buffer_id,
    path: snap.path,
    edits: edits.length,
    lines_added: diff.lines_added,
    lines_removed: diff.lines_removed,
    diff_truncated: diff.truncated,
    unified_diff: diff.diff,
  };
  const binding = { project_root: root, buffer: bufferBinding(root, snap) };
  const params = { buffer_id: snap.buffer_id, edits };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('BufferApplyEdits', {
        buffer_id: snap.buffer_id,
        edits,
        expected_change_count: snap.change_count,
        expected_content_hash: snap.content_hash,
      }),
  };
}

async function prepareBufferSave(args: any, ctx: MutationContext) {
  const { root, snap } = await getBufferSnapshot(ctx, args);
  assertReady(snap);
  if (snap.read_only) throw new ToolCallError('unsupported', `Buffer is read-only: ${snap.path}`);
  const resolved = ensureBufferInProject(root, snap);
  if (snap.changed_on_disk) {
    throw new ToolCallError(
      'conflict',
      `File changed on disk since buffer was loaded; reload or resolve it before saving: ${snap.path}`,
      { path: snap.path, buffer_changed_on_disk: true }
    );
  }
  if (snap.has_editor_page === false) {
    throw new ToolCallError('unsupported', `Buffer is not open in an editor page: ${snap.path}`);
  }
  const disk = statSnapshot(resolved.abs);
  const preview = {
    tool: 'buffer_save',
    buffer_id: snap.buffer_id,
    path: snap.path,
    dirty: snap.dirty,
    size_bytes: snap.size,
    creates_file: !disk.exists,
    changed_on_disk: snap.changed_on_disk,
  };
  const binding = { project_root: root, buffer: bufferBinding(root, snap), disk };
  return {
    params: { buffer_id: snap.buffer_id },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('BufferSave', {
        buffer_id: snap.buffer_id,
        expected_change_count: snap.change_count,
        expected_content_hash: snap.content_hash,
      }),
  };
}

async function prepareBufferSaveAll(_args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const list = await ctx.bridge.call<{ buffers: BufferListEntry[] }>('BufferList', {});
  const dirty = list.buffers.filter((b) => b.dirty === true);
  const projectDirty = dirty
    .filter((b) => typeof b.path === 'string' && b.path.length > 0 && !b.path.startsWith('/'))
    .sort((a, b) => String(a.path).localeCompare(String(b.path)));
  const skippedOther = dirty.length - projectDirty.length;
  const targets: Array<{ snap: BufferSnapshotData; disk: StatSnapshot }> = [];
  for (const entry of projectDirty) {
    const snap = await ctx.bridge.call<BufferSnapshotData>('BufferSnapshot', { buffer_id: entry.buffer_id });
    assertReady(snap);
    if (snap.read_only) throw new ToolCallError('unsupported', `Buffer is read-only: ${snap.path}`);
    if (snap.changed_on_disk) {
      throw new ToolCallError(
        'conflict',
        `File changed on disk since buffer was loaded; refusing to overwrite: ${snap.path}`,
        { path: snap.path, buffer_changed_on_disk: true }
      );
    }
    if (snap.has_editor_page === false) {
      throw new ToolCallError('unsupported', `Buffer is not open in an editor page: ${snap.path}`);
    }
    const resolved = ensureBufferInProject(root, snap);
    targets.push({ snap, disk: statSnapshot(resolved.abs) });
  }
  targets.sort((a, b) => String(a.snap.path).localeCompare(String(b.snap.path)));
  const binding = {
    project_root: root,
    buffers: targets.map(({ snap, disk }) => ({ buffer: bufferBinding(root, snap), disk })),
  };
  const preview = {
    tool: 'buffer_save_all',
    count: targets.length,
    buffers: targets.map(({ snap }) => ({
      buffer_id: snap.buffer_id,
      path: snap.path,
      dirty: snap.dirty,
      size_bytes: snap.size,
    })),
    skipped_other_buffers: skippedOther,
    ...(targets.length === 0 ? { message: 'No dirty project buffers to save.' } : {}),
  };
  return {
    params: {},
    preview,
    binding,
    execute: async () => {
      const saved: unknown[] = [];
      for (const { snap } of targets) {
        const result = await ctx.bridge.call('BufferSave', {
          buffer_id: snap.buffer_id,
          expected_change_count: snap.change_count,
          expected_content_hash: snap.content_hash,
        });
        saved.push({ buffer_id: snap.buffer_id, path: snap.path, result });
      }
      return { saved: true, count: saved.length, buffers: saved };
    },
  };
}

async function prepareBufferReload(args: any, ctx: MutationContext) {
  const { root, snap } = await getBufferSnapshot(ctx, args);
  assertReady(snap);
  const resolved = ensureBufferInProject(root, snap);
  const bufferText = await readFullBufferText(ctx, snap);
  const disk = readDiskText(resolved.abs, snap.path!);
  const diff = unifiedDiff(bufferText, disk.text, {
    oldLabel: `${snap.path} (buffer)`,
    newLabel: `${snap.path} (disk)`,
  });
  const preview = {
    tool: 'buffer_reload',
    buffer_id: snap.buffer_id,
    path: snap.path,
    dirty: snap.dirty,
    changed_on_disk: snap.changed_on_disk,
    will_discard: bufferText !== disk.text,
    lines_added: diff.lines_added,
    lines_removed: diff.lines_removed,
    diff_truncated: diff.truncated,
    unified_diff: diff.diff,
  };
  const binding = {
    project_root: root,
    buffer: bufferBinding(root, snap),
    disk: { stat: disk.stat, sha256: disk.sha256 },
  };
  return {
    params: { buffer_id: snap.buffer_id },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('BufferReload', {
        buffer_id: snap.buffer_id,
        expected_change_count: snap.change_count,
        expected_content_hash: snap.content_hash,
      }),
  };
}

async function prepareBufferFormat(args: any, ctx: MutationContext) {
  const { root, snap } = await getBufferSnapshot(ctx, args);
  assertReady(snap);
  if (snap.read_only) throw new ToolCallError('unsupported', `Buffer is read-only: ${snap.path}`);
  ensureBufferInProject(root, snap);
  if (snap.formatter_available === false) {
    throw new ToolCallError(
      'unsupported',
      `No formatter is available for this buffer${snap.language ? ` (language ${snap.language})` : ''}.`,
      { buffer_id: snap.buffer_id, path: snap.path, language: snap.language ?? null }
    );
  }
  const selection = snap.selection && !snap.selection.empty ? snap.selection : null;
  const scope = selection ? 'selection' : 'buffer';
  const options = snap.format_options ?? { tab_width: 8, insert_spaces: false };
  const preview = {
    tool: 'buffer_format',
    buffer_id: snap.buffer_id,
    path: snap.path,
    scope,
    selection,
    formatter_available: true,
    format_options: options,
    note: 'Formatter output is computed by Builder at apply time; target, scope and options are fixed.',
  };
  const binding = {
    project_root: root,
    buffer: bufferBinding(root, snap),
    scope,
    selection,
    format_options: options,
  };
  return {
    params: { buffer_id: snap.buffer_id },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('BufferFormat', {
        buffer_id: snap.buffer_id,
        expected_change_count: snap.change_count,
        expected_content_hash: snap.content_hash,
        tab_width: options.tab_width,
        insert_spaces: options.insert_spaces,
      }),
  };
}

function makeUndoRedoDefinition(action: 'undo' | 'redo'): MutationDefinition {
  const tool = `buffer_${action}`;
  const bridgeMethod = action === 'undo' ? 'BufferUndo' : 'BufferRedo';
  return {
    name: tool,
    title: action === 'undo' ? 'Undo in buffer' : 'Redo in buffer',
    description:
      action === 'undo'
        ? 'Undoes one undo step in an open buffer, as one Builder undo action.'
        : 'Redoes one undone step in an open buffer.',
    schema: {
      buffer_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    },
    async prepare(args: any, ctx: MutationContext) {
      const { root, snap } = await getBufferSnapshot(ctx, args);
      assertReady(snap);
      if (snap.read_only) throw new ToolCallError('unsupported', `Buffer is read-only: ${snap.path}`);
      ensureBufferInProject(root, snap);
      const flag = action === 'undo' ? snap.can_undo : snap.can_redo;
      if (flag !== true) {
        throw new ToolCallError('invalid_params', `Buffer has nothing to ${action}.`, {
          buffer_id: snap.buffer_id,
          path: snap.path,
          [`can_${action}`]: false,
        });
      }
      const preview = {
        tool,
        buffer_id: snap.buffer_id,
        path: snap.path,
        action,
        change_count_before: snap.change_count,
        dirty_before: snap.dirty,
      };
      const binding = { project_root: root, buffer: bufferBinding(root, snap) };
      return {
        params: { buffer_id: snap.buffer_id },
        preview,
        binding,
        execute: async () =>
          ctx.bridge.call(bridgeMethod, {
            buffer_id: snap.buffer_id,
            expected_change_count: snap.change_count,
            expected_content_hash: snap.content_hash,
          }),
      };
    },
  };
}

async function prepareBufferClose(args: any, ctx: MutationContext) {
  const { root, snap } = await getBufferSnapshot(ctx, args);
  assertReady(snap);
  const resolved = ensureBufferInProject(root, snap);
  if (snap.has_editor_page === false) {
    throw new ToolCallError('unsupported', `Buffer is not open in an editor page: ${snap.path}`);
  }
  let discarded: Record<string, unknown> | null = null;
  let diskBinding: Record<string, unknown>;
  if (snap.dirty) {
    const read = await ctx.bridge.call<BufferReadResult>('BufferRead', { buffer_id: snap.buffer_id });
    if (read.source !== 'buffer') {
      throw new ToolCallError('conflict', `Buffer is no longer open: ${snap.path}`);
    }
    let diskText = '';
    let diskAvailable = false;
    let diskStat: StatSnapshot = statSnapshot(resolved.abs);
    try {
      const disk = readDiskText(resolved.abs, snap.path!);
      diskText = disk.text;
      diskAvailable = true;
      diskStat = disk.stat;
      diskBinding = { kind: 'disk', stat: disk.stat, sha256: disk.sha256, available: true };
    } catch (error) {
      if (!(error instanceof ToolCallError)) throw error;
      if (error.code !== 'not_found' && error.code !== 'unsupported') throw error;
      diskBinding = { kind: 'unreadable', stat: diskStat, available: false, code: error.code };
    }
    if (read.truncated) {
      discarded = {
        dirty: true,
        diff: null,
        preview_truncated: true,
        disk_available: diskAvailable,
        note: 'Buffer exceeds preview limit; all unsaved changes will be discarded.',
      };
    } else {
      const diff = unifiedDiff(read.text, diskText, {
        oldLabel: `${snap.path} (buffer)`,
        newLabel: diskAvailable ? `${snap.path} (disk)` : `${snap.path} (empty)`,
      });
      discarded = {
        dirty: true,
        diff: diff.diff,
        diff_truncated: diff.truncated,
        lines_added: diff.lines_added,
        lines_removed: diff.lines_removed,
        disk_available: diskAvailable,
      };
    }
  } else {
    diskBinding = { kind: 'stat', stat: statSnapshot(resolved.abs) };
  }
  const preview = {
    tool: 'buffer_close',
    buffer_id: snap.buffer_id,
    path: snap.path,
    dirty: snap.dirty,
    will_discard: snap.dirty,
    discarded,
    editing_saved: false,
  };
  const binding = { project_root: root, buffer: bufferBinding(root, snap), disk: diskBinding };
  return {
    params: { buffer_id: snap.buffer_id },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('BufferClose', {
        buffer_id: snap.buffer_id,
        expected_change_count: snap.change_count,
        expected_content_hash: snap.content_hash,
      }),
  };
}

async function prepareFileCreate(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const resolved = resolveProjectPath(root, args.path, { mustExist: false });
  if (!resolved.rel) throw new ToolCallError('not_found', 'Path must not be the project root.');
  if (lexists(resolved.lexical) || lexists(resolved.abs)) {
    throw new ToolCallError('conflict', `Path already exists: ${resolved.rel}`);
  }
  requireParentDirectory(resolved.abs, resolved.rel);
  const content = args.content === undefined ? '' : args.content;
  if (typeof content !== 'string') throw new ToolCallError('invalid_params', 'content must be a string.');
  if (content.includes('\0')) throw new ToolCallError('unsupported', 'Content contains NUL bytes (binary not supported).');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_FILE_BYTES) {
    throw new ToolCallError('unsupported', `Content is ${bytes} bytes, above the ${MAX_FILE_BYTES}-byte limit.`);
  }
  const contentPreview = truncatePreview(content, 4000);
  const preview = {
    tool: 'file_create',
    operation: 'create',
    path: resolved.rel,
    bytes,
    content: contentPreview.text,
    content_truncated: contentPreview.truncated,
  };
  const binding = { project_root: root, path: resolved.rel, exists: false };
  return {
    params: { path: resolved.rel, content },
    preview,
    binding,
    execute: async () => ctx.bridge.call('FileCreate', { path: resolved.rel, content }),
  };
}

async function prepareFileRename(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const src = resolveProjectPath(root, args.path, { mustExist: true });
  rejectFinalSymlink(src.lexical, src.rel);
  let srcStat;
  try {
    srcStat = statSync(src.abs);
  } catch {
    throw new ToolCallError('not_found', `Source file does not exist: ${src.rel}`);
  }
  if (!srcStat.isFile()) {
    throw new ToolCallError('invalid_params', `Only regular files can be renamed: ${src.rel}`);
  }
  const dst = resolveProjectPath(root, args.new_path, { mustExist: false });
  if (!dst.rel) throw new ToolCallError('not_found', 'Destination must not be the project root.');
  if (dst.abs === src.abs) {
    throw new ToolCallError('invalid_params', 'Source and destination are the same path.');
  }
  if (lexists(dst.lexical) || lexists(dst.abs)) {
    throw new ToolCallError('conflict', `Destination already exists: ${dst.rel}`);
  }
  requireParentDirectory(dst.abs, dst.rel);
  const openSnap = await findOpenBufferForPath(ctx, src.rel);
  if (openSnap) requireBufferDirtyConflict(openSnap, 'renaming', src.rel);
  const binding = {
    project_root: root,
    source: statSnapshot(src.abs),
    dest: { path: dst.rel, exists: false },
    open_buffer: openSnap ? bufferBinding(root, openSnap) : null,
  };
  const preview = {
    tool: 'file_rename',
    operation: 'rename',
    path: src.rel,
    new_path: dst.rel,
    open_buffer: openSnap ? { buffer_id: openSnap.buffer_id, dirty: false, will_update_buffer: true } : null,
  };
  return {
    params: { path: src.rel, new_path: dst.rel },
    preview,
    binding,
    execute: async () => ctx.bridge.call('FileRename', { path: src.rel, new_path: dst.rel }),
  };
}

async function prepareFileDelete(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const src = resolveProjectPath(root, args.path, { mustExist: true });
  rejectFinalSymlink(src.lexical, src.rel);
  let st;
  try {
    st = statSync(src.abs);
  } catch {
    throw new ToolCallError('not_found', `File does not exist: ${src.rel}`);
  }
  if (!st.isFile()) {
    throw new ToolCallError('invalid_params', `Only regular files can be deleted: ${src.rel}`);
  }
  const openSnap = await findOpenBufferForPath(ctx, src.rel);
  if (openSnap) requireBufferDirtyConflict(openSnap, 'deleting', src.rel);
  const binding = {
    project_root: root,
    target: statSnapshot(src.abs),
    open_buffer: openSnap ? bufferBinding(root, openSnap) : null,
  };
  const preview = {
    tool: 'file_delete',
    operation: 'delete',
    path: src.rel,
    size: st.size,
    recoverable: false,
    open_buffer: openSnap ? { buffer_id: openSnap.buffer_id, will_close_buffer: true } : null,
  };
  return {
    params: { path: src.rel },
    preview,
    binding,
    execute: async () => ctx.bridge.call('FileDelete', { path: src.rel }),
  };
}

export const R4_MUTATIONS: MutationDefinition[] = [
  {
    name: 'buffer_apply_edits',
    title: 'Apply edits to buffer',
    description:
      'Atomically applies a list of {start,end,expected_text?,new_text} edits to one open buffer as a single undo step; never saves.',
    schema: {
      buffer_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
      edits: z.array(editSchema).min(1).max(1000),
    },
    driftCode: 'stale_edit',
    prepare: prepareApplyEdits,
  },
  {
    name: 'buffer_save',
    title: 'Save buffer',
    description: 'Saves one open buffer to its project file. Rejects files changed on disk.',
    schema: {
      buffer_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    },
    prepare: prepareBufferSave,
  },
  {
    name: 'buffer_save_all',
    title: 'Save all dirty buffers',
    description: 'Saves all dirty project buffers; no arguments.',
    schema: {},
    prepare: prepareBufferSaveAll,
  },
  {
    name: 'buffer_reload',
    title: 'Reload buffer from disk',
    description: 'Discards buffer changes and reloads the open buffer from disk.',
    schema: {
      buffer_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    },
    prepare: prepareBufferReload,
  },
  {
    name: 'buffer_format',
    title: 'Format buffer',
    description: 'Formats the open buffer or its current selection using Builder formatter.',
    schema: {
      buffer_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    },
    prepare: prepareBufferFormat,
  },
  makeUndoRedoDefinition('undo'),
  makeUndoRedoDefinition('redo'),
  {
    name: 'buffer_close',
    title: 'Close buffer',
    description: 'Closes an open buffer and its editor page; if dirty, discards changes (preview lists them).',
    schema: {
      buffer_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
    },
    prepare: prepareBufferClose,
  },
  {
    name: 'file_create',
    title: 'Create project file',
    description: 'Creates a new UTF-8 text file inside the active project root; fails if the path exists.',
    schema: {
      path: z.string().min(1),
      content: z.string().optional(),
    },
    prepare: prepareFileCreate,
  },
  {
    name: 'file_rename',
    title: 'Rename project file',
    description: 'Renames one regular file inside the active project root to a new path that must not exist.',
    schema: {
      path: z.string().min(1),
      new_path: z.string().min(1),
    },
    prepare: prepareFileRename,
  },
  {
    name: 'file_delete',
    title: 'Delete project file',
    description: 'Deletes one regular file inside the active project root (not recoverable by Builder).',
    schema: {
      path: z.string().min(1),
    },
    prepare: prepareFileDelete,
  },
];

export const R4_MUTATION_MAP: ReadonlyMap<string, MutationDefinition> = new Map(
  R4_MUTATIONS.map((def) => [def.name, def])
);
