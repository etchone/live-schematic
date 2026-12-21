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

test('URLs: source endpoints encode kind names and carry variant parameters', async () => {
  const range = { file: 'rtl/leaf.sv', start_line: 3, end_line: 4 };
  const { backend, calls } = client({ default: { status: 200, body: range } });
  const cases = [
    ['getSource', ['mod[0]', { W: '4', N: 'a b&c=d' }], '/api/modules/mod%5B0%5D/source?W=4&N=a+b%26c%3Dd'],
    ['getInstanceSource', ['arrtop', 'g[0].u', { W: '4' }], '/api/modules/arrtop/instances/g%5B0%5D.u/source?W=4'],
    ['getPortSource', ['arrtop', 'p[0]', { W: '4' }], '/api/modules/arrtop/ports/p%5B0%5D/source?W=4'],
    ['getNetSource', ['arrtop', 'n[1].bus', { W: '4', N: 'x y' }], '/api/modules/arrtop/nets/n%5B1%5D.bus/source?W=4&N=x+y'],
    ['getBlockSource', ['arrtop', 'always@42', { W: '4' }], '/api/modules/arrtop/blocks/always%4042/source?W=4'],
  ];
  for (const [method, args, suffix] of cases) {
    const result = await backend[method](...args);
    assert.deepEqual(result, range, `${method} returns the parsed range`);
    const call = calls.at(-1);
    assert.equal(call.url, `http://127.0.0.1:8080${suffix}`, method);
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.accept, 'application/json');
    assert.equal(call.body, undefined);
  }
  assert.equal(calls.length, cases.length);
});

test('URLs: source endpoints with no parameters have no query string', async () => {
  const { backend, calls } = client({ default: { status: 200, body: { file: 'rtl/top.sv', start_line: 1, end_line: 1 } } });
  const cases = [
    ['getSource', ['leaf'], '/api/modules/leaf/source'],
    ['getInstanceSource', ['leaf', 'u'], '/api/modules/leaf/instances/u/source'],
    ['getPortSource', ['leaf', 'din'], '/api/modules/leaf/ports/din/source'],
    ['getNetSource', ['leaf', 'din'], '/api/modules/leaf/nets/din/source'],
    ['getBlockSource', ['leaf', 'always@1'], '/api/modules/leaf/blocks/always%401/source'],
  ];
  for (const [method, args, suffix] of cases) {
    await backend[method](...args);
    assert.equal(calls.at(-1).url, `http://127.0.0.1:8080${suffix}`, `${method} with default parameters`);
    await backend[method](...args, {});
    assert.equal(calls.at(-1).url, `http://127.0.0.1:8080${suffix}`, `${method} with empty parameters`);
  }
  assert.equal(calls.length, cases.length * 2);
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
  assert.equal(variantQuery({ N: 'a b&c=d', P: '[0].x' }), '?N=a+b%26c%3Dd&P=%5B0%5D.x');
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

test('errors: source endpoints report status, diagnostic and URL', async () => {
  const cases = [
    ['getSource', ['nope'], '/api/modules/nope/source'],
    ['getInstanceSource', ['nope', 'u'], '/api/modules/nope/instances/u/source'],
    ['getPortSource', ['nope', 'p'], '/api/modules/nope/ports/p/source'],
    ['getNetSource', ['nope', 'n'], '/api/modules/nope/nets/n/source'],
    ['getBlockSource', ['nope', 'b'], '/api/modules/nope/blocks/b/source'],
  ];
  for (const [method, args, suffix] of cases) {
    const { backend } = client({ default: { status: 404, body: { error: 'module not found: nope' } } });
    await assert.rejects(backend[method](...args), (error) => {
      assert.equal(error.name, 'BackendError');
      assert.equal(error.status, 404);
      assert.equal(error.url, `http://127.0.0.1:8080${suffix}`);
      assert.match(error.message, /Module "nope" was not found/);
      return true;
    }, method);
  }
  const { backend } = client({ default: { status: 500, body: { error: 'database is locked' } } });
  await assert.rejects(backend.getPortSource('leaf', 'din', { W: '4' }), (error) => {
    assert.equal(error.name, 'BackendError');
    assert.equal(error.status, 500);
    assert.equal(error.url, 'http://127.0.0.1:8080/api/modules/leaf/ports/din/source?W=4');
    assert.match(error.message, /failed \(HTTP 500\): database is locked/);
    return true;
  });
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

test('errors: source requests forward the signal and report a superseded request', async () => {
  const requests = [
    (backend, signal) => backend.getSource('leaf', {}, signal),
    (backend, signal) => backend.getInstanceSource('leaf', 'u', {}, signal),
    (backend, signal) => backend.getPortSource('leaf', 'p', {}, signal),
    (backend, signal) => backend.getNetSource('leaf', 'n', {}, signal),
    (backend, signal) => backend.getBlockSource('leaf', 'b', {}, signal),
  ];
  for (const request of requests) {
    const controller = new AbortController();
    const fetch = async (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      controller.abort();
    });
    const backend = createClient({ baseUrl: 'http://127.0.0.1:1', fetch });
    await assert.rejects(request(backend, controller.signal), /Request superseded/);
  }
});

test('logic block endpoints: GET/POST/PATCH/DELETE/PUT members carry variants, encoded ids and bodies', async () => {
  const { backend, calls } = client({ default: { status: 200, body: { ok: true } } });
  const members = { members: [{ kind: 'instance', name: 'u' }, { kind: 'block', name: 'b' }] };
  const created = { name: 'front', parent: 7, members: members.members };
  const changes = { name: 'renamed' };

  assert.deepEqual(await backend.getLogicBlocks('mod[0]', { W: '4' }), { ok: true });
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:8080/api/modules/mod%5B0%5D/logic-blocks?W=4');
  assert.equal(calls.at(-1).method, 'GET');
  assert.equal(calls.at(-1).headers.accept, 'application/json');
  assert.equal(calls.at(-1).headers['content-type'], undefined);
  assert.equal(calls.at(-1).body, undefined);

  assert.deepEqual(await backend.createLogicBlock('mod[0]', { W: '4' }, created), { ok: true });
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:8080/api/modules/mod%5B0%5D/logic-blocks?W=4');
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls.at(-1).body), created);

  assert.deepEqual(await backend.updateLogicBlock('top', 'g[0]/x y', { N: 'a b' }, changes), { ok: true });
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:8080/api/modules/top/logic-blocks/g%5B0%5D%2Fx%20y?N=a+b');
  assert.equal(calls.at(-1).method, 'PATCH');
  assert.equal(calls.at(-1).headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls.at(-1).body), changes);

  assert.deepEqual(await backend.putLogicBlockMembers('top', '7', { W: '4' }, members), { ok: true });
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:8080/api/modules/top/logic-blocks/7/members?W=4');
  assert.equal(calls.at(-1).method, 'PUT');
  assert.equal(calls.at(-1).headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls.at(-1).body), members);

  assert.deepEqual(await backend.deleteLogicBlock('top', '7', { W: '4' }), { ok: true });
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:8080/api/modules/top/logic-blocks/7?W=4');
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(calls.at(-1).headers['content-type'], undefined);
  assert.equal(calls.at(-1).body, undefined);
});

test('logic block endpoints without parameters have no query string', async () => {
  const { backend, calls } = client({ default: { status: 200, body: {} } });
  const cases = [
    ['getLogicBlocks', ['leaf'], '/api/modules/leaf/logic-blocks'],
    ['getLogicBlocks', ['leaf', {}], '/api/modules/leaf/logic-blocks'],
    ['createLogicBlock', ['leaf', undefined, { name: 'x', parent: null, members: [] }], '/api/modules/leaf/logic-blocks'],
    ['updateLogicBlock', ['leaf', 7, undefined, { name: 'y' }], '/api/modules/leaf/logic-blocks/7'],
    ['putLogicBlockMembers', ['leaf', 7, undefined, { members: [] }], '/api/modules/leaf/logic-blocks/7/members'],
    ['deleteLogicBlock', ['leaf', 7, undefined], '/api/modules/leaf/logic-blocks/7'],
    ['deleteLogicBlock', ['leaf', 7, {}], '/api/modules/leaf/logic-blocks/7'],
  ];
  for (const [method, args, suffix] of cases) {
    await backend[method](...args);
    assert.equal(calls.at(-1).url, `http://127.0.0.1:8080${suffix}`, `${method} has no query without parameters`);
  }
  assert.equal(calls.length, cases.length);
});

test('logic block endpoint errors carry status, encoded URL and diagnostic', async () => {
  const cases = [
    ['createLogicBlock', ['top', { W: '4' }, { name: 'x', parent: null, members: [] }], 409, { error: 'logic block already exists' }, /answered HTTP 409: logic block already exists/, '/api/modules/top/logic-blocks?W=4'],
    ['getLogicBlocks', ['top', { W: '4' }], 500, { error: 'database is locked' }, /failed \(HTTP 500\): database is locked/, '/api/modules/top/logic-blocks?W=4'],
    ['updateLogicBlock', ['top', '7', { W: '4' }, { name: 'x' }], 400, { error: 'bad name' }, /rejected the request: bad name/, '/api/modules/top/logic-blocks/7?W=4'],
    ['putLogicBlockMembers', ['top', '7', {}, { members: [] }], 422, { error: 'unknown member' }, /could not analyse "top": unknown member/, '/api/modules/top/logic-blocks/7/members'],
    ['deleteLogicBlock', ['top', '7', {}], 404, { error: 'logic block not found: 7' }, /Module "top" was not found in this backend\./, '/api/modules/top/logic-blocks/7'],
  ];
  for (const [method, args, status, body, pattern, suffix] of cases) {
    const { backend } = client({ default: { status, body } });
    await assert.rejects(backend[method](...args), (error) => {
      assert.equal(error.name, 'BackendError');
      assert.equal(error.status, status);
      assert.equal(error.url, `http://127.0.0.1:8080${suffix}`);
      assert.match(error.message, pattern);
      return true;
    }, method);
  }
});

test('logic block endpoint bodies are sent null and variant values are not rewritten', async () => {
  const { backend, calls } = client({ default: { status: 200, body: { status: 'ok' } } });
  await backend.putLogicBlockMembers('top', '7', { P: 'a b&c=d' }, { members: [] });
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:8080/api/modules/top/logic-blocks/7/members?P=a+b%26c%3Dd');
  assert.deepEqual(JSON.parse(calls.at(-1).body), { members: [] });
  await backend.createLogicBlock('top', {}, null);
  assert.equal(calls.at(-1).body, 'null');
});
