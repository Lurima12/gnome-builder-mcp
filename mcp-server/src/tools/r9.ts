import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import {
  gitBranches,
  gitDiff,
  gitLog,
  gitStatus,
  planBranchCreate,
  planBranchSwitch,
  planCommit,
  planPush,
  planStage,
} from '../git.js';
import { ToolCallError } from '../errors.js';
import { readAnnotations } from './annotations.js';
import type { MutationContext, MutationDefinition } from './mutate.js';
import { requireProjectRoot } from './project-root.js';
import { mapToolError, ok } from './result.js';

export function registerR9ReadTools(server: McpServer, bridge: BridgeLike): void {
  server.registerTool(
    'git_status',
    {
      title: 'Git status',
      description:
        'Read-only (free, no confirmation). Reports the repository branch, upstream, ahead/behind counts and ' +
        'staged/unstaged/untracked/conflicted paths for the active project root.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        const root = await requireProjectRoot({ bridge });
        return ok(await gitStatus(root));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'git_diff',
    {
      title: 'Git diff',
      description:
        'Read-only (free, no confirmation). Returns working-tree diff for the project (or an optional project-relative ' +
        'path); staged=true shows the index diff. Output is capped at 2 MiB with a truncation flag.',
      inputSchema: {
        path: z.string().min(1).optional(),
        staged: z.boolean().optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        const root = await requireProjectRoot({ bridge });
        const params: { path?: string; staged?: boolean } = {};
        if (args.path !== undefined) params.path = args.path;
        if (args.staged !== undefined) params.staged = args.staged;
        return ok(await gitDiff(root, params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'git_log',
    {
      title: 'Git log',
      description:
        'Read-only (free, no confirmation). Returns recent commits (limit default 20, max 200) with hash, short hash, ' +
        'author, date and subject; optional project-relative path filter.',
      inputSchema: {
        limit: z.number().int().min(1).max(200).optional(),
        path: z.string().min(1).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        const root = await requireProjectRoot({ bridge });
        const params: { limit?: number; path?: string } = {};
        if (args.limit !== undefined) params.limit = args.limit;
        if (args.path !== undefined) params.path = args.path;
        return ok(await gitLog(root, params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'git_branches',
    {
      title: 'Git branches',
      description:
        'Read-only (free, no confirmation). Lists local branches (with current/upstream/ahead/behind) and remote-tracking ' +
        'branches for the active project repository.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        const root = await requireProjectRoot({ bridge });
        return ok(await gitBranches(root));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}

function validatePathsParam(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new ToolCallError('invalid_params', 'paths must be a non-empty array of project-relative paths.');
  }
  return paths as string[];
}

export const R9_MUTATIONS: MutationDefinition[] = [
  {
    name: 'git_stage',
    title: 'Stage git paths',
    description: 'Stages the selected paths in the project git repository; preview shows exact paths, cwd and status.',
    schema: {
      paths: z.array(z.string().min(1)).min(1).max(200),
    },
    prepare: async (args, ctx) => {
      validatePathsParam(args?.paths);
      const root = await requireProjectRoot(ctx);
      const plan = await planStage(root, args.paths, false);
      return {
        params: { paths: plan.paths },
        preview: plan.preview,
        binding: plan.binding,
        execute: () => plan.execute(),
      };
    },
  },
  {
    name: 'git_unstage',
    title: 'Unstage git paths',
    description: 'Unstages the selected paths from the project git index; working-tree files are unchanged.',
    schema: {
      paths: z.array(z.string().min(1)).min(1).max(200),
    },
    prepare: async (args, ctx) => {
      validatePathsParam(args?.paths);
      const root = await requireProjectRoot(ctx);
      const plan = await planStage(root, args.paths, true);
      return {
        params: { paths: plan.paths },
        preview: plan.preview,
        binding: plan.binding,
        execute: () => plan.execute(),
      };
    },
  },
  {
    name: 'git_commit',
    title: 'Commit staged changes',
    description: 'Commits staged changes with the given message; preview shows message, staged files and shortstat.',
    schema: {
      message: z.string().min(1).max(2000),
    },
    prepare: async (args, ctx) => {
      const root = await requireProjectRoot(ctx);
      const plan = await planCommit(root, args?.message);
      return {
        params: { message: args.message },
        preview: plan.preview,
        binding: plan.binding,
        execute: () => plan.execute(),
      };
    },
  },
  {
    name: 'git_branch_create',
    title: 'Create git branch',
    description: 'Creates a local branch at the current HEAD without switching to it; preview shows branch and start point.',
    schema: {
      name: z.string().min(1).max(200),
    },
    prepare: async (args, ctx) => {
      const root = await requireProjectRoot(ctx);
      const plan = await planBranchCreate(root, args?.name);
      return {
        params: { name: args.name },
        preview: plan.preview,
        binding: plan.binding,
        execute: () => plan.execute(),
      };
    },
  },
  {
    name: 'git_switch_branch',
    title: 'Switch git branch',
    description: 'Switches the working tree to an existing local branch; preview shows current/target head and dirty state.',
    schema: {
      name: z.string().min(1).max(200),
    },
    prepare: async (args, ctx) => {
      const root = await requireProjectRoot(ctx);
      const plan = await planBranchSwitch(root, args?.name);
      return {
        params: { name: args.name },
        preview: plan.preview,
        binding: plan.binding,
        execute: () => plan.execute(),
      };
    },
  },
  {
    name: 'git_push',
    title: 'Push git branch',
    description:
      'Pushes the current branch to its upstream, or to origin (or the optional remote) with --set-upstream and ' +
      'preview shows remote URL and exact command.',
    schema: {
      remote: z.string().min(1).max(200).optional(),
    },
    prepare: async (args, ctx) => {
      const root = await requireProjectRoot(ctx);
      const plan = await planPush(root, args?.remote);
      const params: Record<string, unknown> = {};
      if (args?.remote !== undefined) params.remote = args.remote;
      return {
        params,
        preview: plan.preview,
        binding: plan.binding,
        execute: () => plan.execute(),
      };
    },
  },
];
