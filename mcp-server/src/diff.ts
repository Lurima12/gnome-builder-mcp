// Line-based unified diff for truthful mutation previews (C3).
// Pure TypeScript; Myers O(ND) diff with context hunks and explicit truncation.

export interface UnifiedDiffOptions {
  oldLabel?: string;
  newLabel?: string;
  context?: number;
  maxLines?: number;
  maxChars?: number;
}

export interface UnifiedDiffResult {
  diff: string;
  lines_added: number;
  lines_removed: number;
  truncated: boolean;
  total_diff_lines: number;
}

interface Op {
  type: 'equal' | 'delete' | 'insert';
  text: string;
  oldNo: number;
  newNo: number;
}

interface RawLine {
  text: string;
  hasNewline: boolean;
}

function splitLines(text: string): RawLine[] {
  if (text.length === 0) return [];
  const out: RawLine[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push({ text: text.slice(start, i), hasNewline: true });
      start = i + 1;
    }
  }
  if (start < text.length) out.push({ text: text.slice(start), hasNewline: false });
  else if (text.length > 0 && text.charCodeAt(text.length - 1) !== 10) {
    out.push({ text: text.slice(start), hasNewline: false });
  }
  return out;
}

function lineKey(line: RawLine): string {
  return line.hasNewline ? `${line.text}\n` : line.text;
}

function myers(a: RawLine[], b: RawLine[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let finalD = 0;
  let done = false;

  for (let d = 0; d <= max && !done; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const idx = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[idx - 1]! < v[idx + 1]!)) x = v[idx + 1]!;
      else x = v[idx - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && lineKey(a[x]!) === lineKey(b[y]!)) {
        x++;
        y++;
      }
      v[idx] = x;
      if (x >= n && y >= m) {
        finalD = d;
        done = true;
        break;
      }
    }
  }

  let x = n;
  let y = m;
  const rev: Array<{ type: Op['type']; line: RawLine }> = [];
  for (let depth = finalD; depth > 0; depth--) {
    const vPrev = trace[depth]!;
    const k = x - y;
    const idx = k + offset;
    let prevK: number;
    if (k === -depth || (k !== depth && vPrev[idx - 1]! < vPrev[idx + 1]!)) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vPrev[prevK + offset]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ type: 'equal', line: a[x - 1]! });
      x--;
      y--;
    }
    if (x === prevX) {
      rev.push({ type: 'insert', line: b[y - 1]! });
      y--;
    } else {
      rev.push({ type: 'delete', line: a[x - 1]! });
      x--;
    }
  }
  while (x > 0) {
    rev.push({ type: 'equal', line: a[x - 1]! });
    x--;
    y--;
  }
  rev.reverse();

  const ops: Op[] = [];
  let oldNo = 1;
  let newNo = 1;
  for (const item of rev) {
    if (item.type === 'equal') {
      ops.push({ type: 'equal', text: item.line.text, oldNo: oldNo++, newNo: newNo++, });
    } else if (item.type === 'delete') {
      ops.push({ type: 'delete', text: item.line.text, oldNo: oldNo++, newNo });
    } else {
      ops.push({ type: 'insert', text: item.line.text, oldNo, newNo: newNo++ });
    }
  }
  return ops;
}

function formatRange(start: number, count: number): string {
  if (count === 0) return `${start},0`;
  if (count === 1) return `${start}`;
  return `${start},${count}`;
}

export function unifiedDiff(oldText: string, newText: string, options: UnifiedDiffOptions = {}): UnifiedDiffResult {
  const context = options.context ?? 3;
  const maxLines = options.maxLines ?? 400;
  const maxChars = options.maxChars ?? 40000;
  const oldLabel = options.oldLabel ?? 'before';
  const newLabel = options.newLabel ?? 'after';
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const ops = myers(oldLines, newLines);

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const op of ops) {
    if (op.type === 'insert') linesAdded++;
    else if (op.type === 'delete') linesRemoved++;
  }
  if (linesAdded === 0 && linesRemoved === 0) {
    return { diff: '', lines_added: 0, lines_removed: 0, truncated: false, total_diff_lines: 0 };
  }

  const changedIdx: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') changedIdx.push(idx);
  });

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else hunks.push({ start, end });
  }

  interface OutputLine {
    text: string;
    marker: string; // '+' | '-' | ' ' for truncation priority
  }
  const all: OutputLine[] = [];
  all.push({ text: `--- a/${oldLabel}`, marker: 'h' });
  all.push({ text: `+++ b/${newLabel}`, marker: 'h' });
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | null = null;
    let firstNew: number | null = null;
    for (const op of slice) {
      if (op.type !== 'insert') {
        if (firstOld === null) firstOld = op.oldNo;
        oldCount++;
      }
      if (op.type !== 'delete') {
        if (firstNew === null) firstNew = op.newNo;
        newCount++;
      }
    }
    oldStart = firstOld ?? slice[0]!.oldNo;
    newStart = firstNew ?? slice[0]!.newNo;
    if (oldCount === 0) oldStart = Math.max(0, oldStart - 1);
    if (newCount === 0) newStart = Math.max(0, newStart - 1);
    all.push({
      text: `@@ -${formatRange(oldStart, oldCount)} +${formatRange(newStart, newCount)} @@`,
      marker: 'h',
    });
    for (const op of slice) {
      if (op.type === 'equal') all.push({ text: ` ${op.text}`, marker: ' ' });
      else if (op.type === 'delete') all.push({ text: `-${op.text}`, marker: '-' });
      else all.push({ text: `+${op.text}`, marker: '+' });
    }
  }

  const totalDiffLines = all.length;
  const truncated = totalDiffLines > maxLines;
  let kept = truncated ? all.slice(0, maxLines) : all;
  let diff = kept.map((l) => l.text).join('\n');
  let charsTruncated = false;
  if (diff.length > maxChars) {
    charsTruncated = true;
    diff = diff.slice(0, maxChars);
    const last = diff.charCodeAt(diff.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) diff = diff.slice(0, -1);
  }
  if (truncated || charsTruncated) {
    diff += '\n... diff truncated (preview_truncated=true) ...';
  }
  return {
    diff,
    lines_added: linesAdded,
    lines_removed: linesRemoved,
    truncated: truncated || charsTruncated,
    total_diff_lines: totalDiffLines,
  };
}
