#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BridgeClient } from './bridge/client.js';
import { loadConfig } from './config.js';
import { log } from './log.js';
import { registerStatusTool } from './tools/status.js';

export const VERSION = '0.0.1';

async function main(): Promise<void> {
  const config = loadConfig();
  const bridge = new BridgeClient();
  const server = new McpServer({ name: 'gnome-builder-mcp', version: VERSION });

  registerStatusTool(server, { bridge, config });

  const transport = new StdioServerTransport();
  transport.onclose = () => {
    bridge.close();
  };

  await server.connect(transport);
  log(`gnome-builder-mcp ${VERSION} ready (stdio, confirm_mode=${config.confirmMode})`);
}

main().catch((error: unknown) => {
  log(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
