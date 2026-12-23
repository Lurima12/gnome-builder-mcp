// Live smoke for the M1 read-only core: drives the built MCP server over stdio
// against a running Builder with a project open.
// Usage: node scripts/smoke-reads.mjs [project-file]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const sampleFile = process.argv[2] ?? 'PROGRESS.md';

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'inherit',
  env: {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  },
});
const client = new Client({ name: 'smoke-reads', version: '0.0.1' });
await client.connect(transport);

async function tool(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content ?? [];
  const text = content[0]?.type === 'text' ? content[0].text : '';
  const body = text ? JSON.parse(text) : null;
  if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(body)}`);
  return body;
}

const results = {};
results.listTools = (await client.listTools()).tools.map((t) => t.name).sort();
results.status = await tool('builder_status');
results.project = await tool('project_info');
results.files = await tool('project_files', { depth: 1, glob: '*.md' });
results.open = await tool('file_open', { path: sampleFile, line: 1, column: 1 });
results.workbench = await tool('workbench_state');
results.focus = await tool('workbench_focus', { target_id: results.open.active_page_id });
results.buffers = await tool('buffer_list');
results.read = await tool('buffer_read', {
  path: sampleFile,
  start: { line: 1, column: 1 },
  end: { line: 1, column: 7 },
});
results.diskRead = await tool('buffer_read', { path: 'AGENTS.md', start: { line: 1, column: 1 }, end: { line: 1, column: 7 } });
results.diag = await tool('diagnostics_get', { path: sampleFile, wait_ms: 0 });
results.diagAll = await tool('diagnostics_get');

// Scope checks (C6): must fail with not_in_project.
results.escapeRel = await client.callTool({ name: 'buffer_read', arguments: { path: '../AGENTS.md' } });
results.escapeAbs = await client.callTool({ name: 'buffer_read', arguments: { path: '/etc/hostname' } });

await client.close();

const summary = {
  tools: results.listTools.length,
  connected: results.status.connected,
  project: results.project.name,
  files: results.files.count,
  opened: results.open.opened,
  active_page: results.workbench.active_page_id,
  focused: results.focus.focused,
  buffers: results.buffers.count,
  read: { source: results.read.source, path: results.read.path, text: results.read.text },
  diskRead: { source: results.diskRead.source, text: results.diskRead.text },
  diagnostics: { scope: results.diag.scope, count: results.diag.count },
  diagnosticsAll: { scope: results.diagAll.scope, count: results.diagAll.count },
  escapeRel: JSON.parse(results.escapeRel.content[0].text).code,
  escapeAbs: JSON.parse(results.escapeAbs.content[0].text).code,
};
console.log(JSON.stringify(summary, null, 2));
