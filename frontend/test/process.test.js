'use strict';

// The extension-host path for the backend process this extension supervises.
// The process is spawned from an injected fake child (no real binary, no
// socket), and every case drives the extension exactly as a user's first
// preview does: through the fake `vscode`, with the command, the panel and the
// settings the desktop session would use.
//
// What is asserted is the process lifecycle: how the child is spawned, which
// port its Listening line selects, when it is reused, restarted or killed, and
// what the user is told when it cannot start. Failures must surface as an
// error message, never as a preview that waits forever.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { createVscode, loadExtension } = require('./fake-vscode');
const { fixture } = require('./helpers');
const { createHost } = require('../src/process');

const OPEN = 'liveSchematic.openPreview';

// Paths are absolute and never touched on disk: the `exists` dependency is
// injected, so the suite stays offline and leaves no files behind.
const WORKSPACE = path.join('/tmp', 'live-schematic-process-test');
const FILELIST = path.join(WORKSPACE, 'rtl.f');
const OTHER_FILELIST = path.join(WORKSPACE, 'other.f');
const DATABASE = path.join(WORKSPACE, 'state', 'index.db');
const OTHER_DATABASE = path.join(WORKSPACE, 'state', 'other.db');
const DATABASE_DIR = path.dirname(DATABASE);
const EXECUTABLE = '/opt/live-schematic/bin/live-schematic-backend';
const FIRST_PORT = 51337;
const SECOND_PORT = 51338;

// ---- the fake child -------------------------------------------------------

class FakeChild extends EventEmitter {
  constructor(command, args, spawnOptions, index) {
    super();
    this.command = command;
    this.args = args;
    this.spawnOptions = spawnOptions;
    this.index = index;
    this.pid = 4000 + index;
    // Real streams, so readline, `setEncoding` and `on('data')` all work as the
    // implementation would use them against a real child.
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    this.killed = false;
    this.signals = [];
    this.exitCode = null;
    this.kill = (signal) => {
      this.killed = true;
      this.signals.push(signal ?? 'SIGTERM');
      return true;
    };
  }

  // The line a ready backend prints after binding its port.
  listening(port) {
    this.stdout.push(`Listening on 127.0.0.1:${port}\n`);
  }

  writeStdout(text) {
    this.stdout.push(text);
  }

  writeStderr(text) {
    this.stderr.push(text);
  }

  // The end of the child: stdout and stderr are closed before the exit/close
  // pair, which is the order a real child_process produces.
  closed(code) {
    this.exitCode = code;
    this.stdout.push(null);
    this.stderr.push(null);
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

// A spawn fake. `behaviour(child, call)` runs on the next macrotask, after the
// implementation had the chance to attach its listeners in the spawn tick.
function createSpawn(behaviour) {
  const calls = [];
  const spawn = (command, args, spawnOptions = {}) => {
    const index = calls.length;
    const child = new FakeChild(command, args, spawnOptions, index);
    const call = { command, args, options: spawnOptions, child, index };
    calls.push(call);
    setImmediate(() => behaviour?.(child, call));
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

// ---- the fake backend the extension will request --------------------------

function backendServer(graphs) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', body: options.body });
    const target = new URL(url);
    const moduleName = decodeURIComponent(/\/api\/modules\/([^/]+)/.exec(target.pathname)?.[1] ?? '');
    if (target.pathname.endsWith('/source')) {
      const range = { file: 'rtl/top.sv', start_line: 1, end_line: 1 };
      return { ok: true, status: 200, text: async () => JSON.stringify(range) };
    }
    const body = target.pathname.endsWith('/layout') ? (options.method === 'PUT' ? { status: 'ok' } : null) : graphs[moduleName];
    if (!body) return { ok: false, status: 404, text: async () => JSON.stringify({ error: `module not found: ${moduleName}` }) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

// ---- harness --------------------------------------------------------------

function extensionWith({ spawn, exists = () => true, startupTimeoutMs = 15000, settings = {} } = {}) {
  const fake = createVscode({
    inputValues: ['top'],
    settings: { backendExecutable: EXECUTABLE, filelist: FILELIST, database: DATABASE, ...settings },
  });
  const graphs = { top: fixture('top'), leaf: fixture('leaf') };
  const server = backendServer(graphs);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = server.fetch;
  const extension = loadExtension(fake);
  extension.activate({ subscriptions: [] }, { spawn, exists, startupTimeoutMs });
  return {
    fake,
    extension,
    server,
    spawn,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

async function waitFor(predicate, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

// A promise that settles, or fails the test instead of hanging the suite. The
// "does not hang" cases are exactly the ones that would otherwise stall.
async function within(promise, message, timeoutMs = 10000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- spawn arguments, cwd and port ---------------------------------------

test('opening a preview spawns the configured backend with -f, the database and --port 0 in the filelist directory', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, restore } = extensionWith({ spawn });
  try {
    assert.equal(spawned.calls.length, 0, 'activation alone does not start the backend');
    await within(fake.run(OPEN), 'openPreview did not settle');
    assert.equal(fake.errors.length, 0, `the command must not fail: ${fake.errors.join(' | ')}`);
    assert.equal(spawned.calls.length, 1, 'exactly one backend process is spawned for the first preview');
    const call = spawned.calls[0];
    assert.equal(call.command, EXECUTABLE, 'the configured executable is spawned');
    assert.deepEqual(call.args, ['-f', FILELIST, DATABASE, '--port', '0'], 'the file list, database and an ephemeral port are passed');
    assert.equal(call.options.cwd, path.dirname(FILELIST), 'the backend runs in the filelist directory so relative includes resolve');
  } finally {
    restore();
  }
});

test('the graph request goes to the port printed on the Listening line', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, server, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview did not settle');
    assert.equal(fake.errors.length, 0, `the command must not fail: ${fake.errors.join(' | ')}`);
    assert.ok(server.calls.length > 0, 'the preview requested the graph');
    assert.equal(server.calls[0].url, `http://127.0.0.1:${FIRST_PORT}/api/modules/top`, 'the request uses the port from stdout');
  } finally {
    restore();
  }
});

test('a Listening line split across stdout chunks is still recognised', async () => {
  const spawn = createSpawn((child) => {
    // A real backend logs as it starts, so the port line is neither the first
    // line nor guaranteed to arrive in one chunk.
    child.writeStdout('indexing the file list\nListening on 127.0.0.1:51');
    setImmediate(() => child.writeStdout('337\n'));
  });
  const { fake, server, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview did not settle while the port was split across chunks');
    assert.equal(fake.errors.length, 0, `the command must not fail: ${fake.errors.join(' | ')}`);
    assert.equal(server.calls[0].url, `http://127.0.0.1:${FIRST_PORT}/api/modules/top`, 'a port split over two chunks is reassembled');
  } finally {
    restore();
  }
});

test('host forwards backend stdout and stderr to the log callback', async () => {
  const logs = [];
  const spawn = createSpawn((child) => {
    child.writeStdout('indexing the file list\n');
    setImmediate(() => {
      child.writeStderr('warning: skipped include\n');
      setImmediate(() => {
        // The ready line arrives in two chunks: each chunk is forwarded as it
        // arrives, and the line is still reassembled for the port.
        child.writeStdout('Listening on 127.0.0.1:');
        setImmediate(() => child.writeStdout(`${FIRST_PORT}\n`));
      });
    });
  });
  const host = createHost({ spawn, exists: () => true, log: (stream, text) => logs.push({ stream, text }) });
  try {
    const baseUrl = await within(host.url({ executable: EXECUTABLE, filelist: FILELIST, database: DATABASE }), 'the host never became ready');
    assert.equal(baseUrl, `http://127.0.0.1:${FIRST_PORT}`, 'the ready line split across chunks still selects the port');
    await waitFor(() => logs.length === 4, `expected four forwarded chunks, got ${JSON.stringify(logs)}`);
    assert.deepEqual(logs, [
      { stream: 'stdout', text: 'indexing the file list\n' },
      { stream: 'stderr', text: 'warning: skipped include\n' },
      { stream: 'stdout', text: 'Listening on 127.0.0.1:' },
      { stream: 'stdout', text: `${FIRST_PORT}\n` },
    ]);
  } finally {
    host.stop();
  }
});

test('a backend that fails to start still forwards its stderr to the output channel and reports it', async () => {
  const spawn = createSpawn((child) => {
    child.writeStderr('cannot read file list: missing\n');
    child.closed(1);
  });
  const { fake, restore } = extensionWith({ spawn, startupTimeoutMs: 1000 });
  try {
    await within(fake.run(OPEN), 'openPreview hung on a backend that exited before printing a port', 3000);
    assert.equal(fake.errors.length, 1, 'the failure is still reported to the user');
    assert.match(fake.errors[0], /cannot read file list: missing/, 'the startup diagnostic still carries the stderr text');
    const output = fake.outputChannels[0];
    assert.equal(output.name, 'Live Schematic Backend');
    assert.match(output.text, /\[stderr\] cannot read file list: missing\n/);
  } finally {
    restore();
  }
});

test('no request is sent before the backend reports its port', async () => {
  // Ready is one stdout line: until it arrives no request may be aimed at an
  // address that is not known yet.
  const spawn = createSpawn(() => {});
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn });
  try {
    const opened = fake.run(OPEN);
    await waitFor(() => spawned.calls.length === 1, 'the backend was never spawned');
    for (let index = 0; index < 20; ++index) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.calls.length, 0, 'no request goes out while the port is unknown');
    assert.equal(fake.panels.length, 0, 'the panel waits for a usable backend address');
    spawned.calls[0].child.listening(FIRST_PORT);
    await within(opened, 'openPreview did not settle after the port was reported');
    assert.equal(server.calls[0].url, `http://127.0.0.1:${FIRST_PORT}/api/modules/top`, 'once ready, the request uses the reported port');
  } finally {
    restore();
  }
});

// ---- reuse, restart and shutdown -----------------------------------------

test('a second preview in the same workspace reuses the running backend instead of spawning another', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn });
  try {
    // Another variant needs its own panel and therefore its own client: only a
    // host that remembers its process can avoid a second spawn here.
    await within(fake.run(OPEN, { module: 'top', parameters: {} }), 'the first openPreview did not settle');
    await within(fake.run(OPEN, { module: 'leaf', parameters: {} }), 'the second openPreview did not settle');
    assert.equal(fake.panels.length, 2, 'two variants are open');
    assert.equal(spawned.calls.length, 1, 'the running backend is reused, not spawned again');
    assert.equal(spawned.calls[0].child.killed, false, 'the running backend is not killed');
    assert.ok(server.calls.some((call) => call.url.endsWith('/api/modules/leaf')), 'the second preview loaded through the same backend');
    assert.equal(fake.errors.length, 0, `no command failed: ${fake.errors.join(' | ')}`);
  } finally {
    restore();
  }
});

test('opening a preview while the backend is still starting spawns only one process', async () => {
  const spawn = createSpawn((child) => {
    setTimeout(() => child.listening(FIRST_PORT), 50);
  });
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn });
  try {
    // Two variants asked for in the same tick, so both reach the host before
    // the first process reports its port.
    await within(
      Promise.all([fake.run(OPEN, { module: 'top', parameters: {} }), fake.run(OPEN, { module: 'leaf', parameters: {} })]),
      'a concurrent preview open did not settle',
    );
    assert.equal(spawned.calls.length, 1, 'a start in flight is shared, not duplicated');
    assert.equal(fake.errors.length, 0, `no command failed: ${fake.errors.join(' | ')}`);
    assert.ok(server.calls.filter((call) => call.url.includes(`:${FIRST_PORT}/`)).length >= 2, 'both previews loaded through the one backend');
  } finally {
    restore();
  }
});

test('changing liveSchematic.filelist kills the old backend and starts one with the new file list', async () => {
  const spawn = createSpawn((child, call) => child.listening(call.index === 0 ? FIRST_PORT : SECOND_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'the first openPreview did not settle');
    await waitFor(() => server.calls.some((call) => call.url.includes(`:${FIRST_PORT}/`)), 'the first backend was never used');
    fake.setSetting('filelist', OTHER_FILELIST);
    await waitFor(() => spawned.calls.length === 2, 'the backend was not restarted after liveSchematic.filelist changed');
    assert.equal(spawned.calls[0].child.killed, true, 'the process started with the old file list is killed');
    assert.deepEqual(spawned.calls[1].args, ['-f', OTHER_FILELIST, DATABASE, '--port', '0'], 'the new process gets the new file list');
    await waitFor(
      () => server.calls.some((call) => call.url.startsWith(`http://127.0.0.1:${SECOND_PORT}/api/modules/top`)),
      'the open preview did not reload against the new backend port',
    );
  } finally {
    restore();
  }
});

test('changing liveSchematic.database kills the old backend and starts one with the new database', async () => {
  const spawn = createSpawn((child, call) => child.listening(call.index === 0 ? FIRST_PORT : SECOND_PORT));
  const { fake, spawn: spawned, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'the first openPreview did not settle');
    fake.setSetting('database', OTHER_DATABASE);
    await waitFor(() => spawned.calls.length === 2, 'the backend was not restarted after liveSchematic.database changed');
    assert.equal(spawned.calls[0].child.killed, true, 'the process started with the old database is killed');
    assert.deepEqual(spawned.calls[1].args, ['-f', FILELIST, OTHER_DATABASE, '--port', '0'], 'the new process gets the new database');
  } finally {
    restore();
  }
});

test('changing liveSchematic.backendExecutable kills the old backend and starts the new executable', async () => {
  const otherExecutable = '/opt/live-schematic/bin/other-backend';
  const spawn = createSpawn((child, call) => child.listening(call.index === 0 ? FIRST_PORT : SECOND_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'the first openPreview did not settle');
    await waitFor(() => server.calls.some((call) => call.url.includes(`:${FIRST_PORT}/`)), 'the first backend was never used');
    fake.setSetting('backendExecutable', otherExecutable);
    await waitFor(() => spawned.calls.length === 2, 'the backend was not restarted after liveSchematic.backendExecutable changed');
    assert.equal(spawned.calls[0].child.killed, true, 'the process started with the old executable is killed');
    assert.equal(spawned.calls[1].command, otherExecutable, 'the new process gets the new executable');
    assert.deepEqual(spawned.calls[1].args, ['-f', FILELIST, DATABASE, '--port', '0'], 'the new process keeps the file list and database');
    await waitFor(
      () => server.calls.some((call) => call.url.startsWith(`http://127.0.0.1:${SECOND_PORT}/api/modules/top`)),
      'the open preview did not reload against the new backend port',
    );
  } finally {
    restore();
  }
});

test('re-selecting the same file list does not restart the running backend', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview did not settle');
    // A settings write that does not change the arguments reaches the same
    // configuration listener as a real change.
    fake.setSetting('filelist', FILELIST);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(spawned.calls.length, 1, 'the backend is reused when the file list is unchanged');
    assert.equal(spawned.calls[0].child.killed, false, 'the running backend is not killed');
    assert.equal(fake.errors.length, 0, `no command failed: ${fake.errors.join(' | ')}`);
  } finally {
    restore();
  }
});

test('changing an unrelated setting leaves the running backend alone', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview did not settle');
    fake.setSetting('requestTimeoutMs', 4000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(spawned.calls.length, 1, 'the backend is not restarted for a setting that cannot change its arguments');
    assert.equal(spawned.calls[0].child.killed, false, 'the running backend is not killed');
    assert.equal(fake.errors.length, 0, `no command failed: ${fake.errors.join(' | ')}`);
  } finally {
    restore();
  }
});

test('deactivate kills the spawned backend process', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, extension, spawn: spawned, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview did not settle');
    assert.equal(spawned.calls.length, 1, 'a backend process was started');
    extension.deactivate();
    assert.equal(spawned.calls[0].child.killed, true, 'deactivate closes the child process it started');
  } finally {
    restore();
  }
});

// ---- failure paths -------------------------------------------------------

test('a spawn ENOENT error is reported with the executable path and does not hang', async () => {
  const spawn = createSpawn((child) => {
    // The error itself is deliberately terse: only the extension knows which
    // executable it asked for, so the message must add that path.
    const error = new Error('spawn ENOENT');
    error.code = 'ENOENT';
    child.emit('error', error);
  });
  const { fake, server, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview hung on a spawn that never started', 3000);
    assert.equal(fake.panels.length, 0, 'no preview is shown for a backend that never started');
    assert.equal(fake.errors.length, 1, 'the failure is reported to the user once');
    assert.ok(fake.errors[0].includes(EXECUTABLE), `the message names the executable path: ${fake.errors[0]}`);
    assert.match(fake.errors[0], /spawn ENOENT/, `the message carries the spawn error: ${fake.errors[0]}`);
    assert.equal(server.calls.length, 0, 'no request is sent to a backend that does not exist');
  } finally {
    restore();
  }
});

test('a backend that exits with a non-zero code before Listening is reported with its stderr text', async () => {
  const stderrText = `cannot read file list: ${FILELIST}: No such file or directory`;
  const spawn = createSpawn((child) => {
    // The backend writes one line, but it may arrive in more than one chunk.
    child.writeStderr('cannot read file list: ');
    child.writeStderr(`${FILELIST}: No such file or directory\n`);
    child.closed(1);
  });
  const { fake, server, restore } = extensionWith({ spawn });
  try {
    await within(fake.run(OPEN), 'openPreview hung on a backend that exited before printing a port', 3000);
    assert.equal(fake.panels.length, 0, 'no preview is shown for a backend that exited');
    assert.equal(fake.errors.length, 1, 'the early exit is reported once, not once per exit event');
    assert.match(fake.errors[0], /exit/i, `the message says the backend exited rather than becoming ready: ${fake.errors[0]}`);
    assert.ok(fake.errors[0].includes(stderrText), `the message carries the whole stderr line: ${fake.errors[0]}`);
    assert.match(fake.errors[0], /code 1/i, `the message carries the exit code: ${fake.errors[0]}`);
    assert.equal(server.calls.length, 0, 'no request is sent to a backend that never listened');
  } finally {
    restore();
  }
});

test('a backend that never prints the Listening line times out with the stderr text instead of hanging', async () => {
  const spawn = createSpawn((child) => child.writeStderr('initialising the index\n'));
  const { fake, server, restore } = extensionWith({ spawn, startupTimeoutMs: 40 });
  try {
    await within(fake.run(OPEN), 'openPreview hung waiting for a port that never arrives', 5000);
    assert.equal(fake.panels.length, 0, 'no preview is shown for a backend that never became ready');
    assert.equal(fake.errors.length, 1, 'the timeout is reported to the user once');
    assert.match(fake.errors[0], /did not report a listening port/i, `the message says no port was reported: ${fake.errors[0]}`);
    assert.match(fake.errors[0], /40/, `the message names the timeout: ${fake.errors[0]}`);
    assert.match(fake.errors[0], /initialising the index/, `the message carries whatever the backend printed: ${fake.errors[0]}`);
    assert.equal(server.calls.length, 0, 'no request is sent to a backend that never listened');
  } finally {
    restore();
  }
});

test('a missing filelist is reported with its path and no process is started', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn, exists: (candidate) => candidate !== FILELIST });
  try {
    await within(fake.run(OPEN), 'openPreview hung on a missing file list');
    assert.equal(spawned.calls.length, 0, 'nothing is spawned before the file list is validated');
    assert.equal(fake.panels.length, 0, 'no preview is shown for a configuration that cannot work');
    assert.equal(fake.errors.length, 1, 'the missing file list is reported to the user');
    assert.ok(fake.errors[0].includes(FILELIST), `the message names the missing file list: ${fake.errors[0]}`);
    assert.match(fake.errors[0], /does not exist/);
    assert.equal(server.calls.length, 0, 'no request is sent');
  } finally {
    restore();
  }
});

test('an unset filelist is reported and no process is started', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn, settings: { filelist: '' } });
  try {
    await within(fake.run(OPEN), 'openPreview hung on an unset file list');
    assert.equal(spawned.calls.length, 0, 'nothing is spawned without a file list');
    assert.equal(fake.panels.length, 0, 'no preview is shown for a configuration that cannot work');
    assert.equal(fake.errors.length, 1, 'the unset file list is reported to the user');
    assert.match(fake.errors[0], /liveSchematic\.filelist is not set/);
    assert.equal(server.calls.length, 0, 'no request is sent');
  } finally {
    restore();
  }
});

test('an unset database is reported and no process is started', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn, settings: { database: '' } });
  try {
    await within(fake.run(OPEN), 'openPreview hung on an unset database');
    assert.equal(spawned.calls.length, 0, 'nothing is spawned without a database');
    assert.equal(fake.panels.length, 0, 'no preview is shown for a configuration that cannot work');
    assert.equal(fake.errors.length, 1, 'the unset database is reported to the user');
    assert.match(fake.errors[0], /liveSchematic\.database is not set/);
    assert.equal(server.calls.length, 0, 'no request is sent');
  } finally {
    restore();
  }
});

test('a missing executable path is reported with its path and no process is started', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({ spawn, exists: (candidate) => candidate !== EXECUTABLE });
  try {
    await within(fake.run(OPEN), 'openPreview hung on a missing executable');
    assert.equal(spawned.calls.length, 0, 'nothing is spawned before the executable is validated');
    assert.equal(fake.panels.length, 0, 'no preview is shown for a configuration that cannot work');
    assert.equal(fake.errors.length, 1, 'the missing executable is reported to the user');
    assert.ok(fake.errors[0].includes(EXECUTABLE), `the message names the missing executable: ${fake.errors[0]}`);
    assert.match(fake.errors[0], /does not exist/);
    assert.equal(server.calls.length, 0, 'no request is sent');
  } finally {
    restore();
  }
});

test('a missing database directory is reported with its path and no process is started', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, restore } = extensionWith({ spawn, exists: (candidate) => candidate !== DATABASE_DIR });
  try {
    await within(fake.run(OPEN), 'openPreview hung on a missing database directory');
    assert.equal(spawned.calls.length, 0, 'nothing is spawned before the database directory is validated');
    assert.equal(fake.panels.length, 0, 'no preview is shown for a configuration that cannot work');
    assert.equal(fake.errors.length, 1, 'the missing database directory is reported to the user');
    assert.ok(fake.errors[0].includes(DATABASE_DIR), `the message names the missing directory: ${fake.errors[0]}`);
  } finally {
    restore();
  }
});

test('a preview opened after the missing file list is fixed starts the backend', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  let filelistExists = false;
  const { fake, spawn: spawned, server, restore } = extensionWith({
    spawn,
    exists: (candidate) => (candidate === FILELIST ? filelistExists : true),
  });
  try {
    await within(fake.run(OPEN, { module: 'top', parameters: {} }), 'the failing openPreview did not settle');
    assert.equal(spawned.calls.length, 0, 'the first open refuses to spawn');
    assert.equal(fake.errors.length, 1, 'the first open reports the missing file list');
    // The user creates the file list and tries again: a past failure must not
    // be remembered as a dead configuration.
    filelistExists = true;
    await within(fake.run(OPEN, { module: 'top', parameters: {} }), 'the second openPreview did not settle');
    assert.equal(spawned.calls.length, 1, 'the retry starts the backend once the file list exists');
    assert.equal(fake.errors.length, 1, 'the retry adds no new error');
    assert.ok(server.calls.some((call) => call.url === `http://127.0.0.1:${FIRST_PORT}/api/modules/top`), 'the retry loads through the started backend');
  } finally {
    restore();
  }
});

test('deactivate while the backend is still starting kills the child it spawned', async () => {
  // No Listening line ever arrives, so deactivate runs against a start that is
  // still in flight.
  const spawn = createSpawn(() => {});
  const { fake, extension, spawn: spawned, restore } = extensionWith({ spawn, startupTimeoutMs: 5000 });
  try {
    const started = fake.run(OPEN);
    await waitFor(() => spawned.calls.length === 1, 'the backend was never spawned');
    extension.deactivate();
    assert.equal(spawned.calls[0].child.killed, true, 'deactivate kills a child even before it reports a port');
    // The command may settle either way, but it must not stay pending forever.
    await within(started.then(() => undefined, () => undefined), 'openPreview stayed pending after deactivate');
  } finally {
    restore();
  }
});

// ---- no external URL fallback ---------------------------------------------

test('without backendExecutable the removed backendUrl is not used and the missing setting is reported', async () => {
  const spawn = createSpawn((child) => child.listening(FIRST_PORT));
  const { fake, spawn: spawned, server, restore } = extensionWith({
    spawn,
    settings: { backendExecutable: '', filelist: FILELIST, database: DATABASE, backendUrl: 'http://example.test:7777' },
  });
  try {
    await within(fake.run(OPEN), 'openPreview did not settle');
    assert.equal(spawned.calls.length, 0, 'no process is spawned when no executable is configured');
    assert.equal(fake.panels.length, 0, 'no preview is shown for an incomplete configuration');
    assert.equal(fake.errors.length, 1, 'the missing executable is reported to the user');
    assert.match(fake.errors[0], /liveSchematic\.backendExecutable is not set/);
    assert.equal(server.calls.length, 0, 'no request is sent to the removed backendUrl setting');
  } finally {
    restore();
  }
});
