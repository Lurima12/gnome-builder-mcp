import { statSync } from 'node:fs';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { ToolCallError } from '../errors.js';
import { navAnnotations, readAnnotations } from './annotations.js';
import { resolveProjectPath } from './fsbinding.js';
import type { MutationContext, MutationDefinition } from './mutate.js';
import { requireProjectRoot } from './project-root.js';
import { mapToolError, ok } from './result.js';

const KEY_SEQUENCES: Readonly<Record<string, string>> = {
  enter: '\r',
  tab: '\t',
  escape: '\x1b',
  backspace: '\x7f',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  'ctrl-a': '\x01',
  'ctrl-c': '\x03',
  'ctrl-d': '\x04',
  'ctrl-e': '\x05',
  'ctrl-k': '\x0b',
  'ctrl-l': '\x0c',
  'ctrl-u': '\x15',
  'ctrl-w': '\x17',
  'ctrl-z': '\x1a',
};

const KEY_NAMES = Object.keys(KEY_SEQUENCES) as [string, ...string[]];

interface TerminalInfoResponse {
  terminal_id: string;
  title: string;
  cwd: string;
  running: boolean;
  columns: number | null;
  rows: number | null;
}

export function registerR8ReadNavTools(server: McpServer, bridge: BridgeLike): void {
  server.registerTool(
    'terminal_list',
    {
      title: 'List terminals',
      description:
        'Read-only (free, no confirmation). Lists Builder terminal pages with terminal_id, title, cwd, ' +
        'running state and size (columns/rows).',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('TerminalList', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'terminal_read',
    {
      title: 'Read terminal output',
      description:
        'Read-only (free, no confirmation). Returns incremental terminal output from cursor (default 0) plus ' +
        'running state; max_bytes caps each chunk and returns next_cursor. Cursors are absolute output byte offsets; ' +
        'truncated=true means more output remains; dropped=true flags overwritten output.',
      inputSchema: {
        terminal_id: z.string().min(1),
        cursor: z.number().int().min(0).optional(),
        max_bytes: z.number().int().min(4).max(1048576).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = { terminal_id: args.terminal_id };
      if (args.cursor !== undefined) params.cursor = args.cursor;
      if (args.max_bytes !== undefined) params.max_bytes = args.max_bytes;
      try {
        return ok(await bridge.call('TerminalRead', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'terminal_open',
    {
      title: 'Open terminal',
      description:
        'Navigation (free, no confirmation; not a data mutation). Opens a new Builder terminal page in the ' +
        'active project (optional project-relative cwd inside the project root) and returns its terminal_id, ' +
        'title, cwd and running state.',
      inputSchema: {
        cwd: z.string().min(1).optional(),
      },
      annotations: navAnnotations(),
    },
    async (args) => {
      try {
        const request: Record<string, unknown> = {};
        if (args.cwd !== undefined) {
          const root = await requireProjectRoot({ bridge });
          const resolved = resolveProjectPath(root, args.cwd, { allowRoot: true, mustExist: true });
          let st;
          try {
            st = statSync(resolved.abs);
          } catch {
            throw new ToolCallError('not_found', `cwd does not exist: ${resolved.rel || '.'}`);
          }
          if (!st.isDirectory()) {
            throw new ToolCallError('invalid_params', `cwd is not a directory: ${resolved.rel || '.'}`);
          }
          request.cwd = resolved.abs;
        }
        return ok(await bridge.call('TerminalOpen', request));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'terminal_resize',
    {
      title: 'Resize terminal',
      description:
        'Navigation (free, no confirmation). Resizes a terminal view/PTY to columns x rows (each 1-500).',
      inputSchema: {
        terminal_id: z.string().min(1),
        columns: z.number().int().min(1).max(500),
        rows: z.number().int().min(1).max(500),
      },
      annotations: navAnnotations(),
    },
    async (args) => {
      try {
        return ok(
          await bridge.call('TerminalResize', {
            terminal_id: args.terminal_id,
            columns: args.columns,
            rows: args.rows,
          })
        );
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}

async function prepareTerminalInput(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const terminalId = args?.terminal_id;
  if (typeof terminalId !== 'string' || terminalId.length === 0) {
    throw new ToolCallError('invalid_params', 'terminal_id must be a non-empty string.');
  }
  let payload: string;
  let text: string | null = null;
  let keys: string[] | null = null;
  if (typeof args?.payload === 'string') {
    payload = args.payload;
  } else {
    if (args?.text === undefined && args?.keys === undefined) {
      throw new ToolCallError('invalid_params', 'Provide text and/or keys.');
    }
    if (args?.text !== undefined && typeof args.text !== 'string') {
      throw new ToolCallError('invalid_params', 'text must be a string.');
    }
    if (args?.keys !== undefined && !Array.isArray(args.keys)) {
      throw new ToolCallError('invalid_params', 'keys must be an array of key names.');
    }
    text = (args?.text as string | undefined) ?? '';
    keys = ((args?.keys as string[] | undefined) ?? []).slice();
    for (const key of keys) {
      if (!(key in KEY_SEQUENCES)) {
        throw new ToolCallError('invalid_params', `Unknown key: ${key}`, { allowed_keys: KEY_NAMES });
      }
    }
    payload = text + keys.map((k) => KEY_SEQUENCES[k]).join('');
  }
  if (payload.length === 0) {
    throw new ToolCallError('invalid_params', 'Terminal input payload is empty.');
  }
  const info = await ctx.bridge.call<TerminalInfoResponse>('TerminalGet', { terminal_id: terminalId });
  if (!info.running) {
    throw new ToolCallError('conflict', `Terminal ${terminalId} has exited.`, {
      terminal_id: terminalId,
      running: false,
    });
  }
  const bytes = Buffer.byteLength(payload, 'utf8');
  const preview = {
    tool: 'terminal_input',
    terminal_id: info.terminal_id,
    title: info.title,
    cwd: info.cwd,
    running: info.running,
    text,
    keys,
    payload,
    bytes,
  };
  const binding = {
    project_root: root,
    terminal_id: info.terminal_id,
    cwd: info.cwd,
    running: info.running,
  };
  return {
    params: { terminal_id: info.terminal_id, payload },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('TerminalInput', {
        terminal_id: info.terminal_id,
        payload,
        expected_cwd: info.cwd,
      }),
  };
}

async function prepareTerminalClose(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const terminalId = args?.terminal_id;
  if (typeof terminalId !== 'string' || terminalId.length === 0) {
    throw new ToolCallError('invalid_params', 'terminal_id must be a non-empty string.');
  }
  const info = await ctx.bridge.call<TerminalInfoResponse>('TerminalGet', { terminal_id: terminalId });
  const preview = {
    tool: 'terminal_close',
    terminal_id: info.terminal_id,
    title: info.title,
    cwd: info.cwd,
    running: info.running,
    note: 'Closes the terminal page and ends its process.',
  };
  const binding = {
    project_root: root,
    terminal_id: info.terminal_id,
    cwd: info.cwd,
    running: info.running,
  };
  return {
    params: { terminal_id: info.terminal_id },
    preview,
    binding,
    execute: async () => ctx.bridge.call('TerminalClose', { terminal_id: info.terminal_id }),
  };
}

export const R8_MUTATIONS: MutationDefinition[] = [
  {
    name: 'terminal_input',
    title: 'Send terminal input',
    description:
      'Sends literal text and/or named keys (enter, tab, escape, arrows, ctrl-c, etc.) to a terminal PTY; preview shows exact text, keys, payload and cwd.',
    schema: {
      terminal_id: z.string().min(1),
      text: z.string().optional(),
      keys: z.array(z.enum(KEY_NAMES)).max(100).optional(),
    },
    prepare: prepareTerminalInput,
  },
  {
    name: 'terminal_close',
    title: 'Close terminal',
    description: 'Closes a terminal page and ends its process; preview shows terminal id, title, cwd and running state.',
    schema: {
      terminal_id: z.string().min(1),
    },
    prepare: prepareTerminalClose,
  },
];
