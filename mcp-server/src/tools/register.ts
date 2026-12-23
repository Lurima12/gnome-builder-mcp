import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import type { Config } from '../config.js';
import { ApprovalEngine } from '../approval.js';
import type { Launcher } from '../launcher.js';
import { registerApprovalTools } from './approval.js';
import { registerBufferTools } from './buffers.js';
import { registerDiagnosticsTools } from './diagnostics.js';
import { registerMutationTool, type MutationContext, type MutationDefinition } from './mutate.js';
import { registerProjectTools } from './project.js';
import { R4_MUTATIONS } from './r4.js';
import { registerStatusTools } from './status.js';

export interface ToolDeps {
  bridge: BridgeLike;
  config: Config;
  launcher?: Launcher;
  sleep?: (ms: number) => Promise<void>;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  approvals?: ApprovalEngine;
  now?: () => number;
}

export function registerAllTools(server: McpServer, deps: ToolDeps): void {
  const approvals = deps.approvals ?? new ApprovalEngine(deps.config.approvalTtlSeconds * 1000, deps.now);
  const ctx: MutationContext = { bridge: deps.bridge, config: deps.config, approvals };
  const definitions = new Map<string, MutationDefinition>();
  for (const def of R4_MUTATIONS) definitions.set(def.name, def);

  registerStatusTools(server, { ...deps, approvals });
  registerProjectTools(server, deps);
  registerBufferTools(server, deps);
  registerDiagnosticsTools(server, deps);
  for (const def of definitions.values()) registerMutationTool(server, def, ctx);
  registerApprovalTools(server, ctx, definitions);
}
