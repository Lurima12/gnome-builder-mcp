import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { navAnnotations, readAnnotations } from './annotations.js';
import { mapToolError, ok } from './result.js';

export interface ProjectDeps {
  bridge: BridgeLike;
}

export function registerProjectTools(server: McpServer, deps: ProjectDeps): void {
  const { bridge } = deps;

  server.registerTool(
    'project_info',
    {
      title: 'Project info',
      description:
        'Read-only (free, no confirmation). Returns the active project name, root, build system, ' +
        'languages, description and discovered build targets.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('ProjectInfo', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'project_files',
    {
      title: 'Project files',
      description:
        'Read-only (free, no confirmation). Lists files and directories under the active project root. ' +
        'path is project-relative or absolute inside the root (default root). depth is 1-10 (default 3). ' +
        'glob matches paths relative to path and supports *, ?, ** (e.g. "*.js", "**/*.ts"). ' +
        'VCS/build noise is hidden. Paths outside the project root return not_in_project.',
      inputSchema: {
        path: z.string().optional(),
        depth: z.number().int().min(1).max(10).optional(),
        glob: z.string().min(1).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = {};
      if (args.path !== undefined) params.path = args.path;
      if (args.depth !== undefined) params.depth = args.depth;
      if (args.glob !== undefined) params.glob = args.glob;
      try {
        return ok(await bridge.call('ProjectFiles', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'workbench_state',
    {
      title: 'Workbench state',
      description:
        'Read-only (free, no confirmation). Returns workspace id, open pages (id, kind, title, active, file), ' +
        'the active page id and visible panels (id, key, title).',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('WorkbenchState', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'file_open',
    {
      title: 'Open file in editor',
      description:
        'Navigation (free, no confirmation; not a data mutation). Opens a project-relative file in the ' +
        'Builder editor and returns its buffer_id; optional line and column are 1-based and move the cursor.',
      inputSchema: {
        path: z.string().min(1),
        line: z.number().int().min(1).optional(),
        column: z.number().int().min(1).optional(),
      },
      annotations: navAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = { path: args.path };
      if (args.line !== undefined) params.line = args.line;
      if (args.column !== undefined) params.column = args.column;
      try {
        return ok(await bridge.call('FileOpen', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'workbench_focus',
    {
      title: 'Focus page or panel',
      description:
        'Navigation (free, no confirmation; not a data mutation). Focuses an open page or panel by ' +
        'target_id from workbench_state.',
      inputSchema: {
        target_id: z.string().min(1),
      },
      annotations: navAnnotations(),
    },
    async (args) => {
      try {
        return ok(await bridge.call('WorkbenchFocus', { target_id: args.target_id }));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}
