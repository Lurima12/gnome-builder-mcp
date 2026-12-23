import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalEngine } from '../src/approval.js';
import { ToolCallError } from '../src/errors.js';
import { unifiedDiff } from '../src/diff.js';

test('approval engine is single-use with TTL expiry, list and clear', () => {
  let clock = 1_000_000;
  const engine = new ApprovalEngine(120_000, () => clock);

  const rec = engine.propose({ tool: 'demo', params: { a: 1 }, preview: { p: 'v' }, binding: { b: 2 } });
  assert.equal(engine.pendingCount(), 1);
  assert.equal(engine.list().length, 1);
  assert.equal(engine.list()[0]!.tool, 'demo');
  assert.equal(rec.expires_at, new Date(clock + 120_000).toISOString());

  const taken = engine.take(rec.approval_id);
  assert.equal(taken.tool, 'demo');
  assert.equal(engine.pendingCount(), 0);
  assert.throws(
    () => engine.take(rec.approval_id),
    (err: unknown) => err instanceof ToolCallError && err.code === 'not_found'
  );

  const rec2 = engine.propose({ tool: 'demo', params: {}, preview: null, binding: {} });
  clock += 120_001;
  assert.throws(
    () => engine.take(rec2.approval_id),
    (err: unknown) => err instanceof ToolCallError && err.code === 'approval_expired'
  );
  assert.equal(engine.pendingCount(), 0);
  assert.deepEqual(engine.list(), []);

  const rec3 = engine.propose({ tool: 'demo', params: {}, preview: null, binding: {} });
  const discarded = engine.discard(rec3.approval_id);
  assert.equal(discarded.approval_id, rec3.approval_id);
  assert.equal(engine.pendingCount(), 0);
  assert.throws(
    () => engine.discard(rec3.approval_id),
    (err: unknown) => err instanceof ToolCallError && err.code === 'not_found'
  );

  engine.propose({ tool: 'x', params: {}, preview: null, binding: {} });
  engine.clear();
  assert.equal(engine.pendingCount(), 0);
});

test('unified diff is truthful, counts changes and flags truncation', () => {
  const small = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', { oldLabel: 'f', newLabel: 'f' });
  assert.equal(small.lines_added, 1);
  assert.equal(small.lines_removed, 1);
  assert.equal(small.truncated, false);
  assert.match(small.diff, /--- a\/f/);
  assert.match(small.diff, /-b/);
  assert.match(small.diff, /\+B/);

  const same = unifiedDiff('a\n', 'a\n');
  assert.equal(same.diff, '');
  assert.equal(same.lines_added, 0);

  const oldLong = Array.from({ length: 200 }, (_, i) => `old-${i}`).join('\n') + '\n';
  const newLong = Array.from({ length: 200 }, (_, i) => `new-${i}`).join('\n') + '\n';
  const big = unifiedDiff(oldLong, newLong, { maxLines: 20 });
  assert.equal(big.truncated, true);
  assert.match(big.diff, /preview_truncated=true/);
  assert.equal(big.lines_added, 200);
  assert.equal(big.lines_removed, 200);
});
