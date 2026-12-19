'use strict';

// The request layer: URLs, variants, errors and timeouts, all without a socket.
// The fake fetch records what backend.js asked for and answers with a canned
// Response, so these tests say exactly what would go over the wire.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createClient, modulePath, normalizeBaseUrl, segment, variantQuery } = require('../src/backend');

function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', headers: options.headers ?? {}, body: options.body, signal: options.signal });
    const answer = answers[url] ?? answers.default ?? { status: 404, body: JSON.stringify({ error: 'not found' }) };
    if (answer instanceof Error) throw answer;
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      text: async () => (typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)),
    };
  };
  return { fetch, calls };
}

function client(answers, options = {}) {
  const fake = fakeFetch(answers);
  return { backend: createClient({ baseUrl: 'http://127.0.0.1:8080', fetch: fake.fetch, ...options }), calls: fake.calls };
}

test('URLs: module, variant and instance source', async () => {
  const { backend, calls } = client({
    'http://127.0.0.1:8080/api/modules/leaf': { status: 200, body: { name: 'leaf' } },
    'http://127.0.0.1:8080/api/modules/leaf?W=4': { status: 200, body: { name: 'leaf' } },
  });
  await backend.getGraph('leaf', {});
  assert.equal(calls[0].url, 'http://127.0.0.1:8080/api/modules/leaf');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].headers.accept, 'application/json');
  assert.equal(calls[0].body, undefined);
  await assert.rejects(backend.getGraph('leaf', { W: '4', N: 'a b&c' }), /was not found/);
  assert.equal(calls[1].url, 'http://127.0.0.1:8080/api/modules/leaf?W=4&N=a+b%26c');
});

test('URLs: a hierarchical instance name is one encoded segment', async () => {
  assert.equal(segment('g[0].u'), 'g%5B0%5D.u');
  const { backend, calls } = client({ default: { status: 200, body: { file: 'rtl/gen.sv', start_line: 5, end_line: 5 } } });
  await backend.getInstanceSource('arrtop', 'g[0].u');
  assert.equal(calls[0].url, 'http://127.0.0.1:8080/api/modules/arrtop/instances/g%5B0%5D.u/source');
  await backend.getInstanceSource('arrtop', 'outer[1].inner[0].nested');
  assert.equal(calls[1].url, 'http://127.0.0.1:8080/api/modules/arrtop/instances/outer%5B1%5D.inner%5B0%5D.nested/source');
});

test('URLs: base URL normalization and module names', () => {
  assert.equal(normalizeBaseUrl(' http://127.0.0.1:8080/ '), 'http://127.0.0.1:8080');
  assert.equal(normalizeBaseUrl('https://host:9443/base/'), 'https://host:9443/base');
  assert.throws(() => normalizeBaseUrl('127.0.0.1:8080'), (error) => {
    assert.match(error.message, /not a URL/);
    assert.doesNotMatch(error.message, /backendUrl/);
    return true;
  });
  assert.throws(() => normalizeBaseUrl('ftp://host'), (error) => {
    assert.match(error.message, /must be http or https/);
    assert.doesNotMatch(error.message, /backendUrl/);
    return true;
  });
  assert.equal(modulePath('Aligner'), '/api/modules/Aligner');
  for (const bad of ['', 'a b', 'a/b', '../x', 'a?b', 'a#b', null, 42]) assert.throws(() => modulePath(bad), /not a module name/);
  assert.equal(variantQuery({}), '');
  assert.equal(variantQuery({ A: '1', B: 'x y' }), '?A=1&B=x+y');
});

test('layout document: read, write, and the body is the document', async () => {
  const { backend, calls } = client({
    'http://127.0.0.1:8080/api/modules/par/layout?W=4': { status: 200, body: { version: 1, names: { x: 1 } } },
    default: { status: 200, body: { status: 'ok' } },
  });
  const stored = await backend.getLayout('par', { W: '4' });
  assert.deepEqual(stored, { version: 1, names: { x: 1 } });
  assert.equal(calls[0].url, 'http://127.0.0.1:8080/api/modules/par/layout?W=4');
  const document = { 'liveSchematic.preview': { version: 1, nodes: { 'instance:u': { x: 10, y: 20 } } }, other: 'kept' };
  await backend.putLayout('par', { W: '4' }, document);
  assert.equal(calls[1].url, 'http://127.0.0.1:8080/api/modules/par/layout?W=4');
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[1].body), document);
});

test('layout document: a null document reads as null and is sent as null', async () => {
  const { backend, calls } = client({ default: { status: 200, body: 'null' } });
  assert.equal(await backend.getLayout('leaf'), null);
  await backend.putLayout('leaf', {}, null);
  assert.equal(calls[1].body, 'null');
});

test('errors: the status and the backend diagnostic decide the message', async () => {
  const cases = [
    [404, { error: 'module not found: nope' }, /Module "nope" was not found/],
    [404, { error: 'module variant not found: leaf' }, /leaf has no published \(W=4\) variant/],
    [400, { error: 'unknown module parameter: W' }, /rejected the request: unknown module parameter: W/],
    [422, { error: 'syntax error at line 3' }, /could not analyse "leaf": syntax error at line 3/],
    [500, { error: 'database is locked' }, /failed \(HTTP 500\): database is locked/],
    [503, {}, /failed \(HTTP 503\)/],
    [409, { error: 'logic block already exists' }, /answered HTTP 409: logic block already exists/],
  ];
  for (const [status, body, pattern] of cases) {
    const { backend } = client({ default: { status, body } });
    const diagnostic = body.error ?? '';
    const module = diagnostic === 'module not found: nope' ? 'nope' : 'leaf';
    await assert.rejects(backend.getGraph(module, diagnostic.startsWith('module variant') ? { W: '4' } : {}, undefined), (error) => {
      assert.match(error.message, pattern);
      assert.equal(error.status, status);
      assert.equal(error.name, 'BackendError');
      return true;
    });
  }
});

test('errors: a non-object body is reported for both success and failure', async () => {
  const { backend } = client({ default: { status: 200, body: '<html>' } });
  await assert.rejects(backend.getGraph('leaf'), /not JSON/);
  const { backend: failing } = client({ default: { status: 500, body: 'oops' } });
  await assert.rejects(failing.getGraph('leaf'), /not JSON/);
});

test('errors: an unreachable backend names the address and the cause', async () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8080'), { code: 'ECONNREFUSED' });
  const { backend } = client({ default: Object.assign(new TypeError('fetch failed'), { cause }) });
  await assert.rejects(backend.getGraph('leaf'), (error) => {
    assert.equal(error.status, 0);
    assert.match(error.message, /Cannot reach the Live Schematic backend at http:\/\/127\.0\.0\.1:8080 \(ECONNREFUSED\)/);
    assert.doesNotMatch(error.message, /backendUrl/);
    assert.equal(error.url, 'http://127.0.0.1:8080/api/modules/leaf');
    return true;
  });
});

test('errors: a timeout is the client\'s own deadline', async () => {
  const fetch = async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  });
  const backend = createClient({ baseUrl: 'http://127.0.0.1:1', fetch, timeoutMs: 20 });
  await assert.rejects(backend.getGraph('leaf'), (error) => {
    assert.equal(error.status, 0);
    assert.match(error.message, /No answer from the backend within 20 ms/);
    return true;
  });
});

test('errors: an aborted request is not reported as a backend failure', async () => {
  const controller = new AbortController();
  const fetch = async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    controller.abort();
  });
  const backend = createClient({ baseUrl: 'http://127.0.0.1:1', fetch });
  await assert.rejects(backend.getGraph('leaf', {}, controller.signal), /Request superseded/);
});
