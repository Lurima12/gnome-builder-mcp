import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureBundledPlugin } from '../src/bundled-plugin.js';

function makeSource(plugin: string, js: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbmcp-bundled-src-'));
  writeFileSync(join(dir, 'builder-mcp.plugin'), plugin);
  writeFileSync(join(dir, 'builder-mcp.js'), js);
  return dir;
}

test('bundled plugin installs, is idempotent, and updates changed files', () => {
  const source = makeSource('PLUGIN-1', 'JS-1');
  const target = join(mkdtempSync(join(tmpdir(), 'gbmcp-bundled-dst-')), 'builder-mcp');
  try {
    const first = ensureBundledPlugin({ sourceDir: source, targetDir: target });
    assert.equal(first.installed, true);
    assert.equal(first.updated, false);
    assert.equal(readFileSync(join(target, 'builder-mcp.js'), 'utf8'), 'JS-1');

    const second = ensureBundledPlugin({ sourceDir: source, targetDir: target });
    assert.equal(second.installed, false);
    assert.equal(second.updated, false);
    assert.equal(second.reason, 'up to date');

    writeFileSync(join(source, 'builder-mcp.js'), 'JS-2');
    const third = ensureBundledPlugin({ sourceDir: source, targetDir: target });
    assert.equal(third.installed, false);
    assert.equal(third.updated, true);
    assert.equal(readFileSync(join(target, 'builder-mcp.js'), 'utf8'), 'JS-2');
  } finally {
    rmSync(source, { recursive: true, force: true });
    rmSync(join(target, '..'), { recursive: true, force: true });
  }
});

test('bundled plugin never overwrites a symlink and skips incomplete bundles', () => {
  const source = makeSource('PLUGIN-1', 'JS-1');
  const root = mkdtempSync(join(tmpdir(), 'gbmcp-bundled-link-'));
  const realTarget = join(root, 'real');
  const linkTarget = join(root, 'link');
  mkdirSync(realTarget);
  writeFileSync(join(realTarget, 'builder-mcp.js'), 'REAL');
  symlinkSync(realTarget, linkTarget);
  try {
    const linked = ensureBundledPlugin({ sourceDir: source, targetDir: linkTarget });
    assert.equal(linked.installed, false);
    assert.equal(linked.updated, false);
    assert.match(linked.reason, /symlink/);
    assert.equal(readFileSync(join(realTarget, 'builder-mcp.js'), 'utf8'), 'REAL');

    const incomplete = ensureBundledPlugin({ sourceDir: join(root, 'missing'), targetDir: join(root, 'dst') });
    assert.equal(incomplete.installed, false);
    assert.match(incomplete.reason, /no bundled plugin/);
  } finally {
    rmSync(source, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
