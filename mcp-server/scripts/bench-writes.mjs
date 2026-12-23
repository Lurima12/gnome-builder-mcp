// Latency baseline for M2 writes: buffer_apply_edits measured through stdio
// MCP client -> D-Bus -> plugin, both client-mode direct execution and the
// default server-mode proposal + approval_apply pair.
// Usage: node scripts/bench-writes.mjs [samples]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const samples = Number(process.argv[2] ?? 40);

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
  const client = new Client({ name: 'bench-writes', version: '0.0.1' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.type === 'text' ? res.content[0].text : '';
    const body = text ? JSON.parse(text) : null;
    if (res.isError) throw new Error(`${name} failed: ${JSON.stringify(body)}`);
    return body;
  };
  return { client, call };
}

const round = (n) => Math.round(n * 10) / 10;
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
function stats(timings) {
  const warm = timings.slice(5);
  const sorted = [...warm].sort((a, b) => a - b);
  return {
    samples: timings.length,
    used: warm.length,
    min_ms: round(sorted[0]),
    median_ms: round(pct(sorted, 50)),
    p95_ms: round(pct(sorted, 95)),
    max_ms: round(sorted[sorted.length - 1]),
  };
}
function edit(current) {
  const next = current === 'A' ? 'B' : 'A';
  return {
    args: {
      edits: [
        {
          start: { line: 1, column: 1 },
          end: { line: 1, column: 2 },
          expected_text: current,
          new_text: next,
        },
      ],
    },
    next,
  };
}

// Discover project root and create scratch file using the client-mode connection.
const clientConn = await connect({ BUILDER_MCP_CONFIRM: 'client' });
const scratchRel = `m2bench-${Date.now()}.txt`;
let scratchAbs = null;
let current = 'A';
const report = {};
try {
  const info = await clientConn.call('project_info', {});
  scratchAbs = join(realpathSync(info.root), scratchRel);
  writeFileSync(scratchAbs, 'A\n', 'utf8');
  await clientConn.call('file_open', { path: scratchRel });

  const direct = [];
  for (let i = 0; i < samples; i++) {
    const e = edit(current);
    const t0 = performance.now();
    const res = await clientConn.call('buffer_apply_edits', { path: scratchRel, ...e.args });
    direct.push(performance.now() - t0);
    if (res.applied !== true) throw new Error(`direct edit not applied: ${JSON.stringify(res)}`);
    current = e.next;
  }
  report.client_mode_direct = { tool: 'buffer_apply_edits', ...stats(direct) };
} finally {
  await clientConn.client.close().catch(() => undefined);
}

const serverConn = await connect();
try {
  await serverConn.call('file_open', { path: scratchRel });
  const pair = [];
  const applyOnly = [];
  const proposeOnly = [];
  for (let i = 0; i < samples; i++) {
    const e = edit(current);
    const t0 = performance.now();
    const proposal = await serverConn.call('buffer_apply_edits', { path: scratchRel, ...e.args });
    const t1 = performance.now();
    if (proposal.approval_required !== true) {
      throw new Error(`expected approval_required: ${JSON.stringify(proposal)}`);
    }
    const applied = await serverConn.call('approval_apply', { approval_id: proposal.approval_id });
    const t2 = performance.now();
    if (applied.applied !== true) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
    proposeOnly.push(t1 - t0);
    applyOnly.push(t2 - t1);
    pair.push(t2 - t0);
    current = e.next;
  }
  report.server_mode = {
    tool: 'buffer_apply_edits+approval_apply',
    pair: stats(pair),
    propose: stats(proposeOnly),
    apply: stats(applyOnly),
  };
  // Close the scratch buffer through the same approval flow.
  const closeProp = await serverConn.call('buffer_close', { path: scratchRel });
  await serverConn.call('approval_apply', { approval_id: closeProp.approval_id });
} finally {
  await serverConn.client.close().catch(() => undefined);
  if (scratchAbs) {
    try {
      rmSync(scratchAbs, { force: true });
    } catch {
      /* ignore */
    }
  }
}
console.log(JSON.stringify(report, null, 2));
