import type { BridgeLike } from '../bridge/client.js';
import { ToolCallError } from '../errors.js';

interface PluginStatus {
  project: { name: string | null; root: string | null } | null;
}

export interface ProjectContext {
  bridge: BridgeLike;
}

export async function requireProjectRoot(ctx: ProjectContext): Promise<string> {
  const status = await ctx.bridge.call<PluginStatus>('Status', {});
  const root = status?.project?.root ?? null;
  if (!root) {
    throw new ToolCallError('not_found', 'No project is open in Builder. Use builder_open_project to open one.');
  }
  return root;
}
