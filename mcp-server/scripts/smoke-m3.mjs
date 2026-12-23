// Live M3 (R7/R8) check against a running Builder with the M3 plugin loaded.
// Usage: node scripts/smoke-m3.mjs <project-root>
// The project must be open in Builder and contain a meson.build with hello,
// slow, chatty and fail executables (see M3 verification notes in PROGRESS.md).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const projectArg = process.argv[2];
if (!projectArg) {
  console.error('usage: node scripts/smoke-m3.mjs <project-root>');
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
  const client = new Client({ name: 'smoke-m3', version: '0.0.1' });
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
  if (code && res.body?.code !== code) {
    throw new Error(`${label} expected ${code}, got ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

async function proposeAndApply(call, tool, args) {
  const proposal = expectOk(await call(tool, args), `${tool} proposal`);
  expect(proposal.approval_required === true, `${tool} should return approval_required`);
  const t0 = performance.now();
  const applied = expectOk(await call('approval_apply', { approval_id: proposal.approval_id }), `${tool} apply`);
  const applyMs = performance.now() - t0;
  expect(applied.applied === true && applied.tool === tool, `${tool} apply payload`);
  return { proposal, applied, result: applied.result, applyMs };
}

async function waitJob(call, jobId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = expectOk(await call('jobs_list'), 'jobs_list');
    const job = list.jobs.find((j) => j.job_id === jobId);
    if (!job) throw new Error(`job ${jobId} vanished from jobs_list`);
    if (job.state !== 'running') return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still running after ${timeoutMs} ms`);
    await sleep(100);
  }
}

async function readAllJob(call, jobId, maxBytes = 8192) {
  let cursor = 0;
  let text = '';
  let chunks = 0;
  let firstTruncated = false;
  let dropped = false;
  let droppedBytes = 0;
  for (;;) {
    const res = expectOk(await call('job_read', { job_id: jobId, cursor, max_bytes: maxBytes }), 'job_read');
    if (chunks === 0) firstTruncated = res.truncated === true;
    if (res.dropped) {
      dropped = true;
      droppedBytes += res.dropped_bytes ?? 0;
    }
    text += res.text ?? '';
    chunks += 1;
    cursor = res.next_cursor;
    if (res.state !== 'running' && res.eof === true) break;
    if (chunks > 2000) throw new Error(`too many job_read chunks for ${jobId}`);
  }
  return { text, cursor, chunks, firstTruncated, dropped, droppedBytes };
}

async function waitTerminalText(call, terminalId, cursor, needle, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let text = '';
  let next = cursor;
  for (;;) {
    const res = expectOk(await call('terminal_read', { terminal_id: terminalId, cursor: next }), 'terminal_read');
    text += res.text ?? '';
    next = res.next_cursor;
    if (text.includes(needle)) return { text, cursor: next };
    if (Date.now() > deadline) {
      throw new Error(`terminal ${terminalId} did not show ${JSON.stringify(needle)}: ${JSON.stringify(text)}`);
    }
    await sleep(100);
  }
}

const summary = { root, checks: {} };
const main = await connect();
const call = main.call;
mkdirSync(join(root, 'sub'), { recursive: true });
let otherDir = null;
let terminalId = null;
try {
  const status = expectOk(await call('builder_status'), 'status');
  expect(status.connected === true, 'Builder not connected');
  expect(realpathSync(status.project.root) === root, `project root mismatch: ${status.project.root}`);
  const listed = await main.client.listTools();
  expect(listed.tools.length === 67, `expected 67 tools, got ${listed.tools.length}`);
  summary.checks.status = { connected: true, mode: status.approval_mode, tools: listed.tools.length };

  // Build start (rebuild) preview + C12 responsiveness + output cursors.
  const dryBuild = expectOk(await call('build_start', { rebuild: true, dry_run: true }), 'build_start dry');
  expect(dryBuild.dry_run === true, 'dry_run flag');
  expect(dryBuild.preview.phase === 'rebuild', 'rebuild preview');
  expect(dryBuild.preview.build_system === 'Meson', 'preview build system');
  expect(dryBuild.preview.project_root === root, 'preview project root');
  const buildProp = expectOk(await call('build_start', { rebuild: true }), 'build_start proposal');
  expect(buildProp.preview.phase === 'rebuild', 'build preview phase');
  const buildApplyStart = performance.now();
  const buildApplied = expectOk(await call('approval_apply', { approval_id: buildProp.approval_id }), 'build apply');
  const buildApplyMs = performance.now() - buildApplyStart;
  const buildJob = buildApplied.result;
  expect(buildApplied.applied === true && buildJob.state === 'running', 'build apply returns running job');
  const statusT0 = performance.now();
  const statusDuringListen = expectOk(await call('builder_status'), 'status during build');
  const statusMs = performance.now() - statusT0;
  expect(statusDuringListen.jobs.active >= 1, `expected active job during rebuild, got ${JSON.stringify(statusDuringListen.jobs)}`);
  expect(statusMs < 1000, `builder_status stalled ${statusMs} ms during build`);
  const buildDone = await waitJob(call, buildJob.job_id, 20000);
  expect(buildDone.state === 'succeeded' && buildDone.exit_code === 0, `rebuild state ${JSON.stringify(buildDone)}`);
  const buildOut = await readAllJob(call, buildJob.job_id, 1000);
  expect(buildOut.chunks > 1 && buildOut.firstTruncated === true, 'build output chunking/truncation');
  expect(buildOut.text.length > 300, `build output too short: ${buildOut.text.length}`);
  summary.checks.build = {
    job_id: buildJob.job_id,
    state: buildDone.state,
    output_bytes: buildDone.cursor_end,
    chunks: buildOut.chunks,
    apply_ms: Math.round(buildApplyMs * 10) / 10,
    status_ms_during_build: Math.round(statusMs * 10) / 10,
  };

  // Targets/configs and run commands discovered after build.
  const targetsBody = expectOk(await call('build_targets_list'), 'build_targets_list');
  const targetNames = targetsBody.targets.map((t) => t.name).sort();
  expect(targetNames.join(',') === 'chatty,fail,hello,slow', `targets: ${targetNames}`);
  expect(targetsBody.configs.length >= 1 && targetsBody.current_config_id, 'configs present');
  expect(targetsBody.build.can_build === true, 'can_build');
  const commandsBody = expectOk(await call('run_commands_list'), 'run_commands_list');
  const cmdId = (name) => commandsBody.commands.find((c) => c.display_name === name)?.id ?? null;
  for (const name of ['hello', 'slow', 'chatty', 'fail']) {
    expect(cmdId(name), `run command ${name} missing: ${JSON.stringify(commandsBody.commands.map((c) => c.id))}`);
  }
  expect(commandsBody.default_command_id === cmdId('hello'), `default command ${commandsBody.default_command_id}`);
  summary.checks.targets = { names: targetNames, configs: targetsBody.configs.length };
  summary.checks.commands = { count: commandsBody.count, default: commandsBody.default_command_id };

  // Targeted build and project-wide clean (target clean unsupported).
  const targetProp = expectOk(await call('build_start', { target: 'hello' }), 'target build proposal');
  expect(targetProp.preview.target.name === 'hello', 'target preview');
  const targetApplied = expectOk(await call('approval_apply', { approval_id: targetProp.approval_id }), 'target build apply');
  const targetDone = await waitJob(call, targetApplied.result.job_id, 15000);
  expect(targetDone.state === 'succeeded' && targetDone.target === 'hello', 'target build result');

  const cleanTargetErr = expectErr(
    await call('build_clean', { target: 'hello' }),
    'unsupported',
    'build_clean target'
  );
  const cleanDry = expectOk(await call('build_clean', { dry_run: true }), 'build_clean dry');
  expect(cleanDry.preview.scope === 'project' && cleanDry.preview.phase === 'clean', 'clean preview');
  const cleanRun = await proposeAndApply(call, 'build_clean', {});
  expect(cleanRun.result.kind === 'clean', 'clean job kind');
  const cleanDone = await waitJob(call, cleanRun.result.job_id, 15000);
  expect(cleanDone.state === 'succeeded', 'clean state');
  // Rebuild artifacts needed by the run commands.
  const rebuildRun = await proposeAndApply(call, 'build_start', {});
  const rebuildDone = await waitJob(call, rebuildRun.result.job_id, 20000);
  expect(rebuildDone.state === 'succeeded', 'post-clean build state');
  summary.checks.target_clean = {
    target_build: targetDone.state,
    target_clean_error: cleanTargetErr.code,
    clean: cleanDone.state,
    rebuild_after_clean: rebuildDone.state,
  };

  // Run default command with install-before-run, read output in small cursor chunks.
  const runDry = expectOk(await call('run_start', { dry_run: true }), 'run_start dry');
  expect(runDry.preview.command_id === cmdId('hello'), 'run default preview command');
  expect(runDry.preview.cwd === root, `run preview cwd ${runDry.preview.cwd}`);
  expect(runDry.preview.install_before_run === true, 'install_before_run flag');
  const runProp = expectOk(await call('run_start', {}), 'run_start proposal');
  expect(runProp.preview.argv.length >= 1 && runProp.preview.cwd === root, 'run preview argv/cwd');
  const runApplyT0 = performance.now();
  const runApplied = expectOk(await call('approval_apply', { approval_id: runProp.approval_id }), 'run apply');
  const runApplyMs = performance.now() - runApplyT0;
  const runJob = runApplied.result;
  expect(runApplied.applied === true && runJob.kind === 'run' && runJob.state === 'running', 'run job running');
  const runDone = await waitJob(call, runJob.job_id, 20000);
  expect(runDone.state === 'succeeded' && runDone.exit_code === 0, `run result ${JSON.stringify(runDone)}`);
  const runOut = await readAllJob(call, runJob.job_id, 8);
  expect(runOut.chunks > 1 && runOut.text.includes('hello from builder'), `run output: ${JSON.stringify(runOut.text)}`);
  summary.checks.run = {
    job_id: runJob.job_id,
    state: runDone.state,
    exit_code: runDone.exit_code,
    output: runOut.text.slice(-120),
    chunks: runOut.chunks,
    apply_ms: Math.round(runApplyMs * 10) / 10,
  };

  // Slow run: new MCP server process reconnects; status stays responsive; cancel works.
  const slowProp = expectOk(await call('run_start', { command_id: cmdId('slow') }), 'slow run proposal');
  expect(slowProp.preview.command_id === cmdId('slow'), 'slow command id');
  const slowApplied = expectOk(await call('approval_apply', { approval_id: slowProp.approval_id }), 'slow run apply');
  const slowJob = slowApplied.result;
  const second = await connect();
  let secondSeen = null;
  try {
    const list2 = expectOk(await second.call('jobs_list'), 'second client jobs_list');
    secondSeen = list2.jobs.find((j) => j.job_id === slowJob.job_id)?.state ?? null;
    expect(secondSeen === 'running', `second server should see running job, got ${secondSeen}`);
  } finally {
    await second.close();
  }
  const duringSlowT0 = performance.now();
  const statusSlow = expectOk(await call('builder_status'), 'status during slow run');
  const duringSlowMs = performance.now() - duringSlowT0;
  expect(statusSlow.jobs.active >= 1, 'active job during slow run');
  expect(duringSlowMs < 1000, `builder_status stalled ${duringSlowMs} ms during run`);
  const slowStartOut = await waitTerminalTextJob(call, slowJob.job_id, 'slow start', 5000);
  const cancelProp = expectOk(await call('job_cancel', { job_id: slowJob.job_id }), 'job_cancel proposal');
  expect(cancelProp.preview.job_id === slowJob.job_id && cancelProp.preview.action === 'terminate run subprocess', 'cancel preview');
  const cancelApplied = expectOk(await call('approval_apply', { approval_id: cancelProp.approval_id }), 'job_cancel apply');
  expect(cancelApplied.result.cancel_requested === true, 'cancel requested');
  const slowDone = await waitJob(call, slowJob.job_id, 8000);
  expect(slowDone.state === 'cancelled', `slow run state after cancel: ${JSON.stringify(slowDone)}`);
  const cancelAgain = await call('job_cancel', { job_id: slowJob.job_id });
  expectErr(cancelAgain, 'conflict', 'cancel finished job');
  summary.checks.cancel_reconnect = {
    second_server_saw: secondSeen,
    status_ms: Math.round(duringSlowMs * 10) / 10,
    early_output_has_slow_start: slowStartOut.includes('slow start'),
    state: slowDone.state,
  };

  // Failing run reports exit code + stderr output.
  const failApplied = await proposeAndApply(call, 'run_start', { command_id: cmdId('fail') });
  const failDone = await waitJob(call, failApplied.result.job_id, 15000);
  expect(failDone.state === 'failed' && failDone.exit_code === 3, `fail job ${JSON.stringify(failDone)}`);
  const failOut = await readAllJob(call, failApplied.result.job_id, 4096);
  expect(failOut.text.includes('failing on purpose'), `fail output ${JSON.stringify(failOut.text)}`);
  summary.checks.fail_run = { state: failDone.state, exit_code: failDone.exit_code, output: failOut.text.trim() };

  // Chatty run: >1 MiB output exercises ring trimming + dropped cursor flag.
  const chattyApplied = await proposeAndApply(call, 'run_start', { command_id: cmdId('chatty') });
  const chattyJobId = chattyApplied.result.job_id;
  const chattyDone = await waitJob(call, chattyJobId, 20000);
  expect(chattyDone.state === 'succeeded', `chatty state ${JSON.stringify(chattyDone)}`);
  expect(chattyDone.cursor_end > 1000000 && chattyDone.cursor_start > 0, `chatty cursors ${JSON.stringify(chattyDone)}`);
  const dropRes = expectOk(await call('job_read', { job_id: chattyJobId, cursor: 0, max_bytes: 16 }), 'chatty drop read');
  expect(dropRes.dropped === true && dropRes.dropped_bytes === chattyDone.cursor_start, `drop flag ${JSON.stringify(dropRes)}`);
  expect(dropRes.next_cursor > 0 && dropRes.text.length <= 16, 'drop read advanced');
  const tailRes = expectOk(
    await call('job_read', { job_id: chattyJobId, cursor: chattyDone.cursor_end - 20, max_bytes: 100 }),
    'chatty tail'
  );
  expect(tailRes.eof === true && tailRes.text.length > 0, `chatty tail ${JSON.stringify(tailRes)}`);
  summary.checks.chatty = {
    output_bytes: chattyDone.cursor_end,
    cursor_start: chattyDone.cursor_start,
    dropped: dropRes.dropped,
    dropped_bytes: dropRes.dropped_bytes,
  };

  // Terminal: open with cwd, list/resize, input, incremental reads, drift, close/process end.
  const openSub = expectOk(await call('terminal_open', { cwd: 'sub' }), 'terminal_open');
  expect(openSub.opened === true && openSub.cwd === join(root, 'sub'), `terminal cwd ${JSON.stringify(openSub)}`);
  terminalId = openSub.terminal_id;
  const list1 = expectOk(await call('terminal_list'), 'terminal_list');
  const t1 = list1.terminals.find((t) => t.terminal_id === terminalId);
  expect(t1 && t1.cwd === join(root, 'sub') && t1.running === true, `terminal list entry ${JSON.stringify(list1)}`);
  const resized = expectOk(
    await call('terminal_resize', { terminal_id: terminalId, columns: 120, rows: 35 }),
    'terminal_resize'
  );
  expect(resized.resized === true && resized.columns === 120 && resized.rows === 35, 'resize result');
  const in1 = await proposeAndApply(call, 'terminal_input', {
    terminal_id: terminalId,
    text: 'echo TERMINAL_OK',
    keys: ['enter'],
  });
  expect(in1.proposal.preview.payload === 'echo TERMINAL_OK\r', 'terminal preview payload');
  expect(in1.proposal.preview.cwd === join(root, 'sub'), 'terminal preview cwd');
  const read1 = await waitTerminalText(call, terminalId, 0, '\nTERMINAL_OK', 8000);
  expect(read1.text.includes(join(root, 'sub')) || read1.text.includes('TERMINAL_OK'), 'terminal output text');
  expect(read1.text.length < 4000, `terminal output not normalized: ${read1.text.length}`);
  const in2 = await proposeAndApply(call, 'terminal_input', {
    terminal_id: terminalId,
    text: 'echo SECOND_OK',
    keys: ['enter'],
  });
  const read2 = await waitTerminalText(call, terminalId, read1.cursor, '\nSECOND_OK', 8000);
  expect(!read2.text.includes('TERMINAL_OK'), `incremental terminal chunk repeated old text: ${JSON.stringify(read2.text)}`);
  summary.checks.terminal = {
    terminal_id: terminalId,
    cwd: t1.cwd,
    resized: `${resized.columns}x${resized.rows}`,
    first_bytes: Buffer.byteLength(read1.text, 'utf8'),
    second_bytes: Buffer.byteLength(read2.text, 'utf8'),
    incremental: true,
  };

  // Terminal drift: cwd changes between proposal and apply -> conflict, no input sent.
  const driftInput = expectOk(
    await call('terminal_input', { terminal_id: terminalId, text: 'echo STALE', keys: ['enter'] }),
    'terminal drift proposal'
  );
  const cdProp = expectOk(
    await call('terminal_input', { terminal_id: terminalId, text: 'cd ..', keys: ['enter'] }),
    'terminal cd proposal'
  );
  expectOk(await call('approval_apply', { approval_id: cdProp.approval_id }), 'terminal cd apply');
  await sleep(300);
  const driftApply = expectErr(
    await call('approval_apply', { approval_id: driftInput.approval_id }),
    'conflict',
    'terminal drift apply'
  );
  const afterDrift = expectOk(await call('terminal_list'), 'terminal_list after drift');
  expect(afterDrift.terminals[0].cwd === root, `terminal cwd after cd ..: ${afterDrift.terminals[0].cwd}`);
  const readAfterDrift = expectOk(await call('terminal_read', { terminal_id: terminalId, cursor: read2.cursor }), 'terminal_read after drift');
  expect(!readAfterDrift.text.includes('STALE'), 'drifted terminal_input must not send input');
  const escapeTerm = await call('terminal_open', { cwd: '../' });
  expectErr(escapeTerm, 'not_in_project', 'terminal_open escape');
  summary.checks.terminal_drift = { code: driftApply.code, cwd_after_cd: afterDrift.terminals[0].cwd };

  // Record shell pid then close terminal and verify it ended + page gone.
  const pidFile = `.term-pid-${Date.now()}`;
  const pidIn = await proposeAndApply(call, 'terminal_input', {
    terminal_id: terminalId,
    text: `echo $$ > ${pidFile}`,
    keys: ['enter'],
  });
  const pidPath = join(root, pidFile);
  const deadline = Date.now() + 5000;
  while (!existsSync(pidPath)) {
    if (Date.now() > deadline) throw new Error('terminal pid file not written');
    await sleep(100);
  }
  const shellPid = Number(readFileSync(pidPath, 'utf8').trim());
  expect(Number.isInteger(shellPid) && shellPid > 0, `bad shell pid ${shellPid}`);
  const closeProp = expectOk(await call('terminal_close', { terminal_id: terminalId }), 'terminal_close proposal');
  expect(closeProp.preview.terminal_id === terminalId && closeProp.preview.running === true, 'close preview');
  const closeApplied = expectOk(await call('approval_apply', { approval_id: closeProp.approval_id }), 'terminal_close apply');
  expect(closeApplied.result.closed === true, 'close result');
  terminalId = null;
  await sleep(500);
  const listAfterClose = expectOk(await call('terminal_list'), 'terminal_list after close');
  expect(listAfterClose.count === 0, `terminal still listed: ${JSON.stringify(listAfterClose)}`);
  const readClosed = await call('terminal_read', { terminal_id: closeProp.preview.terminal_id });
  expectErr(readClosed, 'not_found', 'terminal_read closed');
  let shellEnded = false;
  try {
    process.kill(shellPid, 0);
    try {
      const stat = readFileSync(`/proc/${shellPid}/stat`, 'utf8');
      shellEnded = /\)\s+Z\s/.test(stat);
    } catch {
      shellEnded = false;
    }
  } catch {
    shellEnded = true;
  }
  try {
    rmSync(pidPath, { force: true });
  } catch {
    /* ignore */
  }
  summary.checks.terminal_close = { shell_pid: shellPid, process_ended: shellEnded, listed_after: listAfterClose.count };
  expect(shellEnded, `terminal shell process ${shellPid} still running after close`);

  // Project switch while a run is active: monitor marks the job interrupted.
  const switchApplied = await proposeAndApply(call, 'run_start', { command_id: cmdId('slow') });
  const switchJobId = switchApplied.result.job_id;
  otherDir = mkdtempSync(join(dirname(root), 'm3-other-'));
  const openedOther = expectOk(await call('builder_open_project', { path: otherDir }), 'open other project');
  expect(openedOther.opened === true && realpathSync(openedOther.root) === realpathSync(otherDir), 'other project open');
  const interrupted = await (async () => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const list = expectOk(await call('jobs_list'), 'jobs_list after switch');
      const job = list.jobs.find((j) => j.job_id === switchJobId);
      if (job && job.state !== 'running') return job;
      if (Date.now() > deadline) throw new Error('job was not marked interrupted after project switch');
      await sleep(100);
    }
  })();
  expect(interrupted.state === 'interrupted', `project switch state ${JSON.stringify(interrupted)}`);
  summary.checks.project_switch_job = { state: interrupted.state, error: interrupted.error };

  // Final status / pending clean.
  const finalStatus = expectOk(await call('builder_status'), 'final status');
  expect(finalStatus.pending_approvals === 0, `pending approvals left: ${finalStatus.pending_approvals}`);
  expect(finalStatus.jobs.active === 0, `active jobs left: ${JSON.stringify(finalStatus.jobs)}`);
  summary.checks.final = { pending: finalStatus.pending_approvals, active_jobs: finalStatus.jobs.active };
  summary.checks.main = 'pass';
} finally {
  await main.close();
  if (otherDir) rmSync(otherDir, { recursive: true, force: true });
  try {
    rmSync(join(root, 'sub'), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

async function waitTerminalTextJob(call, jobId, needle, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let text = '';
  for (;;) {
    const res = expectOk(await call('job_read', { job_id: jobId }), 'job_read early');
    text += res.text ?? '';
    if (text.includes(needle)) return text;
    if (res.state !== 'running' || Date.now() > deadline) return text;
    await sleep(100);
  }
}

console.log(JSON.stringify(summary, null, 2));
