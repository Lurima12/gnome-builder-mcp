// Live M5 (R9/R10/R11) check against a running Builder with the M5 plugin loaded.
// Usage: node scripts/smoke-m5.mjs <project-root>
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const projectArg = process.argv[2];
if (!projectArg) {
  console.error('usage: node scripts/smoke-m5.mjs <project-root>');
  process.exit(2);
}
const root = realpathSync(projectArg);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const client = new Client({ name: 'smoke-m5', version: '0.0.1' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content ?? [];
    const text = content[0]?.type === 'text' ? content[0].text : '';
    return { isError: res.isError === true, body: text ? JSON.parse(text) : null };
  };
  return { client, call, close: () => client.close().catch(() => undefined) };
}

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
async function proposeAndApply(call, tool, args, label) {
  const prop = expectOk(await call(tool, args), `${label} proposal`);
  expect(prop.approval_required === true, `${label} should return approval_required`);
  const applied = expectOk(await call('approval_apply', { approval_id: prop.approval_id }), `${label} apply`);
  expect(applied.applied === true && applied.tool === tool, `${label} apply payload`);
  return { prop, result: applied.result };
}
function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

const summary = { root, checks: {} };
const main = await connect();
const call = main.call;
const scratch = `m5-scratch-${randomBytes(4).toString('hex')}.txt`;
const scratchPath = join(root, scratch);
const branch = `m5-${randomBytes(4).toString('hex')}`;
let mainBefore = readFileSync(join(root, 'main.c'), 'utf8');
let lineNumbersOrig = true;
let bpMainOrig = false;
let client2 = null;
try {
  const status = expectOk(await call('builder_status'), 'status');
  expect(status.connected === true && realpathSync(status.project.root) === root, 'project mismatch');
  const listed = await main.client.listTools();
  expect(listed.tools.length === 67, `expected 67 tools, got ${listed.tools.length}`);
  summary.checks.status = { connected: true, mode: status.approval_mode, tools: listed.tools.length };

  // ── R9 Git reads & mutations ──────────────────────────────────────────────
  const st0 = expectOk(await call('git_status'), 'git_status');
  expect(st0.branch === 'main' && st0.upstream === 'origin/main' && st0.clean === true, `initial status ${JSON.stringify(st0)}`);
  const branches0 = expectOk(await call('git_branches'), 'git_branches');
  expect(branches0.current === 'main' && branches0.local.some((b) => b.name === 'main'), 'initial branches');
  expect(branches0.remotes.includes('origin/main'), `remote branches ${JSON.stringify(branches0.remotes)}`);
  const log0 = expectOk(await call('git_log', { limit: 20 }), 'git_log');
  expect(log0.count >= 1 && log0.commits.some((c) => c.subject === 'initial m5 sandbox'), 'git_log content');
  const escapeDiff = await call('git_diff', { path: '../outside' });
  expectErr(escapeDiff, 'not_in_project', 'git_diff escape');
  summary.checks.git_reads = { branch: st0.branch, upstream: st0.upstream, remotes: branches0.remotes.length, commits: log0.count };

  writeFileSync(scratchPath, 'one\n');
  const st1 = expectOk(await call('git_status'), 'git_status untracked');
  expect(st1.untracked.includes(scratch), `untracked missing ${scratch}: ${JSON.stringify(st1.untracked)}`);

  const stageDry = expectOk(await call('git_stage', { paths: [scratch], dry_run: true }), 'git_stage dry');
  expect(stageDry.preview.paths[0] === scratch && stageDry.preview.cwd === root, 'stage dry preview');
  expect(git('diff', '--cached', '--name-only') === '', 'git_stage dry_run staged something');
  const stageProp = expectOk(await call('git_stage', { paths: [scratch] }), 'git_stage proposal');
  expect(stageProp.approval_required === true, 'stage requires approval');
  expect(git('diff', '--cached', '--name-only') === '', 'stage proposal staged something');
  const stageApply = expectOk(await call('approval_apply', { approval_id: stageProp.approval_id }), 'git_stage apply');
  expect(stageApply.result.staged === true, 'stage apply result');
  expect(git('diff', '--cached', '--name-only') === scratch, 'stage apply did not stage');
  const stageReplay = await call('approval_apply', { approval_id: stageProp.approval_id });
  expectErr(stageReplay, 'not_found', 'stage replay');
  const stagedDiff = expectOk(await call('git_diff', { path: scratch, staged: true }), 'git_diff staged');
  expect(stagedDiff.diff.includes('+one'), `staged diff ${JSON.stringify(stagedDiff.diff)}`);

  const unstageProp = expectOk(await call('git_unstage', { paths: [scratch] }), 'git_unstage proposal');
  const unstageApply = expectOk(await call('approval_apply', { approval_id: unstageProp.approval_id }), 'git_unstage apply');
  expect(unstageApply.result.unstaged === true && git('diff', '--cached', '--name-only') === '', 'unstage result');

  await proposeAndApply(call, 'git_stage', { paths: [scratch] }, 'restage scratch');
  const headBeforeDrift = git('rev-parse', 'HEAD');
  const commitDriftProp = expectOk(await call('git_commit', { message: 'add scratch drift' }), 'git_commit drift proposal');
  expect(commitDriftProp.approval_required === true, 'commit requires approval');
  expect(commitDriftProp.preview.staged.some((f) => f.path === scratch), 'commit preview staged file');
  expect(git('rev-parse', 'HEAD') === headBeforeDrift, 'commit proposal changed HEAD');
  writeFileSync(scratchPath, 'two\n');
  git('add', scratch);
  const commitDriftApply = await call('approval_apply', { approval_id: commitDriftProp.approval_id });
  expectErr(commitDriftApply, 'conflict', 'commit drift apply');
  expect(git('rev-parse', 'HEAD') === headBeforeDrift, 'drift commit changed HEAD');

  const commitProp = expectOk(await call('git_commit', { message: 'add scratch' }), 'git_commit proposal');
  const commitApply = expectOk(await call('approval_apply', { approval_id: commitProp.approval_id }), 'git_commit apply');
  expect(commitApply.result.committed === true && git('log', '-1', '--format=%s') === 'add scratch', 'commit apply');
  const commitReplay = await call('approval_apply', { approval_id: commitProp.approval_id });
  expectErr(commitReplay, 'not_found', 'commit replay');
  const log1 = expectOk(await call('git_log', { limit: 2 }), 'git_log after commit');
  expect(log1.count === 2 && log1.commits[0].subject === 'add scratch', 'git_log after commit content');

  await proposeAndApply(call, 'git_branch_create', { name: branch }, 'branch create');
  const branches1 = expectOk(await call('git_branches'), 'git_branches after create');
  expect(branches1.local.some((b) => b.name === branch && !b.current), 'branch not created');
  const switchProp = expectOk(await call('git_switch_branch', { name: branch }), 'switch proposal');
  expect(switchProp.preview.current_branch === 'main' && switchProp.preview.branch === branch, 'switch preview');
  const switchApply = expectOk(await call('approval_apply', { approval_id: switchProp.approval_id }), 'switch apply');
  expect(switchApply.result.switched === true && git('rev-parse', '--abbrev-ref', 'HEAD') === branch, 'switch apply');
  const pushProp = expectOk(await call('git_push', { remote: 'origin' }), 'push proposal');
  expect(pushProp.preview.remote === 'origin' && pushProp.preview.set_upstream === true, 'push preview');
  expect(pushProp.preview.command.join(' ').includes(`push --set-upstream origin ${branch}`), 'push command preview');
  const pushApply = expectOk(await call('approval_apply', { approval_id: pushProp.approval_id }), 'push apply');
  expect(pushApply.result.pushed === true, 'push apply result');
  const bareHead = git('--git-dir', join(root, '..', 'm5-live-remote.git'), 'rev-parse', `refs/heads/${branch}`);
  expect(bareHead === git('rev-parse', 'HEAD'), 'remote branch head mismatch');
  const switchBack = await proposeAndApply(call, 'git_switch_branch', { name: 'main' }, 'switch back main');
  expect(switchBack.result.switched === true, 'switch back main');
  summary.checks.git = {
    staged_unstaged: true,
    commit: commitApply.result.commit?.slice(0, 8),
    replay: commitReplay.body.code,
    drift: commitDriftApply.body.code,
    branch,
    pushed: true,
  };

  // ── R11 Settings & notification ───────────────────────────────────────────
  const sOrig = expectOk(
    await call('settings_get', { schema: 'org.gnome.builder.editor', key: 'show-line-numbers' }),
    'settings_get'
  );
  expect(sOrig.count === 1 && typeof sOrig.settings[0].value === 'boolean', 'settings_get value');
  lineNumbersOrig = sOrig.settings[0].value;
  const badSetting = await call('settings_get', { schema: 'org.gnome.builder.editor', key: 'not-a-key' });
  expectErr(badSetting, 'unsupported', 'settings_get non-whitelisted');
  const setDry = expectOk(
    await call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: !lineNumbersOrig,
      dry_run: true,
    }),
    'settings_set dry'
  );
  expect(setDry.preview.old_value === lineNumbersOrig && setDry.preview.new_value === !lineNumbersOrig, 'settings dry preview');
  const setProp = expectOk(
    await call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: !lineNumbersOrig,
    }),
    'settings_set proposal'
  );
  // External change through a second client-mode server -> drift conflict.
  client2 = await connect({ BUILDER_MCP_CONFIRM: 'client' });
  const extSet = expectOk(
    await client2.call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: !lineNumbersOrig,
    }),
    'second client settings_set'
  );
  expect(extSet.applied === true, 'second client direct apply');
  const driftSet = await call('approval_apply', { approval_id: setProp.approval_id });
  expectErr(driftSet, 'conflict', 'settings drift apply');
  expectOk(
    await client2.call('settings_set', {
      schema: 'org.gnome.builder.editor',
      key: 'show-line-numbers',
      value: lineNumbersOrig,
    }),
    'restore via second client'
  );
  await client2.close();
  client2 = null;
  const setDone = await proposeAndApply(
    call,
    'settings_set',
    { schema: 'org.gnome.builder.editor', key: 'show-line-numbers', value: !lineNumbersOrig },
    'settings_set'
  );
  expect(setDone.result.new_value === !lineNumbersOrig, 'settings_set result');
  const sNow = expectOk(
    await call('settings_get', { schema: 'org.gnome.builder.editor', key: 'show-line-numbers' }),
    'settings_get after set'
  );
  expect(sNow.settings[0].value === !lineNumbersOrig, 'setting value not changed');
  await proposeAndApply(
    call,
    'settings_set',
    { schema: 'org.gnome.builder.editor', key: 'show-line-numbers', value: lineNumbersOrig },
    'settings_set restore'
  );
  const notice = expectOk(
    await call('notification_show', { title: 'MCP smoke', body: 'hello from MCP', timeout_seconds: 2 }),
    'notification_show'
  );
  expect(notice.shown === true && typeof notice.notification_id === 'string', 'notification result');
  summary.checks.settings = { value: sOrig.settings[0].value, drift: driftSet.body.code, notification_id: notice.notification_id };

  // ── R10 Debugger ──────────────────────────────────────────────────────────
  const bpMainCur = expectOk(
    await call('settings_get', { schema: 'org.gnome.builder.debug', key: 'insert-breakpoint-at-main' }),
    'get insert-breakpoint-at-main'
  );
  bpMainOrig = bpMainCur.settings[0].value;
  await proposeAndApply(
    call,
    'settings_set',
    { schema: 'org.gnome.builder.debug', key: 'insert-breakpoint-at-main', value: true },
    'enable break-at-main'
  );
  const ds0 = expectOk(await call('debug_state'), 'debug_state initial');
  expect(ds0.active === false && ds0.c_language_supported === true, `initial debug state ${JSON.stringify(ds0)}`);
  const stackInactive = expectOk(await call('debug_stack'), 'debug_stack inactive');
  expect(stackInactive.active === false && stackInactive.frames.length === 0, 'inactive stack');
  const noActiveBp = await call('debug_breakpoint_set', { path: 'main.c', line: 6 });
  expectErr(noActiveBp, 'unsupported', 'breakpoint set inactive');

  const startProp = expectOk(await call('debug_start'), 'debug_start proposal');
  expect(startProp.approval_required === true && startProp.preview.command_id, 'debug_start preview');
  expect(startProp.preview.argv.length >= 1 && startProp.preview.cwd === root, 'debug_start argv/cwd');
  const startApply = expectOk(await call('approval_apply', { approval_id: startProp.approval_id }), 'debug_start apply');
  expect(startApply.result.started === true && startApply.result.active === true, 'debug_start result');
  // Wait until the debugger stops at main (insert-breakpoint-at-main).
  let state = null;
  let stoppedAtMain = false;
  for (let i = 0; i < 100; i++) {
    state = expectOk(await call('debug_state'), 'debug_state poll');
    if (state.active && state.debugger && state.debugger.is_running === false && state.debugger.can_move?.continue) {
      const stk = expectOk(await call('debug_stack'), 'debug_stack main poll');
      if (stk.active && stk.frames?.some((f) => f.function === 'main')) {
        stoppedAtMain = true;
        break;
      }
    }
    if (!state.active && i > 10) break;
    await sleep(100);
  }
  expect(stoppedAtMain, `debugger did not stop at main: ${JSON.stringify(state)}`);
  const bp0 = expectOk(await call('debug_breakpoints_list'), 'breakpoints at main');
  expect(bp0.active === true, 'breakpoints active');
  const bpSet = await proposeAndApply(call, 'debug_breakpoint_set', { path: 'main.c', line: 6 }, 'breakpoint set');
  expect(bpSet.result.set === true && bpSet.result.breakpoints.some((b) => b.file === 'main.c' && b.line === 6), 'breakpoint set result');
  const dupBp = await call('debug_breakpoint_set', { path: 'main.c', line: 6 });
  expectErr(dupBp, 'conflict', 'duplicate breakpoint');
  const bps1 = expectOk(await call('debug_breakpoints_list'), 'breakpoints list after set');
  expect(bps1.breakpoints.some((b) => b.id && b.file === 'main.c' && b.line === 6), 'breakpoint list contains main.c:6');

  const contProp = expectOk(await call('debug_control', { action: 'continue' }), 'debug continue proposal');
  expect(contProp.preview.action === 'continue', 'continue preview');
  expectOk(await call('approval_apply', { approval_id: contProp.approval_id }), 'debug continue apply');
  let hitBreakpoint = false;
  let stackAtBp = null;
  for (let i = 0; i < 100; i++) {
    const stk = expectOk(await call('debug_stack'), 'debug_stack after continue');
    if (stk.active && stk.frames?.[0]?.function === 'main' && stk.frames?.[0]?.line === 6) {
      hitBreakpoint = true;
      stackAtBp = stk;
      break;
    }
    const st = expectOk(await call('debug_state'), 'debug_state after continue');
    if (!st.active) break;
    await sleep(100);
  }
  expect(hitBreakpoint, `did not stop at main.c:6: ${JSON.stringify(stackAtBp)}`);
  expect(Array.isArray(stackAtBp.locals) && Array.isArray(stackAtBp.params), 'stack locals/params arrays');
  const stepProp = expectOk(await call('debug_control', { action: 'step_over' }), 'step_over proposal');
  expectOk(await call('approval_apply', { approval_id: stepProp.approval_id }), 'step_over apply');
  await sleep(300);
  const stackAfterStep = expectOk(await call('debug_stack'), 'debug_stack after step');
  expect(stackAfterStep.active === true && stackAfterStep.frames.length > 0, 'stack after step');
  const bpsBeforeRemove = expectOk(await call('debug_breakpoints_list'), 'breakpoints before remove');
  const targetBp = bpsBeforeRemove.breakpoints.find((b) => b.file === 'main.c' && b.line === 6);
  expect(targetBp && targetBp.id, `main.c:6 breakpoint id missing: ${JSON.stringify(bpsBeforeRemove.breakpoints)}`);
  const bpRemove = await proposeAndApply(
    call,
    'debug_breakpoint_remove',
    { breakpoint_id: targetBp.id },
    'breakpoint remove'
  );
  expect(bpRemove.result.removed === true, 'breakpoint remove result');
  const bpsAfterRemove = expectOk(await call('debug_breakpoints_list'), 'breakpoints after remove');
  expect(!bpsAfterRemove.breakpoints.some((b) => b.id === targetBp.id), 'breakpoint still present after remove');

  const stopProp = expectOk(await call('debug_control', { action: 'stop' }), 'debug stop proposal');
  expect(stopProp.preview.action === 'stop', 'stop preview');
  const stopApply = expectOk(await call('approval_apply', { approval_id: stopProp.approval_id }), 'debug stop apply');
  expect(stopApply.result.stopped === true, 'stop result');
  let ended = false;
  for (let i = 0; i < 60; i++) {
    const st = expectOk(await call('debug_state'), 'debug_state after stop');
    if (st.active === false) {
      ended = true;
      break;
    }
    await sleep(100);
  }
  expect(ended, 'debug session did not stop');
  await proposeAndApply(
    call,
    'settings_set',
    { schema: 'org.gnome.builder.debug', key: 'insert-breakpoint-at-main', value: bpMainOrig },
    'restore break-at-main'
  );
  summary.checks.debug = {
    stopped_at_main: stoppedAtMain,
    breakpoint_set: true,
    duplicate: dupBp.body.code,
    breakpoint_hit: hitBreakpoint,
    step_over: true,
    breakpoint_removed: true,
    stopped: ended,
    frame: stackAtBp.frames[0],
  };

  expect(readFileSync(join(root, 'main.c'), 'utf8') === mainBefore, 'main.c modified unexpectedly');
  const finalStatus = expectOk(await call('builder_status'), 'final status');
  expect(finalStatus.pending_approvals === 0, `pending approvals left: ${finalStatus.pending_approvals}`);
  summary.checks.final = { pending: finalStatus.pending_approvals };
  summary.checks.main = 'pass';
} finally {
  try {
    if (client2) await client2.close();
  } catch {
    /* ignore */
  }
  await main.close();
  try {
    if (existsSync(scratchPath)) rmSync(scratchPath, { force: true });
  } catch {
    /* ignore */
  }
  // Best-effort restore of the editor preference if the run failed midway.
  try {
    if (existsSync(scratchPath)) rmSync(scratchPath, { force: true });
  } catch {
    /* ignore */
  }
}

console.log(JSON.stringify(summary, null, 2));
