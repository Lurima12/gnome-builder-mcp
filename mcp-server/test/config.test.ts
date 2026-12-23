import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function tempConfig(json: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-'));
  const cfgDir = join(dir, 'gnome-builder-mcp');
  mkdirSync(cfgDir);
  writeFileSync(join(cfgDir, 'config.json'), json);
  return dir;
}

test('defaults to server mode and 120 s TTL when nothing exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-'));
  withEnv({ XDG_CONFIG_HOME: dir, BUILDER_MCP_CONFIRM: undefined }, () => {
    const cfg = loadConfig();
    assert.equal(cfg.confirmMode, 'server');
    assert.equal(cfg.approvalTtlSeconds, 120);
  });
});

test('reads confirm_mode and TTL from config.json', () => {
  const dir = tempConfig(JSON.stringify({ confirm_mode: 'client', approval_ttl_seconds: 45.9 }));
  withEnv({ XDG_CONFIG_HOME: dir, BUILDER_MCP_CONFIRM: undefined }, () => {
    const cfg = loadConfig();
    assert.equal(cfg.confirmMode, 'client');
    assert.equal(cfg.approvalTtlSeconds, 45);
  });
});

test('env overrides file; invalid env falls back to file/default', () => {
  const dir = tempConfig(JSON.stringify({ confirm_mode: 'server' }));
  withEnv({ XDG_CONFIG_HOME: dir, BUILDER_MCP_CONFIRM: 'client' }, () => {
    assert.equal(loadConfig().confirmMode, 'client');
  });
  withEnv({ XDG_CONFIG_HOME: dir, BUILDER_MCP_CONFIRM: 'bogus' }, () => {
    assert.equal(loadConfig().confirmMode, 'server');
  });
});

test('invalid JSON and invalid values fail closed', () => {
  const dir = tempConfig('{not json');
  withEnv({ XDG_CONFIG_HOME: dir, BUILDER_MCP_CONFIRM: undefined }, () => {
    const cfg = loadConfig();
    assert.equal(cfg.confirmMode, 'server');
    assert.equal(cfg.approvalTtlSeconds, 120);
  });
  const dir2 = tempConfig(JSON.stringify({ confirm_mode: 'yolo', approval_ttl_seconds: -5 }));
  withEnv({ XDG_CONFIG_HOME: dir2, BUILDER_MCP_CONFIRM: undefined }, () => {
    const cfg = loadConfig();
    assert.equal(cfg.confirmMode, 'server');
    assert.equal(cfg.approvalTtlSeconds, 120);
  });
});
