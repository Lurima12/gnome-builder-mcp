// C9/C10/C11 lifecycle check: plugin install/uninstall idempotence, plugin missing,
// wrong ABI, Builder closed, and recovery without restarting the MCP server.
// Usage: node scripts/smoke-lifecycle.mjs [project-root]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const entry = join(here, '..', 'dist', 'index.js');
const project = resolve(process.argv[2] ?? join(repoRoot, '..', 'm6-demo'));
const pluginDir = join(process.env.HOME ?? '', '.var/app/org.gnome.Builder/data/gnome-builder/plugins/builder-mcp');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanEnv = {
  HOME: process.env.HOME ?? '',
  PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  ...(process.env.DBUS_SESSION_BUS_ADDRESS
    ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }
    : {}),
};

function sh(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', env: cleanEnv });
}
function killBuilder() {
  try {
    sh('flatpak', ['kill', 'org.gnome.Builder']);
  } catch {
    /* already stopped */
  }
}
function startBuilder() {
  const child = spawn('flatpak', ['run', 'org.gnome.Builder', '--project', project], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...cleanEnv },
  });
  child.unref();
}
function install() {
  return sh('bash', [join(repoRoot, 'scripts/install.sh')]);
}
function uninstall() {
  return sh('bash', [join(repoRoot, 'scripts/uninstall.sh')]);
}

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'ignore',
  env: {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  },
});
const client = new Client({ name: 'smoke-lifecycle', version: '0.1.0' });
await client.connect(transport);
const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.type === 'text' ? res.content[0].text : '';
  return { isError: res.isError === true, body: text ? JSON.parse(text) : null };
};
async function status() {
  return (await call('builder_status')).body;
}
async function waitConnected(want, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await status();
    if (last.connected === want) return last;
    if (Date.now() > deadline) throw new Error(`status did not become connected=${want}: ${JSON.stringify(last)}`);
    await sleep(500);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(`ASSERT: ${message}`);
}

const summary = { project, plugin_dir: pluginDir, steps: {} };
let failed = false;
try {
  // 1. Uninstall is idempotent; Builder starts without plugin -> not_connected.
  killBuilder();
  const u1 = uninstall();
  const u2 = uninstall();
  expect(/Removed/.test(u1) && /already absent/.test(u2), `uninstall idempotence: ${u1} | ${u2}`);
  startBuilder();
  await sleep(6500);
  const missing = await waitConnected(false, 8000);
  expect(missing.error?.code === 'not_connected', `plugin missing error: ${JSON.stringify(missing)}`);
  summary.steps.plugin_missing = { connected: missing.connected, code: missing.error?.code };

  // 2. Install is idempotent; restart Builder -> plugin 0.1.0 loaded on same MCP server.
  install();
  install();
  killBuilder();
  startBuilder();
  const loaded = await waitConnected(true, 20000);
  expect(loaded.builder_plugin_version === '0.1.0' && loaded.bridge_protocol === 1, `loaded status ${JSON.stringify(loaded)}`);
  summary.steps.install_reload = { plugin: loaded.builder_plugin_version, protocol: loaded.bridge_protocol };

  // 3. Wrong ABI plugin metadata -> plugin rejected -> not_connected; reinstall restores.
  killBuilder();
  const pluginFile = join(pluginDir, 'builder-mcp.plugin');
  writeFileSync(pluginFile, readFileSync(pluginFile, 'utf8').replace('X-Builder-ABI=50', 'X-Builder-ABI=51'));
  startBuilder();
  await sleep(6500);
  const wrongAbi = await waitConnected(false, 8000);
  expect(wrongAbi.error?.code === 'not_connected', `wrong ABI error: ${JSON.stringify(wrongAbi)}`);
  summary.steps.wrong_abi = { connected: wrongAbi.connected, code: wrongAbi.error?.code };
  install();
  killBuilder();
  startBuilder();
  const restored = await waitConnected(true, 20000);
  expect(restored.builder_plugin_version === '0.1.0', `restored plugin ${JSON.stringify(restored)}`);
  summary.steps.abi_restore = { plugin: restored.builder_plugin_version };

  // 4. Builder closed -> not_connected; builder_open_project starts it and recovers on the same server.
  killBuilder();
  await sleep(1500);
  const closed = await waitConnected(false, 5000);
  expect(closed.error?.code === 'not_connected', `closed error: ${JSON.stringify(closed)}`);
  summary.steps.closed = { connected: closed.connected, code: closed.error?.code };
  const opened = await call('builder_open_project', { path: project });
  expect(opened.isError === false && opened.body.opened === true, `open project after closed: ${JSON.stringify(opened.body)}`);
  const recovered = await waitConnected(true, 10000);
  expect(recovered.connected === true && recovered.builder_plugin_version === '0.1.0', `recovered ${JSON.stringify(recovered)}`);
  summary.steps.recovered_same_server = { started_builder: opened.body.started_builder === true, plugin: recovered.builder_plugin_version };
  summary.result = 'pass';
} catch (error) {
  failed = true;
  summary.result = 'fail';
  summary.error = String(error?.message ?? error);
} finally {
  // Always leave plugin installed and Builder running on the project.
  try {
    install();
  } catch {
    /* ignore */
  }
  killBuilder();
  startBuilder();
  await sleep(5000);
  await client.close().catch(() => undefined);
}

console.log(JSON.stringify(summary, null, 2));
if (failed) process.exit(1);
