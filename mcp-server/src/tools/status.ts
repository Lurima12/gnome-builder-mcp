import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeClient } from '../bridge/client.js';
import type { Config } from '../config.js';

interface PingResult {
  pong: boolean;
  plugin_version: string;
  protocol: number;
}

export interface StatusDeps {
  bridge: BridgeClient;
  config: Config;
}

export function registerStatusTool(server: McpServer, deps: StatusDeps): void {
  const { bridge, config } = deps;

  server.registerTool(
    'builder_status',
    {
      title: 'Builder status',
      description:
        'Read-only (free, no confirmation). Reports the connection to the live GNOME Builder plugin, ' +
        'plugin/protocol versions, active approval mode, pending approvals and jobs.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const base = {
        approval_mode: config.confirmMode,
        approval_ttl_seconds: config.approvalTtlSeconds,
        pending_approvals: 0,
      };

      try {
        const pong = await bridge.call<PingResult>('Ping', {});
        const status = {
          connected: true,
          builder_plugin_version: pong.plugin_version,
          bridge_protocol: pong.protocol,
          ...base,
          project: null,
          jobs: { active: 0 },
        };
        return { content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }] };
      } catch (error) {
        const err =
          error instanceof BridgeCallError
            ? { code: error.code, message: error.message }
            : { code: 'internal', message: error instanceof Error ? error.message : String(error) };
        const status = { connected: false, ...base, error: err };
        return { content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }] };
      }
    }
  );
}
