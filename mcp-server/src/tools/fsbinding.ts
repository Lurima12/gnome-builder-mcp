import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ToolCallError } from '../errors.js';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_READ_CHARS = 262144;

export function insideRoot(root: string, abs: string): boolean {
  if (root === '/') return abs.startsWith('/');
  return abs === root || abs.startsWith(`${root}${sep}`);
}

function realResolve(p: string): string {
  let cur = p;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return p;
      }
      const parent = dirname(cur);
      if (parent === cur) return p;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

export function relPath(root: string, abs: string): string {
  if (abs === root) return '';
  const rel = relative(root, abs);
  return rel.split(sep).join('/');
}

export interface ResolvedPath {
  abs: string;
  lexical: string;
  rel: string;
}

export interface ResolveOptions {
  allowRoot?: boolean;
  mustExist?: boolean;
}

// Server-side C6 guard: lexical containment plus symlink-resolved containment.
export function resolveProjectPath(root: string, input: unknown, opts: ResolveOptions = {}): ResolvedPath {
  if (typeof input !== 'string' || input.length === 0) {
    throw new ToolCallError('invalid_params', 'Path must be a non-empty string.');
  }
  if (input.includes('\0')) throw new ToolCallError('not_in_project', 'Invalid path.');
  const raw = input.startsWith('/') ? input : join(root, input);
  const lexical = resolve(raw);
  if (!insideRoot(root, lexical)) {
    throw new ToolCallError('not_in_project', `Path is outside the active project root: ${input}`);
  }
  const abs = realResolve(lexical);
  if (!insideRoot(root, abs)) {
    throw new ToolCallError('not_in_project', `Path resolves outside the active project root: ${input}`);
  }
  const rel = relPath(root, abs);
  if (!opts.allowRoot && abs === root) {
    throw new ToolCallError('not_found', 'Path must not be the project root.');
  }
  if (opts.mustExist && !existsSync(abs)) {
    throw new ToolCallError('not_found', `Path does not exist: ${rel || '.'}`);
  }
  return { abs, lexical, rel };
}

export function rejectFinalSymlink(lexical: string, rel: string): void {
  try {
    const st = lstatSync(lexical);
    if (st.isSymbolicLink()) {
      throw new ToolCallError('unsupported', `Symlink paths are not supported for file mutations: ${rel || '.'}`);
    }
  } catch (error) {
    if (error instanceof ToolCallError) throw error;
    // ENOENT: destination does not exist yet.
  }
}

export type StatSnapshot =
  | { exists: false }
  | { exists: true; type: 'file' | 'dir' | 'other'; size: number; mtime_ms: number; ino: number };

export function statSnapshot(abs: string): StatSnapshot {
  try {
    const st = statSync(abs);
    const type = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    return { exists: true, type, size: st.size, mtime_ms: st.mtimeMs, ino: st.ino };
  } catch {
    return { exists: false };
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface DiskText {
  text: string;
  bytes: number;
  sha256: string;
  stat: StatSnapshot;
}

export function readDiskText(abs: string, rel: string): DiskText {
  let st;
  try {
    st = statSync(abs);
  } catch {
    throw new ToolCallError('not_found', `File does not exist on disk: ${rel}`);
  }
  if (!st.isFile()) {
    throw new ToolCallError('unsupported', `Not a regular file: ${rel}`);
  }
  if (st.size > MAX_FILE_BYTES) {
    throw new ToolCallError('unsupported', `File is ${st.size} bytes, above the ${MAX_FILE_BYTES}-byte text limit.`);
  }
  let buf: Buffer;
  try {
    buf = readFileSync(abs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolCallError('command_failed', `Cannot read ${rel}: ${message}`);
  }
  if (buf.includes(0)) {
    throw new ToolCallError('unsupported', `Binary file (contains NUL bytes): ${rel}`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new ToolCallError('unsupported', `File is not valid UTF-8 text: ${rel}`);
  }
  return { text, bytes: buf.length, sha256: sha256Hex(buf), stat: statSnapshot(abs) };
}

export function truncatePreview(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let out = text.slice(0, maxChars);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return { text: out, truncated: true };
}
