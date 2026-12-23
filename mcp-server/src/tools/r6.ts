import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { unifiedDiff } from '../diff.js';
import { ToolCallError } from '../errors.js';
import { readAnnotations } from './annotations.js';
import { readDiskText, resolveProjectPath, sha256Hex } from './fsbinding.js';
import type { MutationContext, MutationDefinition } from './mutate.js';
import { requireProjectRoot } from './project-root.js';
import { mapToolError, ok } from './result.js';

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
}

interface SymbolAtResponse {
  path: string;
  language: string | null;
  line: number;
  column: number;
  has_symbol: boolean;
  symbol: {
    name: string;
    kind: string;
    kind_id: number;
    flags?: number;
    location: { path: string | null; line: number | null; column: number | null } | null;
    header_location: { path: string | null; line: number | null; column: number | null } | null;
  } | null;
}

interface CodeActionsListResponse {
  path: string;
  language: string | null;
  change_count: number;
  content_hash: string;
  count: number;
  actions: Array<{ index: number; title: string }>;
}

interface PlannedFile {
  path: string;
  before_sha256: string;
  after_sha256: string;
  edits?: Array<{
    start: { line: number; column: number };
    end: { line: number; column: number };
    new_text: string;
  }>;
  replacements?: number;
  after_text: string;
}

interface RenamePlanResponse {
  path: string;
  language: string | null;
  line: number;
  column: number;
  new_name: string;
  edit_count: number;
  files: PlannedFile[];
}

interface ProjectReplacePlanResponse {
  query: string;
  replacement: string;
  regex: boolean;
  case_sensitive: boolean;
  glob: string | null;
  path: string;
  files_scanned: number;
  files_skipped: number;
  replacement_count: number;
  file_count: number;
  truncated: boolean;
  files: PlannedFile[];
}

const MAX_WORKSPACE_PREVIEW_FILES = 200;

function selectorFrom(args: any): Record<string, unknown> {
  if (typeof args?.buffer_id === 'string' && args.buffer_id.length > 0) {
    return { buffer_id: args.buffer_id };
  }
  if (typeof args?.path === 'string' && args.path.length > 0) {
    return { path: args.path };
  }
  throw new ToolCallError('invalid_params', 'Provide path or buffer_id.');
}

async function getBufferSnapshot(
  ctx: MutationContext,
  selector: Record<string, unknown>
): Promise<{ root: string; snap: BufferSnapshotData }> {
  const root = await requireProjectRoot(ctx);
  const snap = await ctx.bridge.call<BufferSnapshotData>('BufferSnapshot', selector);
  if (!snap?.buffer_id) throw new ToolCallError('not_found', 'No open buffer matched.');
  return { root, snap };
}

function assertBufferReady(snap: BufferSnapshotData): void {
  if (snap.loading) {
    throw new ToolCallError('builder_busy', `Buffer ${snap.path ?? snap.buffer_id} is still loading.`);
  }
  if (snap.failed) {
    throw new ToolCallError('command_failed', `Buffer ${snap.path ?? snap.buffer_id} failed to load.`);
  }
  if (!snap.path) {
    throw new ToolCallError('unsupported', 'Buffer is not attached to a project file.');
  }
  if (snap.read_only) {
    throw new ToolCallError('unsupported', `Buffer is read-only: ${snap.path}`);
  }
}

async function workspacePreview(
  root: string,
  files: PlannedFile[],
  includeReplacements: boolean
): Promise<{
  files: Array<Record<string, unknown>>;
  expected: Array<{ path: string; before_sha256: string; after_sha256: string }>;
}> {
  if (files.length === 0) {
    throw new ToolCallError('not_found', 'No file changes were produced.');
  }
  if (files.length > MAX_WORKSPACE_PREVIEW_FILES) {
    throw new ToolCallError(
      'unsupported',
      `Refactor touches ${files.length} files, above the ${MAX_WORKSPACE_PREVIEW_FILES}-file preview limit; narrow the scope.`
    );
  }
  const previewFiles: Array<Record<string, unknown>> = [];
  const expected: Array<{ path: string; before_sha256: string; after_sha256: string }> = [];
  for (const file of files) {
    const resolved = resolveProjectPath(root, file.path, { mustExist: true });
    if (resolved.rel !== file.path) {
      throw new ToolCallError('not_in_project', `Path is not canonical inside the project root: ${file.path}`);
    }
    const disk = readDiskText(resolved.abs, resolved.rel);
    if (disk.sha256 !== file.before_sha256) {
      throw new ToolCallError('conflict', `File changed since the refactor plan was built: ${file.path}`, {
        path: file.path,
      });
    }
    if (sha256Hex(file.after_text) !== file.after_sha256) {
      throw new ToolCallError('conflict', `Refactor preview content mismatch for: ${file.path}`);
    }
    const diff = unifiedDiff(disk.text, file.after_text, {
      oldLabel: file.path,
      newLabel: file.path,
      maxLines: 400,
      maxChars: 40000,
    });
    const entry: Record<string, unknown> = {
      path: file.path,
      diff: diff.diff,
      diff_truncated: diff.truncated,
      lines_added: diff.lines_added,
      lines_removed: diff.lines_removed,
      total_diff_lines: diff.total_diff_lines,
    };
    if (includeReplacements) entry.replacements = file.replacements ?? 0;
    else entry.edits = file.edits?.length ?? 0;
    previewFiles.push(entry);
    expected.push({
      path: file.path,
      before_sha256: file.before_sha256,
      after_sha256: file.after_sha256,
    });
  }
  expected.sort((a, b) => a.path.localeCompare(b.path));
  return { files: previewFiles, expected };
}

export function registerR6ReadTools(server: McpServer, bridge: BridgeLike): void {
  server.registerTool(
    'files_find',
    {
      title: 'Find project files',
      description:
        'Read-only (free, no confirmation). Fuzzy file lookup under the project (optional path, limit default 50, max 500). ' +
        'Returns matching project-relative paths with scores, scanned count and truncation flag.',
      inputSchema: {
        query: z.string().min(1),
        path: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = { query: args.query };
      if (args.path !== undefined) params.path = args.path;
      if (args.limit !== undefined) params.limit = args.limit;
      try {
        return ok(await bridge.call('FilesFind', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'project_search',
    {
      title: 'Search project',
      description:
        'Read-only (free, no confirmation). Literal or regex search across project text files with optional path and ' +
        'glob filters, case sensitivity and max_results (default 200, max 1000). Returns matches grouped by file with ' +
        '1-based line/column, snippet and truncation flag.',
      inputSchema: {
        query: z.string().min(1),
        regex: z.boolean().optional(),
        case_sensitive: z.boolean().optional(),
        glob: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        max_results: z.number().int().min(1).max(1000).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = { query: args.query };
      if (args.regex !== undefined) params.regex = args.regex;
      if (args.case_sensitive !== undefined) params.case_sensitive = args.case_sensitive;
      if (args.glob !== undefined) params.glob = args.glob;
      if (args.path !== undefined) params.path = args.path;
      if (args.max_results !== undefined) params.max_results = args.max_results;
      try {
        return ok(await bridge.call('ProjectSearch', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'symbols_get',
    {
      title: 'Get symbols',
      description:
        'Read-only (free, no confirmation). Symbol outline for an open project buffer (scope=file, default) using ' +
        "Builder's language symbol resolver, or symbols from all open project buffers (scope=project). Optional query " +
        'filters names; limit caps node count. Requires an open buffer for file scope (call file_open first).',
      inputSchema: {
        path: z.string().min(1).optional(),
        buffer_id: z.string().min(1).optional(),
        scope: z.enum(['file', 'project']).optional(),
        query: z.string().min(1).optional(),
        limit: z.number().int().min(1).max(5000).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = {};
      if (args.path !== undefined) params.path = args.path;
      if (args.buffer_id !== undefined) params.buffer_id = args.buffer_id;
      if (args.scope !== undefined) params.scope = args.scope;
      if (args.query !== undefined) params.query = args.query;
      if (args.limit !== undefined) params.limit = args.limit;
      try {
        return ok(await bridge.call('SymbolsGet', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'lsp_hover',
    {
      title: 'Symbol info at location',
      description:
        'Read-only (free, no confirmation). Symbol information at a 1-based line/column in an open buffer via ' +
        "Builder's symbol resolver (name, kind, declaration/header location). Builder 50 does not expose raw LSP hover " +
        'markdown through public libide APIs; source is reported in the result.',
      inputSchema: {
        path: z.string().min(1).optional(),
        buffer_id: z.string().min(1).optional(),
        line: z.number().int().min(1),
        column: z.number().int().min(1),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        const selector = selectorFrom(args);
        const at = await bridge.call<SymbolAtResponse>('SymbolAt', {
          ...selector,
          line: args.line,
          column: args.column,
        });
        return ok({
          ...at,
          source: 'builder_symbol_resolver',
          note: 'Symbol data comes from Builder language resolvers; raw LSP hover text is not exposed by Builder 50 public APIs.',
        });
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'lsp_definition',
    {
      title: 'Definition locations at position',
      description:
        'Read-only (free, no confirmation). Resolves the symbol at a 1-based line/column in an open buffer and returns ' +
        'deduplicated definition/header locations reported by the Builder symbol resolver.',
      inputSchema: {
        path: z.string().min(1).optional(),
        buffer_id: z.string().min(1).optional(),
        line: z.number().int().min(1),
        column: z.number().int().min(1),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        const selector = selectorFrom(args);
        const at = await bridge.call<SymbolAtResponse>('SymbolAt', {
          ...selector,
          line: args.line,
          column: args.column,
        });
        const seen = new Set<string>();
        const locations: Array<{ path: string | null; line: number | null; column: number | null }> = [];
        for (const loc of [at.symbol?.location ?? null, at.symbol?.header_location ?? null]) {
          if (!loc) continue;
          const key = `${loc.path ?? ''}:${loc.line ?? ''}:${loc.column ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          locations.push(loc);
        }
        return ok({
          path: at.path,
          language: at.language,
          line: at.line,
          column: at.column,
          has_symbol: at.has_symbol,
          symbol: at.symbol,
          locations,
          count: locations.length,
          source: 'builder_symbol_resolver',
        });
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'lsp_code_actions',
    {
      title: 'List code actions',
      description:
        'Read-only (free, no confirmation). Lists code actions available for an open buffer from the language code ' +
        'action provider. Returns unsupported when the language has no code action provider.',
      inputSchema: {
        path: z.string().min(1).optional(),
        buffer_id: z.string().min(1).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        return ok(await bridge.call('CodeActionsList', selectorFrom(args)));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}

async function prepareLspApplyAction(args: any, ctx: MutationContext) {
  const selector = selectorFrom(args);
  const listed = await ctx.bridge.call<CodeActionsListResponse>('CodeActionsList', selector);
  let picked: { index: number; title: string } | null = null;
  if (args?.action_index !== undefined) {
    picked = listed.actions.find((a) => a.index === args.action_index) ?? null;
    if (!picked) {
      throw new ToolCallError('not_found', `No code action at index ${args.action_index}.`, {
        count: listed.actions.length,
      });
    }
  } else if (typeof args?.action_title === 'string' && args.action_title.length > 0) {
    const matches = listed.actions.filter((a) => a.title === args.action_title);
    if (matches.length === 0) {
      throw new ToolCallError('not_found', `No code action titled ${JSON.stringify(args.action_title)}.`, {
        titles: listed.actions.map((a) => a.title),
      });
    }
    if (matches.length > 1) {
      throw new ToolCallError('conflict', `Multiple code actions share the title ${JSON.stringify(args.action_title)}.`, {
        indices: matches.map((a) => a.index),
      });
    }
    picked = matches[0]!;
  } else {
    throw new ToolCallError('invalid_params', 'Provide action_index or action_title.');
  }
  const { root, snap } = await getBufferSnapshot(ctx, selector);
  assertBufferReady(snap);
  const path = snap.path as string;
  const params: Record<string, unknown> = {
    path,
    action_index: picked.index,
    action_title: picked.title,
  };
  const binding = {
    project_root: root,
    path,
    buffer_id: snap.buffer_id,
    change_count: snap.change_count,
    content_hash: snap.content_hash,
    action_index: picked.index,
    action_title: picked.title,
    language: listed.language,
  };
  const preview = {
    tool: 'lsp_apply_action',
    path,
    language: listed.language,
    action: picked,
    available_actions: listed.actions,
    buffer: {
      buffer_id: snap.buffer_id,
      change_count: snap.change_count,
      content_hash: snap.content_hash,
      dirty: snap.dirty,
      changed_on_disk: snap.changed_on_disk,
    },
    note: 'Executes the selected Builder code action provider action; apply fails with conflict if the buffer or action changed.',
  };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('CodeActionApply', {
        path,
        action_index: picked!.index,
        action_title: picked!.title,
        expected_action_title: picked!.title,
        expected_change_count: snap.change_count,
        expected_content_hash: snap.content_hash,
      }),
  };
}

async function prepareLspRename(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const request: Record<string, unknown> = {
    ...selectorFrom(args),
    line: args?.line,
    column: args?.column,
    new_name: args?.new_name,
  };
  const plan = await ctx.bridge.call<RenamePlanResponse>('RenamePlan', request);
  const previewData = await workspacePreview(root, plan.files, false);
  const params: Record<string, unknown> = { ...request };
  const binding = {
    project_root: root,
    path: plan.path,
    line: plan.line,
    column: plan.column,
    new_name: plan.new_name,
    files: previewData.expected,
  };
  const preview = {
    tool: 'lsp_rename',
    path: plan.path,
    language: plan.language,
    line: plan.line,
    column: plan.column,
    new_name: plan.new_name,
    edit_count: plan.edit_count,
    file_count: plan.files.length,
    files: previewData.files,
    project_root: root,
    note: 'Rename edits are previewed as unified diffs per file; apply rewrites files atomically and reloads clean open buffers.',
  };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('RenameApply', {
        ...request,
        expected_files: previewData.expected,
      }),
  };
}

async function prepareProjectReplace(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const request: Record<string, unknown> = {
    query: args?.query,
    replacement: args?.replacement,
  };
  if (args?.regex !== undefined) request.regex = args.regex;
  if (args?.case_sensitive !== undefined) request.case_sensitive = args.case_sensitive;
  if (args?.glob !== undefined) request.glob = args.glob;
  if (args?.path !== undefined) request.path = args.path;
  if (args?.max_replacements !== undefined) request.max_replacements = args.max_replacements;
  const plan = await ctx.bridge.call<ProjectReplacePlanResponse>('ProjectReplacePlan', request);
  const previewData = await workspacePreview(root, plan.files, true);
  const params: Record<string, unknown> = { ...request };
  const binding = {
    project_root: root,
    query: plan.query,
    replacement: plan.replacement,
    regex: plan.regex,
    case_sensitive: plan.case_sensitive,
    glob: plan.glob,
    path: plan.path,
    files: previewData.expected,
  };
  const preview = {
    tool: 'project_replace',
    query: plan.query,
    replacement: plan.replacement,
    regex: plan.regex,
    case_sensitive: plan.case_sensitive,
    glob: plan.glob,
    path: plan.path,
    replacement_count: plan.replacement_count,
    file_count: plan.files.length,
    files: previewData.files,
    project_root: root,
    note: 'Replacement previews are unified diffs per file; apply rewrites files atomically and reloads clean open buffers.',
  };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('ProjectReplaceApply', {
        ...request,
        expected_files: previewData.expected,
      }),
  };
}

export const R6_MUTATIONS: MutationDefinition[] = [
  {
    name: 'lsp_apply_action',
    title: 'Apply code action',
    description:
      'Applies one previously listed code action (by action_index or unique action_title) to an open project buffer; ' +
      'preview names the action and buffer guard.',
    schema: {
      path: z.string().min(1).optional(),
      buffer_id: z.string().min(1).optional(),
      action_index: z.number().int().min(0).optional(),
      action_title: z.string().min(1).optional(),
    },
    prepare: prepareLspApplyAction,
  },
  {
    name: 'lsp_rename',
    title: 'Rename symbol',
    description:
      'Renames the symbol at a 1-based line/column in an open project buffer via the language rename provider; ' +
      'preview is the multi-file unified diff.',
    schema: {
      path: z.string().min(1).optional(),
      buffer_id: z.string().min(1).optional(),
      line: z.number().int().min(1),
      column: z.number().int().min(1),
      new_name: z.string().min(1).max(200),
    },
    prepare: prepareLspRename,
  },
  {
    name: 'project_replace',
    title: 'Replace across project',
    description:
      'Previews and applies literal or regex search/replace across project text files (optional path/glob, case ' +
      'sensitivity, max_replacements default 1000); preview shows per-file unified diffs.',
    schema: {
      query: z.string().min(1),
      replacement: z.string(),
      regex: z.boolean().optional(),
      case_sensitive: z.boolean().optional(),
      glob: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
      max_replacements: z.number().int().min(1).max(5000).optional(),
    },
    prepare: prepareProjectReplace,
  },
];
