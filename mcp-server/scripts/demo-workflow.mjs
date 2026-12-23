// End-to-end workflow demo through the MCP stdio client (same protocol OpenCode uses):
// open project -> inspect -> edit/save -> build -> run app -> run check/test ->
// terminal -> git stage/commit.
// Usage: node scripts/demo-workflow.mjs [project-root]
// When no project-root is given, a fresh Meson C project + git repo is created at
// ../m6-demo relative to the repository root.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const entry = join(here, '..', 'dist', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function prepareDemoProject(target) {
  const root = resolve(target);
  if (existsSync(join(root, 'meson.build'))) return root;
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'meson.build'),
    "project('m6-demo', 'c', version: '1.0')\n" +
      "executable('app', 'main.c', install: true)\n" +
      "executable('check', 'check.c', install: false)\n"
  );
  writeFileSync(
    join(root, 'main.c'),
    '#include <stdio.h>\n\nint main(void)\n{\n  printf("demo v1\\n");\n  return 0;\n}\n'
  );
  writeFileSync(
    join(root, 'check.c'),
    '#include <stdio.h>\n\nint main(void)\n{\n  printf("check ok\\n");\n  return 0;\n}\n'
  );
  if (!existsSync(join(root, '.git'))) {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'mcp@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'MCP Demo'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'initial demo'], { cwd: root });
  }
  return root;
}

const projectArg = process.argv[2] ?? join(repoRoot, '..', 'm6-demo');
const root = realpathSync(prepareDemoProject(projectArg));

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'ignore',
  env: {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  },
});
const client = new Client({ name: 'demo-workflow', version: '0.1.0' });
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
function ok(res, label) {
  if (res.isError) throw new Error(`${label} failed: ${JSON.stringify(res.body)}`);
  return res.body;
}
async function apply(call, tool, args, label) {
  const prop = ok(await call(tool, args), `${label} proposal`);
  expect(prop.approval_required === true, `${label} should require approval`);
  const res = ok(await call('approval_apply', { approval_id: prop.approval_id }), `${label} apply`);
  expect(res.applied === true && res.tool === tool, `${label} apply payload`);
  return { prop, result: res.result };
}
async function waitJob(jobId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = ok(await call('jobs_list'), 'jobs_list');
    const job = list.jobs.find((j) => j.job_id === jobId);
    if (!job) throw new Error(`job ${jobId} missing`);
    if (job.state !== 'running') return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timeout (${job.state})`);
    await sleep(100);
  }
}
async function readJob(jobId) {
  let cursor = 0;
  let text = '';
  for (;;) {
    const res = ok(await call('job_read', { job_id: jobId, cursor, max_bytes: 65536 }), 'job_read');
    text += res.text ?? '';
    cursor = res.next_cursor;
    if (res.state !== 'running' && res.eof === true) break;
  }
  return text;
}
const summary = { root, steps: {} };

try {
  // 1. Open and inspect project.
  ok(await call('builder_open_project', { path: root }), 'builder_open_project');
  await sleep(500);
  const status = ok(await call('builder_status'), 'builder_status');
  expect(status.connected === true && realpathSync(status.project.root) === root, `active project mismatch ${JSON.stringify(status.project)}`);
  expect(status.builder_plugin_version === '0.1.0', `plugin version ${status.builder_plugin_version}`);
  const info = ok(await call('project_info'), 'project_info');
  expect(info.project?.root === root || info.root === root || JSON.stringify(info).includes(root), 'project_info root');
  const files = ok(await call('project_files', { depth: 1 }), 'project_files');
  expect(files.entries.some((e) => e.path === 'main.c'), 'project_files missing main.c');
  const opened = ok(await call('file_open', { path: 'main.c' }), 'file_open');
  expect(opened.opened === true, 'file_open result');
  const read = ok(await call('buffer_read', { path: 'main.c' }), 'buffer_read');
  expect(read.text.includes('demo v1'), 'buffer_read initial text');
  summary.steps.open_inspect = { plugin: status.builder_plugin_version, files: files.entries.map((e) => e.path), buffer_id: opened.buffer_id };

  // 2. Edit and save through approval gate.
  const edit = await apply(
    call,
    'buffer_apply_edits',
    {
      path: 'main.c',
      edits: [
        {
          start: { line: 5, column: 11 },
          end: { line: 5, column: 18 },
          expected_text: 'demo v1',
          new_text: 'demo v2',
        },
      ],
    },
    'buffer_apply_edits'
  );
  expect(edit.result.dirty === true && edit.result.content_hash, 'edit dirty/hash');
  const save = await apply(call, 'buffer_save', { path: 'main.c' }, 'buffer_save');
  expect(save.result.dirty === false, 'save dirty=false');
  expect(readFileSync(join(root, 'main.c'), 'utf8').includes('demo v2'), 'save did not write disk');
  summary.steps.edit_save = { dirty_after_edit: edit.result.dirty, dirty_after_save: save.result.dirty };

  // 3. Build.
  const build = await apply(call, 'build_start', { target: 'app' }, 'build_start');
  const buildJob = await waitJob(build.result.job_id);
  expect(buildJob.state === 'succeeded', `build state ${JSON.stringify(buildJob)}`);
  const buildOut = await readJob(build.result.job_id);
  summary.steps.build = { job_id: build.result.job_id, state: buildJob.state, target: buildJob.target, bytes: buildOut.length };

  // 4. Run app and check/test executable.
  const commands = ok(await call('run_commands_list'), 'run_commands_list');
  const checkCmd = commands.commands.find((c) => c.display_name === 'check');
  expect(checkCmd, `check run command missing: ${JSON.stringify(commands.commands.map((c) => c.id))}`);
  const runApp = await apply(call, 'run_start', {}, 'run_start app');
  const appJob = await waitJob(runApp.result.job_id);
  const appOut = await readJob(runApp.result.job_id);
  expect(appJob.state === 'succeeded' && appOut.includes('demo v2'), `app run: ${appJob.state} ${JSON.stringify(appOut)}`);
  const runCheck = await apply(call, 'run_start', { command_id: checkCmd.id }, 'run_start check');
  const checkJob = await waitJob(runCheck.result.job_id);
  const checkOut = await readJob(runCheck.result.job_id);
  expect(checkJob.state === 'succeeded' && checkOut.includes('check ok'), `check run: ${checkJob.state} ${JSON.stringify(checkOut)}`);
  summary.steps.run_test = {
    app: appOut.trim(),
    app_exit: appJob.exit_code,
    check: checkOut.trim(),
    check_exit: checkJob.exit_code,
  };

  // 5. Terminal: open, type, read, close.
  const term = ok(await call('terminal_open', {}), 'terminal_open');
  expect(term.opened === true && term.terminal_id, 'terminal open');
  const input = await apply(
    call,
    'terminal_input',
    { terminal_id: term.terminal_id, text: 'echo TERMINAL_DEMO_OK', keys: ['enter'] },
    'terminal_input'
  );
  expect(input.result.sent === true, 'terminal input sent');
  let termText = '';
  const termDeadline = Date.now() + 10000;
  for (;;) {
    const chunk = ok(await call('terminal_read', { terminal_id: term.terminal_id, cursor: 0 }), 'terminal_read');
    termText = chunk.text ?? '';
    if (termText.includes('TERMINAL_DEMO_OK')) break;
    if (Date.now() > termDeadline) throw new Error(`terminal output missing TERMINAL_DEMO_OK: ${JSON.stringify(termText)}`);
    await sleep(100);
  }
  const closeTerm = await apply(call, 'terminal_close', { terminal_id: term.terminal_id }, 'terminal_close');
  expect(closeTerm.result.closed === true, 'terminal close');
  summary.steps.terminal = { terminal_id: term.terminal_id, cwd: term.cwd, output_has_result: true };

  // 6. Git inspect, stage, commit.
  const gitStatus0 = ok(await call('git_status'), 'git_status');
  expect(gitStatus0.branch === 'main' && gitStatus0.unstaged.some((f) => f.path === 'main.c'), `git status ${JSON.stringify(gitStatus0)}`);
  await apply(call, 'git_stage', { paths: ['main.c'] }, 'git_stage');
  const commit = await apply(call, 'git_commit', { message: 'update demo to v2' }, 'git_commit');
  expect(commit.result.committed === true, 'commit result');
  const log = ok(await call('git_log', { limit: 2 }), 'git_log');
  expect(log.commits[0].subject === 'update demo to v2', `git log latest ${JSON.stringify(log.commits[0])}`);
  summary.steps.git = { branch: gitStatus0.branch, commit: commit.result.commit, subject: log.commits[0].subject };

  const finalStatus = ok(await call('builder_status'), 'final status');
  expect(finalStatus.pending_approvals === 0, `pending approvals ${finalStatus.pending_approvals}`);
  summary.pending = finalStatus.pending_approvals;
  summary.result = 'pass';
} finally {
  await client.close().catch(() => undefined);
}

console.log(JSON.stringify(summary, null, 2));
