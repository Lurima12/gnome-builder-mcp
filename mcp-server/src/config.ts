import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from './log.js';

export type ConfirmMode = 'server' | 'client';

export interface Config {
  confirmMode: ConfirmMode;
  approvalTtlSeconds: number;
  configPath: string;
}

export function configDir(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(base, 'gnome-builder-mcp');
}

function parseConfirmMode(value: unknown): ConfirmMode | undefined {
  return value === 'server' || value === 'client' ? value : undefined;
}

export function loadConfig(): Config {
  const configPath = join(configDir(), 'config.json');
  let fileConfig: Record<string, unknown> = {};

  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fileConfig = parsed as Record<string, unknown>;
    } else {
      log(`config ${configPath} is not a JSON object; using defaults`);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      log(`cannot read config ${configPath} (${code ?? 'error'}); using safe defaults`);
    }
  }

  // Fail closed: anything unclear keeps server-enforced confirmation.
  let confirmMode: ConfirmMode = 'server';
  const fromFile = parseConfirmMode(fileConfig.confirm_mode);
  if (fileConfig.confirm_mode !== undefined && !fromFile) {
    log('invalid confirm_mode in config; using "server"');
  }
  if (fromFile) confirmMode = fromFile;

  const envMode = process.env.BUILDER_MCP_CONFIRM?.trim();
  if (envMode !== undefined && envMode !== '') {
    const parsed = parseConfirmMode(envMode);
    if (parsed) {
      confirmMode = parsed;
    } else {
      log('invalid BUILDER_MCP_CONFIRM; keeping file/default mode');
    }
  }

  const rawTtl = fileConfig.approval_ttl_seconds;
  const approvalTtlSeconds =
    typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 0
      ? Math.floor(rawTtl)
      : 120;

  return { confirmMode, approvalTtlSeconds, configPath };
}
