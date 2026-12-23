// builder-mcp.js — GNOME Builder plugin exposing the internal D-Bus bridge.
// Loaded as an Ide.ApplicationAddin by libpeas (Loader=gjs).
// Every request runs on Builder's GTK main thread (session D-Bus dispatch).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Ide from 'gi://Ide';
import Panel from 'gi://Panel';
import system from 'system';

const BUS_NAME = 'org.gnome.Builder.Mcp';
const OBJECT_PATH = '/org/gnome/Builder/Mcp';
const PLUGIN_VERSION = '0.0.1';
const PROTOCOL_VERSION = 1;

const NODE_XML = `
<node>
  <interface name="org.gnome.Builder.Mcp1">
    <method name="Call">
      <arg type="s" name="method" direction="in"/>
      <arg type="s" name="params_json" direction="in"/>
      <arg type="s" name="result_json" direction="out"/>
    </method>
    <signal name="Event">
      <arg type="s" name="event_json" direction="out"/>
    </signal>
  </interface>
</node>`;

const MAX_READ_CHARS = 262144;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;
const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.flatpak-builder',
  '.cache',
  '.deps',
  'builddir',
  '_build',
  'node_modules',
  '__pycache__',
]);
const SEVERITIES = ['ignored', 'note', 'unused', 'deprecated', 'warning', 'error', 'fatal'];
const ARTIFACT_KINDS = ['none', 'executable', 'shared_library', 'static_library', 'file'];

class ToolError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.details = details;
  }
}

function log(message) {
  printerr(`[builder-mcp] ${message}`);
}

function ok(result) {
  return { ok: true, result };
}

function fail(code, message, details) {
  const error = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, error };
}

// ── Introspection / enum helpers ──────────────────────────────────────────────

function enumName(enumObj, value) {
  try {
    for (const key of Object.keys(enumObj)) {
      if (typeof enumObj[key] === 'number' && enumObj[key] === value) return key.toLowerCase();
    }
  } catch {
    /* fall through */
  }
  return String(value);
}

// ── Path safety (C6) ──────────────────────────────────────────────────────────

function insideRoot(root, path) {
  if (root === '/') return path.startsWith('/');
  return path === root || path.startsWith(`${root}/`);
}

function relPath(root, path) {
  if (path === root) return '';
  if (root === '/') return path.slice(1);
  if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path;
}

function realpath(path) {
  const comps = GLib.canonicalize_filename(path, null).split('/').filter(Boolean);
  const pending = [...comps];
  let cur = '/';
  let budget = 64;
  while (pending.length) {
    const comp = pending.shift();
    const next = cur === '/' ? `/${comp}` : `${cur}/${comp}`;
    if (GLib.file_test(next, GLib.FileTest.IS_SYMLINK)) {
      if (budget <= 0) throw new ToolError('not_in_project', 'Too many symbolic links while resolving path.');
      budget -= 1;
      let target = null;
      try {
        target = GLib.file_read_link(next);
      } catch {
        target = null;
      }
      if (target) {
        const absTarget = target.startsWith('/') ? target : GLib.build_filenamev([cur, target]);
        const targetComps = GLib.canonicalize_filename(absTarget, null).split('/').filter(Boolean);
        pending.unshift(...targetComps);
        cur = '/';
        continue;
      }
    }
    cur = next;
  }
  return cur;
}

function resolveProjectPath(root, input, opts = {}) {
  if (typeof input !== 'string') throw new ToolError('invalid_params', 'Path must be a string.');
  if (input.includes('\0')) throw new ToolError('not_in_project', 'Invalid path.');
  const raw = input === '' ? root : input.startsWith('/') ? input : GLib.build_filenamev([root, input]);
  const lexical = GLib.canonicalize_filename(raw, null);
  if (!insideRoot(root, lexical)) {
    throw new ToolError('not_in_project', `Path is outside the active project root: ${input}`);
  }
  const resolved = realpath(lexical);
  if (!insideRoot(root, resolved)) {
    throw new ToolError('not_in_project', `Path resolves outside the active project root: ${input}`);
  }
  if (!opts.allowRoot && resolved === root) {
    throw new ToolError('not_found', 'Path must not be the project root.');
  }
  if (opts.mustExist && !GLib.file_test(resolved, GLib.FileTest.EXISTS)) {
    throw new ToolError('not_found', `Path does not exist: ${relPath(root, resolved)}`);
  }
  return { path: resolved, rel: relPath(root, resolved) };
}

// ── Context helpers ───────────────────────────────────────────────────────────

function requireContextBuffer(bm, file) {
  // Avoid ide_buffer_manager_find_buffer: libide declares it transfer-full but
  // returns a borrowed pointer, so GJS unrefs live buffers and crashes Builder.
  let found = null;
  const targetPath = file.get_path?.() ?? null;
  bm.foreach((buf) => {
    if (found) return;
    try {
      const candidate = buf.get_file?.() ?? null;
      const candidatePath = candidate?.get_path?.() ?? null;
      if (targetPath ? candidatePath === targetPath : candidate?.equal?.(file)) found = buf;
    } catch {
      /* keep scanning */
    }
  });
  return found;
}

function requireWorkbench(app) {
  const wb = app.get_active_workbench();
  if (!wb) {
    throw new ToolError('not_found', 'No Builder workbench is open. Use builder_open_project to open a project.');
  }
  return wb;
}

function requireProject(app) {
  const wb = requireWorkbench(app);
  if (!wb.has_project()) {
    throw new ToolError('not_found', 'No project is open in Builder. Use builder_open_project to open one.');
  }
  const ctx = wb.get_context();
  const p = wb.get_project_info();
  const rootPath = ctx?.ref_workdir?.()?.get_path?.() ?? p?.get_directory?.()?.get_path?.() ?? null;
  if (!rootPath) throw new ToolError('unsupported', 'The active project is not a local directory.');
  return { wb, ctx, projectInfo: p, root: realpath(rootPath) };
}

function projectRootIfAny(wb) {
  try {
    if (!wb || !wb.has_project()) return null;
    const rp = wb.get_context()?.ref_workdir?.()?.get_path?.() ?? wb.get_project_info()?.get_directory?.()?.get_path?.() ?? null;
    return rp ? realpath(rp) : null;
  } catch {
    return null;
  }
}

function displayPath(root, absPath) {
  if (!absPath) return null;
  if (!root) return absPath;
  const rp = realpath(absPath);
  return insideRoot(root, rp) ? relPath(root, rp) : absPath;
}

// ── Status / lifecycle (R1) ───────────────────────────────────────────────────

function status(app) {
  let project = null;
  let workspaceId = null;
  let pagesOpen = 0;
  try {
    const wb = app.get_active_workbench();
    if (wb) {
      try {
        if (wb.has_project()) {
          const p = wb.get_project_info();
          project = { name: p?.get_name?.() ?? null, root: projectRootIfAny(wb) };
        }
      } catch {
        project = null;
      }
      try {
        const ws = wb.get_current_workspace();
        if (ws) {
          workspaceId = ws.get_id?.() ?? null;
          if (typeof ws.foreach_page === 'function') ws.foreach_page(() => (pagesOpen += 1));
        }
      } catch {
        /* report status without workspace */
      }
    }
  } catch {
    /* no workbench yet */
  }
  return {
    plugin_version: PLUGIN_VERSION,
    protocol: PROTOCOL_VERSION,
    project,
    workspace_id: workspaceId,
    pages_open: pagesOpen,
    jobs: { active: 0 },
  };
}

function projectSummary(wb, abs, alreadyOpen) {
  let name = GLib.path_get_basename(abs);
  let root = abs;
  try {
    const p = wb.get_project_info();
    if (p?.get_name?.()) name = p.get_name();
    root = projectRootIfAny(wb) ?? abs;
  } catch {
    /* defaults */
  }
  return { opened: true, already_open: alreadyOpen, name, root };
}

async function openProject(app, params) {
  const input = params?.path;
  if (typeof input !== 'string' || input.length === 0) {
    throw new ToolError('invalid_params', 'path is required.');
  }
  if (input.includes('\0')) throw new ToolError('not_found', 'Invalid path.');
  const absInput = input.startsWith('/') ? input : GLib.build_filenamev([GLib.get_current_dir(), input]);
  const abs = realpath(absInput);
  if (!GLib.file_test(abs, GLib.FileTest.EXISTS)) {
    throw new ToolError('not_found', `Project directory does not exist: ${input}`);
  }
  if (!GLib.file_test(abs, GLib.FileTest.IS_DIR)) {
    throw new ToolError('not_found', `Project path is not a directory: ${input}`);
  }
  const current = app.get_active_workbench();
  if (current && current.has_project() && projectRootIfAny(current) === abs) {
    return projectSummary(current, abs, true);
  }
  const info = Ide.ProjectInfo.new();
  const gfile = Gio.File.new_for_path(abs);
  info.set_file(gfile);
  info.set_directory(gfile);
  const wb = await new Promise((resolve, reject) => {
    app.open_project_async(info, Ide.PrimaryWorkspace.$gtype, null, (_source, res) => {
      try {
        resolve(app.open_project_finish(res));
      } catch (e) {
        reject(e);
      }
    });
  }).catch((e) => {
    if (e instanceof ToolError) throw e;
    throw new ToolError('command_failed', `Builder could not open the project: ${e?.message ?? e}`);
  });
  if (!wb) throw new ToolError('internal', 'Builder did not return a workbench for the project.');
  return projectSummary(wb, abs, false);
}

// ── Project & workbench (R2) ──────────────────────────────────────────────────

function listBuildTargets(ctx) {
  return new Promise((resolve, reject) => {
    let bm;
    try {
      bm = Ide.BuildManager.from_context(ctx);
    } catch (e) {
      reject(e);
      return;
    }
    if (!bm) {
      reject(new Error('no build manager'));
      return;
    }
    bm.list_targets_async(null, (_source, res) => {
      try {
        const model = bm.list_targets_finish(res);
        const items = [];
        if (model) {
          const n = model.get_n_items();
          for (let i = 0; i < n; i++) {
            const t = model.get_item(i);
            if (!t) continue;
            let kindValue = 0;
            try {
              kindValue = t.get_kind?.() ?? 0;
            } catch {
              kindValue = 0;
            }
            items.push({
              name: t.get_name?.() ?? null,
              display_name: t.get_display_name?.() ?? null,
              kind: ARTIFACT_KINDS[kindValue] ?? String(kindValue),
              language: t.get_language?.() ?? null,
              priority: t.get_priority?.() ?? null,
            });
          }
        }
        resolve(items);
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function projectInfo(app) {
  const { wb, ctx, root, projectInfo: p } = requireProject(app);
  let buildSystem = null;
  try {
    const bs = wb.get_build_system?.() ?? null;
    if (bs) {
      buildSystem = {
        id: bs.get_id?.() ?? null,
        display_name: bs.get_display_name?.() ?? null,
        project_version: bs.get_project_version?.() ?? null,
      };
    }
  } catch {
    buildSystem = null;
  }
  if (!buildSystem && p?.get_build_system_name?.()) {
    buildSystem = { id: null, display_name: p.get_build_system_name(), project_version: null };
  }
  let targets = null;
  try {
    targets = await listBuildTargets(ctx);
  } catch {
    targets = null;
  }
  let languages = [];
  try {
    const raw = p?.get_languages?.();
    if (raw) languages = Array.from(raw);
  } catch {
    languages = [];
  }
  return {
    name: p?.get_name?.() ?? null,
    id: p?.get_id?.() ?? null,
    root,
    build_system: buildSystem,
    build_system_hint: p?.get_build_system_hint?.() ?? null,
    languages,
    description: p?.get_description?.() ?? null,
    vcs_uri: p?.get_vcs_uri?.() ?? null,
    workspace_id: wb.get_current_workspace?.()?.get_id?.() ?? null,
    targets,
  };
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

function projectFiles(app, params) {
  const { root } = requireProject(app);
  const inputPath = params?.path ?? '';
  if (typeof inputPath !== 'string') throw new ToolError('invalid_params', 'path must be a string.');
  const start = resolveProjectPath(root, inputPath, { allowRoot: true, mustExist: true });
  if (!GLib.file_test(start.path, GLib.FileTest.IS_DIR)) {
    throw new ToolError('not_found', `Path is not a directory: ${start.rel || '.'}`);
  }
  let depth = 3;
  if (params?.depth !== undefined) {
    if (!Number.isInteger(params.depth) || params.depth < 1 || params.depth > 10) {
      throw new ToolError('invalid_params', 'depth must be an integer between 1 and 10.');
    }
    depth = params.depth;
  }
  let globRe = null;
  if (params?.glob !== undefined) {
    if (typeof params.glob !== 'string' || params.glob.length === 0) {
      throw new ToolError('invalid_params', 'glob must be a non-empty string.');
    }
    try {
      globRe = globToRegex(params.glob);
    } catch (e) {
      throw new ToolError('invalid_params', `Invalid glob: ${e?.message ?? e}`);
    }
  }
  const entries = [];
  let truncated = false;
  const walk = (dirPath, relBase, nextLevel) => {
    if (truncated || nextLevel > depth) return;
    let enumerator;
    try {
      enumerator = Gio.File.new_for_path(dirPath).enumerate_children(
        'standard::name,standard::type,standard::size',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null
      );
    } catch {
      return;
    }
    const children = [];
    try {
      while (true) {
        const info = enumerator.next_file(null);
        if (!info) break;
        children.push({ name: info.get_name(), type: info.get_file_type(), size: info.get_size() });
        if (children.length >= 5000) {
          truncated = true;
          break;
        }
      }
    } catch {
      /* stop enumerating this directory */
    }
    try {
      enumerator.close(null);
    } catch {
      /* ignore */
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        break;
      }
      const childRel = relBase ? `${relBase}/${child.name}` : child.name;
      const localRel = start.rel && childRel.startsWith(`${start.rel}/`) ? childRel.slice(start.rel.length + 1) : childRel;
      const isDir = child.type === Gio.FileType.DIRECTORY;
      const isSymlink = child.type === Gio.FileType.SYMBOLIC_LINK;
      if (isDir && SKIP_DIRS.has(child.name)) continue;
      const include = !globRe || globRe.test(localRel);
      if (include) {
        const type = isDir ? 'dir' : isSymlink ? 'symlink' : child.type === Gio.FileType.REGULAR ? 'file' : 'other';
        const entry = { path: childRel, type };
        if (child.type === Gio.FileType.REGULAR) entry.size = child.size;
        entries.push(entry);
      }
      if (isDir && !isSymlink && nextLevel < depth) {
        walk(`${dirPath}/${child.name}`, childRel, nextLevel + 1);
      }
    }
  };
  walk(start.path, start.rel, 1);
  return {
    path: start.rel,
    depth,
    glob: params?.glob ?? null,
    count: entries.length,
    truncated,
    entries,
  };
}

function collectWidgets(rootWidget, out, limit) {
  const stack = [rootWidget];
  let seen = 0;
  while (stack.length && out.length < limit && seen < 8000) {
    const w = stack.pop();
    seen += 1;
    out.push(w);
    let child = null;
    try {
      child = w.get_first_child?.() ?? null;
    } catch {
      child = null;
    }
    while (child) {
      stack.push(child);
      try {
        child = child.get_next_sibling?.() ?? null;
      } catch {
        child = null;
      }
    }
  }
}

function pageKind(page) {
  const name = page?.constructor?.name ?? '';
  if (/EditorPage$/.test(name)) return 'editor';
  if (/TerminalPage$/.test(name)) return 'terminal';
  return 'page';
}

function isPanelWidget(w) {
  return (
    w &&
    typeof w.get_title === 'function' &&
    typeof w.get_id === 'function' &&
    typeof w.get_modified === 'function'
  );
}

function collectWorkbench(app) {
  const wb = requireWorkbench(app);
  const ws = wb.get_current_workspace();
  const root = projectRootIfAny(wb);
  const pageObjs = [];
  if (ws && typeof ws.foreach_page === 'function') {
    ws.foreach_page((page) => pageObjs.push(page));
  }
  let activePage = null;
  try {
    activePage = ws?.get_most_recent_page?.() ?? null;
  } catch {
    activePage = null;
  }
  const pages = [];
  let terminalSeen = 0;
  let otherSeen = 0;
  pageObjs.forEach((page, idx) => {
    const kind = pageKind(page);
    const entry = { id: '', kind, title: '', active: activePage === page, file: null, buffer_id: null };
    try {
      if (kind === 'editor') {
        const buf = page.get_buffer?.() ?? null;
        if (buf) {
          entry.buffer_id = buf.dup_uri?.() ?? null;
          const fp = buf.get_file?.()?.get_path?.() ?? null;
          if (fp) entry.file = displayPath(root, fp);
        }
      }
      if (!entry.file) {
        const fp = page.get_file_or_directory?.()?.get_path?.() ?? null;
        if (fp) entry.file = displayPath(root, fp);
      }
    } catch {
      /* leave entry.file null */
    }
    if (kind === 'editor') {
      entry.id = `editor:${entry.file ?? entry.buffer_id ?? `#${idx}`}`;
    } else if (kind === 'terminal') {
      terminalSeen += 1;
      entry.id = `terminal:${terminalSeen}`;
    } else {
      otherSeen += 1;
      entry.id = `page:${kind}:${otherSeen}`;
    }
    let title = null;
    try {
      title = page.get_title?.() ?? null;
    } catch {
      title = null;
    }
    entry.title = title || (kind === 'terminal' ? 'Terminal' : entry.file ?? kind);
    pages.push(entry);
  });
  if (activePage && !pages.some((p) => p.active)) {
    try {
      const aKind = pageKind(activePage);
      const aTitle = activePage.get_title?.() ?? null;
      const match = pages.find((p) => p.kind === aKind && p.title === aTitle);
      if (match) match.active = true;
    } catch {
      /* leave active flags as computed */
    }
  }

  const panels = [];
  if (ws) {
    const widgets = [];
    collectWidgets(ws, widgets, 2000);
    const seen = new Set();
    for (const w of widgets) {
      if (pageObjs.includes(w)) continue;
      if (!isPanelWidget(w)) continue;
      let visible = true;
      try {
        visible = w.get_visible?.() ?? true;
      } catch {
        visible = true;
      }
      if (!visible) continue;
      let id = null;
      let title = '';
      try {
        id = w.get_id?.() ?? null;
      } catch {
        id = null;
      }
      try {
        title = w.get_title?.() ?? '';
      } catch {
        title = '';
      }
      if (!id && !title) continue;
      const key = id ?? `title:${title}`;
      if (seen.has(key)) continue;
      seen.add(key);
      panels.push({ id, key, title, widget: w });
    }
  }
  return { wb, ws, root, pages, pageObjs, panels };
}

function workbenchState(app) {
  const s = collectWorkbench(app);
  const active = s.pages.find((p) => p.active) ?? null;
  return {
    workspace_id: s.ws?.get_id?.() ?? null,
    active_page_id: active?.id ?? null,
    pages: s.pages,
    panels: s.panels.map((p) => ({ id: p.id, key: p.key, title: p.title })),
  };
}

async function fileOpen(app, params) {
  const { wb, ctx, root } = requireProject(app);
  const input = params?.path;
  if (typeof input !== 'string' || input.length === 0) {
    throw new ToolError('invalid_params', 'path is required.');
  }
  const { path: abs, rel } = resolveProjectPath(root, input, { mustExist: true });
  if (GLib.file_test(abs, GLib.FileTest.IS_DIR)) {
    throw new ToolError('invalid_params', `Path is a directory, not a file: ${rel}`);
  }
  if (!GLib.file_test(abs, GLib.FileTest.IS_REGULAR)) {
    throw new ToolError('not_found', `Path is not a regular file: ${rel}`);
  }
  const line = params?.line;
  const column = params?.column;
  if (line !== undefined && (!Number.isInteger(line) || line < 1)) {
    throw new ToolError('invalid_range', 'line must be a positive integer (1-based).');
  }
  if (column !== undefined && (!Number.isInteger(column) || column < 1)) {
    throw new ToolError('invalid_range', 'column must be a positive integer (1-based).');
  }
  const atLine = line === undefined ? -1 : line - 1;
  const atOffset = column === undefined ? -1 : column - 1;
  const gfile = Gio.File.new_for_path(abs);
  await new Promise((resolve, reject) => {
    wb.open_at_async(gfile, null, atLine, atOffset, 0, new Panel.Position(), null, (_source, res) => {
      try {
        wb.open_at_finish(res);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }).catch((e) => {
    if (e instanceof ToolError) throw e;
    throw new ToolError('command_failed', `Builder could not open ${rel}: ${e?.message ?? e}`);
  });
  const bm = Ide.BufferManager.from_context(ctx);
  let buf = null;
  try {
    buf = requireContextBuffer(bm, gfile);
  } catch {
    buf = null;
  }
  const state = workbenchState(app);
  const uri = buf?.dup_uri?.() ?? gfile.get_uri();
  let pageId = null;
  if (buf) {
    const match = state.pages.find((p) => p.buffer_id && p.buffer_id === uri);
    if (match) pageId = match.id;
  }
  if (!pageId) {
    const active = state.pages.find((p) => p.active);
    if (active) pageId = active.id;
  }
  return { opened: true, path: rel, buffer_id: uri, active_page_id: pageId };
}

function workbenchFocus(app, params) {
  const targetId = params?.target_id;
  if (typeof targetId !== 'string' || targetId.length === 0) {
    throw new ToolError('invalid_params', 'target_id is required.');
  }
  const s = collectWorkbench(app);
  const pageIdx = s.pages.findIndex((p) => p.id === targetId);
  if (pageIdx >= 0) {
    const target = s.pageObjs[pageIdx];
    if (!target) throw new ToolError('not_found', `Page "${targetId}" is no longer open.`);
    let focused = false;
    let reason = null;
    try {
      if (typeof target.raise === 'function') {
        target.raise();
        focused = true;
      }
    } catch (e) {
      reason = e?.message ?? String(e);
    }
    if (!focused) {
      try {
        if (typeof target.mark_used === 'function') {
          target.mark_used();
          focused = true;
        }
      } catch (e) {
        reason = reason ?? e?.message ?? String(e);
      }
    }
    if (!focused) {
      throw new ToolError('unsupported', `Page "${targetId}" cannot be focused${reason ? `: ${reason}` : ' through libide.'}`);
    }
    return { focused: true, target_id: targetId, kind: 'page' };
  }
  const panelMatch = s.panels.find((p) => p.key === targetId || (p.id && p.id === targetId));
  if (panelMatch) {
    const widget = panelMatch.widget;
    if (typeof widget.raise !== 'function') {
      throw new ToolError('unsupported', `Panel "${targetId}" cannot be focused through libide.`);
    }
    try {
      widget.raise();
    } catch (e) {
      throw new ToolError('unsupported', `Panel "${targetId}" cannot be focused: ${e?.message ?? e}`);
    }
    return { focused: true, target_id: targetId, kind: 'panel' };
  }
  throw new ToolError('not_found', `No open page or panel matches "${targetId}".`);
}

// ── Buffers & reading (R3) ────────────────────────────────────────────────────

function describeBuffer(root, buf) {
  const file = buf.get_file?.() ?? null;
  const abs = file?.get_path?.() ?? null;
  let size = null;
  try {
    const content = buf.dup_content();
    size = content ? content.get_size() : null;
  } catch {
    size = null;
  }
  return {
    buffer_id: buf.dup_uri(),
    path: abs ? displayPath(root, abs) : null,
    title: buf.dup_title(),
    language: buf.get_language_id() ?? null,
    dirty: buf.get_modified(),
    changed_on_disk: buf.get_changed_on_volume(),
    read_only: buf.get_read_only(),
    loading: buf.get_loading(),
    change_count: buf.get_change_count(),
    state: enumName(Ide.BufferState, buf.get_state()),
    size,
  };
}

function bufferList(app) {
  const { ctx, root } = requireProject(app);
  const bm = Ide.BufferManager.from_context(ctx);
  const buffers = [];
  bm.foreach((buf) => {
    try {
      buffers.push(describeBuffer(root, buf));
    } catch {
      /* skip a buffer that cannot be described */
    }
  });
  buffers.sort((a, b) => String(a.path ?? a.buffer_id).localeCompare(String(b.path ?? b.buffer_id)));
  return { count: buffers.length, buffers };
}

function splitLinesInfo(text) {
  const lines = [];
  let start = 0;
  const len = text.length;
  while (true) {
    const nl = text.indexOf('\n', start);
    const lineEnd = nl === -1 ? len : nl;
    let contentEnd = lineEnd;
    if (contentEnd > start && text.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1;
    lines.push({ start, contentEnd, end: lineEnd });
    if (nl === -1) break;
    start = nl + 1;
  }
  return lines;
}

function cpOffset(lineText, targetCp) {
  let idx = 0;
  let cp = 0;
  while (idx < lineText.length && cp < targetCp) {
    const code = lineText.codePointAt(idx);
    idx += code > 0xffff ? 2 : 1;
    cp += 1;
  }
  return idx;
}

function endPositionOf(lines) {
  const last = lines[lines.length - 1];
  const len = Array.from(lines[lines.length - 1].text ?? '').length;
  return { line: lines.length, column: len + 1 };
}

function sliceRange(text, lines, start, end) {
  const totalLines = lines.length;
  const lineTextOf = (line) => {
    const ln = lines[line - 1];
    return text.slice(ln.start, ln.contentEnd);
  };
  const validate = (p, label, fallback) => {
    const pos = p ?? fallback;
    if (!pos || typeof pos !== 'object') throw new ToolError('invalid_range', `${label} must be {line, column}.`);
    if (!Number.isInteger(pos.line) || !Number.isInteger(pos.column)) {
      throw new ToolError('invalid_range', `${label} line and column must be integers.`);
    }
    if (pos.line < 1 || pos.line > totalLines) {
      throw new ToolError('invalid_range', `${label} line ${pos.line} is outside 1..${totalLines}.`);
    }
    const lineText = lineTextOf(pos.line);
    const cpLen = Array.from(lineText).length;
    if (pos.column < 1 || pos.column > cpLen + 1) {
      throw new ToolError('invalid_range', `${label} column ${pos.column} is outside 1..${cpLen + 1} on line ${pos.line}.`);
    }
    const ln = lines[pos.line - 1];
    return { pos: { line: pos.line, column: pos.column }, offset: ln.start + cpOffset(lineText, pos.column - 1) };
  };
  const lastLine = lineTextOf(totalLines);
  const lastLen = Array.from(lastLine).length;
  const s = validate(start, 'start', { line: 1, column: 1 });
  const e = end
    ? validate(end, 'end', null)
    : { pos: { line: totalLines, column: lastLen + 1 }, offset: text.length };
  if (e.offset < s.offset) throw new ToolError('invalid_range', 'Range end is before start.');
  return { slice: text.slice(s.offset, e.offset), start: s.pos, end: e.pos, startOffset: s.offset, endOffset: e.offset };
}

function prepareRead(text, start, end) {
  const lines = splitLinesInfo(text);
  const totalLines = lines.length;
  let slice = text;
  let range = { start: { line: 1, column: 1 }, end: endPositionOf(lines) };
  if (start !== undefined || end !== undefined) {
    const res = sliceRange(text, lines, start, end);
    slice = res.slice;
    range = { start: res.start, end: res.end };
  }
  let truncated = false;
  let out = slice;
  if (out.length > MAX_READ_CHARS) {
    truncated = true;
    out = out.slice(0, MAX_READ_CHARS);
    const lastCode = out.charCodeAt(out.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) out = out.slice(0, -1);
  }
  return { text: out, range, totalLines, truncated };
}

function readTextFileFromDisk(root, absPath) {
  const file = Gio.File.new_for_path(absPath);
  let info;
  try {
    info = file.query_info('standard::type,standard::size', Gio.FileQueryInfoFlags.NONE, null);
  } catch (e) {
    throw new ToolError('not_found', `Cannot read ${displayPath(root, absPath)}: ${e?.message ?? e}`);
  }
  if (info.get_file_type() !== Gio.FileType.REGULAR) {
    throw new ToolError('unsupported', `Not a regular file: ${displayPath(root, absPath)}`);
  }
  const size = info.get_size();
  if (size > MAX_FILE_BYTES) {
    throw new ToolError('unsupported', `File is ${size} bytes, above the ${MAX_FILE_BYTES}-byte text limit.`);
  }
  let bytes;
  try {
    const res = file.load_contents(null);
    const contents = Array.isArray(res) ? res[1] : res;
    bytes = contents instanceof Uint8Array ? contents : new Uint8Array(contents);
  } catch (e) {
    throw new ToolError('command_failed', `Cannot read ${displayPath(root, absPath)}: ${e?.message ?? e}`);
  }
  if (bytes.includes(0)) throw new ToolError('unsupported', 'Binary file (contains NUL bytes).');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ToolError('unsupported', 'File is not valid UTF-8 text.');
  }
  return { text, size: bytes.length };
}

const G_MAXINT = 2147483647;

function positionJson(loc) {
  if (!loc) return null;
  let line = -1;
  let off = -1;
  try {
    line = loc.get_line?.() ?? -1;
    off = loc.get_line_offset?.() ?? -1;
  } catch {
    return null;
  }
  // libide uses -1 for "unknown column" and G_MAXINT for "to end of line".
  const knownColumn = off >= 0 && off < G_MAXINT;
  return { line: line >= 0 ? line + 1 : null, column: knownColumn ? off + 1 : null };
}

function selectionJson(buf) {
  const cursor = positionJson(buf.get_insert_location?.() ?? null);
  let selection = null;
  try {
    const r = buf.get_selection_range?.() ?? null;
    if (r) {
      const start = positionJson(r.get_begin?.() ?? null);
      const end = positionJson(r.get_end?.() ?? null);
      if (start && end) {
        selection = {
          start,
          end,
          empty: start.line === end.line && start.column === end.column,
        };
      }
    }
  } catch {
    selection = null;
  }
  return { cursor, selection };
}

function bufferRead(app, params) {
  const { ctx, root } = requireProject(app);
  const bm = Ide.BufferManager.from_context(ctx);
  const bufferId = params?.buffer_id;
  const pathParam = params?.path;
  if (bufferId === undefined && pathParam === undefined) {
    throw new ToolError('invalid_params', 'Provide buffer_id or path.');
  }
  let file;
  let rel;
  if (bufferId !== undefined) {
    if (typeof bufferId !== 'string' || bufferId.length === 0) {
      throw new ToolError('invalid_params', 'buffer_id must be a non-empty string.');
    }
    let uriFile;
    try {
      uriFile = Gio.File.new_for_uri(bufferId);
    } catch {
      throw new ToolError('not_found', `Invalid buffer_id URI: ${bufferId}`);
    }
    const abs = uriFile.get_path?.() ?? null;
    if (!abs) throw new ToolError('not_in_project', 'buffer_id does not refer to a local file.');
    const resolved = resolveProjectPath(root, abs, { mustExist: true });
    rel = resolved.rel;
    file = Gio.File.new_for_path(resolved.path);
  } else {
    if (typeof pathParam !== 'string' || pathParam.length === 0) {
      throw new ToolError('invalid_params', 'path must be a non-empty string.');
    }
    const resolved = resolveProjectPath(root, pathParam, { mustExist: false });
    rel = resolved.rel;
    file = Gio.File.new_for_path(resolved.path);
  }
  let buf = null;
  try {
    buf = requireContextBuffer(bm, file);
  } catch {
    buf = null;
  }
  if (bufferId !== undefined && !buf) {
    throw new ToolError('not_found', `No open buffer with id ${bufferId}.`);
  }
  if (buf) {
    if (buf.get_loading()) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
    if (buf.get_failed()) {
      let detail = '';
      try {
        const failure = buf.get_failure?.();
        if (failure?.message) detail = `: ${failure.message}`;
      } catch {
        /* ignore */
      }
      throw new ToolError('command_failed', `Buffer ${rel} failed to load${detail}`);
    }
    if (buf.get_char_count?.() > MAX_FILE_BYTES) {
      throw new ToolError('unsupported', `Buffer is larger than the ${MAX_FILE_BYTES}-character limit.`);
    }
    let raw = buf.get_text(buf.get_start_iter(), buf.get_end_iter(), true);
    const text = typeof raw === 'string' ? raw : String(raw?.[0] ?? raw ?? '');
    if (text.includes('\0')) throw new ToolError('unsupported', 'Binary buffer (contains NUL characters).');
    const read = prepareRead(text, params?.start, params?.end);
    let size = null;
    try {
      const content = buf.dup_content();
      size = content ? content.get_size() : null;
    } catch {
      size = null;
    }
    return {
      source: 'buffer',
      buffer_id: buf.dup_uri?.() ?? bufferId ?? null,
      path: rel,
      language: buf.get_language_id?.() ?? null,
      dirty: buf.get_modified?.() ?? false,
      changed_on_disk: buf.get_changed_on_volume?.() ?? false,
      read_only: buf.get_read_only?.() ?? false,
      change_count: buf.get_change_count?.() ?? 0,
      size: size ?? text.length,
      total_lines: read.totalLines,
      ...selectionJson(buf),
      range: read.range,
      truncated: read.truncated,
      text: read.text,
    };
  }
  const disk = readTextFileFromDisk(root, file.get_path?.());
  const read = prepareRead(disk.text, params?.start, params?.end);
  return {
    source: 'disk',
    buffer_id: null,
    path: rel,
    language: null,
    dirty: false,
    changed_on_disk: false,
    read_only: false,
    change_count: null,
    size: disk.size,
    total_lines: read.totalLines,
    cursor: null,
    selection: null,
    range: read.range,
    truncated: read.truncated,
    text: read.text,
  };
}

// ── Buffer snapshots & mutations (R4) ────────────────────────────────────────

function bufferText(buf) {
  const raw = buf.get_text(buf.get_start_iter(), buf.get_end_iter(), true);
  return typeof raw === 'string' ? raw : String(raw?.[0] ?? raw ?? '');
}

function sha256Text(text) {
  const bytes = new TextEncoder().encode(text);
  return GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes);
}

function getEditorPages(wb, buf) {
  const ws = wb?.get_current_workspace?.() ?? null;
  const pages = [];
  if (!ws || typeof ws.foreach_page !== 'function') return pages;
  const uri = buf?.dup_uri?.() ?? null;
  ws.foreach_page((page) => {
    if (pageKind(page) !== 'editor') return;
    try {
      const pb = page.get_buffer?.() ?? null;
      if (!pb) return;
      if (pb === buf || (uri && pb.dup_uri?.() === uri)) pages.push(page);
    } catch {
      /* ignore page */
    }
  });
  return pages;
}

function getViewFormatOptions(page) {
  let tabWidth = 8;
  let insertSpaces = false;
  let view = null;
  try {
    view = page?.get_view?.() ?? null;
  } catch {
    view = null;
  }
  if (!view) return { tab_width: tabWidth, insert_spaces: insertSpaces };
  try {
    const v = view.get_property?.('tab-width');
    if (typeof v === 'number' && v > 0) tabWidth = v;
  } catch {
    /* fall through */
  }
  try {
    const v = view.get_property?.('insert-spaces-instead-of-tabs');
    if (typeof v === 'boolean') insertSpaces = v;
  } catch {
    /* fall through */
  }
  try {
    if (typeof view.tab_width === 'number' && view.tab_width > 0) tabWidth = view.tab_width;
  } catch {
    /* ignore */
  }
  try {
    if (typeof view.insert_spaces_instead_of_tabs === 'boolean') {
      insertSpaces = view.insert_spaces_instead_of_tabs;
    }
  } catch {
    /* ignore */
  }
  return { tab_width: tabWidth, insert_spaces: insertSpaces };
}

function hasFormatter(buf) {
  try {
    return !!buf.get_formatter?.();
  } catch {
    return false;
  }
}

function bufferSnapshotOf(app, root, buf) {
  const file = buf.get_file?.() ?? null;
  const abs = file?.get_path?.() ?? null;
  const text = bufferText(buf);
  let size = null;
  try {
    const content = buf.dup_content();
    size = content ? content.get_size() : null;
  } catch {
    size = null;
  }
  const wb = app.get_active_workbench?.() ?? null;
  const pages = wb ? getEditorPages(wb, buf) : [];
  const formatOptions = pages.length > 0 ? getViewFormatOptions(pages[0]) : { tab_width: 8, insert_spaces: false };
  const sel = selectionJson(buf);
  let canUndo = false;
  let canRedo = false;
  try {
    canUndo = !!(buf.get_can_undo?.() ?? buf.can_undo?.());
  } catch {
    canUndo = false;
  }
  try {
    canRedo = !!(buf.get_can_redo?.() ?? buf.can_redo?.());
  } catch {
    canRedo = false;
  }
  return {
    buffer_id: buf.dup_uri?.() ?? null,
    path: abs ? displayPath(root, abs) : null,
    language: buf.get_language_id?.() ?? null,
    change_count: buf.get_change_count?.() ?? 0,
    content_hash: sha256Text(text),
    size: size ?? text.length,
    total_lines: splitLinesInfo(text).length,
    dirty: buf.get_modified?.() ?? false,
    changed_on_disk: buf.get_changed_on_volume?.() ?? false,
    read_only: buf.get_read_only?.() ?? false,
    loading: buf.get_loading?.() ?? false,
    failed: buf.get_failed?.() ?? false,
    state: enumName(Ide.BufferState, buf.get_state?.() ?? 0),
    formatter_available: hasFormatter(buf),
    can_undo: canUndo,
    can_redo: canRedo,
    has_editor_page: pages.length > 0,
    cursor: sel.cursor,
    selection: sel.selection,
    format_options: formatOptions,
  };
}

function resolveOpenBuffer(app, params) {
  const { ctx, root } = requireProject(app);
  const bm = Ide.BufferManager.from_context(ctx);
  const wb = requireWorkbench(app);
  const bufferId = params?.buffer_id;
  const pathParam = params?.path;
  if (bufferId === undefined && pathParam === undefined) {
    throw new ToolError('invalid_params', 'Provide buffer_id or path.');
  }
  let file;
  let rel;
  let buf;
  if (bufferId !== undefined) {
    if (typeof bufferId !== 'string' || bufferId.length === 0) {
      throw new ToolError('invalid_params', 'buffer_id must be a non-empty string.');
    }
    let uriFile;
    try {
      uriFile = Gio.File.new_for_uri(bufferId);
    } catch {
      throw new ToolError('not_found', `Invalid buffer_id URI: ${bufferId}`);
    }
    const abs = uriFile.get_path?.() ?? null;
    if (!abs) throw new ToolError('not_in_project', 'buffer_id does not refer to a local file.');
    const resolved = resolveProjectPath(root, abs, { mustExist: false });
    rel = resolved.rel;
    file = Gio.File.new_for_path(resolved.path);
    buf = requireContextBuffer(bm, file);
    if (!buf) throw new ToolError('not_found', `No open buffer with id ${bufferId}.`);
  } else {
    if (typeof pathParam !== 'string' || pathParam.length === 0) {
      throw new ToolError('invalid_params', 'path must be a non-empty string.');
    }
    const resolved = resolveProjectPath(root, pathParam, { mustExist: false });
    rel = resolved.rel;
    file = Gio.File.new_for_path(resolved.path);
    buf = requireContextBuffer(bm, file);
    if (!buf) throw new ToolError('not_found', `No open buffer for path: ${rel}. Use file_open first.`);
  }
  return { ctx, root, wb, file, rel, buf };
}

function checkBufferGuard(snap, params, code) {
  if (params?.expected_change_count !== undefined && snap.change_count !== params.expected_change_count) {
    throw new ToolError(code, 'Buffer change count changed since preview.', {
      change_count: snap.change_count,
      expected_change_count: params.expected_change_count,
    });
  }
  if (params?.expected_content_hash !== undefined && snap.content_hash !== params.expected_content_hash) {
    throw new ToolError(code, 'Buffer content changed since preview.', {
      change_count: snap.change_count,
      content_hash: snap.content_hash,
    });
  }
}

function gtOffsetOf(text, jsOffset) {
  let i = 0;
  let cp = 0;
  while (i < jsOffset) {
    const code = text.codePointAt(i);
    i += code > 0xffff ? 2 : 1;
    cp += 1;
  }
  return cp;
}

function bufferSnapshot(app, params) {
  const { root, buf } = resolveOpenBuffer(app, params);
  return bufferSnapshotOf(app, root, buf);
}

async function bufferApplyEdits(app, params) {
  const { root, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${rel}`);
  checkBufferGuard(snap, params, 'stale_edit');
  const edits = params?.edits;
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new ToolError('invalid_params', 'edits must be a non-empty array.');
  }
  if (edits.length > 1000) throw new ToolError('invalid_params', 'edits must contain at most 1000 entries.');
  const text = bufferText(buf);
  if (text.includes('\0')) throw new ToolError('unsupported', 'Binary buffer (contains NUL characters).');
  const lines = splitLinesInfo(text);
  const located = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (!edit || typeof edit !== 'object') throw new ToolError('invalid_params', `edits[${i}] must be an object.`);
    if (typeof edit.new_text !== 'string') {
      throw new ToolError('invalid_params', `edits[${i}].new_text must be a string.`);
    }
    if (edit.expected_text !== undefined && typeof edit.expected_text !== 'string') {
      throw new ToolError('invalid_params', `edits[${i}].expected_text must be a string.`);
    }
    const res = sliceRange(text, lines, edit.start, edit.end);
    if (edit.expected_text !== undefined && res.slice !== edit.expected_text) {
      throw new ToolError('stale_edit', `expected_text does not match at edits[${i}].`, {
        edit_index: i,
        expected_text: edit.expected_text.slice(0, 200),
        actual_text: res.slice.slice(0, 200),
      });
    }
    located.push({
      startOffset: res.startOffset,
      endOffset: res.endOffset,
      newText: edit.new_text,
      index: i,
    });
  }
  const sorted = [...located].sort((a, b) => a.startOffset - b.startOffset || a.index - b.index);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const zeroSame =
      prev.startOffset === prev.endOffset && cur.startOffset === cur.endOffset && cur.startOffset === prev.startOffset;
    if (cur.startOffset < prev.endOffset || zeroSame) {
      throw new ToolError('invalid_range', `edits[${prev.index}] and edits[${cur.index}] overlap.`);
    }
  }
  buf.begin_user_action();
  try {
    for (let i = sorted.length - 1; i >= 0; i--) {
      const e = sorted[i];
      const gtStart = gtOffsetOf(text, e.startOffset);
      const gtEnd = gtOffsetOf(text, e.endOffset);
      const startIter = buf.get_iter_at_offset(gtStart);
      const endIter = buf.get_iter_at_offset(gtEnd);
      buf.delete(startIter, endIter);
      const insIter = buf.get_iter_at_offset(gtStart);
      buf.insert(insIter, e.newText, -1);
    }
  } finally {
    buf.end_user_action();
  }
  const after = bufferSnapshotOf(app, root, buf);
  return { ...after, edits_applied: edits.length };
}

function editorPageForBuffer(wb, buf) {
  const pages = getEditorPages(wb, buf);
  return pages[0] ?? null;
}

async function bufferSave(app, params) {
  const { root, wb, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${rel}`);
  checkBufferGuard(snap, params, 'conflict');
  if (snap.changed_on_disk) {
    throw new ToolError('conflict', `File changed on disk since buffer was loaded: ${rel}`);
  }
  const page = editorPageForBuffer(wb, buf);
  if (!page) throw new ToolError('unsupported', `Buffer is not open in an editor page: ${rel}`);
  await new Promise((resolve, reject) => {
    page.save_async(null, (_source, res) => {
      try {
        page.save_finish(res);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }).catch((e) => {
    if (e instanceof ToolError) throw e;
    throw new ToolError('command_failed', `Could not save ${rel}: ${e?.message ?? e}`);
  });
  const after = bufferSnapshotOf(app, root, buf);
  return { saved: true, ...after };
}

async function bufferReload(app, params) {
  const { ctx, root, wb, buf, file, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  checkBufferGuard(snap, params, 'conflict');
  const page = editorPageForBuffer(wb, buf);
  if (page) {
    await new Promise((resolve, reject) => {
      page.discard_changes_async(null, (_source, res) => {
        try {
          page.discard_changes_finish(res);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    }).catch((e) => {
      if (e instanceof ToolError) throw e;
      throw new ToolError('command_failed', `Could not reload ${rel}: ${e?.message ?? e}`);
    });
  } else {
    const bm = Ide.BufferManager.from_context(ctx);
    await new Promise((resolve, reject) => {
      bm.load_file_async(file, Ide.BufferOpenFlags.FORCE_RELOAD, null, null, (_source, res) => {
        try {
          bm.load_file_finish(res);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    }).catch((e) => {
      if (e instanceof ToolError) throw e;
      throw new ToolError('command_failed', `Could not reload ${rel}: ${e?.message ?? e}`);
    });
  }
  const bm = Ide.BufferManager.from_context(ctx);
  const fresh = requireContextBuffer(bm, file) ?? buf;
  const after = bufferSnapshotOf(app, root, fresh);
  return { reloaded: true, ...after };
}

async function bufferFormat(app, params) {
  const { root, wb, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${rel}`);
  checkBufferGuard(snap, params, 'conflict');
  if (!hasFormatter(buf)) throw new ToolError('unsupported', `No formatter is available for: ${rel}`);
  const page = editorPageForBuffer(wb, buf);
  const defaults = page ? getViewFormatOptions(page) : { tab_width: 8, insert_spaces: false };
  const tabWidth = Number.isInteger(params?.tab_width) ? params.tab_width : defaults.tab_width;
  const insertSpaces = typeof params?.insert_spaces === 'boolean' ? params.insert_spaces : defaults.insert_spaces;
  let options;
  try {
    options = Ide.FormatterOptions.new();
    options.set_tab_width(tabWidth);
    options.set_insert_spaces(insertSpaces);
  } catch (e) {
    throw new ToolError('unsupported', `Cannot create formatter options: ${e?.message ?? e}`);
  }
  const formatted = await new Promise((resolve, reject) => {
    buf.format_selection_async(options, null, (_source, res) => {
      try {
        resolve(buf.format_selection_finish(res));
      } catch (e) {
        reject(e);
      }
    });
  }).catch((e) => {
    if (e instanceof ToolError) throw e;
    throw new ToolError('command_failed', `Formatter failed for ${rel}: ${e?.message ?? e}`);
  });
  const after = bufferSnapshotOf(app, root, buf);
  return {
    formatted: formatted !== false,
    ...after,
    format_options: { tab_width: tabWidth, insert_spaces: insertSpaces },
  };
}

function bufferUndoRedo(app, params, action) {
  const { root, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${rel}`);
  checkBufferGuard(snap, params, 'conflict');
  let can = false;
  try {
    can =
      action === 'undo'
        ? !!(buf.get_can_undo?.() ?? buf.can_undo?.())
        : !!(buf.get_can_redo?.() ?? buf.can_redo?.());
  } catch {
    can = false;
  }
  if (!can) {
    throw new ToolError('invalid_params', `Buffer has nothing to ${action}.`, {
      buffer_id: snap.buffer_id,
      path: rel,
      [`can_${action}`]: false,
    });
  }
  if (action === 'undo') buf.undo();
  else buf.redo();
  const after = bufferSnapshotOf(app, root, buf);
  return action === 'undo' ? { undone: true, ...after } : { redone: true, ...after };
}

function bufferUndo(app, params) {
  return bufferUndoRedo(app, params, 'undo');
}

function bufferRedo(app, params) {
  return bufferUndoRedo(app, params, 'redo');
}

function waitForBufferUnloaded(bm, file, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      let still = null;
      try {
        still = requireContextBuffer(bm, file);
      } catch {
        still = null;
      }
      if (!still) {
        resolve(true);
        return GLib.SOURCE_REMOVE;
      }
      if (Date.now() - started >= timeoutMs) {
        resolve(false);
        return GLib.SOURCE_REMOVE;
      }
      return GLib.SOURCE_CONTINUE;
    };
    if (check() === GLib.SOURCE_REMOVE) return;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
      const again = check();
      if (again === GLib.SOURCE_CONTINUE) {
        return GLib.SOURCE_CONTINUE;
      }
      return GLib.SOURCE_REMOVE;
    });
  });
}

function forceClosePages(wb, buf, rel) {
  const pages = getEditorPages(wb, buf);
  if (pages.length === 0) {
    throw new ToolError('unsupported', `Buffer is not open in an editor page: ${rel}`);
  }
  for (const page of pages) {
    try {
      page.force_close();
    } catch (e) {
      throw new ToolError('command_failed', `Could not close ${rel}: ${e?.message ?? e}`);
    }
  }
  pages.length = 0;
}

async function bufferClose(app, params) {
  let { ctx, root, wb, buf, file, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  checkBufferGuard(snap, params, 'conflict');
  const bufferId = snap.buffer_id;
  const dirty = snap.dirty;
  forceClosePages(wb, buf, rel);
  // Drop JS wrappers so page/buffer disposal can run without double-dispose.
  buf = null;
  wb = null;
  system.gc();
  const bm = Ide.BufferManager.from_context(ctx);
  const unloaded = await waitForBufferUnloaded(bm, file, 500);
  return { closed: true, buffer_id: bufferId, path: rel, discarded: dirty, buffer_unloaded: unloaded };
}

// ── Project file mutations (R4) ──────────────────────────────────────────────

function pathExistsLstat(abs) {
  try {
    Gio.File.new_for_path(abs).query_info(
      'standard::type',
      Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
      null
    );
    return true;
  } catch {
    return false;
  }
}

function resolveMutationPath(root, input, opts = {}) {
  const res = resolveProjectPath(root, input, opts);
  if (typeof input === 'string' && input.length > 0) {
    const raw = input.startsWith('/') ? input : GLib.build_filenamev([root, input]);
    const lexical = GLib.canonicalize_filename(raw, null);
    if (lexical !== res.path && GLib.file_test(lexical, GLib.FileTest.IS_SYMLINK)) {
      throw new ToolError('unsupported', `Symlink paths are not supported for file mutations: ${res.rel || '.'}`);
    }
  }
  return res;
}

function requireParentDir(abs, rel) {
  const parent = GLib.path_get_dirname(abs);
  if (!GLib.file_test(parent, GLib.FileTest.IS_DIR)) {
    throw new ToolError('not_found', `Parent directory does not exist for: ${rel}`);
  }
}

function fileCreate(app, params) {
  const { root } = requireProject(app);
  const { path: abs, rel } = resolveMutationPath(root, params?.path, { mustExist: false });
  if (!rel) throw new ToolError('not_found', 'Path must not be the project root.');
  if (pathExistsLstat(abs)) throw new ToolError('conflict', `Path already exists: ${rel}`);
  requireParentDir(abs, rel);
  const content = params?.content;
  if (typeof content !== 'string') throw new ToolError('invalid_params', 'content must be a string.');
  if (content.includes('\0')) throw new ToolError('unsupported', 'Content contains NUL bytes.');
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > MAX_FILE_BYTES) {
    throw new ToolError('unsupported', `Content is ${bytes.length} bytes, above the ${MAX_FILE_BYTES}-byte limit.`);
  }
  const f = Gio.File.new_for_path(abs);
  let stream;
  try {
    stream = f.create(Gio.FileCreateFlags.NONE, null);
  } catch (e) {
    throw new ToolError('command_failed', `Cannot create ${rel}: ${e?.message ?? e}`);
  }
  try {
    if (bytes.length > 0) stream.write_all(bytes, null);
    stream.close(null);
  } catch (e) {
    try {
      stream.close(null);
    } catch {
      /* ignore */
    }
    throw new ToolError('command_failed', `Cannot write ${rel}: ${e?.message ?? e}`);
  }
  return { created: true, path: rel, bytes: bytes.length };
}

async function fileRename(app, params) {
  const { wb, ctx, root } = requireProject(app);
  const src = resolveMutationPath(root, params?.path, { mustExist: true });
  const dst = resolveMutationPath(root, params?.new_path, { mustExist: false });
  if (!dst.rel) throw new ToolError('not_found', 'Destination must not be the project root.');
  if (dst.path === src.path) throw new ToolError('invalid_params', 'Source and destination are the same path.');
  let srcInfo;
  try {
    srcInfo = Gio.File.new_for_path(src.path).query_info('standard::type', Gio.FileQueryInfoFlags.NONE, null);
  } catch {
    throw new ToolError('not_found', `Source file does not exist: ${src.rel}`);
  }
  if (srcInfo.get_file_type() !== Gio.FileType.REGULAR) {
    throw new ToolError('invalid_params', `Only regular files can be renamed: ${src.rel}`);
  }
  if (pathExistsLstat(dst.path)) throw new ToolError('conflict', `Destination already exists: ${dst.rel}`);
  requireParentDir(dst.path, dst.rel);
  const bm = Ide.BufferManager.from_context(ctx);
  const srcFile = Gio.File.new_for_path(src.path);
  const openBuf = requireContextBuffer(bm, srcFile);
  if (openBuf) {
    if (openBuf.get_loading()) throw new ToolError('builder_busy', `Buffer ${src.rel} is still loading.`);
    if (openBuf.get_failed?.()) throw new ToolError('command_failed', `Buffer ${src.rel} failed to load.`);
    if (openBuf.get_modified()) {
      throw new ToolError('conflict', `Open buffer has unsaved changes; save or discard it before renaming: ${src.rel}`);
    }
  }
  let project;
  try {
    project = Ide.Project.from_context(ctx);
  } catch {
    project = null;
  }
  if (!project) throw new ToolError('unsupported', 'Project object is not available.');
  await new Promise((resolve, reject) => {
    project.rename_file_async(srcFile, Gio.File.new_for_path(dst.path), null, (_source, res) => {
      try {
        project.rename_file_finish(res);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }).catch((e) => {
    if (e instanceof ToolError) throw e;
    throw new ToolError('command_failed', `Cannot rename ${src.rel}: ${e?.message ?? e}`);
  });
  void wb;
  return { renamed: true, path: src.rel, new_path: dst.rel };
}

async function fileDelete(app, params) {
  const { wb, ctx, root } = requireProject(app);
  const src = resolveMutationPath(root, params?.path, { mustExist: true });
  let info;
  try {
    info = Gio.File.new_for_path(src.path).query_info('standard::type', Gio.FileQueryInfoFlags.NONE, null);
  } catch {
    throw new ToolError('not_found', `File does not exist: ${src.rel}`);
  }
  if (info.get_file_type() !== Gio.FileType.REGULAR) {
    throw new ToolError('invalid_params', `Only regular files can be deleted: ${src.rel}`);
  }
  const bm = Ide.BufferManager.from_context(ctx);
  const file = Gio.File.new_for_path(src.path);
  let openBuf = requireContextBuffer(bm, file);
  if (openBuf) {
    if (openBuf.get_loading()) throw new ToolError('builder_busy', `Buffer ${src.rel} is still loading.`);
    if (openBuf.get_failed?.()) throw new ToolError('command_failed', `Buffer ${src.rel} failed to load.`);
    if (openBuf.get_modified()) {
      throw new ToolError('conflict', `Open buffer has unsaved changes; save or discard it before deleting: ${src.rel}`);
    }
    forceClosePages(wb, openBuf, src.rel);
    openBuf = null;
    system.gc();
    const unloaded = await waitForBufferUnloaded(bm, file, 500);
    if (!unloaded) throw new ToolError('command_failed', `Could not close open buffer before deleting: ${src.rel}`);
  }
  try {
    file.delete(null);
  } catch (e) {
    throw new ToolError('command_failed', `Cannot delete ${src.rel}: ${e?.message ?? e}`);
  }
  return { deleted: true, path: src.rel };
}

// ── Diagnostics (R5) ──────────────────────────────────────────────────────────

function diagnosticsToJson(diagList, root) {
  const out = [];
  if (!diagList) return out;
  let n = 0;
  try {
    n = diagList.get_n_items();
  } catch {
    return out;
  }
  for (let i = 0; i < n; i++) {
    let d = null;
    try {
      d = diagList.get_item(i);
    } catch {
      d = null;
    }
    if (d) out.push(describeDiagnostic(d, root));
  }
  return out;
}

function describeDiagnostic(d, root) {
  let filePath = null;
  try {
    filePath = d.get_file?.()?.get_path?.() ?? null;
  } catch {
    filePath = null;
  }
  let loc = null;
  try {
    loc = d.get_location?.() ?? null;
  } catch {
    loc = null;
  }
  if (!filePath && loc) {
    try {
      filePath = loc.get_file?.()?.get_path?.() ?? null;
    } catch {
      filePath = null;
    }
  }
  let range = null;
  try {
    const nRanges = typeof d.get_n_ranges === 'function' ? d.get_n_ranges() : 0;
    if (nRanges > 0) {
      const r = d.get_range(0);
      const b = positionJson(r?.get_begin?.() ?? null);
      const e = positionJson(r?.get_end?.() ?? null);
      if (b && e) range = { start: b, end: e };
    }
  } catch {
    range = null;
  }
  if (!range) {
    const p = positionJson(loc);
    if (p) range = { start: p, end: p };
  }
  let message = '';
  try {
    message = d.get_text?.() ?? '';
  } catch {
    message = '';
  }
  let severity = 'unknown';
  try {
    const value = d.get_severity?.();
    severity = SEVERITIES[value] ?? String(value);
  } catch {
    severity = 'unknown';
  }
  return {
    file: displayPath(root, filePath),
    severity,
    message,
    range,
    source: null,
  };
}

function refreshDiagnostics(dm, file, buffer, waitMs) {
  return new Promise((resolve) => {
    let before = 0;
    try {
      before = dm.get_sequence_for_file(file);
    } catch {
      before = 0;
    }
    try {
      dm.rediagnose(buffer);
    } catch {
      resolve({ waited_ms: 0, fresh: false });
      return;
    }
    const started = Date.now();
    let settled = false;
    let timerId = 0;
    const finish = (fresh) => {
      if (settled) return;
      settled = true;
      if (timerId) {
        try {
          GLib.source_remove(timerId);
        } catch {
          /* ignore */
        }
        timerId = 0;
      }
      resolve({ waited_ms: Date.now() - started, fresh });
    };
    timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
      try {
        const seq = dm.get_sequence_for_file(file);
        const busy = dm.get_busy();
        if (seq !== before && !busy) {
          timerId = 0;
          finish(true);
          return GLib.SOURCE_REMOVE;
        }
      } catch {
        /* keep polling */
      }
      if (Date.now() - started >= waitMs) {
        timerId = 0;
        finish(false);
        return GLib.SOURCE_REMOVE;
      }
      return GLib.SOURCE_CONTINUE;
    });
  });
}

async function diagnosticsGet(app, params) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DiagnosticsManager.from_context(ctx);
  const bm = Ide.BufferManager.from_context(ctx);
  let waitMs = 0;
  if (params?.wait_ms !== undefined) {
    const w = params.wait_ms;
    if (!Number.isFinite(w) || w < 0 || w > 10000) {
      throw new ToolError('invalid_params', 'wait_ms must be a number between 0 and 10000.');
    }
    waitMs = Math.floor(w);
  }
  const pathParam = params?.path;
  const bufferId = params?.buffer_id;
  if (pathParam !== undefined || bufferId !== undefined) {
    let file;
    let rel;
    if (bufferId !== undefined) {
      if (typeof bufferId !== 'string' || bufferId.length === 0) {
        throw new ToolError('invalid_params', 'buffer_id must be a non-empty string.');
      }
      let uriFile;
      try {
        uriFile = Gio.File.new_for_uri(bufferId);
      } catch {
        throw new ToolError('not_found', `Invalid buffer_id URI: ${bufferId}`);
      }
      const abs = uriFile.get_path?.() ?? null;
      if (!abs) throw new ToolError('not_in_project', 'buffer_id does not refer to a local file.');
      const resolved = resolveProjectPath(root, abs, { mustExist: false });
      rel = resolved.rel;
      file = Gio.File.new_for_path(resolved.path);
    } else {
      if (typeof pathParam !== 'string' || pathParam.length === 0) {
        throw new ToolError('invalid_params', 'path must be a non-empty string.');
      }
      const resolved = resolveProjectPath(root, pathParam, { mustExist: false });
      rel = resolved.rel;
      file = Gio.File.new_for_path(resolved.path);
    }
    let buf = null;
    try {
      buf = requireContextBuffer(bm, file);
    } catch {
      buf = null;
    }
    let wait = { waited_ms: 0, fresh: false };
    if (buf && waitMs > 0) wait = await refreshDiagnostics(dm, file, buf, waitMs);
    const diagnostics = diagnosticsToJson(dm.get_diagnostics_for_file(file), root);
    return {
      scope: 'file',
      file: rel,
      busy: dm.get_busy(),
      waited_ms: wait.waited_ms,
      fresh: wait.fresh,
      count: diagnostics.length,
      diagnostics,
    };
  }

  const buffers = [];
  bm.foreach((b) => buffers.push(b));
  let waited = 0;
  let freshAll = true;
  if (waitMs > 0) {
    const deadline = Date.now() + waitMs;
    for (const b of buffers) {
      const f = b.get_file?.() ?? null;
      if (!f) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        freshAll = false;
        break;
      }
      const r = await refreshDiagnostics(dm, f, b, remaining);
      waited = Math.max(waited, r.waited_ms);
      if (!r.fresh) freshAll = false;
    }
  }
  const files = [];
  let total = 0;
  for (const b of buffers) {
    const f = b.get_file?.() ?? null;
    if (!f) continue;
    const abs = f.get_path?.() ?? null;
    const rel = abs ? displayPath(root, abs) : `buffer:${b.dup_title?.() ?? ''}`;
    const diagnostics = diagnosticsToJson(dm.get_diagnostics_for_file(f), root);
    if (diagnostics.length > 0) files.push({ file: rel, count: diagnostics.length, diagnostics });
    total += diagnostics.length;
  }
  files.sort((a, b) => String(a.file).localeCompare(String(b.file)));
  return {
    scope: 'open_buffers',
    busy: dm.get_busy(),
    open_buffers_checked: buffers.length,
    files_with_diagnostics: files.length,
    count: total,
    waited_ms: waited,
    fresh: waitMs > 0 ? freshAll : false,
    files,
  };
}

// ── Dispatch & D-Bus export ───────────────────────────────────────────────────

const HANDLERS = {
  Ping: () => ({ pong: true, plugin_version: PLUGIN_VERSION, protocol: PROTOCOL_VERSION }),
  Status: (app) => status(app),
  OpenProject: (app, params) => openProject(app, params),
  ProjectInfo: (app) => projectInfo(app),
  ProjectFiles: (app, params) => projectFiles(app, params),
  WorkbenchState: (app) => workbenchState(app),
  FileOpen: (app, params) => fileOpen(app, params),
  WorkbenchFocus: (app, params) => workbenchFocus(app, params),
  BufferList: (app) => bufferList(app),
  BufferRead: (app, params) => bufferRead(app, params),
  BufferSnapshot: (app, params) => bufferSnapshot(app, params),
  BufferApplyEdits: (app, params) => bufferApplyEdits(app, params),
  BufferSave: (app, params) => bufferSave(app, params),
  BufferReload: (app, params) => bufferReload(app, params),
  BufferFormat: (app, params) => bufferFormat(app, params),
  BufferUndo: (app, params) => bufferUndo(app, params),
  BufferRedo: (app, params) => bufferRedo(app, params),
  BufferClose: (app, params) => bufferClose(app, params),
  FileCreate: (app, params) => fileCreate(app, params),
  FileRename: (app, params) => fileRename(app, params),
  FileDelete: (app, params) => fileDelete(app, params),
  DiagnosticsGet: (app, params) => diagnosticsGet(app, params),
};

async function dispatch(app, method, params) {
  const handler = HANDLERS[method];
  if (!handler) return fail('unsupported', `Unknown bridge method: ${method}`);
  try {
    const result = await handler(app, params ?? {});
    return ok(result);
  } catch (e) {
    if (e instanceof ToolError) return fail(e.code, e.message, e.details);
    return fail('internal', String(e?.message ?? e));
  }
}

export var BuilderMcpAddin = GObject.registerClass(
  {
    Implements: [Ide.ApplicationAddin],
  },
  class BuilderMcpAddin extends GObject.Object {
    vfunc_load(app) {
      this._app = app;
      this._connection = null;
      this._registrationId = 0;
      this._busOwnerId = 0;
      this._nodeInfo = Gio.DBusNodeInfo.new_for_xml(NODE_XML);

      this._busOwnerId = Gio.bus_own_name(
        Gio.BusType.SESSION,
        BUS_NAME,
        Gio.BusNameOwnerFlags.NONE,
        (connection) => this._onBusAcquired(connection),
        () => log(`acquired ${BUS_NAME}`),
        () => log(`lost ${BUS_NAME}`)
      );

      log(`loaded plugin ${PLUGIN_VERSION}`);
    }

    vfunc_unload(app) {
      if (this._connection && this._registrationId) {
        this._connection.unregister_object(this._registrationId);
        this._registrationId = 0;
      }
      if (this._busOwnerId) {
        Gio.bus_unown_name(this._busOwnerId);
        this._busOwnerId = 0;
      }
      this._connection = null;
      this._app = null;
      log('unloaded plugin');
    }

    _onBusAcquired(connection) {
      this._connection = connection;
      try {
        this._registrationId = connection.register_object(
          OBJECT_PATH,
          this._nodeInfo.interfaces[0],
          (conn, sender, objectPath, interfaceName, methodName, parameters, invocation) => {
            this._onMethodCall(conn, methodName, parameters, invocation);
          },
          null,
          null
        );
        log(`exported ${OBJECT_PATH}`);
      } catch (e) {
        log(`failed to export object: ${e.message ?? e}`);
      }
    }

    _reply(invocation, envelope) {
      try {
        invocation.return_value(new GLib.Variant('(s)', [JSON.stringify(envelope)]));
      } catch (e) {
        log(`failed to send reply: ${e.message ?? e}`);
      }
    }

    _onMethodCall(connection, methodName, parameters, invocation) {
      if (methodName !== 'Call') {
        try {
          invocation.return_dbus_error(
            'org.gnome.Builder.Mcp1.UnknownMethod',
            `Unknown method: ${methodName}`
          );
        } catch {
          /* invocation already closed */
        }
        return;
      }

      let method = '';
      let paramsJson = '{}';
      try {
        [method, paramsJson] = parameters.deepUnpack();
      } catch (e) {
        this._reply(invocation, fail('invalid_params', `Invalid parameters: ${e.message ?? e}`));
        return;
      }

      let params = {};
      try {
        params = paramsJson ? JSON.parse(paramsJson) : {};
      } catch (e) {
        this._reply(invocation, fail('invalid_params', `Invalid params JSON: ${e.message ?? e}`));
        return;
      }

      dispatch(this._app, method, params)
        .then((envelope) => this._reply(invocation, envelope))
        .catch((e) => this._reply(invocation, fail('internal', String(e?.message ?? e))));
    }
  }
);
