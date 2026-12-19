#!/usr/bin/env node
'use strict';

// Package the extension with the @vscode/vsce already installed by
// test/desktop/setup.cjs. Nothing here installs dependencies or downloads
// anything, so it works offline once the desktop dependencies are prepared.
//
//   cd frontend && npm run package

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const FRONTEND = path.resolve(__dirname, '../..');
const VSCE = path.join(FRONTEND, 'test/desktop/node_modules/.bin/vsce');
const manifest = JSON.parse(fs.readFileSync(path.join(FRONTEND, 'package.json'), 'utf8'));
const vsix = path.join(FRONTEND, `${manifest.name}-${manifest.version}.vsix`);

if (!fs.existsSync(VSCE)) {
    console.error(`vsce not found at ${path.relative(FRONTEND, VSCE)}.`);
    console.error('Prepare the desktop dependencies first (one-time download):');
    console.error('  cd frontend');
    console.error('  node test/desktop/setup.cjs');
    console.error('This packaging script never runs npm install itself.');
    process.exit(1);
}

fs.rmSync(vsix, { force: true });
const result = spawnSync(VSCE, ['package', '--no-dependencies', '--allow-missing-repository', '--out', vsix], {
    cwd: FRONTEND,
    stdio: 'inherit',
    env: { ...process.env, npm_config_offline: 'true' },
});

if (result.error) {
    console.error(`could not run vsce: ${result.error.message}`);
    process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
if (!fs.existsSync(vsix)) {
    console.error(`vsce finished without writing ${path.basename(vsix)}.`);
    process.exit(1);
}

console.log(`\nPackaged ${path.basename(vsix)}. Install it with:`);
console.log(`  code --install-extension ${path.basename(vsix)}`);
