#!/usr/bin/env node
'use strict';

// Desktop acceptance for the Live Schematic VS Code extension.
//
// One run, one isolated VS Code (portable profile, private Xvfb display), one
// real backend on a scratch RTL project, one VSIX packaged from `frontend/` as
// it stands. Everything it needs is under test/desktop/ (assets and node_modules
// built by `node test/desktop/setup.cjs`):
//
//   node test/desktop/verify-desktop.cjs [--backend <binary>] [--label <name>]
//                           [--keep] [--vsix <file>] [--module demo]
//                           [--frontend <dir>] [--assets <dir>]
//
// The extension starts the backend itself from
// liveSchematic.backendExecutable, liveSchematic.filelist and
// liveSchematic.database, on an ephemeral port it reports on stdout and only it
// knows.
//
// It asserts, in the live webview, the things the unit tests cannot:
// packaging fidelity (every shipped file is byte-identical to frontend/),
// grid, module ports, orthogonal wires with arrows at consumers, no legend,
// sync and async reset domains, drag-and-persist through the backend layout
// document, restore after Refresh, single-click selection, real double-click
// source jumps for an instance and a net, and the visible error panel for a
// module the backend does not have. Any uncaught page error fails the run.
//
// The port is not known to the harness, so the expected values still come from a
// second backend the harness runs in the same project (that one on ref.db), and
// the drag is verified by reading the database file the extension configured:
// a save there, and an untouched ref.db, is what proves the page was talking to
// the process the extension started, on the command line it was configured with,
// and that shutdown took that process down.
//
// On failure it dumps frames, page errors, console errors, each webview body,
// the extension-host log tail, the hosted database state and a screenshot, so
// the report is actionable. Every child process it starts is reaped; leftovers
// are swept by scratch path.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

function arg(name, fallback) {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? fallback : process.argv[index + 1];
}
const flag = (name) => process.argv.includes(`--${name}`);

const HERE = __dirname;
// frontend/test/desktop -> the repository root.
const WORKSPACE = path.resolve(HERE, '../../..');
// The extension tree under test. Production is frontend/, verbatim; the
// option exists so the harness itself can be run against a deliberately broken
// copy to prove its assertions fail when they should.
const FRONTEND = path.resolve(arg('frontend', path.join(WORKSPACE, 'frontend')));
// Downloaded and generated assets, outside git. `node test/desktop/setup.cjs`
// builds them; --assets relocates them for a run.
const ASSETS = path.resolve(arg('assets', path.join(HERE, 'assets')));
const VSCE = path.join(HERE, 'node_modules/.bin/vsce');
const DISPLAY_ROOT = path.join(ASSETS, 'vscode-xvfb');
const CODE = path.join(ASSETS, 'VSCode-linux-x64/code');
const CLI = path.join(ASSETS, 'VSCode-linux-x64/bin/code');
const MISSING_ASSETS = [CODE, CLI, VSCE, path.join(DISPLAY_ROOT, 'Xvfb-local')].filter((file) => !fs.existsSync(file));

const RTL = `module child #(parameter int W = 1)(input logic [W-1:0] d, output wire [W-1:0] q);
    assign q = d;
endmodule
module demo(input logic clk, rst_n, en, input logic [3:0] d, output logic [3:0] q_sync, q_async, output wire [3:0] result);
    for (genvar i = 0; i < 1; i++) begin : g
        child #(.W(4)) u(.d(d), .q(result));
    end
    always_ff @(posedge clk) begin
        if (!rst_n) q_sync <= '0;
        else if (en) q_sync <= result;
    end

    always_ff @(posedge clk or negedge rst_n) begin
        if (!rst_n) q_async <= '0;
        else q_async <= result;
    end
endmodule
`;


// The backend under test. The default is the newest isolated Release build on
// this node, not a binary from an earlier acceptance: a default that rots is
// how this harness silently stops testing current source.
const BACKEND = path.resolve(arg('backend', path.join(WORKSPACE, 'backend/build/http-limit-verify-20261209/live-schematic-backend')));
const MODULE = arg('module', 'demo');
const DOUBLE_CLICK_NET = 'result';
const KEEP = flag('keep');
// The extension starts the backend itself, from the executable, file list and
// database it is configured with, on a port only it learns.
const DEFAULT_LABEL = path.basename(path.dirname(BACKEND));
const LABEL = arg('label', DEFAULT_LABEL);
const SCREENS = path.join(ASSETS, 'screens', LABEL);
const GIVEN_VSIX = arg('vsix', null);


const steps = [];
const started = Date.now();
function step(title) {
    const at = ((Date.now() - started) / 1000).toFixed(1);
    steps.push(title);
    console.log(`\n=== [${at}s] ${title}`);
}
const note = (text) => console.log(`    ${text}`);

// Scratch work (the packaged copy, the RTL project, the editor profile) goes to
// the system temp directory: it is not part of the repository, and packaging
// copies frontend/ into its staging directory, which Node refuses outright when
// the destination is inside the source (assets/ is inside frontend/).
function tempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `live-schematic-${prefix}-`));
}

// Scratch directories (and the packaged copy) live under test/desktop/assets,
// which is inside frontend/. Copying frontend/ into a directory it contains
// would recurse forever, and .vscodeignore already keeps test/ out of the
// package, so the harness tree is skipped.
const DESKTOP = path.relative(FRONTEND, HERE);
function copyFilter(source) {
    if (!DESKTOP || DESKTOP.startsWith('..') || path.isAbsolute(DESKTOP)) return true;
    const relative = path.relative(FRONTEND, source);
    return relative !== DESKTOP && !relative.startsWith(DESKTOP + path.sep);
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Polls until check() is truthy; returns the value. On timeout throws the
// label, which the caller has already made descriptive.
async function until(label, check, { timeout = 30000, interval = 200 } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
        await sleep(interval);
    }
}

// ---- 1. packaging ---------------------------------------------------------

// Copies frontend/ verbatim, packages it, and proves the archive is the same
// bytes: a stale src/scene.js or a missing media/scene.js must fail here.
function packageExtension(label) {
    const staging = tempDir(`pkg-${label}`);
    fs.cpSync(FRONTEND, staging, { recursive: true, filter: copyFilter });
    fs.mkdirSync(ASSETS, { recursive: true });
    const vsix = path.join(ASSETS, `live-schematic-${label}.vsix`);
    fs.rmSync(vsix, { force: true });
    const run = spawnSync(VSCE, ['package', '--no-dependencies', '--allow-missing-repository', '--out', vsix], {
        cwd: staging,
        encoding: 'utf8',
        env: { ...process.env, npm_config_offline: 'true' },
    });
    assert.equal(run.status, 0, `vsce package failed:\n${run.stdout}\n${run.stderr}`);
    return { vsix, staging };
}

// A path in the archive mapped to the file it came from, case-insensitively,
// because vsce normalises README/CHANGELOG names.
function resolveOriginal(file) {
    const direct = path.join(FRONTEND, file);
    if (fs.existsSync(direct)) return direct;
    let current = FRONTEND;
    for (const part of file.split('/')) {
        if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) return null;
        const match = fs.readdirSync(current).find((entry) => entry.toLowerCase() === part.toLowerCase());
        if (!match) return null;
        current = path.join(current, match);
    }
    return fs.existsSync(current) ? current : null;
}

function verifyPackage(vsix) {
    const list = spawnSync('unzip', ['-Z1', vsix], { encoding: 'utf8' });
    assert.equal(list.status, 0, list.stderr);
    const entries = list.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    const files = entries.filter((entry) => entry.startsWith('extension/') && !entry.endsWith('/'));
    const shipped = files.map((entry) => entry.replace(/^extension\//, '')).sort();
    note(`shipped: ${shipped.join(', ')}`);

    for (const required of ['package.json', 'media/scene.js', 'media/ui.js', 'media/webview.css',
        'src/extension.js', 'src/backend.js', 'src/process.js', 'src/preview.js', 'src/layout.js', 'src/request.js', 'src/webview.js']) {
        assert.ok(shipped.includes(required), `${required} is not in the VSIX`);
    }
    assert.ok(!shipped.some((file) => file.startsWith('test/')), 'the VSIX ships test/');
    assert.ok(!shipped.some((file) => file.endsWith('.vsix') || file.endsWith('.log') || file.endsWith('.tmp')), 'the VSIX ships a stray artifact');

    // Byte fidelity: what the editor loads is what frontend/ contains. vsce
    // lowercases some names (README.md ships as readme.md), so a file is
    // resolved case-insensitively before it is compared, and a genuinely
    // unexpected entry still fails.
    if (shipped.includes('readme.md')) assert.ok(fs.existsSync(path.join(FRONTEND, 'README.md')), 'README.md is missing from frontend/');
    for (const file of shipped) {
        const original = resolveOriginal(file);
        assert.ok(original, `the VSIX ships ${file}, which frontend/ does not have`);
        const extracted = spawnSync('unzip', ['-p', vsix, `extension/${file}`], { maxBuffer: 16 * 1024 * 1024 });
        assert.equal(extracted.status, 0, extracted.stderr?.toString());
        const digest = crypto.createHash('sha256').update(extracted.stdout).digest('hex');
        assert.equal(digest, sha256(original), `${file} in the VSIX differs from frontend/${file}`);
    }
    note(`all ${shipped.length} shipped files are byte-identical to frontend/`);
    return shipped;
}

// ---- 2. backend -----------------------------------------------------------

// The harness's own backend. It exists only to produce the expected graph from
// the same RTL, and it is deliberately given its own file list and database so
// the run never has two processes writing one SQLite file (no WAL here, only
// busy_timeout, so a shared file would serialize the saves).
async function startBackend(project, { filelist = 'project.f', database = 'project.db' } = {}) {
    const child = spawn(BACKEND, ['-f', filelist, database, '--port', '0'], {
        cwd: project,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const line = await Promise.race([
        once(child.stdout, 'data').then(([data]) => String(data)),
        once(child, 'exit').then(([code]) => Promise.reject(new Error(`backend quit with ${code}:\n${stderr}`))),
    ]);
    const match = /127\.0\.0\.1:(\d+)/.exec(line);
    assert.ok(match, `no port in backend startup line: ${JSON.stringify(line)}`);
    return { child, base: `http://${match[0]}` };
}

async function api(base, target) {
    const response = await fetch(base + target, { signal: AbortSignal.timeout(5000) });
    const text = await response.text();
    return { status: response.status, body: text.trim() === '' ? null : JSON.parse(text) };
}

// node:sqlite reads the file the extension's backend owns without going through
// the extension's port, which is the whole point: the page cannot report it,
// and a second connection would be another writer. Read-only, because a check
// must not be able to change what it checks.
let sqlite = null;
try { sqlite = require('node:sqlite'); } catch { /* the run reads a database */ }

function readDatabase(file, statement, parameters = []) {
    assert.ok(sqlite, 'this acceptance needs node:sqlite, which this Node.js does not have');
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        return db.prepare(statement).all(...parameters).map((row) => ({ ...row }));
    } finally {
        db.close();
    }
}

// Every live process whose command line names one of these paths. That is how a
// backend the extension started is found without knowing its port or its pid.
// The harness's own node process is skipped: its arguments can name the same
// paths without it being a backend.
function processesMentioning(...markers) {
    const ps = spawnSync('ps', ['-eww', '-o', 'pid=,args='], { encoding: 'utf8' });
    assert.equal(ps.status, 0, ps.stderr);
    const found = [];
    for (const line of ps.stdout.split('\n')) {
        const text = line.trim();
        if (!text) continue;
        const [pid, ...rest] = text.split(/\s+/);
        if (Number(pid) === process.pid) continue;
        const args = rest.join(' ');
        if (markers.some((marker) => args.includes(marker))) found.push({ pid: Number(pid), args });
    }
    return found;
}

// Actual backend processes, not every shell whose command line quotes one: the
// executable has to be argv[0], which is also what the hosted assertion checks.
function backendProcesses() {
    return processesMentioning(BACKEND).filter((process_) => process_.args.split(/\s+/)[0] === BACKEND);
}

// The layout document the extension's own backend stored for the module
// variant, read from its database file. The row is keyed by (name, canonical
// parameters text), which is the backend's own rule, not the preview's.
function readLayoutDocument(database) {
    const rows = readDatabase(database,
        'SELECT layout_json FROM module_layouts WHERE module_name = ?1 AND parameters = ?2', [MODULE, '{}']);
    if (!rows.length) return null;
    const value = JSON.parse(rows[0].layout_json);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// Where a process runs, so a hosted backend can be proved to have been started
// in the file list's directory (relative v-list entries resolve from there).
function workingDirectory(pid) {
    try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return null; }
}

// ---- 3. editor ------------------------------------------------------------

async function withEditor({ args, prepare, test, scratchRoots }) {
    const scratch = tempDir('v');
    scratchRoots.push(scratch);
    const display = spawn('./Xvfb-local', ['-screen', '0', '1600x1000x24', '-nolisten', 'tcp', '-displayfd', '1'], {
        cwd: DISPLAY_ROOT,
        env: { ...process.env, LD_LIBRARY_PATH: path.join(DISPLAY_ROOT, 'extracted/usr/lib/x86_64-linux-gnu') },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let editor;
    try {
        const number = await Promise.race([
            once(display.stdout, 'data').then(([chunk]) => String(chunk).trim()),
            once(display, 'exit').then(([code]) => Promise.reject(new Error(`Xvfb quit ${code}`))),
        ]);
        assert.match(number, /^\d+$/, `unexpected display number ${JSON.stringify(number)}`);
        const portable = path.join(scratch, 'portable');
        fs.mkdirSync(portable);
        const env = { ...process.env, DISPLAY: `:${number}`, VSCODE_PORTABLE: portable };
        delete env.WAYLAND_DISPLAY;
        delete env.VSCODE_IPC_HOOK_CLI;
        delete env.ELECTRON_RUN_AS_NODE;
        await prepare({ portable, env });
        editor = await _electron.launch({
            executablePath: CODE,
            args: ['--no-sandbox', '--disable-gpu', '--ozone-platform=x11', '--skip-welcome', '--skip-release-notes',
                '--disable-workspace-trust', '--disable-updates', '--disable-telemetry', '--disable-crash-reporter',
                '--user-data-dir', scratch, ...args],
            env,
            timeout: 45000,
        });
        const window = await editor.firstWindow();
        const errors = [];
        const consoleErrors = [];
        window.on('pageerror', (error) => errors.push(error.message));
        await window.locator('.monaco-workbench').waitFor();
        await test(window, { scratch, portable, editor });
        return { errors, consoleErrors };
    } finally {
        if (editor) {
            const child = editor.process();
            await Promise.race([editor.close(), sleep(10000)]).catch(() => {});
            if (child && child.exitCode === null) child.kill('SIGKILL');
        }
        display.kill('SIGKILL');
        await once(display, 'exit').catch(() => {});
    }
}

function sweep(scratchRoots) {
    const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    if (ps.status !== 0) return [];
    const killed = [];
    for (const line of ps.stdout.split('\n')) {
        if (!scratchRoots.some((root) => root && line.includes(root))) continue;
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (!pid || pid === process.pid) continue;
        try { process.kill(pid, 'SIGKILL'); killed.push(pid); } catch { /* already gone */ }
    }
    return killed;
}

// ---- 4. webview helpers ---------------------------------------------------

// Every open webview, as a frameLocator on its #active-frame. A panel opened
// later is a later iframe, but the tests always find a panel by content.
async function webviews(window) {
    const count = await window.locator('iframe.webview').count();
    const frames = [];
    for (let index = 0; index < count; ++index) {
        const outer = await window.locator('iframe.webview').nth(index).contentFrame();
        if (outer) frames.push(outer.frameLocator('#active-frame'));
    }
    return frames;
}

async function findWebview(window, predicate, label, options = {}) {
    return until(label, async () => {
        for (const frame of await webviews(window)) {
            try {
                if (await predicate(frame)) return frame;
            } catch { /* the page may still be loading */ }
        }
        return null;
    }, options);
}

const textOf = (frame, selector) => frame.locator(selector).innerText().catch(() => null);
const contentOf = (frame, selector) => frame.locator(selector).textContent().catch(() => null);

// A point on a drawn wire where the wire path itself is the topmost element,
// as an offset from the path's bounding box: a real mouse double-click there
// targets the net rather than the canvas or a symbol.
async function wirePoint(frame, net) {
    const line = frame.locator(`[data-net="${net}"] .wire-line`);
    // The drawing can be wider than the canvas column; a real user scrolls to
    // bring the net into view before double-clicking it.
    await line.scrollIntoViewIfNeeded();
    const point = await line.evaluate((node) => {
        const total = node.getTotalLength();
        const rect = node.getBoundingClientRect();
        for (let step = 1; step < 20; step += 1) {
            const local = node.getPointAtLength((total * step) / 20);
            const ctm = node.getScreenCTM();
            if (!ctm) continue;
            const x = ctm.a * local.x + ctm.c * local.y + ctm.e;
            const y = ctm.b * local.x + ctm.d * local.y + ctm.f;
            if (document.elementFromPoint(x, y) === node) return { x: x - rect.left, y: y - rect.top };
        }
        return null;
    });
    assert.ok(point, `net ${net} has a visible point on its wire for a real double-click`);
    return point;
}

// Collects everything needed to explain a failure. Called only on the way out.
async function diagnose(context, error) {
    const window = context.window;
    const report = { error: error && error.message, frames: [], webviews: [], pageErrors: context.errors, consoleErrors: context.consoleErrors };
    try {
        assert.ok(window, 'the editor window was never opened');
        report.frames = window.frames().map((frame) => frame.url());
        for (const frame of await webviews(window)) {
            report.webviews.push({
                title: await textOf(frame, '#title'),
                state: await frame.locator('body').getAttribute('data-state').catch(() => null),
                status: await textOf(frame, '#status'),
                errorMessage: await textOf(frame, '#error-message'),
                errorHidden: await frame.locator('#error').isHidden().catch(() => null),
                keys: await frame.locator('[data-key]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-key'))).catch(() => []),
                body: await frame.locator('body').innerHTML().then((html) => html.slice(0, 4000)).catch(() => ''),
            });
        }
        report.extensionHostLog = extensionHostLog(context.scratch);
        if (context.hosted) report.hosted = hostedReport(context.hosted, context.hosted.children);
    } catch (failure) {
        report.diagnosisFailed = String(failure && failure.message);
    }
    return report;
}

// What the hosted backend left behind: the configured database, its process,
// and the layouts it accepted. A hosted failure is usually visible here first.
function hostedReport(hosted, children = []) {
    const report = { executable: BACKEND, filelist: hosted.filelist, database: hosted.database };
    report.databaseExists = fs.existsSync(hosted.database);
    if (report.databaseExists) {
        try {
            report.layouts = readDatabase(hosted.database, 'SELECT module_name, parameters, layout_json FROM module_layouts');
        } catch (error) {
            report.layoutsError = error.message;
        }
    }
    report.processes = backendProcesses();
    if (children.length) report.started = children;
    return report;
}

// The extension host log is where an extension bug that never reaches the
// page (a thrown command handler) shows up.
function extensionHostLog(scratch) {
    const logs = path.join(scratch, 'portable/user-data/logs');
    if (!fs.existsSync(logs)) return null;
    const files = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name === 'exthost.log') files.push(full);
        }
    };
    walk(logs);
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (!files.length) return null;
    return { file: files[0], tail: fs.readFileSync(files[0], 'utf8').split('\n').slice(-60).join('\n') };
}

// ---- 5. wire geometry -----------------------------------------------------

// How many arrowheads a net must end in, counted from the backend graph alone.
// A consumer is an instance port the net reaches, or a block whose access on
// that net is a read, or a control pin of a block's own clock/reset domain (the
// backend keeps those out of the accesses on purpose, so they are recovered
// from the domain). A module output row is a sink too; a net's driver end never
// is. Counting independently of the page is what makes the assertion able to
// fail.
function expectedArrows(graph, net) {
    let count = (net.endpoints ?? []).filter((endpoint) => endpoint.role !== 'driver').length;
    for (const block of graph.blocks ?? []) {
        for (const access of block.accesses ?? []) if (access.net === net.name && access.role === 'read') count += 1;
        const domain = (graph.domains ?? []).find((candidate) => candidate.id === block.domain_id);
        for (const control of [domain?.clock, domain?.reset]) if (control && control === net.name) count += 1;
    }
    for (const port of graph.ports ?? []) if (port.direction === 'output' && port.name === net.name) count += 1;
    return count;
}

// The page draws one path per net plus one arrow per consumer. Parsing them
// back is the only way to prove the drawing is orthogonal and that every
// arrowhead sits on a horizontal approach to the consumer.
function parseWires(wires) {
    const number = /(-?\d+(?:\.\d+)?)/;
    const segments = [];
    for (const wire of wires) {
        let current = null;
        for (const token of wire.d.matchAll(/([ML])(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g)) {
            const point = { x: Number(token[2]), y: Number(token[3]) };
            if (token[1] === 'L') segments.push({ net: wire.net, from: current, to: point });
            current = point;
        }
    }
    return { segments, arrows: wires.flatMap((wire) => wire.arrows.map((d) => {
        const match = /^M(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/.exec(d);
        assert.ok(match, `an arrow is not an absolute move: ${d}`);
        return { net: wire.net, x: Number(match[1]), y: Number(match[2]) };
    })) };
}

// ---- 6. the run -----------------------------------------------------------

async function main() {
    if (MISSING_ASSETS.length) {
        throw new Error(`desktop test assets are missing:\n  ${MISSING_ASSETS.join('\n  ')}\n` +
            "run 'node test/desktop/setup.cjs' first, or pass --assets <dir>");
    }
    assert.ok(fs.existsSync(FRONTEND), `no frontend/ at ${FRONTEND}`);
    assert.ok(fs.existsSync(BACKEND), `no backend at ${BACKEND}; pass --backend <binary>`);
    fs.rmSync(SCREENS, { recursive: true, force: true });
    fs.mkdirSync(SCREENS, { recursive: true });

    const scratchRoots = [];
    const project = tempDir(`rtl-${LABEL}`);
    scratchRoots.push(project);
    fs.writeFileSync(path.join(project, 'demo.sv'), RTL);
    fs.writeFileSync(path.join(project, 'not_a_real_module.sv'), 'module other(input logic a);\nendmodule\n');
    const fileList = 'demo.sv\nnot_a_real_module.sv\n';
    fs.writeFileSync(path.join(project, 'project.f'), fileList);
    fs.writeFileSync(path.join(project, 'ref.f'), fileList);
    const rtl = path.join(project, 'demo.sv');

    // The extension's own process. Its port, its pid and its database are only
    // known to the extension, so everything about it is proved from the file
    // list and database paths it was configured with: those are in its command
    // line, in its database file, and in nothing the page can fake.
    const hosted = { filelist: path.join(project, 'project.f'), database: path.join(project, 'hosted.db') };
    // The harness's backend only supplies the expected graph from the same RTL,
    // on its own file list and database so no two backends ever share one
    // SQLite file.
    const reference = { filelist: 'ref.f', database: 'ref.db' };

    let backend;
    let context = { scratch: null, errors: [], consoleErrors: [], hosted };
    let failure = null;
    try {
        step(`package frontend/ (${LABEL})`);
        const { vsix, staging } = GIVEN_VSIX
            ? { vsix: path.resolve(GIVEN_VSIX), staging: null }
            : packageExtension(LABEL);
        if (staging) scratchRoots.push(staging);
        note(vsix);
        verifyPackage(vsix);

        step('start the reference backend (expected values only)');
        backend = await startBackend(project, reference);
        note(`${backend.base} on ${path.join(project, reference.database)}`);

        // A leftover from an earlier run would make "the extension created it"
        // and "the extension stopped it" pass for the wrong reason.
        assert.ok(!fs.existsSync(hosted.database), `a stale ${hosted.database} exists before the run`);
        assert.deepEqual(processesMentioning(hosted.database), [], 'a backend for this run is already running');

        const graphStatus = await api(backend.base, `/api/modules/${MODULE}`);
        const graph = graphStatus.body;
        assert.equal(graphStatus.status, 200, 'the module graph is not available');
        assert.equal(graph.name, MODULE);
        assert.deepEqual(graph.instances.map((instance) => instance.name), ['g[0].u']);
        assert.deepEqual(graph.domains.map((domain) => domain.reset_kind).sort(), ['async', 'sync']);
        assert.equal((await api(backend.base, `/api/modules/${MODULE}/layout`)).body, null, 'the layout document should start empty');
        for (const instance of ['g[0].u', 'g%5B0%5D.u']) {
            const { status, body } = await api(backend.base, `/api/modules/${MODULE}/instances/${instance}/source`);
            assert.equal(status, 200, `instance source ${instance}`);
            assert.equal(body.start_line, 6, `instance source line for ${instance}`);
        }
        const netSource = await api(backend.base, `/api/modules/${MODULE}/nets/${DOUBLE_CLICK_NET}/source`);
        assert.equal(netSource.status, 200, `net source ${DOUBLE_CLICK_NET}`);
        assert.ok(Number.isInteger(netSource.body?.start_line), `net ${DOUBLE_CLICK_NET} source line: ${JSON.stringify(netSource.body)}`);
        const netSourceLine = netSource.body.start_line;
        note(`graph: ${graph.ports.length} ports, ${graph.instances.length} instance, ${graph.blocks.length} blocks, ${graph.domains.length} domains`);

        step('launch an isolated VS Code with the packaged extension');
        const result = await withEditor({
            scratchRoots,
            args: ['--new-window', rtl],
            prepare({ portable, env }) {
                const folder = path.join(portable, 'user-data/User');
                fs.mkdirSync(folder, { recursive: true });
                // The extension starts its own backend from these three settings.
                // The harness's backend serves only the expected values; a
                // regression that used another address would have no server to
                // reach and the preview would never become ready.
                const target = {
                    'liveSchematic.backendExecutable': BACKEND,
                    'liveSchematic.filelist': hosted.filelist,
                    'liveSchematic.database': hosted.database,
                };
                fs.writeFileSync(path.join(folder, 'settings.json'), JSON.stringify({
                    ...target,
                    'liveSchematic.requestTimeoutMs': 8000,
                    'workbench.enableExperiments': false,
                    'workbench.startupEditor': 'none',
                    'workbench.secondarySideBar.defaultVisibility': 'hidden',
                    'workbench.tips.enabled': false,
                    'chat.commandCenter.enabled': false,
                    'chat.editor.wordWrap': 'off',
                    'workbench.colorTheme': 'Default Dark Modern',
                    'window.customTitleBarVisibility': 'never',
                    'window.restoreWindows': 'none',
                    'extensions.autoUpdate': false,
                    'extensions.autoCheckUpdates': false,
                    'extensions.ignoreRecommendations': true,
                    'update.mode': 'none',
                    'telemetry.telemetryLevel': 'off',
                }));
                const install = spawnSync(CLI, ['--install-extension', vsix], {
                    env: { ...env, DONT_PROMPT_WSL_INSTALL: '1' }, encoding: 'utf8',
                });
                assert.equal(install.status, 0, install.stderr || install.stdout);
                assert.match(install.stdout, /successfully installed/i, install.stdout);
                note(install.stdout.trim());
            },
            // The whole scenario runs under one try: a failure must be
            // diagnosed while the editor is still open, because a closed
            // Playwright window cannot describe what it was showing.
            async test(window, editorContext) {
              try {
                context = { ...editorContext, window, errors: [], consoleErrors: [], hosted: { ...hosted, children: [] } };
                // The listeners are attached by withEditor before the test; keep
                // the same arrays so diagnose() sees everything.
                // Only the preview page counts: a VS Code shell or bundled
                // Copilot error is noise this node cannot fix, and matching on
                // the text would also match this checkout's own path.
                const errors = [];
                const consoleErrors = [];
                window.on('pageerror', (error) => errors.push(`${error.message} (${error.stack?.split('\n')[1]?.trim() ?? 'no stack'})`));
                window.on('console', (message) => {
                    if (message.type() !== 'error') return;
                    const where = message.location()?.url ?? '';
                    if (!where.startsWith('vscode-webview://')) return;
                    consoleErrors.push(`${message.text()} (${where})`);
                });
                context.errors = errors;
                context.consoleErrors = consoleErrors;

                const command = async (name, value) => {
                    await window.keyboard.press('F1');
                    const input = window.locator('.quick-input-widget input');
                    await input.waitFor({ timeout: 15000 });
                    await window.keyboard.type(name);
                    await window.getByText(name, { exact: true }).last().waitFor({ timeout: 15000 });
                    await window.keyboard.press('Enter');
                    await input.waitFor({ timeout: 15000 });
                    if (value !== undefined) await input.fill(value);
                    await input.press('Enter');
                };

                step('open the preview from the command palette');
                // The Xvfb screen is 1600x1000 and the window opens at
                // 1200x800; maximize so both panels show more of the drawing.
                await editorContext.editor.evaluate(async ({ BrowserWindow }) => {
                    const window = BrowserWindow.getAllWindows()[0];
                    if (window) { window.maximize(); await new Promise((resolve) => setTimeout(resolve, 500)); }
                }).catch(() => {});
                await window.locator('.monaco-editor').first().waitFor({ timeout: 30000 });
                await command('Live Schematic: Open Module Preview', MODULE);
                await window.getByText(`Live Schematic: ${MODULE}`, { exact: true }).first().waitFor({ timeout: 30000 });
                const app = await findWebview(window, async (frame) => (await textOf(frame, '#title')) === MODULE, 'the demo preview to render');
                await app.locator('[data-key="instance:g[0].u"]').waitFor({ timeout: 30000 });
                await until('the page to reach the ready state', async () => (await app.locator('body').getAttribute('data-state')) === 'ready');
                assert.equal(await contentOf(app, '#status'), '', 'a finished render leaves the status line empty');
                note('the ready page has an empty status line');
                for (const id of ['group-selection', 'rename-block', 'remove-members']) {
                    const button = app.locator(`#${id}`);
                    assert.equal(await button.count(), 1, `#${id} is in the header`);
                    assert.equal(await button.isDisabled(), true, `#${id} starts disabled with no selection`);
                }

                // The page being ready only proves something served it. These
                // prove it was the process the extension started, from the
                // settings it was given, in the directory relative v-list
                // entries resolve against.
                step('the extension started its own backend from the configured settings');
                // The process itself is found by the database path it was
                // configured with, so a run that started a backend for some other
                // path, or none at all, is reported with what was actually running.
                let started = [];
                const appeared = await until('the hosted backend to appear', () => {
                    started = processesMentioning(hosted.database);
                    return started.length ? started : null;
                }, { timeout: 8000, interval: 200 }).then(() => null, (error) => error);
                if (appeared) {
                    assert.fail(`the preview is ready but no backend was started with ${hosted.database}; running backends: ${JSON.stringify(backendProcesses())}`);
                }
                assert.equal(started.length, 1, `expected one hosted backend, found ${JSON.stringify(started)}`);
                const commandLine = started[0].args;
                // The executable first, then exactly the arguments the user
                // documented: the file list, the database, and an ephemeral port
                // the harness never chose.
                const parts = commandLine.split(/\s+/);
                assert.equal(parts[0], BACKEND, `the backend runs from ${parts[0]}, not the configured executable`);
                assert.deepEqual(parts.slice(1, 5), ['-f', hosted.filelist, hosted.database, '--port'], `unexpected hosted command line: ${commandLine}`);
                assert.equal(parts[5], '0', `the hosted backend was not given an ephemeral port: ${commandLine}`);
                const cwd = workingDirectory(started[0].pid);
                assert.equal(fs.realpathSync(cwd), fs.realpathSync(project), `the hosted backend runs in ${cwd}, not the file list's directory`);
                const logging = started[0].args.match(/--port\s+0/) ? 'ephemeral' : 'fixed';
                note(`pid ${started[0].pid}, ${logging} port, cwd ${cwd}`);
                assert.ok(fs.existsSync(hosted.database), `the hosted backend did not create ${hosted.database}`);
                // The database is the extension's, and the extension ran the
                // analysis: the same variant rows the reference backend has,
                // without the harness ever connecting to it.
                const declared = readDatabase(hosted.database, 'SELECT name, is_default FROM modules ORDER BY name');
                assert.deepEqual(declared, readDatabase(path.join(project, reference.database), 'SELECT name, is_default FROM modules ORDER BY name'),
                    'the hosted backend analysed different modules than the same file list does');
                assert.deepEqual(readDatabase(hosted.database, 'SELECT COUNT(*) AS rows FROM module_layouts'), [{ rows: 0 }], 'the hosted database already holds a layout');
                note(`modules in ${path.basename(hosted.database)}: ${declared.map((row) => row.name).join(', ')}`);
                context.hosted.children = started;

                step('grid, ports, wires and arrows');
                assert.equal(await app.locator('pattern#grid-minor').count(), 1, 'one minor grid pattern');
                assert.equal(await app.locator('pattern#grid-major').count(), 1, 'one major grid pattern');
                assert.equal(await app.locator('#diagram rect.canvas').count(), 1, 'the canvas is filled with the grid');
                assert.equal(await app.locator('#diagram .port-dot').count() > 0, true, 'symbols draw port dots');
                assert.equal(await app.locator('#diagram path.arrow').count() > 0, true, 'wires end in an arrow');
                assert.equal(await app.locator('#diagram path.wire-line[stroke-width="3"]').count() > 0, true, 'the 4-bit net is drawn as a bus');

                const rows = await app.locator('#diagram .symbols g.row').evaluateAll((nodes) => nodes.map((node) => ({
                    key: node.getAttribute('data-key'),
                    classes: node.getAttribute('class'),
                    text: node.textContent,
                })));
                assert.equal(rows.length, graph.ports.length, 'one row per module port');
                for (const port of graph.ports) {
                    const row = rows.find((candidate) => candidate.key === `port:${port.name}`);
                    assert.ok(row, `no row for port ${port.name}`);
                    assert.match(row.classes, new RegExp(`dir-${port.direction}`), `port ${port.name} is drawn as ${port.direction}`);
                }
                note(rows.map((row) => `${row.key} ${row.classes.includes('dir-input') ? 'in' : 'out'}`).join(', '));

                const wires = await app.locator('#diagram .wires > g').evaluateAll((nodes) => nodes.map((node) => ({
                    net: node.getAttribute('data-net'),
                    d: node.querySelector('path.wire-line')?.getAttribute('d') ?? '',
                    arrows: [...node.querySelectorAll('path.arrow')].map((arrow) => arrow.getAttribute('d')),
                })));
                const { segments, arrows } = parseWires(wires);
                assert.ok(segments.length > 0, 'wires have segments');
                for (const segment of segments) {
                    assert.ok(segment.from, `net ${segment.net} has a segment without a start`);
                    assert.ok(segment.from.x === segment.to.x || segment.from.y === segment.to.y,
                        `net ${segment.net} has a diagonal segment ${JSON.stringify([segment.from, segment.to])}`);
                }
                for (const arrow of arrows) {
                    const approach = segments.find((segment) => segment.to.x === arrow.x && segment.to.y === arrow.y);
                    assert.ok(approach, `arrow of ${arrow.net} at ${arrow.x},${arrow.y} is not on the wire`);
                    assert.equal(approach.from.y, approach.to.y, `arrow of ${arrow.net} does not approach the consumer horizontally`);
                }
                // Every consumer the backend reports for a net has exactly one
                // arrow, and no arrow is drawn for a net with no consumer.
                for (const net of graph.nets) {
                    const drawn = arrows.filter((arrow) => arrow.net === net.name).length;
                    assert.equal(drawn, expectedArrows(graph, net), `net ${net.name} has ${drawn} arrows, expected ${expectedArrows(graph, net)}`);
                }
                assert.equal(new Set(arrows.map((arrow) => `${arrow.net}@${arrow.x},${arrow.y}`)).size, arrows.length, 'two arrows land on one point');
                note(`${segments.length} orthogonal segments, ${arrows.length} arrows at consumers`);

                // An SVG group has no innerText; its text content is what the
                // page wrote into the title and pin labels.
                const instance = app.locator('[data-key="instance:g[0].u"]');
                const instanceText = await instance.evaluate((node) => node.textContent.replace(/\s+/g, ' ').trim());
                assert.match(instanceText, /child/, 'the instance shows its target module');
                assert.match(instanceText, /g\[0\]\.u/, 'the instance shows its name');
                assert.equal((await instance.locator('.sub').textContent()).trim(), 'g[0].u',
                    'the instance keeps its name as the subtitle');
                assert.equal(await app.locator('#diagram .symbols g.symbol.kind-block .sub').count(), 0,
                    'function blocks show no line subtitle');
                // The pins an instance box draws are the target variant's own
                // ports: child #(.W(4)) has exactly d in and q out.
                const pinLabels = await instance.locator('.pin-label, .pin-control').evaluateAll(
                    (nodes) => nodes.map((node) => node.textContent.trim()));
                assert.deepEqual(pinLabels, ['d', 'q'], `the instance pins are ${JSON.stringify(pinLabels)}`);
                assert.equal(await instance.locator('.port-dot').count(), 2, 'one port dot per pin');
                assert.equal(await instance.locator('.flag').count(), 0, 'the target graph resolved, so no unresolved flag');
                assert.equal(await app.locator('#diagram .symbols .flag').count(), 0, 'no flag caption is drawn');
                note(`instance pins ${pinLabels.join(', ')}`);

                step('clock domains: one synchronous, one asynchronous reset');
                assert.equal(await app.locator('#legend').count(), 0, 'the page carries no legend element');
                assert.equal(await app.locator('#layout-state').isHidden(), true, 'a normal layout shows no badge');
                const blocks = await app.locator('#diagram .symbols g.symbol.kind-block').count();
                assert.equal(blocks, graph.blocks.length, 'one symbol per function block');
                const bars = await app.locator('#diagram .symbols g.symbol.kind-block .domain-bar').evaluateAll(
                    (nodes) => nodes.map((node) => getComputedStyle(node).fill));
                assert.equal(new Set(bars).size, bars.length, `the two reset domains share a colour: ${bars.join(', ')}`);
                const badges = await app.locator('#diagram .badge').evaluateAll((nodes) => nodes.map((node) => node.textContent));
                assert.ok(badges.some((badge) => /EN/.test(badge) && /en/.test(badge)), `no enable badge: ${badges.join(', ')}`);
                note(`${bars.join(' / ')} · ${badges.join(', ')}`);

                // Legibility: a label wider than the box it belongs to runs into
                // the next column, which is what a diagram editor must not do.
                // Measured with getBBox on every text node of every symbol and
                // every port row, and reported per node when it does not fit.
                const boxes = await app.locator('#diagram .symbols').evaluate((symbols) => {
                    const out = [];
                    for (const symbol of symbols.querySelectorAll('g.symbol')) {
                        const body = symbol.querySelector('rect.body');
                        const width = Number(body?.getAttribute('width') ?? 0);
                        const height = Number(body?.getAttribute('height') ?? 0);
                        const text = [...symbol.querySelectorAll('text')].map((node) => {
                            const box = node.getBBox();
                            return { text: node.textContent, left: Math.round(box.x), right: Math.round(box.x + box.width), bottom: Math.round(box.y + box.height) };
                        });
                        const badge = symbol.querySelector('g.badge rect');
                        out.push({
                            key: symbol.getAttribute('data-key'),
                            kind: symbol.getAttribute('data-kind'),
                            width,
                            height,
                            text,
                            badge: badge ? { y: Math.round(Number(badge.getAttribute('y') ?? 0)), height: Number(badge.getAttribute('height') ?? 0) } : null,
                            title: symbol.querySelector('title')?.textContent ?? null,
                        });
                    }
                    return out;
                });
                const clipped = [];
                for (const symbol of boxes) {
                    for (const run of symbol.text) {
                        if (run.right > symbol.width + 1) clipped.push(`${symbol.key}: "${run.text}" ends at ${run.right} of ${symbol.width}`);
                        if (run.left < -1) clipped.push(`${symbol.key}: "${run.text}" starts at ${run.left}`);
                        if (run.bottom > symbol.height + 1) clipped.push(`${symbol.key}: "${run.text}" baseline below the box`);
                    }
                    if (symbol.badge && symbol.badge.y + symbol.badge.height > symbol.height + 1) {
                        clipped.push(`${symbol.key}: badge ends at ${symbol.badge.y + symbol.badge.height} of ${symbol.height}`);
                    }
                }
                const rowsOverflow = await app.locator('#diagram .symbols g.row').evaluateAll((rows) => rows.map((row) => {
                    const width = Number(row.querySelector('rect.body')?.getAttribute('width') ?? 0);
                    return [...row.querySelectorAll('text')].map((node) => {
                        const box = node.getBBox();
                        return { key: row.getAttribute('data-key'), text: node.textContent, left: Math.round(box.x), right: Math.round(box.x + box.width), width };
                    });
                }).flat());
                for (const run of rowsOverflow) {
                    if (run.right > run.width + 1) clipped.push(`${run.key}: "${run.text}" ends at ${run.right} of ${run.width}`);
                }
                assert.deepEqual(clipped, [], `labels run outside their box:\n      ${clipped.join('\n      ')}`);
                const subtitle = boxes.find((symbol) => symbol.kind === 'block');
                assert.ok(subtitle, 'a block symbol is drawn');
                assert.match(subtitle.title ?? '', /reset/, 'the full domain label survives in the tooltip');
                note(`all ${boxes.length} symbols and ${rowsOverflow.length} row labels fit; block tooltip: ${JSON.stringify(subtitle.title)}`);
                note(boxes.map((symbol) => `${symbol.key}=${symbol.width}x${symbol.height}`).join(' '));

                await app.locator('body').screenshot({ path: path.join(SCREENS, '00-preview.png') });

                step('drag a symbol and write the layout back');
                const before = await instance.getAttribute('transform');
                const body = await instance.locator('rect.body').boundingBox();
                assert.ok(body, 'the instance has a body rect');
                // The page tracks a drag with pointer events on the window and
                // commits on pointerup, so the release must stay inside the
                // webview iframe; a release past its edge never reaches the
                // page and the drag is silently dropped.
                const panel = await window.locator('iframe.webview').first().boundingBox();
                assert.ok(panel, 'the webview iframe has a box');
                const start = { x: body.x + 40, y: body.y + 20 };
                const target = { x: body.x + 40 + 90, y: body.y + 20 + 80 };
                assert.ok(target.x < panel.x + panel.width && target.y < panel.y + panel.height,
                    `the drag would leave the panel: ${JSON.stringify(target)} vs ${JSON.stringify(panel)}`);
                await window.mouse.move(start.x, start.y);
                await window.mouse.down();
                await window.mouse.move(target.x, target.y, { steps: 12 });
                await window.mouse.up();
                await until('the save confirmation', async () => ((await textOf(app, '#status')) ?? '').trim() === 'Layout saved.');
                const saved = ((await textOf(app, '#status')) ?? '').trim();
                assert.equal(await app.locator('#inspector').isHidden(), true, 'dragging must not open the inspector');
                assert.equal(await app.locator('#main').getAttribute('data-inspector'), 'closed');
                assert.equal(await app.locator('body').evaluate(() => window.getSelection().toString()), '',
                    'dragging must not leave text selected');
                const after = await instance.getAttribute('transform');
                assert.notEqual(after, before, 'the drag did not move the symbol');
                const [, x, y] = /translate\((-?[\d.]+) (-?[\d.]+)\)/.exec(after);
                assert.equal(saved, 'Layout saved.', 'the host announces that the layout document was saved');
                const stored = readLayoutDocument(hosted.database);
                if (!stored) {
                    // Say what the extension's own database does hold: a save that
                    // went to another variant, or to the reference backend, is the
                    // usual reason nothing is here.
                    const rows = readDatabase(hosted.database, 'SELECT module_name, parameters FROM module_layouts');
                    assert.fail(`the extension's own backend stored no layout for ${MODULE}={}; ${path.basename(hosted.database)} holds ${JSON.stringify(rows)}, and the reference backend holds ${JSON.stringify((await api(backend.base, `/api/modules/${MODULE}/layout`)).body)}`);
                }
                assert.ok(stored && stored['liveSchematic.preview'], `no layout document was stored: ${JSON.stringify(stored)}`);
                assert.equal(stored['liveSchematic.preview'].version, 1);
                assert.deepEqual(stored['liveSchematic.preview'].nodes['instance:g[0].u'], { x: Number(x), y: Number(y) });
                // The reference backend ran the same RTL and served the same
                // module; only the extension's own database was allowed to
                // receive the save. A page that had quietly used another process
                // would land its layout here.
                assert.equal((await api(backend.base, `/api/modules/${MODULE}/layout`)).body, null,
                    'the drag was saved through the reference backend, not the one the extension started');
                note(`layout read back from ${path.basename(hosted.database)}`);
                note(`transform ${before} -> ${after}, layout stored ${JSON.stringify(stored['liveSchematic.preview'].nodes['instance:g[0].u'])}`);
                await window.screenshot({ path: path.join(SCREENS, '01-dragged.png') });
                await app.locator('body').screenshot({ path: path.join(SCREENS, '01-dragged-page.png') });

                step('Refresh restores the stored layout');
                await app.getByRole('button', { name: 'Refresh' }).click();
                await until('the page to reload from the backend', async () => {
                    const state = await app.locator('body').getAttribute('data-state');
                    const status = await contentOf(app, '#status');
                    const transform = await instance.getAttribute('transform').catch(() => null);
                    return state === 'ready' && status === '' && transform === after;
                });
                await until('the stored position to come back', async () => (await instance.getAttribute('transform')) === after);
                assert.equal(await instance.getAttribute('transform'), after, 'Refresh lost the stored position');
                note('the symbol is back where it was saved');

                step('select an object, keep the canvas width, and go to the RTL source');
                const diagramBefore = await app.locator('#diagram').boundingBox();
                const canvasBefore = await app.locator('#canvas-wrap').boundingBox();
                assert.ok(diagramBefore && canvasBefore, 'the diagram and canvas have boxes before selection');
                await instance.locator('rect.body').click({ position: { x: 40, y: 20 } });
                await app.locator('#inspector').waitFor({ state: 'visible' });
                assert.match(await textOf(app, '#inspect-title'), /g\[0\]\.u/);
                assert.equal(await app.locator('#main').getAttribute('data-inspector'), 'open');
                // The inspector overlays the canvas; selecting must not squeeze
                // the drawing into a narrower column.
                const diagramAfter = await app.locator('#diagram').boundingBox();
                const canvasAfter = await app.locator('#canvas-wrap').boundingBox();
                assert.ok(diagramAfter && canvasAfter, 'the diagram and canvas have boxes after selection');
                assert.ok(Math.abs(diagramAfter.width - diagramBefore.width) <= 1,
                    `opening the inspector squeezed the diagram: ${diagramBefore.width} -> ${diagramAfter.width}`);
                assert.ok(Math.abs(canvasAfter.width - canvasBefore.width) <= 1,
                    `opening the inspector squeezed the canvas: ${canvasBefore.width} -> ${canvasAfter.width}`);
                // A single click only selects; it must not open the editor.
                await sleep(600);
                assert.equal(await window.getByText('Ln 6, Col 1', { exact: true }).count(), 0,
                    'a single click must not jump to the source');
                await app.getByRole('button', { name: 'Go to source' }).click();
                await window.getByText('demo.sv', { exact: true }).first().waitFor({ timeout: 30000 });
                await window.getByText('Ln 6, Col 1', { exact: true }).first().waitFor({ timeout: 30000 });
                note('the Go to source button opened demo.sv at line 6');
                await window.screenshot({ path: path.join(SCREENS, '02-source.png') });

                const parkEditor = async () => {
                    await window.locator('.monaco-editor').first().click({ position: { x: 300, y: 150 } });
                    await window.keyboard.press('Control+Home');
                    await window.getByText('Ln 1, Col 1', { exact: true }).first().waitFor({ timeout: 15000 });
                };
                const closeInspector = async () => {
                    await app.locator('#diagram').click({ position: { x: 4, y: 4 } });
                    await app.locator('#inspector').waitFor({ state: 'hidden' });
                };

                // A real mouse double-click on the instance opens demo.sv line 6.
                await parkEditor();
                await closeInspector();
                await instance.locator('rect.body').dblclick({ position: { x: 40, y: 20 } });
                await window.getByText('Ln 6, Col 1', { exact: true }).first().waitFor({ timeout: 30000 });
                note('double-clicking the instance opened demo.sv at line 6');

                // A real mouse double-click on a net opens its source too; a
                // single click first only selects the net.
                await parkEditor();
                await closeInspector();
                const wire = app.locator(`[data-net="${DOUBLE_CLICK_NET}"] .wire-line`);
                let wirePosition = await wirePoint(app, DOUBLE_CLICK_NET);
                await wire.click({ position: wirePosition });
                await app.locator('#inspector').waitFor({ state: 'visible' });
                assert.equal((await textOf(app, '#inspect-title'))?.trim(), `net ${DOUBLE_CLICK_NET}`);
                await sleep(600);
                assert.equal(await window.getByText(`Ln ${netSourceLine}, Col 1`, { exact: true }).count(), 0,
                    'a single click on a net must not jump to the source');
                wirePosition = await wirePoint(app, DOUBLE_CLICK_NET);
                await wire.dblclick({ position: wirePosition });
                await window.getByText('demo.sv', { exact: true }).first().waitFor({ timeout: 30000 });
                await window.getByText(`Ln ${netSourceLine}, Col 1`, { exact: true }).first().waitFor({ timeout: 30000 });
                note(`double-clicking net ${DOUBLE_CLICK_NET} opened demo.sv at line ${netSourceLine}`);
                await window.screenshot({ path: path.join(SCREENS, '02b-source-net.png') });

                step('a module the backend does not have shows a visible error');
                await command('Live Schematic: Open Module Preview', 'not_a_real_module');
                const errorFrame = await findWebview(window, async (frame) => {
                    if (await frame.locator('#error').isHidden()) return false;
                    return /not_a_real_module/.test((await textOf(frame, '#error-message')) ?? '');
                }, 'the error panel to become visible');
                const message = await textOf(errorFrame, '#error-message');
                assert.match(message, /not_a_real_module.*was not found/i, message);
                assert.equal(await errorFrame.locator('body').getAttribute('data-state'), 'error');
                assert.equal(await errorFrame.locator('#layout-state').isHidden(), true, 'an error hides the layout badge');
                assert.equal((await api(backend.base, '/api/modules/not_a_real_module')).status, 404);
                note(message);
                await window.screenshot({ path: path.join(SCREENS, '03-error.png') });

                step('the first preview is kept as its own tab and restores its layout');
                // Two previews opened beside the editor are two tabs of the same
                // group, so only the active one has a live webview: the demo tab
                // must still be there, and switching back must redraw it from
                // the stored document rather than from memory.
                const tabs = await window.locator('.tabs-container .tab').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
                note(`tabs: ${JSON.stringify(tabs)}`);
                const demoTab = window.locator('.tabs-container .tab').filter({ hasText: `Live Schematic: ${MODULE}` }).first();
                await demoTab.waitFor({ timeout: 15000 });
                await demoTab.click();
                const demoFrame = await findWebview(window, async (frame) => (await textOf(frame, '#title')) === MODULE, 'the demo preview to come back');
                const restored = await until('the stored instance position', async () => {
                    const value = await demoFrame.locator('[data-key="instance:g[0].u"]').getAttribute('transform').catch(() => null);
                    return value === after ? value : null;
                });
                assert.equal(restored, after, 'the demo preview came back at a different position');
                note(`the demo tab came back at ${restored}`);
                await window.screenshot({ path: path.join(SCREENS, '04-both-panels.png') });

                step('only the preview is left: a full-width view of the drawing');
                // Close every other tab so the diagram has the whole window.
                // Best effort: a tab whose close button does not respond must
                // not fail the run, the drawing was already verified above.
                const closeTab = async (pattern) => {
                    const tab = window.locator('.tabs-container .tab').filter({ hasText: pattern }).first();
                    if (!(await tab.count())) return false;
                    await tab.click();
                    await window.keyboard.press('Control+w');
                    await sleep(300);
                    return true;
                };
                await closeTab('not_a_real_module').catch(() => {});
                await closeTab('demo.sv').catch(() => {});
                await demoTab.click().catch(() => {});
                await sleep(600);
                const remaining = await window.locator('.tabs-container .tab').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
                note(`tabs left: ${JSON.stringify(remaining)}`);
                await window.screenshot({ path: path.join(SCREENS, '05-full-width.png') });
                await app.locator('body').screenshot({ path: path.join(SCREENS, '05-full-width-page.png') });

                step('group a member in a logic block, collapse and expand it, and restore it after Refresh');
                // The new header actions act on the current selection. With an
                // instance selected the Group button is enabled while Rename
                // (logic block only) and Remove (member of a block only) stay
                // disabled; the host asks for the block name in the quick input.
                const groupButton = app.locator('#group-selection');
                const renameButton = app.locator('#rename-block');
                const removeButton = app.locator('#remove-members');
                await instance.locator('rect.body').click({ position: { x: 40, y: 20 } });
                await app.locator('#inspector').waitFor({ state: 'visible' });
                assert.equal(await groupButton.isEnabled(), true, 'Group is enabled for a selected instance');
                assert.equal(await renameButton.isDisabled(), true, 'Rename needs a selected logic block');
                assert.equal(await removeButton.isDisabled(), true, 'Remove needs a member of a logic block');
                await groupButton.click();
                const nameInput = window.locator('.quick-input-widget input');
                await nameInput.waitFor({ state: 'visible', timeout: 15000 });
                await nameInput.fill('front');
                await nameInput.press('Enter');
                const logicBlock = app.locator('[data-kind="logicBlock"]');
                await until('the new logic block to render', async () => {
                    if ((await logicBlock.count()) !== 1) return null;
                    const classes = (await logicBlock.first().getAttribute('class')) ?? '';
                    return classes.includes('expanded') && /front/.test((await logicBlock.first().textContent()) ?? '');
                }, { timeout: 30000 });
                assert.equal(await logicBlock.count(), 1, 'the grouped selection draws one logic block frame');
                assert.equal(await app.locator('[data-key="instance:g[0].u"]').count(), 1, 'the member stays drawn inside the expanded frame');
                const frameBox = await logicBlock.first().boundingBox();
                const memberBox = await app.locator('[data-key="instance:g[0].u"] rect.body').boundingBox();
                assert.ok(frameBox && memberBox && frameBox.x <= memberBox.x && frameBox.y <= memberBox.y
                    && frameBox.x + frameBox.width >= memberBox.x + memberBox.width
                    && frameBox.y + frameBox.height >= memberBox.y + memberBox.height,
                    'the expanded frame encloses its member');
                assert.equal(await logicBlock.locator('[data-collapse]').count(), 1, 'the block has one collapse button');
                await logicBlock.locator('[data-collapse]').click();
                await until('the collapsed block to save', async () => ((await textOf(app, '#status')) ?? '').trim() === 'Layout saved.');
                await until('the block to render collapsed', async () => ((await logicBlock.first().getAttribute('class')) ?? '').includes('collapsed'));
                assert.equal(await app.locator('[data-key="instance:g[0].u"]').count(), 0, 'the collapsed block hides its member');
                let layoutDocument = readLayoutDocument(hosted.database);
                let blockEntries = layoutDocument?.['liveSchematic.preview']?.logicBlocks ?? {};
                let blockIds = Object.keys(blockEntries);
                assert.equal(blockIds.length, 1, 'the layout document stores the collapsed logic block');
                assert.equal(blockEntries[blockIds[0]].collapsed, true);
                assert.ok(Number.isFinite(blockEntries[blockIds[0]].x) && Number.isFinite(blockEntries[blockIds[0]].y));
                await app.locator('#refresh').click();
                await until('Refresh to restore the collapsed block', async () => {
                    const state = await app.locator('body').getAttribute('data-state');
                    const status = await contentOf(app, '#status');
                    if (state !== 'ready' || status !== '') return null;
                    if ((await logicBlock.count()) !== 1) return null;
                    return ((await logicBlock.first().getAttribute('class')) ?? '').includes('collapsed');
                });
                assert.equal(await app.locator('[data-key="instance:g[0].u"]').count(), 0, 'Refresh restores the collapsed state');
                assert.equal(await logicBlock.first().getAttribute('transform'),
                    `translate(${blockEntries[blockIds[0]].x} ${blockEntries[blockIds[0]].y})`,
                    'the collapsed card returns at its stored position');
                await logicBlock.first().locator('[data-collapse]').click();
                await until('the expanded block to save', async () => ((await textOf(app, '#status')) ?? '').trim() === 'Layout saved.');
                assert.equal(await app.locator('[data-key="instance:g[0].u"]').count(), 1, 'expanding shows the member again');
                layoutDocument = readLayoutDocument(hosted.database);
                blockEntries = layoutDocument?.['liveSchematic.preview']?.logicBlocks ?? {};
                blockIds = Object.keys(blockEntries);
                assert.equal(blockIds.length, 1);
                assert.equal(blockEntries[blockIds[0]].collapsed, false, 'expanding persists collapsed:false');
                await app.locator('body').screenshot({ path: path.join(SCREENS, '06-logic-block.png') });
                note('grouped, collapsed, restored after Refresh and expanded the logic block');

                step('no uncaught page error, no console error from our files');
                assert.deepEqual(errors, [], `uncaught page errors: ${errors.join(' | ')}`);
                assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join(' | ')}`);
                note('clean');
              } catch (error) {
                error.report = await diagnose(context, error);
                throw error;
              }
            },
        });

        step('processes are gone');
        await sleep(500);
        const alive = backend.child.exitCode === null ? 'running' : 'exited';
        assert.equal(alive, 'running', 'the backend should still be serving before it is stopped');
        // Closing the editor runs the extension's deactivate, which stops the
        // process it started. The harness never held its pid, so it looks for a
        // live process whose command line names the configured database.
        let leftover = [];
        const gone = await until('the hosted backend to exit with the editor', () => {
            leftover = processesMentioning(hosted.database);
            return leftover.length === 0;
        }, { timeout: 15000, interval: 250 }).then(() => null, (error) => error);
        assert.ok(gone === null, `the backend the extension started outlived the editor: ${JSON.stringify(leftover)} (${gone?.message})`);
        note(`the extension stopped the backend it started; ${path.basename(hosted.database)} kept`);
        assert.ok(fs.existsSync(hosted.database), 'the hosted database disappeared with the process');
        note('the editor and display were closed by the harness');

        console.log(`\nVERIFIED (${LABEL}) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        console.log(`screenshots: ${SCREENS}`);
        console.log(`steps: ${steps.join(' | ')}`);
    } catch (error) {
        failure = error;
        const report = error.report ?? context.report ?? { error: error.message, pageErrors: context.errors, consoleErrors: context.consoleErrors };
        report.backend = backend ? backend.base : null;
        report.backendProject = project;
        report.label = LABEL;
        report.steps = steps;
        report.screens = SCREENS;
        report.hosted = report.hosted ?? hostedReport(hosted, context.hosted?.children);
        fs.writeFileSync(path.join(SCREENS, 'failure.json'), JSON.stringify(report, null, 2));
        console.error(`\nFAILED (${LABEL}): ${error.message}`);
        // The most common reason a page never becomes ready is that no backend
        // was started at all, so say whether one was, before the rest.
        if (report.hosted) {
            const started = report.hosted.processes.map((process_) => process_.args).join(' | ') || 'none';
            console.error(`hosted backend: ${report.hosted.databaseExists ? 'database created' : 'database NOT created'}; running: ${started}`);
            if (report.hosted.layouts) console.error(`hosted layouts: ${JSON.stringify(report.hosted.layouts)}`);
        }
        console.error(`diagnostics: ${path.join(SCREENS, 'failure.json')}`);
        if (report.extensionHostLog) console.error(`extension host log: ${report.extensionHostLog.file}\n${report.extensionHostLog.tail.split('\n').slice(-12).join('\n')}`);
        process.exitCode = 1;
    } finally {
        if (backend) {
            backend.child.kill('SIGKILL');
            await once(backend.child, 'exit').catch(() => {});
        }
        const killed = sweep(scratchRoots);
        if (killed.length) console.log(`swept leftover processes: ${killed.join(', ')}`);
        if (!KEEP && !failure) for (const root of scratchRoots) fs.rmSync(root, { recursive: true, force: true });
        else if (scratchRoots.length) console.log(`kept scratch dirs: ${scratchRoots.join(', ')}`);
    }
}

main().catch((error) => {
    // The first checks fail before a scratch directory exists, so there is no
    // failure.json to write: the message alone has to say what to fix.
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
