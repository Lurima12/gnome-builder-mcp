// Baseline latency for the MCP tool `builder_status` (round trip over stdio -> D-Bus -> plugin).
// Usage: node scripts/bench-status.mjs [samples]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const samples = Number(process.argv[2] ?? 40);

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'ignore',
  env: { ...getDefaultEnvironment(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}` },
});
const client = new Client({ name: 'bench-status', version: '0.0.1' });
await client.connect(transport);

const timings = [];
let last = '';
for (let i = 0; i < samples; i++) {
  const t0 = performance.now();
  const res = await client.callTool({ name: 'builder_status', arguments: {} });
  timings.push(performance.now() - t0);
  last = res.content?.[0]?.type === 'text' ? res.content[0].text : '';
}
await client.close();

const warm = timings.slice(5);
const sorted = [...warm].sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const round = (n) => Math.round(n * 10) / 10;
const connected = JSON.parse(last).connected;
console.log(JSON.stringify({
  tool: 'builder_status',
  connected,
  samples: timings.length,
  used: warm.length,
  min_ms: round(sorted[0]),
  median_ms: round(pct(50)),
  p95_ms: round(pct(95)),
  max_ms: round(sorted[sorted.length - 1]),
}));
