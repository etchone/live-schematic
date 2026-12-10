#!/usr/bin/env node
'use strict';

// One command to make the desktop acceptance harness runnable.
//
//   node test/desktop/setup.cjs [--assets <dir>] [--force] [--proxy <url>]
//
// The harness needs three things that are downloaded, not committed:
//
//   assets/VSCode-linux-x64/   VS Code 1.149.0, unpacked from the official tarball
//   node_modules/              @vscode/vsce (packages the extension) and
//                              playwright-core (drives the real VS Code Electron;
//                              no browsers are installed, none are needed)
//   assets/vscode-xvfb/        Xvfb 21.1.22 and its six .deb dependencies, unpacked
//                              under one prefix, plus Xvfb-local and the xkb link
//
// Every step is idempotent: what is already complete is reported and skipped,
// --force rebuilds it. Assets that an earlier harness left under
// backend/build/ are adopted by renaming them into place, so moving the harness
// does not download 1.7 GB again. Nothing here is tracked by git: assets/ and
// node_modules/ are ignored by test/desktop/.gitignore.
//
// Exit code 0 means every asset is in place; the two verify scripts run next.

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function arg(name, fallback) {
    const index = process.argv.indexOf(`--${name}`);
    return index === -1 ? fallback : process.argv[index + 1];
}
const flag = (name) => process.argv.includes(`--${name}`);

const HERE = __dirname;
const WORKSPACE = path.resolve(HERE, '../../..');
const DEFAULT_ASSETS = path.join(HERE, 'assets');
const ASSETS = path.resolve(arg('assets', DEFAULT_ASSETS));
const FORCE = flag('force');
const PROXY = arg('proxy', process.env.HTTPS_PROXY || process.env.https_proxy || '');

// Where the previous harness kept everything, under backend/build/. Used once,
// to avoid re-downloading; never touched again once the new assets exist.
const LEGACY_TOOLING = path.join(WORKSPACE, 'backend/build/vscode-tooling');
const LEGACY_XVFB = path.join(WORKSPACE, 'backend/build/vscode-xvfb');

const VSCODE_VERSION = '1.149.0';
const VSCODE_URL = `https://update.code.visualstudio.com/${VSCODE_VERSION}/linux-x64/stable`;
const VSCODE_DIR = path.join(ASSETS, 'VSCode-linux-x64');
const VSCODE_TARBALL = path.join(ASSETS, 'vscode-linux-x64.tar.gz');
const DEPS_DIR = path.join(HERE, 'node_modules');
const XVFB_DIR = path.join(ASSETS, 'vscode-xvfb');

// The Xvfb runtime. Xvfb itself links libunwind, libXfont2 and libfontenc; the X
// keyboard tools and X server data come from the other four packages. Archives
// keep old versions, so the pool URLs stay valid; the digests pin the bytes the
// harness was validated with, and a mismatch fails loudly instead of producing a
// display that dies at launch.
const DEBS = [
    {
        package: 'xvfb', version: '2:21.1.22-1ubuntu1.3',
        file: 'xvfb_2%3a21.1.22-1ubuntu1.3_amd64.deb',
        url: 'http://archive.ubuntu.com/ubuntu/pool/universe/x/xorg-server/xvfb_21.1.22-1ubuntu1.3_amd64.deb',
        sha256: 'e46d389ef552dfd557df22a49a1071fef2ab499951633e9857ebb763d7ae7d24',
    },
    {
        package: 'xserver-common', version: '2:21.1.22-1ubuntu1.3',
        file: 'xserver-common_2%3a21.1.22-1ubuntu1.3_all.deb',
        url: 'http://archive.ubuntu.com/ubuntu/pool/main/x/xorg-server/xserver-common_21.1.22-1ubuntu1.3_all.deb',
        sha256: 'd4ea6392708347a8e89c3cb0421820ae0fbf45d47e78c49876e119db3225aa07',
    },
    {
        package: 'x11-xkb-utils', version: '7.7+9build1',
        file: 'x11-xkb-utils_7.7+9build1_amd64.deb',
        url: 'http://archive.ubuntu.com/ubuntu/pool/main/x/x11-xkb-utils/x11-xkb-utils_7.7%2b9build1_amd64.deb',
        sha256: 'f17d61317a9f0db99db7a2c7b81d462a35008c85089fb573d2175ed504f6157b',
    },
    {
        package: 'libfontenc1', version: '1:1.1.8-1build2',
        file: 'libfontenc1_1%3a1.1.8-1build2_amd64.deb',
        url: 'http://archive.ubuntu.com/ubuntu/pool/main/libf/libfontenc/libfontenc1_1.1.8-1build2_amd64.deb',
        sha256: '1fab0e125d793da45d91b346c334c496776d69709a7ea78c3b34d5db6db69eab',
    },
    {
        package: 'libxfont2', version: '1:2.0.6-2ubuntu0.2',
        file: 'libxfont2_1%3a2.0.6-2ubuntu0.2_amd64.deb',
        url: 'http://archive.ubuntu.com/ubuntu/pool/main/libx/libxfont/libxfont2_2.0.6-2ubuntu0.2_amd64.deb',
        sha256: 'eeca46a661876466a8f96469054427f0b18a10a758c4c69d2c5f20b290f6f056',
    },
    {
        package: 'libunwind8', version: '1.8.3-0ubuntu1',
        file: 'libunwind8_1.8.3-0ubuntu1_amd64.deb',
        url: 'http://archive.ubuntu.com/ubuntu/pool/main/libu/libunwind/libunwind8_1.8.3-0ubuntu1_amd64.deb',
        sha256: '7a9978fadf0940f45500ced0fba219cb5954f322a31068b7b32ad04f3ddc5c3f',
    },
];

const setupHint = "run 'node test/desktop/setup.cjs' first, or pass --assets <dir>";

function say(...parts) {
    console.log(parts.join(' '));
}
function step(number, title) {
    console.log(`\n[${number}] ${title}`);
}
function note(text) {
    console.log(`    ${text}`);
}
function fail(text) {
    throw new Error(text);
}
function exists(file, mode) {
    try {
        fs.accessSync(file, mode);
        return true;
    } catch {
        return false;
    }
}
const rel = (file) => {
    const relative = path.relative(WORKSPACE, file);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
};
const human = (bytes) => (bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(1)} GB` : `${Math.round(bytes / (1 << 20))} MB`);

function tool(name) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
    return found.status === 0 ? found.stdout.trim() : null;
}

function requireTool(name, why) {
    if (!tool(name)) fail(`\`${name}\` is not installed, but it is needed to ${why}.\n    Install it and re-run.`);
}

function sha256(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function dirSize(dir) {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) total += dirSize(file);
        else if (entry.isFile()) total += fs.statSync(file).size;
    }
    return total;
}

function download(url, destination, label) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const partial = `${destination}.part`;
    fs.rmSync(partial, { force: true });
    const curl = tool('curl');
    const wget = curl ? null : tool('wget');
    if (!curl && !wget) fail(`neither curl nor wget is installed, and they are needed to download ${label}.`);
    say(`    downloading ${label}`);
    say(`    ${url}`);
    const result = curl
        ? spawnSync('curl', ['-fL', '--retry', '3', '--retry-delay', '2', '--connect-timeout', '20', '--progress-bar',
            ...(PROXY ? ['-x', PROXY] : []), '-o', partial, url], { stdio: ['ignore', 'inherit', 'inherit'] })
        : spawnSync('wget', ['-q', '--show-progress', ...(PROXY ? ['-e', `use_proxy=yes`, '-e', `https_proxy=${PROXY}`] : []),
            '-O', partial, url], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.status !== 0) {
        fs.rmSync(partial, { force: true });
        fail(`download failed (${label}): ${url}\n` +
            (PROXY ? `    proxy: ${PROXY}\n` : '') +
            '    If the network needs a proxy, pass --proxy http://localhost:7890.');
    }
    fs.renameSync(partial, destination);
}

// Rename when possible (the usual case: one checkout, one filesystem), copy when
// not, so --assets on another mount still adopts what backend/build already has.
function moveTree(source, destination, label) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    try {
        fs.renameSync(source, destination);
        note(`adopted ${label} from ${rel(source)} (renamed)`);
    } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        note(`adopted ${label} from ${rel(source)} (copied across filesystems)`);
        fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
        fs.rmSync(source, { recursive: true, force: true });
    }
}

// ---- 1. VS Code -----------------------------------------------------------

function vscodeProblem() {
    if (!exists(path.join(VSCODE_DIR, 'code'), fs.constants.X_OK)) return 'no executable code';
    if (!exists(path.join(VSCODE_DIR, 'bin/code'))) return 'no bin/code';
    const manifest = path.join(VSCODE_DIR, 'resources/app/package.json');
    if (!exists(manifest)) return 'no resources/app/package.json';
    const version = JSON.parse(fs.readFileSync(manifest, 'utf8')).version;
    if (version !== VSCODE_VERSION) return `version ${version}, expected ${VSCODE_VERSION}`;
    return null;
}

function ensureVscode() {
    if (FORCE) {
        fs.rmSync(VSCODE_DIR, { recursive: true, force: true });
        note(`--force: removed ${rel(VSCODE_DIR)}`);
    }
    let problem = vscodeProblem();
    if (!problem) {
        note(`ready: ${rel(VSCODE_DIR)} (${human(dirSize(VSCODE_DIR))}, code ${VSCODE_VERSION})`);
        return;
    }
    note(`missing: ${problem}`);

    if (!fs.existsSync(VSCODE_DIR) && exists(path.join(LEGACY_TOOLING, 'VSCode-linux-x64/code'), fs.constants.X_OK)) {
        moveTree(path.join(LEGACY_TOOLING, 'VSCode-linux-x64'), VSCODE_DIR, 'VS Code');
    }
    if (!vscodeProblem()) {
        note(`ready: ${rel(VSCODE_DIR)} (${human(dirSize(VSCODE_DIR))}, code ${VSCODE_VERSION})`);
        return;
    }

    requireTool('tar', 'unpack the VS Code tarball');
    let tarball = null;
    if (exists(VSCODE_TARBALL)) {
        tarball = VSCODE_TARBALL;
    } else if (exists(path.join(LEGACY_TOOLING, 'vscode-linux-x64.tar.gz'))) {
        tarball = path.join(LEGACY_TOOLING, 'vscode-linux-x64.tar.gz');
        note(`using the tarball already under ${rel(path.dirname(tarball))}`);
    }
    if (!tarball) {
        download(VSCODE_URL, VSCODE_TARBALL, `VS Code ${VSCODE_VERSION} (linux-x64)`);
        tarball = VSCODE_TARBALL;
    }

    fs.mkdirSync(ASSETS, { recursive: true });
    // A different (or half-unpacked) tree must not be merged with the new one.
    fs.rmSync(VSCODE_DIR, { recursive: true, force: true });
    say(`    unpacking ${rel(tarball)}`);
    const unpack = spawnSync('tar', ['-xzf', tarball, '-C', ASSETS], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (unpack.status !== 0) fail(`could not unpack ${tarball}`);
    if (tarball === VSCODE_TARBALL) fs.rmSync(VSCODE_TARBALL, { force: true });
    problem = vscodeProblem();
    if (problem) fail(`the unpacked VS Code is not usable: ${problem}\n    Remove ${rel(VSCODE_DIR)} and re-run with --force.`);
    note(`ready: ${rel(VSCODE_DIR)} (${human(dirSize(VSCODE_DIR))}, code ${VSCODE_VERSION})`);
}

// ---- 2. Node modules ------------------------------------------------------

function depsProblem() {
    if (!exists(path.join(HERE, 'package.json'))) return 'no package.json next to this script';
    if (!exists(path.join(DEPS_DIR, '.bin/vsce'))) return 'no node_modules/.bin/vsce';
    if (!exists(path.join(DEPS_DIR, 'playwright-core/package.json'))) return 'no node_modules/playwright-core';
    return null;
}

function ensureDeps() {
    if (FORCE) {
        fs.rmSync(DEPS_DIR, { recursive: true, force: true });
        note(`--force: removed ${rel(DEPS_DIR)}`);
    }
    let problem = depsProblem();
    if (!problem) {
        note(`ready: ${rel(DEPS_DIR)} (${human(dirSize(DEPS_DIR))}; vsce + playwright-core)`);
        return;
    }
    note(`missing: ${problem}`);

    if (!fs.existsSync(DEPS_DIR) && exists(path.join(LEGACY_TOOLING, 'node_modules/.bin/vsce'))) {
        moveTree(path.join(LEGACY_TOOLING, 'node_modules'), DEPS_DIR, 'node_modules');
    }
    if (!depsProblem()) {
        note(`ready: ${rel(DEPS_DIR)} (${human(dirSize(DEPS_DIR))}; vsce + playwright-core)`);
        return;
    }

    requireTool('npm', 'install @vscode/vsce and playwright-core');
    // The cache stays under assets/: a self-contained tree does not depend on a
    // writable ~/.npm, which is also what makes setup testable in a sandbox.
    const cache = path.join(ASSETS, 'npm-cache');
    say(`    npm install (cache ${rel(cache)}; no browsers: playwright-core drives the VS Code Electron that is already here)`);
    const env = { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' };
    if (PROXY) {
        Object.assign(env, { HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, http_proxy: PROXY, https_proxy: PROXY });
        say(`    proxy: ${PROXY}`);
    }
    const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error', '--cache', cache], {
        cwd: HERE, env, stdio: ['ignore', 'inherit', 'inherit'],
    });
    if (install.status !== 0) fail(`npm install failed in ${rel(HERE)}.\n    Try again with --proxy http://localhost:7890 if the registry is slow.`);
    problem = depsProblem();
    if (problem) fail(`npm install finished but the dependencies are still unusable: ${problem}`);
    note(`ready: ${rel(DEPS_DIR)} (${human(dirSize(DEPS_DIR))}; vsce + playwright-core)`);
}

// ---- 3. Xvfb --------------------------------------------------------------

const XVFB_LIB = path.join(XVFB_DIR, 'extracted/usr/lib/x86_64-linux-gnu');
// The upstream Xvfb binary runs xkbcomp from the absolute /usr/bin/xkbcomp and
// dies at startup ("/usr/bin/xkbcomp: not found") when the host has no X keyboard
// tools. This harness installs nothing system-wide, so the eight bytes of that
// path are rewritten in place to the relative "xkb" (padded with NULs, so every
// other offset in the binary stays put) and the xkb link makes it resolve from
// the prefix, which the harness uses as the working directory.
const XKB_BIN_ABSOLUTE = Buffer.from('/usr/bin');
const XKB_BIN_LOCAL = Buffer.from('xkb\0\0\0\0\0');

function debProblem(deb) {
    const file = path.join(XVFB_DIR, deb.file);
    if (!exists(file)) return `${deb.file} is missing`;
    if (sha256(file) !== deb.sha256) return `${deb.file} does not match its pinned digest`;
    return null;
}

function patchXvfb(source, target) {
    const bytes = Buffer.from(fs.readFileSync(source));
    const at = bytes.indexOf(XKB_BIN_ABSOLUTE);
    if (at === -1 && bytes.indexOf(XKB_BIN_LOCAL) === -1) {
        fail(`${rel(source)} has no xkbcomp path to rewrite; the xvfb package changed layout`);
    }
    if (at !== -1) XKB_BIN_LOCAL.copy(bytes, at);
    fs.writeFileSync(target, bytes);
    fs.chmodSync(target, 0o755);
}

function xvfbProblem() {
    if (!exists(path.join(XVFB_DIR, 'Xvfb-local'), fs.constants.X_OK)) return 'no executable Xvfb-local';
    if (!exists(path.join(XVFB_LIB, 'libXfont2.so.2'))) return 'Xvfb libraries are not unpacked';
    if (!exists(path.join(XVFB_DIR, 'xkb/xkbcomp'), fs.constants.X_OK)) return 'no xkb/xkbcomp link';
    const local = fs.readFileSync(path.join(XVFB_DIR, 'Xvfb-local'));
    if (!local.includes(XKB_BIN_LOCAL) || local.includes(XKB_BIN_ABSOLUTE)) return 'Xvfb-local still looks for /usr/bin/xkbcomp';
    for (const deb of DEBS) {
        const problem = debProblem(deb);
        if (problem) return problem;
    }
    // The point of the whole step: the binary must find every library it needs
    // through LD_LIBRARY_PATH, or the harness dies in the first second.
    const ldd = spawnSync('ldd', [path.join(XVFB_DIR, 'Xvfb-local')], {
        encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: XVFB_LIB },
    });
    if (ldd.status !== 0) return 'ldd could not read Xvfb-local';
    const missing = ldd.stdout.split('\n').filter((line) => line.includes('not found'));
    if (missing.length) return `Xvfb-local cannot find its libraries: ${missing.map((line) => line.trim()).join(', ')}`;
    return null;
}

function ensureXvfb() {
    if (FORCE) {
        fs.rmSync(XVFB_DIR, { recursive: true, force: true });
        note(`--force: removed ${rel(XVFB_DIR)}`);
    }
    let problem = xvfbProblem();
    if (!problem) {
        note(`ready: ${rel(XVFB_DIR)} (${human(dirSize(XVFB_DIR))}; Xvfb with its libraries)`);
        return;
    }
    note(`missing: ${problem}`);

    if (!fs.existsSync(XVFB_DIR) && exists(path.join(LEGACY_XVFB, 'Xvfb-local'))) {
        moveTree(LEGACY_XVFB, XVFB_DIR, 'Xvfb');
    }
    if (!xvfbProblem()) {
        note(`ready: ${rel(XVFB_DIR)} (${human(dirSize(XVFB_DIR))}; Xvfb with its libraries)`);
        return;
    }

    requireTool('dpkg-deb', 'unpack the Xvfb .deb packages');
    fs.mkdirSync(XVFB_DIR, { recursive: true });
    for (const deb of DEBS) {
        const file = path.join(XVFB_DIR, deb.file);
        if (exists(file) && debProblem(deb)) {
            note(`replacing ${deb.file} (${debProblem(deb)})`);
            fs.rmSync(file, { force: true });
        }
        if (debProblem(deb)) {
            download(deb.url, path.join(XVFB_DIR, deb.file), `${deb.package} ${deb.version} (.deb)`);
            const expected = debProblem(deb);
            if (expected) fail(`downloaded ${deb.file}, but ${expected}.\n` +
                `    The archive may have replaced that exact version; delete ${rel(XVFB_DIR)} and re-run, or\n` +
                `    place the pinned .deb in ${rel(XVFB_DIR)} yourself (apt-get download ${deb.package}=${deb.version}).`);
        }
        say(`    unpacking ${deb.file}`);
        const unpack = spawnSync('dpkg-deb', ['-x', path.join(XVFB_DIR, deb.file), path.join(XVFB_DIR, 'extracted')],
            { stdio: ['ignore', 'inherit', 'inherit'] });
        if (unpack.status !== 0) fail(`dpkg-deb could not unpack ${deb.file}`);
    }

    // Xvfb-local is the xvfb package's own binary moved to the top of the prefix,
    // with its xkbcomp path rewritten relative to this directory, so the harness
    // can start it with cwd here and LD_LIBRARY_PATH pointed at the unpacked
    // libraries. The xkb link is what makes Xvfb find xkbcomp without a system
    // install.
    const binary = path.join(XVFB_DIR, 'extracted/usr/bin/Xvfb');
    if (!exists(binary, fs.constants.X_OK)) fail(`${rel(binary)} is missing after unpacking; the xvfb package changed layout`);
    patchXvfb(binary, path.join(XVFB_DIR, 'Xvfb-local'));
    const xkb = path.join(XVFB_DIR, 'xkb');
    if (!fs.existsSync(xkb)) fs.symlinkSync(path.join('extracted', 'usr', 'bin'), xkb);
    problem = xvfbProblem();
    if (problem) fail(`Xvfb is still not usable after unpacking: ${problem}`);
    note(`ready: ${rel(XVFB_DIR)} (${human(dirSize(XVFB_DIR))}; Xvfb with its libraries)`);
}

// ---- 4. report ------------------------------------------------------------

function report() {
    const problems = [vscodeProblem(), depsProblem(), xvfbProblem()].filter(Boolean);
    if (problems.length) fail(`assets are still incomplete:\n    ${problems.join('\n    ')}`);

    const backend = path.join(WORKSPACE, 'backend/build/http-limit-verify-20261209/live-schematic-backend');
    const node = process.versions.node;
    say('');
    say(`assets:    ${ASSETS}`);
    say(`VS Code:   ${rel(path.join(VSCODE_DIR, 'code'))}`);
    say(`vsce:      ${rel(path.join(DEPS_DIR, '.bin/vsce'))}`);
    say(`Xvfb:      ${rel(path.join(XVFB_DIR, 'Xvfb-local'))}`);
    say(`screens:   ${rel(path.join(ASSETS, 'screens'))} (written by each run)`);
    say(`backend:   ${rel(backend)} ${exists(backend, fs.constants.X_OK) ? 'found' : 'NOT found (pass --backend to the verify scripts)'}`);
    const [major, minor] = node.split('.').map(Number);
    say(`node:      ${node}${major > 22 || (major === 22 && minor >= 5) ? '' : ' (too old: --hosted needs node:sqlite, use 22.5 or newer)'}`);
    say('');
    say('Ready. Run one of:');
    say(`  node test/desktop/verify-desktop.cjs --label desktop-$(date +%Y%m%d-%H%M)`);
    say(`  node test/desktop/verify-desktop.cjs --hosted --label hosted-$(date +%Y%m%d-%H%M)`);
    say(`  node test/desktop/verify-routes-local.cjs --label routes-$(date +%Y%m%d-%H%M)`);
    if (PROXY) say(`  (downloads used ${PROXY})`);
}

function main() {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
        fail(`this harness runs a Linux x64 VS Code under a private Xvfb display; ${process.platform}/${process.arch} will not work`);
    }
    say('Live Schematic desktop test setup');
    say(`  workspace: ${WORKSPACE}`);
    say(`  assets:    ${ASSETS}${ASSETS === DEFAULT_ASSETS ? ' (default)' : ''}`);
    fs.mkdirSync(ASSETS, { recursive: true });
    step('1/4', `VS Code ${VSCODE_VERSION}`);
    ensureVscode();
    step('2/4', 'Node modules (@vscode/vsce, playwright-core)');
    ensureDeps();
    step('3/4', 'Xvfb 21.1.22 and its libraries');
    ensureXvfb();
    step('4/4', 'check');
    report();
    // After a one-time adoption the old tree no longer holds an asset this setup
    // can use; say so instead of deleting anything the caller might still want.
    for (const legacy of [LEGACY_TOOLING, LEGACY_XVFB]) {
        if (fs.existsSync(legacy) && dirSize(legacy) > 0) {
            say(`\nnote: ${rel(legacy)} still exists (${human(dirSize(legacy))}); it is no longer used, and can be removed.`);
        }
    }
}

try {
    main();
} catch (error) {
    console.error(`\nsetup failed: ${error.message}`);
    process.exitCode = 1;
}
