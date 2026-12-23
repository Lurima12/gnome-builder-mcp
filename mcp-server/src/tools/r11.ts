import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import { navAnnotations, readAnnotations } from './annotations.js';
import type { MutationContext, MutationDefinition } from './mutate.js';
import { requireProjectRoot } from './project-root.js';
import { mapToolError, ok } from './result.js';

interface SettingsGetResponse {
  schema: string | null;
  key: string | null;
  count: number;
  settings: Array<{
    schema: string;
    key: string;
    type: string;
    value: unknown;
    default: unknown;
    description: string;
    scope: string;
    minimum?: number;
    maximum?: number;
    max_length?: number;
    choices?: string[];
  }>;
}

interface SettingsPlanResponse {
  schema: string;
  key: string;
  type: string;
  scope: string;
  description: string;
  old_value: unknown;
  new_value: unknown;
  changed: boolean;
}

async function optionalProjectRoot(ctx: MutationContext): Promise<string | null> {
  try {
    return await requireProjectRoot(ctx);
  } catch {
    return null;
  }
}

export function registerR11ReadNavTools(server: McpServer, bridge: BridgeLike): void {
  server.registerTool(
    'settings_get',
    {
      title: 'Read Builder settings',
      description:
        'Read-only (free, no confirmation). Reads whitelisted GNOME Builder preferences (schema, key, type, value, ' +
        'default, description, scope, range/choices); optional schema/key filter. Non-whitelisted settings are rejected.',
      inputSchema: {
        schema: z.string().min(1).optional(),
        key: z.string().min(1).optional(),
      },
      annotations: readAnnotations(),
    },
    async (args) => {
      try {
        const params: Record<string, unknown> = {};
        if (args.schema !== undefined) params.schema = args.schema;
        if (args.key !== undefined) params.key = args.key;
        return ok(await bridge.call('SettingsGet', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'notification_show',
    {
      title: 'Show Builder notification',
      description:
        'Navigation (free, no confirmation; not a data mutation). Shows a short notification in GNOME Builder with ' +
        'title, optional body, icon_name, timeout_seconds (default 5, max 60) and urgent flag.',
      inputSchema: {
        title: z.string().min(1).max(200),
        body: z.string().max(2000).optional(),
        icon_name: z.string().min(1).max(100).optional(),
        timeout_seconds: z.number().int().min(1).max(60).optional(),
        urgent: z.boolean().optional(),
      },
      annotations: navAnnotations(),
    },
    async (args) => {
      try {
        const params: Record<string, unknown> = { title: args.title };
        if (args.body !== undefined) params.body = args.body;
        if (args.icon_name !== undefined) params.icon_name = args.icon_name;
        if (args.timeout_seconds !== undefined) params.timeout_seconds = args.timeout_seconds;
        if (args.urgent !== undefined) params.urgent = args.urgent;
        return ok(await bridge.call('Notify', params));
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}

async function prepareSettingsSet(args: any, ctx: MutationContext) {
  const request = { schema: args?.schema, key: args?.key, value: args?.value };
  const plan = await ctx.bridge.call<SettingsPlanResponse>('SettingsPlan', request);
  const projectRoot = await optionalProjectRoot(ctx);
  const preview = {
    tool: 'settings_set',
    project_root: projectRoot,
    schema: plan.schema,
    key: plan.key,
    type: plan.type,
    scope: plan.scope,
    description: plan.description,
    old_value: plan.old_value,
    new_value: plan.new_value,
    changed: plan.changed,
    note: 'Changes the whitelisted Builder preference; apply fails with conflict if the current value changed.',
  };
  const binding = {
    project_root: projectRoot,
    schema: plan.schema,
    key: plan.key,
    type: plan.type,
    old_value: plan.old_value,
    new_value: plan.new_value,
  };
  return {
    params: { schema: plan.schema, key: plan.key, value: plan.new_value },
    preview,
    binding,
    execute: async () =>
      ctx.bridge.call('SettingsSet', {
        schema: plan.schema,
        key: plan.key,
        value: plan.new_value,
        expected_old: plan.old_value,
      }),
  };
}

export const R11_MUTATIONS: MutationDefinition[] = [
  {
    name: 'settings_set',
    title: 'Change Builder setting',
    description:
      'Changes a whitelisted GNOME Builder preference; preview shows old → new value, type, scope and description.',
    schema: {
      schema: z.string().min(1),
      key: z.string().min(1),
      value: z.union([z.boolean(), z.string(), z.number()]),
    },
    prepare: prepareSettingsSet,
  },
];
