import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BridgeLike } from '../bridge/client.js';
import type { Config } from '../config.js';
import type { Launcher } from '../launcher.js';
import { registerBufferTools } from './buffers.js';
import { registerDiagnosticsTools } from './diagnostics.js';
import { registerProjectTools } from './project.js';
import { registerStatusTools } from './status.js';

export interface ToolDeps {
  bridge: BridgeLike;
  config: Config;
  launcher?: Launcher;
  sleep?: (ms: number) => Promise<void>;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function registerAllTools(server: McpServer, deps: ToolDeps): void {
  registerStatusTools(server, deps);
  registerProjectTools(server, deps);
  registerBufferTools(server, deps);
  registerDiagnosticsTools(server, deps);
}
