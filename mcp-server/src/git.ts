import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ToolCallError } from './errors.js';
import { insideRoot, relPath, resolveProjectPath, sha256Hex } from './tools/fsbinding.js';

const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface GitRunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  truncated: boolean;
}

export interface GitRunOptions {
  maxBytes?: number;
  timeoutMs?: number;
  allowFailure?: boolean;
}

export async function runGit(root: string, args: string[], options: GitRunOptions = {}): Promise<GitRunResult> {
  const maxBytes = options.maxBytes ?? MAX_GIT_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? 20000;
  return await new Promise<GitRunResult>((resolve, reject) => {
    let child;
    try {
      child = spawn('git', args, {
        cwd: root,
        env: {
          ...process.env,
          LC_ALL: 'C',
          LANG: 'C',
          GIT_TERMINAL_PROMPT: '0',
          GIT_PAGER: 'cat',
          GIT_EDITOR: 'true',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(new ToolCallError('command_failed', `Could not run git: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - outBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      outChunks.push(slice);
      outBytes += slice.length;
      if (slice.length < chunk.length) {
        truncated = true;
        killChild();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= 65536) return;
      const remaining = 65536 - errBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      errChunks.push(slice);
      errBytes += slice.length;
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ToolCallError('command_failed', `Could not run git: ${error.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (timedOut) {
        reject(new ToolCallError('timeout', `git ${args.join(' ')} timed out after ${timeoutMs} ms.`));
        return;
      }
      if (code !== 0 && !options.allowFailure) {
        const detail = (stderr || stdout).trim().slice(0, 800);
        if (/not a git repository/i.test(detail)) {
          reject(new ToolCallError('not_found', `Not a git repository: ${detail}`));
          return;
        }
        reject(
          new ToolCallError('command_failed', `git ${args[0] ?? ''} failed (exit ${code}): ${detail}`, {
            args,
            exit_code: code,
          })
        );
        return;
      }
      resolve({ stdout, stderr, code, truncated });
    });
  });
}

export interface GitContext {
  root: string;
  topLevel: string;
  prefix: string;
}

export async function requireGitContext(root: string): Promise<GitContext> {
  const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    throw new ToolCallError('not_found', `No git work tree found for project root: ${root}`);
  }
  const top = await runGit(root, ['rev-parse', '--show-toplevel']);
  const topLevel = top.stdout.trim();
  const prefixRes = await runGit(root, ['rev-parse', '--show-prefix']);
  const prefix = prefixRes.stdout.trim();
  return { root, topLevel, prefix };
}

export function toRepoPath(git: GitContext, rel: string): string {
  return git.prefix ? `${git.prefix}${rel}` : rel;
}

function fromRepoPath(git: GitContext, repoPath: string): string | null {
  if (!git.prefix) return repoPath;
  if (!repoPath.startsWith(git.prefix)) return null;
  return repoPath.slice(git.prefix.length);
}

interface StatusEntry {
  xy: string;
  path: string;
}

function parsePorcelainStatus(git: GitContext, stdout: string): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.startsWith('## ')) continue;
    if (part.length < 4) continue;
    const xy = part.slice(0, 2);
    let path = part.slice(3);
    // Renames/copies in -z mode are followed by the original path entry.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1;
    }
    const rel = fromRepoPath(git, path);
    if (rel === null) continue;
    entries.push({ xy, path: rel });
  }
  return entries;
}

export interface GitStatusResult {
  root: string;
  top_level: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  unborn: boolean;
  clean: boolean;
  staged: Array<{ path: string; status: string }>;
  unstaged: Array<{ path: string; status: string }>;
  untracked: string[];
  conflicted: Array<{ path: string; status: string }>;
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number };
}

function parseStatusHeader(line: string): {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  unborn: boolean;
} {
  const out = {
    branch: null as string | null,
    upstream: null as string | null,
    ahead: 0,
    behind: 0,
    detached: false,
    unborn: false,
  };
  let text = line.slice(3).trim();
  if (text === 'HEAD (no branch)') {
    out.detached = true;
    return out;
  }
  if (text.startsWith('No commits yet on ')) {
    out.unborn = true;
    out.branch = text.slice('No commits yet on '.length).trim();
    return out;
  }
  const bracketIdx = text.indexOf(' [');
  if (bracketIdx >= 0) {
    const track = text.slice(bracketIdx + 2).replace(/\]$/, '');
    const ahead = /ahead (\d+)/.exec(track);
    const behind = /behind (\d+)/.exec(track);
    if (ahead) out.ahead = Number(ahead[1]);
    if (behind) out.behind = Number(behind[1]);
    text = text.slice(0, bracketIdx);
  }
  const dots = text.indexOf('...');
  if (dots >= 0) {
    out.branch = text.slice(0, dots);
    out.upstream = text.slice(dots + 3);
  } else {
    out.branch = text;
  }
  if (out.branch === 'HEAD') {
    out.detached = true;
    out.branch = null;
  }
  return out;
}

export async function gitStatus(root: string): Promise<GitStatusResult> {
  const git = await requireGitContext(root);
  const raw = await runGit(git.root, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '-b', '--untracked-files=all', '--', '.']);
  return parseGitStatus(git, raw.stdout);
}

function parseGitStatus(git: GitContext, stdout: string): GitStatusResult {
  const entries = parsePorcelainStatus(git, stdout);
  let header = parseStatusHeader(stdout.split('\0')[0] ?? '##');
  if (git.prefix) {
    // Header is branch info only; path filtering already applied by fromRepoPath.
  }
  if (!header.branch && !header.detached) {
    // -b with pathspec can omit the branch line when no changes exist? fallback read HEAD.
    header = { ...header };
  }
  const staged: Array<{ path: string; status: string }> = [];
  const unstaged: Array<{ path: string; status: string }> = [];
  const untracked: string[] = [];
  const conflicted: Array<{ path: string; status: string }> = [];
  for (const entry of entries) {
    const xy = entry.xy;
    const x = xy[0] ?? ' ';
    const y = xy[1] ?? ' ';
    const code = x === '?' && y === '?' ? 'untracked' : xy.trim();
    if (x === '?' && y === '?') {
      untracked.push(entry.path);
    } else if (x === '!' || y === '!') {
      continue;
    } else if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') {
      conflicted.push({ path: entry.path, status: code });
    } else {
      if (x !== ' ') staged.push({ path: entry.path, status: x });
      if (y !== ' ') unstaged.push({ path: entry.path, status: y });
    }
  }
  return {
    root: git.root,
    top_level: git.topLevel,
    branch: header.branch,
    upstream: header.upstream,
    ahead: header.ahead,
    behind: header.behind,
    detached: header.detached,
    unborn: header.unborn,
    clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0 && conflicted.length === 0,
    staged,
    unstaged,
    untracked,
    conflicted,
    counts: {
      staged: staged.length,
      unstaged: unstaged.length,
      untracked: untracked.length,
      conflicted: conflicted.length,
    },
  };
}

export async function gitDiff(
  root: string,
  params: { path?: string; staged?: boolean }
): Promise<Record<string, unknown>> {
  const git = await requireGitContext(root);
  let rel: string | null = null;
  if (params.path !== undefined) {
    rel = resolveProjectPath(root, params.path, { mustExist: false }).rel;
  }
  const staged = params.staged === true;
  const args = ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff'];
  if (staged) args.push('--cached');
  if (rel !== null) args.push('--', toRepoPath(git, rel));
  else if (git.prefix) args.push('--', git.prefix);
  const res = await runGit(git.root, args);
  return {
    root: git.root,
    path: rel,
    staged,
    diff: res.stdout,
    truncated: res.truncated,
    bytes: Buffer.byteLength(res.stdout, 'utf8'),
  };
}

export async function gitLog(
  root: string,
  params: { limit?: number; path?: string }
): Promise<Record<string, unknown>> {
  const git = await requireGitContext(root);
  const limit = params.limit ?? 20;
  let rel: string | null = null;
  if (params.path !== undefined) {
    rel = resolveProjectPath(root, params.path, { mustExist: false }).rel;
  }
  const args = [
    'log',
    '--format=%H%x00%h%x00%an%x00%ae%x00%aI%x00%s%x1e',
    '-n',
    String(limit),
  ];
  if (rel !== null) args.push('--', toRepoPath(git, rel));
  else if (git.prefix) args.push('--', git.prefix);
  const res = await runGit(git.root, args, { allowFailure: true });
  if (res.code !== 0) {
    const msg = (res.stderr || res.stdout).trim();
    if (/does not have any commits yet|unknown revision|bad default revision/i.test(msg)) {
      return { root: git.root, limit, path: rel, count: 0, commits: [] };
    }
    throw new ToolCallError('command_failed', `git log failed: ${msg.slice(0, 500)}`);
  }
  const commits = res.stdout
    .split('\x1e')
    .map((rec) => rec.trim())
    .filter((rec) => rec.length > 0)
    .map((rec) => {
      const fields = rec.split('\x00');
      return {
        hash: fields[0] ?? '',
        short_hash: fields[1] ?? '',
        author_name: fields[2] ?? '',
        author_email: fields[3] ?? '',
        date: fields[4] ?? '',
        subject: fields[5] ?? '',
      };
    });
  return { root: git.root, limit, path: rel, count: commits.length, commits };
}

export async function gitBranches(root: string): Promise<Record<string, unknown>> {
  const git = await requireGitContext(root);
  const localRes = await runGit(git.root, [
    'for-each-ref',
    '--format=%(HEAD)%00%(refname:short)%00%(upstream:short)%00%(upstream:track,nobracket)',
    'refs/heads',
  ]);
  const local: Array<Record<string, unknown>> = [];
  let current: string | null = null;
  for (const line of localRes.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [head, name, upstream, track] = line.split('\x00');
    const isCurrent = head === '*';
    if (isCurrent && name) current = name;
    let ahead = 0;
    let behind = 0;
    if (track) {
      const a = /ahead (\d+)/.exec(track);
      const b = /behind (\d+)/.exec(track);
      if (a) ahead = Number(a[1]);
      if (b) behind = Number(b[1]);
    }
    local.push({
      name: name ?? '',
      current: isCurrent,
      upstream: upstream && upstream.length > 0 ? upstream : null,
      track: track && track.length > 0 ? track : null,
      ahead,
      behind,
    });
  }
  const remoteRes = await runGit(git.root, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/remotes',
  ]);
  const remotes = remoteRes.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith('/HEAD'));
  let detached = false;
  try {
    const head = await runGit(git.root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    detached = head.code === 0 && head.stdout.trim() === 'HEAD';
  } catch {
    detached = false;
  }
  return { root: git.root, current, detached, local, remotes };
}

export interface FileSnapshot {
  path: string;
  exists: boolean;
  type: 'file' | 'dir' | 'other' | 'missing';
  size: number | null;
  mtime_ms: number | null;
  sha256: string | null;
}

export function fileSnapshot(root: string, rel: string): FileSnapshot {
  const resolved = resolveProjectPath(root, rel, { mustExist: false });
  try {
    const st = statSync(resolved.abs);
    const type = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    let sha: string | null = null;
    if (type === 'file' && st.size <= 2 * 1024 * 1024) {
      try {
        sha = sha256Hex(readFileSync(resolved.abs));
      } catch {
        sha = null;
      }
    }
    return { path: resolved.rel, exists: true, type, size: st.size, mtime_ms: st.mtimeMs, sha256: sha };
  } catch {
    return { path: resolved.rel, exists: false, type: 'missing', size: null, mtime_ms: null, sha256: null };
  }
}

function validateRelPaths(root: string, paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new ToolCallError('invalid_params', 'paths must be a non-empty array of project-relative paths.');
  }
  if (paths.length > 200) {
    throw new ToolCallError('invalid_params', 'paths must contain at most 200 entries.');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (typeof p !== 'string' || p.length === 0) {
      throw new ToolCallError('invalid_params', 'Each path must be a non-empty string.');
    }
    if (p.startsWith('-')) throw new ToolCallError('invalid_params', `Path must not start with '-': ${p}`);
    const resolved = resolveProjectPath(root, p, { mustExist: false });
    if (!resolved.rel) throw new ToolCallError('invalid_params', 'Path must not be the project root.');
    if (!seen.has(resolved.rel)) {
      seen.add(resolved.rel);
      out.push(resolved.rel);
    }
  }
  return out;
}

async function headHash(git: GitContext): Promise<string | null> {
  const res = await runGit(git.root, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  if (res.code !== 0) return null;
  const value = res.stdout.trim();
  return value.length > 0 ? value : null;
}

async function scopedStatusSnapshot(git: GitContext, relPaths: string[]): Promise<{
  head: string | null;
  entries: Array<{ path: string; xy: string }>;
}> {
  const head = await headHash(git);
  const args = ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--'];
  for (const rel of relPaths) args.push(toRepoPath(git, rel));
  const res = await runGit(git.root, args);
  const entries = parsePorcelainStatus(git, res.stdout).map((e) => ({ path: e.path, xy: e.xy }));
  return { head, entries };
}

export interface StagePlan {
  root: string;
  git: GitContext;
  paths: string[];
  preview: Record<string, unknown>;
  binding: Record<string, unknown>;
  execute: () => Promise<unknown>;
}

export async function planStage(root: string, rawPaths: unknown, unstage: boolean): Promise<StagePlan> {
  const git = await requireGitContext(root);
  const paths = validateRelPaths(root, rawPaths);
  const snap = await scopedStatusSnapshot(git, paths);
  const files = paths.map((p) => fileSnapshot(root, p));
  const preview = {
    tool: unstage ? 'git_unstage' : 'git_stage',
    project_root: root,
    cwd: root,
    paths,
    command: ['git', unstage ? 'reset' : 'add', '--', ...paths],
    head: snap.head,
    status: snap.entries,
    note: unstage
      ? 'Unstages the selected paths from the index; working-tree files are unchanged.'
      : 'Stages the current contents of the selected paths.',
  };
  const binding = {
    project_root: root,
    paths,
    head: snap.head,
    status: snap.entries,
    files,
  };
  return {
    root,
    git,
    paths,
    preview,
    binding,
    execute: async () => {
      const repoPaths = paths.map((p) => toRepoPath(git, p));
      const args = unstage
        ? ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', ...repoPaths]
        : ['--literal-pathspecs', 'add', '--', ...repoPaths];
      if (unstage && snap.head === null) {
        await runGit(git.root, [
          '--literal-pathspecs',
          'rm',
          '--cached',
          '-r',
          '-q',
          '--ignore-unmatch',
          '--',
          ...repoPaths,
        ]);
      } else {
        await runGit(git.root, args);
      }
      return {
        staged: !unstage,
        unstaged: unstage,
        paths,
        status: await gitStatus(root),
      };
    },
  };
}

async function stagedSummary(git: GitContext): Promise<{
  files: Array<{ path: string; status: string }>;
  filesForBinding: Array<{ path: string; status: string }>;
  shortstat: string;
  diffSha: string;
}> {
  const statusRaw = await runGit(git.root, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=no', '--', '.']);
  const entries = parsePorcelainStatus(git, statusRaw.stdout);
  const files = entries
    .filter((e) => {
      const x = e.xy[0] ?? ' ';
      return x !== ' ' && x !== '?' && x !== '!' && x !== 'U' && e.xy[1] !== 'U' && e.xy !== 'AA' && e.xy !== 'DD';
    })
    .map((e) => ({ path: e.path, status: (e.xy[0] ?? '').trim() }));
  const diffRes = await runGit(git.root, ['--literal-pathspecs', 'diff', '--cached', '--no-color', '--no-ext-diff', '--', git.prefix || '.']);
  const shortstatRes = await runGit(git.root, ['--literal-pathspecs', 'diff', '--cached', '--shortstat', '--', git.prefix || '.']);
  return {
    files,
    filesForBinding: files,
    shortstat: shortstatRes.stdout.trim(),
    diffSha: sha256Hex(diffRes.stdout),
  };
}

export interface CommitPlan {
  preview: Record<string, unknown>;
  binding: Record<string, unknown>;
  execute: () => Promise<unknown>;
}

export async function planCommit(root: string, message: unknown): Promise<CommitPlan> {
  if (typeof message !== 'string' || message.trim().length === 0 || message.length > 2000) {
    throw new ToolCallError('invalid_params', 'message must be a non-empty string (max 2000 chars).');
  }
  const git = await requireGitContext(root);
  const head = await headHash(git);
  const summary = await stagedSummary(git);
  if (summary.files.length === 0) {
    throw new ToolCallError('conflict', 'Nothing is staged to commit. Stage changes first with git_stage.');
  }
  const preview = {
    tool: 'git_commit',
    project_root: root,
    cwd: root,
    message,
    head,
    staged: summary.files,
    shortstat: summary.shortstat,
    command: ['git', 'commit', '-m', message],
  };
  const binding = {
    project_root: root,
    message,
    head,
    staged: summary.filesForBinding,
    diff_sha256: summary.diffSha,
  };
  return {
    preview,
    binding,
    execute: async () => {
      const res = await runGit(git.root, ['commit', '-m', message], { allowFailure: true, timeoutMs: 60000 });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout).trim();
        if (/nothing to commit|no changes added/i.test(detail)) {
          throw new ToolCallError('conflict', 'Nothing is staged to commit.');
        }
        throw new ToolCallError('command_failed', `git commit failed: ${detail.slice(0, 800)}`);
      }
      const newHead = await headHash(git);
      return {
        committed: true,
        message,
        commit: newHead,
        shortstat: summary.shortstat,
        output: (res.stdout || res.stderr).trim().slice(0, 2000),
      };
    },
  };
}

export async function planBranchCreate(root: string, name: unknown): Promise<{
  preview: Record<string, unknown>;
  binding: Record<string, unknown>;
  execute: () => Promise<unknown>;
}> {
  if (typeof name !== 'string' || name.length === 0 || name.length > 200 || name.startsWith('-')) {
    throw new ToolCallError('invalid_params', 'name must be a non-empty branch name (max 200 chars, not starting with -).');
  }
  const git = await requireGitContext(root);
  const check = await runGit(git.root, ['check-ref-format', '--branch', name], { allowFailure: true });
  if (check.code !== 0) {
    throw new ToolCallError('invalid_params', `Invalid branch name: ${name}`);
  }
  const head = await headHash(git);
  if (!head) throw new ToolCallError('conflict', 'Repository has no commits yet; cannot create a branch.');
  const exists = await runGit(git.root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], { allowFailure: true });
  if (exists.code === 0) {
    throw new ToolCallError('conflict', `Branch already exists: ${name}`);
  }
  const branches = await gitBranches(root);
  const preview = {
    tool: 'git_branch_create',
    project_root: root,
    cwd: root,
    branch: name,
    start_point: head,
    current_branch: branches.current ?? null,
    command: ['git', 'branch', '--', name],
  };
  const binding = { project_root: root, name, head, current: branches.current ?? null };
  return {
    preview,
    binding,
    execute: async () => {
      await runGit(git.root, ['branch', '--', name]);
      return { created: true, branch: name, start_point: head, current_branch: branches.current ?? null };
    },
  };
}

export async function planBranchSwitch(root: string, name: unknown): Promise<{
  preview: Record<string, unknown>;
  binding: Record<string, unknown>;
  execute: () => Promise<unknown>;
}> {
  if (typeof name !== 'string' || name.length === 0 || name.length > 200 || name.startsWith('-')) {
    throw new ToolCallError('invalid_params', 'name must be a non-empty branch name (max 200 chars, not starting with -).');
  }
  const git = await requireGitContext(root);
  const targetRef = await runGit(git.root, ['rev-parse', '--verify', `refs/heads/${name}`], { allowFailure: true });
  if (targetRef.code !== 0) {
    throw new ToolCallError('not_found', `Local branch does not exist: ${name}`, {
      hint: 'Use git_branches to list local branches; only local branches can be switched.',
    });
  }
  const targetHead = targetRef.stdout.trim();
  const head = await headHash(git);
  const status = await gitStatus(root);
  const statusRaw = await runGit(git.root, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']);
  if (status.branch === name && !status.detached) {
    throw new ToolCallError('conflict', `Already on branch ${name}.`);
  }
  const dirty = !status.clean;
  const preview = {
    tool: 'git_switch_branch',
    project_root: root,
    cwd: root,
    branch: name,
    current_branch: status.branch,
    head,
    target_head: targetHead,
    dirty,
    status: status.staged.length + status.unstaged.length + status.conflicted.length > 0
      ? { staged: status.staged, unstaged: status.unstaged, conflicted: status.conflicted }
      : { staged: [], unstaged: [], conflicted: [] },
    command: ['git', 'switch', '--', name],
    note: dirty
      ? 'Working tree has uncommitted changes; git switch may refuse if changes conflict with the target branch.'
      : 'Switches the working tree to the target local branch.',
  };
  const binding = {
    project_root: root,
    name,
    head,
    target_head: targetHead,
    status_sha256: sha256Hex(statusRaw.stdout),
  };
  return {
    preview,
    binding,
    execute: async () => {
      const res = await runGit(git.root, ['switch', '--', name], { allowFailure: true, timeoutMs: 60000 });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout).trim();
        if (/local changes|would be overwritten|untracked working tree files/i.test(detail)) {
          throw new ToolCallError('conflict', `Could not switch branch due to working-tree state: ${detail.slice(0, 500)}`);
        }
        throw new ToolCallError('command_failed', `git switch failed: ${detail.slice(0, 800)}`);
      }
      const newHead = await headHash(git);
      return { switched: true, branch: name, previous_branch: status.branch, head: newHead };
    },
  };
}

export async function planPush(root: string, remoteParam: unknown): Promise<{
  preview: Record<string, unknown>;
  binding: Record<string, unknown>;
  execute: () => Promise<unknown>;
}> {
  if (remoteParam !== undefined && (typeof remoteParam !== 'string' || remoteParam.length === 0 || remoteParam.startsWith('-'))) {
    throw new ToolCallError('invalid_params', 'remote must be a non-empty remote name (not starting with -).');
  }
  const git = await requireGitContext(root);
  const head = await headHash(git);
  if (!head) throw new ToolCallError('conflict', 'Repository has no commits to push.');
  const branchRes = await runGit(git.root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() : '';
  if (!branch || branch === 'HEAD') {
    throw new ToolCallError('conflict', 'Cannot push a detached HEAD; switch to a branch first.');
  }
  let remote: string | null = null;
  let remoteBranch = branch;
  let setUpstream = false;
  if (remoteParam === undefined) {
    const cfgRemote = await runGit(git.root, ['config', '--get', `branch.${branch}.remote`], { allowFailure: true });
    const cfgMerge = await runGit(git.root, ['config', '--get', `branch.${branch}.merge`], { allowFailure: true });
    if (cfgRemote.code === 0 && cfgRemote.stdout.trim().length > 0) {
      remote = cfgRemote.stdout.trim();
      if (cfgMerge.code === 0 && cfgMerge.stdout.trim().length > 0) {
        remoteBranch = cfgMerge.stdout.trim().replace(/^refs\/heads\//, '');
      }
    } else {
      remote = 'origin';
      setUpstream = true;
    }
  } else {
    remote = remoteParam as string;
    setUpstream = true;
  }
  if (!remote || remote.startsWith('-')) {
    throw new ToolCallError('invalid_params', `Invalid remote name: ${String(remote)}`);
  }
  const urlRes = await runGit(git.root, ['remote', 'get-url', remote], { allowFailure: true });
  if (urlRes.code !== 0) {
    throw new ToolCallError('not_found', `Remote does not exist: ${remote}`);
  }
  const remoteUrl = urlRes.stdout.trim();
  const pushArgs = ['push'];
  if (setUpstream) pushArgs.push('--set-upstream');
  pushArgs.push(remote, branch);
  const preview = {
    tool: 'git_push',
    project_root: root,
    cwd: root,
    branch,
    upstream: setUpstream ? null : `${remote}/${remoteBranch}`,
    remote,
    remote_url: remoteUrl,
    remote_branch: setUpstream ? branch : remoteBranch,
    set_upstream: setUpstream,
    head,
    command: ['git', ...pushArgs],
  };
  const binding = {
    project_root: root,
    branch,
    remote,
    remote_url: remoteUrl,
    remote_branch: setUpstream ? branch : remoteBranch,
    set_upstream: setUpstream,
    head,
  };
  return {
    preview,
    binding,
    execute: async () => {
      const res = await runGit(git.root, pushArgs, { allowFailure: true, timeoutMs: 120000 });
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout).trim();
        if (/rejected|non-fast-forward|fetch first|failed to push/i.test(detail)) {
          throw new ToolCallError('conflict', `Push rejected: ${detail.slice(0, 800)}`);
        }
        throw new ToolCallError('command_failed', `git push failed: ${detail.slice(0, 800)}`);
      }
      return {
        pushed: true,
        branch,
        remote,
        remote_branch: setUpstream ? branch : remoteBranch,
        set_upstream: setUpstream,
        output: (res.stderr || res.stdout).trim().slice(0, 2000),
      };
    },
  };
}

// Keep Node's path helpers referenced so subdirectory project roots stay explicit.
export function ensureInsideRoot(root: string, abs: string): boolean {
  return insideRoot(root, abs);
}

export function relativeDisplay(root: string, abs: string): string {
  return relPath(root, abs) || '.';
}
