import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { ToolCallError } from '../errors.js';
import { readAnnotations } from './annotations.js';
import type { MutationContext, MutationDefinition } from './mutate.js';
import { requireProjectRoot } from './project-root.js';
import { mapToolError, ok } from './result.js';

interface BreakpointPlanResponse {
  mode: 'set' | 'remove';
  active: boolean;
  debugger: string | null;
  breakpoints: unknown[];
  path?: string;
  line?: number;
  condition?: string | null;
  breakpoint?: unknown;
}

interface DebugStartPlanResponse {
  command_id: string | null;
  display_name: string | null;
  kind: string | null;
  argv: string[];
  cwd: string | null;
  install_before_run: boolean;
  project_root: string;
  active: boolean;
  debug_tool_available: boolean;
  c_language_supported: boolean;
}

interface DebugControlPlanResponse {
  action: string;
  movement: number | null;
  active: boolean;
  debugger: string | null;
  is_running: boolean;
  project_root: string;
}

export function registerR10ReadTools(server: McpServer, bridge: BridgeLike): void {
  server.registerTool(
    'debug_state',
    {
      title: 'Debugger state',
      description:
        'Read-only (free, no confirmation). Reports whether a Builder debug session is active, debugger name/type, ' +
        'running state, selected thread, thread/breakpoint counts and movement capabilities.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('DebugState', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'debug_breakpoints_list',
    {
      title: 'List debug breakpoints',
      description:
        'Read-only (free, no confirmation). Lists Builder debug breakpoints with id, enabled, mode, disposition, ' +
        'file, line, function, condition/spec, thread and address.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      try {
        return ok(await bridge.call('DebugBreakpointsList', {}));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'debug_stack',
    {
      title: 'Debugger stack and variables',
      description:
        'Read-only (free, no confirmation). When a debug session is active, returns threads, frames/backtrace and, ' +
        'for the selected or requested frame, locals and parameters. Optional thread_id and frame_index select a ' +
        'thread/frame. Returns active=false with empty lists when no debug session is active.',
      inputSchema: {
        thread_id: z.string().min(1).optional(),
        frame_index: z.number().int().min(0).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        const params: Record<string, unknown> = {};
        if (args.thread_id !== undefined) params.thread_id = args.thread_id;
        if (args.frame_index !== undefined) params.frame_index = args.frame_index;
        return ok(await bridge.call('DebugStack', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}

async function prepareBreakpointSet(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const request: Record<string, unknown> = { path: args?.path, line: args?.line };
  if (args?.condition !== undefined) request.condition = args.condition;
  const plan = await ctx.bridge.call<BreakpointPlanResponse>('DebugBreakpointPlan', request);
  const params: Record<string, unknown> = { path: plan.path, line: plan.line };
  if (plan.condition !== undefined && plan.condition !== null) params.condition = plan.condition;
  const binding = {
    project_root: root,
    path: plan.path,
    line: plan.line,
    condition: plan.condition ?? null,
    active: plan.active,
    debugger: plan.debugger,
    breakpoints: plan.breakpoints,
  };
  const preview = {
    tool: 'debug_breakpoint_set',
    project_root: root,
    debugger: plan.debugger,
    path: plan.path,
    line: plan.line,
    condition: plan.condition ?? null,
    existing_breakpoints: plan.breakpoints,
    note: 'Adds a breakpoint to the active debug session; requires an active debugger in Builder 50.',
  };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('DebugBreakpointSet', {
        ...request,
        expected_debugger: plan.debugger,
      }),
  };
}

async function prepareBreakpointRemove(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const hasId = typeof args?.breakpoint_id === 'string' && args.breakpoint_id.length > 0;
  const hasLoc = typeof args?.path === 'string' && args.path.length > 0 && args.line !== undefined;
  if (!hasId && !hasLoc) {
    throw new ToolCallError('invalid_params', 'Provide breakpoint_id or both path and line.');
  }
  const request: Record<string, unknown> = {};
  if (hasId) request.breakpoint_id = args.breakpoint_id;
  if (hasLoc) {
    request.path = args.path;
    request.line = args.line;
  }
  if (args?.condition !== undefined) request.condition = args.condition;
  const plan = await ctx.bridge.call<BreakpointPlanResponse>('DebugBreakpointRemovePlan', request);
  const params: Record<string, unknown> = { ...request };
  const binding = {
    project_root: root,
    active: plan.active,
    debugger: plan.debugger,
    breakpoint: plan.breakpoint,
    breakpoints: plan.breakpoints,
  };
  const preview = {
    tool: 'debug_breakpoint_remove',
    project_root: root,
    debugger: plan.debugger,
    breakpoint: plan.breakpoint,
    remaining_breakpoints: plan.breakpoints,
    note: 'Removes the matching breakpoint from the active debug session.',
  };
  return {
    params,
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('DebugBreakpointRemove', {
        ...request,
        expected_debugger: plan.debugger,
      }),
  };
}

async function prepareDebugStart(args: any, ctx: MutationContext) {
  if (args?.command_id !== undefined) {
    throw new ToolCallError('invalid_params', 'debug_start always uses the default run command.');
  }
  const root = await requireProjectRoot(ctx);
  const plan = await ctx.bridge.call<DebugStartPlanResponse>('DebugStartPlan', {});
  if (plan.project_root !== root) {
    throw new ToolCallError('conflict', 'Active project changed while preparing debug start.');
  }
  const preview = {
    tool: 'debug_start',
    project_root: root,
    command_id: plan.command_id,
    display_name: plan.display_name,
    kind: plan.kind,
    argv: plan.argv,
    cwd: plan.cwd,
    install_before_run: plan.install_before_run,
    debug_tool_available: plan.debug_tool_available,
    c_language_supported: plan.c_language_supported,
    active: plan.active,
    note: 'Starts the Builder debugger run tool for the default run command; returns once the debugger is active.',
  };
  const binding = {
    project_root: root,
    command_id: plan.command_id,
    argv: plan.argv,
    cwd: plan.cwd,
    active: plan.active,
    debug_tool_available: plan.debug_tool_available,
  };
  return {
    params: {},
    preview,
    binding,
    execute: async () => ctx.bridge.call('DebugStart', {}),
  };
}

async function prepareDebugControl(args: any, ctx: MutationContext) {
  const root = await requireProjectRoot(ctx);
  const action = args?.action;
  const plan = await ctx.bridge.call<DebugControlPlanResponse>('DebugControlPlan', { action });
  const preview = {
    tool: 'debug_control',
    project_root: root,
    action: plan.action,
    debugger: plan.debugger,
    is_running: plan.is_running,
    movement: plan.movement,
    note:
      plan.action === 'stop'
        ? 'Cancels the run manager / debug session.'
        : plan.action === 'pause'
          ? 'Interrupts the running debuggee.'
          : `Executes debugger movement: ${plan.action}.`,
  };
  const binding = {
    project_root: root,
    action: plan.action,
    debugger: plan.debugger,
    active: plan.active,
  };
  return {
    params: { action: plan.action },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('DebugControl', {
        action: plan.action,
        expected_debugger: plan.debugger,
      }),
  };
}

export const R10_MUTATIONS: MutationDefinition[] = [
  {
    name: 'debug_breakpoint_set',
    title: 'Set debug breakpoint',
    description:
      'Adds a breakpoint at a project file/line in the active debug session (optional condition). Requires an active ' +
      'Builder debug session; preview shows debugger and existing breakpoints.',
    schema: {
      path: z.string().min(1),
      line: z.number().int().min(1).max(1000000),
      condition: z.string().min(1).max(500).optional(),
    },
    prepare: prepareBreakpointSet,
  },
  {
    name: 'debug_breakpoint_remove',
    title: 'Remove debug breakpoint',
    description:
      'Removes a breakpoint by breakpoint_id or by path + line (optional condition) from the active debug session.',
    schema: {
      breakpoint_id: z.string().min(1).optional(),
      path: z.string().min(1).optional(),
      line: z.number().int().min(1).max(1000000).optional(),
      condition: z.string().min(1).max(500).optional(),
    },
    prepare: prepareBreakpointRemove,
  },
  {
    name: 'debug_start',
    title: 'Start debugger',
    description:
      'Starts the Builder debugger run tool for the default run command; preview shows command, argv and cwd. ' +
      'Returns once Builder reports the debugger active.',
    schema: {},
    prepare: prepareDebugStart,
  },
  {
    name: 'debug_control',
    title: 'Control debugger',
    description:
      'Controls the active debug session: continue, pause, step_over, step_into, step_out or stop.',
    schema: {
      action: z.enum(['continue', 'pause', 'step_over', 'step_into', 'step_out', 'stop']),
    },
    prepare: prepareDebugControl,
  },
];
