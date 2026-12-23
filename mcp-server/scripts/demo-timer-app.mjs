// CR-1 validation trigger: use MCP to create, type code into, build and run the
// GTK 4 + Libadwaita + Rust Timer app (default: ../timer-app relative to repo root).
// Usage: node scripts/demo-timer-app.mjs [project-root]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const entry = join(here, '..', 'dist', 'index.js');
const root = resolve(process.argv[2] ?? join(repoRoot, '..', 'timer-app'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CARGO_TOML = `[package]
name = "timer"
version = "0.1.0"
edition = "2021"

[dependencies]
gtk4 = { version = "0.11", features = ["v4_18"] }
libadwaita = { version = "0.9", features = ["v1_5", "gtk_v4_18"] }
`;

const README_MD = `# Timer

A small modern GNOME timer built with GTK 4, Libadwaita and Rust.

- Big countdown display with Start/Pause and Reset controls.
- Presets: 1, 5 and 25 minutes.
- \"Time's up!\" Libadwaita toast when the countdown reaches zero.
- Offline Cargo build using cached crates (see \`.cargo/config.toml\`).

Build and run through GNOME Builder / gnome-builder-mcp, or directly:

\`\`\`bash
cargo run --offline
cargo test --offline
\`\`\`
`;

const MAIN_RS = `use std::cell::RefCell;
use std::rc::Rc;

use adw::prelude::*;
use gtk4 as gtk;
use gtk::glib;
use libadwaita as adw;

const APP_TITLE: &str = "TIMER_PLACEHOLDER";
const DEFAULT_SECONDS: u64 = 300;

struct TimerState {
    total: u64,
    remaining: u64,
    running: bool,
    source: Option<glib::SourceId>,
}

fn format_time(total_seconds: u64) -> String {
    let minutes = total_seconds / 60;
    let seconds = total_seconds % 60;
    format!("{minutes:02}:{seconds:02}")
}

fn tick(state: &mut TimerState) -> bool {
    if state.remaining > 0 {
        state.remaining -= 1;
    }
    state.remaining == 0
}

fn sync_ui(state: &TimerState, display: &gtk::Label, status: &gtk::Label, start: &gtk::Button) {
    display.set_label(&format_time(state.remaining));
    if state.running {
        status.set_label("Running");
        start.set_label("Pause");
        start.remove_css_class("suggested-action");
        start.add_css_class("flat");
    } else {
        start.set_label("Start");
        start.remove_css_class("flat");
        start.add_css_class("suggested-action");
        if state.remaining == 0 {
            status.set_label("Time's up!");
        } else if state.remaining == state.total {
            status.set_label("Ready");
        } else {
            status.set_label("Paused");
        }
    }
}

fn install_css() {
    let css = gtk::CssProvider::new();
    css.load_from_string(
        ".timer-display { font-size: 76px; font-weight: 800; font-feature-settings: \\"tnum\\"; } \\
         .timer-status { font-size: 15px; font-weight: 600; opacity: 0.65; } \\
         .preset-row button { padding: 8px 14px; }",
    );
    if let Some(display) = gtk::gdk::Display::default() {
        gtk::style_context_add_provider_for_display(
            &display,
            &css,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
}

fn main() {
    let app = adw::Application::builder()
        .application_id("io.github.amr.Timer")
        .build();

    app.connect_startup(|_| install_css());
    app.connect_activate(build_ui);
    eprintln!("Timer app started: {APP_TITLE}");
    app.run();
}

fn build_ui(app: &adw::Application) {
    let window = adw::ApplicationWindow::builder()
        .application(app)
        .title(APP_TITLE)
        .default_width(420)
        .default_height(520)
        .build();

    let header = adw::HeaderBar::new();

    let display = gtk::Label::new(Some(&format_time(DEFAULT_SECONDS)));
    display.add_css_class("timer-display");
    display.set_halign(gtk::Align::Center);

    let status = gtk::Label::new(Some("Ready"));
    status.add_css_class("timer-status");
    status.set_halign(gtk::Align::Center);

    let presets = gtk::Box::new(gtk::Orientation::Horizontal, 8);
    presets.add_css_class("preset-row");
    presets.set_homogeneous(true);
    presets.set_halign(gtk::Align::Center);

    let start_button = gtk::Button::with_label("Start");
    start_button.add_css_class("suggested-action");
    start_button.add_css_class("pill");
    let reset_button = gtk::Button::with_label("Reset");
    reset_button.add_css_class("pill");

    let controls = gtk::Box::new(gtk::Orientation::Horizontal, 12);
    controls.set_halign(gtk::Align::Center);
    controls.append(&start_button);
    controls.append(&reset_button);

    let content = gtk::Box::new(gtk::Orientation::Vertical, 18);
    content.set_valign(gtk::Align::Center);
    content.set_halign(gtk::Align::Center);
    content.set_margin_top(24);
    content.set_margin_bottom(24);
    content.set_margin_start(24);
    content.set_margin_end(24);
    content.append(&display);
    content.append(&status);
    content.append(&presets);
    content.append(&controls);

    let clamp = adw::Clamp::new();
    clamp.set_maximum_size(360);
    clamp.set_tightening_threshold(280);
    clamp.set_child(Some(&content));

    let toast_overlay = adw::ToastOverlay::new();
    toast_overlay.set_child(Some(&clamp));

    let toolbar = adw::ToolbarView::new();
    toolbar.add_top_bar(&header);
    toolbar.set_content(Some(&toast_overlay));
    window.set_content(Some(&toolbar));

    let state = Rc::new(RefCell::new(TimerState {
        total: DEFAULT_SECONDS,
        remaining: DEFAULT_SECONDS,
        running: false,
        source: None,
    }));

    for (label, seconds) in [("1 min", 60u64), ("5 min", 300), ("25 min", 1500)] {
        let button = gtk::Button::with_label(label);
        button.add_css_class("flat");
        button.add_css_class("pill");
        presets.append(&button);

        let state_p = state.clone();
        let display_p = display.clone();
        let status_p = status.clone();
        let start_p = start_button.clone();
        button.connect_clicked(move |_| {
            let mut st = state_p.borrow_mut();
            if let Some(id) = st.source.take() {
                id.remove();
            }
            st.running = false;
            st.total = seconds;
            st.remaining = seconds;
            sync_ui(&st, &display_p, &status_p, &start_p);
        });
    }

    {
        let state_s = state.clone();
        let display_s = display.clone();
        let status_s = status.clone();
        let start_s = start_button.clone();
        let toast_s = toast_overlay.clone();
        start_button.connect_clicked(move |_| {
            {
                let mut st = state_s.borrow_mut();
                if st.running {
                    if let Some(id) = st.source.take() {
                        id.remove();
                    }
                    st.running = false;
                    sync_ui(&st, &display_s, &status_s, &start_s);
                    return;
                }
                if st.remaining == 0 {
                    st.remaining = st.total;
                }
                st.running = true;
                sync_ui(&st, &display_s, &status_s, &start_s);
            }

            let state_t = state_s.clone();
            let display_t = display_s.clone();
            let status_t = status_s.clone();
            let start_t = start_s.clone();
            let toast_t = toast_s.clone();
            let source_id = glib::timeout_add_seconds_local(1, move || {
                let mut st = state_t.borrow_mut();
                if !st.running {
                    return glib::ControlFlow::Break;
                }
                let finished = tick(&mut st);
                if finished {
                    st.running = false;
                    st.source = None;
                    sync_ui(&st, &display_t, &status_t, &start_t);
                    drop(st);
                    toast_t.add_toast(adw::Toast::new("Time's up!"));
                    return glib::ControlFlow::Break;
                }
                sync_ui(&st, &display_t, &status_t, &start_t);
                glib::ControlFlow::Continue
            });
            state_s.borrow_mut().source = Some(source_id);
        });
    }

    {
        let state_r = state.clone();
        let display_r = display.clone();
        let status_r = status.clone();
        let start_r = start_button.clone();
        reset_button.connect_clicked(move |_| {
            let mut st = state_r.borrow_mut();
            if let Some(id) = st.source.take() {
                id.remove();
            }
            st.running = false;
            st.remaining = st.total;
            sync_ui(&st, &display_r, &status_r, &start_r);
        });
    }

    window.present();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_minutes_and_seconds() {
        assert_eq!(format_time(0), "00:00");
        assert_eq!(format_time(65), "01:05");
        assert_eq!(format_time(1500), "25:00");
    }

    #[test]
    fn tick_counts_down_to_zero() {
        let mut state = TimerState {
            total: 2,
            remaining: 2,
            running: true,
            source: None,
        };
        assert!(!tick(&mut state));
        assert_eq!(state.remaining, 1);
        assert!(tick(&mut state));
        assert_eq!(state.remaining, 0);
        assert!(tick(&mut state));
    }
}
`;

function sh(file, args) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    env: {
      HOME: process.env.HOME ?? '',
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
      ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}),
    },
  });
}
function killBuilder() {
  try {
    sh('flatpak', ['kill', 'org.gnome.Builder']);
  } catch {
    /* already stopped */
  }
}

const transport = new StdioClientTransport({
  command: 'node',
  args: [entry],
  stderr: 'ignore',
  env: {
    ...getDefaultEnvironment(),
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? ''}`,
  },
});
const client = new Client({ name: 'demo-timer-app', version: '0.1.0' });
await client.connect(transport);
const call = async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content ?? [];
  const text = content[0]?.type === 'text' ? content[0].text : '';
  return { isError: res.isError === true, body: text ? JSON.parse(text) : null };
};
function expect(cond, message) {
  if (!cond) throw new Error(`ASSERT: ${message}`);
}
function ok(res, label) {
  if (res.isError) throw new Error(`${label} failed: ${JSON.stringify(res.body)}`);
  return res.body;
}
async function apply(tool, args, label) {
  const prop = ok(await call(tool, args), `${label} proposal`);
  expect(prop.approval_required === true, `${label} should require approval`);
  const res = ok(await call('approval_apply', { approval_id: prop.approval_id }), `${label} apply`);
  expect(res.applied === true && res.tool === tool, `${label} apply payload`);
  return { prop, result: res.result };
}
async function waitStatus(predicate, timeoutMs = 25000, label = 'status') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = ok(await call('builder_status'), 'builder_status');
    if (predicate(st)) return st;
    if (Date.now() > deadline) throw new Error(`${label} timeout: ${JSON.stringify(st)}`);
    await sleep(500);
  }
}
async function openProjectWithRetry() {
  let last = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await call('builder_open_project', { path: root });
    if (!res.isError && res.body?.opened) return res.body;
    last = res.body;
    await sleep(2500);
  }
  throw new Error(`builder_open_project failed after retries: ${JSON.stringify(last)}`);
}

async function waitBuildDryRun(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    const res = await call('build_start', { dry_run: true });
    if (!res.isError && res.body?.dry_run) return res.body;
    last = res.body;
    if (Date.now() > deadline) throw new Error(`build pipeline not ready: ${JSON.stringify(last)}`);
    await sleep(500);
  }
}

async function waitJob(jobId, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = ok(await call('jobs_list'), 'jobs_list');
    const job = list.jobs.find((j) => j.job_id === jobId);
    if (!job) throw new Error(`job ${jobId} missing`);
    if (job.state !== 'running') return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} timeout (${job.state})`);
    await sleep(500);
  }
}
async function readJob(jobId, maxBytes = 65536) {
  let cursor = 0;
  let text = '';
  for (;;) {
    const res = ok(await call('job_read', { job_id: jobId, cursor, max_bytes: maxBytes }), 'job_read');
    text += res.text ?? '';
    cursor = res.next_cursor;
    if (res.state !== 'running' && res.eof === true) break;
    if (res.state === 'running' && res.eof !== true && (res.text ?? '').length === 0) break;
  }
  return text;
}

mkdirSync(root, { recursive: true });
const fresh = !existsSync(join(root, 'src/main.rs'));
const summary = { root, fresh, steps: {} };

try {
  // 1. Open/create the project through MCP.
  await openProjectWithRetry();
  await waitStatus((s) => s.connected && !!s.project?.root && realpathSync(s.project.root) === root, 15000, 'open project');

  if (fresh) {
    // Create directories through a Builder terminal page (MCP terminal tool).
    const term = ok(await call('terminal_open', {}), 'terminal_open');
    await apply('terminal_input', { terminal_id: term.terminal_id, text: 'mkdir -p src .cargo', keys: ['enter'] }, 'mkdir');
    await sleep(400);
    await apply('terminal_close', { terminal_id: term.terminal_id }, 'terminal_close');

    // Create project files through MCP approval-gated file_create.
    await apply('file_create', { path: 'Cargo.toml', content: CARGO_TOML }, 'create Cargo.toml');
    await apply('file_create', { path: 'README.md', content: README_MD }, 'create README.md');
    await apply('file_create', { path: 'src/main.rs', content: MAIN_RS }, 'create src/main.rs');

    // Restart Builder through MCP (Builder detects the Cargo build system at project open).
    killBuilder();
    await sleep(1500);
    await openProjectWithRetry();
    await waitStatus(
      (s) => s.connected && !!s.project?.root && realpathSync(s.project.root) === root,
      30000,
      'Builder Cargo project open'
    );
    summary.steps.created = { files: ['Cargo.toml', 'README.md', 'src/main.rs'], via: 'MCP terminal + file_create' };
  }

  let info = ok(await call('project_info'), 'project_info');
  if (info.build_system?.id !== 'cargo') {
    killBuilder();
    await sleep(1500);
    await openProjectWithRetry();
    await waitStatus((s) => s.connected && !!s.project?.root && realpathSync(s.project.root) === root, 30000, 'reload project');
    info = ok(await call('project_info'), 'project_info after reload');
  }
  expect(info.build_system?.id === 'cargo', `expected Cargo build system, got ${JSON.stringify(info.build_system)}`);
  summary.steps.project = { name: info.name, build_system: info.build_system.display_name };

  // 2. Type code into src/main.rs through MCP (buffer edit + save).
  ok(await call('file_open', { path: 'src/main.rs' }), 'file_open main.rs');
  const read = ok(await call('buffer_read', { path: 'src/main.rs' }), 'buffer_read main.rs');
  let typed = false;
  if (read.text.includes('TIMER_PLACEHOLDER')) {
    const lines = read.text.split('\n');
    let lineNo = -1;
    let col = -1;
    for (let i = 0; i < lines.length; i++) {
      const idx = lines[i].indexOf('TIMER_PLACEHOLDER');
      if (idx >= 0) {
        lineNo = i + 1;
        col = Array.from(lines[i].slice(0, idx)).length + 1;
        break;
      }
    }
    expect(lineNo > 0, 'placeholder line not found');
    const edit = await apply(
      'buffer_apply_edits',
      {
        path: 'src/main.rs',
        edits: [
          {
            start: { line: lineNo, column: col },
            end: { line: lineNo, column: col + 'TIMER_PLACEHOLDER'.length },
            expected_text: 'TIMER_PLACEHOLDER',
            new_text: 'Timer',
          },
        ],
      },
      'type APP_TITLE'
    );
    expect(edit.result.dirty === true, 'edit should mark buffer dirty');
    const saved = await apply('buffer_save', { path: 'src/main.rs' }, 'save main.rs');
    expect(saved.result.dirty === false, 'save should clear dirty');
    typed = true;
  }
  summary.steps.typed_code = { edited_title_placeholder: typed, saved: true };

  // 3. Wait until Builder's Cargo pipeline is ready, then prepare offline config.
  const dry = await waitBuildDryRun();
  if (!existsSync(join(root, '.cargo/config.toml'))) {
    const builddir = dry.preview.builddir;
    expect(typeof builddir === 'string' && builddir.length > 0, `missing builddir: ${JSON.stringify(dry.preview)}`);
    const cargoConfig = `[net]\noffline = true\n\n[build]\ntarget-dir = "${builddir}"\n`;
    await apply('file_create', { path: '.cargo/config.toml', content: cargoConfig }, 'create .cargo/config.toml');
    summary.steps.cargo_config = { builddir };
  } else {
    summary.steps.cargo_config = { reused: true };
  }

  // 4. Build through Builder's Cargo pipeline.
  const build = await apply('build_start', {}, 'build_start');
  const buildJob = await waitJob(build.result.job_id, 300000);
  const buildOut = await readJob(build.result.job_id, 4096);
  expect(buildJob.state === 'succeeded', `build failed: ${JSON.stringify(buildJob)} ${JSON.stringify(buildOut.slice(-1500))}`);
  summary.steps.build = { job_id: build.result.job_id, state: buildJob.state, build_system: 'Cargo' };

  // 5. Run the Timer app through Builder's Cargo run command; keep it running.
  const commands = ok(await call('run_commands_list'), 'run_commands_list');
  const cargoCmd = commands.commands.find((c) => c.id === 'cargo:run' || /cargo/i.test(c.display_name ?? ''));
  expect(cargoCmd, `Cargo run command missing: ${JSON.stringify(commands.commands)}`);
  const run = await apply('run_start', { command_id: cargoCmd.id }, 'run_start');
  const runJobId = run.result.job_id;
  let appStarted = false;
  let runText = '';
  const deadline = Date.now() + 120000;
  for (;;) {
    const readRes = ok(await call('job_read', { job_id: runJobId, cursor: 0, max_bytes: 65536 }), 'job_read run');
    runText = readRes.text ?? '';
    if (runText.includes('Timer app started: Timer')) {
      appStarted = true;
      break;
    }
    const list = ok(await call('jobs_list'), 'jobs_list run');
    const job = list.jobs.find((j) => j.job_id === runJobId);
    if (!job || job.state !== 'running') {
      throw new Error(`Timer app exited early: ${JSON.stringify(job)} ${JSON.stringify(runText.slice(-2000))}`);
    }
    if (Date.now() > deadline) throw new Error(`Timer app did not report start: ${JSON.stringify(runText.slice(-2000))}`);
    await sleep(300);
  }
  expect(appStarted, `Timer app start line missing: ${JSON.stringify(runText.slice(-1000))}`);
  const jobList = ok(await call('jobs_list'), 'jobs_list running');
  const runningJob = jobList.jobs.find((j) => j.job_id === runJobId);
  expect(runningJob && runningJob.state === 'running', `Timer job not running: ${JSON.stringify(runningJob)}`);
  summary.steps.run = {
    job_id: runJobId,
    command_id: cargoCmd.id,
    state: runningJob.state,
    started_line: 'Timer app started: Timer',
    note: 'Timer window is left running; stop it with job_cancel if desired.',
  };

  const finalStatus = ok(await call('builder_status'), 'final status');
  summary.pending_approvals = finalStatus.pending_approvals;
  expect(finalStatus.pending_approvals === 0, `pending approvals left: ${finalStatus.pending_approvals}`);
  summary.result = 'pass';
} finally {
  await client.close().catch(() => undefined);
}

console.log(JSON.stringify(summary, null, 2));
