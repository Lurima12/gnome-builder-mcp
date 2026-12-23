// Latency baseline for M1 reads: builder_status, buffer_read and diagnostics_get
// measured through stdio MCP client -> D-Bus -> plugin.
// Usage: node scripts/bench-reads.mjs [samples]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'dist', 'index.js');
const samples = Number(process.argv[2] ?? 40);
const sampleFile = process.argv[3] ?? 'PROGRESS.md';

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'ignore',
  env: {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  },
});
const client = new Client({ name: 'bench-reads', version: '0.0.1' });
await client.connect(transport);

// Make sure sampleFile is open so buffer_read exercises the live buffer path.
await client.callTool({ name: 'file_open', arguments: { path: sampleFile } });

const cases = [
  { tool: 'builder_status', args: {} },
  {
    tool: 'buffer_read',
    args: { path: sampleFile, start: { line: 1, column: 1 }, end: { line: 1, column: 7 } },
  },
  { tool: 'diagnostics_get', args: { path: sampleFile } },
];

const round = (n) => Math.round(n * 10) / 10;
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

const report = [];
for (const bench of cases) {
  const timings = [];
  let last = null;
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    const res = await client.callTool({ name: bench.tool, arguments: bench.args });
    timings.push(performance.now() - t0);
    last = res;
  }
  if (last?.isError) throw new Error(`${bench.tool} failed: ${last.content?.[0]?.text}`);
  const warm = timings.slice(5);
  const sorted = [...warm].sort((a, b) => a - b);
  report.push({
    tool: bench.tool,
    samples: timings.length,
    used: warm.length,
    min_ms: round(sorted[0]),
    median_ms: round(pct(sorted, 50)),
    p95_ms: round(pct(sorted, 95)),
    max_ms: round(sorted[sorted.length - 1]),
  });
}
await client.close();
console.log(JSON.stringify(report, null, 2));
