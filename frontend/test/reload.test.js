'use strict';

// The explicit project refresh. POST /api/reload is a bare request answered
// with `{ changed }`; a preview reads its graph again only after that answer
// succeeds. Opening a preview, reloading it without the option, and reading the
// target graphs of child modules never rescan the project.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createClient } = require('../src/backend');
const { PreviewModel } = require('../src/preview');
const { fixture } = require('./helpers');

const GRAPHS = { top: fixture('top'), leaf: fixture('leaf') };

function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', headers: options.headers ?? {}, body: options.body, signal: options.signal });
    const answer = typeof answers === 'function'
      ? answers(url, options)
      : (answers[url] ?? answers.default ?? { status: 404, body: JSON.stringify({ error: 'not found' }) });
    if (answer instanceof Error) throw answer;
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)),
    };
  };
  return { fetch, calls };
}

function scriptedClient({ reloadProject } = {}) {
  const calls = [];
  const client = {
    async reloadProject(signal) {
      calls.push({ method: 'reloadProject', signal });
      return reloadProject ? reloadProject(signal) : { changed: false };
    },
    async getGraph(module, parameters = {}, signal) {
      calls.push({ method: 'getGraph', module, parameters: { ...parameters }, signal });
      if (!(module in GRAPHS)) throw Object.assign(new Error(`module not found: ${module}`), { name: 'BackendError', status: 404 });
      return structuredClone(GRAPHS[module]);
    },
  };
  return { client, calls };
}

function modelOf(client) {
  const messages = [];
  const model = new PreviewModel({
    client,
    onUpdate: (message) => messages.push(message),
    onStatus: () => {},
  });
  return { model, messages };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tickUntil(predicate, message) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

const label = (call) => (call.method === 'getGraph' ? `getGraph:${call.module}` : call.method);

test('client.reloadProject POSTs /api/reload with no parameters or body', async () => {
  const { fetch, calls } = fakeFetch({
    'http://127.0.0.1:8080/api/reload': { status: 200, body: { changed: true, ignored: 'field' } },
  });
  const backend = createClient({ baseUrl: 'http://127.0.0.1:8080', fetch });
  assert.deepEqual(await backend.reloadProject(), { changed: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8080/api/reload', 'no query and no module path');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(calls[0].headers, { accept: 'application/json' }, 'no content-type without a body');
});

test('client.reloadProject returns changed false as a successful answer', async () => {
  const { fetch } = fakeFetch({ default: { status: 200, body: { changed: false } } });
  const backend = createClient({ baseUrl: 'http://127.0.0.1:8080', fetch });
  assert.deepEqual(await backend.reloadProject(), { changed: false });
});

test('client.reloadProject rejects a 200 without a boolean changed field', async () => {
  const bodies = [{}, { changed: 'yes' }, { changed: 1 }, { changed: null }, { changed: [] }, null, [], '"ok"', ''];
  for (const body of bodies) {
    const { fetch, calls } = fakeFetch({ default: { status: 200, body } });
    const backend = createClient({ baseUrl: 'http://127.0.0.1:8080', fetch });
    await assert.rejects(backend.reloadProject(), (error) => {
      assert.equal(error.name, 'BackendError');
      assert.equal(error.status, 200);
      assert.equal(error.url, 'http://127.0.0.1:8080/api/reload');
      assert.match(error.message, /without a boolean changed field/);
      return true;
    }, `body ${JSON.stringify(body)} must be rejected`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
  }
});

test('client.reloadProject failures carry the status and backend diagnostic', async () => {
  const cases = [
    [422, { error: 'file list not found' }, /could not reload the project: file list not found/],
    [404, { error: 'no reload route' }, /answered HTTP 404: no reload route/],
    [500, { error: 'database is locked' }, /failed \(HTTP 500\): database is locked/],
  ];
  for (const [status, body, pattern] of cases) {
    const { fetch } = fakeFetch({ default: { status, body } });
    const backend = createClient({ baseUrl: 'http://127.0.0.1:8080', fetch });
    await assert.rejects(backend.reloadProject(), (error) => {
      assert.equal(error.name, 'BackendError');
      assert.equal(error.status, status);
      assert.equal(error.url, 'http://127.0.0.1:8080/api/reload');
      assert.match(error.message, pattern);
      return true;
    });
  }
});

test('client.reloadProject forwards its signal and reports a superseded request', async () => {
  const controller = new AbortController();
  const fetch = async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    controller.abort();
  });
  const backend = createClient({ baseUrl: 'http://127.0.0.1:1', fetch });
  await assert.rejects(backend.reloadProject(controller.signal), (error) => {
    assert.equal(error.name, 'BackendError');
    assert.equal(error.status, 0);
    assert.match(error.message, /Request superseded/);
    return true;
  });
});

test('opening a preview and a plain reload never rescan the project', async () => {
  const { client, calls } = scriptedClient();
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  assert.deepEqual(calls.map(label), ['getGraph:top', 'getGraph:leaf']);
  calls.length = 0;
  messages.length = 0;
  await model.reload();
  assert.deepEqual(calls.map(label), ['getGraph:top', 'getGraph:leaf']);
  assert.equal(calls.filter((call) => call.method === 'reloadProject').length, 0);
  assert.equal(messages.at(-1).type, 'render');
  assert.deepEqual(messages.at(-1).notices, []);
});

test('reload with reloadProject rescans once, then reads the graph and its targets', async () => {
  const { client, calls } = scriptedClient({ reloadProject: async () => ({ changed: true }) });
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  calls.length = 0;
  messages.length = 0;
  await model.reload({ reloadProject: true });
  assert.deepEqual(calls.map(label), ['reloadProject', 'getGraph:top', 'getGraph:leaf']);
  assert.deepEqual(messages.map((message) => message.type), ['busy', 'busy', 'render']);
  assert.match(messages[0].text, /Refreshing the project for top/);
  assert.equal(messages[1].text, 'Project files changed; loading top…');
  const render = messages.at(-1);
  assert.equal(render.graph.name, 'top');
  assert.deepEqual(render.targets.map((target) => target.name), ['leaf']);
  assert.equal(render.notices[0], 'Project files changed; the preview was refreshed.');
  assert.equal(model.phase, 'ready');
});

test('a successful rescan that changed nothing still reads the graph', async () => {
  const { client, calls } = scriptedClient({ reloadProject: async () => ({ changed: false }) });
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  calls.length = 0;
  messages.length = 0;
  await model.reload({ reloadProject: true });
  assert.equal(calls[0].method, 'reloadProject');
  assert.deepEqual(calls.map(label), ['reloadProject', 'getGraph:top', 'getGraph:leaf']);
  assert.deepEqual(messages.map((message) => message.type), ['busy', 'busy', 'render']);
  assert.equal(messages[1].text, 'No project files changed; loading top…');
  assert.equal(messages.at(-1).notices[0], 'No project files changed; the preview was refreshed.');
});

test('a failed rescan skips the graph and a later refresh recovers', async () => {
  let fail = true;
  const { client, calls } = scriptedClient({
    reloadProject: async () => {
      if (fail) throw Object.assign(new Error('The backend failed (HTTP 500): database is locked'), { name: 'BackendError', status: 500, url: 'http://127.0.0.1:8080/api/reload' });
      return { changed: false };
    },
  });
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  calls.length = 0;
  messages.length = 0;
  await model.reload({ reloadProject: true });
  assert.deepEqual(calls.map(label), ['reloadProject'], 'no graph is read after a failed rescan');
  assert.equal(model.phase, 'error');
  const error = messages.at(-1);
  assert.equal(error.type, 'error');
  assert.match(error.message, /database is locked/);
  assert.equal(error.url, 'http://127.0.0.1:8080/api/reload');
  fail = false;
  await model.reload({ reloadProject: true });
  assert.equal(model.phase, 'ready');
  assert.equal(messages.at(-1).type, 'render');
  assert.deepEqual(calls.filter((call) => call.method === 'getGraph').map((call) => call.module), ['top', 'leaf']);
});

test('a newer refresh aborts a pending rescan and discards its late answer', async () => {
  const first = deferred();
  let count = 0;
  const { client, calls } = scriptedClient({
    reloadProject: () => {
      count += 1;
      return count === 1 ? first.promise : Promise.resolve({ changed: false });
    },
  });
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  calls.length = 0;
  messages.length = 0;
  const stale = model.reload({ reloadProject: true });
  await tickUntil(() => calls.filter((call) => call.method === 'reloadProject').length === 1, 'the first rescan to start');
  const staleSignal = calls.find((call) => call.method === 'reloadProject').signal;
  assert.equal(staleSignal.aborted, false);
  const fresh = model.reload({ reloadProject: true });
  assert.equal(staleSignal.aborted, true, 'the superseded rescan is aborted');
  await fresh;
  assert.equal(model.phase, 'ready');
  const renders = messages.filter((message) => message.type === 'render').length;
  assert.equal(renders, 1);
  first.resolve({ changed: true });
  await stale;
  assert.equal(messages.filter((message) => message.type === 'render').length, renders, 'the late answer renders nothing');
  assert.deepEqual(calls.filter((call) => call.method === 'getGraph').map((call) => call.module), ['top', 'leaf'], 'the late answer reads no graph');
  assert.equal(calls.filter((call) => call.method === 'reloadProject').length, 2, 'each refresh sends its own rescan');
});

test('a plain load also supersedes a pending rescan without sending its own', async () => {
  const pending = deferred();
  let count = 0;
  const { client, calls } = scriptedClient({
    reloadProject: () => {
      count += 1;
      return pending.promise;
    },
  });
  const { model } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  calls.length = 0;
  const stale = model.reload({ reloadProject: true });
  await tickUntil(() => calls.some((call) => call.method === 'reloadProject'), 'the rescan to start');
  const staleSignal = calls.find((call) => call.method === 'reloadProject').signal;
  const fresh = model.reload();
  assert.equal(staleSignal.aborted, true);
  await fresh;
  assert.equal(model.phase, 'ready');
  pending.resolve({ changed: true });
  await stale;
  assert.equal(count, 1, 'the plain load did not rescan');
  assert.deepEqual(calls.filter((call) => call.method === 'getGraph').map((call) => call.module), ['top', 'leaf']);
});

test('dispose aborts a pending rescan and reads nothing more', async () => {
  const pending = deferred();
  const { client, calls } = scriptedClient({ reloadProject: () => pending.promise });
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  calls.length = 0;
  messages.length = 0;
  const run = model.reload({ reloadProject: true });
  await tickUntil(() => calls.some((call) => call.method === 'reloadProject'), 'the rescan to start');
  const signal = calls.find((call) => call.method === 'reloadProject').signal;
  model.dispose();
  assert.equal(signal.aborted, true);
  pending.resolve({ changed: true });
  await run;
  assert.equal(calls.filter((call) => call.method === 'getGraph').length, 0);
  assert.deepEqual(messages.map((message) => message.type), ['busy'], 'a disposed load reports neither error nor render');
});
