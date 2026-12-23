import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { readAnnotations } from './annotations.js';
import { mapToolError, ok } from './result.js';

export interface DiagnosticsDeps {
  bridge: BridgeLike;
}

export function registerDiagnosticsTools(server: McpServer, deps: DiagnosticsDeps): void {
  const { bridge } = deps;

  server.registerTool(
    'diagnostics_get',
    {
      title: 'Get diagnostics',
      description:
        'Read-only (free, no confirmation). Returns diagnostics for one buffer/path, or for all open buffers ' +
        'when neither buffer_id nor path is given: message, severity, file, 1-based line range (column is ' +
        'null when the provider gives no column) and source. Optional wait_ms (0-10000) waits for a fresh ' +
        'diagnostics run before returning.',
      inputSchema: {
        buffer_id: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        wait_ms: z.number().min(0).max(10000).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = {};
      if (args.buffer_id !== undefined) params.buffer_id = args.buffer_id;
      if (args.path !== undefined) params.path = args.path;
      if (args.wait_ms !== undefined) params.wait_ms = args.wait_ms;
      try {
        return ok(await bridge.call('DiagnosticsGet', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}
