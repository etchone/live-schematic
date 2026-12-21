'use strict';

// The extension host path, with the real src/extension.js loaded under a fake
// `vscode`. The webview is not part of this: the page has its own suite. What is
// asserted here is the wiring a desktop session needs before a page can draw
// anything — command registration, the panel that is created, the webview
// options and document, and the messages the page receives.
//
// The bug this suite exists for: a command handler that reaches for a variable
// defined only inside activate() throws on the first invocation, after the panel
// is created and before the first load, so the user sees a blank panel forever.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createVscode, loadExtension } = require('./fake-vscode');
const { fixture } = require('./helpers');

const FIRST_PORT = 51337;
const SECOND_PORT = 51338;
const WORKSPACE = path.join('/tmp', 'live-schematic-extension-test');
const FILELIST = path.join(WORKSPACE, 'rtl.f');
const DATABASE = path.join(WORKSPACE, 'state', 'index.db');
const EXECUTABLE = '/opt/live-schematic/bin/live-schematic-backend';

// A backend child that reports a fixed port, so these tests exercise the
// hosted path without a real executable or socket.
function createSpawn(ports = [FIRST_PORT]) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    const index = calls.length;
    const child = new EventEmitter();
    child.stdout = new Readable({ read() {} });
    child.stderr = new Readable({ read() {} });
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      return true;
    };
    calls.push({ command, args, options, child });
    setImmediate(() => child.stdout.push(`Listening on 127.0.0.1:${ports[index] ?? ports.at(-1) ?? FIRST_PORT}\n`));
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

// A backend that answers from the fixtures, keyed by module name. Every call is
// recorded, so a test can say exactly what the host asked for. The five source
// endpoints answer a default range per kind; a test can override any one of
// them (including with null, an HTTP failure or a thrown error) through
// server.sourceAnswers, keyed by `${kind}:${module}:${name ?? ''}`.
function backend(graphs) {
  const calls = [];
  const server = {
    calls,
    // The project rescan's answer; a test can make it fail or report no change.
    reloadAnswer: { status: 200, body: { changed: true } },
    sourceAnswers: {},
    // Stored layout documents by module, and the mutable logic-block lists the
    // five endpoints read and write.
    layouts: new Map(),
    logicBlocks: new Map(),
    failures: {},
    nextBlockId: 100,
  };
  const defaultRange = (kind, module) => {
    const source = graphs[module]?.source;
    const file = source?.file ?? 'rtl/top.sv';
    if (kind === 'module') return source ?? { file, start_line: 1, end_line: 1 };
    const line = { instance: 6, port: 4, net: 5, block: 8 }[kind] ?? 1;
    return { file, start_line: line, end_line: line };
  };
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
  const blockList = (module) => {
    if (!server.logicBlocks.has(module)) server.logicBlocks.set(module, structuredClone(graphs[module]?.logic_blocks ?? []));
    const list = server.logicBlocks.get(module);
    if (graphs[module]) graphs[module].logic_blocks = list;
    return list;
  };
  const findBlock = (list, id) => {
    const index = list.findIndex((block) => String(block.id) === String(id));
    return { index, block: index >= 0 ? list[index] : null };
  };
  server.fetch = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    calls.push({ url, method, headers: options.headers ?? {}, body: options.body });
    const path = new URL(url).pathname;
    if (path === '/api/reload') {
      const reply = server.reloadAnswer;
      if (reply instanceof Error) throw reply;
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => JSON.stringify(reply.body) };
    }
    if (path.endsWith('/source')) {
      const match = /^\/api\/modules\/([^/]+)(?:\/(instances|ports|nets|blocks)\/([^/]+))?\/source$/.exec(path);
      if (!match) return { ok: false, status: 404, text: async () => JSON.stringify({ error: 'not found' }) };
      const module = decodeURIComponent(match[1]);
      const kind = { instances: 'instance', ports: 'port', nets: 'net', blocks: 'block' }[match[2]] ?? 'module';
      const name = match[3] === undefined ? null : decodeURIComponent(match[3]);
      const key = `${kind}:${module}:${name ?? ''}`;
      const override = Object.prototype.hasOwnProperty.call(server.sourceAnswers, key) ? server.sourceAnswers[key] : undefined;
      if (override instanceof Error) throw override;
      if (override && typeof override.status === 'number') return answer(override.status, override.body);
      const range = override !== undefined ? override : defaultRange(kind, module);
      return answer(200, range);
    }
    const failure = server.failures[`${method} ${path}`];
    if (failure) {
      if (failure instanceof Error) throw failure;
      return answer(failure.status, failure.body);
    }
    const blockPath = /^\/api\/modules\/([^/]+)\/logic-blocks(?:\/([^/]+))?(\/members)?$/.exec(path);
    if (blockPath) {
      const module = decodeURIComponent(blockPath[1]);
      const blockId = blockPath[2] === undefined ? null : decodeURIComponent(blockPath[2]);
      const membersPath = blockPath[3] === '/members';
      if (!(module in graphs)) return answer(404, { error: `module not found: ${module}` });
      const list = blockList(module);
      if (method === 'GET' && blockId === null) return answer(200, { logic_blocks: list });
      if (method === 'POST' && blockId === null) {
        const input = JSON.parse(options.body);
        const created = { id: server.nextBlockId++, name: input.name, parent_id: input.parent ?? null, members: input.members ?? [] };
        list.push(created);
        return answer(200, created);
      }
      if (method === 'PATCH' && blockId !== null && !membersPath) {
        const { block } = findBlock(list, blockId);
        if (!block) return answer(404, { error: `logic block not found: ${blockId}` });
        const changes = JSON.parse(options.body);
        if (changes && typeof changes.name === 'string') block.name = changes.name;
        if (changes && (changes.parent === null || Number.isInteger(changes.parent))) block.parent_id = changes.parent;
        return answer(200, block);
      }
      if (method === 'PUT' && blockId !== null && membersPath) {
        const { block } = findBlock(list, blockId);
        if (!block) return answer(404, { error: `logic block not found: ${blockId}` });
        const body = JSON.parse(options.body);
        block.members = body.members ?? [];
        return answer(200, block);
      }
      if (method === 'DELETE' && blockId !== null && !membersPath) {
        const { index, block } = findBlock(list, blockId);
        if (!block) return answer(404, { error: `logic block not found: ${blockId}` });
        list.splice(index, 1);
        return answer(200, { status: 'ok' });
      }
      return answer(404, { error: 'not found' });
    }
    const layoutPath = /^\/api\/modules\/([^/]+)\/layout$/.exec(path);
    if (layoutPath) {
      const module = decodeURIComponent(layoutPath[1]);
      if ((method ?? 'GET') === 'PUT') {
        const document = options.body === undefined ? null : JSON.parse(options.body);
        server.layouts.set(module, document);
        if (graphs[module]) graphs[module].layout = document;
        return answer(200, { status: 'ok' });
      }
      const document = server.layouts.has(module) ? server.layouts.get(module) : null;
      return answer(200, document);
    }
    const name = decodeURIComponent(/\/api\/modules\/([^/?]+)/.exec(path)?.[1] ?? '');
    const body = graphs[name];
    if (!body) return answer(404, { error: `module not found: ${name}` });
    return answer(200, body);
  };
  return server;
}

function extensionOf(options = {}) {
  const fake = createVscode({
    inputValues: options.inputValues ?? ['top'],
    settings: { backendExecutable: EXECUTABLE, filelist: FILELIST, database: DATABASE, ...options.settings },
  });
  const graphs = { top: fixture('top'), leaf: fixture('leaf') };
  const server = backend(graphs);
  const original = globalThis.fetch;
  globalThis.fetch = server.fetch;
  const spawn = options.spawn ?? createSpawn();
  const extension = loadExtension(fake);
  const context = { subscriptions: [] };
  extension.activate(context, { spawn, exists: options.exists ?? (() => true) });
  return {
    fake,
    extension,
    context,
    graphs,
    server,
    spawn,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const panelOf = (fake) => fake.panels[fake.panels.length - 1];
const types = (panel) => panel.webview.posted.map((message) => message.type);
const reloadRequests = (server) => server.calls.filter((call) => new URL(call.url).pathname === '/api/reload');
const graphRequests = (server, name) => server.calls.filter((call) => call.url.endsWith(`/api/modules/${name}`));

async function waitFor(predicate, message) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

test('activate registers every contributed command', () => {
  const { fake, extension, restore } = extensionOf();
  try {
    for (const id of ['liveSchematic.openPreview', 'liveSchematic.refresh', 'liveSchematic.goToSource', 'liveSchematic.showBackendLog']) {
      assert.equal(typeof fake.commands.get(id), 'function', `${id} is registered`);
    }
    assert.equal(typeof extension.deactivate, 'function');
  } finally {
    restore();
  }
});

test('the backend output channel is created, shown by its command, and released on deactivate', async () => {
  const { fake, extension, restore } = extensionOf();
  try {
    assert.equal(fake.outputChannels.length, 1, 'one output channel is created per activation');
    const output = fake.outputChannels[0];
    assert.equal(output.name, 'Live Schematic Backend');
    assert.equal(output.shown, false, 'the channel is not shown until asked');
    await fake.run('liveSchematic.showBackendLog');
    assert.equal(output.shown, true);
    extension.deactivate();
    assert.equal(output.disposed, true, 'deactivate releases the output channel');
    assert.doesNotThrow(() => extension.deactivate(), 'deactivate is safe to call twice');
    await fake.run('liveSchematic.showBackendLog');
    assert.equal(fake.errors.length, 0, `no command failed: ${fake.errors.join(' | ')}`);
  } finally {
    restore();
  }
});

test('Open Module Preview creates a panel beside the editor and starts a load', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    assert.equal(fake.errors.length, 0, `the command must not fail: ${fake.errors.join(' | ')}`);
    assert.equal(fake.panels.length, 1);
    const panel = panelOf(fake);
    assert.equal(panel.column, -2, 'ViewColumn.Beside');
    // The document and the options the webview needs to run any script at all.
    assert.match(panel.webview.html, /<svg id="diagram"/);
    assert.equal(panel.webview.options.enableScripts, true);
    assert.ok(panel.webview.options.localResourceRoots.length > 0, 'media/ is a local resource root');
    // The load ran: the page gets a busy status and then the render.
    assert.deepEqual(types(panel), ['busy', 'render']);
    const render = panel.webview.posted[1];
    assert.equal(render.graph.name, 'top');
    assert.deepEqual(render.targets.map((target) => target.name), ['leaf']);
    assert.deepEqual(render.layout, { nodes: {}, logicBlocks: {}, foreign: false, reason: 'empty' });
    assert.equal(reloadRequests(server).length, 0, 'opening a preview does not rescan the project');
    assert.equal(graphRequests(server, 'top').length, 1);
    assert.equal(graphRequests(server, 'leaf').length, 1, 'a target graph is read without scanning the project');
  } finally {
    restore();
  }
});

test('the page can ask for a replay after it loads', async () => {
  const { fake, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    panel.webview.posted.length = 0;
    // The page's own first message: everything posted before it was dropped.
    panel.receive({ type: 'ready' });
    assert.deepEqual(types(panel), ['render'], 'the last render is re-sent, so a late page is not blank');
    assert.equal(panel.webview.posted[0].graph.name, 'top');
  } finally {
    restore();
  }
});

test('an error before the page is ready is replayed too', async () => {
  const { fake, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', { module: 'missing', parameters: {} });
    const panel = panelOf(fake);
    assert.ok(types(panel).includes('error'), 'the failed load is reported to the page');
    panel.webview.posted.length = 0;
    panel.receive({ type: 'ready' });
    const replay = panel.webview.posted.at(-1);
    assert.equal(replay.type, 'error', 'a page that loads after a failure still sees the error');
    assert.match(replay.message, /missing.*not found/i);
  } finally {
    restore();
  }
});

test('a legacy move message from the page is still written to that variant\'s layout document', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    // The page normally sends a snapped point; the layout layer also snaps
    // input from older writers: 240 -> 244 and 160 -> 164 on the 4+8n grid.
    panel.receive({ type: 'move', key: 'instance:u_named', x: 240, y: 160 });
    await new Promise((resolve) => setImmediate(resolve));
    const write = server.calls.find((call) => call.method === 'PUT');
    assert.ok(write, 'the drag reached the backend');
    assert.match(write.url, /\/api\/modules\/top\/layout$/);
    assert.deepEqual(JSON.parse(write.body), { 'liveSchematic.preview': { version: 1, nodes: { 'instance:u_named': { x: 244, y: 164 } } } });
    assert.ok(types(panel).includes('status'), 'the save is announced to the page');
  } finally {
    restore();
  }
});

test('a malformed legacy move is not sent to the backend', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    for (const message of [{ type: 'move', key: 'nope', x: 1, y: 2 }, { type: 'move', key: 'instance:u', x: 'a', y: 2 }, { type: 'move', x: 1, y: 2 }]) {
      panel.receive(message);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.calls.filter((call) => call.method === 'PUT').length, 0);
  } finally {
    restore();
  }
});

test('Refresh rescans the project once, then reads the graph', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const before = server.calls.length;
    await fake.run('liveSchematic.refresh');
    const fresh = server.calls.slice(before);
    const reloads = fresh.filter((call) => new URL(call.url).pathname === '/api/reload');
    assert.equal(reloads.length, 1, 'one project rescan per Refresh');
    assert.equal(reloads[0].method, 'POST');
    assert.equal(reloads[0].url, `http://127.0.0.1:${FIRST_PORT}/api/reload`);
    assert.equal(reloads[0].body, undefined, 'the rescan request has no body');
    const post = fresh.indexOf(reloads[0]);
    const graph = fresh.findIndex((call) => call.url.endsWith('/api/modules/top'));
    assert.ok(graph > post, 'the graph is read only after the rescan succeeded');
    assert.equal(fresh.filter((call) => call.url.endsWith('/api/modules/leaf')).length, 1, 'target graphs do not rescan again');
    const render = panelOf(fake).webview.posted.at(-1);
    assert.equal(render.type, 'render');
    assert.equal(render.notices[0], 'Project files changed; the preview was refreshed.');
  } finally {
    restore();
  }
});

test('changing liveSchematic.backendExecutable reloads the open preview against the new process', async () => {
  const otherExecutable = '/opt/live-schematic/bin/other-backend';
  const spawn = createSpawn([FIRST_PORT, SECOND_PORT]);
  const { fake, server, spawn: spawned, restore } = extensionOf({ spawn });
  try {
    await fake.run('liveSchematic.openPreview');
    assert.ok(server.calls[0].url.startsWith(`http://127.0.0.1:${FIRST_PORT}/api/modules/top`));
    const before = server.calls.length;
    fake.setSetting('backendExecutable', otherExecutable);
    await waitFor(() => spawned.calls.length === 2, 'the backend was not restarted after liveSchematic.backendExecutable changed');
    assert.equal(spawned.calls[0].child.killed, true, 'the process started with the old executable is killed');
    assert.equal(spawned.calls[1].command, otherExecutable, 'the new process uses the new executable');
    await waitFor(
      () => server.calls.slice(before).some((call) => call.url.startsWith(`http://127.0.0.1:${SECOND_PORT}/api/modules/top`)),
      'the open variant reloads against the new process',
    );
    assert.equal(panelOf(fake).webview.posted.at(-1).type, 'render', 'the panel shows the reloaded graph');
    assert.equal(reloadRequests(server).length, 0, 'a settings change reads the current publication without rescanning');
  } finally {
    restore();
  }
});

test('opening the same variant twice reuses its panel', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    await fake.run('liveSchematic.openPreview', 'top');
    assert.equal(fake.panels.length, 1, 'one panel per module variant');
    assert.equal(reloadRequests(server).length, 0, 'revealing an open preview does not rescan the project');
  } finally {
    restore();
  }
});

test('the page Refresh message rescans the project and then reloads its graph', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    panel.webview.posted.length = 0;
    const before = server.calls.length;
    panel.receive({ type: 'refresh' });
    await waitFor(() => panel.webview.posted.at(-1)?.type === 'render', 'the page refresh to render');
    const fresh = server.calls.slice(before);
    assert.equal(fresh.filter((call) => new URL(call.url).pathname === '/api/reload').length, 1);
    assert.equal(fresh.filter((call) => call.url.endsWith('/api/modules/top')).length, 1);
    assert.ok(fresh.findIndex((call) => new URL(call.url).pathname === '/api/reload') < fresh.findIndex((call) => call.url.endsWith('/api/modules/top')));
    assert.equal(panel.webview.posted.at(-1).notices[0], 'Project files changed; the preview was refreshed.');
  } finally {
    restore();
  }
});

test('a refresh that changes no project files still reloads the graph', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    server.reloadAnswer = { status: 200, body: { changed: false } };
    await fake.run('liveSchematic.openPreview');
    const before = graphRequests(server, 'top').length;
    await fake.run('liveSchematic.refresh');
    assert.equal(graphRequests(server, 'top').length, before + 1);
    const render = panelOf(fake).webview.posted.at(-1);
    assert.equal(render.type, 'render');
    assert.equal(render.notices[0], 'No project files changed; the preview was refreshed.');
  } finally {
    restore();
  }
});

test('a failed project rescan errors without reading the graph and a later refresh recovers', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    const before = graphRequests(server, 'top').length;
    server.reloadAnswer = { status: 500, body: { error: 'database is locked' } };
    await fake.run('liveSchematic.refresh');
    assert.equal(graphRequests(server, 'top').length, before, 'no graph is read when the rescan fails');
    assert.equal(panel.webview.posted.at(-1).type, 'error');
    assert.match(panel.webview.posted.at(-1).message, /database is locked/);
    assert.match(fake.errors.at(-1), /database is locked/);
    server.reloadAnswer = { status: 200, body: { changed: true } };
    await fake.run('liveSchematic.refresh');
    assert.equal(graphRequests(server, 'top').length, before + 1);
    assert.equal(panel.webview.posted.at(-1).type, 'render', 'the next refresh recovers');
  } finally {
    restore();
  }
});

test('two parameter variants get two panels', async () => {
  const { fake, restore } = extensionOf();
  try {
    fake.graphs;
    await fake.run('liveSchematic.openPreview', { module: 'top', parameters: {} });
    await fake.run('liveSchematic.openPreview', { module: 'top', parameters: { W: '4' } });
    assert.equal(fake.panels.length, 2);
    assert.deepEqual(fake.panels.map((panel) => panel.title), ['Live Schematic: top', 'Live Schematic: top (W=4)']);
  } finally {
    restore();
  }
});

test('Go to Source opens the module definition at its first line', async () => {
  const { fake, server, restore } = extensionOf({ inputValues: ['top', 'top'] });
  try {
    await fake.run('liveSchematic.openPreview');
    await fake.run('liveSchematic.goToSource');
    const sourceCalls = server.calls.filter((call) => new URL(call.url).pathname.endsWith('/source'));
    assert.equal(sourceCalls.length, 1, 'the command reads the module source once');
    assert.equal(new URL(sourceCalls[0].url).pathname, '/api/modules/top/source');
    assert.equal(new URL(sourceCalls[0].url).search, '', 'a command lookup has no variant query');
    const document = fake.opened.find((entry) => entry.kind === 'document');
    assert.ok(document, `a source document was opened: ${JSON.stringify(fake.errors)}`);
    assert.match(document.uri, /rtl\/top\.sv$/);
    assert.equal(document.selection.start.line, 1, 'start_line 2 becomes 0-based line 1');
  } finally {
    restore();
  }
});

test('Go to Source from the inspector opens the instance line', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    panelOf(fake).receive({ type: 'source', module: 'top', kind: 'instance', name: 'u_named' });
    await waitFor(() => fake.opened.some((entry) => entry.kind === 'document'), 'the instance source document was not opened');
    const sourceCall = server.calls.find((call) => new URL(call.url).pathname.endsWith('/source'));
    assert.ok(sourceCall, 'the source endpoint was requested');
    assert.equal(new URL(sourceCall.url).pathname, '/api/modules/top/instances/u_named/source');
    assert.equal(new URL(sourceCall.url).search, '');
    const document = fake.opened.find((entry) => entry.kind === 'document');
    assert.ok(document, `the instance source was opened: ${JSON.stringify(fake.errors)}`);
    assert.match(document.uri, /rtl\/top\.sv$/);
    assert.equal(document.selection.start.line, 5, 'the instance starts on line 6');
  } finally {
    restore();
  }
});

test('source messages call the kind endpoint with the preview variant parameters and open the range', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', { module: 'top', parameters: { W: '4' } });
    const panel = panelOf(fake);
    const cases = [
      {
        kind: 'port', name: 'p[0]',
        path: '/api/modules/top/ports/p%5B0%5D/source',
        range: { file: 'rtl/port.sv', start_line: 21, end_line: 21 },
      },
      {
        kind: 'net', name: 'n[1]',
        path: '/api/modules/top/nets/n%5B1%5D/source',
        range: { file: 'rtl/net.sv', start_line: 31, end_line: 32 },
      },
      {
        kind: 'block', name: 'always@42',
        path: '/api/modules/top/blocks/always%4042/source',
        range: { file: 'rtl/block.sv', start_line: 41, end_line: 41 },
      },
      {
        kind: 'instance', name: 'g[0].u',
        path: '/api/modules/top/instances/g%5B0%5D.u/source',
        range: { file: 'rtl/instance.sv', start_line: 11, end_line: 12 },
      },
    ];
    for (const source of cases) server.sourceAnswers[`${source.kind}:top:${source.name}`] = source.range;
    for (const source of cases) {
      fake.opened.length = 0;
      fake.warnings.length = 0;
      fake.errors.length = 0;
      const before = server.calls.length;
      panel.receive({ type: 'source', module: 'top', kind: source.kind, name: source.name });
      await waitFor(() => fake.opened.some((entry) => entry.kind === 'document'), `the ${source.kind} source document was not opened: ${JSON.stringify(fake.errors)}`);
      const documents = fake.opened.filter((entry) => entry.kind === 'document');
      assert.equal(documents.length, 1, `${source.kind} opens one document`);
      assert.ok(documents[0].uri.endsWith(source.range.file), `${source.kind} opens ${source.range.file}`);
      assert.equal(documents[0].selection.start.line, source.range.start_line - 1, `${source.kind} starts on its line`);
      const sourceCalls = server.calls.slice(before).filter((call) => new URL(call.url).pathname.endsWith('/source'));
      assert.equal(sourceCalls.length, 1, `${source.kind} sends one source request`);
      assert.equal(sourceCalls[0].url, `http://127.0.0.1:${FIRST_PORT}${source.path}?W=4`, `${source.kind} uses its endpoint with the variant query`);
      assert.equal(sourceCalls[0].method, 'GET');
      assert.equal(fake.warnings.length, 0, `${source.kind} needs no warning`);
      assert.equal(fake.errors.length, 0, `${source.kind} needs no error`);
    }
  } finally {
    restore();
  }
});

test('a missing source (null or 404) warns with kind, name and module and opens no document', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    const cases = [
      { kind: 'port', name: 'a', path: '/api/modules/top/ports/a/source', answer: null },
      { kind: 'instance', name: 'u_missing', path: '/api/modules/top/instances/u_missing/source', answer: { status: 404, body: { error: 'instance not found: u_missing' } } },
      { kind: 'net', name: 'n_missing', path: '/api/modules/top/nets/n_missing/source', answer: null },
      { kind: 'block', name: 'b_missing', path: '/api/modules/top/blocks/b_missing/source', answer: { status: 404, body: { error: 'block not found: b_missing' } } },
    ];
    for (const source of cases) server.sourceAnswers[`${source.kind}:top:${source.name}`] = source.answer;
    for (const source of cases) {
      fake.opened.length = 0;
      fake.warnings.length = 0;
      fake.errors.length = 0;
      const before = server.calls.length;
      panel.receive({ type: 'source', module: 'top', kind: source.kind, name: source.name });
      await waitFor(() => fake.warnings.length === 1 || fake.errors.length === 1, `no warning for missing ${source.kind}`);
      const sourceCalls = server.calls.slice(before).filter((call) => new URL(call.url).pathname.endsWith('/source'));
      assert.equal(sourceCalls.length, 1, `${source.kind} asks its own endpoint`);
      assert.equal(new URL(sourceCalls[0].url).pathname, source.path);
      assert.equal(new URL(sourceCalls[0].url).search, '', 'no variant parameters means no query string');
      assert.equal(fake.opened.filter((entry) => entry.kind === 'document').length, 0, `${source.kind} opens no document`);
      assert.equal(fake.errors.length, 0, `${source.kind} is a warning, not an error`);
      assert.equal(fake.warnings.length, 1);
      assert.equal(fake.warnings[0], `The backend has no source location for ${source.kind} "${source.name}" in top.`);
    }
  } finally {
    restore();
  }
});

test('other source failures show an error and open no document', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview');
    const panel = panelOf(fake);
    server.sourceAnswers['port:top:broken'] = { status: 500, body: { error: 'database is locked' } };
    server.sourceAnswers['net:top:lost'] = Object.assign(new Error('socket closed'), { name: 'TypeError' });
    const cases = [
      { kind: 'port', name: 'broken', match: /database is locked/, includes: /HTTP 500/ },
      { kind: 'net', name: 'lost', match: /socket closed/ },
    ];
    for (const source of cases) {
      fake.opened.length = 0;
      fake.warnings.length = 0;
      fake.errors.length = 0;
      panel.receive({ type: 'source', module: 'top', kind: source.kind, name: source.name });
      await waitFor(() => fake.warnings.length === 1 || fake.errors.length === 1, `no failure for ${source.kind}`);
      assert.equal(fake.opened.filter((entry) => entry.kind === 'document').length, 0, `${source.kind} opens no document`);
      assert.equal(fake.warnings.length, 0, `${source.kind} failure is not a warning`);
      assert.equal(fake.errors.length, 1);
      assert.match(fake.errors[0], /^Could not open the source: /);
      assert.match(fake.errors[0], source.match);
      if (source.includes) assert.match(fake.errors[0], source.includes);
    }
  } finally {
    restore();
  }
});

test('a missing module is reported to the user and to the page', async () => {
  const { fake, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', { module: 'nope', parameters: {} });
    assert.equal(fake.errors.length, 1);
    assert.match(fake.errors[0], /nope.*not found/i);
    assert.equal(panelOf(fake).webview.posted.at(-1).type, 'error');
  } finally {
    restore();
  }
});

test('opening a preview without backendExecutable reports the missing setting and creates no panel', async () => {
  const { fake, server, spawn, restore } = extensionOf({ settings: { backendExecutable: '' } });
  try {
    await fake.run('liveSchematic.openPreview');
    assert.equal(spawn.calls.length, 0, 'no process is spawned without an executable');
    assert.equal(fake.panels.length, 0, 'no preview is shown for an incomplete configuration');
    assert.equal(fake.errors.length, 1, 'the missing executable is reported to the user');
    assert.match(fake.errors[0], /liveSchematic\.backendExecutable is not set/);
    assert.equal(server.calls.length, 0, 'no request is sent');
  } finally {
    restore();
  }
});


test('a stored layout on the graph reaches the page with its logic blocks', async () => {
  const { fake, graphs, restore } = extensionOf();
  try {
    graphs.top.layout = {
      'liveSchematic.preview': {
        version: 1,
        nodes: { 'instance:u_named': { x: 240, y: 160 } },
        logicBlocks: { '7': { collapsed: true, x: 100, y: 200 } },
      },
    };
    await fake.run('liveSchematic.openPreview', 'top');
    const render = panelOf(fake).webview.posted.find((message) => message.type === 'render');
    assert.deepEqual(render.layout, {
      nodes: { 'instance:u_named': { x: 244, y: 164 } },
      logicBlocks: { '7': { collapsed: true, x: 100, y: 204 } },
      foreign: false,
      reason: 'ours',
    });
  } finally {
    restore();
  }
});

test('a layout message merges nodes and logic blocks into the latest stored document', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    server.layouts.set('top', {
      other: 'kept',
      'liveSchematic.preview': {
        version: 1,
        notes: 'keep',
        nodes: { 'instance:old': { x: 4, y: 4 } },
        logicBlocks: { '7': { collapsed: false, x: 100, y: 100 } },
      },
    });
    const before = server.calls.length;
    panel.receive({
      type: 'layout',
      nodes: { 'instance:u_named': { x: 240, y: 160 } },
      logicBlocks: { '8': { collapsed: true, x: 100, y: 200 } },
    });
    await waitFor(() => panel.webview.posted.some((message) => message.type === 'status' && message.text === 'Layout saved.'), 'the layout save to finish');
    const fresh = server.calls.slice(before);
    assert.deepEqual(fresh.map((call) => `${call.method} ${new URL(call.url).pathname}`), [
      'GET /api/modules/top/layout',
      'PUT /api/modules/top/layout',
    ]);
    const put = fresh.find((call) => call.method === 'PUT');
    assert.deepEqual(JSON.parse(put.body), {
      other: 'kept',
      'liveSchematic.preview': {
        version: 1,
        notes: 'keep',
        nodes: { 'instance:old': { x: 4, y: 4 }, 'instance:u_named': { x: 244, y: 164 } },
        logicBlocks: {
          '7': { collapsed: false, x: 100, y: 100 },
          '8': { collapsed: true, x: 100, y: 204 },
        },
      },
    });
  } finally {
    restore();
  }
});

test('malformed layout messages are ignored and never reach the backend', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    const before = server.calls.length;
    for (const message of [
      { type: 'layout' },
      { type: 'layout', nodes: [] },
      { type: 'layout', nodes: { nope: { x: 1, y: 2 } } },
      { type: 'layout', nodes: { 'instance:u': { x: 'a', y: 2 } } },
      { type: 'layout', logicBlocks: { x: { collapsed: true, x: 1, y: 2 } } },
      { type: 'layout', logicBlocks: { '7': { collapsed: 'yes', x: 1, y: 2 } } },
      { type: 'layout', logicBlocks: { '7': { collapsed: true, x: 1 } } },
      { type: 'layout', nodes: { 'instance:u': { x: 1, y: 2 } }, logicBlocks: [] },
    ]) {
      panel.receive(message);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.calls.length, before, 'no request is sent');
    assert.equal(server.calls.filter((call) => call.method === 'PUT').length, 0);
    assert.equal(panel.webview.posted.filter((message) => message.type === 'status').length, 0);
  } finally {
    restore();
  }
});

test('a group message asks for a name and creates the logic block with parent and members', async () => {
  const { fake, server, restore } = extensionOf({ inputValues: ['front'] });
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    panel.receive({
      type: 'group',
      parent: null,
      members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }],
    });
    await waitFor(() => fake.opened.some((entry) => entry.kind === 'input'), 'the name prompt opens');
    const prompt = fake.opened.filter((entry) => entry.kind === 'input').at(-1);
    assert.equal(prompt.title, 'Live Schematic: new logic block');
    assert.equal(prompt.prompt, 'Logic block name');
    assert.equal(typeof prompt.validateInput, 'function');
    assert.equal(prompt.validateInput(''), 'Enter a logic block name.');
    assert.equal(prompt.validateInput('front'), undefined);
    await waitFor(() => server.calls.some((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/modules/top/logic-blocks'), 'the create request');
    const create = server.calls.find((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/modules/top/logic-blocks');
    assert.equal(create.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(create.body), {
      name: 'front',
      parent: null,
      members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }],
    });
    await waitFor(() => panel.webview.posted.some((message) => message.type === 'render' && message.graph.logic_blocks?.some((block) => block.name === 'front')), 'the reloaded render');
    const render = panel.webview.posted.filter((message) => message.type === 'render').at(-1);
    assert.deepEqual(render.graph.logic_blocks, [{
      id: 100,
      name: 'front',
      parent_id: null,
      members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }],
    }]);
    assert.equal(fake.errors.length, 0);
  } finally {
    restore();
  }
});

test('cancelling the logic block name prompt sends no request', async () => {
  const { fake, server, restore } = extensionOf({ inputValues: [undefined] });
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    const before = server.calls.length;
    panel.receive({ type: 'group', parent: null, members: [{ kind: 'instance', name: 'u_named' }] });
    await waitFor(() => fake.opened.some((entry) => entry.kind === 'input'), 'the prompt opens');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.calls.length, before);
    assert.equal(fake.errors.length, 0);
    assert.equal(panel.webview.posted.filter((message) => message.type === 'render').length, 1);
  } finally {
    restore();
  }
});

test('a failed logic block create reports the backend error to the user', async () => {
  const { fake, server, restore } = extensionOf({ inputValues: ['dup'] });
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    server.failures['POST /api/modules/top/logic-blocks'] = { status: 409, body: { error: 'logic block already exists' } };
    const before = graphRequests(server, 'top').length;
    panel.receive({ type: 'group', parent: null, members: [] });
    await waitFor(() => fake.errors.length === 1, 'the create failure is shown');
    assert.match(fake.errors[0], /HTTP 409: logic block already exists/);
    assert.equal(graphRequests(server, 'top').length, before, 'a failed create does not reload the graph');
  } finally {
    restore();
  }
});

test('a rename message prompts with the current name, patches it and reloads', async () => {
  const { fake, server, graphs, restore } = extensionOf({ inputValues: ['renamed'] });
  try {
    graphs.top.logic_blocks = [{ id: 7, name: 'old', parent_id: null, members: [] }];
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    panel.receive({ type: 'rename', id: 7, current: 'old' });
    await waitFor(() => fake.opened.some((entry) => entry.kind === 'input'), 'the rename prompt opens');
    const prompt = fake.opened.filter((entry) => entry.kind === 'input').at(-1);
    assert.equal(prompt.title, 'Live Schematic: rename logic block');
    assert.equal(prompt.prompt, 'New logic block name');
    assert.equal(prompt.value, 'old');
    assert.equal(prompt.validateInput(' '), 'Enter a logic block name.');
    await waitFor(() => server.calls.some((call) => call.method === 'PATCH' && new URL(call.url).pathname === '/api/modules/top/logic-blocks/7'), 'the patch request');
    const patch = server.calls.find((call) => call.method === 'PATCH' && new URL(call.url).pathname === '/api/modules/top/logic-blocks/7');
    assert.equal(patch.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(patch.body), { name: 'renamed' });
    await waitFor(() => panel.webview.posted.some((message) => message.type === 'render' && message.graph.logic_blocks?.some((block) => block.id === 7 && block.name === 'renamed')), 'the render with the new name');
    assert.equal(fake.errors.length, 0);
  } finally {
    restore();
  }
});

test('cancelling a rename sends no request and a failed rename shows an error', async () => {
  const cancelled = extensionOf({ inputValues: [undefined] });
  try {
    cancelled.graphs.top.logic_blocks = [{ id: 7, name: 'old', parent_id: null, members: [] }];
    await cancelled.fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(cancelled.fake);
    const before = cancelled.server.calls.length;
    panel.receive({ type: 'rename', id: 7, current: 'old' });
    await waitFor(() => cancelled.fake.opened.some((entry) => entry.kind === 'input'), 'the rename prompt opens');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelled.server.calls.length, before);
    assert.equal(cancelled.fake.errors.length, 0);
  } finally {
    cancelled.restore();
  }

  const failed = extensionOf({ inputValues: ['new'] });
  try {
    failed.graphs.top.logic_blocks = [{ id: 7, name: 'old', parent_id: null, members: [] }];
    await failed.fake.run('liveSchematic.openPreview', 'top');
    failed.server.failures['PATCH /api/modules/top/logic-blocks/7'] = { status: 500, body: { error: 'database is locked' } };
    const panel = panelOf(failed.fake);
    const before = graphRequests(failed.server, 'top').length;
    panel.receive({ type: 'rename', id: 7, current: 'old' });
    await waitFor(() => failed.fake.errors.length === 1, 'the rename failure is shown');
    assert.match(failed.fake.errors[0], /database is locked/);
    assert.equal(graphRequests(failed.server, 'top').length, before, 'a failed rename does not reload the graph');
  } finally {
    failed.restore();
  }
});

test('a remove-members message PUTs the remaining members and reloads without a prompt', async () => {
  const { fake, server, graphs, restore } = extensionOf();
  try {
    graphs.top.logic_blocks = [{
      id: 7,
      name: 'alpha',
      parent_id: null,
      members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }],
    }];
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    const before = server.calls.length;
    const inputs = fake.opened.filter((entry) => entry.kind === 'input').length;
    panel.receive({ type: 'remove-members', owner: 7, members: [{ kind: 'instance', name: 'u_named' }], box: { x: 300, y: 404 } });
    await waitFor(() => panel.webview.posted.filter((message) => message.type === 'render').length === 2, 'the reloaded render');
    const fresh = server.calls.slice(before);
    assert.deepEqual(fresh.map((call) => `${call.method} ${new URL(call.url).pathname}`), [
      'GET /api/modules/top/logic-blocks',
      'PUT /api/modules/top/logic-blocks/7/members',
      'GET /api/modules/top',
      'GET /api/modules/leaf',
    ]);
    const put = fresh.find((call) => call.method === 'PUT');
    assert.deepEqual(JSON.parse(put.body), { members: [{ kind: 'block', name: 'b' }] });
    assert.equal(fake.opened.filter((entry) => entry.kind === 'input').length, inputs, 'remove-members uses no input box');
    const render = panel.webview.posted.filter((message) => message.type === 'render').at(-1);
    assert.deepEqual(render.graph.logic_blocks[0].members, [{ kind: 'block', name: 'b' }]);
    assert.equal(fake.errors.length, 0);
  } finally {
    restore();
  }
});

test('removing the last member with a box persists the logic block position and reloads', async () => {
  const { fake, server, graphs, restore } = extensionOf();
  try {
    graphs.top.logic_blocks = [{ id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'instance', name: 'u_named' }] }];
    const stored = {
      keep: 'yes',
      'liveSchematic.preview': { version: 1, notes: 'keep', nodes: { 'instance:old': { x: 4, y: 4 } } },
    };
    graphs.top.layout = stored;
    server.layouts.set('top', stored);
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    const before = server.calls.length;
    panel.receive({ type: 'remove-members', owner: 7, members: [{ kind: 'instance', name: 'u_named' }], box: { x: 300, y: 404 } });
    await waitFor(() => panel.webview.posted.filter((message) => message.type === 'render').length === 2, 'the reloaded render');
    const fresh = server.calls.slice(before);
    assert.deepEqual(fresh.map((call) => `${call.method} ${new URL(call.url).pathname}`), [
      'GET /api/modules/top/logic-blocks',
      'PUT /api/modules/top/logic-blocks/7/members',
      'GET /api/modules/top/layout',
      'PUT /api/modules/top/layout',
      'GET /api/modules/top',
      'GET /api/modules/leaf',
    ]);
    const putMembers = fresh.find((call) => call.method === 'PUT' && call.url.endsWith('/members'));
    assert.deepEqual(JSON.parse(putMembers.body), { members: [] });
    const putLayout = fresh.find((call) => call.method === 'PUT' && call.url.endsWith('/layout'));
    assert.deepEqual(JSON.parse(putLayout.body), {
      keep: 'yes',
      'liveSchematic.preview': {
        version: 1,
        notes: 'keep',
        nodes: { 'instance:old': { x: 4, y: 4 } },
        logicBlocks: { '7': { collapsed: false, x: 300, y: 404 } },
      },
    });
    const render = panel.webview.posted.filter((message) => message.type === 'render').at(-1);
    assert.deepEqual(render.layout.logicBlocks, { '7': { collapsed: false, x: 300, y: 404 } });
    assert.deepEqual(render.layout.nodes, { 'instance:old': { x: 4, y: 4 } });
    assert.ok(panel.webview.posted.some((message) => message.type === 'status' && message.text === 'Layout saved.'));
    assert.equal(fake.errors.length, 0);
  } finally {
    restore();
  }
});

test('malformed group, rename and remove messages are ignored without prompts or requests', async () => {
  const { fake, server, restore } = extensionOf();
  try {
    await fake.run('liveSchematic.openPreview', 'top');
    const panel = panelOf(fake);
    const before = server.calls.length;
    const inputs = fake.opened.filter((entry) => entry.kind === 'input').length;
    for (const message of [
      { type: 'group', parent: 'x', members: [] },
      { type: 'group', parent: null, members: [{ kind: 'instance' }] },
      { type: 'group', parent: null, members: [{ kind: 1, name: 'u' }] },
      { type: 'group', parent: null, members: 'x' },
      { type: 'rename', id: '7', current: 'old' },
      { type: 'rename', id: 7, current: 5 },
      { type: 'remove-members', owner: '7', members: [] },
      { type: 'remove-members', owner: 7, members: null },
      { type: 'remove-members', owner: 7, members: [{ kind: 'block', name: 'b' }], box: { x: 'a', y: 1 } },
      { type: 'remove-members', owner: 7, members: [{ kind: 'block', name: 'b' }], box: { x: 1 } },
    ]) {
      panel.receive(message);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.calls.length, before);
    assert.equal(fake.opened.filter((entry) => entry.kind === 'input').length, inputs);
    assert.equal(fake.errors.length, 0);
    assert.equal(panel.webview.posted.filter((message) => message.type === 'status').length, 0);
  } finally {
    restore();
  }
});
