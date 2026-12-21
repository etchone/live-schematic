'use strict';

// The preview page with logic blocks, multi-selection, the header buttons and
// overlap avoidance, executed against the real media/scene.js and media/ui.js
// in the document webview.js generates. The page's SVG DOM is the minimal fake
// from helpers.js, so every assertion reads the same elements a browser would
// draw.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPage, fixture } = require('./helpers');
const { documentFor } = require('../src/webview');
const { logicGraph, mixedGraph, twoBlockGraph, growthGraph, renderChangeGraphs } = require('./logic-fixtures');

function page({ kind = 'dark' } = {}) {
  const uri = (value) => ({ path: path.resolve(value), fsPath: path.resolve(value), toString() { return `file://${this.path}`; } });
  const webview = { asWebviewUri: (target) => target, cspSource: 'vscode-resource:' };
  const root = uri(path.resolve(__dirname, '..'));
  const document = documentFor(webview, (base, ...parts) => uri(path.join(base.path, ...parts)), root, { kind, title: 'Live Schematic: logic' });
  return { document, page: createPage({ html: document.html, kind }) };
}

const all = (node, out = []) => {
  for (const child of node.children) {
    if (child.nodeType !== 1) continue;
    out.push(child);
    all(child, out);
  }
  return out;
};
const classes = (node) => String(node.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
const hasClass = (node, value) => all(node).filter((element) => classes(element).includes(value));
const hasClassOn = (node, value) => classes(node).includes(value);
const byAttribute = (node, name, value) => all(node).filter((element) => element.getAttribute(name) === value);
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const GRID = 8;
const PHASE = 4;
const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;

const render = (target, graph, options = {}) => target.send({
  type: 'render',
  graph,
  targets: options.targets ?? [],
  layout: {
    nodes: {},
    logicBlocks: {},
    foreign: false,
    reason: 'empty',
    ...(options.layout ?? {}),
  },
  notices: options.notices ?? [],
});

const layoutMessages = (app) => plain(app.posted.filter((message) => message.type === 'layout'));
const sourceMessages = (app) => plain(app.posted.filter((message) => message.type === 'source'));
const groupMessages = (app) => plain(app.posted.filter((message) => message.type === 'group'));
const renameMessages = (app) => plain(app.posted.filter((message) => message.type === 'rename'));
const removeMessages = (app) => plain(app.posted.filter((message) => message.type === 'remove-members'));

const groupOf = (app, key) => byAttribute(app.$('diagram'), 'data-key', key)[0];
const bodyOf = (group) => all(group).find((element) => classes(element).includes('body'));
const bodyOfKey = (app, key) => {
  const group = groupOf(app, key);
  assert.ok(group, `${key} is drawn`);
  const body = bodyOf(group);
  assert.ok(body, `${key} has a body`);
  return body;
};
const clickKey = (app, key, modifiers = {}) => {
  app.window.dispatch('click', { target: bodyOfKey(app, key), ...modifiers });
};
const transformOf = (node) => {
  const match = /^translate\((-?[\d.]+) (-?[\d.]+)\)$/.exec(node.getAttribute('transform') ?? '');
  return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
};
const boxOfKey = (app, key) => {
  const group = groupOf(app, key);
  assert.ok(group, `${key} is drawn`);
  const body = bodyOf(group);
  const at = transformOf(group);
  assert.ok(body && at, `${key} has a transform and a body`);
  return {
    x: at.x + Number(body.getAttribute('x') ?? 0),
    y: at.y + Number(body.getAttribute('y') ?? 0),
    width: Number(body.getAttribute('width')),
    height: Number(body.getAttribute('height')),
  };
};
const inside = (outer, inner) => outer.x <= inner.x && outer.y <= inner.y
  && outer.x + outer.width >= inner.x + inner.width
  && outer.y + outer.height >= inner.y + inner.height;
const selectedKeys = (app) => all(app.$('diagram'))
  .filter((element) => element.getAttribute('data-key') !== null && classes(element).includes('selected'))
  .map((element) => element.getAttribute('data-key'));
const buttons = (app) => ({
  group: app.$('group-selection'),
  rename: app.$('rename-block'),
  remove: app.$('remove-members'),
});
const assertButtons = (app, expected) => {
  const found = buttons(app);
  for (const name of ['group', 'rename', 'remove']) {
    assert.equal(found[name].disabled, expected[name], `${name} button disabled is ${expected[name]}`);
    assert.equal(found[name].getAttribute('disabled') !== null, expected[name], `${name} button carries the disabled attribute`);
  }
};
const factsOf = (app) => all(app.$('inspect-facts'))
  .filter((element) => element.tagName === 'div')
  .map((pair) => {
    const children = all(pair);
    const dt = children.find((element) => element.tagName === 'dt');
    const dd = children.find((element) => element.tagName === 'dd');
    return [dt?.textContent ?? null, dd?.textContent ?? null];
  });
const factValue = (app, key) => factsOf(app).find(([name]) => name === key)?.[1] ?? null;
const pathOf = (segments) => segments.map(([from, to]) => `M${from.x} ${from.y}L${to.x} ${to.y}`).join('');
const wireLineOf = (app, net) => {
  const group = byAttribute(app.$('diagram'), 'data-net', net)[0];
  assert.ok(group, `net ${net} is drawn`);
  const line = all(group).find((element) => element.getAttribute('class') === 'wire-line');
  assert.ok(line, `net ${net} has a wire line`);
  return line;
};
const collapseButtonOf = (app, id) => {
  const button = byAttribute(app.$('diagram'), 'data-collapse', String(id))[0];
  assert.ok(button, `logic block ${id} has a collapse button`);
  return button;
};

const targets = () => [fixture('leaf')];

test('logic blocks draw expanded frames, nested children, empty placeholders and one collapse button', () => {
  const graph = logicGraph();
  const { page: app } = page();
  const layout = { nodes: {}, logicBlocks: { '11': { collapsed: false, x: 300, y: 404 } }, foreign: false, reason: 'ours' };
  render(app, graph, { layout });
  const expected = app.scene.buildLayout(graph, { fixed: {}, logicBlocks: layout.logicBlocks });
  const diagram = app.$('diagram');
  for (const id of [7, 10, 8]) {
    const block = expected.scene.logicBlocks.find((candidate) => candidate.id === id);
    const group = groupOf(app, `logicBlock:${id}`);
    assert.ok(group, `logicBlock:${id} is drawn`);
    assert.ok(hasClassOn(group, 'logic-block') && hasClassOn(group, 'expanded'), `logicBlock:${id} is an expanded logic block`);
    assert.equal(group.getAttribute('data-kind'), 'logicBlock');
    assert.deepEqual(transformOf(group), { x: block.x, y: block.y });
    const body = bodyOf(group);
    assert.equal(Number(body.getAttribute('width')), block.width);
    assert.equal(Number(body.getAttribute('height')), block.height);
    assert.ok(hasClassOn(body, 'frame-body'));
    const title = all(group).find((element) => element.getAttribute('class') === 'title');
    assert.equal(title.textContent, block.name);
    assert.equal(byAttribute(group, 'data-collapse', String(id)).length, 1, `logicBlock:${id} has one collapse button`);
    const button = collapseButtonOf(app, id);
    assert.equal(button.getAttribute('aria-label'), `Collapse logic block ${block.name}`);
    assert.equal(all(button).find((element) => element.getAttribute('class') === 'collapse-sign').textContent, '−');
    assert.equal(hasClass(group, 'port-dot').length, 0, `expanded logicBlock:${id} has no boundary pins`);
  }
  const emptyGroup = groupOf(app, 'logicBlock:11');
  assert.ok(emptyGroup, 'the empty placeholder is drawn');
  assert.deepEqual(transformOf(emptyGroup), { x: 300, y: 404 });
  assert.equal(Number(bodyOf(emptyGroup).getAttribute('width')), 176);
  assert.equal(Number(bodyOf(emptyGroup).getAttribute('height')), 32);
  assert.equal(all(emptyGroup).find((element) => element.getAttribute('class') === 'title').textContent, 'empty');
  assert.equal(collapseButtonOf(app, 11).getAttribute('aria-label'), 'Collapse logic block empty');

  const alphaBox = boxOfKey(app, 'logicBlock:7');
  const innerBox = boxOfKey(app, 'logicBlock:10');
  assert.ok(inside(alphaBox, innerBox), 'the parent frame encloses the child frame');
  assert.ok(inside(alphaBox, boxOfKey(app, 'block:fa')), 'the parent frame encloses its direct member');
  assert.ok(inside(innerBox, boxOfKey(app, 'block:fb')), 'the child frame encloses its member');
  assert.ok(onPhase(alphaBox.x) && onPhase(alphaBox.y));
  assert.equal(alphaBox.width % GRID, 0);
  assert.equal(alphaBox.height % GRID, 0);

  // Only the collapse button toggles; double-clicking the block body does
  // nothing, while double-clicking a member symbol still jumps to source.
  app.posted.length = 0;
  app.dblclick(bodyOf(groupOf(app, 'logicBlock:7')));
  assert.deepEqual(sourceMessages(app), [], 'double-clicking a logic block posts no source');
  assert.deepEqual(layoutMessages(app), [], 'double-clicking a logic block changes no layout');
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'expanded'), 'the block stays expanded');
  app.dblclick(bodyOfKey(app, 'block:fa'));
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'logic', kind: 'block', name: 'fa' }]);
});

test('collapsing hides members and internal wires behind boundary pins, and expanding restores them', () => {
  const graph = logicGraph();
  const { page: app } = page();
  render(app, graph);
  const diagram = app.$('diagram');
  const alphaGroup = groupOf(app, 'logicBlock:7');
  const original = transformOf(alphaGroup);
  assert.ok(original && hasClassOn(alphaGroup, 'expanded'));
  assert.ok(groupOf(app, 'block:fa') && groupOf(app, 'block:fb') && groupOf(app, 'logicBlock:10'));
  assert.ok(byAttribute(diagram, 'data-net', 'mid1')[0], 'the internal net is drawn while expanded');

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 7));
  const collapsedUpdates = layoutMessages(app);
  assert.equal(collapsedUpdates.length, 1, 'collapsing posts one layout update');
  assert.deepEqual(collapsedUpdates[0].logicBlocks, { '7': { collapsed: true, x: original.x, y: original.y } });
  assert.equal(collapsedUpdates[0].nodes, undefined, 'collapsing moves no node');
  assert.deepEqual(sourceMessages(app), [], 'collapsing posts no source message');
  assert.equal(app.$('status').textContent, 'Saving layout…');

  const expected = app.scene.buildLayout(graph, { fixed: {}, logicBlocks: { '7': { collapsed: true, x: original.x, y: original.y } } });
  const expectedAlpha = expected.scene.logicBlocks.find((candidate) => candidate.id === 7);
  const card = groupOf(app, 'logicBlock:7');
  assert.ok(card, 'the collapsed card is drawn');
  assert.ok(hasClassOn(card, 'collapsed') && hasClassOn(card, 'symbol'));
  assert.deepEqual(transformOf(card), { x: expectedAlpha.x, y: expectedAlpha.y });
  assert.equal(Number(bodyOf(card).getAttribute('width')), expectedAlpha.width);
  assert.equal(Number(bodyOf(card).getAttribute('height')), expectedAlpha.height);
  assert.equal(all(card).find((element) => element.getAttribute('class') === 'title').textContent, 'alpha');
  const button = collapseButtonOf(app, 7);
  assert.equal(button.getAttribute('aria-label'), 'Expand logic block alpha');
  assert.equal(all(button).find((element) => element.getAttribute('class') === 'collapse-sign').textContent, '+');
  assert.equal(hasClass(card, 'port-dot').length, entryPinCount(expectedAlpha), 'the card draws its boundary pins');
  const labels = all(card).filter((element) => element.getAttribute('class') === 'pin-label').map((element) => element.textContent);
  assert.deepEqual(labels, ['in1', 'out1']);
  assert.equal(groupOf(app, 'block:fa'), undefined, 'a hidden member is not drawn');
  assert.equal(groupOf(app, 'block:fb'), undefined, 'a hidden descendant is not drawn');
  assert.equal(groupOf(app, 'logicBlock:10'), undefined, 'a hidden child block is not drawn');
  assert.equal(byAttribute(diagram, 'data-net', 'mid1').length, 0, 'the internal net disappears');
  for (const entry of expected.routes) {
    assert.equal(wireLineOf(app, entry.net).getAttribute('d'), pathOf(entry.segments), `net ${entry.net} follows the collapsed boundary pins`);
  }

  app.posted.length = 0;
  app.dblclick(bodyOf(card));
  assert.deepEqual(sourceMessages(app), [], 'double-clicking the collapsed card posts no source');
  assert.deepEqual(layoutMessages(app), [], 'double-clicking the collapsed card changes no layout');
  app.dblclick(collapseButtonOf(app, 7));
  assert.deepEqual(sourceMessages(app), [], 'double-clicking the collapse button posts no source');
  assert.deepEqual(layoutMessages(app), [], 'double-clicking the collapse button changes no layout');
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'collapsed'), 'the block stays collapsed');

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 7));
  const expandedUpdates = layoutMessages(app);
  assert.equal(expandedUpdates.length, 1, 'expanding posts one layout update');
  assert.equal(expandedUpdates[0].logicBlocks['7'].collapsed, false);
  assert.equal(expandedUpdates[0].logicBlocks['7'].x, original.x);
  assert.equal(expandedUpdates[0].logicBlocks['7'].y, original.y);
  const expanded = groupOf(app, 'logicBlock:7');
  assert.ok(hasClassOn(expanded, 'expanded'));
  assert.ok(groupOf(app, 'block:fa') && groupOf(app, 'block:fb') && groupOf(app, 'logicBlock:10'), 'members return');
  assert.ok(byAttribute(diagram, 'data-net', 'mid1')[0], 'the internal net returns');
  assert.equal(collapseButtonOf(app, 7).getAttribute('aria-label'), 'Collapse logic block alpha');
});

function entryPinCount(block) {
  return block.inPins.length + block.outPins.length;
}

test('nested logic blocks collapse and expand independently', () => {
  const graph = logicGraph();
  const { page: app } = page();
  const layout = { nodes: {}, logicBlocks: { '10': { collapsed: true, x: 300, y: 404 } }, foreign: false, reason: 'ours' };
  render(app, graph, { layout });
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:10'), 'collapsed'));
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:10')), { x: 300, y: 404 });
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'expanded'));
  assert.ok(groupOf(app, 'block:fa'), 'the parent member is visible');
  assert.equal(groupOf(app, 'block:fb'), undefined, 'the collapsed child member is hidden');
  assert.ok(byAttribute(app.$('diagram'), 'data-net', 'mid1')[0], 'the crossing net is drawn to the child card');
  const alphaBox = boxOfKey(app, 'logicBlock:7');
  assert.ok(inside(alphaBox, boxOfKey(app, 'logicBlock:10')), 'the parent frame encloses the collapsed child');
  assert.ok(inside(alphaBox, boxOfKey(app, 'block:fa')));

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 7));
  let updates = layoutMessages(app);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].logicBlocks['7'].collapsed, true);
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'collapsed'));
  assert.equal(groupOf(app, 'logicBlock:10'), undefined, 'the child card is hidden under the collapsed parent');
  assert.equal(groupOf(app, 'block:fa'), undefined);
  assert.equal(byAttribute(app.$('diagram'), 'data-net', 'mid1').length, 0);

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 7));
  updates = layoutMessages(app);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].logicBlocks['7'].collapsed, false);
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'expanded'));
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:10'), 'collapsed'), 'the child stays collapsed');
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:10')), { x: 300, y: 404 });
  assert.ok(groupOf(app, 'block:fa'));
  assert.equal(groupOf(app, 'block:fb'), undefined);

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 10));
  updates = layoutMessages(app);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].logicBlocks['10'].collapsed, false);
  assert.equal(updates[0].logicBlocks['10'].x, 300);
  assert.equal(updates[0].logicBlocks['10'].y, 404);
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:10'), 'expanded'));
  assert.ok(groupOf(app, 'block:fb'), 'the child member returns only when the child expands');
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'expanded'));
  assert.ok(byAttribute(app.$('diagram'), 'data-net', 'mid1')[0]);
});

test('the inspector shows logic block facts without Go to source; multi-selection shows a count and hides it', () => {
  const graph = logicGraph();
  const { page: app } = page();
  render(app, graph);
  clickKey(app, 'logicBlock:7');
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('inspect-title').textContent, 'alpha');
  assert.deepEqual(plain(factsOf(app)), [
    ['Kind', 'logic block'],
    ['Parent', 'none'],
    ['Members', 'fa, inner'],
    ['Collapsed', 'false'],
  ]);
  assert.equal(factsOf(app).some(([key]) => key === 'Source'), false, 'a logic block has no Source fact');
  assert.equal(app.$('inspect-source').hidden, true, 'Go to source is hidden for a logic block');
  app.$('inspect-source').dispatch('click');
  assert.deepEqual(sourceMessages(app), [], 'a hidden source button cannot send a logic block source');

  clickKey(app, 'block:fa');
  assert.equal(app.$('inspect-title').textContent, 'fa');
  assert.equal(app.$('inspect-source').hidden, false, 'a member still offers Go to source');

  const collapsed = page();
  render(collapsed.page, graph, { layout: { nodes: {}, logicBlocks: { '10': { collapsed: true, x: 300, y: 404 } }, foreign: false, reason: 'ours' } });
  clickKey(collapsed.page, 'logicBlock:10');
  assert.equal(collapsed.page.$('inspect-title').textContent, 'inner');
  assert.equal(factValue(collapsed.page, 'Parent'), 'alpha');
  assert.equal(factValue(collapsed.page, 'Members'), 'fb');
  assert.equal(factValue(collapsed.page, 'Collapsed'), 'true');
  assert.equal(collapsed.page.$('inspect-source').hidden, true);

  const multi = page();
  render(multi.page, graph);
  clickKey(multi.page, 'block:fa');
  clickKey(multi.page, 'block:fb', { ctrlKey: true });
  assert.equal(multi.page.$('inspect-title').textContent, '2 selected');
  assert.deepEqual(plain(factsOf(multi.page)), [
    ['Selected', '2'],
    ['Objects', 'function block fa, function block fb'],
  ]);
  assert.equal(multi.page.$('inspect-source').hidden, true, 'Go to source is hidden for a multi-selection');
  multi.page.$('inspect-source').dispatch('click');
  assert.deepEqual(sourceMessages(multi.page), [], 'a hidden source button cannot send a multi-selection source');
  clickKey(multi.page, 'block:fa', { ctrlKey: true });
  assert.equal(multi.page.$('inspect-title').textContent, 'fb', 'toggling one object off returns to the single inspector');
  assert.equal(multi.page.$('inspect-source').hidden, false);
});

test('Ctrl/Meta click toggles only symbols and logic blocks; non-symbol targets and blank clicks follow the rules', () => {
  const graph = fixture('top');
  const { page: app } = page();
  render(app, graph, { targets: targets() });
  const diagram = app.$('diagram');
  assertButtons(app, { group: true, rename: true, remove: true });

  // A normal click selects one port row; Ctrl-clicking a symbol while a
  // non-symbol is selected replaces the selection with that single symbol.
  clickKey(app, 'port:stimulus');
  assert.equal(app.$('inspect-title').textContent, 'input port stimulus');
  assert.deepEqual(plain(selectedKeys(app)), ['port:stimulus']);
  assertButtons(app, { group: true, rename: true, remove: true });
  clickKey(app, 'instance:u_named', { ctrlKey: true });
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_named'], 'Ctrl on a symbol replaces a non-symbol selection');

  // Ctrl adds and removes symbols; Meta behaves like Ctrl.
  clickKey(app, 'instance:u_tail', { ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)).sort(), ['instance:u_named', 'instance:u_tail']);
  assert.equal(app.$('inspect-title').textContent, '2 selected');
  clickKey(app, 'instance:u_named', { ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_tail']);
  clickKey(app, 'instance:u_named', { metaKey: true });
  assert.deepEqual(plain(selectedKeys(app)).sort(), ['instance:u_named', 'instance:u_tail']);
  clickKey(app, 'instance:u_named', { metaKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_tail']);

  // Ctrl on a port row, a wire or blank space has no effect while symbols are selected.
  app.window.dispatch('click', { target: bodyOfKey(app, 'port:stimulus'), ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_tail']);
  app.window.dispatch('click', { target: all(byAttribute(diagram, 'data-net', 'relay_wire')[0]).find((element) => element.getAttribute('class') === 'wire-line'), ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_tail']);
  app.window.dispatch('click', { target: diagram, ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_tail']);
  assert.equal(app.$('inspect-title').textContent, 'u_tail');

  // A normal click replaces the selection with the clicked row and a normal
  // blank click clears it.
  clickKey(app, 'port:stimulus');
  assert.deepEqual(plain(selectedKeys(app)), ['port:stimulus']);
  app.click(diagram);
  assert.equal(app.$('inspector').hidden, true);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  assert.deepEqual(plain(selectedKeys(app)), []);
  assertButtons(app, { group: true, rename: true, remove: true });

  // A wire selection is non-symbol: Ctrl on a symbol replaces it.
  const wire = all(byAttribute(diagram, 'data-net', 'relay_wire')[0]).find((element) => element.getAttribute('class') === 'wire-line');
  app.click(wire);
  assert.equal(app.$('inspect-title').textContent, 'net relay_wire');
  clickKey(app, 'instance:u_named', { ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_named']);
  assert.equal(app.$('inspect-title').textContent, 'u_named');

  // Ctrl on a symbol with an empty selection selects it as a single selection.
  app.click(diagram);
  clickKey(app, 'instance:u_named', { ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)), ['instance:u_named']);
});

test('dragging a multi-selection moves every selected object by one snapped delta in one layout message', () => {
  const graph = logicGraph();
  const { page: app } = page();
  render(app, graph);
  const before = { fa: boxOfKey(app, 'block:fa'), fb: boxOfKey(app, 'block:fb') };
  clickKey(app, 'block:fa');
  clickKey(app, 'block:fb', { ctrlKey: true });
  assert.equal(app.$('inspect-title').textContent, '2 selected');
  app.posted.length = 0;
  const body = bodyOfKey(app, 'block:fa');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', body, { clientX: 143, clientY: 137, pointerId: 1, buttons: 1 });
  app.pointer('pointerup', body, { pointerId: 1 });
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1, 'a multi-selection drag posts one layout message');
  assert.deepEqual(Object.keys(updates[0].nodes).sort(), ['block:fa', 'block:fb']);
  assert.equal(updates[0].logicBlocks, undefined, 'expanded blocks are derived from their members');
  for (const [key, initial] of [['block:fa', before.fa], ['block:fb', before.fb]]) {
    const point = updates[0].nodes[key];
    assert.equal(point.x, initial.x + 40, `${key} x follows the 5 grid step drag`);
    assert.equal(point.y, initial.y + 40, `${key} y follows the 5 grid step drag`);
    assert.ok(onPhase(point.x) && onPhase(point.y));
  }
  assert.deepEqual(transformOf(groupOf(app, 'block:fa')), { x: before.fa.x + 40, y: before.fa.y + 40 });
  assert.deepEqual(transformOf(groupOf(app, 'block:fb')), { x: before.fb.x + 40, y: before.fb.y + 40 });
  assert.equal(app.$('inspect-title').textContent, '2 selected', 'dragging keeps the multi-selection');

  // A selected logic block and a selected descendant move once, not twice.
  const second = page();
  render(second.page, graph);
  clickKey(second.page, 'logicBlock:7');
  clickKey(second.page, 'block:fa', { ctrlKey: true });
  const initial = {
    alpha: boxOfKey(second.page, 'logicBlock:7'),
    fa: boxOfKey(second.page, 'block:fa'),
    fb: boxOfKey(second.page, 'block:fb'),
  };
  second.page.posted.length = 0;
  const frameBody = bodyOfKey(second.page, 'logicBlock:7');
  second.page.pointer('pointerdown', frameBody, { clientX: 200, clientY: 200, pointerId: 2 });
  second.page.pointer('pointermove', frameBody, { clientX: 243, clientY: 237, pointerId: 2, buttons: 1 });
  second.page.pointer('pointerup', frameBody, { pointerId: 2 });
  const secondUpdates = layoutMessages(second.page);
  assert.equal(secondUpdates.length, 1);
  assert.deepEqual(Object.keys(secondUpdates[0].nodes).sort(), ['block:fa', 'block:fb']);
  assert.equal(secondUpdates[0].nodes['block:fa'].x - initial.fa.x, 40);
  assert.equal(secondUpdates[0].nodes['block:fa'].y - initial.fa.y, 40);
  assert.equal(secondUpdates[0].nodes['block:fb'].x - initial.fb.x, 40);
  assert.equal(secondUpdates[0].nodes['block:fb'].y - initial.fb.y, 40);
  assert.equal(secondUpdates[0].logicBlocks, undefined);
  assert.deepEqual(transformOf(groupOf(second.page, 'logicBlock:7')), { x: initial.alpha.x + 40, y: initial.alpha.y + 40 });
});

test('dragging a logic block moves its subtree; a collapsed block also moves hidden members and stores entries', () => {
  const graph = logicGraph();
  const first = page();
  const app = first.page;
  render(app, graph);
  const initial = {
    alpha: boxOfKey(app, 'logicBlock:7'),
    inner: boxOfKey(app, 'logicBlock:10'),
    fa: boxOfKey(app, 'block:fa'),
    fb: boxOfKey(app, 'block:fb'),
  };
  app.posted.length = 0;
  const frameBody = bodyOfKey(app, 'logicBlock:7');
  app.pointer('pointerdown', frameBody, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', frameBody, { clientX: 143, clientY: 137, pointerId: 1, buttons: 1 });
  app.pointer('pointerup', frameBody, { pointerId: 1 });
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1, 'dragging the block posts one layout message');
  assert.deepEqual(Object.keys(updates[0].nodes).sort(), ['block:fa', 'block:fb']);
  assert.equal(updates[0].logicBlocks, undefined, 'expanded blocks are not stored separately');
  for (const [key, box] of [['block:fa', initial.fa], ['block:fb', initial.fb]]) {
    const point = updates[0].nodes[key];
    assert.equal(point.x, box.x + 40);
    assert.equal(point.y, box.y + 40);
  }
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:7')), { x: initial.alpha.x + 40, y: initial.alpha.y + 40 });
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:10')), { x: initial.inner.x + 40, y: initial.inner.y + 40 });
  assert.deepEqual(transformOf(groupOf(app, 'block:fa')), { x: initial.fa.x + 40, y: initial.fa.y + 40 });
  assert.deepEqual(transformOf(groupOf(app, 'block:fb')), { x: initial.fb.x + 40, y: initial.fb.y + 40 });

  // Dragging a collapsed card moves its hidden subtree and persists the card.
  const second = page();
  render(second.page, graph);
  const hidden = second.page.scene.buildLayout(graph, { fixed: {}, logicBlocks: {} }).scene;
  const hiddenFa = hidden.allSymbols.find((symbol) => symbol.key === 'block:fa');
  const hiddenFb = hidden.allSymbols.find((symbol) => symbol.key === 'block:fb');
  assert.ok(hiddenFa && hiddenFb);
  const cardOrigin = transformOf(groupOf(second.page, 'logicBlock:7'));
  second.page.click(collapseButtonOf(second.page, 7));
  assert.equal(groupOf(second.page, 'block:fa'), undefined, 'members start hidden');
  assert.equal(groupOf(second.page, 'block:fb'), undefined);
  second.page.posted.length = 0;
  const cardBody = bodyOfKey(second.page, 'logicBlock:7');
  second.page.pointer('pointerdown', cardBody, { clientX: 100, clientY: 100, pointerId: 2 });
  second.page.pointer('pointermove', cardBody, { clientX: 143, clientY: 137, pointerId: 2, buttons: 1 });
  second.page.pointer('pointerup', cardBody, { pointerId: 2 });
  const collapsedUpdates = layoutMessages(second.page);
  assert.equal(collapsedUpdates.length, 1, 'one layout message carries nodes and entries');
  assert.deepEqual(collapsedUpdates[0].nodes, {
    'block:fa': { x: hiddenFa.x + 40, y: hiddenFa.y + 40 },
    'block:fb': { x: hiddenFb.x + 40, y: hiddenFb.y + 40 },
  });
  assert.deepEqual(collapsedUpdates[0].logicBlocks, {
    '7': { collapsed: true, x: cardOrigin.x + 40, y: cardOrigin.y + 40 },
  });
  assert.deepEqual(transformOf(groupOf(second.page, 'logicBlock:7')), { x: cardOrigin.x + 40, y: cardOrigin.y + 40 });
  assert.equal(groupOf(second.page, 'block:fa'), undefined, 'hidden members stay hidden');
  assert.equal(groupOf(second.page, 'block:fb'), undefined);
  assert.equal(second.page.$('status').textContent, 'Saving position…');
});

test('dragging a member changes no ownership and the frame follows; a translated frame does not avoid siblings', () => {
  const graph = logicGraph();
  const first = page();
  const app = first.page;
  render(app, graph);
  const faBefore = boxOfKey(app, 'block:fa');
  app.posted.length = 0;
  const faBody = bodyOfKey(app, 'block:fa');
  app.pointer('pointerdown', faBody, { clientX: 100, clientY: 100, pointerId: 3 });
  app.pointer('pointermove', faBody, { clientX: 143, clientY: 137, pointerId: 3, buttons: 1 });
  app.pointer('pointerup', faBody, { pointerId: 3 });
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].nodes['block:fa'].x, faBefore.x + 40);
  assert.equal(updates[0].nodes['block:fa'].y, faBefore.y + 40);
  const alphaBox = boxOfKey(app, 'logicBlock:7');
  const faBox = boxOfKey(app, 'block:fa');
  const innerBox = boxOfKey(app, 'logicBlock:10');
  assert.ok(inside(alphaBox, faBox), 'the frame follows the moved member');
  assert.ok(inside(alphaBox, innerBox));
  const minX = Math.min(faBox.x, innerBox.x);
  const minY = Math.min(faBox.y, innerBox.y);
  const maxX = Math.max(faBox.x + faBox.width, innerBox.x + innerBox.width);
  const maxY = Math.max(faBox.y + faBox.height, innerBox.y + innerBox.height);
  assert.deepEqual(alphaBox, { x: minX - 8, y: minY - 32, width: maxX - minX + 16, height: maxY - minY + 40 });
  // Consume the click synthesized after the drag, then select the member: the
  // group message still names the original owner.
  app.click(app.$('diagram'));
  clickKey(app, 'block:fa');
  assert.equal(app.$('inspect-title').textContent, 'fa');
  assertButtons(app, { group: false, rename: true, remove: false });
  app.posted.length = 0;
  app.$('group-selection').dispatch('click');
  assert.deepEqual(groupMessages(app), [{ type: 'group', parent: 7, members: [{ kind: 'block', name: 'fa' }] }]);

  const second = page();
  render(second.page, twoBlockGraph(), {
    layout: {
      nodes: { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 236 } },
      logicBlocks: {},
      foreign: false,
      reason: 'ours',
    },
  });
  const app2 = second.page;
  const bBefore = transformOf(groupOf(app2, 'logicBlock:2'));
  const bSymbolBefore = transformOf(groupOf(app2, 'block:b'));
  const body = bodyOfKey(app2, 'block:a');
  app2.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 4 });
  app2.pointer('pointermove', body, { clientX: 100, clientY: 140, pointerId: 4, buttons: 1 });
  app2.pointer('pointerup', body, { pointerId: 4 });
  const translated = layoutMessages(app2);
  assert.equal(translated.length, 1);
  assert.deepEqual(translated[0].nodes, { 'block:a': { x: 100, y: 140 } });
  assert.equal(translated[0].logicBlocks, undefined);
  assert.deepEqual(transformOf(groupOf(app2, 'logicBlock:2')), bBefore, 'a pure translation does not move the sibling');
  assert.deepEqual(transformOf(groupOf(app2, 'block:b')), bSymbolBefore);
  const aBox = boxOfKey(app2, 'logicBlock:1');
  const bBox = boxOfKey(app2, 'logicBlock:2');
  assert.ok(aBox.y + aBox.height > bBox.y, 'the translated frame now overlaps the sibling but no avoidance ran');
});

test('a foreign layout stays read-only: local folds and drags never post layout messages', () => {
  const graph = logicGraph();
  const { page: app } = page();
  render(app, graph, {
    layout: { nodes: {}, logicBlocks: {}, foreign: true, reason: 'unsupported liveSchematic.preview version 2' },
  });
  assert.equal(app.$('layout-state').hidden, false);
  assert.equal(app.$('layout-state').getAttribute('data-foreign'), 'true');
  assert.equal(app.$('layout-state').textContent, 'foreign layout · read-only');

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 7));
  assert.deepEqual(layoutMessages(app), [], 'collapsing a foreign layout posts nothing');
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'collapsed'));
  assert.equal(app.$('status').textContent, 'Layout changed on screen only: the stored layout document is read only.');

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 7));
  assert.deepEqual(layoutMessages(app), [], 'expanding a foreign layout posts nothing');
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:7'), 'expanded'));
  assert.equal(app.$('status').textContent, 'Layout changed on screen only: the stored layout document is read only.');

  app.posted.length = 0;
  const faBefore = transformOf(groupOf(app, 'block:fa'));
  const faBody = bodyOfKey(app, 'block:fa');
  app.pointer('pointerdown', faBody, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', faBody, { clientX: 143, clientY: 137, pointerId: 1, buttons: 1 });
  app.pointer('pointerup', faBody, { pointerId: 1 });
  assert.deepEqual(layoutMessages(app), [], 'dragging a foreign layout posts nothing');
  assert.deepEqual(transformOf(groupOf(app, 'block:fa')), { x: faBefore.x + 40, y: faBefore.y + 40 });
  assert.equal(app.$('status').textContent, 'Moved on screen only: the stored layout document is read only.');
  assert.deepEqual(sourceMessages(app), []);
});

test('a foreign layout still resolves a changed structure on screen only and announces it', () => {
  const { before, after } = renderChangeGraphs();
  const { page: app } = page();
  // Block-aware automatic placement now separates the two frames on its own,
  // so fixed points are needed to keep an overlapping sibling for the
  // membership change to repair. The page still accepts node points in a
  // foreign layout message and must repair the on-screen overlap without
  // touching the stored document.
  const layout = {
    nodes: { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 180 }, 'block:c': { x: 300, y: 100 } },
    logicBlocks: {},
    foreign: true,
    reason: 'unsupported liveSchematic.preview version 2',
  };
  render(app, before, {
    layout,
  });
  const initial = {
    a: boxOfKey(app, 'logicBlock:1'),
    b: boxOfKey(app, 'logicBlock:2'),
  };
  assert.ok(initial.a.y + initial.a.height > initial.b.y, 'the automatic frames overlap');
  assert.deepEqual(layoutMessages(app), [], 'the first render does not adjust');
  app.posted.length = 0;
  render(app, after, {
    layout,
  });
  assert.deepEqual(layoutMessages(app), [], 'a foreign adjustment posts no layout message');
  assert.equal(app.$('status').textContent, 'Layout adjusted on screen only: the stored layout document is read only.');
  const adjustedA = boxOfKey(app, 'logicBlock:1');
  const adjustedB = boxOfKey(app, 'logicBlock:2');
  assert.ok(adjustedB.y > initial.b.y, 'the overlapping sibling moved on screen');
  assert.equal(adjustedB.y - (adjustedA.y + adjustedA.height), 16, 'the on-screen gap is the standard 16 px');
  assert.equal(app.$('layout-state').hidden, false, 'the foreign badge stays visible');
});

test('header buttons start disabled and follow selection; group, rename and remove post the right messages', () => {
  const graph = mixedGraph();
  const { page: app } = page();
  render(app, graph, { targets: targets() });
  assertButtons(app, { group: true, rename: true, remove: true });
  const diagram = app.$('diagram');

  // One owned instance: group and remove enabled, rename disabled.
  clickKey(app, 'instance:u1');
  assert.equal(app.$('inspect-title').textContent, 'u1');
  assertButtons(app, { group: false, rename: true, remove: false });

  // Add its sibling member: both share owner 7.
  clickKey(app, 'block:fa', { ctrlKey: true });
  assert.deepEqual(plain(selectedKeys(app)).sort(), ['block:fa', 'instance:u1']);
  assert.equal(app.$('inspect-title').textContent, '2 selected');
  assertButtons(app, { group: false, rename: true, remove: false });

  app.posted.length = 0;
  app.$('group-selection').dispatch('click');
  assert.deepEqual(groupMessages(app), [{
    type: 'group',
    parent: 7,
    members: [{ kind: 'instance', name: 'u1' }, { kind: 'block', name: 'fa' }],
  }]);
  assert.deepEqual(sourceMessages(app), []);
  assert.deepEqual(layoutMessages(app), []);
  assert.equal(app.$('inspect-title').textContent, '2 selected', 'the header click keeps the selection');
  assert.deepEqual(plain(selectedKeys(app)).sort(), ['block:fa', 'instance:u1']);

  app.posted.length = 0;
  app.$('remove-members').dispatch('click');
  const alpha = boxOfKey(app, 'logicBlock:7');
  assert.deepEqual(removeMessages(app), [{
    type: 'remove-members',
    owner: 7,
    members: [{ kind: 'instance', name: 'u1' }, { kind: 'block', name: 'fa' }],
    box: { x: alpha.x, y: alpha.y },
  }]);
  assert.equal(app.$('inspect-title').textContent, '2 selected', 'remove keeps the selection');

  // Mixed owners disable group, rename and remove.
  clickKey(app, 'block:fb'); // owned by beta (8) and clears the selection first
  assert.equal(app.$('inspect-title').textContent, 'fb');
  assertButtons(app, { group: false, rename: true, remove: false });
  clickKey(app, 'instance:u1', { ctrlKey: true }); // owner 7 vs 8
  assertButtons(app, { group: true, rename: true, remove: true });

  // Unowned instance and function block share owner null: group is enabled
  // with parent null; rename and remove stay disabled.
  app.click(diagram);
  clickKey(app, 'instance:u2');
  clickKey(app, 'block:fg', { ctrlKey: true });
  assertButtons(app, { group: false, rename: true, remove: true });
  app.posted.length = 0;
  app.$('group-selection').dispatch('click');
  assert.deepEqual(groupMessages(app), [{
    type: 'group',
    parent: null,
    members: [{ kind: 'instance', name: 'u2' }, { kind: 'block', name: 'fg' }],
  }]);

  // A single root logic block enables rename and group (parent null) but not remove.
  app.click(diagram);
  clickKey(app, 'logicBlock:7');
  assert.equal(app.$('inspect-title').textContent, 'alpha');
  assertButtons(app, { group: false, rename: false, remove: true });
  app.posted.length = 0;
  app.$('rename-block').dispatch('click');
  assert.deepEqual(renameMessages(app), [{ type: 'rename', id: 7, current: 'alpha' }]);
  assert.deepEqual(sourceMessages(app), []);
  assert.equal(app.$('inspect-title').textContent, 'alpha', 'rename keeps the selection');
  app.$('group-selection').dispatch('click');
  assert.deepEqual(groupMessages(app), [{ type: 'group', parent: null, members: [{ kind: 'logic_block', name: 'alpha' }] }]);

  // A logic block plus a member makes owners differ: group and rename disable.
  clickKey(app, 'block:fa', { ctrlKey: true });
  assertButtons(app, { group: true, rename: true, remove: true });

  // A single member owned by a block enables group and remove.
  app.click(diagram);
  clickKey(app, 'block:fa');
  assert.equal(app.$('inspect-title').textContent, 'fa');
  assertButtons(app, { group: false, rename: true, remove: false });
  app.posted.length = 0;
  app.$('group-selection').dispatch('click');
  assert.deepEqual(groupMessages(app), [{ type: 'group', parent: 7, members: [{ kind: 'block', name: 'fa' }] }]);

  // Rename requires exactly one logic block; two logic blocks disable it.
  app.click(diagram);
  clickKey(app, 'logicBlock:7');
  clickKey(app, 'logicBlock:8', { ctrlKey: true });
  assertButtons(app, { group: false, rename: true, remove: true });
  app.posted.length = 0;
  app.$('rename-block').dispatch('click');
  assert.deepEqual(renameMessages(app), [], 'rename does nothing with more than one logic block selected');

  // Blank click clears the selection, the inspector and all buttons.
  app.click(diagram);
  assert.equal(app.$('inspector').hidden, true);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  assertButtons(app, { group: true, rename: true, remove: true });
});

test('a nested logic block selection reports its parent as the remove owner and the box corner', () => {
  const graph = logicGraph();
  const { page: app } = page();
  render(app, graph);
  const alpha = boxOfKey(app, 'logicBlock:7');
  clickKey(app, 'logicBlock:10');
  assert.equal(app.$('inspect-title').textContent, 'inner');
  assertButtons(app, { group: false, rename: false, remove: false });
  app.posted.length = 0;
  app.$('remove-members').dispatch('click');
  assert.deepEqual(removeMessages(app), [{
    type: 'remove-members',
    owner: 7,
    members: [{ kind: 'logic_block', name: 'inner' }],
    box: { x: alpha.x, y: alpha.y },
  }]);
  assert.deepEqual(sourceMessages(app), []);
  assert.equal(app.$('inspect-title').textContent, 'inner');
  app.$('group-selection').dispatch('click');
  assert.deepEqual(groupMessages(app), [{ type: 'group', parent: 7, members: [{ kind: 'logic_block', name: 'inner' }] }]);
});

test('a render that creates a logic block resolves overlaps and saves the moved sibling', () => {
  const before = twoBlockGraph();
  before.logic_blocks = [before.logic_blocks[1]];
  const after = twoBlockGraph();
  const { page: app } = page();
  const layout = {
    nodes: { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 180 } },
    logicBlocks: {},
    foreign: false,
    reason: 'ours',
  };
  render(app, before, { layout });
  assert.deepEqual(layoutMessages(app), [], 'the render without the new block does not adjust');
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:2')), { x: 92, y: 148 });
  app.posted.length = 0;
  render(app, after, { layout });
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1, 'creating a logic block posts one layout update');
  assert.deepEqual(updates[0], { type: 'layout', nodes: { 'block:b': { x: 100, y: 228 } } });
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:1')), { x: 92, y: 68 });
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:2')), { x: 92, y: 196 });
  assert.deepEqual(transformOf(groupOf(app, 'block:b')), { x: 100, y: 228 });
  assert.equal(boxOfKey(app, 'logicBlock:2').y - (boxOfKey(app, 'logicBlock:1').y + boxOfKey(app, 'logicBlock:1').height), 16);
});

test('expanding a collapsed block resolves overlaps and persists the adjustment; shrinking does not compress', () => {
  const graph = twoBlockGraph();
  const { page: app } = page();
  const layout = {
    nodes: { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 180 } },
    logicBlocks: { '1': { collapsed: true, x: 92, y: 68 } },
    foreign: false,
    reason: 'ours',
  };
  render(app, graph, { layout });
  assert.deepEqual(layoutMessages(app), [], 'the initial render does not adjust an overlap');
  assert.ok(hasClassOn(groupOf(app, 'logicBlock:1'), 'collapsed'));
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:1')), { x: 92, y: 68 });
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:2')), { x: 92, y: 148 });
  const card = boxOfKey(app, 'logicBlock:1');
  const sibling = boxOfKey(app, 'logicBlock:2');
  assert.ok(card.y + card.height <= sibling.y, 'the collapsed card does not overlap the sibling');

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 1));
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1, 'expanding posts one layout message');
  assert.deepEqual(updates[0].nodes, { 'block:b': { x: 100, y: 228 } });
  assert.deepEqual(updates[0].logicBlocks, { '1': { collapsed: false, x: 92, y: 68 } });
  assert.deepEqual(sourceMessages(app), []);
  assert.equal(app.$('status').textContent, 'Saving layout…');
  const alphaBox = boxOfKey(app, 'logicBlock:1');
  const betaBox = boxOfKey(app, 'logicBlock:2');
  assert.deepEqual(alphaBox, { x: 92, y: 68, width: 192, height: 112 });
  assert.deepEqual(betaBox, { x: 92, y: 196, width: 192, height: 112 });
  assert.equal(betaBox.y - (alphaBox.y + alphaBox.height), 16, 'the overlap is resolved with the standard 16 px gap');
  assert.deepEqual(transformOf(groupOf(app, 'block:b')), { x: 100, y: 228 });
  assert.ok(onPhase(updates[0].nodes['block:b'].x) && onPhase(updates[0].nodes['block:b'].y));

  app.posted.length = 0;
  app.click(collapseButtonOf(app, 1));
  const shrink = layoutMessages(app);
  assert.equal(shrink.length, 1);
  assert.equal(shrink[0].logicBlocks['1'].collapsed, true);
  assert.equal(shrink[0].nodes, undefined, 'shrinking moves no sibling and compresses nothing');
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:2')), { x: 92, y: 196 }, 'the sibling is not pulled back up');
  assert.deepEqual(transformOf(groupOf(app, 'block:b')), { x: 100, y: 228 });
});

test('a plain render or refresh leaves overlaps alone; a changed logic-block structure resolves them', () => {
  const { before, after } = renderChangeGraphs();
  const { page: app } = page();
  const layout = {
    nodes: { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 180 }, 'block:c': { x: 300, y: 100 } },
    logicBlocks: {},
    foreign: false,
    reason: 'ours',
  };
  render(app, before, { layout });
  assert.deepEqual(layoutMessages(app), [], 'the first render is not a retrigger');
  const initialB = transformOf(groupOf(app, 'logicBlock:2'));
  assert.deepEqual(initialB, { x: 92, y: 148 });
  assert.ok(boxOfKey(app, 'logicBlock:1').y + boxOfKey(app, 'logicBlock:1').height > boxOfKey(app, 'logicBlock:2').y, 'the blocks overlap');

  app.posted.length = 0;
  render(app, structuredClone(before), { layout });
  assert.deepEqual(layoutMessages(app), [], 'a refresh with the same structure does not adjust');
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:2')), initialB);

  app.posted.length = 0;
  render(app, after, { layout });
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1, 'a changed member list triggers one adjustment message');
  assert.deepEqual(updates[0], { type: 'layout', nodes: { 'block:b': { x: 100, y: 228 } } });
  assert.deepEqual(transformOf(groupOf(app, 'logicBlock:2')), { x: 92, y: 196 });
  assert.deepEqual(transformOf(groupOf(app, 'block:b')), { x: 100, y: 228 });
  assert.equal(boxOfKey(app, 'logicBlock:2').y - (boxOfKey(app, 'logicBlock:1').y + boxOfKey(app, 'logicBlock:1').height), 16);
  assert.equal(app.$('status').textContent, '', 'a plain render posts the layout update without a status line');
  assert.deepEqual(sourceMessages(app), []);
});

test('dragging a member so its frame grows resolves overlaps; the grown frame and moved sibling are saved', () => {
  const graph = growthGraph();
  const { page: app } = page();
  const layout = {
    nodes: {
      'block:a': { x: 100, y: 140 },
      'block:c': { x: 300, y: 100 },
      'block:b': { x: 100, y: 276 },
    },
    logicBlocks: {},
    foreign: false,
    reason: 'ours',
  };
  render(app, graph, { layout });
  assert.deepEqual(layoutMessages(app), [], 'the initial render does not adjust');
  const aBefore = boxOfKey(app, 'logicBlock:1');
  const bBefore = boxOfKey(app, 'logicBlock:2');
  assert.ok(aBefore.y + aBefore.height < bBefore.y, 'the frames start apart');
  app.posted.length = 0;
  const body = bodyOfKey(app, 'block:a');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', body, { clientX: 100, clientY: 140, pointerId: 1, buttons: 1 });
  app.pointer('pointerup', body, { pointerId: 1 });
  const updates = layoutMessages(app);
  assert.equal(updates.length, 1, 'the drag posts one layout message');
  assert.deepEqual(updates[0].nodes, {
    'block:a': { x: 100, y: 180 },
    'block:b': { x: 100, y: 308 },
  });
  assert.equal(updates[0].logicBlocks, undefined, 'expanded blocks are derived from their moved members');
  assert.equal(app.$('status').textContent, 'Saving position…');
  const aAfter = boxOfKey(app, 'logicBlock:1');
  const bAfter = boxOfKey(app, 'logicBlock:2');
  assert.deepEqual(aAfter, { x: 92, y: 68, width: 392, height: 192 }, 'the dragged frame grew downward');
  assert.ok(aAfter.height > aBefore.height);
  assert.deepEqual(bAfter, { x: 92, y: 276, width: 192, height: 112 });
  assert.equal(bAfter.y - (aAfter.y + aAfter.height), 16, 'the grown frame keeps 16 px from its sibling');
  assert.deepEqual(transformOf(groupOf(app, 'block:a')), { x: 100, y: 180 });
  assert.deepEqual(transformOf(groupOf(app, 'block:b')), { x: 100, y: 308 });
});

test('graph problems from the scene are still reported in the notice bar', () => {
  const { page: app } = page();
  const graph = logicGraph();
  graph.logic_blocks.push({ id: 12, name: 'broken', parent_id: 999, members: [{ kind: 'block', name: 'nope' }] });
  render(app, graph);
  const notice = app.$('notice');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /Graph: logic block broken names unknown parent 999/);
  assert.match(notice.textContent, /Graph: logic block broken: unknown member block "nope"/);
});
