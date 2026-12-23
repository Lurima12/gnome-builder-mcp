import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ToolCallError } from '../errors.js';
import { applyMutationRecord, type MutationContext, type MutationDefinition } from './mutate.js';
import { mapToolError, ok } from './result.js';
import { readAnnotations } from './annotations.js';

export function registerApprovalTools(
  server: McpServer,
  ctx: MutationContext,
  defs: ReadonlyMap<string, MutationDefinition>
): void {
  server.registerTool(
    'approval_apply',
    {
      title: 'Apply pending approval',
      description:
        'Approval action: executes one pending approval exactly once after re-checking expiry and state binding. ' +
        'Replay, unknown or expired ids fail; state drift returns conflict (or stale_edit) and executes nothing.',
      inputSchema: {
        approval_id: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const record = ctx.approvals.take(args.approval_id);
        const def = defs.get(record.tool);
        if (!def) {
          throw new ToolCallError('not_found', `No mutation handler for approved tool: ${record.tool}`);
        }
        const result = await applyMutationRecord(def, record, ctx);
        return ok({
          applied: true,
          approval_id: record.approval_id,
          tool: record.tool,
          result,
        });
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'approval_discard',
    {
      title: 'Discard pending approval',
      description: 'Approval action: discards a pending approval without executing anything.',
      inputSchema: {
        approval_id: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        const record = ctx.approvals.discard(args.approval_id);
        return ok({
          discarded: true,
          approval_id: record.approval_id,
          tool: record.tool,
          executed: false,
        });
      } catch (error) {
        return mapToolError(error);
      }
    }
  );

  server.registerTool(
    'approval_list',
    {
      title: 'List pending approvals',
      description:
        'Read-only (free, no confirmation). Lists pending approvals with approval_id, tool, expiry and preview.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      const approvals = ctx.approvals.list();
      return ok({ count: approvals.length, approvals });
    }
  );
}
