import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from './log.js';

export const PLUGIN_FILES = ['builder-mcp.plugin', 'builder-mcp.js'] as const;

export interface EnsureBundledPluginOptions {
  sourceDir: string;
  targetDir?: string;
}

export interface EnsureBundledPluginResult {
  installed: boolean;
  updated: boolean;
  targetDir: string;
  reason: string;
}

export function defaultPluginTargetDir(): string {
  const override = process.env.BUILDER_MCP_PLUGIN_DIR?.trim();
  if (override) return override;
  return join(homedir(), '.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp');
}

// Used by the .mcpb bundle (and optional env) to copy its bundled plug-in into
// Builder's user plug-in directory. Idempotent; never overwrites a symlink.
export function ensureBundledPlugin(options: EnsureBundledPluginOptions): EnsureBundledPluginResult {
  const targetDir = options.targetDir ?? defaultPluginTargetDir();
  const sourceDir = options.sourceDir;
  if (!sourceDir || !existsSync(sourceDir)) {
    return { installed: false, updated: false, targetDir, reason: 'no bundled plugin directory' };
  }
  const sources = PLUGIN_FILES.map((name) => ({ name, path: join(sourceDir, name) }));
  for (const file of sources) {
    if (!existsSync(file.path)) {
      return { installed: false, updated: false, targetDir, reason: `missing bundled file: ${file.name}` };
    }
  }
  let targetExists = false;
  try {
    const stat = lstatSync(targetDir);
    targetExists = true;
    if (stat.isSymbolicLink()) {
      return { installed: false, updated: false, targetDir, reason: 'target is a symlink; left untouched' };
    }
  } catch {
    targetExists = false;
  }
  let needsWrite = !targetExists;
  if (targetExists) {
    for (const file of sources) {
      const dest = join(targetDir, file.name);
      try {
        if (!readFileSync(dest).equals(readFileSync(file.path))) {
          needsWrite = true;
          break;
        }
      } catch {
        needsWrite = true;
        break;
      }
    }
  }
  if (!needsWrite) {
    return { installed: false, updated: false, targetDir, reason: 'up to date' };
  }
  mkdirSync(targetDir, { recursive: true });
  for (const file of sources) {
    const dest = join(targetDir, file.name);
    copyFileSync(file.path, dest);
    chmodSync(dest, 0o644);
  }
  return {
    installed: !targetExists,
    updated: targetExists,
    targetDir,
    reason: targetExists ? 'plugin updated from bundle' : 'plugin installed from bundle',
  };
}

export function installBundledPluginFromEnv(): void {
  const sourceDir = process.env.BUILDER_MCP_BUNDLED_PLUGIN_DIR?.trim();
  if (!sourceDir) return;
  try {
    const result = ensureBundledPlugin({ sourceDir });
    if (result.installed || result.updated) {
      log(`Builder plugin ${result.reason} at ${result.targetDir}; restart GNOME Builder to load it.`);
    } else if (result.reason !== 'up to date') {
      log(`Bundled Builder plugin not installed: ${result.reason}`);
    }
  } catch (error) {
    log(`Bundled Builder plugin installation failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
