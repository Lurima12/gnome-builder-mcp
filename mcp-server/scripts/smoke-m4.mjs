// Live M4 (R6) check against a running Builder with the M4 plugin loaded.
// Usage: node scripts/smoke-m4.mjs <project-root>
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const projectArg = process.argv[2];
if (!projectArg) {
  console.error('usage: node scripts/smoke-m4.mjs <project-root>');
  process.exit(2);
}
const root = realpathSync(projectArg);

function baseEnv() {
  return {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  };
}

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'ignore',
  env: baseEnv(),
});
const client = new Client({ name: 'smoke-m4', version: '0.0.1' });
await client.connect(transport);
const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content ?? [];
  const text = content[0]?.type === 'text' ? content[0].text : '';
  return { isError: res.isError === true, body: text ? JSON.parse(text) : null };
};
function expect(cond, message) {
  if (!cond) throw new Error(`ASSERT: ${message}`);
}
function expectOk(res, label) {
  if (res.isError) throw new Error(`${label} failed: ${JSON.stringify(res.body)}`);
  return res.body;
}
function expectErr(res, code, label) {
  if (!res.isError) throw new Error(`${label} should fail: ${JSON.stringify(res.body)}`);
  if (code && res.body?.code !== code) throw new Error(`${label} expected ${code}, got ${JSON.stringify(res.body)}`);
  return res.body;
}

const scratch1 = `r6-smoke-${randomBytes(4).toString('hex')}.txt`;
const scratch2 = `r6-drift-${randomBytes(4).toString('hex')}.txt`;
const scratch1Path = join(root, scratch1);
const scratch2Path = join(root, scratch2);
const summary = { root, checks: {} };
try {
  const status = expectOk(await call('builder_status'), 'status');
  expect(status.connected === true && realpathSync(status.project.root) === root, 'project mismatch');
  const listed = await client.listTools();
  expect(listed.tools.length === 67, `expected 67 tools, got ${listed.tools.length}`);
  summary.checks.status = { connected: true, mode: status.approval_mode, tools: listed.tools.length };

  // Open main.c for symbol/code-intel reads.
  expectOk(await call('file_open', { path: 'main.c' }), 'file_open main.c');

  const find = expectOk(await call('files_find', { query: 'mn', limit: 10 }), 'files_find');
  expect(find.matches.some((m) => m.path === 'main.c'), `files_find missing main.c: ${JSON.stringify(find)}`);
  expect(find.scanned > 0 && find.count === find.matches.length, 'files_find counts');
  summary.checks.files_find = { count: find.count, top: find.matches[0]?.path, scanned: find.scanned };

  const search = expectOk(
    await call('project_search', { query: 'hello', glob: '*.c', case_sensitive: true }),
    'project_search literal'
  );
  expect(search.file_count >= 1 && search.match_count >= 1, 'project_search literal matches');
  const mainFile = search.files.find((f) => f.path === 'main.c');
  expect(mainFile && mainFile.matches[0].line === 5 && mainFile.matches[0].column === 11, 'project_search location');
  const regexSearch = expectOk(
    await call('project_search', { query: 'h[ae]llo', regex: true, glob: '*.c' }),
    'project_search regex'
  );
  expect(regexSearch.match_count >= 1, 'project_search regex matches');
  const noMatch = expectOk(await call('project_search', { query: 'zzz-no-such-text-91' }), 'project_search none');
  expect(noMatch.match_count === 0 && noMatch.files.length === 0, 'project_search no matches');
  summary.checks.project_search = {
    files: search.files_scanned,
    matches: search.match_count,
    regex_matches: regexSearch.match_count,
  };

  const symbols = expectOk(await call('symbols_get', { path: 'main.c' }), 'symbols_get file');
  const mainSym = symbols.symbols.find((s) => s.name === 'main');
  expect(mainSym && mainSym.kind === 'function', `symbols_get main missing: ${JSON.stringify(symbols)}`);
  expect(mainSym.location?.line === 3, `main location: ${JSON.stringify(mainSym.location)}`);
  const projectSymbols = expectOk(await call('symbols_get', { scope: 'project' }), 'symbols_get project');
  expect(projectSymbols.open_buffers >= 1 && projectSymbols.symbol_count >= 1, 'project symbols');
  const filtered = expectOk(await call('symbols_get', { path: 'main.c', query: 'main' }), 'symbols_get filtered');
  expect(filtered.symbol_count === 1, 'symbols_get query filter');
  const nonOpen = await call('symbols_get', { path: 'chatty.c' });
  expectErr(nonOpen, 'not_found', 'symbols_get non-open');
  summary.checks.symbols = {
    resolver: symbols.resolver,
    count: symbols.symbol_count,
    project_count: projectSymbols.symbol_count,
  };

  const hover = expectOk(await call('lsp_hover', { path: 'main.c', line: 5, column: 4 }), 'lsp_hover printf');
  expect(hover.has_symbol && /printf/.test(hover.symbol?.name ?? ''), 'hover printf symbol');
  expect(hover.symbol.header_location?.path?.endsWith('/stdio.h'), `hover header ${JSON.stringify(hover.symbol)}`);
  const hoverMain = expectOk(await call('lsp_hover', { path: 'main.c', line: 3, column: 6 }), 'lsp_hover main');
  expect(hoverMain.has_symbol && hoverMain.symbol.name.startsWith('main'), 'hover main symbol');
  const definition = expectOk(
    await call('lsp_definition', { path: 'main.c', line: 3, column: 6 }),
    'lsp_definition main'
  );
  expect(definition.count === 1 && definition.locations[0].path === 'main.c', 'definition main location');
  summary.checks.hover_definition = {
    hover: hover.symbol.name,
    hover_header: hover.symbol.header_location?.path ?? null,
    definition: definition.locations[0],
  };

  const actionsErr = expectErr(await call('lsp_code_actions', { path: 'main.c' }), 'unsupported', 'code actions C');
  expect(/code action provider/i.test(actionsErr.message), `code action gap message: ${actionsErr.message}`);
  const applyActionErr = expectErr(
    await call('lsp_apply_action', { path: 'main.c', action_index: 0 }),
    'unsupported',
    'apply action C'
  );
  const escapeFind = await call('files_find', { query: 'x', path: '../' });
  expectErr(escapeFind, 'not_in_project', 'files_find escape');
  const escapeSearch = await call('project_search', { query: 'x', path: '../' });
  expectErr(escapeSearch, 'not_in_project', 'project_search escape');
  summary.checks.gaps = {
    lsp_code_actions: actionsErr.code,
    lsp_apply_action: applyActionErr.code,
    escape_paths: escapeFind.body.code,
  };

  // project_replace literal on scratch file: preview truthful, apply writes, replay fails.
  writeFileSync(scratch1Path, 'alpha beta alpha\nsecond alpha line\n');
  const dry = expectOk(
    await call('project_replace', { query: 'alpha', replacement: 'omega', glob: scratch1, dry_run: true }),
    'replace dry'
  );
  expect(dry.preview.replacement_count === 3, 'replace dry count');
  expect(readFileSync(scratch1Path, 'utf8') === 'alpha beta alpha\nsecond alpha line\n', 'dry_run changed file');
  const prop = expectOk(await call('project_replace', { query: 'alpha', replacement: 'omega', glob: scratch1 }), 'replace prop');
  expect(prop.approval_required === true, 'replace requires approval');
  expect(prop.preview.files[0].diff.includes('-alpha beta alpha'), 'replace preview old');
  expect(prop.preview.files[0].diff.includes('+omega beta omega'), 'replace preview new');
  expect(readFileSync(scratch1Path, 'utf8') === 'alpha beta alpha\nsecond alpha line\n', 'proposal changed file');
  const applied = expectOk(await call('approval_apply', { approval_id: prop.approval_id }), 'replace apply');
  expect(applied.applied === true && applied.result.replacement_count === 3, 'replace apply result');
  expect(
    readFileSync(scratch1Path, 'utf8') === 'omega beta omega\nsecond omega line\n',
    `replace applied content: ${JSON.stringify(readFileSync(scratch1Path, 'utf8'))}`
  );
  const replay = await call('approval_apply', { approval_id: prop.approval_id });
  expectErr(replay, 'not_found', 'replace replay');
  summary.checks.project_replace = {
    replacements: applied.result.replacement_count,
    files: applied.result.files.length,
    replay: replay.body.code,
  };

  // Regex replace with capture group.
  writeFileSync(scratch1Path, 'item1 item2 item3\n');
  const regexProp = expectOk(
    await call('project_replace', { query: 'item(\\d)', replacement: 'thing$1', regex: true, glob: scratch1 }),
    'replace regex prop'
  );
  expect(regexProp.preview.files[0].diff.includes('+thing1 thing2 thing3'), 'regex replace preview');
  expectOk(await call('approval_apply', { approval_id: regexProp.approval_id }), 'replace regex apply');
  expect(readFileSync(scratch1Path, 'utf8') === 'thing1 thing2 thing3\n', 'regex replace content');
  summary.checks.project_replace_regex = { ok: true };

  // Drift: file changes between proposal and apply -> conflict, no overwrite.
  writeFileSync(scratch2Path, 'alpha alpha\n');
  const driftProp = expectOk(
    await call('project_replace', { query: 'alpha', replacement: 'gamma', glob: scratch2 }),
    'replace drift prop'
  );
  writeFileSync(scratch2Path, 'alpha alpha\nexternal change\n');
  const driftApply = await call('approval_apply', { approval_id: driftProp.approval_id });
  expectErr(driftApply, 'conflict', 'replace drift apply');
  expect(readFileSync(scratch2Path, 'utf8') === 'alpha alpha\nexternal change\n', 'drift overwrote file');
  summary.checks.project_replace_drift = { code: driftApply.body.code };

  // No matches -> not_found; max_replacements guard.
  const none = await call('project_replace', { query: 'zzz-no-such-text-91', replacement: 'x' });
  expectErr(none, 'not_found', 'replace none');
  writeFileSync(scratch1Path, 'alpha alpha alpha\n');
  const tooMany = await call('project_replace', {
    query: 'alpha',
    replacement: 'x',
    glob: scratch1,
    max_replacements: 2,
  });
  expectErr(tooMany, 'invalid_params', 'replace max');

  // Rename provider gap: clang-rename is absent in this Flatpak; proposal fails
  // cleanly as unsupported and leaves files untouched.
  const mainBefore = readFileSync(join(root, 'main.c'), 'utf8');
  const renameProp = await call('lsp_rename', {
    path: 'main.c',
    line: 3,
    column: 6,
    new_name: 'entry',
  });
  const renameErr = expectErr(renameProp, 'unsupported', 'rename missing provider');
  expect(/clang-rename/i.test(renameErr.message), `rename gap message: ${renameErr.message}`);
  expect(readFileSync(join(root, 'main.c'), 'utf8') === mainBefore, 'rename changed main.c');
  summary.checks.gaps.lsp_rename = renameErr.code;

  const finalStatus = expectOk(await call('builder_status'), 'final status');
  expect(finalStatus.pending_approvals === 0, `pending approvals left: ${finalStatus.pending_approvals}`);
  summary.checks.final = { pending: finalStatus.pending_approvals };
  summary.checks.main = 'pass';
} finally {
  await client.close().catch(() => undefined);
  for (const p of [scratch1Path, scratch2Path]) {
    try {
      if (existsSync(p)) rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  }
}

console.log(JSON.stringify(summary, null, 2));
