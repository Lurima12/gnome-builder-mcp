import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { readAnnotations } from './annotations.js';
import { mapToolError, ok, toolError } from './result.js';

export interface BufferDeps {
  bridge: BridgeLike;
}

const position = z.object({
  line: z.number().int().min(1),
  column: z.number().int().min(1),
});

export function registerBufferTools(server: McpServer, deps: BufferDeps): void {
  const { bridge } = deps;

  server.registerTool(
    'buffer_list',
    {
      title: 'List open buffers',
      description:
        'Read-only (free, no confirmation). Lists open Builder buffers with buffer_id, path, language, ' +
        'dirty, changed_on_disk and read_only flags, size and state.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('BufferList', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'buffer_read',
    {
      title: 'Read buffer or file',
      description:
        'Read-only (free, no confirmation; opens nothing). Reads a live Builder buffer by buffer_id or ' +
        'project path; if the buffer is not open, reads the file from disk and reports source="disk". ' +
        'Optional half-open range [start, end) uses 1-based lines and 1-based Unicode code-point columns. ' +
        'Returns text, size, language, dirty/cursor/selection state and change count; large output is ' +
        'truncated with truncated=true.',
      inputSchema: {
        buffer_id: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        start: position.optional(),
        end: position.optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      if (args.buffer_id === undefined && args.path === undefined) {
        return toolError('invalid_params', 'Provide buffer_id or path.');
      }
      const params: Record<string, unknown> = {};
      if (args.buffer_id !== undefined) params.buffer_id = args.buffer_id;
      if (args.path !== undefined) params.path = args.path;
      if (args.start !== undefined) params.start = args.start;
      if (args.end !== undefined) params.end = args.end;
      try {
        return ok(await bridge.call('BufferRead', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}
