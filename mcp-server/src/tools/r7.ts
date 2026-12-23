import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { ToolCallError } from '../errors.js';
import { readAnnotations } from './annotations.js';
import type { MutationContext, MutationDefinition } from './mutate.js';
import { requireProjectRoot } from './project-root.js';
import { mapToolError, ok } from './result.js';

interface BuildPlanResponse {
  kind: 'build' | 'clean';
  action: string;
  phase: string;
  rebuild: boolean;
  root: string;
  build_system: string | null;
  config: { id: string | null; display_name: string | null } | null;
  target: {
    name: string | null;
    display_name: string | null;
    kind: string;
    language: string | null;
    priority: number | null;
  } | null;
  target_name: string | null;
  default_target: string | null;
  builddir: string | null;
  srcdir: string | null;
  can_build: boolean;
  pipeline_ready: boolean;
  available_targets: string[];
}

interface RunPlanResponse {
  command_id: string | null;
  display_name: string | null;
  kind: string | null;
  argv: string[];
  cwd: string | null;
  install_before_run: boolean;
  project_root: string;
  root: string;
}

interface JobInfoResponse {
  job_id: string;
  kind: string;
  state: string;
  title: string;
  target?: string;
  phase?: string;
  command_id?: string | null;
  argv?: string[];
  cwd?: string | null;
}

export function registerR7ReadTools(server: McpServer, bridge: BridgeLike): void {
  server.registerTool(
    'build_targets_list',
    {
      title: 'List build configs and targets',
      description:
        'Read-only (free, no confirmation). Lists Builder build configurations and discovered build targets ' +
        'with kind/language/priority and default markers, plus pipeline readiness.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('BuildTargetsList', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'run_commands_list',
    {
      title: 'List run commands',
      description:
        'Read-only (free, no confirmation). Lists run commands discovered by Builder with id, display name, ' +
        'kind, argv/cwd, can_default/priority and the current default command id.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('RunCommandsList', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'jobs_list',
    {
      title: 'List jobs',
      description:
        'Read-only (free, no confirmation). Lists active and recent build/clean/run jobs with kind, state, ' +
        'exit code/signal/error, target or command, and output cursor range.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('JobsList', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'job_read',
    {
      title: 'Read job output',
      description:
        'Read-only (free, no confirmation). Returns incremental output from cursor (default 0) plus job state; ' +
        'max_bytes caps each chunk (default 65536) and returns next_cursor. Cursors are absolute output byte ' +
        'offsets; overwritten output sets dropped=true with dropped_bytes; truncated=true means more output remains.',
      inputSchema: {
        job_id: z.string().min(1),
        cursor: z.number().int().min(0).optional(),
        max_bytes: z.number().int().min(4).max(1048576).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      const params: Record<string, unknown> = { job_id: args.job_id };
      if (args.cursor !== undefined) params.cursor = args.cursor;
      if (args.max_bytes !== undefined) params.max_bytes = args.max_bytes;
      try {
        return ok(await bridge.call('JobRead', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}

async function prepareBuild(
  args: any,
  ctx: MutationContext,
  kind: 'build' | 'clean'
): Promise<{
  params: Record<string, unknown>;
  preview: unknown;
  binding: unknown;
  execute: () => Promise<unknown>;
}> {
  const root = await requireProjectRoot(ctx);
  const plan = await ctx.bridge.call<BuildPlanResponse>('BuildPlan', {
    kind,
    target: args?.target,
    rebuild: args?.rebuild === true,
  });
  const params: Record<string, unknown> = {
    kind: plan.kind,
    target: plan.target_name,
    rebuild: plan.phase === 'rebuild',
  };
  const binding = {
    project_root: root,
    kind: plan.kind,
    phase: plan.phase,
    build_system: plan.build_system,
    config_id: plan.config?.id ?? null,
    target_name: plan.target_name,
    target_display: plan.target?.display_name ?? null,
    default_target: plan.default_target,
    builddir: plan.builddir,
    srcdir: plan.srcdir,
    can_build: plan.can_build,
    pipeline_ready: plan.pipeline_ready,
  };
  const preview =
    kind === 'clean'
      ? {
          tool: 'build_clean',
          scope: 'project',
          phase: 'clean',
          build_system: plan.build_system,
          config: plan.config,
          project_root: root,
          builddir: plan.builddir,
          srcdir: plan.srcdir,
          note: 'Builder pipeline clean is project-wide and runs asynchronously; job_id is returned immediately.',
        }
      : {
          tool: 'build_start',
          phase: plan.phase,
          build_system: plan.build_system,
          config: plan.config,
          target: plan.target,
          project_root: root,
          builddir: plan.builddir,
          srcdir: plan.srcdir,
          note: 'Builder build pipeline runs asynchronously; job_id is returned immediately.',
        };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('BuildStart', {
        kind: plan.kind,
        target: plan.target_name,
        rebuild: plan.phase === 'rebuild',
      }),
  };
}

async function prepareRunStart(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const request: Record<string, unknown> = {};
  const requestedId = typeof args?.command_id === 'string' && args.command_id.length > 0 ? args.command_id : undefined;
  if (requestedId) request.command_id = requestedId;
  const plan = await ctx.bridge.call<RunPlanResponse>('RunPlan', request);
  const params = { command_id: plan.command_id };
  const binding = {
    project_root: root,
    command_id: plan.command_id,
    argv: plan.argv,
    cwd: plan.cwd,
    kind: plan.kind,
    install_before_run: plan.install_before_run,
  };
  const preview = {
    tool: 'run_start',
    command_id: plan.command_id,
    display_name: plan.display_name,
    kind: plan.kind,
    argv: plan.argv,
    command: plan.argv,
    cwd: plan.cwd,
    install_before_run: plan.install_before_run,
    project_root: root,
    note: plan.install_before_run
      ? 'Runs the project install phase then the Builder-discovered command asynchronously; job_id is returned immediately.'
      : 'Runs the Builder-discovered command asynchronously; job_id is returned immediately.',
  };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('RunStart', {
        command_id: plan.command_id,
        expected_argv: plan.argv,
        expected_cwd: plan.cwd,
      }),
  };
}

async function prepareJobCancel(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const jobId = args?.job_id;
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new ToolCallError('invalid_params', 'job_id must be a non-empty string.');
  }
  const info = await ctx.bridge.call<JobInfoResponse>('JobGet', { job_id: jobId });
  if (info.state !== 'running') {
    throw new ToolCallError('conflict', `Job ${jobId} is not running (state: ${info.state}).`, {
      job_id: jobId,
      state: info.state,
    });
  }
  if (info.kind !== 'build' && info.kind !== 'clean' && info.kind !== 'run') {
    throw new ToolCallError('unsupported', `Job ${jobId} has unsupported kind: ${info.kind}`);
  }
  const preview = {
    tool: 'job_cancel',
    job_id: info.job_id,
    kind: info.kind,
    title: info.title,
    state: info.state,
    ...(info.target !== undefined ? { target: info.target } : {}),
    ...(info.phase !== undefined ? { phase: info.phase } : {}),
    ...(info.command_id !== undefined ? { command_id: info.command_id } : {}),
    ...(info.argv !== undefined ? { argv: info.argv } : {}),
    ...(info.cwd !== undefined ? { cwd: info.cwd } : {}),
    action: info.kind === 'run' ? 'terminate run subprocess' : 'cancel build pipeline',
  };
  const binding = {
    project_root: root,
    job_id: info.job_id,
    kind: info.kind,
    state: info.state,
  };
  return {
    params: { job_id: info.job_id },
    preview,
    binding,
    execute: async () => ctx.bridge.call('JobCancel', { job_id: info.job_id, expected_state: 'running' }),
  };
}

export const R7_MUTATIONS: MutationDefinition[] = [
  {
    name: 'build_start',
    title: 'Build project',
    description:
      'Starts a Builder pipeline build (phase BUILD) or rebuild for an optional discovered target; returns job_id immediately.',
    schema: {
      target: z.string().min(1).optional(),
      rebuild: z.boolean().optional(),
    },
    prepare: (args, ctx) => prepareBuild(args, ctx, 'build'),
  },
  {
    name: 'build_clean',
    title: 'Clean project',
    description:
      'Starts Builder pipeline clean of build artifacts (project-wide; single-target clean is unsupported by Builder); returns job_id immediately.',
    schema: {
      target: z.string().min(1).optional(),
    },
    prepare: (args, ctx) => prepareBuild(args, ctx, 'clean'),
  },
  {
    name: 'run_start',
    title: 'Run command',
    description:
      'Starts a Builder-discovered run command by command_id or the current default; returns job_id immediately.',
    schema: {
      command_id: z.string().min(1).optional(),
    },
    prepare: prepareRunStart,
  },
  {
    name: 'job_cancel',
    title: 'Cancel job',
    description: 'Cancels a running build, clean or run job; state becomes cancelled or interrupted.',
    schema: {
      job_id: z.string().min(1),
    },
    prepare: prepareJobCancel,
  },
];
