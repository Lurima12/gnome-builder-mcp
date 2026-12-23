// Live R1 check: open a project through the MCP server, starting Builder when it is closed.
// Close Builder first: flatpak kill org.gnome.Builder
// Usage: node scripts/smoke-open-project.mjs [project-dir]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const projectDir = resolve(process.argv[2] ?? join(here, '..', '..'));

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'inherit',
  env: {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  },
});
const client = new Client({ name: 'smoke-open-project', version: '0.0.1' });
await client.connect(transport);

const t0 = Date.now();
const res = await client.callTool({ name: 'builder_open_project', arguments: { path: projectDir } });
const elapsed = Date.now() - t0;
const body = JSON.parse(res.content?.[0]?.text ?? 'null');
await client.close();

console.log(JSON.stringify({ elapsed_ms: elapsed, is_error: res.isError === true, body }, null, 2));
if (res.isError) process.exit(1);
