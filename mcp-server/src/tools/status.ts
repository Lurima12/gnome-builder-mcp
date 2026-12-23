import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BridgeCallError, type BridgeLike } from '../bridge/client.js';
import type { ApprovalEngine } from '../approval.js';
import type { Config } from '../config.js';
import type { Launcher } from '../launcher.js';
import { navAnnotations, readAnnotations } from './annotations.js';
import { mapToolError, ok, toolError } from './result.js';

export const BRIDGE_PROTOCOL = 1;

interface PluginStatus {
  plugin_version: string;
  protocol: number;
  project: { name: string | null; root: string | null } | null;
  workspace_id: string | null;
  pages_open: number;
  jobs: { active: number };
}

interface PingResult {
  pong: boolean;
  plugin_version: string;
  protocol: number;
}

interface OpenProjectResult {
  opened: boolean;
  already_open: boolean;
  name: string;
  root: string;
}

export interface StatusDeps {
  bridge: BridgeLike;
  config: Config;
  launcher?: Launcher;
  sleep?: (ms: number) => Promise<void>;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
  approvals?: ApprovalEngine;
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

async function openProject(
  bridge: BridgeLike,
  deps: StatusDeps,
  inputPath: string
): Promise<ReturnType<typeof ok>> {
  const abs = resolve(inputPath);
  let stats;
  try {
    stats = statSync(abs);
  } catch {
    return toolError('not_found', `Path does not exist: ${inputPath}`);
  }
  if (!stats.isDirectory()) {
    return toolError('not_found', `Path is not a directory: ${inputPath}`);
  }

  try {
    const result = await bridge.call<OpenProjectResult>('OpenProject', { path: abs }, { timeoutMs: 15000 });
    if (!result.already_open) deps.approvals?.clear();
    return ok(result);
  } catch (error) {
    if (!(error instanceof BridgeCallError) || error.code !== 'not_connected') throw error;
  }

  const launcher = deps.launcher;
  if (!launcher) {
    return toolError('not_connected', 'No Builder launcher is configured to start org.gnome.Builder.');
  }

  launcher.launchProject(abs);

  const timeoutMs = deps.startupTimeoutMs ?? 20000;
  const pollMs = deps.pollIntervalMs ?? 500;
  const sleep = deps.sleep ?? realSleep;
  let reachable = false;
  let lastCode: string | undefined;

  for (let waited = 0; waited < timeoutMs; waited += pollMs) {
    await sleep(Math.min(pollMs, timeoutMs - waited));
    try {
      const pong = await bridge.call<PingResult>('Ping', {});
      if (pong?.pong) {
        reachable = true;
        break;
      }
    } catch (error) {
      if (error instanceof BridgeCallError && (error.code === 'not_connected' || error.code === 'timeout')) {
        lastCode = error.code;
        continue;
      }
      throw error;
    }
  }

  if (!reachable) {
    return toolError(
      'not_connected',
      `GNOME Builder did not become reachable within ${timeoutMs} ms after starting Flatpak org.gnome.Builder. Check that the app and builder-mcp plugin are installed.`,
      { path: abs, timeout_ms: timeoutMs, last_error: lastCode ?? null }
    );
  }

  const result = await bridge.call<OpenProjectResult>('OpenProject', { path: abs }, { timeoutMs: 15000 });
  if (!result.already_open) deps.approvals?.clear();
  return ok({ ...result, started_builder: true });
}

export function registerStatusTools(server: McpServer, deps: StatusDeps): void {
  const { bridge, config } = deps;

  server.registerTool(
    'builder_status',
    {
      title: 'Builder status',
      description:
        'Read-only (free, no confirmation). Reports the connection to the live GNOME Builder plugin, ' +
        'plugin/bridge protocol versions, active project, approval mode, pending approvals and job count.',
      inputSchema: {},
      annotations: readAnnotations(),
    },
    async () => {
      const base = {
        approval_mode: config.confirmMode,
        approval_ttl_seconds: config.approvalTtlSeconds,
        pending_approvals: deps.approvals?.pendingCount() ?? 0,
      };
      try {
        const status = await bridge.call<PluginStatus>('Status', {});
        return ok({
          connected: true,
          builder_plugin_version: status.plugin_version,
          bridge_protocol: status.protocol,
          protocol_compatible: status.protocol === BRIDGE_PROTOCOL,
          ...base,
          project: status.project,
          workspace_id: status.workspace_id,
          pages_open: status.pages_open,
          jobs: status.jobs,
        });
      } catch (error) {
        const mapped = mapToolError(error);
        const err = JSON.parse(mapped.content[0]!.text) as { code: string; message: string };
        return ok({ connected: false, ...base, error: err });
      }
    }
  );

  server.registerTool(
    'builder_open_project',
    {
      title: 'Open project in Builder',
      description:
        'Navigation (free, no confirmation; not a data mutation). Opens a project directory in the running ' +
        'GNOME Builder, starting Builder via Flatpak if it is not running. path may be absolute or relative ' +
        'to the server working directory.',
      inputSchema: {
        path: z.string().min(1),
      },
      annotations: navAnnotations(),
    },
    async (args) => {
      try {
        return await openProject(bridge, deps, args.path);
      } catch (error) {
        return mapToolError(error);
      }
    }
  );
}
