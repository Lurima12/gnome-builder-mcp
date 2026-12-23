// builder-mcp.js — GNOME Builder plugin exposing the internal D-Bus bridge.
// Loaded as an Ide.ApplicationAddin by libpeas (Loader=gjs).
// Every request runs on Builder's GTK main thread (session D-Bus dispatch).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Ide from 'gi://Ide';
import Panel from 'gi://Panel';
import Peas from 'gi://Peas?version=2';
import Vte from 'gi://Vte?version=3.91';
import system from 'system';

const BUS_NAME = 'org.gnome.Builder.Mcp';
const OBJECT_PATH = '/org/gnome/Builder/Mcp';
const PLUGIN_VERSION = '0.1.0';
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
    jobs: { active: activeJobCount() },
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

// ── Jobs, build, run (R7) ────────────────────────────────────────────────────

const MAX_JOB_OUTPUT_BYTES = 1024 * 1024;
const MAX_TERMINAL_OUTPUT_BYTES = 512 * 1024;
const MAX_RECENT_JOBS = 40;

function concatByteParts(parts, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function decodeUtf8Prefix(bytes) {
  if (!bytes || bytes.length === 0) return { text: '', used: 0 };
  let used = bytes.length;
  let valid = false;
  for (let trim = 0; trim <= 3 && trim < bytes.length; trim++) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.length - trim));
      used = bytes.length - trim;
      valid = true;
      break;
    } catch {
      /* try shorter */
    }
  }
  if (!valid) used = bytes.length;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)), used };
  } catch {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(0, used)), used };
  }
}

class OutputBuffer {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.start = 0;
    this.end = 0;
  }

  appendBytes(input) {
    if (!input || input.length === 0) return;
    const data = input instanceof Uint8Array ? input.slice() : new Uint8Array(input);
    if (data.length === 0) return;
    this.chunks.push({ offset: this.end, data });
    this.end += data.length;
    while (this.end - this.start > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0];
      const excess = this.end - this.start - this.maxBytes;
      if (first.data.length <= excess) {
        this.chunks.shift();
        this.start += first.data.length;
      } else {
        this.chunks[0] = { offset: first.offset + excess, data: first.data.subarray(excess) };
        this.start += excess;
      }
    }
  }

  appendText(text) {
    if (!text) return;
    this.appendBytes(new TextEncoder().encode(text));
  }

  readText(cursor, maxBytes) {
    if (!Number.isInteger(cursor) || cursor < 0) {
      throw new ToolError('invalid_params', 'cursor must be a non-negative integer.');
    }
    if (cursor > this.end) {
      throw new ToolError('invalid_params', `cursor ${cursor} is past the end of output (${this.end}).`);
    }
    let dropped = false;
    let droppedBytes = 0;
    let pos = cursor;
    if (pos < this.start) {
      dropped = true;
      droppedBytes = this.start - pos;
      pos = this.start;
    }
    const readStart = pos;
    let remaining = maxBytes;
    const parts = [];
    let copied = 0;
    for (const chunk of this.chunks) {
      if (remaining <= 0) break;
      const cStart = chunk.offset;
      const cEnd = chunk.offset + chunk.data.length;
      if (cEnd <= pos) continue;
      const from = Math.max(pos, cStart) - cStart;
      const take = Math.min(chunk.data.length - from, remaining);
      if (take <= 0) continue;
      parts.push(chunk.data.subarray(from, from + take));
      copied += take;
      pos += take;
      remaining -= take;
    }
    const combined = copied > 0 ? concatByteParts(parts, copied) : new Uint8Array(0);
    const decoded = decodeUtf8Prefix(combined);
    const nextCursor = readStart + decoded.used;
    return {
      text: decoded.text,
      nextCursor,
      bytesRead: decoded.used,
      dropped,
      droppedBytes,
      hasMore: nextCursor < this.end,
      outputStartCursor: this.start,
      outputEndCursor: this.end,
    };
  }
}

const jobRegistry = { jobs: new Map(), seq: 1 };

function activeJobCount() {
  let count = 0;
  for (const job of jobRegistry.jobs.values()) if (job.state === 'running') count += 1;
  return count;
}

function stopJobMonitor(job) {
  if (job.monitorId) {
    try {
      GLib.source_remove(job.monitorId);
    } catch {
      /* ignore */
    }
    job.monitorId = 0;
  }
}

function pruneJobRegistry() {
  const finished = [...jobRegistry.jobs.values()]
    .filter((j) => j.state !== 'running')
    .sort((a, b) => b.seq - a.seq);
  for (let i = MAX_RECENT_JOBS; i < finished.length; i++) {
    jobRegistry.jobs.delete(finished[i].job_id);
  }
}

function createJob(app, root, fields) {
  const seq = jobRegistry.seq++;
  const now = new Date().toISOString();
  const job = {
    job_id: `job-${seq}`,
    seq,
    state: 'running',
    created_at: now,
    started_at: now,
    finished_at: null,
    exit_code: null,
    signal: null,
    error: null,
    cancel_requested: false,
    output: new OutputBuffer(MAX_JOB_OUTPUT_BYTES),
    cancel: null,
    cleanup: null,
    monitorId: 0,
    ...fields,
  };
  jobRegistry.jobs.set(job.job_id, job);
  job.monitorId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
    if (job.state !== 'running') {
      job.monitorId = 0;
      return GLib.SOURCE_REMOVE;
    }
    let currentRoot = null;
    try {
      const wb = app.get_active_workbench?.() ?? null;
      currentRoot = projectRootIfAny(wb);
    } catch {
      currentRoot = null;
    }
    if (currentRoot !== root) {
      job.monitorId = 0;
      try {
        job.cancel?.();
      } catch {
        /* ignore */
      }
      finishJob(job, 'interrupted', { error: 'Project closed or switched while the job was running.' });
      return GLib.SOURCE_REMOVE;
    }
    return GLib.SOURCE_CONTINUE;
  });
  pruneJobRegistry();
  return job;
}

function finishJob(job, state, extra = {}) {
  if (job.state !== 'running') return false;
  job.state = state;
  job.finished_at = new Date().toISOString();
  if (extra.exit_code !== undefined) job.exit_code = extra.exit_code;
  if (extra.signal !== undefined) job.signal = extra.signal;
  if (extra.error !== undefined) job.error = extra.error;
  if (extra.error_count !== undefined) job.error_count = extra.error_count;
  if (extra.warning_count !== undefined) job.warning_count = extra.warning_count;
  stopJobMonitor(job);
  const cleanup = job.cleanup;
  job.cleanup = null;
  job.cancel = null;
  try {
    cleanup?.();
  } catch {
    /* ignore */
  }
  pruneJobRegistry();
  return true;
}

function jobPublic(job) {
  const pub = {
    job_id: job.job_id,
    kind: job.kind,
    state: job.state,
    title: job.title,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
    exit_code: job.exit_code,
    signal: job.signal,
    error: job.error,
    cancel_requested: job.cancel_requested,
    cursor_start: job.output.start,
    cursor_end: job.output.end,
    output_bytes: job.output.end - job.output.start,
  };
  for (const key of [
    'phase',
    'target',
    'builddir',
    'command_id',
    'display_name',
    'argv',
    'cwd',
    'error_count',
    'warning_count',
  ]) {
    if (job[key] !== undefined) pub[key] = job[key];
  }
  return pub;
}

function jobsList() {
  const jobs = [...jobRegistry.jobs.values()].sort((a, b) => a.seq - b.seq).map((job) => jobPublic(job));
  return { active_count: activeJobCount(), count: jobs.length, jobs };
}

function jobGet(params) {
  const jobId = params?.job_id;
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new ToolError('invalid_params', 'job_id must be a non-empty string.');
  }
  const job = jobRegistry.jobs.get(jobId);
  if (!job) throw new ToolError('not_found', `No job with id ${jobId}.`);
  return jobPublic(job);
}

function jobRead(params) {
  const jobId = params?.job_id;
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new ToolError('invalid_params', 'job_id must be a non-empty string.');
  }
  const job = jobRegistry.jobs.get(jobId);
  if (!job) throw new ToolError('not_found', `No job with id ${jobId}.`);
  const cursor = params?.cursor === undefined ? 0 : params.cursor;
  const maxBytes = params?.max_bytes === undefined ? 65536 : params.max_bytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 4 || maxBytes > 1048576) {
    throw new ToolError('invalid_params', 'max_bytes must be an integer between 4 and 1048576.');
  }
  let read;
  try {
    read = job.output.readText(cursor, maxBytes);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError('invalid_params', e?.message ?? String(e));
  }
  return {
    ...jobPublic(job),
    text: read.text,
    cursor: read.nextCursor,
    next_cursor: read.nextCursor,
    bytes_read: read.bytesRead,
    dropped: read.dropped,
    dropped_bytes: read.droppedBytes,
    truncated: read.hasMore,
    has_more: read.hasMore,
    eof: job.state !== 'running' && read.nextCursor >= job.output.end,
    output_start_cursor: read.outputStartCursor,
    output_end_cursor: read.outputEndCursor,
  };
}

function jobCancel(app, params) {
  const jobId = params?.job_id;
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new ToolError('invalid_params', 'job_id must be a non-empty string.');
  }
  const job = jobRegistry.jobs.get(jobId);
  if (!job) throw new ToolError('not_found', `No job with id ${jobId}.`);
  if (params?.expected_state !== undefined && job.state !== params.expected_state) {
    throw new ToolError('conflict', `Job ${jobId} is no longer ${params.expected_state} (state: ${job.state}).`);
  }
  if (job.state !== 'running') {
    throw new ToolError('conflict', `Job ${jobId} is not running (state: ${job.state}).`);
  }
  job.cancel_requested = true;
  try {
    job.cancel?.();
  } catch (e) {
    throw new ToolError('command_failed', `Could not cancel job ${jobId}: ${e?.message ?? e}`);
  }
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
    if (job.state === 'running') {
      try {
        job.cancel?.();
      } catch {
        /* ignore */
      }
      finishJob(job, 'cancelled', { error: 'Cancellation requested; job did not exit promptly.' });
    }
    return GLib.SOURCE_REMOVE;
  });
  return { job_id: jobId, cancel_requested: true, state: job.state };
}

function readActionStateString(obj, actionName) {
  try {
    const variant = obj.get_action_state?.(actionName) ?? null;
    if (!variant) return null;
    const value = variant.deepUnpack ? variant.deepUnpack() : variant;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function defaultBuildTarget(ctx) {
  try {
    const muxer = ctx.ref_action_muxer?.() ?? null;
    if (!muxer) return null;
    let value = readActionStateString(muxer, 'build-manager.default-build-target');
    if (value === null) {
      try {
        const group = muxer.get_action_group?.('build-manager') ?? null;
        if (group) value = readActionStateString(group, 'default-build-target');
      } catch {
        /* ignore */
      }
    }
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function fetchBuildTargets(ctx) {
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
            items.push({
              target: t,
              name: t.get_name?.() ?? null,
              display_name: t.get_display_name?.() ?? null,
              kind: ARTIFACT_KINDS[t.get_kind?.() ?? 0] ?? String(t.get_kind?.() ?? 0),
              language: t.get_language?.() ?? null,
              priority: t.get_priority?.() ?? null,
            });
          }
        }
        resolve({ model, items });
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function buildTargetsList(app) {
  const { wb, ctx, root, projectInfo: p } = requireProject(app);
  const bm = Ide.BuildManager.from_context(ctx);
  const cm = Ide.ConfigManager.from_context(ctx);
  const configs = [];
  let currentId = null;
  try {
    const cur = cm.get_current?.() ?? null;
    currentId = cur?.get_id?.() ?? null;
  } catch {
    currentId = null;
  }
  let nConfigs = 0;
  try {
    if (typeof cm.get_n_items === 'function') nConfigs = cm.get_n_items();
  } catch {
    nConfigs = 0;
  }
  for (let i = 0; i < nConfigs; i++) {
    let c = null;
    try {
      c = cm.get_item(i);
    } catch {
      c = null;
    }
    if (!c) continue;
    configs.push({
      id: c.get_id?.() ?? null,
      display_name: c.get_display_name?.() ?? null,
      description: c.get_description?.() ?? null,
      runtime_id: c.get_runtime_id?.() ?? null,
      toolchain_id: c.get_toolchain_id?.() ?? null,
      ready: c.get_ready?.() ?? false,
      dirty: c.get_dirty?.() ?? false,
      current: (c.get_id?.() ?? null) === currentId,
    });
  }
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
  let targets = [];
  let targetError = null;
  try {
    const fetched = await fetchBuildTargets(ctx);
    targets = fetched.items.map(({ target, ...rest }) => rest);
  } catch (e) {
    targetError = e?.message ?? String(e);
  }
  const pipeline = bm.get_pipeline?.() ?? null;
  return {
    root,
    build_system: buildSystem,
    configs,
    current_config_id: currentId,
    targets,
    default_target: defaultBuildTarget(ctx),
    build: {
      pipeline_ready: !!pipeline && !!pipeline.is_ready?.(),
      can_build: !!bm.get_can_build?.(),
      busy: !!bm.get_busy?.(),
    },
    target_error: targetError,
  };
}

async function buildPlan(app, params) {
  const { wb, ctx, root, projectInfo: p } = requireProject(app);
  const kind = params?.kind === 'clean' ? 'clean' : 'build';
  const rebuild = kind === 'build' && params?.rebuild === true;
  const targetName = typeof params?.target === 'string' && params.target.length > 0 ? params.target : null;
  const bm = Ide.BuildManager.from_context(ctx);
  const pipeline = bm.get_pipeline?.() ?? null;
  const canBuild = !!bm.get_can_build?.();
  const ready = !!pipeline && !!pipeline.is_ready?.();
  if (!pipeline || !canBuild || !ready) {
    throw new ToolError(
      'unsupported',
      `Build is not configured or the pipeline is not ready (build system: ${p?.get_build_system_name?.() ?? 'unknown'}). Open or configure the project in Builder and retry.`,
      {
        build_system: p?.get_build_system_name?.() ?? null,
        pipeline: !!pipeline,
        pipeline_ready: ready,
        can_build: canBuild,
      }
    );
  }
  if (bm.get_busy?.()) {
    throw new ToolError('builder_busy', 'A build or clean operation is already running.');
  }
  if (kind === 'clean' && targetName !== null) {
    throw new ToolError(
      'unsupported',
      'Builder pipeline clean is project-wide; omit target to clean build artifacts.',
      { requested_target: targetName }
    );
  }
  let targetInfo = null;
  let availableNames = [];
  if (targetName !== null) {
    let fetched;
    try {
      fetched = await fetchBuildTargets(ctx);
    } catch (e) {
      throw new ToolError('not_found', `Build targets are not available yet: ${e?.message ?? e}`);
    }
    availableNames = fetched.items.map((i) => i.name).filter(Boolean);
    const match = fetched.items.find((i) => i.name === targetName || i.display_name === targetName);
    if (!match) {
      throw new ToolError('not_found', `Unknown build target: ${targetName}`, {
        available_targets: availableNames,
      });
    }
    targetInfo = {
      name: match.name,
      display_name: match.display_name,
      kind: match.kind,
      language: match.language,
      priority: match.priority,
    };
  }
  let config = null;
  try {
    const c = pipeline.get_config?.() ?? null;
    if (c) config = { id: c.get_id?.() ?? null, display_name: c.get_display_name?.() ?? null };
  } catch {
    config = null;
  }
  let buildSystemName = p?.get_build_system_name?.() ?? null;
  try {
    const bs = wb.get_build_system?.() ?? null;
    if (bs) buildSystemName = bs.get_display_name?.() ?? bs.get_id?.() ?? buildSystemName;
  } catch {
    /* keep project info name */
  }
  return {
    kind,
    action: kind === 'clean' ? 'clean' : rebuild ? 'rebuild' : 'build',
    phase: kind === 'clean' ? 'clean' : rebuild ? 'rebuild' : 'build',
    rebuild,
    root,
    build_system: buildSystemName,
    config,
    target: targetInfo,
    target_name: targetInfo?.name ?? null,
    default_target: defaultBuildTarget(ctx),
    builddir: pipeline.get_builddir?.() ?? null,
    srcdir: pipeline.get_srcdir?.() ?? null,
    can_build: canBuild,
    pipeline_ready: ready,
    available_targets: availableNames,
  };
}

function buildStart(app, params) {
  return (async () => {
    const plan = await buildPlan(app, {
      kind: params?.kind,
      target: params?.target,
      rebuild: params?.rebuild,
    });
    const { ctx, root } = requireProject(app);
    const bm = Ide.BuildManager.from_context(ctx);
    const pipeline = bm.get_pipeline();
    if (bm.get_busy?.()) {
      throw new ToolError('conflict', 'A build or clean operation started since preview.');
    }
    if (!pipeline || !pipeline.is_ready?.() || !bm.get_can_build?.()) {
      throw new ToolError('conflict', 'Build pipeline state changed since preview.');
    }
    const phaseMask = Ide.PipelinePhase.BUILD;
    const job = createJob(app, root, {
      kind: plan.kind === 'clean' ? 'clean' : 'build',
      title:
        plan.phase === 'clean'
          ? 'Clean project'
          : `${plan.phase} ${plan.target?.display_name ?? plan.target_name ?? 'project'}`,
      phase: plan.phase,
      target: plan.target_name ?? undefined,
      builddir: plan.builddir ?? undefined,
      display_name: plan.kind === 'clean' ? 'clean' : plan.phase,
    });
    let observerId = 0;
    const onLog = (_stream, message) => {
      try {
        const text = message ?? '';
        job.output.appendText(text.endsWith('\n') ? text : `${text}\n`);
      } catch (e) {
        log(`build log observer failed: ${e?.message ?? e}`);
      }
    };
    try {
      observerId = pipeline.add_log_observer(onLog);
    } catch (e) {
      log(`build log observer unavailable: ${e?.message ?? e}`);
    }
    job.cleanup = () => {
      if (observerId) {
        try {
          pipeline.remove_log_observer(observerId);
        } catch {
          /* ignore */
        }
        observerId = 0;
      }
      job.cleanup = null;
    };
    job.cancel = () => {
      bm.cancel?.();
    };
    const done = (error) => {
      if (job.state !== 'running') return;
      let errorCount = 0;
      let warningCount = 0;
      try {
        errorCount = bm.get_error_count?.() ?? 0;
      } catch {
        errorCount = 0;
      }
      try {
        warningCount = bm.get_warning_count?.() ?? 0;
      } catch {
        warningCount = 0;
      }
      if (error) {
        finishJob(job, job.cancel_requested ? 'cancelled' : 'failed', {
          error: error?.message ?? String(error),
          error_count: errorCount,
          warning_count: warningCount,
        });
      } else {
        finishJob(job, 'succeeded', {
          exit_code: 0,
          error_count: errorCount,
          warning_count: warningCount,
        });
      }
    };
    let targetsArg = null;
    const targetObj = async () => {
      if (!plan.target_name) return null;
      const fetched = await fetchBuildTargets(ctx);
      const match = fetched.items.find((i) => i.name === plan.target_name);
      if (!match) throw new ToolError('conflict', `Build target no longer exists: ${plan.target_name}`);
      return [match.target];
    };
    try {
      if (plan.kind === 'clean') {
        bm.clean_async(phaseMask, null, (_source, res) => {
          let err = null;
          try {
            bm.clean_finish(res);
          } catch (e) {
            err = e;
          }
          done(err);
        });
      } else {
        targetsArg = await targetObj();
        if (plan.phase === 'rebuild') {
          bm.rebuild_async(phaseMask, targetsArg, null, (_source, res) => {
            let err = null;
            try {
              bm.rebuild_finish(res);
            } catch (e) {
              err = e;
            }
            done(err);
          });
        } else {
          bm.build_async(phaseMask, targetsArg, null, (_source, res) => {
            let err = null;
            try {
              bm.build_finish(res);
            } catch (e) {
              err = e;
            }
            done(err);
          });
        }
      }
    } catch (e) {
      try {
        if (observerId) pipeline.remove_log_observer(observerId);
      } catch {
        /* ignore */
      }
      job.cleanup = null;
      stopJobMonitor(job);
      jobRegistry.jobs.delete(job.job_id);
      throw new ToolError('command_failed', `Could not start build: ${e?.message ?? e}`);
    }
    return { ...jobPublic(job), started: true };
  })();
}

function runCommandKindName(kind) {
  return ['unknown', 'application', 'utility', 'test', 'benchmark', 'user_defined'][kind] ?? String(kind);
}

function fetchRunCommands(ctx) {
  return new Promise((resolve, reject) => {
    let rm;
    try {
      rm = Ide.RunManager.from_context(ctx);
    } catch (e) {
      reject(e);
      return;
    }
    rm.list_commands_async(null, (_source, res) => {
      try {
        const model = rm.list_commands_finish(res);
        const items = [];
        if (model) {
          const n = model.get_n_items();
          for (let i = 0; i < n; i++) {
            const cmd = model.get_item(i);
            if (cmd) items.push(cmd);
          }
        }
        resolve(items);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function discoverDefaultRunCommand(ctx) {
  return new Promise((resolve, reject) => {
    let rm;
    try {
      rm = Ide.RunManager.from_context(ctx);
    } catch (e) {
      reject(e);
      return;
    }
    rm.discover_run_command_async(null, (_source, res) => {
      try {
        resolve(rm.discover_run_command_finish(res));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function describeRunCommand(cmd) {
  let argv = null;
  let environ = null;
  let cwd = null;
  try {
    const a = cmd.get_argv?.() ?? null;
    if (a) argv = Array.from(a);
  } catch {
    argv = null;
  }
  try {
    const e = cmd.get_environ?.() ?? null;
    if (e) environ = Array.from(e);
  } catch {
    environ = null;
  }
  try {
    cwd = cmd.get_cwd?.() ?? null;
  } catch {
    cwd = null;
  }
  return {
    id: cmd.get_id?.() ?? null,
    display_name: cmd.get_display_name?.() ?? null,
    kind: runCommandKindName(cmd.get_kind?.() ?? 0),
    can_default: !!cmd.get_can_default?.(),
    priority: cmd.get_priority?.() ?? null,
    argv,
    cwd,
    environ,
  };
}

async function runCommandsList(app) {
  const { ctx, root } = requireProject(app);
  let items;
  try {
    items = await fetchRunCommands(ctx);
  } catch (e) {
    return {
      root,
      count: 0,
      default_command_id: null,
      commands: [],
      error: e?.message ?? String(e),
    };
  }
  let defaultId = null;
  try {
    const def = await discoverDefaultRunCommand(ctx);
    defaultId = def?.get_id?.() ?? null;
  } catch {
    defaultId = null;
  }
  const commands = items.map((cmd) => {
    const desc = describeRunCommand(cmd);
    desc.default = defaultId !== null && desc.id === defaultId;
    return desc;
  });
  return { root, count: commands.length, default_command_id: defaultId, commands };
}

async function resolveRunCommand(ctx, commandId) {
  if (typeof commandId === 'string' && commandId.length > 0) {
    let items;
    try {
      items = await fetchRunCommands(ctx);
    } catch (e) {
      throw new ToolError('unsupported', `Run commands are not available: ${e?.message ?? e}`);
    }
    const match = items.find((cmd) => cmd.get_id?.() === commandId);
    if (!match) {
      throw new ToolError('not_found', `Unknown run command: ${commandId}`, {
        available_commands: items.map((c) => c.get_id?.()).filter(Boolean),
      });
    }
    return match;
  }
  let cmd = null;
  try {
    cmd = await discoverDefaultRunCommand(ctx);
  } catch (e) {
    throw new ToolError('not_found', `No default run command found: ${e?.message ?? e}`);
  }
  if (!cmd) throw new ToolError('not_found', 'No default run command found. Set one in Builder or pass command_id.');
  return cmd;
}

function prepareRunLauncher(ctx, cmd) {
  const runContext = new Ide.RunContext();
  // Builder runs inside a Flatpak sandbox; push_host wraps run commands with
  // flatpak-spawn --host so host tools (cargo, etc.) resolve like Builder's
  // own run manager does for the host runtime.
  try {
    runContext.push_host?.();
  } catch (e) {
    log(`run context push_host failed: ${e?.message ?? e}`);
  }
  try {
    cmd.prepare_to_run(runContext, ctx);
  } catch (e) {
    throw new ToolError('command_failed', `Cannot prepare run command: ${e?.message ?? e}`);
  }
  let workdir = null;
  try {
    workdir = ctx.ref_workdir?.()?.get_path?.() ?? null;
  } catch {
    workdir = null;
  }
  let plannedCwd = null;
  try {
    plannedCwd = runContext.get_cwd?.() ?? null;
  } catch {
    plannedCwd = null;
  }
  if (workdir && (!plannedCwd || plannedCwd === '.' || plannedCwd === '')) {
    try {
      runContext.set_cwd(workdir);
    } catch {
      /* keep command cwd */
    }
  }
  let launcher;
  try {
    launcher = runContext.end();
  } catch (e) {
    throw new ToolError('command_failed', `Cannot build run command: ${e?.message ?? e}`);
  }
  if (!launcher) throw new ToolError('command_failed', 'Run command did not produce a subprocess launcher.');
  let argv = [];
  let cwd = null;
  try {
    const a = launcher.get_argv?.() ?? null;
    if (a) argv = Array.from(a);
  } catch {
    argv = [];
  }
  try {
    cwd = launcher.get_cwd?.() ?? null;
  } catch {
    cwd = null;
  }
  if (!cwd || cwd === '.') {
    try {
      cwd = ctx.ref_workdir?.()?.get_path?.() ?? cwd;
    } catch {
      /* keep cwd */
    }
  }
  return { launcher, argv, cwd };
}

function installBeforeRun(ctx) {
  try {
    const settings = ctx.ref_settings?.('org.gnome.builder.project') ?? null;
    if (settings && typeof settings.get_boolean === 'function') {
      return !!settings.get_boolean('install-before-run');
    }
  } catch (e) {
    log(`install-before-run setting unavailable: ${e?.message ?? e}`);
  }
  return true;
}

function attachJobBuildLog(pipeline, job) {
  let observerId = 0;
  const onLog = (_stream, message) => {
    try {
      const text = message ?? '';
      job.output.appendText(text.endsWith('\n') ? text : `${text}\n`);
    } catch (e) {
      log(`run build-log observer failed: ${e?.message ?? e}`);
    }
  };
  try {
    observerId = pipeline.add_log_observer(onLog);
  } catch (e) {
    log(`run build log observer unavailable: ${e?.message ?? e}`);
  }
  return () => {
    if (observerId) {
      try {
        pipeline.remove_log_observer(observerId);
      } catch {
        /* ignore */
      }
      observerId = 0;
    }
  };
}

async function runPlan(app, params) {
  const { ctx, root } = requireProject(app);
  const commandId = typeof params?.command_id === 'string' && params.command_id.length > 0 ? params.command_id : null;
  const cmd = await resolveRunCommand(ctx, commandId);
  const plan = prepareRunLauncher(ctx, cmd);
  const installFirst = installBeforeRun(ctx);
  if (installFirst) {
    const bm = Ide.BuildManager.from_context(ctx);
    if (bm.get_busy?.()) {
      throw new ToolError('builder_busy', 'A build or clean operation is already running.');
    }
  }
  let displayName = null;
  try {
    displayName = cmd.get_display_name?.() ?? null;
  } catch {
    displayName = null;
  }
  let kind = null;
  try {
    kind = runCommandKindName(cmd.get_kind?.() ?? 0);
  } catch {
    kind = null;
  }
  return {
    command_id: cmd.get_id?.() ?? commandId,
    display_name: displayName,
    kind,
    argv: plan.argv,
    cwd: plan.cwd,
    install_before_run: installFirst,
    project_root: root,
    root,
  };
}

function readSubprocessStream(stream, job, onDone) {
  const pump = () => {
    stream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (source, res) => {
      let bytes = null;
      try {
        bytes = source.read_bytes_finish(res);
      } catch {
        onDone();
        return;
      }
      if (!bytes) {
        onDone();
        return;
      }
      try {
        const raw = bytes.get_data();
        const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        if (data.length === 0) {
          onDone();
          return;
        }
        job.output.appendBytes(data);
      } catch (e) {
        log(`run output append failed: ${e?.message ?? e}`);
        onDone();
        return;
      }
      pump();
    });
  };
  pump();
}

function launchRunProcess(job, plan) {
  let proc;
  try {
    plan.launcher.set_flags(
      Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE | Gio.SubprocessFlags.STDIN_PIPE
    );
    proc = plan.launcher.spawn(null);
  } catch (e) {
    return e;
  }
  let readersTotal = 0;
  let readersDone = 0;
  let procResult = null;
  let completed = false;
  const finalize = () => {
    if (completed || job.state !== 'running') return;
    completed = true;
    job.cleanup = null;
    job.cancel = null;
    let ifExited = false;
    let exitCode = null;
    let ifSignaled = false;
    let termSig = null;
    try {
      ifExited = !!proc.get_if_exited?.();
      if (ifExited) exitCode = proc.get_exit_status?.() ?? null;
      ifSignaled = !!proc.get_if_signaled?.();
      if (ifSignaled) termSig = proc.get_term_sig?.() ?? null;
    } catch {
      /* ignore */
    }
    if (job.cancel_requested) {
      finishJob(job, 'cancelled', { exit_code: exitCode, signal: termSig });
    } else if (procResult?.error || !ifExited || exitCode !== 0 || ifSignaled) {
      finishJob(job, 'failed', {
        exit_code: exitCode,
        signal: termSig,
        error: procResult?.error?.message ?? (ifSignaled ? `Terminated by signal ${termSig}` : null),
      });
    } else {
      finishJob(job, 'succeeded', { exit_code: exitCode ?? 0, signal: null });
    }
  };
  const maybeFinalize = () => {
    if (procResult !== null && readersDone >= readersTotal) finalize();
  };
  const onReaderDone = () => {
    readersDone += 1;
    maybeFinalize();
  };
  job.cancel = () => {
    try {
      proc.force_exit?.();
    } catch {
      /* ignore */
    }
  };
  job.cleanup = () => {
    try {
      proc.force_exit?.();
    } catch {
      /* ignore */
    }
  };
  try {
    const streams = [proc.get_stdout_pipe?.(), proc.get_stderr_pipe?.()].filter(Boolean);
    readersTotal = streams.length;
    for (const s of streams) readSubprocessStream(s, job, onReaderDone);
  } catch (e) {
    log(`cannot read run pipes: ${e?.message ?? e}`);
    readersTotal = 0;
  }
  try {
    proc.wait_async(null, (_source, res) => {
      let err = null;
      try {
        proc.wait_finish(res);
      } catch (e) {
        err = e;
      }
      procResult = { error: err };
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
        finalize();
        return GLib.SOURCE_REMOVE;
      });
      maybeFinalize();
    });
  } catch (e) {
    try {
      proc.force_exit?.();
    } catch {
      /* ignore */
    }
    return e;
  }
  return null;
}

async function runStart(app, params) {
  const { ctx, root } = requireProject(app);
  const commandId = typeof params?.command_id === 'string' && params.command_id.length > 0 ? params.command_id : null;
  const expectedArgv = Array.isArray(params?.expected_argv) ? params.expected_argv.map(String) : null;
  const expectedCwd = typeof params?.expected_cwd === 'string' ? params.expected_cwd : null;
  const cmd = await resolveRunCommand(ctx, commandId);
  const plan = prepareRunLauncher(ctx, cmd);
  if (expectedArgv && JSON.stringify(plan.argv) !== JSON.stringify(expectedArgv)) {
    throw new ToolError('conflict', 'Run command argv changed since preview.');
  }
  if (expectedCwd !== null && plan.cwd !== expectedCwd) {
    throw new ToolError('conflict', 'Run command cwd changed since preview.');
  }
  const installFirst = installBeforeRun(ctx);
  let bm = null;
  let pipeline = null;
  if (installFirst) {
    bm = Ide.BuildManager.from_context(ctx);
    if (bm.get_busy?.()) {
      throw new ToolError('conflict', 'A build or clean operation started since preview.');
    }
    pipeline = bm.get_pipeline?.() ?? null;
  }
  const actualId = cmd.get_id?.() ?? commandId;
  let displayName = actualId ?? 'run';
  try {
    displayName = cmd.get_display_name?.() ?? displayName;
  } catch {
    /* ignore */
  }
  const job = createJob(app, root, {
    kind: 'run',
    title: displayName,
    command_id: actualId,
    display_name: displayName,
    argv: plan.argv,
    cwd: plan.cwd,
    install_before_run: installFirst,
  });
  if (!installFirst) {
    const err = launchRunProcess(job, plan);
    if (err) {
      stopJobMonitor(job);
      jobRegistry.jobs.delete(job.job_id);
      throw new ToolError('command_failed', `Could not start run command: ${err?.message ?? err}`);
    }
    return { ...jobPublic(job), started: true };
  }
  if (!pipeline || !pipeline.is_ready?.() || !bm?.get_can_build?.()) {
    finishJob(job, 'failed', { error: 'Install-before-run requires a ready build pipeline.' });
    return { ...jobPublic(job), started: true };
  }
  let detachLog = attachJobBuildLog(pipeline, job);
  job.cleanup = () => {
    if (detachLog) {
      detachLog();
      detachLog = null;
    }
  };
  job.cancel = () => {
    try {
      bm.cancel?.();
    } catch {
      /* ignore */
    }
  };
  try {
    bm.build_async(Ide.PipelinePhase.INSTALL, null, null, (_source, res) => {
      let err = null;
      try {
        bm.build_finish(res);
      } catch (e) {
        err = e;
      }
      if (detachLog) {
        detachLog();
        detachLog = null;
      }
      if (job.state !== 'running') return;
      if (err) {
        finishJob(job, job.cancel_requested ? 'cancelled' : 'failed', {
          error: `Install before run failed: ${err?.message ?? err}`,
        });
        return;
      }
      const launchErr = launchRunProcess(job, plan);
      if (launchErr) {
        finishJob(job, 'failed', { error: `Could not start run command: ${launchErr?.message ?? launchErr}` });
      }
    });
  } catch (e) {
    if (detachLog) detachLog();
    stopJobMonitor(job);
    jobRegistry.jobs.delete(job.job_id);
    throw new ToolError('command_failed', `Could not start install phase: ${e?.message ?? e}`);
  }
  return { ...jobPublic(job), started: true, installing: true };
}

// ── Terminals (R8) ───────────────────────────────────────────────────────────

const terminalRegistry = new Map();
let nextTerminalSeq = 1;

function isTerminalPage(page) {
  return !!(page && typeof page.get_terminal === 'function' && typeof page.has_exited === 'function');
}

function terminalEntryFor(page) {
  for (const [id, entry] of terminalRegistry) {
    if (entry.page === page) return { id, entry };
  }
  try {
    const terminal = page.get_terminal?.() ?? null;
    if (terminal) {
      for (const [id, entry] of terminalRegistry) {
        try {
          if (entry.page.get_terminal?.() === terminal) return { id, entry };
        } catch {
          /* keep scanning */
        }
      }
    }
  } catch {
    /* fall through */
  }
  const id = `terminal-${nextTerminalSeq++}`;
  const entry = { page, snapshot: '', cwdHint: null, output: new OutputBuffer(MAX_TERMINAL_OUTPUT_BYTES) };
  terminalRegistry.set(id, entry);
  return { id, entry };
}

function terminalIdFor(page) {
  return terminalEntryFor(page).id;
}

function collectTerminalPages(wb) {
  const ws = wb?.get_current_workspace?.() ?? null;
  const pages = [];
  if (ws && typeof ws.foreach_page === 'function') {
    ws.foreach_page((page) => {
      if (isTerminalPage(page)) pages.push(page);
    });
  }
  const keep = new Set();
  for (const page of pages) keep.add(terminalIdFor(page));
  for (const id of [...terminalRegistry.keys()]) {
    if (!keep.has(id)) terminalRegistry.delete(id);
  }
  return pages;
}

function terminalReadyNow(page) {
  let exited = false;
  try {
    exited = !!page.has_exited?.();
  } catch {
    exited = false;
  }
  if (exited) return true;
  let raw = '';
  try {
    raw = page.get_terminal?.()?.get_text_format?.(Vte.Format.TEXT) ?? '';
  } catch {
    raw = '';
  }
  const lines = raw
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => line.length > 0);
  const last = lines[lines.length - 1] ?? '';
  return /[$#%>]$/.test(last);
}

async function waitTerminalReady(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let ready = terminalReadyNow(page);
  while (!ready && Date.now() < deadline) {
    await new Promise((resolve) => {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
      });
    });
    ready = terminalReadyNow(page);
  }
  if (ready && !(page.has_exited?.() ?? false)) {
    await new Promise((resolve) => {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
      });
    });
  }
}

function terminalInfo(root, page) {
  const reg = terminalEntryFor(page);
  const entry = reg.entry;
  const terminal = page.get_terminal?.() ?? null;
  let cwd = null;
  try {
    const uri = page.get_current_directory_uri?.() ?? null;
    if (uri) {
      try {
        const gfile = Gio.File.new_for_uri(uri);
        cwd = gfile.get_path?.() ?? null;
      } catch {
        cwd = null;
      }
      if (!cwd) {
        const match = /^file:\/\/[^/]*(\/.*)$/.exec(uri);
        if (match) {
          try {
            cwd = decodeURIComponent(match[1]);
          } catch {
            cwd = match[1];
          }
        }
      }
    }
  } catch {
    cwd = null;
  }
  if (!cwd) {
    try {
      const f = page.get_file_or_directory?.() ?? null;
      cwd = f?.get_path?.() ?? null;
    } catch {
      cwd = null;
    }
  }
  if (cwd) entry.cwdHint = cwd;
  else cwd = entry.cwdHint || root;
  let title = '';
  try {
    title = page.get_title?.() ?? '';
  } catch {
    title = '';
  }
  let running = true;
  try {
    running = !page.has_exited?.();
  } catch {
    running = true;
  }
  let columns = null;
  let rows = null;
  try {
    columns = terminal?.get_column_count?.() ?? null;
    rows = terminal?.get_row_count?.() ?? null;
  } catch {
    columns = null;
    rows = null;
  }
  return {
    terminal_id: reg.id,
    title: title || 'Terminal',
    cwd,
    running,
    columns,
    rows,
  };
}

function findTerminal(app, terminalId) {
  if (typeof terminalId !== 'string' || terminalId.length === 0) {
    throw new ToolError('invalid_params', 'terminal_id must be a non-empty string.');
  }
  const { wb, root } = requireProject(app);
  for (const page of collectTerminalPages(wb)) {
    if (terminalIdFor(page) === terminalId) {
      const entry = terminalRegistry.get(terminalId);
      return { wb, root, page, terminal: page.get_terminal?.() ?? null, id: terminalId, entry };
    }
  }
  throw new ToolError('not_found', `No terminal with id ${terminalId}.`);
}

function terminalList(app) {
  const { wb, root } = requireProject(app);
  const pages = collectTerminalPages(wb);
  const terminals = pages.map((page) => terminalInfo(root, page));
  return { count: terminals.length, terminals, project_root: root };
}

function terminalGet(app, params) {
  const { root, page } = findTerminal(app, params?.terminal_id);
  return terminalInfo(root, page);
}

function terminalOpen(app, params) {
  return (async () => {
  const { ctx, root } = requireProject(app);
  const input = params?.cwd;
  let cwd = root;
  if (input !== undefined) {
    if (typeof input !== 'string' || input.length === 0) {
      throw new ToolError('invalid_params', 'cwd must be a non-empty string.');
    }
    const resolved = resolveMutationPath(root, input, { allowRoot: true, mustExist: true });
    if (!GLib.file_test(resolved.path, GLib.FileTest.IS_DIR)) {
      throw new ToolError('invalid_params', `cwd is not a directory: ${resolved.rel || '.'}`);
    }
    cwd = resolved.path;
  }
  const wb = requireWorkbench(app);
  const ws = wb.get_current_workspace?.() ?? null;
  if (!ws) throw new ToolError('not_found', 'No Builder workspace is open.');
  let shell = '/bin/bash';
  try {
    shell = GLib.getenv('SHELL') || '/bin/bash';
  } catch {
    shell = '/bin/bash';
  }
  let runCommand;
  let launcher;
  let page;
  try {
    runCommand = new Ide.RunCommand();
    runCommand.set_display_name?.('Terminal');
    runCommand.set_cwd(cwd);
    try {
      runCommand.argv = [shell, '-l'];
    } catch (e) {
      log(`terminal argv property failed: ${e?.message ?? e}`);
      runCommand.set_argv([shell, '-l']);
    }
    try {
      runCommand.setenv?.(
        'PROMPT_COMMAND',
        "printf '\\033]7;file://localhost%s\\033\\\\' \"$PWD\""
      );
    } catch (e) {
      log(`terminal PROMPT_COMMAND setup failed: ${e?.message ?? e}`);
    }
    launcher = Ide.TerminalLauncher.new(ctx, runCommand);
    page = new Ide.TerminalPage({
      'respawn-on-exit': false,
      'manage-spawn': true,
      launcher,
      visible: true,
    });
  } catch (e) {
    throw new ToolError('unsupported', `Cannot create terminal page: ${e?.message ?? e}`);
  }
  let position = null;
  try {
    const current = ws.get_most_recent_page?.() ?? null;
    position = current?.get_position?.() ?? new Panel.Position();
  } catch {
    position = new Panel.Position();
  }
  try {
    ws.add_page(page, position);
    page.raise?.();
    page.grab_focus?.();
  } catch (e) {
    throw new ToolError('command_failed', `Cannot add terminal page: ${e?.message ?? e}`);
  }
  terminalEntryFor(page).entry.cwdHint = cwd;
  await waitTerminalReady(page, 2500);
  const info = terminalInfo(root, page);
  page = null;
  launcher = null;
  runCommand = null;
  return { opened: true, ...info };
  })();
}

function refreshTerminalOutput(page, state) {
  const terminal = page.get_terminal?.() ?? null;
  if (!terminal) return;
  let text = '';
  try {
    text = terminal.get_text_format(Vte.Format.TEXT) ?? '';
  } catch (e) {
    try {
      text = terminal.get_text_format(0) ?? '';
    } catch {
      text = '';
    }
  }
  text = text.replace(/[ \t]+$/gm, '').replace(/\n+$/, '');
  if (text === state.snapshot) return;
  if (state.snapshot.length === 0) {
    state.output.appendText(text);
  } else if (text.length > state.snapshot.length && text.startsWith(state.snapshot)) {
    state.output.appendText(text.slice(state.snapshot.length));
  } else {
    let common = 0;
    const min = Math.min(text.length, state.snapshot.length);
    while (common < min && text.charCodeAt(common) === state.snapshot.charCodeAt(common)) common += 1;
    if (common < text.length) state.output.appendText(text.slice(common));
  }
  state.snapshot = text;
}

function terminalRead(app, params) {
  const { root, page, entry } = findTerminal(app, params?.terminal_id);
  if (!entry) throw new ToolError('not_found', `No terminal with id ${params?.terminal_id}.`);
  const state = entry;
  refreshTerminalOutput(page, state);
  const info = terminalInfo(root, page);
  const cursor = params?.cursor === undefined ? 0 : params.cursor;
  const maxBytes = params?.max_bytes === undefined ? 65536 : params.max_bytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 4 || maxBytes > 1048576) {
    throw new ToolError('invalid_params', 'max_bytes must be an integer between 4 and 1048576.');
  }
  let read;
  try {
    read = state.output.readText(cursor, maxBytes);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError('invalid_params', e?.message ?? String(e));
  }
  return {
    ...info,
    text: read.text,
    cursor: read.nextCursor,
    next_cursor: read.nextCursor,
    bytes_read: read.bytesRead,
    dropped: read.dropped,
    dropped_bytes: read.droppedBytes,
    truncated: read.hasMore,
    has_more: read.hasMore,
    eof: !info.running && read.nextCursor >= state.output.end,
    output_start_cursor: read.outputStartCursor,
    output_end_cursor: read.outputEndCursor,
  };
}

function terminalResize(app, params) {
  const { root, page, terminal, entry } = findTerminal(app, params?.terminal_id);
  const columns = params?.columns;
  const rows = params?.rows;
  if (!Number.isInteger(columns) || columns < 1 || columns > 500) {
    throw new ToolError('invalid_params', 'columns must be an integer between 1 and 500.');
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > 500) {
    throw new ToolError('invalid_params', 'rows must be an integer between 1 and 500.');
  }
  if (!terminal) throw new ToolError('unsupported', 'Terminal widget is not available.');
  try {
    terminal.set_size(columns, rows);
  } catch (e) {
    throw new ToolError('command_failed', `Could not resize terminal: ${e?.message ?? e}`);
  }
  if (entry) entry.lastResizeAt = Date.now();
  let actualColumns = columns;
  let actualRows = rows;
  try {
    actualColumns = terminal.get_column_count?.() ?? columns;
    actualRows = terminal.get_row_count?.() ?? rows;
  } catch {
    /* keep requested */
  }
  const info = terminalInfo(root, page);
  return { resized: true, terminal_id: info.terminal_id, columns: actualColumns, rows: actualRows, running: info.running };
}

async function terminalInput(app, params) {
  const { root, page, terminal, entry } = findTerminal(app, params?.terminal_id);
  const payload = params?.payload;
  if (typeof payload !== 'string') {
    throw new ToolError('invalid_params', 'payload must be a string.');
  }
  await waitTerminalReady(page, 8000);
  const sinceResize = entry?.lastResizeAt ? Date.now() - entry.lastResizeAt : 1000;
  if (sinceResize < 400) {
    await new Promise((resolve) => {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400 - sinceResize, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
      });
    });
  }
  const info = terminalInfo(root, page);
  if (!info.running) throw new ToolError('conflict', `Terminal ${info.terminal_id} has exited.`);
  if (params?.expected_cwd !== undefined && info.cwd !== params.expected_cwd) {
    throw new ToolError('conflict', 'Terminal cwd changed since preview.');
  }
  if (!terminal) throw new ToolError('unsupported', 'Terminal widget is not available.');
  const encoded = new TextEncoder().encode(payload);
  try {
    terminal.feed_child(encoded);
  } catch (e) {
    throw new ToolError('command_failed', `Could not send terminal input: ${e?.message ?? e}`);
  }
  const bytes = encoded.length;
  return { sent: true, terminal_id: info.terminal_id, cwd: info.cwd, bytes };
}

function terminalClose(app, params) {
  let found = findTerminal(app, params?.terminal_id);
  const info = terminalInfo(found.root, found.page);
  let page = found.page;
  const id = found.id;
  terminalRegistry.delete(id);
  try {
    page.force_close();
  } catch (e) {
    throw new ToolError('command_failed', `Could not close terminal: ${e?.message ?? e}`);
  }
  page = null;
  found = null;
  system.gc();
  return { closed: true, terminal_id: info.terminal_id, title: info.title, cwd: info.cwd };
}

// ── Dispatch & D-Bus export ───────────────────────────────────────────────────

// ── Search, symbols & code intelligence (R6) ──────────────────────────────────

const SYMBOL_KINDS = [
  'none', 'alias', 'array', 'boolean', 'class', 'constant', 'constructor', 'enum',
  'enum_value', 'field', 'file', 'function', 'header', 'interface', 'macro', 'method',
  'module', 'namespace', 'number', 'package', 'property', 'scalar', 'string', 'struct',
  'template', 'union', 'variable', 'keyword', 'ui_attributes', 'ui_child', 'ui_item',
  'ui_menu', 'ui_menu_attribute', 'ui_object', 'ui_packing', 'ui_property', 'ui_section',
  'ui_signal', 'ui_style', 'ui_style_class', 'ui_submenu', 'ui_template', 'xml_attribute',
  'xml_declaration', 'xml_element', 'xml_comment', 'xml_cdata', 'object', 'event',
  'operator', 'type_param',
];
const MAX_SCAN_FILES = 20000;
const MAX_REFACTOR_TEXT_BYTES = 4 * 1024 * 1024;
const YIELD_EVERY = 250;

function yieldIdle() {
  return new Promise((resolve) => {
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      resolve();
      return GLib.SOURCE_REMOVE;
    });
  });
}

function timeoutPromise(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      if (!done) {
        done = true;
        reject(new ToolError('timeout', `${label} timed out after ${ms} ms.`));
      }
      return GLib.SOURCE_REMOVE;
    });
    Promise.resolve(promise).then(
      (value) => {
        if (done) return;
        done = true;
        try { GLib.source_remove(timer); } catch { /* ignore */ }
        resolve(value);
      },
      (error) => {
        if (done) return;
        done = true;
        try { GLib.source_remove(timer); } catch { /* ignore */ }
        reject(error);
      }
    );
  });
}

function asArrayLike(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  const out = [];
  try {
    const len = value.length ?? value.len ?? 0;
    for (let i = 0; i < len; i++) out.push(value[i]);
  } catch {
    /* ignore */
  }
  return out;
}

function extractResultArray(value) {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'boolean') {
    return asArrayLike(value[1]);
  }
  return asArrayLike(value);
}

function extractBytes(res) {
  const candidates = Array.isArray(res) ? res : [res];
  for (const c of candidates) {
    if (!c) continue;
    if (c instanceof Uint8Array) return c;
    if (ArrayBuffer.isView(c)) return new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
    if (typeof c === 'string') return new TextEncoder().encode(c);
  }
  if (res && typeof res.get_data === 'function') {
    try {
      return new Uint8Array(res.get_data());
    } catch {
      /* ignore */
    }
  }
  return new Uint8Array();
}

async function loadTextAsync(abs, maxBytes) {
  const file = Gio.File.new_for_path(abs);
  let info;
  try {
    info = file.query_info(
      'standard::type,standard::size',
      Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
      null
    );
  } catch {
    return { ok: false, reason: 'stat' };
  }
  if (info.get_file_type() !== Gio.FileType.REGULAR) return { ok: false, reason: 'not_regular' };
  if (info.get_size() > maxBytes) return { ok: false, reason: 'too_large' };
  let res;
  try {
    res = await new Promise((resolve, reject) => {
      file.load_contents_async(null, (_source, asyncRes) => {
        try {
          resolve(file.load_contents_finish(asyncRes));
        } catch (e) {
          reject(e);
        }
      });
    });
  } catch {
    return { ok: false, reason: 'read_error' };
  }
  const bytes = extractBytes(res);
  if (bytes.includes(0)) return { ok: false, reason: 'binary' };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'not_utf8' };
  }
  return { ok: true, text, size: bytes.length };
}

async function collectProjectEntries(root, startAbs, startRel) {
  const files = [];
  let truncated = false;
  let seen = 0;
  const stack = [{ dir: startAbs, rel: startRel }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop();
    let enumerator;
    try {
      enumerator = Gio.File.new_for_path(dir).enumerate_children(
        'standard::name,standard::type,standard::size',
        Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        null
      );
    } catch {
      continue;
    }
    const children = [];
    try {
      while (true) {
        const info = enumerator.next_file(null);
        if (!info) break;
        children.push({
          name: info.get_name(),
          type: info.get_file_type(),
          size: info.get_size(),
        });
        if (children.length >= 10000) {
          truncated = true;
          break;
        }
      }
    } catch {
      /* stop directory */
    }
    try {
      enumerator.close(null);
    } catch {
      /* ignore */
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      seen += 1;
      if (seen % YIELD_EVERY === 0) await yieldIdle();
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true;
        break;
      }
      const childRel = rel ? `${rel}/${child.name}` : child.name;
      const abs = `${dir}/${child.name}`;
      if (child.type === Gio.FileType.DIRECTORY) {
        if (SKIP_DIRS.has(child.name)) continue;
        stack.push({ dir: abs, rel: childRel });
      } else if (child.type === Gio.FileType.REGULAR) {
        files.push({ abs, rel: childRel, size: child.size });
      }
    }
    if (files.length >= MAX_SCAN_FILES) {
      truncated = true;
      break;
    }
  }
  // Restore lexicographic DFS ordering for deterministic result lists.
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, truncated };
}

function localRelOf(startRel, rel) {
  if (!startRel) return rel;
  if (rel === startRel) return '';
  return rel.startsWith(`${startRel}/`) ? rel.slice(startRel.length + 1) : rel;
}

function normalizeScanRequest(root, params) {
  const query = params?.query;
  if (typeof query !== 'string' || query.length === 0) {
    throw new ToolError('invalid_params', 'query must be a non-empty string.');
  }
  if (query.length > 500) throw new ToolError('invalid_params', 'query must be at most 500 characters.');
  const inputPath = params?.path ?? '';
  if (typeof inputPath !== 'string') throw new ToolError('invalid_params', 'path must be a string.');
  const start = resolveProjectPath(root, inputPath, { allowRoot: true, mustExist: true });
  if (!GLib.file_test(start.path, GLib.FileTest.IS_DIR)) {
    throw new ToolError('not_found', `Path is not a directory: ${start.rel || '.'}`);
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
  const regex = params?.regex === true;
  const caseSensitive = params?.case_sensitive === true;
  return { query, start, globRe, glob: params?.glob ?? null, regex, caseSensitive };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fuzzyScore(query, candidate) {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (q.length === 0) return 0;
  const base = c.slice(c.lastIndexOf('/') + 1);
  const subIdx = c.indexOf(q);
  if (subIdx >= 0) {
    const baseIdx = base.indexOf(q);
    let score = 1000 - Math.min(subIdx, 200);
    if (baseIdx >= 0) score += 300 - Math.min(baseIdx, 100);
    if (subIdx === 0 || c[subIdx - 1] === '/') score += 120;
    if (c.length === q.length) score += 250;
    return score;
  }
  let qi = 0;
  let score = 0;
  let last = -2;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] !== q[qi]) continue;
    score += 10;
    if (i === last + 1) score += 12;
    const prev = i > 0 ? c[i - 1] : '/';
    if (prev === '/' || prev === '_' || prev === '-' || prev === '.') score += 8;
    if (c[i] === query[qi]) score += 2;
    last = i;
    qi += 1;
  }
  if (qi !== q.length) return null;
  return score - Math.min(c.length, 400) * 0.05;
}

async function projectFilesFind(app, params) {
  const { root } = requireProject(app);
  const query = params?.query;
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new ToolError('invalid_params', 'query must be a non-empty string.');
  }
  if (query.length > 500) throw new ToolError('invalid_params', 'query must be at most 500 characters.');
  const inputPath = params?.path ?? '';
  if (typeof inputPath !== 'string') throw new ToolError('invalid_params', 'path must be a string.');
  const start = resolveProjectPath(root, inputPath, { allowRoot: true, mustExist: true });
  if (!GLib.file_test(start.path, GLib.FileTest.IS_DIR)) {
    throw new ToolError('not_found', `Path is not a directory: ${start.rel || '.'}`);
  }
  let limit = 50;
  if (params?.limit !== undefined) {
    if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
      throw new ToolError('invalid_params', 'limit must be an integer between 1 and 500.');
    }
    limit = params.limit;
  }
  const entries = await collectProjectEntries(root, start.path, start.rel);
  const scored = [];
  for (const f of entries.files) {
    const score = fuzzyScore(query, f.rel);
    if (score !== null) scored.push({ path: f.rel, score: Math.round(score * 100) / 100 });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return {
    query,
    path: start.rel,
    scanned: entries.files.length,
    walk_truncated: entries.truncated,
    count: Math.min(scored.length, limit),
    total_matches: scored.length,
    truncated: scored.length > limit,
    matches: scored.slice(0, limit),
  };
}

async function projectSearch(app, params) {
  const { root } = requireProject(app);
  const opt = normalizeScanRequest(root, params);
  let maxResults = 200;
  if (params?.max_results !== undefined) {
    if (!Number.isInteger(params.max_results) || params.max_results < 1 || params.max_results > 1000) {
      throw new ToolError('invalid_params', 'max_results must be an integer between 1 and 1000.');
    }
    maxResults = params.max_results;
  }
  const source = opt.regex ? opt.query : escapeRegExp(opt.query);
  let re;
  try {
    re = new RegExp(source, opt.caseSensitive ? 'g' : 'gi');
  } catch (e) {
    throw new ToolError('invalid_params', `Invalid regular expression: ${e?.message ?? e}`);
  }
  const entries = await collectProjectEntries(root, opt.start.path, opt.start.rel);
  let truncated = entries.truncated;
  let filesScanned = 0;
  let filesSkipped = 0;
  let total = 0;
  const outFiles = [];
  for (const f of entries.files) {
    const localRel = localRelOf(opt.start.rel, f.rel);
    if (opt.globRe && !opt.globRe.test(localRel)) continue;
    const res = await loadTextAsync(f.abs, MAX_FILE_BYTES);
    if (!res.ok) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    const lines = res.text.split('\n');
    const matches = [];
    for (let li = 0; li < lines.length && !truncated; li++) {
      let line = lines[li];
      if (line.endsWith('\r')) line = line.slice(0, -1);
      re.lastIndex = 0;
      let m;
      let guard = 0;
      while ((m = re.exec(line)) !== null) {
        const matchText = m[0] ?? '';
        const idx = m.index;
        const column = Array.from(line.slice(0, idx)).length + 1;
        const endColumn = column + Array.from(matchText).length;
        matches.push({
          line: li + 1,
          column,
          end_column: endColumn,
          text: line.length > 400 ? line.slice(0, 400) : line,
          line_truncated: line.length > 400,
        });
        total += 1;
        if (total >= maxResults) {
          truncated = true;
          break;
        }
        if (matchText.length === 0) {
          re.lastIndex += 1;
          if (re.lastIndex > line.length) break;
        }
        guard += 1;
        if (guard > 2000) break;
      }
    }
    if (matches.length > 0) outFiles.push({ path: f.rel, matches });
    if (truncated) break;
  }
  return {
    query: opt.query,
    regex: opt.regex,
    case_sensitive: opt.caseSensitive,
    glob: opt.glob,
    path: opt.start.rel,
    files_scanned: filesScanned,
    files_skipped: filesSkipped,
    file_count: outFiles.length,
    match_count: total,
    truncated,
    files: outFiles,
  };
}

function kindName(kind) {
  const idx = Number.isInteger(kind) ? kind : Number(kind ?? 0);
  return SYMBOL_KINDS[idx] ?? String(idx);
}

function locationJson(loc, root) {
  if (!loc) return null;
  let path = null;
  try {
    const file = loc.get_file?.() ?? null;
    const abs = file?.get_path?.() ?? null;
    path = abs ? displayPath(root, abs) : null;
  } catch {
    path = null;
  }
  const line = loc.get_line?.() ?? -1;
  const offset = loc.get_line_offset?.() ?? -1;
  return {
    path,
    line: line >= 0 ? line + 1 : null,
    column: offset >= 0 ? offset + 1 : null,
  };
}

function symbolJson(sym, root) {
  const name = sym?.get_name?.() ?? '';
  const kind = sym?.get_kind?.() ?? 0;
  let location = null;
  let header = null;
  try {
    location = locationJson(sym?.get_location?.() ?? null, root);
  } catch {
    location = null;
  }
  try {
    header = locationJson(sym?.get_header_location?.() ?? null, root);
  } catch {
    header = null;
  }
  return {
    name,
    kind: kindName(kind),
    kind_id: kind,
    flags: sym?.get_flags?.() ?? 0,
    location,
    header_location: header,
  };
}

async function symbolTreeForBuffer(buf, file) {
  const resolvers = asArrayLike(buf.get_symbol_resolvers?.() ?? null);
  if (resolvers.length === 0) {
    throw new ToolError('unsupported', 'No symbol resolver is available for this buffer.');
  }
  const contents = buf.dup_content?.() ?? null;
  let lastError = null;
  for (let i = resolvers.length - 1; i >= 0; i--) {
    const resolver = resolvers[i];
    if (!resolver) continue;
    try {
      const tree = await timeoutPromise(
        new Promise((resolve, reject) => {
          resolver.get_symbol_tree_async(file, contents, null, (_source, res) => {
            try {
              resolve(resolver.get_symbol_tree_finish(res));
            } catch (e) {
              reject(e);
            }
          });
        }),
        8000,
        'symbol tree query'
      );
      if (tree) return { tree, resolverName: resolver.constructor?.name ?? 'resolver' };
    } catch (e) {
      lastError = e;
    }
  }
  const detail = lastError?.message ? `: ${lastError.message}` : '';
  throw new ToolError('unsupported', `No symbol resolver could build a symbol tree${detail}`);
}

async function nodeLocation(node, root) {
  try {
    const loc = await timeoutPromise(
      new Promise((resolve, reject) => {
        node.get_location_async(null, (_source, res) => {
          try {
            resolve(node.get_location_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      2000,
      'symbol location query'
    );
    return locationJson(loc, root);
  } catch {
    return null;
  }
}

async function outlineForBuffer(buf, file, root, limit, flatOnly, queryFilter) {
  const { tree, resolverName } = await symbolTreeForBuffer(buf, file);
  const q = queryFilter ? queryFilter.toLowerCase() : null;
  let totalNodes = 0;
  let truncated = false;
  const walk = async (parent, depth) => {
    const out = [];
    if (truncated || depth > 12) return out;
    let n = 0;
    try {
      n = tree.get_n_children(parent);
    } catch {
      n = 0;
    }
    for (let i = 0; i < n; i++) {
      if (totalNodes >= limit) {
        truncated = true;
        break;
      }
      let node = null;
      try {
        node = tree.get_nth_child(parent, i);
      } catch {
        node = null;
      }
      if (!node) continue;
      totalNodes += 1;
      const kind = node.get_kind?.() ?? 0;
      const name = node.get_name?.() ?? '';
      const include = !q || name.toLowerCase().includes(q);
      if (flatOnly) {
        if (include) {
          const location = await nodeLocation(node, root);
          out.push({
            name,
            kind: kindName(kind),
            kind_id: kind,
            flags: node.get_flags?.() ?? 0,
            location,
          });
        }
        if (depth < 12) {
          const kids = await walk(node, depth + 1);
          for (const k of kids) out.push(k);
        }
      } else if (include) {
        const location = await nodeLocation(node, root);
        const children = depth < 12 ? await walk(node, depth + 1) : [];
        out.push({
          name,
          kind: kindName(kind),
          kind_id: kind,
          flags: node.get_flags?.() ?? 0,
          location,
          children,
        });
      } else {
        const kids = await walk(node, depth + 1);
        for (const k of kids) out.push(k);
      }
    }
    return out;
  };
  const symbols = await walk(null, 0);
  return { resolver: resolverName, symbol_count: totalNodes, truncated, symbols };
}

function iterAtPosition(buf, text, line, column) {
  const lines = splitLinesInfo(text);
  const res = sliceRange(text, lines, { line, column }, { line, column });
  return buf.get_iter_at_offset(gtOffsetOf(text, res.startOffset));
}

async function symbolsGet(app, params) {
  const { ctx, root } = requireProject(app);
  const scope = params?.scope ?? 'file';
  if (scope !== 'file' && scope !== 'project') {
    throw new ToolError('invalid_params', "scope must be 'file' or 'project'.");
  }
  let limit = 500;
  if (params?.limit !== undefined) {
    if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 5000) {
      throw new ToolError('invalid_params', 'limit must be an integer between 1 and 5000.');
    }
    limit = params.limit;
  }
  const queryFilter = typeof params?.query === 'string' && params.query.length > 0 ? params.query : null;
  const bm = Ide.BufferManager.from_context(ctx);
  if (scope === 'file') {
    const { buf, file, rel } = resolveOpenBuffer(app, params);
    const snap = bufferSnapshotOf(app, root, buf);
    if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
    if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
    const outline = await outlineForBuffer(buf, file, root, limit, false, queryFilter);
    return {
      scope: 'file',
      path: rel,
      language: snap.language,
      ...outline,
    };
  }
  // Project scope: symbol trees for open project buffers (libide has no public
  // project-wide symbol index API); full index gaps are documented in INTERFACE.
  const buffers = [];
  bm.foreach((buf) => {
    try {
      const file = buf.get_file?.() ?? null;
      const abs = file?.get_path?.() ?? null;
      if (!abs || !insideRoot(root, abs)) return;
      buffers.push({ buf, file, path: displayPath(root, abs) });
    } catch {
      /* ignore */
    }
  });
  buffers.sort((a, b) => a.path.localeCompare(b.path));
  let remaining = limit;
  let total = 0;
  let truncated = false;
  const filesOut = [];
  for (const entry of buffers) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    try {
      const outline = await outlineForBuffer(entry.buf, entry.file, root, remaining, true, queryFilter);
      if (outline.symbols.length > 0) {
        filesOut.push({
          path: entry.path,
          resolver: outline.resolver,
          symbols: outline.symbols,
        });
        total += outline.symbols.length;
        remaining -= outline.symbols.length;
      }
      if (outline.truncated) truncated = true;
    } catch {
      /* buffers without resolvers are skipped in project scope */
    }
  }
  return {
    scope: 'project',
    open_buffers: buffers.length,
    file_count: filesOut.length,
    symbol_count: total,
    truncated,
    files: filesOut,
    source: 'open_buffers',
  };
}

async function symbolAt(app, params) {
  const { root, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  const line = params?.line;
  const column = params?.column;
  if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) {
    throw new ToolError('invalid_params', 'line and column must be positive integers (1-based).');
  }
  const resolvers = asArrayLike(buf.get_symbol_resolvers?.() ?? null);
  if (resolvers.length === 0) {
    throw new ToolError('unsupported', `No symbol resolver is available for language ${snap.language ?? 'unknown'}.`);
  }
  const text = bufferText(buf);
  const iter = iterAtPosition(buf, text, line, column);
  let sym;
  try {
    sym = await timeoutPromise(
      new Promise((resolve, reject) => {
        buf.get_symbol_at_location_async(iter, null, (_source, res) => {
          try {
            resolve(buf.get_symbol_at_location_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      10000,
      'symbol lookup'
    );
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/symbol resolver|not supported|Not supported/i.test(msg)) {
      throw new ToolError('unsupported', `Symbol lookup is not available here: ${msg}`);
    }
    throw new ToolError('command_failed', `Symbol lookup failed: ${msg}`);
  }
  let symbol = null;
  if (sym) {
    const info = symbolJson(sym, root);
    if (info.name && info.name.length > 0) symbol = info;
  }
  return {
    path: rel,
    language: snap.language,
    line,
    column,
    has_symbol: symbol !== null,
    symbol,
  };
}

async function codeActionsList(app, params) {
  const { root, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  let provider = null;
  try {
    provider = buf.get_code_action_provider?.() ?? null;
  } catch {
    provider = null;
  }
  if (!provider) {
    throw new ToolError('unsupported', `No code action provider registered for language ${snap.language ?? 'unknown'}.`);
  }
  let actionsRaw;
  try {
    actionsRaw = await timeoutPromise(
      new Promise((resolve, reject) => {
        buf.code_action_query_async(null, (_source, res) => {
          try {
            resolve(buf.code_action_query_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      15000,
      'code action query'
    );
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/No code action provider/i.test(msg)) throw new ToolError('unsupported', msg);
    throw new ToolError('command_failed', `Code action query failed: ${msg}`);
  }
  const actions = extractResultArray(actionsRaw).map((action, index) => {
    let title = null;
    try {
      title = action?.get_title?.() ?? null;
    } catch {
      title = null;
    }
    return { index, title: title ?? `Action ${index + 1}` };
  });
  return {
    path: rel,
    language: snap.language,
    change_count: snap.change_count,
    content_hash: snap.content_hash,
    count: actions.length,
    actions,
  };
}

async function codeActionApply(app, params) {
  const { root, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${rel}`);
  checkBufferGuard(snap, params, 'conflict');
  const listed = await codeActionsList(app, params);
  let picked = null;
  if (params?.action_index !== undefined) {
    if (!Number.isInteger(params.action_index) || params.action_index < 0) {
      throw new ToolError('invalid_params', 'action_index must be a non-negative integer.');
    }
    picked = listed.actions.find((a) => a.index === params.action_index) ?? null;
    if (!picked) {
      throw new ToolError('not_found', `No code action at index ${params.action_index}.`, {
        count: listed.actions.length,
      });
    }
  } else if (typeof params?.action_title === 'string' && params.action_title.length > 0) {
    const matches = listed.actions.filter((a) => a.title === params.action_title);
    if (matches.length === 0) {
      throw new ToolError('not_found', `No code action titled ${JSON.stringify(params.action_title)}.`, {
        titles: listed.actions.map((a) => a.title),
      });
    }
    if (matches.length > 1) {
      throw new ToolError('conflict', `Multiple code actions share the title ${JSON.stringify(params.action_title)}.`, {
        indices: matches.map((a) => a.index),
      });
    }
    picked = matches[0];
  } else {
    throw new ToolError('invalid_params', 'Provide action_index or action_title.');
  }
  if (typeof params?.expected_action_title === 'string' && params.expected_action_title !== picked.title) {
    throw new ToolError('conflict', 'Code action title changed since preview.', {
      expected: params.expected_action_title,
      actual: picked.title,
    });
  }
  // Re-query and pick the concrete action object in the same call.
  let provider = null;
  try {
    provider = buf.get_code_action_provider?.() ?? null;
  } catch {
    provider = null;
  }
  if (!provider) throw new ToolError('unsupported', `No code action provider registered for language ${snap.language ?? 'unknown'}.`);
  let actionsRaw;
  try {
    actionsRaw = await timeoutPromise(
      new Promise((resolve, reject) => {
        buf.code_action_query_async(null, (_source, res) => {
          try {
            resolve(buf.code_action_query_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      15000,
      'code action query'
    );
  } catch (e) {
    throw new ToolError('command_failed', `Code action query failed: ${e?.message ?? e}`);
  }
  const actions = extractResultArray(actionsRaw);
  let action = null;
  let title = null;
  for (const candidate of actions) {
    let candidateTitle = null;
    try {
      candidateTitle = candidate?.get_title?.() ?? null;
    } catch {
      candidateTitle = null;
    }
    if (candidateTitle === picked.title) {
      action = candidate;
      title = candidateTitle;
      break;
    }
  }
  if (!action) {
    throw new ToolError('conflict', 'Selected code action is no longer available.');
  }
  try {
    await timeoutPromise(
      new Promise((resolve, reject) => {
        action.execute_async(null, (_source, res) => {
          try {
            resolve(action.execute_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      30000,
      'code action execute'
    );
  } catch (e) {
    throw new ToolError('command_failed', `Code action failed: ${e?.message ?? e}`);
  }
  const after = bufferSnapshotOf(app, root, buf);
  return {
    applied: true,
    path: rel,
    action: { index: picked.index, title },
    change_count: after.change_count,
    content_hash: after.content_hash,
    dirty: after.dirty,
    changed_on_disk: after.changed_on_disk,
    size: after.size,
  };
}

function editRangeOf(edit, root, linesCache) {
  const range = edit?.get_range?.() ?? null;
  const begin = range?.get_begin?.() ?? null;
  const end = range?.get_end?.() ?? null;
  if (!begin || !end) throw new ToolError('unsupported', 'Rename provider returned an edit without a range.');
  const fileObj = begin.get_file?.() ?? null;
  const abs = fileObj?.get_path?.() ?? null;
  if (!abs) throw new ToolError('unsupported', 'Rename edit targets a non-local file.');
  const resolved = resolveProjectPath(root, abs, { mustExist: true });
  const rel = resolved.rel;
  let line = begin.get_line?.() ?? -1;
  let column = begin.get_line_offset?.() ?? -1;
  let endLine = end.get_line?.() ?? -1;
  let endColumn = end.get_line_offset?.() ?? -1;
  if (line < 0 || column < 0 || endLine < 0 || endColumn < 0) {
    throw new ToolError('unsupported', 'Rename edit has no line/column range.');
  }
  // LSP providers encode UTF-16 code-unit columns with offset=-1; convert to
  // Unicode code-point columns used by our edit slices.
  const offsetKnown = (begin.get_offset?.() ?? -1) >= 0;
  if (!offsetKnown) {
    if (!linesCache.has(rel)) {
      const disk = readTextFileFromDisk(root, resolved.path);
      linesCache.set(rel, { text: disk.text, lines: disk.text.split('\n') });
    }
    const info = linesCache.get(rel);
    const beginLineText = info.lines[line] ?? '';
    column = Array.from(beginLineText.slice(0, column)).length;
    const endLineText = info.lines[endLine] ?? '';
    endColumn = Array.from(endLineText.slice(0, endColumn)).length;
  }
  return {
    rel,
    abs: resolved.path,
    start: { line: line + 1, column: column + 1 },
    end: { line: endLine + 1, column: endColumn + 1 },
    new_text: edit.get_text?.() ?? '',
  };
}

function applyNormalizedEdits(text, edits) {
  const lines = splitLinesInfo(text);
  const located = edits.map((e, index) => {
    const res = sliceRange(text, lines, e.start, e.end);
    return { start: res.startOffset, end: res.endOffset, newText: e.new_text, index };
  });
  located.sort((a, b) => a.start - b.start || a.index - b.index);
  for (let i = 1; i < located.length; i++) {
    const prev = located[i - 1];
    const cur = located[i];
    const zeroSame =
      prev.start === prev.end && cur.start === cur.end && cur.start === prev.start;
    if (cur.start < prev.end || zeroSame) {
      throw new ToolError('unsupported', `Rename provider returned overlapping edits (${prev.index}, ${cur.index}).`);
    }
  }
  let out = text;
  for (let i = located.length - 1; i >= 0; i--) {
    const e = located[i];
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  }
  return out;
}

async function renamePlan(app, params) {
  const { root, buf, rel } = resolveOpenBuffer(app, params);
  const snap = bufferSnapshotOf(app, root, buf);
  if (snap.loading) throw new ToolError('builder_busy', `Buffer ${rel} is still loading.`);
  if (snap.failed) throw new ToolError('command_failed', `Buffer ${rel} failed to load.`);
  if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${rel}`);
  if (snap.dirty) {
    throw new ToolError('conflict', `Buffer has unsaved changes: ${rel}. Save it before renaming.`);
  }
  if (snap.changed_on_disk) {
    throw new ToolError('conflict', `File changed on disk since buffer was loaded: ${rel}`);
  }
  const newName = params?.new_name;
  if (typeof newName !== 'string' || newName.length === 0 || newName.length > 200) {
    throw new ToolError('invalid_params', 'new_name must be a non-empty string (max 200 chars).');
  }
  if (/\s/.test(newName)) throw new ToolError('invalid_params', 'new_name must not contain whitespace.');
  const line = params?.line;
  const column = params?.column;
  if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) {
    throw new ToolError('invalid_params', 'line and column must be positive integers (1-based).');
  }
  let provider = null;
  try {
    provider = buf.get_rename_provider?.() ?? null;
  } catch {
    provider = null;
  }
  if (!provider) {
    throw new ToolError('unsupported', `No rename provider registered for language ${snap.language ?? 'unknown'}.`);
  }
  const text = bufferText(buf);
  const iter = iterAtPosition(buf, text, line, column);
  let location;
  try {
    location = buf.get_iter_location?.(iter) ?? null;
  } catch {
    location = null;
  }
  if (!location) {
    const lines = splitLinesInfo(text);
    const res = sliceRange(text, lines, { line, column }, { line, column });
    const file = buf.get_file?.() ?? null;
    if (!file) throw new ToolError('unsupported', 'Buffer has no file.');
    location = Ide.Location.new_with_offset(
      file,
      line - 1,
      column - 1,
      gtOffsetOf(text, res.startOffset)
    );
  }
  let raw;
  try {
    raw = await timeoutPromise(
      new Promise((resolve, reject) => {
        provider.rename_async(location, newName, null, (_source, res) => {
          try {
            resolve(provider.rename_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      20000,
      'rename provider'
    );
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/clang-rename|No such file|not found|Failed to execute|could not execute/i.test(msg)) {
      throw new ToolError('unsupported', `Rename provider is unavailable in this environment: ${msg}`);
    }
    throw new ToolError('command_failed', `Rename failed: ${msg}`);
  }
  const rawEdits = extractResultArray(raw);
  if (rawEdits.length === 0) {
    throw new ToolError('not_found', 'Rename provider returned no edits for this location.');
  }
  const linesCache = new Map();
  const grouped = new Map();
  for (const edit of rawEdits) {
    if (!edit) continue;
    const norm = editRangeOf(edit, root, linesCache);
    if (!grouped.has(norm.rel)) {
      grouped.set(norm.rel, { abs: norm.abs, rel: norm.rel, edits: [] });
    }
    grouped.get(norm.rel).edits.push({
      start: norm.start,
      end: norm.end,
      new_text: norm.new_text,
    });
  }
  const filesOut = [];
  let totalTextBytes = 0;
  for (const relPath of [...grouped.keys()].sort()) {
    const entry = grouped.get(relPath);
    let cache = linesCache.get(relPath);
    if (!cache) {
      const resolved = resolveProjectPath(root, entry.abs, { mustExist: true });
      const disk = readTextFileFromDisk(root, resolved.path);
      cache = { text: disk.text, lines: disk.text.split('\n') };
      linesCache.set(relPath, cache);
    }
    const beforeText = cache.text;
    const afterText = applyNormalizedEdits(beforeText, entry.edits);
    totalTextBytes += afterText.length;
    if (totalTextBytes > MAX_REFACTOR_TEXT_BYTES) {
      throw new ToolError('unsupported', 'Rename result is too large to preview safely.');
    }
    filesOut.push({
      path: relPath,
      before_sha256: sha256Text(beforeText),
      after_sha256: sha256Text(afterText),
      edits: entry.edits,
      after_text: afterText,
    });
  }
  const editCount = filesOut.reduce((sum, f) => sum + f.edits.length, 0);
  return {
    path: rel,
    language: snap.language,
    line,
    column,
    new_name: newName,
    edit_count: editCount,
    files: filesOut,
  };
}

async function reloadOpenBufferAfterWrite(wb, bm, job) {
  const page = editorPageForBuffer(wb, job.buf);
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
    });
  } else {
    await new Promise((resolve, reject) => {
      bm.load_file_async(job.file, Ide.BufferOpenFlags.FORCE_RELOAD, null, null, (_source, res) => {
        try {
          bm.load_file_finish(res);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
  }
  const fresh = requireContextBuffer(bm, job.file) ?? job.buf;
  if (sha256Text(bufferText(fresh)) !== job.after_sha256) {
    throw new Error('reloaded buffer does not match the written content');
  }
}

async function writeWorkspaceFiles(app, root, files) {
  const { wb, ctx } = requireProject(app);
  const bm = Ide.BufferManager.from_context(ctx);
  const jobs = [];
  for (const f of files) {
    const resolved = resolveMutationPath(root, f.path, { mustExist: true });
    if (resolved.rel !== f.path) {
      throw new ToolError('not_in_project', `Path is not canonical inside the project root: ${f.path}`);
    }
    if (!GLib.file_test(resolved.path, GLib.FileTest.IS_REGULAR)) {
      throw new ToolError('unsupported', `Not a regular file: ${f.path}`);
    }
    const disk = readTextFileFromDisk(root, resolved.path);
    if (sha256Text(disk.text) !== f.before_sha256) {
      throw new ToolError('conflict', `File changed since preview: ${f.path}`);
    }
    if (typeof f.after_text !== 'string' || sha256Text(f.after_text) !== f.after_sha256) {
      throw new ToolError('conflict', `Replacement preview mismatch for: ${f.path}`);
    }
    const file = Gio.File.new_for_path(resolved.path);
    const buf = requireContextBuffer(bm, file);
    if (buf) {
      const snap = bufferSnapshotOf(app, root, buf);
      if (snap.loading) throw new ToolError('builder_busy', `Buffer ${f.path} is still loading.`);
      if (snap.failed) throw new ToolError('command_failed', `Buffer ${f.path} failed to load.`);
      if (snap.read_only) throw new ToolError('unsupported', `Buffer is read-only: ${f.path}`);
      if (snap.dirty) {
        throw new ToolError('conflict', `Buffer has unsaved changes: ${f.path}. Save it before applying workspace edits.`);
      }
      if (bufferText(buf) !== disk.text) {
        throw new ToolError('conflict', `Open buffer differs from disk: ${f.path}`);
      }
    }
    jobs.push({
      abs: resolved.path,
      rel: resolved.rel,
      file,
      buf,
      before_text: disk.text,
      after_text: f.after_text,
      after_sha256: f.after_sha256,
    });
  }
  const written = [];
  try {
    for (const job of jobs) {
      job.file.replace_contents(
        new TextEncoder().encode(job.after_text),
        null,
        false,
        Gio.FileCreateFlags.NONE,
        null
      );
      written.push(job);
    }
  } catch (e) {
    for (let i = written.length - 1; i >= 0; i--) {
      try {
        written[i].file.replace_contents(
          new TextEncoder().encode(written[i].before_text),
          null,
          false,
          Gio.FileCreateFlags.NONE,
          null
        );
      } catch {
        /* best-effort rollback */
      }
    }
    throw new ToolError('command_failed', `Could not write workspace edits: ${e?.message ?? e}`);
  }
  for (const job of jobs) {
    if (!job.buf) continue;
    try {
      await reloadOpenBufferAfterWrite(wb, bm, job);
    } catch (e) {
      throw new ToolError(
        'command_failed',
        `Files were written, but reloading ${job.rel} failed: ${e?.message ?? e}`
      );
    }
  }
  return {
    files: jobs.map((j) => ({
      path: j.rel,
      sha256: j.after_sha256,
      bytes: new TextEncoder().encode(j.after_text).length,
    })),
  };
}

function normalizeExpectedFiles(value) {
  if (!Array.isArray(value)) throw new ToolError('invalid_params', 'expected_files must be an array.');
  const out = [];
  for (const entry of value) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.path !== 'string' ||
      typeof entry.before_sha256 !== 'string' ||
      typeof entry.after_sha256 !== 'string'
    ) {
      throw new ToolError('invalid_params', 'expected_files entries require path, before_sha256 and after_sha256.');
    }
    out.push({
      path: entry.path,
      before_sha256: entry.before_sha256,
      after_sha256: entry.after_sha256,
    });
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function sameFileHashes(expected, actual) {
  if (expected.length !== actual.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i];
    const b = actual[i];
    if (
      a.path !== b.path ||
      a.before_sha256 !== b.before_sha256 ||
      a.after_sha256 !== b.after_sha256
    ) {
      return false;
    }
  }
  return true;
}

async function renameApply(app, params) {
  const { root } = requireProject(app);
  const expected = normalizeExpectedFiles(params?.expected_files);
  const plan = await renamePlan(app, params);
  const actual = plan.files
    .map((f) => ({
      path: f.path,
      before_sha256: f.before_sha256,
      after_sha256: f.after_sha256,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (!sameFileHashes(expected, actual)) {
    throw new ToolError('conflict', 'Rename result changed since approval; nothing was written.');
  }
  if (plan.files.length === 0) {
    throw new ToolError('not_found', 'Rename produced no file changes.');
  }
  const written = await writeWorkspaceFiles(app, root, plan.files);
  return {
    renamed: true,
    path: plan.path,
    line: plan.line,
    column: plan.column,
    new_name: plan.new_name,
    edit_count: plan.edit_count,
    files: written.files,
  };
}

function countRegexMatches(re, text) {
  re.lastIndex = 0;
  let count = 0;
  let m;
  let guard = 0;
  while ((m = re.exec(text)) !== null) {
    count += 1;
    if (m[0].length === 0) {
      re.lastIndex += 1;
      if (re.lastIndex > text.length) break;
    }
    guard += 1;
    if (guard > 200000) break;
  }
  re.lastIndex = 0;
  return count;
}

function replaceLiteralAll(text, query, replacement, caseSensitive) {
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  let out = '';
  let pos = 0;
  let count = 0;
  while (needle.length > 0) {
    const idx = hay.indexOf(needle, pos);
    if (idx < 0) break;
    out += text.slice(pos, idx) + replacement;
    pos = idx + query.length;
    count += 1;
    if (count > 200000) break;
  }
  out += text.slice(pos);
  return { text: out, count };
}

async function projectReplacePlan(app, params) {
  const { root } = requireProject(app);
  const opt = normalizeScanRequest(root, params);
  const replacement = params?.replacement;
  if (typeof replacement !== 'string') {
    throw new ToolError('invalid_params', 'replacement must be a string.');
  }
  let maxReplacements = 1000;
  if (params?.max_replacements !== undefined) {
    if (
      !Number.isInteger(params.max_replacements) ||
      params.max_replacements < 1 ||
      params.max_replacements > 5000
    ) {
      throw new ToolError('invalid_params', 'max_replacements must be an integer between 1 and 5000.');
    }
    maxReplacements = params.max_replacements;
  }
  const source = opt.regex ? opt.query : escapeRegExp(opt.query);
  let re;
  try {
    re = new RegExp(source, opt.caseSensitive ? 'g' : 'gi');
  } catch (e) {
    throw new ToolError('invalid_params', `Invalid regular expression: ${e?.message ?? e}`);
  }
  const entries = await collectProjectEntries(root, opt.start.path, opt.start.rel);
  let filesScanned = 0;
  let filesSkipped = 0;
  let total = 0;
  let totalTextBytes = 0;
  const filesOut = [];
  for (const f of entries.files) {
    const localRel = localRelOf(opt.start.rel, f.rel);
    if (opt.globRe && !opt.globRe.test(localRel)) continue;
    const res = await loadTextAsync(f.abs, MAX_FILE_BYTES);
    if (!res.ok) {
      filesSkipped += 1;
      continue;
    }
    filesScanned += 1;
    let afterText;
    let count;
    if (opt.regex) {
      count = countRegexMatches(re, res.text);
      if (count === 0) continue;
      re.lastIndex = 0;
      afterText = res.text.replace(re, replacement);
    } else {
      const replaced = replaceLiteralAll(res.text, opt.query, replacement, opt.caseSensitive);
      count = replaced.count;
      if (count === 0) continue;
      afterText = replaced.text;
    }
    total += count;
    if (total > maxReplacements) {
      throw new ToolError(
        'invalid_params',
        `Replacement would change more than max_replacements (${maxReplacements}) matches; narrow the scope.`
      );
    }
    totalTextBytes += afterText.length;
    if (totalTextBytes > MAX_REFACTOR_TEXT_BYTES) {
      throw new ToolError('unsupported', 'Replacement result is too large to preview safely.');
    }
    filesOut.push({
      path: f.rel,
      before_sha256: sha256Text(res.text),
      after_sha256: sha256Text(afterText),
      replacements: count,
      after_text: afterText,
    });
  }
  return {
    query: opt.query,
    replacement,
    regex: opt.regex,
    case_sensitive: opt.caseSensitive,
    glob: opt.glob,
    path: opt.start.rel,
    files_scanned: filesScanned,
    files_skipped: filesSkipped,
    replacement_count: total,
    file_count: filesOut.length,
    truncated: entries.truncated,
    files: filesOut,
  };
}

async function projectReplaceApply(app, params) {
  const { root } = requireProject(app);
  const expected = normalizeExpectedFiles(params?.expected_files);
  const plan = await projectReplacePlan(app, params);
  const actual = plan.files
    .map((f) => ({
      path: f.path,
      before_sha256: f.before_sha256,
      after_sha256: f.after_sha256,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (!sameFileHashes(expected, actual)) {
    throw new ToolError('conflict', 'Project replacement changed since approval; nothing was written.');
  }
  if (plan.files.length === 0) {
    throw new ToolError('not_found', 'No replacements to apply.');
  }
  const written = await writeWorkspaceFiles(app, root, plan.files);
  return {
    applied: true,
    replacement_count: plan.replacement_count,
    files: written.files,
  };
}

// ── Settings & notifications (R11) ────────────────────────────────────────────

const SETTINGS_WHITELIST = [
  { schema: 'org.gnome.builder.project', key: 'install-before-run', type: 'boolean', scope: 'context', description: 'Run build/install pipeline before running.' },
  { schema: 'org.gnome.builder.project', key: 'verbose-logging', type: 'boolean', scope: 'context', description: 'Enable verbose pipeline logging.' },
  { schema: 'org.gnome.builder.project', key: 'stop-signal', type: 'string', scope: 'context', choices: ['SIGKILL', 'SIGINT', 'SIGHUP', 'SIGUSR1', 'SIGUSR2', 'SIGABRT', 'SIGQUIT'], description: 'Signal sent to stop the running application.' },
  { schema: 'org.gnome.builder.debug', key: 'insert-breakpoint-at-main', type: 'boolean', scope: 'context', description: 'Insert temporary breakpoint at main when debugging starts.' },
  { schema: 'org.gnome.builder.debug', key: 'insert-breakpoint-at-warnings', type: 'boolean', scope: 'context', description: 'Insert breakpoint when GLib warnings are emitted.' },
  { schema: 'org.gnome.builder.debug', key: 'insert-breakpoint-at-criticals', type: 'boolean', scope: 'context', description: 'Insert breakpoint when GLib criticals are emitted.' },
  { schema: 'org.gnome.builder.editor', key: 'show-line-numbers', type: 'boolean', scope: 'global', description: 'Show line numbers in the editor.' },
  { schema: 'org.gnome.builder.editor', key: 'show-relative-line-numbers', type: 'boolean', scope: 'global', description: 'Show relative line numbers in the editor.' },
  { schema: 'org.gnome.builder.editor', key: 'highlight-current-line', type: 'boolean', scope: 'global', description: 'Highlight the line containing the cursor.' },
  { schema: 'org.gnome.builder.editor', key: 'highlight-matching-brackets', type: 'boolean', scope: 'global', description: 'Highlight matching brackets.' },
  { schema: 'org.gnome.builder.editor', key: 'wrap-text', type: 'string', scope: 'global', choices: ['never', 'whitespace', 'always'], description: 'Line wrapping mode in the editor.' },
  { schema: 'org.gnome.builder.editor', key: 'auto-save', type: 'boolean', scope: 'global', description: 'Automatically save modified buffers.' },
  { schema: 'org.gnome.builder.editor', key: 'auto-save-timeout', type: 'int', scope: 'global', minimum: 1, maximum: 999, description: 'Auto-save idle timeout in seconds.' },
  { schema: 'org.gnome.builder.editor', key: 'use-custom-font', type: 'boolean', scope: 'global', description: 'Use a custom editor font.' },
  { schema: 'org.gnome.builder.editor', key: 'font-name', type: 'string', scope: 'global', max_length: 200, description: 'Editor font description (Pango font name).' },
  { schema: 'org.gnome.builder.editor', key: 'style-scheme-name', type: 'string', scope: 'global', max_length: 200, description: 'Editor style scheme name.' },
  { schema: 'org.gnome.builder.terminal', key: 'scroll-on-keystroke', type: 'boolean', scope: 'global', description: 'Scroll terminal to bottom on keystroke.' },
  { schema: 'org.gnome.builder.terminal', key: 'scroll-on-output', type: 'boolean', scope: 'global', description: 'Scroll terminal to bottom on output.' },
  { schema: 'org.gnome.builder.terminal', key: 'allow-bold', type: 'boolean', scope: 'global', description: 'Allow bold text in the terminal.' },
  { schema: 'org.gnome.builder.terminal', key: 'allow-hyperlink', type: 'boolean', scope: 'global', description: 'Allow clickable hyperlinks in the terminal.' },
  { schema: 'org.gnome.builder.terminal', key: 'scrollback-lines', type: 'uint', scope: 'global', minimum: 0, maximum: 999999999, description: 'Number of terminal scrollback lines.' },
];

let notificationSeq = 1;

function findWhitelistEntry(schema, key) {
  if (typeof schema !== 'string' || schema.length === 0) {
    throw new ToolError('invalid_params', 'schema must be a non-empty string.');
  }
  if (typeof key !== 'string' || key.length === 0) {
    throw new ToolError('invalid_params', 'key must be a non-empty string.');
  }
  const schemaEntries = SETTINGS_WHITELIST.filter((e) => e.schema === schema);
  if (schemaEntries.length === 0) {
    throw new ToolError('unsupported', `Settings schema is not whitelisted: ${schema}`);
  }
  const entry = schemaEntries.find((e) => e.key === key);
  if (!entry) {
    throw new ToolError('unsupported', `Setting is not whitelisted: ${schema}/${key}`);
  }
  return entry;
}

function settingsBackend(ctx, entry) {
  if (entry.scope === 'context') {
    let settings = null;
    try {
      settings = ctx?.ref_settings?.(entry.schema) ?? null;
    } catch {
      settings = null;
    }
    if (!settings) {
      throw new ToolError('unsupported', `Settings schema ${entry.schema} is not available for the active project.`);
    }
    return { kind: 'ide', obj: settings };
  }
  try {
    return { kind: 'gio', obj: Gio.Settings.new(entry.schema) };
  } catch (e) {
    throw new ToolError('unsupported', `Settings schema ${entry.schema} is not installed: ${e?.message ?? e}`);
  }
}

function readSettingValue(backend, entry) {
  const obj = backend.obj;
  switch (entry.type) {
    case 'boolean':
      return !!obj.get_boolean(entry.key);
    case 'int':
      return Number(obj.get_int(entry.key));
    case 'uint':
      return Number(obj.get_uint(entry.key));
    case 'string': {
      const value = obj.get_string(entry.key);
      return typeof value === 'string' ? value : value == null ? '' : String(value);
    }
    default:
      throw new ToolError('unsupported', `Unsupported setting type: ${entry.type}`);
  }
}

function readSettingDefault(backend, entry) {
  try {
    const variant =
      backend.kind === 'ide'
        ? backend.obj.get_default_value(entry.key)
        : backend.obj.get_default_value(entry.key);
    if (!variant) return null;
    const value = variant.deepUnpack ? variant.deepUnpack() : variant;
    return value;
  } catch {
    return null;
  }
}

function writeSettingValue(backend, entry, value) {
  const obj = backend.obj;
  switch (entry.type) {
    case 'boolean':
      obj.set_boolean(entry.key, value);
      return;
    case 'int':
      obj.set_int(entry.key, value);
      return;
    case 'uint':
      if (backend.kind === 'ide') obj.set_uint(entry.key, value);
      else obj.set_uint(entry.key, value);
      return;
    case 'string':
      obj.set_string(entry.key, value);
      return;
    default:
      throw new ToolError('unsupported', `Unsupported setting type: ${entry.type}`);
  }
}

function validateSettingValue(entry, value) {
  if (entry.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be a boolean.`);
    }
    return value;
  }
  if (entry.type === 'string') {
    if (typeof value !== 'string') {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be a string.`);
    }
    if (entry.max_length !== undefined && value.length > entry.max_length) {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} exceeds ${entry.max_length} characters.`);
    }
    if (entry.choices && !entry.choices.includes(value)) {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be one of: ${entry.choices.join(', ')}.`);
    }
    return value;
  }
  if (entry.type === 'int' || entry.type === 'uint') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be an integer.`);
    }
    if (entry.type === 'uint' && value < 0) {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be non-negative.`);
    }
    if (entry.minimum !== undefined && value < entry.minimum) {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be >= ${entry.minimum}.`);
    }
    if (entry.maximum !== undefined && value > entry.maximum) {
      throw new ToolError('invalid_params', `Value for ${entry.schema}/${entry.key} must be <= ${entry.maximum}.`);
    }
    return value;
  }
  throw new ToolError('unsupported', `Unsupported setting type: ${entry.type}`);
}

function settingJson(entry, backend) {
  const value = readSettingValue(backend, entry);
  const out = {
    schema: entry.schema,
    key: entry.key,
    type: entry.type,
    value,
    default: readSettingDefault(backend, entry),
    description: entry.description,
    scope: entry.scope,
  };
  if (entry.minimum !== undefined) out.minimum = entry.minimum;
  if (entry.maximum !== undefined) out.maximum = entry.maximum;
  if (entry.max_length !== undefined) out.max_length = entry.max_length;
  if (entry.choices) out.choices = entry.choices;
  return out;
}

function settingsGet(app, params) {
  const wb = requireWorkbench(app);
  let ctx = null;
  try {
    if (wb.has_project?.()) ctx = wb.get_context();
  } catch {
    ctx = null;
  }
  const schema = params?.schema;
  const key = params?.key;
  if (key !== undefined && schema === undefined) {
    throw new ToolError('invalid_params', 'schema is required when key is provided.');
  }
  if (schema !== undefined && (typeof schema !== 'string' || schema.length === 0)) {
    throw new ToolError('invalid_params', 'schema must be a non-empty string.');
  }
  if (key !== undefined && (typeof key !== 'string' || key.length === 0)) {
    throw new ToolError('invalid_params', 'key must be a non-empty string.');
  }
  let entries = SETTINGS_WHITELIST;
  if (schema !== undefined) {
    if (key !== undefined) {
      entries = [findWhitelistEntry(schema, key)];
    } else {
      entries = SETTINGS_WHITELIST.filter((e) => e.schema === schema);
      if (entries.length === 0) {
        throw new ToolError('unsupported', `Settings schema is not whitelisted: ${schema}`);
      }
    }
  }
  const settings = [];
  const unavailable = [];
  for (const entry of entries) {
    try {
      if (entry.scope === 'context' && !ctx) {
        unavailable.push({ schema: entry.schema, key: entry.key, reason: 'no project open' });
        if (key !== undefined) {
          throw new ToolError('not_found', 'No project is open in Builder; project settings are unavailable.');
        }
        continue;
      }
      const backend = settingsBackend(ctx, entry);
      settings.push(settingJson(entry, backend));
    } catch (e) {
      if (e instanceof ToolError && (e.code === 'not_found' || key !== undefined)) throw e;
      unavailable.push({
        schema: entry.schema,
        key: entry.key,
        reason: String(e?.message ?? e),
      });
    }
  }
  const out = {
    schema: schema ?? null,
    key: key ?? null,
    count: settings.length,
    settings,
  };
  if (unavailable.length > 0) out.unavailable = unavailable;
  return out;
}

function settingsPlan(app, params) {
  const schema = params?.schema;
  const key = params?.key;
  const value = params?.value;
  const entry = findWhitelistEntry(schema, key);
  const wb = requireWorkbench(app);
  let ctx = null;
  if (entry.scope === 'context') {
    if (!wb.has_project?.()) {
      throw new ToolError('not_found', 'No project is open in Builder; project settings require an open project.');
    }
    ctx = wb.get_context();
  }
  const backend = settingsBackend(ctx, entry);
  const oldValue = readSettingValue(backend, entry);
  const newValue = validateSettingValue(entry, value);
  return {
    schema: entry.schema,
    key: entry.key,
    type: entry.type,
    scope: entry.scope,
    description: entry.description,
    old_value: oldValue,
    new_value: newValue,
    changed: oldValue !== newValue,
  };
}

function settingsSet(app, params) {
  const plan = settingsPlan(app, params);
  const wb = requireWorkbench(app);
  const ctx = wb.has_project?.() ? wb.get_context() : null;
  const entry = findWhitelistEntry(plan.schema, plan.key);
  if (params?.expected_old !== undefined) {
    const same =
      typeof params.expected_old === typeof plan.old_value &&
      JSON.stringify(params.expected_old) === JSON.stringify(plan.old_value);
    if (!same) {
      throw new ToolError('conflict', `Setting ${plan.schema}/${plan.key} changed since preview.`, {
        expected_old: params.expected_old,
        actual: plan.old_value,
      });
    }
  }
  const backend = settingsBackend(ctx, entry);
  writeSettingValue(backend, entry, plan.new_value);
  const after = readSettingValue(backend, entry);
  return {
    changed: plan.old_value !== after,
    schema: plan.schema,
    key: plan.key,
    type: plan.type,
    old_value: plan.old_value,
    new_value: after,
  };
}

function notify(app, params) {
  const wb = requireWorkbench(app);
  const ctx = wb.has_project?.() ? wb.get_context() : wb.get_context?.() ?? null;
  if (!ctx) throw new ToolError('not_found', 'No Builder context is available.');
  const title = params?.title;
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > 200) {
    throw new ToolError('invalid_params', 'title must be a non-empty string (max 200 chars).');
  }
  let body = '';
  if (params?.body !== undefined) {
    if (typeof params.body !== 'string' || params.body.length > 2000) {
      throw new ToolError('invalid_params', 'body must be a string (max 2000 chars).');
    }
    body = params.body;
  }
  let iconName = 'dialog-information-symbolic';
  if (params?.icon_name !== undefined) {
    if (typeof params.icon_name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(params.icon_name) || params.icon_name.length > 100) {
      throw new ToolError('invalid_params', 'icon_name must be a simple icon name.');
    }
    iconName = params.icon_name;
  }
  let timeout = 5;
  if (params?.timeout_seconds !== undefined) {
    if (!Number.isInteger(params.timeout_seconds) || params.timeout_seconds < 1 || params.timeout_seconds > 60) {
      throw new ToolError('invalid_params', 'timeout_seconds must be an integer between 1 and 60.');
    }
    timeout = params.timeout_seconds;
  }
  const urgent = params?.urgent === true;
  const id = `builder-mcp-${Date.now()}-${notificationSeq++}`;
  let notif;
  try {
    notif = new Ide.Notification();
    notif.set_id(id);
    notif.set_title(title);
    notif.set_body(body);
    notif.set_icon_name(iconName);
    notif.set_urgent(urgent);
    notif.attach(ctx);
    notif.withdraw_in_seconds(timeout);
  } catch (e) {
    throw new ToolError('command_failed', `Could not show notification: ${e?.message ?? e}`);
  }
  return {
    shown: true,
    notification_id: id,
    title,
    body,
    icon_name: iconName,
    timeout_seconds: timeout,
    urgent,
  };
}

// ── Debugger (R10) ────────────────────────────────────────────────────────────

const DEBUG_MOVEMENTS = {
  continue: 1,
  step_into: 2,
  step_over: 3,
  step_out: 4,
};

function debugBreakpointJson(bp, root) {
  if (!bp) return null;
  const file = bp.get_file?.() ?? null;
  let filePath = null;
  if (file) filePath = displayPath(root, file);
  let address = null;
  try {
    const addr = bp.get_address?.() ?? 0;
    address = addr ? String(addr) : null;
  } catch {
    address = null;
  }
  const fileName = bp.get_function?.() ?? null;
  return {
    id: bp.get_id?.() ?? null,
    enabled: !!bp.get_enabled?.(),
    mode: bp.get_mode?.() ?? 0,
    disposition: bp.get_disposition?.() ?? 0,
    file: filePath,
    line: bp.get_line?.() ?? 0,
    function: fileName,
    condition: bp.get_spec?.() ?? null,
    thread: bp.get_thread?.() ?? null,
    address,
  };
}

function collectBreakpointsFromModel(model, root) {
  const out = [];
  if (!model) return out;
  let n = 0;
  try {
    n = model.get_n_items?.() ?? 0;
  } catch {
    n = 0;
  }
  for (let i = 0; i < n; i++) {
    try {
      const bp = model.get_item?.(i) ?? null;
      if (bp) out.push(bp);
    } catch {
      /* ignore */
    }
  }
  return out;
}

function collectAllBreakpoints(app, dm, dbg, root) {
  const seen = new Set();
  const out = [];
  const add = (bp) => {
    if (!bp) return;
    const json = debugBreakpointJson(bp, root);
    const key = json.id
      ? `id:${json.id}`
      : `loc:${json.file ?? ''}:${json.line}:${json.function ?? ''}:${json.condition ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ bp, json });
  };
  if (dbg) {
    try {
      for (const bp of collectBreakpointsFromModel(dbg.get_breakpoints?.() ?? null, root)) add(bp);
    } catch {
      /* ignore */
    }
  }
  try {
    const wb = app.get_active_workbench?.() ?? null;
    const ctx = wb?.get_context?.() ?? null;
    if (ctx) {
      const bm = Ide.BufferManager.from_context(ctx);
      bm.foreach((buf) => {
        try {
          const file = buf.get_file?.() ?? null;
          if (!file) return;
          const bps = dm.get_breakpoints_for_file?.(file) ?? null;
          if (!bps) return;
          bps.foreach((item) => {
            if (item) add(item);
          });
        } catch {
          /* ignore */
        }
      });
    }
  } catch {
    /* ignore */
  }
  out.sort((a, b) => {
    const fa = a.json.file ?? '';
    const fb = b.json.file ?? '';
    return fa.localeCompare(fb) || (a.json.line ?? 0) - (b.json.line ?? 0);
  });
  return out;
}

function debuggerName(dbg) {
  if (!dbg) return null;
  try {
    const name = dbg.get_display_name?.();
    if (name) return name;
  } catch {
    /* ignore */
  }
  try {
    return (dbg.constructor?.name ?? '').replace(/^unknown_/, '') || null;
  } catch {
    return null;
  }
}

function debugStateSummary(dm, dbg) {
  if (!dbg) return null;
  let threads = null;
  let breakpoints = null;
  try {
    threads = dbg.get_threads?.()?.get_n_items?.() ?? null;
  } catch {
    threads = null;
  }
  try {
    breakpoints = dbg.get_breakpoints?.()?.get_n_items?.() ?? null;
  } catch {
    breakpoints = null;
  }
  let canMove = null;
  try {
    canMove = {
      continue: !!dbg.get_can_move?.(DEBUG_MOVEMENTS.continue),
      step_into: !!dbg.get_can_move?.(DEBUG_MOVEMENTS.step_into),
      step_over: !!dbg.get_can_move?.(DEBUG_MOVEMENTS.step_over),
      step_out: !!dbg.get_can_move?.(DEBUG_MOVEMENTS.step_out),
    };
  } catch {
    canMove = null;
  }
  let selected = null;
  try {
    selected = dbg.get_selected_thread?.()?.get_id?.() ?? null;
  } catch {
    selected = null;
  }
  return {
    display_name: debuggerName(dbg),
    is_running: !!dbg.get_is_running?.(),
    selected_thread_id: selected,
    thread_count: threads,
    breakpoint_count: breakpoints,
    can_move: canMove,
  };
}

function debugState(app) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  let supportsC = false;
  try {
    supportsC = !!dm.supports_language?.('c');
  } catch {
    supportsC = false;
  }
  return {
    active: !!dm.get_active?.(),
    project_root: root,
    debugger: debugStateSummary(dm, dbg),
    c_language_supported: supportsC,
  };
}

async function listBackendBreakpoints(dbg, root) {
  const raw = await timeoutPromise(
    new Promise((resolve, reject) => {
      dbg.list_breakpoints_async(null, (_source, res) => {
        try {
          resolve(dbg.list_breakpoints_finish(res));
        } catch (e) {
          reject(e);
        }
      });
    }),
    5000,
    'list breakpoints'
  );
  return extractResultArray(raw).map((bp) => ({ bp, json: debugBreakpointJson(bp, root) }));
}

async function debugBreakpointsList(app) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  const active = !!dm.get_active?.();
  if (active && dbg) {
    try {
      const backend = await listBackendBreakpoints(dbg, root);
      return {
        active,
        debugger: debuggerName(dbg),
        count: backend.length,
        breakpoints: backend.map((x) => x.json),
        source: 'backend',
      };
    } catch {
      /* fall through to cached/open-buffer collection */
    }
  }
  const all = collectAllBreakpoints(app, dm, dbg, root);
  return {
    active,
    debugger: debuggerName(dbg),
    count: all.length,
    breakpoints: all.map((x) => x.json),
  };
}

async function debugBreakpointPlan(app, params, mode) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  const active = !!dm.get_active?.();
  if (!active || !dbg) {
    throw new ToolError(
      'unsupported',
      'No active debug session. Builder 50 breakpoints can only be changed while a debugger is active (private add/remove breakpoint APIs are not introspectable).'
    );
  }
  let all = [];
  try {
    all = await listBackendBreakpoints(dbg, root);
  } catch {
    all = collectAllBreakpoints(app, dm, dbg, root);
  }
  if (mode === 'remove') {
    const breakpointId = params?.breakpoint_id;
    const inputPath = params?.path;
    const line = params?.line;
    let found = null;
    if (breakpointId !== undefined) {
      if (typeof breakpointId !== 'string' || breakpointId.length === 0) {
        throw new ToolError('invalid_params', 'breakpoint_id must be a non-empty string.');
      }
      found = all.find((x) => x.json.id === breakpointId) ?? null;
    } else {
      if (typeof inputPath !== 'string' || inputPath.length === 0) {
        throw new ToolError('invalid_params', 'Provide breakpoint_id or path and line.');
      }
      if (!Number.isInteger(line) || line < 1) {
        throw new ToolError('invalid_params', 'line must be a positive integer (1-based).');
      }
      const resolved = resolveProjectPath(root, inputPath, { mustExist: false });
      found =
        all.find(
          (x) =>
            x.json.file === resolved.rel &&
            x.json.line === line &&
            (params?.condition === undefined || x.json.condition === params.condition)
        ) ?? null;
    }
    if (!found) {
      throw new ToolError('not_found', 'No matching breakpoint is set.');
    }
    return {
      mode: 'remove',
      active: true,
      debugger: debuggerName(dbg),
      breakpoint: found.json,
      breakpoint_obj: found.bp,
      breakpoints: all.map((x) => x.json),
    };
  }
  const inputPath = params?.path;
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new ToolError('invalid_params', 'path is required.');
  }
  const line = params?.line;
  if (!Number.isInteger(line) || line < 1 || line > 1000000) {
    throw new ToolError('invalid_params', 'line must be a positive integer (1-based).');
  }
  let condition = null;
  if (params?.condition !== undefined) {
    if (typeof params.condition !== 'string' || params.condition.length > 500) {
      throw new ToolError('invalid_params', 'condition must be a string (max 500 chars).');
    }
    condition = params.condition;
  }
  const resolved = resolveProjectPath(root, inputPath, { mustExist: true });
  if (!GLib.file_test(resolved.path, GLib.FileTest.IS_REGULAR)) {
    throw new ToolError('invalid_params', `Path is not a regular file: ${resolved.rel}`);
  }
  const existing = all.find((x) => x.json.file === resolved.rel && x.json.line === line) ?? null;
  if (existing) {
    throw new ToolError('conflict', `A breakpoint already exists at ${resolved.rel}:${line}.`, {
      breakpoint: existing.json,
    });
  }
  return {
    mode: 'set',
    active: true,
    debugger: debuggerName(dbg),
    path: resolved.rel,
    abs_path: resolved.path,
    line,
    condition,
    breakpoint_obj: dbg,
    breakpoints: all.map((x) => x.json),
  };
}

function debugBreakpointSetPlan(app, params) {
  return debugBreakpointPlan(app, params, 'set');
}

function debugBreakpointRemovePlan(app, params) {
  return debugBreakpointPlan(app, params, 'remove');
}

async function debugBreakpointSet(app, params) {
  const plan = await debugBreakpointSetPlan(app, params);
  const dbg = plan.breakpoint_obj;
  if (params?.expected_debugger !== undefined && params.expected_debugger !== plan.debugger) {
    throw new ToolError('conflict', 'Debugger changed since preview.');
  }
  const bp = new Ide.DebuggerBreakpoint();
  try {
    bp.set_mode?.(1);
  } catch {
    /* best-effort enum */
  }
  try {
    bp.set_enabled?.(true);
    bp.set_file?.(plan.abs_path);
    bp.set_line?.(plan.line);
    if (plan.condition) bp.set_spec?.(plan.condition);
  } catch (e) {
    throw new ToolError('command_failed', `Could not build breakpoint: ${e?.message ?? e}`);
  }
  try {
    await timeoutPromise(
      new Promise((resolve, reject) => {
        dbg.insert_breakpoint_async(bp, null, (_source, res) => {
          try {
            resolve(dbg.insert_breakpoint_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      10000,
      'insert breakpoint'
    );
  } catch (e) {
    throw new ToolError('command_failed', `Breakpoint insert failed: ${e?.message ?? e}`);
  }
  const after = await debugBreakpointsList(app);
  return {
    set: true,
    path: plan.path,
    line: plan.line,
    condition: plan.condition,
    debugger: plan.debugger,
    count: after.count,
    breakpoints: after.breakpoints,
  };
}

async function debugBreakpointRemove(app, params) {
  const plan = await debugBreakpointRemovePlan(app, params);
  const { ctx } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  if (!dbg || !dm.get_active?.()) {
    throw new ToolError('unsupported', 'No active debug session.');
  }
  if (params?.expected_debugger !== undefined && params.expected_debugger !== plan.debugger) {
    throw new ToolError('conflict', 'Debugger changed since preview.');
  }
  if (plan.breakpoint.id) {
    const root = requireProject(app).root;
    let current = [];
    try {
      current = await listBackendBreakpoints(dbg, root);
    } catch {
      current = collectAllBreakpoints(app, dm, dbg, root);
    }
    const match = current.find((x) => x.json.id === plan.breakpoint.id);
    if (!match) throw new ToolError('conflict', 'Breakpoint disappeared since preview.');
    try {
      await timeoutPromise(
        new Promise((resolve, reject) => {
          dbg.remove_breakpoint_async(match.bp, null, (_source, res) => {
            try {
              resolve(dbg.remove_breakpoint_finish(res));
            } catch (e) {
              reject(e);
            }
          });
        }),
        10000,
        'remove breakpoint'
      );
    } catch (e) {
      throw new ToolError('command_failed', `Breakpoint remove failed: ${e?.message ?? e}`);
    }
  }
  const after = await debugBreakpointsList(app);
  return {
    removed: true,
    breakpoint: plan.breakpoint,
    debugger: plan.debugger,
    count: after.count,
    breakpoints: after.breakpoints,
  };
}

async function debugStartPlan(app, params) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  if (dm.get_active?.() || dm.get_debugger?.()) {
    throw new ToolError('conflict', 'A debug session is already active.');
  }
  if (params?.command_id !== undefined) {
    throw new ToolError('invalid_params', 'debug_start always uses the default run command.');
  }
  const plan = await runPlan(app, {});
  let toolAvailable = false;
  try {
    const engine = Peas.Engine.get_default();
    const info = engine?.get_plugin_info?.('debuggerui') ?? null;
    if (info) {
      try {
        toolAvailable = !!info.is_loaded?.();
      } catch {
        toolAvailable = true;
      }
    }
  } catch {
    toolAvailable = false;
  }
  if (!toolAvailable) {
    throw new ToolError('unsupported', 'Builder debugger run tool (debuggerui) is not available.');
  }
  let cSupported = false;
  try {
    cSupported = !!dm.supports_language?.('c');
  } catch {
    cSupported = false;
  }
  return {
    ...plan,
    active: false,
    debug_tool_available: toolAvailable,
    c_language_supported: cSupported,
    project_root: root,
  };
}

function forEachModelItem(model, fn) {
  if (!model) return;
  let n = 0;
  try {
    n = model.get_n_items?.() ?? 0;
  } catch {
    return;
  }
  for (let i = 0; i < n; i++) {
    try {
      const item = model.get_item?.(i) ?? null;
      if (item) fn(item);
    } catch {
      /* ignore */
    }
  }
}

async function debugStart(app, params) {
  const plan = await debugStartPlan(app, params);
  const { ctx } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const rm = Ide.RunManager.from_context(ctx);
  if (rm.get_busy?.()) {
    throw new ToolError('builder_busy', 'Builder run manager is busy; stop the current run first.');
  }
  try {
    const engine = Peas.Engine.get_default();
    const info = engine?.get_plugin_info?.('debuggerui') ?? null;
    if (!info) throw new Error('debuggerui plugin not loaded');
    rm.set_run_tool_from_plugin_info(info);
  } catch (e) {
    throw new ToolError('unsupported', `Could not select debugger run tool: ${e?.message ?? e}`);
  }
  let runFinished = false;
  let runError = null;
  try {
    rm.run_async(null, (_source, res) => {
      runFinished = true;
      try {
        rm.run_finish(res);
      } catch (e) {
        runError = e;
      }
    });
  } catch (e) {
    throw new ToolError('command_failed', `Could not start debugger: ${e?.message ?? e}`);
  }
  const deadline = Date.now() + 8000;
  for (;;) {
    const dbg = dm.get_debugger?.() ?? null;
    if (runFinished && runError) {
      throw new ToolError('command_failed', `Debugger failed to start: ${runError?.message ?? runError}`);
    }
    if (dm.get_active?.() && dbg) {
      return {
        started: true,
        active: true,
        command_id: plan.command_id,
        display_name: plan.display_name,
        argv: plan.argv,
        cwd: plan.cwd,
        debugger: debugStateSummary(dm, dbg),
      };
    }
    if (runFinished) {
      return {
        started: false,
        active: false,
        exited: true,
        command_id: plan.command_id,
        display_name: plan.display_name,
        argv: plan.argv,
        cwd: plan.cwd,
        note: 'Run manager completed before a debugger became active.',
      };
    }
    if (Date.now() >= deadline) {
      throw new ToolError('timeout', 'Debugger did not become active within 8000 ms.');
    }
    await new Promise((resolve) => {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
      });
    });
  }
}

function debugControlPlan(app, params) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  if (!dm.get_active?.() || !dbg) {
    throw new ToolError('conflict', 'No active debug session.');
  }
  const action = params?.action;
  const valid = ['continue', 'pause', 'step_over', 'step_into', 'step_out', 'stop'];
  if (typeof action !== 'string' || !valid.includes(action)) {
    throw new ToolError('invalid_params', `action must be one of: ${valid.join(', ')}.`);
  }
  let movement = null;
  if (action in DEBUG_MOVEMENTS) {
    movement = DEBUG_MOVEMENTS[action];
    let can = true;
    try {
      can = !!dbg.get_can_move?.(movement);
    } catch {
      can = true;
    }
    if (!can) {
      throw new ToolError('conflict', `Debugger cannot perform action: ${action}.`);
    }
  }
  return {
    action,
    movement,
    active: true,
    debugger: debuggerName(dbg),
    is_running: !!dbg.get_is_running?.(),
    project_root: root,
  };
}

async function debugControl(app, params) {
  const plan = debugControlPlan(app, params);
  const { ctx } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  if (!dbg || !dm.get_active?.()) throw new ToolError('conflict', 'No active debug session.');
  if (params?.expected_debugger !== undefined && params.expected_debugger !== plan.debugger) {
    throw new ToolError('conflict', 'Debugger changed since preview.');
  }
  if (plan.action === 'stop') {
    const rm = Ide.RunManager.from_context(ctx);
    try {
      rm.cancel();
    } catch (e) {
      throw new ToolError('command_failed', `Could not stop debugger: ${e?.message ?? e}`);
    }
    return { action: 'stop', stopped: true, debugger: plan.debugger };
  }
  try {
    if (plan.action === 'pause') {
      let group = null;
      try {
        const groups = dbg.get_thread_groups?.() ?? null;
        forEachModelItem(groups, (item) => {
          if (!group) group = item;
        });
      } catch {
        group = null;
      }
      await timeoutPromise(
        new Promise((resolve, reject) => {
          dbg.interrupt_async(group, null, (_source, res) => {
            try {
              resolve(dbg.interrupt_finish(res));
            } catch (e) {
              reject(e);
            }
          });
        }),
        10000,
        'pause debugger'
      );
      return { action: 'pause', paused: true, debugger: plan.debugger };
    }
    await timeoutPromise(
      new Promise((resolve, reject) => {
        dbg.move_async(plan.movement, null, (_source, res) => {
          try {
            resolve(dbg.move_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      20000,
      `debugger ${plan.action}`
    );
    return { action: plan.action, moved: true, debugger: plan.debugger };
  } catch (e) {
    throw new ToolError('command_failed', `Debugger ${plan.action} failed: ${e?.message ?? e}`);
  }
}

function debugVariableJson(v) {
  return {
    name: v.get_name?.() ?? '',
    type_name: v.get_type_name?.() ?? null,
    value: v.get_value?.() ?? null,
    has_children: !!v.get_has_children?.(),
  };
}

function debugFrameJson(f, root) {
  let file = f.get_file?.() ?? null;
  if (file) file = displayPath(root, file);
  let args = [];
  try {
    const raw = f.get_args?.() ?? null;
    if (raw) args = asArrayLike(raw).map((x) => String(x));
  } catch {
    args = [];
  }
  return {
    depth: f.get_depth?.() ?? 0,
    function: f.get_function?.() ?? null,
    file,
    line: f.get_line?.() ?? null,
    address: f.get_address?.() ? String(f.get_address()) : null,
    library: f.get_library?.() ?? null,
    args,
  };
}

async function debugStack(app, params) {
  const { ctx, root } = requireProject(app);
  const dm = Ide.DebugManager.from_context(ctx);
  const dbg = dm.get_debugger?.() ?? null;
  if (!dm.get_active?.() || !dbg) {
    return {
      active: false,
      debugger: null,
      threads: [],
      frames: [],
      locals: [],
      params: [],
    };
  }
  const threads = [];
  try {
    forEachModelItem(dbg.get_threads?.() ?? null, (thread) => {
      threads.push({
        id: thread.get_id?.() ?? null,
        group: thread.get_group?.() ?? null,
      });
    });
  } catch {
    /* ignore */
  }
  let selectedId = null;
  try {
    selectedId = dbg.get_selected_thread?.()?.get_id?.() ?? null;
  } catch {
    selectedId = null;
  }
  let threadObj = null;
  try {
    threadObj = dbg.get_selected_thread?.() ?? null;
  } catch {
    threadObj = null;
  }
  if (params?.thread_id !== undefined && typeof params.thread_id === 'string' && params.thread_id.length > 0) {
    let found = null;
    try {
      forEachModelItem(dbg.get_threads?.() ?? null, (thread) => {
        if (!found && thread.get_id?.() === params.thread_id) found = thread;
      });
    } catch {
      found = null;
    }
    if (!found) {
      throw new ToolError('not_found', `No debug thread with id ${params.thread_id}.`);
    }
    threadObj = found;
  }
  if (!threadObj) {
    return {
      active: true,
      debugger: debuggerName(dbg),
      threads,
      selected_thread_id: selectedId,
      thread_id: null,
      frames: [],
      frame: null,
      locals: [],
      params: [],
      note: 'No debug thread is selected or available yet.',
    };
  }
  let framesRaw;
  try {
    framesRaw = await timeoutPromise(
      new Promise((resolve, reject) => {
        dbg.list_frames_async(threadObj, null, (_source, res) => {
          try {
            resolve(dbg.list_frames_finish(res));
          } catch (e) {
            reject(e);
          }
        });
      }),
      10000,
      'list frames'
    );
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/destroyed|disposed|not active/i.test(msg)) {
      return {
        active: false,
        debugger: null,
        threads: [],
        frames: [],
        locals: [],
        params: [],
        note: 'Debug session ended while reading the stack.',
      };
    }
    throw new ToolError('command_failed', `Could not list frames: ${msg}`);
  }
  const frameObjs = extractResultArray(framesRaw);
  const frames = frameObjs.map((f) => debugFrameJson(f, root));
  let frameIndex = 0;
  if (params?.frame_index !== undefined) {
    if (!Number.isInteger(params.frame_index) || params.frame_index < 0) {
      throw new ToolError('invalid_params', 'frame_index must be a non-negative integer.');
    }
    frameIndex = params.frame_index;
  }
  if (frameIndex >= frameObjs.length) {
    throw new ToolError('invalid_range', `frame_index ${frameIndex} is outside available frames (0..${Math.max(0, frameObjs.length - 1)}).`);
  }
  const frameObj = frameObjs[frameIndex] ?? null;
  let locals = [];
  let callParams = [];
  if (frameObj) {
    try {
      const localsRaw = await timeoutPromise(
        new Promise((resolve, reject) => {
          dbg.list_locals_async(threadObj, frameObj, null, (_source, res) => {
            try {
              resolve(dbg.list_locals_finish(res));
            } catch (e) {
              reject(e);
            }
          });
        }),
        10000,
        'list locals'
      );
      locals = extractResultArray(localsRaw).map((v) => debugVariableJson(v));
    } catch {
      locals = [];
    }
    try {
      const paramsRaw = await timeoutPromise(
        new Promise((resolve, reject) => {
          dbg.list_params_async(threadObj, frameObj, null, (_source, res) => {
            try {
              resolve(dbg.list_params_finish(res));
            } catch (e) {
              reject(e);
            }
          });
        }),
        10000,
        'list params'
      );
      callParams = extractResultArray(paramsRaw).map((v) => debugVariableJson(v));
    } catch {
      callParams = [];
    }
  }
  return {
    active: true,
    debugger: debuggerName(dbg),
    threads,
    selected_thread_id: selectedId,
    thread_id: threadObj.get_id?.() ?? null,
    frames,
    frame: frameIndex < frames.length ? frames[frameIndex] : null,
    frame_index: frameIndex,
    locals,
    params: callParams,
  };
}

const HANDLERS = {
  SettingsGet: (app, params) => settingsGet(app, params),
  SettingsPlan: (app, params) => settingsPlan(app, params),
  SettingsSet: (app, params) => settingsSet(app, params),
  Notify: (app, params) => notify(app, params),
  DebugState: (app) => debugState(app),
  DebugBreakpointsList: (app) => debugBreakpointsList(app),
  DebugBreakpointPlan: (app, params) => debugBreakpointSetPlan(app, params),
  DebugBreakpointRemovePlan: (app, params) => debugBreakpointRemovePlan(app, params),
  DebugBreakpointSet: (app, params) => debugBreakpointSet(app, params),
  DebugBreakpointRemove: (app, params) => debugBreakpointRemove(app, params),
  DebugStartPlan: (app, params) => debugStartPlan(app, params),
  DebugStart: (app, params) => debugStart(app, params),
  DebugControlPlan: (app, params) => debugControlPlan(app, params),
  DebugControl: (app, params) => debugControl(app, params),
  DebugStack: (app, params) => debugStack(app, params),
  FilesFind: (app, params) => projectFilesFind(app, params),
  ProjectSearch: (app, params) => projectSearch(app, params),
  SymbolsGet: (app, params) => symbolsGet(app, params),
  SymbolAt: (app, params) => symbolAt(app, params),
  CodeActionsList: (app, params) => codeActionsList(app, params),
  CodeActionApply: (app, params) => codeActionApply(app, params),
  RenamePlan: (app, params) => renamePlan(app, params),
  RenameApply: (app, params) => renameApply(app, params),
  ProjectReplacePlan: (app, params) => projectReplacePlan(app, params),
  ProjectReplaceApply: (app, params) => projectReplaceApply(app, params),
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
  BuildTargetsList: (app) => buildTargetsList(app),
  BuildPlan: (app, params) => buildPlan(app, params),
  BuildStart: (app, params) => buildStart(app, params),
  RunCommandsList: (app) => runCommandsList(app),
  RunPlan: (app, params) => runPlan(app, params),
  RunStart: (app, params) => runStart(app, params),
  JobsList: () => jobsList(),
  JobGet: (app, params) => jobGet(params),
  JobRead: (app, params) => jobRead(params),
  JobCancel: (app, params) => jobCancel(app, params),
  TerminalList: (app) => terminalList(app),
  TerminalGet: (app, params) => terminalGet(app, params),
  TerminalOpen: (app, params) => terminalOpen(app, params),
  TerminalRead: (app, params) => terminalRead(app, params),
  TerminalResize: (app, params) => terminalResize(app, params),
  TerminalInput: (app, params) => terminalInput(app, params),
  TerminalClose: (app, params) => terminalClose(app, params),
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
