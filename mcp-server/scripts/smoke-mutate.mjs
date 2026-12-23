// Live C1-C7 / R4 check against a running Builder with the M2 plugin loaded.
// Usage: node scripts/smoke-mutate.mjs <project-root>
// The project must already be open in Builder. Creates run-suffixed scratch
// files inside that project root and removes them at the end.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync as fsRealpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const projectArg = process.argv[2];
if (!projectArg) {
  console.error('usage: node scripts/smoke-mutate.mjs <project-root>');
  process.exit(2);
}
const root = fsRealpathSync(projectArg);
const suffix = `m2live-${Date.now()}`;
const files = {
  edit: `${suffix}-edit.txt`,
  reload: `${suffix}-reload.txt`,
  fmt: `${suffix}-fmt.c`,
  move: `${suffix}-move.txt`,
  del: `${suffix}-del.txt`,
  opendel: `${suffix}-opendel.txt`,
  sa1: `${suffix}-sa1.txt`,
  sa2: `${suffix}-sa2.txt`,
  close: `${suffix}-close.txt`,
  created: `${suffix}-created.txt`,
  discard: `${suffix}-discard.txt`,
  client: `${suffix}-client.txt`,
};
const createdOnDisk = Object.values(files);
writeFileSync(join(root, files.edit), 'alpha\nbeta\ngamma\n');
writeFileSync(join(root, files.reload), 'disk line\n');
writeFileSync(join(root, files.fmt), 'int main(){return 0;}\n');
writeFileSync(join(root, files.move), 'move me\n');
writeFileSync(join(root, files.del), 'delete me\n');
writeFileSync(join(root, files.opendel), 'open delete\n');
writeFileSync(join(root, files.sa1), 'sa one\n');
writeFileSync(join(root, files.sa2), 'sa two\n');
writeFileSync(join(root, files.close), 'close disk\n');
writeFileSync(join(root, files.client), 'client old\n');

function baseEnv() {
  return {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  };
}

async function connect(extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [entry],
    stderr: 'ignore',
    env: { ...baseEnv(), ...extraEnv },
  });
  const client = new Client({ name: 'smoke-mutate', version: '0.0.1' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content ?? [];
    const text = content[0]?.type === 'text' ? content[0].text : '';
    return { isError: res.isError === true, body: text ? JSON.parse(text) : null };
  };
  return { client, call };
}

function expect(cond, message) {
  if (!cond) throw new Error(`ASSERT: ${message}`);
}
function expectOk(res, label) {
  if (res.isError) throw new Error(`${label} failed: ${JSON.stringify(res.body)}`);
  return res.body;
}
function expectErr(res, code, label) {
  if (!res.isError) throw new Error(`${label} should fail but got ${JSON.stringify(res.body)}`);
  if (code && res.body?.code !== code) {
    throw new Error(`${label} expected ${code}, got ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

async function proposeAndApply(call, tool, args) {
  const proposal = expectOk(await call(tool, args), `${tool} proposal`);
  expect(proposal.approval_required === true, `${tool} should return approval_required`);
  expect(typeof proposal.approval_id === 'string', `${tool} missing approval_id`);
  const applied = expectOk(await call('approval_apply', { approval_id: proposal.approval_id }), `${tool} apply`);
  expect(applied.applied === true && applied.tool === tool, `${tool} apply payload`);
  return { proposal, applied, result: applied.result };
}

const summary = { root, checks: {} };

// Wait for project open (Builder started with --project).
let main = await connect();
let call = main.call;
try {
  const status = expectOk(await call('builder_status'), 'status');
  expect(status.connected === true, 'Builder not connected');
  expect(fsRealpathSync(status.project.root) === root, `project root mismatch: ${status.project.root} vs ${root}`);
  expect(status.approval_mode === 'server', 'default mode should be server');
  summary.checks.status = { connected: true, mode: status.approval_mode };

  const listed = await main.client.listTools();
  const names = listed.tools.map((t) => t.name).sort();
  expect(names.length === 24, `expected 24 tools, got ${names.length}`);
  summary.checks.tools = names.length;

  // Open edit file.
  const openedEdit = expectOk(await call('file_open', { path: files.edit }), 'open edit');
  expect(openedEdit.opened === true, 'file_open edit');
  const editRead = expectOk(await call('buffer_read', { path: files.edit }), 'read edit');

  // C1 + C7: multi-edit in one undo step, apply once, never saves implicitly.
  const multiProposal = expectOk(
    await call('buffer_apply_edits', {
      path: files.edit,
      edits: [
        { start: { line: 1, column: 1 }, end: { line: 1, column: 6 }, expected_text: 'alpha', new_text: 'ALPHA' },
        { start: { line: 3, column: 1 }, end: { line: 3, column: 6 }, expected_text: 'gamma', new_text: 'GAMMA' },
      ],
    }),
    'multi-edit proposal'
  );
  expect(multiProposal.approval_required === true, 'C1 approval_required');
  expect(multiProposal.preview.unified_diff.includes('-alpha'), 'C3 diff has -alpha');
  expect(multiProposal.preview.unified_diff.includes('+ALPHA'), 'C3 diff has +ALPHA');
  expect(multiProposal.preview.unified_diff.includes('-gamma'), 'C3 diff has -gamma');
  expect(multiProposal.preview.unified_diff.includes('+GAMMA'), 'C3 diff has +GAMMA');
  expect(readFileSync(join(root, files.edit), 'utf8') === 'alpha\nbeta\ngamma\n', 'C1 disk unchanged after proposal');
  const afterProposalRead = expectOk(await call('buffer_read', { path: files.edit }), 'read after proposal');
  expect(afterProposalRead.text === 'alpha\nbeta\ngamma\n', 'C1 buffer unchanged after proposal');
  const list1 = expectOk(await call('approval_list'), 'approval_list');
  expect(list1.count === 1 && list1.approvals[0].approval_id === multiProposal.approval_id, 'approval_list pending');
  const statusPending = expectOk(await call('builder_status'), 'status pending');
  expect(statusPending.pending_approvals === 1, 'status pending count');

  const multiApplied = expectOk(
    await call('approval_apply', { approval_id: multiProposal.approval_id }),
    'multi-edit apply'
  );
  expect(multiApplied.applied === true && multiApplied.result.edits_applied === 2, 'multi-edit applied');
  const afterEditRead = expectOk(await call('buffer_read', { path: files.edit }), 'read after edit');
  expect(afterEditRead.text === 'ALPHA\nbeta\nGAMMA\n', `buffer text after edits: ${afterEditRead.text}`);
  expect(afterEditRead.dirty === true, 'buffer dirty after edit');
  expect(readFileSync(join(root, files.edit), 'utf8') === 'alpha\nbeta\ngamma\n', 'editing did not save');
  summary.checks.edit = {
    preview_lines_added: multiProposal.preview.lines_added,
    preview_lines_removed: multiProposal.preview.lines_removed,
    buffer: afterEditRead.text,
    disk_unchanged: true,
  };

  // C2 replay.
  const replay = expectErr(
    await call('approval_apply', { approval_id: multiProposal.approval_id }),
    'not_found',
    'replay'
  );
  summary.checks.replay = replay.code;

  // C7: one undo resolves the whole multi-edit; redo restores it.
  const undoProposal = expectOk(await call('buffer_undo', { path: files.edit }), 'undo proposal');
  expect(undoProposal.approval_required === true && undoProposal.preview.action === 'undo', 'undo preview');
  expectOk(await call('approval_apply', { approval_id: undoProposal.approval_id }), 'undo apply');
  const afterUndo = expectOk(await call('buffer_read', { path: files.edit }), 'read after undo');
  expect(afterUndo.text === 'alpha\nbeta\ngamma\n', `undo should restore original: ${afterUndo.text}`);
  const redoProposal = expectOk(await call('buffer_redo', { path: files.edit }), 'redo proposal');
  expectOk(await call('approval_apply', { approval_id: redoProposal.approval_id }), 'redo apply');
  const afterRedo = expectOk(await call('buffer_read', { path: files.edit }), 'read after redo');
  expect(afterRedo.text === 'ALPHA\nbeta\nGAMMA\n', `redo should restore edits: ${afterRedo.text}`);
  summary.checks.undo_redo = { undo_restored: afterUndo.text, redo_restored: afterRedo.text };

  // C4 live drift: apply edit B while edit A is pending; A must fail stale_edit, no write.
  const propA = expectOk(
    await call('buffer_apply_edits', {
      path: files.edit,
      edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 6 }, expected_text: 'ALPHA', new_text: 'ONE' }],
    }),
    'drift proposal A'
  );
  const propB = expectOk(
    await call('buffer_apply_edits', {
      path: files.edit,
      edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 6 }, expected_text: 'ALPHA', new_text: 'TWO' }],
    }),
    'drift proposal B'
  );
  expectOk(await call('approval_apply', { approval_id: propB.approval_id }), 'drift apply B');
  const driftRes = expectErr(await call('approval_apply', { approval_id: propA.approval_id }), 'stale_edit', 'drift apply A');
  const afterDrift = expectOk(await call('buffer_read', { path: files.edit }), 'read after drift');
  expect(afterDrift.text === 'TWO\nbeta\nGAMMA\n', `drift left wrong text: ${afterDrift.text}`);
  summary.checks.stale_edit = driftRes.code;

  // C4 failed multi-edit leaves buffer unchanged.
  const badMulti = await call('buffer_apply_edits', {
    path: files.edit,
    edits: [
      { start: { line: 1, column: 1 }, end: { line: 1, column: 4 }, expected_text: 'TWO', new_text: 'AAA' },
      { start: { line: 1, column: 1 }, end: { line: 1, column: 2 }, expected_text: 'T', new_text: 'BBB' },
    ],
  });
  const badMultiBody = expectErr(badMulti, 'invalid_range', 'failed multi-edit');
  const afterBadMulti = expectOk(await call('buffer_read', { path: files.edit }), 'read after bad multi');
  expect(afterBadMulti.text === 'TWO\nbeta\nGAMMA\n', `failed multi-edit changed buffer: ${afterBadMulti.text}`);
  summary.checks.failed_multi_edit = badMultiBody.code;

  // buffer_save: save the dirty edit buffer, disk matches, dirty false.
  const saveProp = expectOk(await call('buffer_save', { path: files.edit }), 'save proposal');
  expect(saveProp.preview.path === files.edit && saveProp.preview.dirty === true, 'save preview');
  const saveRes = expectOk(await call('approval_apply', { approval_id: saveProp.approval_id }), 'save apply');
  expect(saveRes.result.saved === true, 'save result');
  expect(readFileSync(join(root, files.edit), 'utf8') === 'TWO\nbeta\nGAMMA\n', 'save wrote disk');
  const afterSave = expectOk(await call('buffer_read', { path: files.edit }), 'read after save');
  expect(afterSave.dirty === false, 'buffer clean after save');
  summary.checks.save = { disk: readFileSync(join(root, files.edit), 'utf8'), dirty: afterSave.dirty };

  // buffer_reload: edit unsaved, preview diff names discarded changes, apply reloads disk.
  expectOk(await call('file_open', { path: files.reload }), 'open reload');
  const reloadEdit = await proposeAndApply(call, 'buffer_apply_edits', {
    path: files.reload,
    edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 10 }, expected_text: 'disk line', new_text: 'buffer change' }],
  });
  expect(reloadEdit.result.edits_applied === 1, 'reload pre-edit');
  const reloadProp = expectOk(await call('buffer_reload', { path: files.reload }), 'reload proposal');
  expect(
    reloadProp.preview.will_discard === true &&
      reloadProp.preview.unified_diff.includes('-buffer change') &&
      reloadProp.preview.unified_diff.includes('+disk line'),
    'reload preview diff'
  );
  expectOk(await call('approval_apply', { approval_id: reloadProp.approval_id }), 'reload apply');
  const afterReload = expectOk(await call('buffer_read', { path: files.reload }), 'read after reload');
  expect(afterReload.text === 'disk line\n' && afterReload.dirty === false, 'reload restored disk');
  summary.checks.reload = { preview_will_discard: true, text: afterReload.text };

  // buffer_save_all: two dirty buffers.
  expectOk(await call('file_open', { path: files.sa1 }), 'open sa1');
  expectOk(await call('file_open', { path: files.sa2 }), 'open sa2');
  await proposeAndApply(call, 'buffer_apply_edits', {
    path: files.sa1,
    edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 7 }, expected_text: 'sa one', new_text: 'SA ONE' }],
  });
  await proposeAndApply(call, 'buffer_apply_edits', {
    path: files.sa2,
    edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 7 }, expected_text: 'sa two', new_text: 'SA TWO' }],
  });
  const saveAllProp = expectOk(await call('buffer_save_all', {}), 'save_all proposal');
  expect(saveAllProp.preview.count >= 2, `save_all count ${saveAllProp.preview.count}`);
  const saveAllPaths = saveAllProp.preview.buffers.map((b) => b.path);
  expect(saveAllPaths.includes(files.sa1) && saveAllPaths.includes(files.sa2), 'save_all preview paths');
  const saveAllRes = expectOk(await call('approval_apply', { approval_id: saveAllProp.approval_id }), 'save_all apply');
  expect(saveAllRes.result.saved === true, 'save_all result');
  expect(readFileSync(join(root, files.sa1), 'utf8') === 'SA ONE\n', 'sa1 saved');
  expect(readFileSync(join(root, files.sa2), 'utf8') === 'SA TWO\n', 'sa2 saved');
  summary.checks.save_all = { count: saveAllProp.preview.count, paths: saveAllPaths };

  // buffer_format: C formatter if available.
  expectOk(await call('file_open', { path: files.fmt }), 'open fmt');
  const fmtProp = expectOk(await call('buffer_format', { path: files.fmt }), 'format proposal');
  expect(fmtProp.preview.scope === 'buffer' && fmtProp.preview.formatter_available === true, 'format preview');
  let fmtApply;
  try {
    fmtApply = expectOk(await call('approval_apply', { approval_id: fmtProp.approval_id }), 'format apply');
    summary.checks.format = {
      formatted: fmtApply.result.formatted,
      text: expectOk(await call('buffer_read', { path: files.fmt }), 'read fmt').text,
      options: fmtProp.preview.format_options,
    };
  } catch (e) {
    summary.checks.format = { error: String(e.message ?? e) };
    throw e;
  }

  // buffer_close: dirty buffer previews discarded changes; apply closes page/buffer, disk unchanged.
  expectOk(await call('file_open', { path: files.close }), 'open close');
  await proposeAndApply(call, 'buffer_apply_edits', {
    path: files.close,
    edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 11 }, expected_text: 'close disk', new_text: 'close unsaved' }],
  });
  const closeProp = expectOk(await call('buffer_close', { path: files.close }), 'close proposal');
  expect(
    closeProp.preview.dirty === true &&
      closeProp.preview.discarded &&
      closeProp.preview.discarded.diff.includes('-close unsaved') &&
      closeProp.preview.discarded.diff.includes('+close disk'),
    'close preview discarded diff'
  );
  const closeRes = expectOk(await call('approval_apply', { approval_id: closeProp.approval_id }), 'close apply');
  expect(closeRes.result.closed === true && closeRes.result.discarded === true, 'close result');
  const listAfterClose = expectOk(await call('buffer_list'), 'buffer_list after close');
  expect(!listAfterClose.buffers.some((b) => b.path === files.close), 'closed buffer gone');
  expect(readFileSync(join(root, files.close), 'utf8') === 'close disk\n', 'close kept disk');
  summary.checks.close = { closed: true, discarded: true, unloaded: closeRes.result.buffer_unloaded };

  // file_create preview vs execution.
  const createProp = expectOk(
    await call('file_create', { path: files.created, content: 'created content\n' }),
    'create proposal'
  );
  expect(createProp.preview.path === files.created && createProp.preview.content === 'created content\n', 'create preview');
  expect(createProp.preview.bytes === Buffer.byteLength('created content\n'), 'create bytes');
  expect(!existsSync(join(root, files.created)), 'create preview made no file');
  const createRes = expectOk(await call('approval_apply', { approval_id: createProp.approval_id }), 'create apply');
  expect(createRes.result.created === true && readFileSync(join(root, files.created), 'utf8') === 'created content\n', 'create wrote file');
  summary.checks.file_create = { path: createProp.preview.path, bytes: createProp.preview.bytes };

  // file_rename preview vs execution, then replay.
  const renamed = `${suffix}-renamed.txt`;
  createdOnDisk.push(renamed);
  const renameProp = expectOk(
    await call('file_rename', { path: files.created, new_path: renamed }),
    'rename proposal'
  );
  expect(renameProp.preview.path === files.created && renameProp.preview.new_path === renamed, 'rename preview');
  const renameRes = expectOk(await call('approval_apply', { approval_id: renameProp.approval_id }), 'rename apply');
  expect(renameRes.result.renamed === true, 'rename result');
  expect(!existsSync(join(root, files.created)) && readFileSync(join(root, renamed), 'utf8') === 'created content\n', 'rename disk state');
  expectErr(await call('approval_apply', { approval_id: renameProp.approval_id }), 'not_found', 'rename replay');
  summary.checks.file_rename = { from: files.created, to: renamed };

  // file_delete closed file, preview + apply.
  const deleteProp = expectOk(await call('file_delete', { path: files.del }), 'delete proposal');
  expect(deleteProp.preview.path === files.del && deleteProp.preview.recoverable === false, 'delete preview');
  const deleteRes = expectOk(await call('approval_apply', { approval_id: deleteProp.approval_id }), 'delete apply');
  expect(deleteRes.result.deleted === true && !existsSync(join(root, files.del)), 'delete removed file');
  summary.checks.file_delete = { path: files.del };

  // file_delete while clean buffer open: closes buffer then deletes.
  expectOk(await call('file_open', { path: files.opendel }), 'open opendel');
  const openDelProp = expectOk(await call('file_delete', { path: files.opendel }), 'open delete proposal');
  expect(openDelProp.preview.open_buffer && openDelProp.preview.open_buffer.will_close_buffer === true, 'open delete preview');
  expectOk(await call('approval_apply', { approval_id: openDelProp.approval_id }), 'open delete apply');
  expect(!existsSync(join(root, files.opendel)), 'open delete removed file');
  const listAfterOpenDel = expectOk(await call('buffer_list'), 'buffer_list after open delete');
  expect(!listAfterOpenDel.buffers.some((b) => b.path === files.opendel), 'open delete closed buffer');
  summary.checks.file_delete_open_buffer = { closed_and_deleted: true };

  // approval_discard executes nothing.
  const discardProp = expectOk(await call('file_create', { path: files.discard, content: 'no\n' }), 'discard proposal');
  const discarded = expectOk(await call('approval_discard', { approval_id: discardProp.approval_id }), 'discard');
  expect(discarded.discarded === true && discarded.executed === false && !existsSync(join(root, files.discard)), 'discard no write');
  summary.checks.discard = { executed: false };

  // C6 live path escape (relative traversal and symlink escape).
  const escape = expectErr(
    await call('file_create', { path: `../${suffix}-escape.txt`, content: 'x' }),
    'not_in_project',
    'file_create escape'
  );
  const linkName = `${suffix}-escape-link`;
  symlinkSync(join(root, '..', 'gnome-builder-mcp'), join(root, linkName));
  let symEscape;
  try {
    symEscape = expectErr(
      await call('file_create', { path: `${linkName}/AGENTS.md`, content: 'x' }),
      'not_in_project',
      'file_create symlink escape'
    );
  } finally {
    try {
      unlinkSync(join(root, linkName));
    } catch {
      /* ignore */
    }
  }
  // Existing path on create and destination on rename are conflicts.
  const existConflict = expectErr(
    await call('file_create', { path: 'a.txt', content: 'x' }),
    'conflict',
    'file_create existing'
  );
  const renameConflict = expectErr(
    await call('file_rename', { path: renamed, new_path: 'a.txt' }),
    'conflict',
    'file_rename destination exists'
  );
  summary.checks.path_escape = { traversal: escape.code, symlink: symEscape.code };
  summary.checks.file_exists_conflicts = { create: existConflict.code, rename: renameConflict.code };

  // C4 live file drift: propose delete, alter file externally, apply -> conflict, file stays.
  const driftFile = `${suffix}-filedrift.txt`;
  createdOnDisk.push(driftFile);
  writeFileSync(join(root, driftFile), 'first\n');
  const driftDelProp = expectOk(await call('file_delete', { path: driftFile }), 'file drift proposal');
  writeFileSync(join(root, driftFile), 'changed externally\n');
  const driftDel = expectErr(await call('approval_apply', { approval_id: driftDelProp.approval_id }), 'conflict', 'file drift apply');
  expect(existsSync(join(root, driftFile)) && readFileSync(join(root, driftFile), 'utf8') === 'changed externally\n', 'file drift zero writes');
  summary.checks.file_conflict = driftDel.code;

  // C1 zero changes for a fresh proposal after all that (buffer_apply_edits).
  const finalStatus = expectOk(await call('builder_status'), 'final status');
  expect(finalStatus.pending_approvals === 0, `pending approvals left: ${finalStatus.pending_approvals}`);
  summary.checks.final_pending = finalStatus.pending_approvals;
  summary.checks.main = 'pass';
} finally {
  await main.client.close().catch(() => undefined);
}

// TTL expiry check in a separate server process with a 1-second TTL config.
const configHome = mkdtempSync(join(tmpdir(), 'gbmcp-cfg-'));
mkdirSync(join(configHome, 'gnome-builder-mcp'), { recursive: true });
writeFileSync(
  join(configHome, 'gnome-builder-mcp', 'config.json'),
  JSON.stringify({ confirm_mode: 'server', approval_ttl_seconds: 1 })
);
try {
  const expiryConn = await connect({ XDG_CONFIG_HOME: configHome });
  try {
    const status = expectOk(await expiryConn.call('builder_status'), 'expiry status');
    expect(status.approval_ttl_seconds === 1, `ttl expected 1, got ${status.approval_ttl_seconds}`);
    const expFile = `${suffix}-expired.txt`;
    createdOnDisk.push(expFile);
    const prop = expectOk(await expiryConn.call('file_create', { path: expFile, content: 'x\n' }), 'expiry proposal');
    await new Promise((r) => setTimeout(r, 1150));
    const res = expectErr(
      await expiryConn.call('approval_apply', { approval_id: prop.approval_id }),
      'approval_expired',
      'expired apply'
    );
    expect(!existsSync(join(root, expFile)), 'expired approval wrote nothing');
    summary.checks.expiry = res.code;
  } finally {
    await expiryConn.client.close().catch(() => undefined);
  }
} finally {
  rmSync(configHome, { recursive: true, force: true });
}

// C5 client mode: direct mutation + dry_run preview.
const clientConn = await connect({ BUILDER_MCP_CONFIRM: 'client' });
try {
  const status = expectOk(await clientConn.call('builder_status'), 'client status');
  expect(status.approval_mode === 'client', 'client mode');
  expectOk(await clientConn.call('file_open', { path: files.client }), 'open client');
  const dry = expectOk(
    await clientConn.call('buffer_apply_edits', {
      path: files.client,
      dry_run: true,
      edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 7 }, expected_text: 'client', new_text: 'CLIENT' }],
    }),
    'client dry run'
  );
  expect(dry.dry_run === true && dry.preview.unified_diff.includes('-client old'), 'client dry preview');
  expect(readFileSync(join(root, files.client), 'utf8') === 'client old\n', 'client dry no disk');
  const direct = expectOk(
    await clientConn.call('buffer_apply_edits', {
      path: files.client,
      edits: [{ start: { line: 1, column: 1 }, end: { line: 1, column: 7 }, expected_text: 'client', new_text: 'CLIENT' }],
    }),
    'client direct'
  );
  expect(direct.applied === true, 'client applied');
  const read = expectOk(await clientConn.call('buffer_read', { path: files.client }), 'client read');
  expect(read.text === 'CLIENT old\n', `client text ${read.text}`);
  expect(readFileSync(join(root, files.client), 'utf8') === 'client old\n', 'client edit not saved');
  summary.checks.client_mode = { mode: status.approval_mode, direct: true, dry_run: true };
  // close scratch buffer (still client mode, executes directly)
  const closeProp = await clientConn.call('buffer_close', { path: files.client });
  expectOk(closeProp, 'client close');
} finally {
  await clientConn.client.close().catch(() => undefined);
}

// Cleanup scratch files created by this run.
for (const rel of createdOnDisk) {
  try {
    rmSync(join(root, rel), { force: true });
  } catch {
    /* ignore */
  }
}

console.log(JSON.stringify(summary, null, 2));
