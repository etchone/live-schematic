'use strict';

// The preview model's layout queue and logic-block operations, driven with a
// scripted backend. Nothing here touches `vscode`: the model decides which
// requests run, in which order, and what state survives a failure or a
// read-only document.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PreviewModel } = require('../src/preview');
const { KEY } = require('../src/layout');
const { fixture, fail } = require('./helpers');

const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function scriptedClient(options = {}) {
  const calls = [];
  const failures = options.failures ?? {};
  const hooks = options.hooks ?? {};
  const graphs = options.graphs ?? { top: fixture('top'), leaf: fixture('leaf') };
  const state = {
    graphs,
    layout: options.layout === undefined ? null : clone(options.layout),
    failures,
    writes: [],
    nextBlockId: 100,
  };
  const check = (method, module) => {
    if (Object.prototype.hasOwnProperty.call(failures, `${method}:${module}`)) throw failures[`${method}:${module}`];
  };
  const blocksOf = (module) => {
    if (!state.graphs[module]) throw fail(404, `module not found: ${module}`);
    if (!Array.isArray(state.graphs[module].logic_blocks)) state.graphs[module].logic_blocks = [];
    return state.graphs[module].logic_blocks;
  };
  const findBlock = (module, id) => {
    const block = blocksOf(module).find((candidate) => String(candidate.id) === String(id));
    if (!block) throw fail(404, `logic block not found: ${id}`);
    return block;
  };
  const client = {
    async getGraph(module, parameters = {}, signal) {
      calls.push({ method: 'getGraph', module, parameters: { ...parameters }, signal });
      check('getGraph', module);
      if (!(module in state.graphs)) throw fail(404, `module not found: ${module}`);
      return clone(state.graphs[module]);
    },
    async getLayout(module, parameters = {}) {
      calls.push({ method: 'getLayout', module, parameters: { ...parameters } });
      check('getLayout', module);
      if (hooks.getLayout) await hooks.getLayout(module);
      return clone(state.layout);
    },
    async putLayout(module, parameters, document) {
      calls.push({ method: 'putLayout', module, parameters: { ...parameters }, document: clone(document) });
      check('putLayout', module);
      if (hooks.putLayout) await hooks.putLayout(module, document);
      state.layout = clone(document);
      state.writes.push(clone(document));
      if (state.graphs[module]) state.graphs[module].layout = clone(document);
      return { status: 'ok' };
    },
    async getLogicBlocks(module, parameters = {}) {
      calls.push({ method: 'getLogicBlocks', module, parameters: { ...parameters } });
      check('getLogicBlocks', module);
      if (hooks.getLogicBlocks) await hooks.getLogicBlocks(module);
      return clone({ logic_blocks: blocksOf(module) });
    },
    async createLogicBlock(module, parameters, block) {
      calls.push({ method: 'createLogicBlock', module, parameters: { ...parameters }, body: clone(block) });
      check('createLogicBlock', module);
      if (hooks.createLogicBlock) await hooks.createLogicBlock(module, block);
      const created = {
        id: state.nextBlockId++,
        name: block.name,
        parent_id: block.parent ?? null,
        members: clone(block.members ?? []),
      };
      blocksOf(module).push(created);
      return clone(created);
    },
    async updateLogicBlock(module, block, parameters, changes) {
      calls.push({ method: 'updateLogicBlock', module, block, parameters: { ...parameters }, changes: clone(changes) });
      check('updateLogicBlock', module);
      if (hooks.updateLogicBlock) await hooks.updateLogicBlock(module, block, changes);
      const found = findBlock(module, block);
      if (changes && typeof changes.name === 'string') found.name = changes.name;
      return clone(found);
    },
    async putLogicBlockMembers(module, block, parameters, body) {
      calls.push({ method: 'putLogicBlockMembers', module, block, parameters: { ...parameters }, body: clone(body) });
      check('putLogicBlockMembers', module);
      if (hooks.putLogicBlockMembers) await hooks.putLogicBlockMembers(module, block, body);
      const found = findBlock(module, block);
      found.members = clone(body?.members ?? []);
      return clone(found);
    },
  };
  return { client, calls, state, failures, hooks };
}

function modelOf(client) {
  const messages = [];
  const statuses = [];
  const model = new PreviewModel({
    client,
    onUpdate: (message) => messages.push(message),
    onStatus: (text) => statuses.push(text),
  });
  return { model, messages, statuses };
}

async function openModel(client, request = { module: 'top', parameters: {} }) {
  const session = modelOf(client);
  await session.model.open(request);
  return session;
}

async function tickUntil(predicate, message) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

const graphWithLayout = (graph, layout) => ({ ...graph, layout });

test('a graph without a logic_blocks list is rejected instead of rendered', async () => {
  const graph = fixture('top');
  delete graph.logic_blocks;
  const { client } = scriptedClient({ graphs: { top: graph, leaf: fixture('leaf') } });
  const { model, messages } = modelOf(client);
  await model.open({ module: 'top', parameters: {} });
  assert.equal(model.phase, 'error');
  assert.equal(messages.some((message) => message.type === 'render'), false);
  const error = messages.at(-1);
  assert.equal(error.type, 'error');
  assert.match(error.message, /has no logic_blocks list/);
});

test('saveLayout reads the latest document, merges nodes and logic blocks, and writes the whole document', async () => {
  const stored = {
    description: 'keep',
    [KEY]: {
      version: 1,
      notes: 'keep',
      nodes: { 'instance:old': { x: 4, y: 4 } },
      logicBlocks: { '7': { collapsed: true, x: 100, y: 204 } },
    },
  };
  const { client, calls, state } = scriptedClient({ layout: stored });
  const { model, statuses } = await openModel(client, { module: 'top', parameters: { W: '4' } });
  calls.length = 0;
  statuses.length = 0;
  const result = await model.saveLayout({
    nodes: { 'instance:new': { x: 240, y: 160 } },
    logicBlocks: { '8': { collapsed: false, x: 100, y: 200 } },
  });
  assert.deepEqual(result, { written: true });
  assert.deepEqual(calls.map((call) => call.method), ['getLayout', 'putLayout']);
  assert.deepEqual(calls[0].parameters, { W: '4' });
  assert.deepEqual(calls[1].parameters, { W: '4' });
  assert.deepEqual(state.writes, [{
    description: 'keep',
    [KEY]: {
      version: 1,
      notes: 'keep',
      nodes: { 'instance:old': { x: 4, y: 4 }, 'instance:new': { x: 244, y: 164 } },
      logicBlocks: {
        '7': { collapsed: true, x: 100, y: 204 },
        '8': { collapsed: false, x: 100, y: 204 },
      },
    },
  }]);
  assert.equal(statuses.at(-1), 'Layout saved.');
  assert.deepEqual(model.layout.nodes, { 'instance:old': { x: 4, y: 4 }, 'instance:new': { x: 244, y: 164 } });
  assert.deepEqual(model.layout.logicBlocks, {
    '7': { collapsed: true, x: 100, y: 204 },
    '8': { collapsed: false, x: 100, y: 204 },
  });
  assert.equal(model.layout.foreign, false);
});

test('layout saves are serialized and every save starts from the latest committed document', async () => {
  const { client, calls, state, hooks } = scriptedClient({ layout: null });
  const { model, statuses } = await openModel(client);
  calls.length = 0;
  statuses.length = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let first = true;
  hooks.putLayout = async () => {
    if (!first) return;
    first = false;
    await gate;
  };
  const firstSave = model.saveLayout({ nodes: { 'instance:a': { x: 4, y: 4 } } });
  const secondSave = model.saveLayout({ nodes: { 'instance:b': { x: 12, y: 12 } } });
  await tickUntil(() => calls.filter((call) => call.method === 'putLayout').length === 1, 'the first save to reach PUT');
  assert.equal(calls.filter((call) => call.method === 'getLayout').length, 1, 'the second save waits for the first');
  assert.equal(calls.filter((call) => call.method === 'putLayout').length, 1);
  assert.equal(state.writes.length, 0, 'the first PUT has not finished yet');
  release();
  const results = await Promise.all([firstSave, secondSave]);
  assert.deepEqual(results, [{ written: true }, { written: true }]);
  assert.deepEqual(calls.map((call) => call.method), ['getLayout', 'putLayout', 'getLayout', 'putLayout']);
  assert.deepEqual(state.writes[0][KEY].nodes, { 'instance:a': { x: 4, y: 4 } });
  assert.deepEqual(state.writes[1][KEY].nodes, { 'instance:a': { x: 4, y: 4 }, 'instance:b': { x: 12, y: 12 } });
  assert.deepEqual(statuses, ['Layout saved.', 'Layout saved.']);
});

test('a failed layout save leaves the previous model state and reports no success', async () => {
  const loaded = graphWithLayout(fixture('top'), {
    [KEY]: {
      version: 1,
      nodes: { 'instance:old': { x: 4, y: 4 } },
      logicBlocks: { '7': { collapsed: true, x: 100, y: 204 } },
    },
  });
  for (const method of ['getLayout', 'putLayout']) {
    const failures = { [`${method}:top`]: fail(500, 'database is locked') };
    const { client, calls, state } = scriptedClient({
      graphs: { top: structuredClone(loaded), leaf: fixture('leaf') },
      layout: null,
      failures,
    });
    const { model, statuses } = await openModel(client);
    assert.equal(model.layout.nodes['instance:old'].x, 4);
    assert.equal(model.layout.logicBlocks['7'].collapsed, true);
    calls.length = 0;
    statuses.length = 0;
    const result = await model.savePosition('instance:new', 100, 100);
    assert.deepEqual(result, { written: false }, `${method} failure reports not written`);
    assert.deepEqual(calls.map((call) => call.method), method === 'getLayout' ? ['getLayout'] : ['getLayout', 'putLayout']);
    assert.match(statuses.at(-1), /^Layout not saved: .*database is locked/);
    assert.equal(state.writes.length, 0);
    assert.deepEqual(model.layout.nodes, { 'instance:old': { x: 4, y: 4 } }, `${method} failure does not add the moved node`);
    assert.deepEqual(model.layout.logicBlocks, { '7': { collapsed: true, x: 100, y: 204 } });
    // The queue recovers once the backend answers again.
    delete failures[`${method}:top`];
    const retried = await model.savePosition('instance:new', 100, 100);
    assert.deepEqual(retried, { written: true }, `${method} failure does not poison the queue`);
    assert.equal(state.writes.length, 1);
  }
});

test('a foreign layout is never read for saving, never written, and announces read-only', async () => {
  const foreign = { [KEY]: { version: 2, nodes: { 'instance:old': { x: 4, y: 4 } } } };
  const { client, calls, state } = scriptedClient({
    graphs: { top: graphWithLayout(fixture('top'), foreign), leaf: fixture('leaf') },
    layout: foreign,
  });
  const { model, statuses } = await openModel(client);
  assert.equal(model.layout.foreign, true);
  calls.length = 0;
  statuses.length = 0;
  const result = await model.saveLayout({ nodes: { 'instance:x': { x: 100, y: 100 } }, logicBlocks: { '7': { collapsed: true, x: 100, y: 100 } } });
  assert.deepEqual(result, { written: false });
  assert.deepEqual(calls, [], 'a foreign layout sends neither GET layout nor PUT');
  assert.equal(state.writes.length, 0);
  assert.equal(statuses.at(-1), 'Layout not saved: the stored layout document is read-only.');
  assert.equal(model.layout.foreign, true);
});

test('a stored document that turns foreign between load and save stays untouched', async () => {
  const ours = {
    other: 'kept',
    [KEY]: { version: 1, nodes: { 'instance:old': { x: 4, y: 4 } } },
  };
  const foreign = { [KEY]: { version: 2, nodes: {} }, other: 'not overwritten' };
  const { client, calls, state } = scriptedClient({
    graphs: { top: graphWithLayout(fixture('top'), ours), leaf: fixture('leaf') },
    layout: foreign,
  });
  const { model, statuses } = await openModel(client);
  assert.equal(model.layout.foreign, false);
  calls.length = 0;
  statuses.length = 0;
  const result = await model.savePosition('instance:new', 100, 100);
  assert.deepEqual(result, { written: false });
  assert.deepEqual(calls.map((call) => call.method), ['getLayout'], 'no PUT is sent once the latest document is foreign');
  assert.equal(state.writes.length, 0);
  assert.deepEqual(state.layout, foreign);
  assert.equal(model.layout.foreign, true);
  assert.equal(model.layout.reason, 'unsupported liveSchematic.preview version 2');
  assert.match(statuses.at(-1), /^Layout not saved: unsupported liveSchematic\.preview version 2\.$/);
});

test('createLogicBlock posts name, parent and members, then reloads the graph; failure keeps state', async () => {
  const { client, calls, state, failures } = scriptedClient();
  const { model, messages } = await openModel(client);
  calls.length = 0;
  messages.length = 0;
  const block = await model.createLogicBlock({
    name: 'front',
    parent: 7,
    members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }],
  });
  assert.equal(block.id, 100);
  assert.equal(block.name, 'front');
  assert.equal(block.parent_id, 7);
  assert.deepEqual(block.members, [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }]);
  const createCall = calls.find((call) => call.method === 'createLogicBlock');
  assert.equal(createCall.module, 'top');
  assert.deepEqual(createCall.parameters, {});
  assert.deepEqual(createCall.body, {
    name: 'front',
    parent: 7,
    members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }],
  });
  assert.deepEqual(calls.map((call) => call.method), ['createLogicBlock', 'getGraph', 'getGraph']);
  const render = messages.at(-1);
  assert.equal(render.type, 'render');
  assert.deepEqual(render.graph.logic_blocks, [{ id: 100, name: 'front', parent_id: 7, members: [{ kind: 'instance', name: 'u_named' }, { kind: 'block', name: 'b' }] }]);

  failures['createLogicBlock:top'] = fail(409, 'logic block already exists');
  const last = model.last;
  calls.length = 0;
  messages.length = 0;
  await assert.rejects(model.createLogicBlock({ name: 'dup', parent: null, members: [] }), /logic block already exists/);
  assert.deepEqual(calls.map((call) => call.method), ['createLogicBlock'], 'a failed create does not reload');
  assert.equal(model.last, last, 'the last rendered state is preserved');
  assert.equal(model.phase, 'ready');
  assert.deepEqual(messages, []);
  delete failures['createLogicBlock:top'];
  const after = await model.createLogicBlock({ name: 'after', parent: null, members: [] });
  assert.equal(after.name, 'after', 'the queue still runs after a rejected work item');
});

test('renameLogicBlock patches { name } and reloads; failure keeps state', async () => {
  const graph = fixture('top');
  graph.logic_blocks = [{ id: 7, name: 'old', parent_id: null, members: [] }];
  const { client, calls, failures } = scriptedClient({ graphs: { top: graph, leaf: fixture('leaf') } });
  const { model, messages } = await openModel(client);
  calls.length = 0;
  messages.length = 0;
  const renamed = await model.renameLogicBlock(7, 'renamed');
  assert.equal(renamed, true);
  assert.deepEqual(calls.map((call) => call.method), ['updateLogicBlock', 'getGraph', 'getGraph']);
  const call = calls[0];
  assert.equal(call.module, 'top');
  assert.equal(call.block, 7);
  assert.deepEqual(call.parameters, {});
  assert.deepEqual(call.changes, { name: 'renamed' });
  const render = messages.at(-1);
  assert.equal(render.graph.logic_blocks[0].name, 'renamed');

  failures['updateLogicBlock:top'] = fail(404, 'logic block not found: 7');
  const last = model.last;
  calls.length = 0;
  messages.length = 0;
  await assert.rejects(model.renameLogicBlock(7, 'again'), /logic block not found/);
  assert.deepEqual(calls.map((call) => call.method), ['updateLogicBlock'], 'a failed rename does not reload');
  assert.equal(model.last, last);
  assert.equal(model.phase, 'ready');
  assert.deepEqual(messages, []);
});

test('removeLogicBlockMembers reads the latest list, validates, PUTs the remaining members and reloads', async () => {
  const graph = fixture('top');
  graph.logic_blocks = [
    { id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'block', name: 'fa' }, { kind: 'block', name: 'fb' }] },
  ];
  const { client, calls, state } = scriptedClient({ graphs: { top: graph, leaf: fixture('leaf') } });
  const { model, messages, statuses } = await openModel(client);
  calls.length = 0;
  messages.length = 0;
  statuses.length = 0;
  const result = await model.removeLogicBlockMembers({
    owner: 7,
    members: [{ kind: 'block', name: 'fa' }],
    box: { x: 300, y: 404 },
  });
  assert.equal(result, true);
  assert.deepEqual(calls.map((call) => call.method), ['getLogicBlocks', 'putLogicBlockMembers', 'getGraph', 'getGraph']);
  const put = calls.find((call) => call.method === 'putLogicBlockMembers');
  assert.equal(put.module, 'top');
  assert.equal(put.block, 7);
  assert.deepEqual(put.parameters, {});
  assert.deepEqual(put.body, { members: [{ kind: 'block', name: 'fb' }] });
  assert.equal(state.writes.length, 0, 'remaining members mean no layout write');
  assert.deepEqual(statuses, []);
  const render = messages.at(-1);
  assert.equal(render.type, 'render');
  assert.deepEqual(render.graph.logic_blocks[0].members, [{ kind: 'block', name: 'fb' }]);
});

test('removing the last member with a box stores the logic block position after reloading', async () => {
  const graph = fixture('top');
  graph.logic_blocks = [{ id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'instance', name: 'u_named' }] }];
  const stored = {
    keep: 'yes',
    [KEY]: { version: 1, notes: 'keep', nodes: { 'instance:old': { x: 4, y: 4 } } },
  };
  graph.layout = stored;
  const { client, calls, state } = scriptedClient({ graphs: { top: graph, leaf: fixture('leaf') }, layout: stored });
  const { model, messages, statuses } = await openModel(client);
  calls.length = 0;
  messages.length = 0;
  statuses.length = 0;
  const result = await model.removeLogicBlockMembers({
    owner: 7,
    members: [{ kind: 'instance', name: 'u_named' }],
    box: { x: 300, y: 404 },
  });
  assert.equal(result, true);
  assert.deepEqual(calls.map((call) => call.method), ['getLogicBlocks', 'putLogicBlockMembers', 'getLayout', 'putLayout', 'getGraph', 'getGraph']);
  assert.deepEqual(calls.find((call) => call.method === 'putLogicBlockMembers').body, { members: [] });
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.writes[0], {
    keep: 'yes',
    [KEY]: {
      version: 1,
      notes: 'keep',
      nodes: { 'instance:old': { x: 4, y: 4 } },
      logicBlocks: { '7': { collapsed: false, x: 300, y: 404 } },
    },
  });
  assert.equal(statuses.includes('Layout saved.'), true);
  const render = messages.at(-1);
  assert.equal(render.type, 'render');
  assert.deepEqual(render.layout.logicBlocks, { '7': { collapsed: false, x: 300, y: 404 } });
  assert.deepEqual(render.layout.nodes, { 'instance:old': { x: 4, y: 4 } });
});

test('removing the last member without a box or with a foreign layout does not write the layout', async () => {
  const graph = fixture('top');
  graph.logic_blocks = [{ id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'block', name: 'fa' }] }];
  const plain = scriptedClient({ graphs: { top: structuredClone(graph), leaf: fixture('leaf') } });
  const first = await openModel(plain.client);
  plain.calls.length = 0;
  first.statuses.length = 0;
  await first.model.removeLogicBlockMembers({ owner: 7, members: [{ kind: 'block', name: 'fa' }] });
  assert.deepEqual(plain.calls.map((call) => call.method), ['getLogicBlocks', 'putLogicBlockMembers', 'getGraph', 'getGraph']);
  assert.equal(plain.state.writes.length, 0);
  assert.deepEqual(first.statuses, []);

  const foreign = { [KEY]: { version: 2, nodes: {} } };
  const foreignGraph = structuredClone(graph);
  foreignGraph.layout = foreign;
  const readOnly = scriptedClient({ graphs: { top: foreignGraph, leaf: fixture('leaf') }, layout: foreign });
  const second = await openModel(readOnly.client);
  readOnly.calls.length = 0;
  second.statuses.length = 0;
  second.messages.length = 0;
  const result = await second.model.removeLogicBlockMembers({ owner: 7, members: [{ kind: 'block', name: 'fa' }], box: { x: 300, y: 404 } });
  assert.equal(result, true);
  assert.deepEqual(readOnly.calls.map((call) => call.method), ['getLogicBlocks', 'putLogicBlockMembers', 'getGraph', 'getGraph']);
  assert.equal(readOnly.state.writes.length, 0, 'a foreign layout is never written for the emptied block');
  assert.equal(second.statuses.at(-1), 'The logic block position was not saved: the stored layout document is read-only.');
  const render = second.messages.at(-1);
  assert.equal(render.type, 'render');
  assert.equal(render.layout.foreign, true);
});

test('removeLogicBlockMembers rejects a bad list, unknown owner or member, and a failed PUT without changing state', async () => {
  const graph = fixture('top');
  graph.logic_blocks = [{ id: 7, name: 'alpha', parent_id: null, members: [{ kind: 'block', name: 'fb' }] }];
  const { client, calls, state, failures } = scriptedClient({ graphs: { top: graph, leaf: fixture('leaf') } });
  const { model, messages, statuses } = await openModel(client);
  const last = model.last;
  calls.length = 0;
  messages.length = 0;
  statuses.length = 0;

  await assert.rejects(
    model.removeLogicBlockMembers({ owner: 7, members: [{ kind: 'block', name: 'fa' }], box: { x: 4, y: 4 } }),
    /has no member block "fa"/,
  );
  assert.deepEqual(calls.map((call) => call.method), ['getLogicBlocks']);
  assert.equal(state.writes.length, 0);

  calls.length = 0;
  await assert.rejects(
    model.removeLogicBlockMembers({ owner: 99, members: [{ kind: 'block', name: 'fb' }], box: { x: 4, y: 4 } }),
    /Logic block 99 was not found\./,
  );
  assert.deepEqual(calls.map((call) => call.method), ['getLogicBlocks']);

  calls.length = 0;
  const original = client.getLogicBlocks;
  client.getLogicBlocks = async (module, parameters) => {
    calls.push({ method: 'getLogicBlocks', module, parameters });
    return { logic_blocks: null };
  };
  await assert.rejects(
    model.removeLogicBlockMembers({ owner: 7, members: [{ kind: 'block', name: 'fb' }], box: { x: 4, y: 4 } }),
    /did not answer with a logic block list/,
  );
  assert.deepEqual(calls.map((call) => call.method), ['getLogicBlocks']);
  client.getLogicBlocks = original;

  calls.length = 0;
  failures['putLogicBlockMembers:top'] = fail(500, 'database is locked');
  await assert.rejects(
    model.removeLogicBlockMembers({ owner: 7, members: [{ kind: 'block', name: 'fb' }], box: { x: 4, y: 4 } }),
    /database is locked/,
  );
  assert.deepEqual(calls.map((call) => call.method), ['getLogicBlocks', 'putLogicBlockMembers']);
  assert.equal(state.writes.length, 0);
  assert.equal(model.last, last, 'no reload or render replaced the previous state');
  assert.equal(model.phase, 'ready');
  assert.deepEqual(messages, [], 'no render was sent for the rejected removals');
  assert.deepEqual(statuses, [], 'no layout status was sent for the rejected removals');
  assert.deepEqual(state.graphs.top.logic_blocks[0].members, [{ kind: 'block', name: 'fb' }]);
});

