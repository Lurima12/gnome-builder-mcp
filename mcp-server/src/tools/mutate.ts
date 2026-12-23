import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../bridge/client.js';
import type { ApprovalEngine, PendingApproval } from '../approval.js';
import type { Config } from '../config.js';
import { ToolCallError } from '../errors.js';
import { mutateAnnotations } from './annotations.js';
import { mapToolError, ok } from './result.js';

export interface MutationContext {
  bridge: BridgeLike;
  config: Config;
  approvals: ApprovalEngine;
}

export interface PreparedMutation {
  params: Record<string, unknown>;
  preview: unknown;
  binding: unknown;
  execute: () => Promise<unknown>;
}

export interface MutationDefinition {
  name: string;
  title: string;
  description: string;
  schema: Record<string, z.ZodType>;
  driftCode?: string;
  prepare(args: any, ctx: MutationContext): Promise<PreparedMutation>;
}

const APPLY_PASSTHROUGH_CODES = new Set([
  'stale_edit',
  'conflict',
  'not_connected',
  'timeout',
  'builder_busy',
  'internal',
  'approval_expired',
]);

export async function applyMutationRecord(
  def: MutationDefinition,
  record: PendingApproval,
  ctx: MutationContext
): Promise<unknown> {
  let prepared: PreparedMutation;
  try {
    prepared = await def.prepare(record.params, ctx);
  } catch (error) {
    if (error instanceof ToolCallError) {
      if (APPLY_PASSTHROUGH_CODES.has(error.code)) throw error;
      throw new ToolCallError(
        def.driftCode ?? 'conflict',
        `State changed since approval was created (${error.code}): ${error.message}`,
        { cause_code: error.code, cause_message: error.message }
      );
    }
    if (error instanceof BridgeCallError) {
      if (APPLY_PASSTHROUGH_CODES.has(error.code)) throw error;
      throw new ToolCallError(
        def.driftCode ?? 'conflict',
        `State changed since approval was created (${error.code}): ${error.message}`,
        { cause_code: error.code, cause_message: error.message }
      );
    }
    throw error;
  }

  if (!isDeepStrictEqual(prepared.binding, record.binding)) {
    const code = def.driftCode ?? 'conflict';
    throw new ToolCallError(
      code,
      code === 'stale_edit'
        ? 'Buffer changed since approval was created; nothing was applied.'
        : 'State changed since approval was created; nothing was applied.',
      { tool: def.name, approval_id: record.approval_id }
    );
  }

  return prepared.execute();
}

export function registerMutationTool(server: McpServer, def: MutationDefinition, ctx: MutationContext): void {
  const inputSchema = {
    ...def.schema,
    dry_run: z.boolean().optional(),
  } as any;

  server.registerTool(
    def.name,
    {
      title: def.title,
      description:
        `Mutating (requires confirmation; in server mode calls without dry_run return approval_required). ${def.description}`,
      inputSchema,
      annotations: mutateAnnotations(),
    },
    async (args: Record<string, unknown>) => {
      try {
        const { dry_run: dryRun, ...rest } = args;
        if (dryRun === true) {
          const prepared = await def.prepare(rest, ctx);
          return ok({ dry_run: true, tool: def.name, preview: prepared.preview });
        }
        if (ctx.config.confirmMode === 'client') {
          const prepared = await def.prepare(rest, ctx);
          const result = await prepared.execute();
          return ok({ applied: true, tool: def.name, result });
        }
        const prepared = await def.prepare(rest, ctx);
        const record = ctx.approvals.propose({
          tool: def.name,
          params: prepared.params,
          preview: prepared.preview,
          binding: prepared.binding,
        });
        return ok({
          approval_required: true,
          code: 'approval_required',
          message:
            'Confirmation required; nothing was executed. Call approval_apply with approval_id to execute exactly once, or approval_discard to drop it.',
          approval_id: record.approval_id,
          tool: def.name,
          preview: record.preview,
          expires_at: record.expires_at,
        });
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}
