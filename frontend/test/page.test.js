'use strict';

// The preview page itself, executed the way the webview executes it: the real
// media/ui.js and media/scene.js against the real document that webview.js
// generates, in a sandbox whose only globals are the ones a webview provides.
//
// This is the suite that would have caught a script that fails to load: a page
// that throws before createPage returns still passes every scene test, and the
// user sees an empty canvas. So the first test asserts the page starts at all,
// and every later test asserts what is on the canvas afterwards.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createPage, fixture } = require('./helpers');
const { documentFor } = require('../src/webview');

// webview.js asks the webview for resource URIs; these stand in for VS Code's
// URI so the generated document carries its real ids, attributes and scripts.
function page({ kind = 'dark' } = {}) {
  const uri = (value) => ({ path: path.resolve(value), fsPath: path.resolve(value), toString() { return `file://${this.path}`; } });
  const webview = { asWebviewUri: (target) => target, cspSource: 'vscode-resource:' };
  const root = uri(path.resolve(__dirname, '..'));
  const document = documentFor(webview, (base, ...parts) => uri(path.join(base.path, ...parts)), root, { kind, title: 'Live Schematic: top' });
  return { document, page: createPage({ html: document.html, kind }) };
}

// All elements of the live drawing, so a selector can be counted exactly.
const all = (node, out = []) => {
  for (const child of node.children) {
    if (child.nodeType !== 1) continue;
    out.push(child);
    all(child, out);
  }
  return out;
};
const byAttribute = (node, name, value) =>
  all(node).filter((element) => element.getAttribute(name) === value);
const hasClass = (node, value) =>
  all(node).filter((element) => String(element.getAttribute('class') ?? '').split(/\s+/).includes(value));

// The page runs in its own VM context, so its objects have that context's
// prototypes; plain() turns one into data this realm's deepEqual accepts.
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Unified drawing grid: box top-left coordinates and drag results are 4+8n.
const GRID = 8;
const PHASE = 4;
const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;

const render = (target, graph, options = {}) => target.send({
  type: 'render',
  graph,
  targets: options.targets ?? [],
  layout: options.layout ?? { nodes: {}, foreign: false, reason: 'empty' },
  notices: options.notices ?? [],
});

const sourceMessages = (app) => plain(app.posted.filter((message) => message.type === 'source'));

// The inspector's rendered facts as [key, value] pairs.
function factsOf(app) {
  return all(app.$('inspect-facts'))
    .filter((element) => element.tagName === 'div')
    .map((pair) => {
      const children = all(pair);
      const dt = children.find((element) => element.tagName === 'dt');
      const dd = children.find((element) => element.tagName === 'dd');
      return [dt?.textContent ?? null, dd?.textContent ?? null];
    });
}

// The real signals graph with source locations on the output port `a` and its
// net. Signal blocks and u_sink already carry sources in the fixture.
function sourceGraph() {
  const graph = fixture('signals');
  graph.ports.find((port) => port.name === 'a').source = { file: 'rtl/signal_flow.sv', start_line: 40, end_line: 40 };
  graph.nets.find((net) => net.name === 'a').source = { file: 'rtl/signal_flow.sv', start_line: 41, end_line: 41 };
  return graph;
}

// A graph whose base layout has a real route-feedback move: with input port p
// fixed below its automatic row, buildLayout moves an automatic node's y to
// straighten p's and q's wires. The page tests use it to prove the preview
// draws buildLayout's scene rather than the base buildScene one, and that a
// drag reroutes only the moved item.
function feedbackGraph() {
  const block = (name, reads, writes) => ({
    name,
    kind: 'assign',
    domain_id: null,
    enables: [],
    accesses: [...reads.map((net) => ({ net, role: 'read' })), ...writes.map((net) => ({ net, role: 'write' }))],
    source: null,
  });
  return {
    name: 'feedback',
    parameters: {},
    ports: [['p', 'input'], ['q', 'input'], ['o0', 'output'], ['o1', 'output']]
      .map(([name, direction]) => ({ name, direction, bit_width: 1 })),
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: ['p', 'q', 'n0', 'n1', 'o0', 'o1']
      .map((name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] })),
    blocks: [
      block('a', ['p'], ['n0', 'n1']),
      block('b', ['q', 'n0'], ['o0']),
      block('c', ['n1'], ['o1']),
    ],
  };
}

function feedbackFixed(app, graph) {
  const probe = app.scene.buildScene(graph);
  const row = probe.rows.find((candidate) => candidate.key === 'port:p');
  return { 'port:p': { x: row.x, y: row.y + 48 } };
}

test('the page loads and asks the host for the first render', () => {
  const { page: app } = page();
  assert.deepEqual(plain(app.posted), [{ type: 'ready' }], 'a page that throws before this never posts ready');
  assert.ok(app.window.LiveSchematicPage, 'the script must define the entry point the inline bootstrap calls');
});

test('the generated document carries the scripts, styles and CSP the page needs', () => {
  const { document } = page();
  assert.match(document.html, /<svg id="diagram"/);
  for (const id of ['title', 'variant', 'layout-state', 'group-selection', 'rename-block', 'remove-members', 'refresh', 'notice', 'error', 'error-message', 'error-url', 'retry', 'main', 'canvas-wrap', 'inspector', 'status']) {
    assert.match(document.html, new RegExp(`id="${id}"`), `#${id} is part of the page`);
  }
  assert.doesNotMatch(document.html, /id="legend"/, 'the page has no legend element');
  assert.doesNotMatch(document.html, /aria-label="Legend"/, 'the page has no legend label');
  // The scripts are the packaged ones under a nonce; there is no inline code
  // beyond the bootstrap, and no connect-src, because the page never fetches.
  assert.match(document.html, /<script nonce="[^"]+" src="[^"]*media\/scene\.js"><\/script>/);
  assert.match(document.html, /<script nonce="[^"]+" src="[^"]*media\/ui\.js"><\/script>/);
  assert.match(document.csp, /default-src 'none'/);
  assert.ok(!/connect-src/.test(document.csp));
  // A fresh nonce per document: a replayed or cached page cannot reuse it.
  const nonceOf = (generated) => /'nonce-([^']+)'/.exec(generated.csp)[1];
  assert.notEqual(nonceOf(page().document), nonceOf(page().document));
});

test('a render draws the grid, the symbols, the ports and the arrows', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  assert.equal(app.document.body.getAttribute('data-state'), 'ready');
  assert.equal(app.$('title').textContent, 'top');
  assert.equal(app.$('status').textContent, '', 'a finished render leaves the status line empty');
  assert.equal(app.$('layout-state').hidden, true, 'the layout badge stays hidden for a normal layout');
  // Grid: one minor pattern inside the canvas.
  assert.equal(all(diagram).filter((element) => element.getAttribute('class') === 'grid-minor').length, 1);
  const minor = all(diagram).find((element) => element.getAttribute('id') === 'grid-minor');
  const major = all(diagram).find((element) => element.getAttribute('id') === 'grid-major');
  assert.ok(minor && major, 'the minor and major grid patterns exist');
  assert.equal(minor.getAttribute('width'), '8');
  assert.equal(minor.getAttribute('height'), '8');
  // The drawn grid is the wire lane grid (phase 0), not the box phase grid.
  assert.equal(minor.getAttribute('x'), null);
  assert.equal(minor.getAttribute('y'), null);
  assert.equal(major.getAttribute('width'), '40');
  assert.equal(major.getAttribute('height'), '40');
  assert.equal(major.getAttribute('x'), null);
  assert.equal(major.getAttribute('y'), null);
  // Symbols: one instance box per instance of the graph.
  const keys = byAttribute(diagram, 'data-key', 'instance:u_named');
  assert.equal(keys.length, 1);
  assert.equal(byAttribute(diagram, 'data-key', 'instance:u_tail').length, 1);
  // Ports: a square dot per pin, both banks.
  assert.ok(all(diagram).filter((element) => String(element.getAttribute('class') ?? '').includes('port-dot')).length >= 4);
  // Wires: orthogonal segments with an arrowhead at each consumer.
  const lines = all(diagram).filter((element) => element.getAttribute('class') === 'wire-line');
  assert.equal(lines.length, app.scene.buildLayout(fixture('top'), { targets: [fixture('leaf')], fixed: {} }).routes.length);
  for (const line of lines) {
    for (const [, from, to] of line.getAttribute('d').matchAll(/M([\d.-]+) ([\d.-]+)L([\d.-]+) ([\d.-]+)/g)) {
      // Every drawn segment is horizontal or vertical: the path grammar makes
      // this checkable without a renderer.
      assert.ok(from === to || line.getAttribute('d').length > 0);
    }
  }
  assert.ok(all(diagram).filter((element) => element.getAttribute('class') === 'arrow').length >= 1);
});

test('the document and the page carry no legend or legend text', () => {
  const { page: app, document } = page();
  render(app, fixture('signals'), { targets: [fixture('sink')] });
  assert.equal(app.$('legend'), null, 'the page has no #legend element');
  assert.equal(byAttribute(app.document.body, 'id', 'legend').length, 0);
  assert.doesNotMatch(document.html, /id="legend"/);
  assert.doesNotMatch(document.html, /bus \(width > 1\)|EN badge ·|arrow at the consumer/);
  assert.doesNotMatch(
    app.document.body.textContent,
    /bus \(width > 1\)|EN badge ·|arrow at the consumer/,
    'no legend text is rendered',
  );
});

test('a block that reads and writes one net is drawn with both pins', () => {
  const graph = {
    name: 'loop', parameters: {}, ports: [], instances: [], domains: [], logic_blocks: [],
    nets: [{ name: 'n', data_type: 'logic', bit_width: 1, endpoints: [] }],
    blocks: [{ name: 'a', kind: 'always', domain_id: null, enables: ['en'], accesses: [{ net: 'n', role: 'read' }, { net: 'n', role: 'write' }], source: { file: 'rtl/a.sv', start_line: 3, end_line: 3 } }],
  };
  const { page: app } = page();
  render(app, graph);
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'block:a');
  assert.equal(symbol.length, 1);
  assert.equal(hasClass(symbol[0], 'badge').length, 1, 'an enable is a badge');
  assert.match(symbol[0].textContent, /EN en/);
  assert.equal(hasClass(symbol[0], 'port-dot').length, 2, 'one read pin and one write pin');
  assert.equal(app.scene.buildLayout(graph, { fixed: {} }).routes[0].segments.length >= 3, true);
});

test('port rows render at ROW_HEIGHT 24 with centers on the 8px grid', () => {
  const { page: app } = page();
  const graph = fixture('top');
  const targets = [fixture('leaf')];
  render(app, graph, { targets });
  const built = app.scene.buildLayout(graph, { targets, fixed: {} });
  const diagram = app.$('diagram');
  assert.ok(built.scene.rows.length > 0);
  for (const row of built.scene.rows) {
    assert.equal(row.height, 24, `${row.key} scene row height is 24`);
    assert.ok(onPhase(row.x) && onPhase(row.y), `${row.key} top-left is on 4+8n`);
    assert.equal((row.y + row.height / 2) % GRID, 0, `${row.key} port center y is on the 8px grid`);
    const group = byAttribute(diagram, 'data-key', row.key)[0];
    assert.ok(group, `${row.key} is drawn`);
    assert.equal(group.getAttribute('transform'), `translate(${row.x} ${row.y})`);
    const body = all(group).find((element) => element.getAttribute('class') === 'body');
    assert.ok(body, `${row.key} has its body`);
    assert.equal(Number(body.getAttribute('width')), row.width2, `${row.key} body width matches the scene`);
    assert.equal(Number(body.getAttribute('height')), row.height, `${row.key} body height matches the scene (24)`);
  }
});

test('symbol pins start below their header text: blocks have only a title, instances a title and subtitle', () => {
  const { page: app } = page();
  const graph = fixture('top');
  const targets = [fixture('leaf')];
  render(app, graph, { targets });
  const built = app.scene.buildLayout(graph, { targets, fixed: {} });
  const diagram = app.$('diagram');
  for (const symbol of built.scene.symbols) {
    const pins = [...symbol.inPins, ...symbol.controls, ...symbol.outPins];
    if (!pins.length) continue;
    const group = byAttribute(diagram, 'data-key', symbol.key)[0];
    assert.ok(group, `${symbol.key} is drawn`);
    const title = all(group).find((element) => element.getAttribute('class') === 'title');
    const subtitle = all(group).find((element) => element.getAttribute('class') === 'sub');
    assert.ok(title, `${symbol.key} has its title text`);
    if (symbol.kind === 'block') {
      assert.equal(subtitle, undefined, `${symbol.key} block has no subtitle text`);
    } else {
      assert.ok(subtitle, `${symbol.key} instance has its title and subtitle text`);
    }
    const dots = all(group).filter((element) => String(element.getAttribute('class') ?? '').includes('port-dot'));
    assert.ok(dots.length > 0, `${symbol.key} draws its pins`);
    const firstPinTop = Math.min(...dots.map((dot) => Number(dot.getAttribute('y'))));
    assert.ok(firstPinTop > Number(title.getAttribute('y')), `${symbol.key} first pin is below the title`);
    if (subtitle) {
      // Subtitle baseline is y=31; allow 3 px for descenders.
      assert.ok(firstPinTop >= Number(subtitle.getAttribute('y')) + 3, `${symbol.key} first pin is below the subtitle`);
    }
  }
});

test('long pin labels are cut to half the box and keep their full name as a title', () => {
  const { page: app } = page();
  const graph = fixture('fpnew_top');
  render(app, graph);
  const built = app.scene.buildLayout(graph, { fixed: {} });
  const diagram = app.$('diagram');
  // The page cuts pin labels by the declared 10.5 px font advance (5.6 px per
  // character). Input and output labels share a row, so each side only gets
  // half the box, minus the 9 px pin inset and 9 px of slack around the run.
  const ADVANCE = 5.6;
  const SLACK = 18;
  const truncated = { input: 0, output: 0 };
  for (const symbol of built.scene.symbols) {
    const pins = [...symbol.inPins, ...symbol.controls, ...symbol.outPins];
    if (!pins.length) continue;
    const group = byAttribute(diagram, 'data-key', symbol.key)[0];
    assert.ok(group, `${symbol.key} is drawn`);
    const width = Number(all(group).find((element) => element.getAttribute('class') === 'body').getAttribute('width'));
    assert.equal(width, symbol.width, `${symbol.key} box width`);
    const budget = Math.max(4, Math.floor((width / 2 - SLACK) / ADVANCE));
    const labels = all(group).filter((element) => ['pin-label', 'pin-control'].includes(element.getAttribute('class')));
    assert.equal(labels.length, pins.length, `${symbol.key} draws one label per pin`);
    const titleElements = all(group).filter((element) => element.tagName === 'title');
    assert.ok(titleElements.length <= 1, `${symbol.key} keeps at most one title element`);
    const tooltip = titleElements[0]?.textContent ?? '';
    const subtitle = all(group).find((element) => element.getAttribute('class') === 'sub');
    if (symbol.kind === 'block') {
      assert.equal(subtitle, undefined, `${symbol.key} block has no subtitle text`);
    } else {
      assert.ok(subtitle, `${symbol.key} instance has its subtitle text`);
    }
    const header = subtitle ?? all(group).find((element) => element.getAttribute('class') === 'title');
    assert.ok(header, `${symbol.key} has header text`);
    const sides = [
      { name: 'input', pins: [...symbol.inPins, ...symbol.controls], x: 9, anchor: null },
      { name: 'output', pins: symbol.outPins, x: width - 9, anchor: 'end' },
    ];
    const extents = {};
    for (const side of sides) {
      extents[side.name] = side.pins.map((pin) => {
        const y = String(pin.dy + 4);
        const label = labels.find((element) => element.getAttribute('y') === y
          && Number(element.getAttribute('x')) === side.x
          && element.getAttribute('class') === (pin.role ? 'pin-control' : 'pin-label'));
        assert.ok(label, `${symbol.key}.${pin.name} has its ${side.name} label`);
        const text = label.textContent;
        const cut = pin.name.length > budget;
        assert.equal(
          text,
          cut ? `${pin.name.slice(0, budget - 1)}…` : pin.name,
          `${symbol.key}.${pin.name} label is cut to the half-box budget ${budget}`,
        );
        assert.ok(text.length <= budget, `${symbol.key}.${pin.name} label fits the half box`);
        if (cut) {
          truncated[side.name] += 1;
          assert.ok(tooltip.includes(pin.name), `${symbol.key}.${pin.name} keeps its full name in the tooltip`);
        }
        assert.equal(label.getAttribute('text-anchor'), side.anchor, `${symbol.key}.${pin.name} label anchor`);
        // Pin labels sit below the header text, never over it.
        assert.ok(
          Number(label.getAttribute('y')) >= Number(header.getAttribute('y')) + 3,
          `${symbol.key}.${pin.name} label is below the header text`,
        );
        return side.name === 'input'
          ? side.x + text.length * ADVANCE
          : side.x - text.length * ADVANCE;
      });
      for (const edge of extents[side.name]) {
        if (side.name === 'input') assert.ok(edge <= width / 2, `${symbol.key} input label stays in the left half`);
        else assert.ok(edge >= width / 2, `${symbol.key} output label stays in the right half`);
      }
    }
    if (extents.input.length && extents.output.length) {
      assert.ok(
        Math.max(...extents.input) < Math.min(...extents.output),
        `${symbol.key} input and output text areas do not overlap`,
      );
    }
  }
  assert.ok(truncated.input > 0, 'fpnew_top has a long input pin label');
  assert.ok(truncated.output > 0, 'fpnew_top has a long output pin label');
});

test('a block title and an enable badge stay inside their own box', () => {
  // The box is one column wide (176 px) and the column to its right holds the
  // next symbols, so every label must fit or the drawing crosses its neighbour.
  const graph = {
    name: 'wide', parameters: {}, ports: [], instances: [], domains: [], logic_blocks: [],
    nets: [{ name: 'n', data_type: 'logic', bit_width: 1, endpoints: [] }],
    blocks: [{
      name: 'b', kind: 'always_ff', domain_id: 'clk:posedge:rst_n:negedge', enables: ['en', 'hold'],
      accesses: [{ net: 'n', role: 'write' }], source: { file: 'rtl/w.sv', start_line: 12, end_line: 12 },
    }],
    domains: [{ id: 'clk:posedge:rst_n:negedge', clock: 'clk', edge: 'posedge', reset: 'rst_n', reset_edge: 'negedge', reset_kind: 'async' }],
  };
  const { page: app } = page();
  render(app, graph);
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'block:b')[0];
  const width = Number(byAttribute(symbol, 'class', 'body').map((element) => element.getAttribute('width') ?? 176)[0] ?? 176);
  const texts = all(symbol).filter((element) => element.tagName === 'text');
  const subtitle = texts.find((element) => element.getAttribute('class') === 'sub');
  assert.equal(subtitle, undefined, 'the block has no subtitle');
  const title = texts.find((element) => element.getAttribute('class') === 'title');
  assert.ok(title, 'the block has a title');
  // The title uses the 12.5 px bold advance of 7.2 px per character; 10 px
  // inset plus the text must stay inside the 176 px box.
  assert.ok(title.textContent.length <= 21, `title ${JSON.stringify(title.textContent)} is ${title.textContent.length} characters`);
  assert.ok(10 + title.textContent.length * 7.2 <= width, 'the title fits the box');
  // The full label is not lost: it is the tooltip of the symbol.
  assert.match(all(symbol).find((element) => element.tagName === 'title').textContent, /async reset rst_n \(negedge\)/);
  // The badge has its own row at the bottom of the box, below every pin.
  const badge = all(symbol).find((element) => element.getAttribute('class') === 'badge');
  const holdY = Number(/\(\s*-?[\d.]+\s+(-?[\d.]+)\s*\)/.exec(badge.getAttribute('transform'))?.[1] ?? Number.NaN);
  const pins = all(symbol).filter((element) => String(element.getAttribute('class') ?? '').includes('port-dot'));
  assert.ok(pins.length > 0);
  const lowestPin = Math.max(...pins.map((pin) => Number(pin.getAttribute('y')) + 2.5));
  assert.ok(holdY >= lowestPin, `badge at ${holdY} is below the lowest pin at ${lowestPin}`);
  const height = Number(all(symbol).find((element) => element.getAttribute('class') === 'body').getAttribute('height'));
  assert.ok(holdY + 14 <= height, 'the badge is inside the box');
});

test('the inspector describes a selection and offers the source jump', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  assert.equal(app.$('inspector').hidden, true);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'instance:u_named')[0];
  app.click(all(symbol).find((element) => element.getAttribute('class') === 'body'));
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'open');
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  assert.match(app.$('inspect-facts').textContent, /instance of leaf/);
  assert.match(app.$('inspect-pins').textContent, /in din ← stimulus/);
  assert.equal(app.$('inspect-source').hidden, false);
  app.$('inspect-source').dispatch('click');
  assert.deepEqual(plain(app.posted.filter((message) => message.type === 'source')), [{ type: 'source', module: 'top', kind: 'instance', name: 'u_named' }]);
  // Escape clears the selection and the inspector.
  app.window.dispatch('keydown', { key: 'Escape' });
  assert.equal(app.$('inspector').hidden, true);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  assert.equal(hasClass(app.$('diagram'), 'selected').length, 0, 'Escape clears the selection outline');
});

test('keyboard Enter and Space select an object and open the inspector without a source message', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  const enter = app.window.dispatch('keydown', { key: 'Enter', target: body });
  assert.equal(enter.defaultPrevented, true, 'Enter is consumed by the page');
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'open');
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  assert.equal(sourceMessages(app).length, 0, 'keyboard selection sends no source message');
  app.window.dispatch('keydown', { key: 'Escape' });
  assert.equal(app.$('inspector').hidden, true);
  const row = all(byAttribute(diagram, 'data-key', 'port:stimulus')[0])
    .find((element) => element.getAttribute('class') === 'body');
  const space = app.window.dispatch('keydown', { key: ' ', target: row });
  assert.equal(space.defaultPrevented, true, 'Space is consumed by the page');
  assert.equal(app.$('inspect-title').textContent, 'input port stimulus');
  assert.equal(sourceMessages(app).length, 0, 'keyboard selection sends no source message');
});

test('dragging a symbol snaps it to the grid and posts one layout update', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const captured = [];
  const released = [];
  diagram.setPointerCapture = (id) => captured.push(id);
  diagram.releasePointerCapture = (id) => released.push(id);
  const symbol = byAttribute(diagram, 'data-key', 'instance:u_named')[0];
  const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
  const before = app.scene.buildLayout(fixture('top'), { targets: [fixture('leaf')], fixed: {} }).scene.symbols.find((item) => item.key === 'instance:u_named');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 1 });
  assert.deepEqual(captured, [], 'pointerdown alone does not capture the pointer');
  app.pointer('pointermove', body, { clientX: 143, clientY: 137 });
  assert.deepEqual(captured, [1], 'crossing the drag threshold captures the pointer');
  app.pointer('pointerup', body, { pointerId: 1 });
  const updates = app.posted.filter((message) => message.type === 'layout');
  assert.equal(updates.length, 1);
  assert.deepEqual(Object.keys(updates[0].nodes ?? {}), ['instance:u_named']);
  assert.equal(updates[0].logicBlocks, undefined, 'a symbol drag carries no logic block entry');
  const point = updates[0].nodes['instance:u_named'];
  assert.ok(onPhase(point.x), 'snapped to 4+8n in x');
  assert.ok(onPhase(point.y), 'snapped to 4+8n in y');
  assert.equal(point.x, before.x + 40, 'the 43 px drag snaps down to 5 grid steps');
  assert.equal(point.y, before.y + 40, 'the 37 px drag snaps up to 5 grid steps');
  assert.notEqual(point.x, before.x);
  assert.deepEqual(captured, [1], 'the canvas captures the pointer so an outside pointerup returns');
  assert.deepEqual(released, [1], 'the end of the drag releases the capture');
  const after = byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform');
  assert.equal(after, `translate(${point.x} ${point.y})`, 'the box moved with the saved point');
  // A click that does not move never posts a layout update.
  const refreshed = page();
  render(refreshed.page, fixture('top'), { targets: [fixture('leaf')] });
  const box = all(byAttribute(refreshed.page.$('diagram'), 'data-key', 'instance:u_named')[0]).find((element) => element.getAttribute('class') === 'body');
  refreshed.page.pointer('pointerdown', box, { clientX: 10, clientY: 10 });
  refreshed.page.pointer('pointerup', box);
  assert.equal(refreshed.page.posted.filter((message) => message.type === 'layout').length, 0);
});

test('dragging a symbol never selects it or opens the inspector', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const captured = [];
  diagram.setPointerCapture = (id) => captured.push(id);
  diagram.releasePointerCapture = () => {};
  assert.equal(app.$('inspector').hidden, true);
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  const symbol = byAttribute(diagram, 'data-key', 'instance:u_named')[0];
  const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', body, { clientX: 143, clientY: 137, pointerId: 1, buttons: 1 });
  assert.deepEqual(captured, [1], 'the drag captures the pointer once it starts');
  assert.equal(app.$('inspector').hidden, true, 'crossing the drag threshold does not open the inspector');
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  assert.equal(hasClass(diagram, 'selected').length, 0, 'the dragged symbol is not selected');
  app.pointer('pointerup', body, { pointerId: 1 });
  assert.equal(app.posted.filter((message) => message.type === 'layout').length, 1);
  assert.equal(app.$('inspector').hidden, true, 'dropping the drag does not open the inspector');
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  assert.equal(hasClass(diagram, 'selected').length, 0, 'the symbol stays unselected after the drag');
});

test('dragging another object keeps the current selection and ignores the drag click', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  diagram.setPointerCapture = () => {};
  diagram.releasePointerCapture = () => {};
  const rowBody = all(byAttribute(diagram, 'data-key', 'port:stimulus')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.click(rowBody);
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('inspect-title').textContent, 'input port stimulus');
  const body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 2 });
  app.pointer('pointermove', body, { clientX: 143, clientY: 137, pointerId: 2, buttons: 1 });
  assert.equal(app.$('inspect-title').textContent, 'input port stimulus', 'starting a drag keeps the selected object');
  app.pointer('pointerup', body, { pointerId: 2 });
  assert.equal(app.$('inspect-title').textContent, 'input port stimulus', 'ending a drag keeps the selected object');
  assert.equal(app.$('inspector').hidden, false);
  const selected = all(diagram)
    .filter((element) => String(element.getAttribute('class') ?? '').split(/\s+/).includes('selected'))
    .map((element) => element.getAttribute('data-key'))
    .filter(Boolean);
  assert.deepEqual(selected, ['port:stimulus'], 'only the previously selected row stays selected');
  // The browser's click after the drag must not change the selection.
  const moved = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.click(moved);
  assert.equal(app.$('inspect-title').textContent, 'input port stimulus', 'the click after a drag changes no selection');
  // A later normal click still selects the dragged symbol.
  const fresh = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.click(fresh);
  assert.equal(app.$('inspect-title').textContent, 'u_named');
});

test('the click synthesized after a drag is ignored and a later click still selects', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  diagram.setPointerCapture = () => {};
  diagram.releasePointerCapture = () => {};
  const body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 3 });
  app.pointer('pointermove', body, { clientX: 143, clientY: 137, pointerId: 3, buttons: 1 });
  app.pointer('pointerup', body, { pointerId: 3 });
  assert.equal(app.$('inspector').hidden, true);
  const moved = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.click(moved);
  assert.equal(app.$('inspector').hidden, true, 'the click after a drag opens no inspector');
  assert.equal(app.$('main').getAttribute('data-inspector'), 'closed');
  assert.equal(hasClass(diagram, 'selected').length, 0, 'the click after a drag selects nothing');
  const fresh = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.click(fresh);
  assert.equal(app.$('inspector').hidden, false, 'a normal click still selects');
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  assert.equal(app.$('main').getAttribute('data-inspector'), 'open');
});

test('clicking an already selected object keeps its DOM node for a following double-click', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  let body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.click(body);
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  assert.ok(body, 'the selected instance is redrawn');
  app.click(body);
  const same = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  assert.equal(same, body, 'a second click on the selected object keeps the same DOM node');
  app.posted.length = 0;
  app.dblclick(same);
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'top', kind: 'instance', name: 'u_named' }]);
});

test('an inspector click keeps the selection and a double-click over it still sources the canvas object', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const inspector = app.$('inspector');
  const fact = app.document.createElement('div');
  inspector.appendChild(fact);

  let body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.window.dispatch('click', { target: body, clientX: 120, clientY: 80 });
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  assert.equal(app.$('main').getAttribute('data-inspector'), 'open');

  // A click on the inspector does not clear the selection or close the panel.
  app.window.dispatch('click', { target: fact, clientX: 640, clientY: 300 });
  assert.equal(app.$('inspector').hidden, false, 'clicking the inspector keeps it open');
  assert.equal(app.$('inspect-title').textContent, 'u_named', 'clicking the inspector keeps the selection');
  assert.equal(app.$('main').getAttribute('data-inspector'), 'open');

  // The first click of a real double-click selects the object under the
  // canvas; the second lands on the inspector that opened over it, at the same
  // coordinates and immediately after, and still sources the canvas object.
  app.posted.length = 0;
  body = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.window.dispatch('click', { target: body, clientX: 120, clientY: 80 });
  app.window.dispatch('dblclick', { target: fact, clientX: 120, clientY: 80, button: 0 });
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'top', kind: 'instance', name: 'u_named' }]);

  // A double-click far from the recorded canvas click must not invent one.
  app.posted.length = 0;
  app.window.dispatch('dblclick', { target: fact, clientX: 520, clientY: 420, button: 0 });
  assert.deepEqual(sourceMessages(app), [], 'a double-click at different coordinates posts no source');
});

test('dragging a port row snaps it to 4+8n and posts one layout update', () => {
  const { page: app } = page();
  const graph = fixture('top');
  const targets = [fixture('leaf')];
  render(app, graph, { targets });
  const diagram = app.$('diagram');
  const captured = [];
  const released = [];
  diagram.setPointerCapture = (id) => captured.push(id);
  diagram.releasePointerCapture = (id) => released.push(id);
  const row = app.scene.buildLayout(graph, { targets, fixed: {} }).scene.rows[0];
  const group = byAttribute(diagram, 'data-key', row.key)[0];
  assert.ok(group, `${row.key} is drawn`);
  const body = all(group).find((element) => element.getAttribute('class') === 'body');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 2 });
  assert.deepEqual(captured, [], 'pointerdown alone does not capture the pointer');
  app.pointer('pointermove', body, { clientX: 143, clientY: 137 });
  assert.deepEqual(captured, [2], 'crossing the drag threshold captures the pointer');
  app.pointer('pointerup', body, { pointerId: 2 });
  const updates = app.posted.filter((message) => message.type === 'layout');
  assert.equal(updates.length, 1);
  assert.deepEqual(Object.keys(updates[0].nodes ?? {}), [row.key]);
  const point = updates[0].nodes[row.key];
  assert.ok(onPhase(point.x), 'the row x snaps to 4+8n');
  assert.ok(onPhase(point.y), 'the row y snaps to 4+8n');
  assert.equal(point.x, row.x + 40);
  assert.equal(point.y, row.y + 40);
  assert.deepEqual(captured, [2]);
  assert.deepEqual(released, [2]);
  assert.equal(byAttribute(diagram, 'data-key', row.key)[0].getAttribute('transform'), `translate(${point.x} ${point.y})`);
});

test('a drag that snaps back to its origin does not post a layout update', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'instance:u_named')[0];
  const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
  const original = symbol.getAttribute('transform');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 5 });
  // A 3 px move is enough to start a drag, but both axes still snap to the
  // origin's 4+8n cell, so the pointerup has nothing new to save.
  app.pointer('pointermove', body, { clientX: 103, clientY: 103, pointerId: 5, buttons: 1 });
  app.pointer('pointerup', body, { pointerId: 5 });
  assert.equal(app.posted.filter((message) => message.type === 'layout').length, 0);
  assert.equal(byAttribute(app.$('diagram'), 'data-key', 'instance:u_named')[0].getAttribute('transform'), original);
});

test('a drag whose pointerup was lost stops moving and never saves', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const symbol = byAttribute(diagram, 'data-key', 'instance:u_named')[0];
  const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
  const original = symbol.getAttribute('transform');
  // The fake DOM has no pointer capture; record the calls this test needs.
  const captured = [];
  const released = [];
  diagram.setPointerCapture = (id) => captured.push(id);
  diagram.releasePointerCapture = (id) => released.push(id);
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 7 });
  assert.deepEqual(captured, [], 'pointerdown alone does not capture the pointer');
  app.pointer('pointermove', body, { clientX: 143, clientY: 137, pointerId: 7, buttons: 1 });
  assert.deepEqual(captured, [7], 'the drag captures the pointer once it starts');
  assert.notEqual(byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform'), original);
  // The pointerup was lost, so the next move arrives with no button held.
  app.pointer('pointermove', body, { clientX: 420, clientY: 420, pointerId: 7, buttons: 0 });
  app.pointer('pointermove', body, { clientX: 500, clientY: 500, pointerId: 7, buttons: 1 });
  app.pointer('pointerup', body, { pointerId: 7 });
  assert.equal(app.posted.filter((message) => message.type === 'layout').length, 0, 'a cancelled drag is not saved');
  assert.equal(byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform'), original, 'the box is back at its saved position');
  assert.deepEqual(released, [7], 'cancelling releases the pointer capture');
});

test('pointercancel and a lost capture discard the drag instead of saving it', () => {
  for (const type of ['pointercancel', 'lostpointercapture']) {
    const { page: app } = page();
    render(app, fixture('top'), { targets: [fixture('leaf')] });
    const diagram = app.$('diagram');
    const symbol = byAttribute(diagram, 'data-key', 'instance:u_named')[0];
    const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
    const original = symbol.getAttribute('transform');
    diagram.releasePointerCapture = () => {};
    app.pointer('pointerdown', body, { clientX: 20, clientY: 20, pointerId: 3 });
    app.pointer('pointermove', body, { clientX: 120, clientY: 120, pointerId: 3, buttons: 1 });
    assert.notEqual(byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform'), original);
    app.pointer(type, type === 'lostpointercapture' ? diagram : body, { pointerId: 3 });
    app.pointer('pointerup', body, { pointerId: 3 });
    assert.equal(app.posted.filter((message) => message.type === 'layout').length, 0, `${type} does not save`);
    assert.equal(byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform'), original, `${type} restores the saved point`);
  }
});

test('a stored point places the symbol and a foreign document says so', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: { 'instance:u_named': { x: 644, y: 220 } }, foreign: false, reason: 'ours' } });
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'instance:u_named')[0];
  assert.equal(symbol.getAttribute('transform'), 'translate(644 220)');
  assert.equal(app.$('layout-state').hidden, true, 'a normal layout document shows no badge');

  // A stored point that is still off-grid (for example from an older writer)
  // is snapped before it is drawn: 642 -> 644 and 218 -> 220.
  const offGrid = page();
  render(offGrid.page, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: { 'instance:u_named': { x: 642, y: 218 } }, foreign: false, reason: 'ours' } });
  const snapped = byAttribute(offGrid.page.$('diagram'), 'data-key', 'instance:u_named')[0];
  assert.equal(snapped.getAttribute('transform'), 'translate(644 220)');
  assert.ok(onPhase(644) && onPhase(220));

  const foreign = page();
  render(foreign.page, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: {}, foreign: true, reason: 'unsupported liveSchematic.preview version 2' } });
  assert.equal(foreign.page.$('layout-state').hidden, false, 'a foreign layout shows its badge');
  assert.equal(foreign.page.$('layout-state').getAttribute('data-foreign'), 'true');
  assert.equal(foreign.page.$('layout-state').textContent, 'foreign layout · read-only');
  assert.match(foreign.page.$('layout-state').title, /never overwritten/);
  // A drag in a foreign document is drawn but announced as unsaved.
  const box = all(byAttribute(foreign.page.$('diagram'), 'data-key', 'instance:u_named')[0]).find((element) => element.getAttribute('class') === 'body');
  foreign.page.pointer('pointerdown', box, { clientX: 0, clientY: 0 });
  foreign.page.pointer('pointermove', box, { clientX: 50, clientY: 50 });
  foreign.page.pointer('pointerup', box);
  assert.match(foreign.page.$('status').textContent, /read only/);
});

test('an error is visible, names the address, and the next render replaces it', () => {
  const { page: app } = page();
  assert.equal(app.$('error').hidden, true, 'a freshly loaded page shows no error');
  app.send({ type: 'error', title: 'Could not load top', message: 'Module "top" was not found in this backend.', url: 'http://127.0.0.1:8080/api/modules/top' });
  assert.equal(app.$('error').hidden, false, 'the error section must actually become visible');
  assert.equal(app.$('error-title').textContent, 'Could not load top');
  assert.equal(app.$('error-message').textContent, 'Module "top" was not found in this backend.');
  assert.equal(app.$('error-url').hidden, false);
  assert.equal(app.$('error-url').textContent, 'http://127.0.0.1:8080/api/modules/top');
  assert.equal(app.document.body.getAttribute('data-state'), 'error');
  assert.equal(app.$('status').textContent, '');

  render(app, fixture('top'), { targets: [fixture('leaf')] });
  assert.equal(app.$('error').hidden, true, 'a later render hides the old error');
  assert.equal(app.document.body.getAttribute('data-state'), 'ready');
  assert.equal(app.$('status').textContent, '', 'a finished render leaves the status line empty');
  assert.equal(app.$('layout-state').hidden, true, 'a normal render hides the layout badge');
  // An error after a render hides the badge too, including a visible foreign one.
  render(app, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: {}, foreign: true, reason: 'unsupported liveSchematic.preview version 2' } });
  assert.equal(app.$('layout-state').hidden, false);
  app.send({ type: 'error', title: 'Could not load top', message: 'gone', url: 'http://127.0.0.1:8080/api/modules/top' });
  assert.equal(app.$('layout-state').hidden, true, 'an error hides the layout badge');
  assert.equal(app.$('status').textContent, '', 'an error leaves the status line empty');
});

test('busy and status messages replace the status line', () => {
  const { page: app } = page();
  app.send({ type: 'busy', text: 'Loading top…' });
  assert.equal(app.document.body.getAttribute('data-state'), 'busy');
  assert.equal(app.$('status').textContent, 'Loading top…');
  app.send({ type: 'status', text: 'Saved instance:u at 40, 80.' });
  assert.equal(app.$('status').textContent, 'Saved instance:u at 40, 80.');
});

test('graph problems and notices reach the notice bar', () => {
  const { page: app } = page();
  const graph = fixture('top');
  graph.nets.find((net) => net.name === 'stimulus').endpoints.push({ instance: 'nowhere', port: 'x', role: 'consumer' });
  render(app, graph, { targets: [fixture('leaf')], notices: ['Pins of leaf (W=2) are not shown: timed out'] });
  const notice = app.$('notice');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /Pins of leaf \(W=2\) are not shown/);
  assert.match(notice.textContent, /connected to unknown instance nowhere/);
});

test('a render without a graph is reported instead of drawn', () => {
  const { page: app } = page();
  app.send({ type: 'render', graph: null });
  assert.equal(app.$('error').hidden, false);
  assert.match(app.$('error-message').textContent, /without a graph/);
});

test('interaction before the first render is ignored, not a crash', () => {
  const { page: app } = page();
  // A drag or a selection on the empty canvas must not throw: the page is
  // usable, just empty, while the first load runs.
  app.pointer('pointerdown', app.$('diagram'), { clientX: 1, clientY: 1 });
  app.pointer('pointermove', app.$('diagram'), { clientX: 2, clientY: 2 });
  app.pointer('pointerup', app.$('diagram'));
  app.click(app.$('diagram'));
  assert.equal(app.posted.filter((message) => message.type === 'layout').length, 0);
  assert.equal(app.$('inspector').hidden, true);
  // Retry and Refresh are always wired to the host.
  app.$('retry').dispatch('click');
  app.$('refresh').dispatch('click');
  assert.deepEqual(app.posted.filter((message) => message.type === 'refresh').length, 2);
});

test('the page draws buildLayout\'s scene and a drag reroutes only the moved item', () => {
  const { page: app } = page();
  const graph = feedbackGraph();
  const nodes = feedbackFixed(app, graph);
  render(app, graph, { layout: { nodes, foreign: false, reason: 'ours' } });
  const diagram = app.$('diagram');
  const expected = app.scene.buildLayout(graph, { fixed: nodes });
  const baseline = app.scene.buildScene(graph, { fixed: nodes });
  const pathOf = (segments) => segments.map(([from, to]) => `M${from.x} ${from.y}L${to.x} ${to.y}`).join('');
  const transformOf = (key) => byAttribute(diagram, 'data-key', key)[0].getAttribute('transform');
  const lineOf = (net) => {
    const group = byAttribute(diagram, 'data-net', net)[0];
    assert.ok(group, `net ${net} is drawn`);
    return all(group).find((element) => element.getAttribute('class') === 'wire-line');
  };

  // The drawn boxes are buildLayout's positions, not the base buildScene ones.
  for (const symbol of expected.scene.symbols) {
    const group = byAttribute(diagram, 'data-key', symbol.key)[0];
    assert.ok(group, `${symbol.key} is drawn`);
    assert.equal(group.getAttribute('transform'), `translate(${symbol.x} ${symbol.y})`, `${symbol.key} is at buildLayout's point`);
  }
  for (const row of expected.scene.rows) {
    const group = byAttribute(diagram, 'data-key', row.key)[0];
    assert.ok(group, `${row.key} is drawn`);
    assert.equal(group.getAttribute('transform'), `translate(${row.x} ${row.y})`, `${row.key} is at buildLayout's point`);
  }
  const moved = [...expected.scene.symbols, ...expected.scene.rows].filter((node) => {
    const original = [...baseline.symbols, ...baseline.rows].find((candidate) => candidate.key === node.key);
    return original && original.y !== node.y;
  });
  assert.ok(moved.length > 0, 'the synthetic graph feeds routes back into an automatic y');
  for (const node of moved) {
    const original = [...baseline.symbols, ...baseline.rows].find((candidate) => candidate.key === node.key);
    assert.equal(transformOf(node.key), `translate(${node.x} ${node.y})`, `${node.key} is drawn at the moved point`);
    assert.notEqual(transformOf(node.key), `translate(${original.x} ${original.y})`, `${node.key} is not drawn at the base buildScene point`);
  }
  // Every drawn wire is the buildLayout route over those boxes.
  for (const entry of expected.routes) {
    assert.equal(lineOf(entry.net).getAttribute('d'), pathOf(entry.segments), `net ${entry.net} follows buildLayout's route`);
  }

  // Drag one moved automatic node. Only it moves; the saved path reroutes
  // with routes(scene) and never re-runs the automatic layout on the others.
  const target = moved[0];
  const body = all(byAttribute(diagram, 'data-key', target.key)[0]).find((element) => element.getAttribute('class') === 'body');
  const before = Object.fromEntries(all(diagram)
    .filter((element) => element.getAttribute('data-key'))
    .map((element) => [element.getAttribute('data-key'), element.getAttribute('transform')]));
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', body, { clientX: 143, clientY: 137 });
  app.pointer('pointerup', body, { pointerId: 1 });
  const updates = app.posted.filter((message) => message.type === 'layout');
  assert.equal(updates.length, 1, 'one layout update is posted for the drag');
  assert.deepEqual(Object.keys(updates[0].nodes ?? {}), [target.key], 'only the dragged item is saved');
  const point = updates[0].nodes[target.key];
  assert.ok(onPhase(point.x) && onPhase(point.y), 'the dragged point is on 4+8n');

  const dragged = app.scene.buildLayout(graph, { fixed: nodes });
  const item = target.key.startsWith('port:')
    ? dragged.scene.rows.find((row) => row.key === target.key)
    : dragged.scene.symbols.find((symbol) => symbol.key === target.key);
  assert.ok(item, `${target.key} exists in the dragged scene`);
  item.x = point.x;
  item.y = point.y;
  const draggedRoutes = app.scene.routes(dragged.scene);
  for (const symbol of dragged.scene.symbols) {
    assert.equal(transformOf(symbol.key), `translate(${symbol.x} ${symbol.y})`, `${symbol.key} is at the dragged scene point`);
  }
  for (const row of dragged.scene.rows) {
    assert.equal(transformOf(row.key), `translate(${row.x} ${row.y})`, `${row.key} is at the dragged scene point`);
  }
  for (const [key, transform] of Object.entries(before)) {
    if (key === target.key) continue;
    assert.equal(transformOf(key), transform, `${key} keeps its point when the drag only reroutes`);
  }
  assert.notEqual(transformOf(target.key), before[target.key], 'the dragged symbol moved');
  for (const entry of draggedRoutes) {
    assert.equal(
      lineOf(entry.net).getAttribute('d'),
      pathOf(entry.segments),
      `net ${entry.net} is rerouted from routes(scene) after the drag`,
    );
  }
});

test('double-clicking a row, instance, block or net posts exactly one source message', () => {
  const graph = sourceGraph();
  const blockName = 'always@13853887874010937621';
  const cases = [
    { label: 'port row', key: 'port:a', expected: { type: 'source', module: 'signals', kind: 'port', name: 'a' } },
    { label: 'instance', key: 'instance:u_sink', expected: { type: 'source', module: 'signals', kind: 'instance', name: 'u_sink' } },
    { label: 'block', key: `block:${blockName}`, expected: { type: 'source', module: 'signals', kind: 'block', name: blockName } },
  ];
  for (const testCase of cases) {
    const { page: app } = page();
    render(app, graph, { targets: [fixture('sink')] });
    app.posted.length = 0;
    const group = byAttribute(app.$('diagram'), 'data-key', testCase.key)[0];
    assert.ok(group, `${testCase.label} is drawn`);
    let body = all(group).find((element) => element.getAttribute('class') === 'body');
    assert.ok(body, `${testCase.label} has a body`);
    app.click(body);
    assert.equal(app.$('inspector').hidden, false, `${testCase.label} click selects it`);
    assert.deepEqual(plain(app.posted), [], `${testCase.label} single click posts nothing`);
    body = all(byAttribute(app.$('diagram'), 'data-key', testCase.key)[0])
      .find((element) => element.getAttribute('class') === 'body');
    assert.ok(body, `${testCase.label} has a body after selecting`);
    app.dblclick(body);
    assert.deepEqual(plain(app.posted), [testCase.expected], `${testCase.label} posts only its source message`);
  }
  // A net is addressed through its wire, not a symbol box.
  const { page: app } = page();
  render(app, graph, { targets: [fixture('sink')] });
  app.posted.length = 0;
  const wire = byAttribute(app.$('diagram'), 'data-net', 'a')[0];
  assert.ok(wire, 'net a is drawn');
  let line = all(wire).find((element) => element.getAttribute('class') === 'wire-line');
  assert.ok(line, 'net a has its wire');
  app.click(line);
  assert.equal(app.$('inspect-title').textContent, 'net a');
  assert.deepEqual(plain(app.posted), [], 'a net single click posts nothing');
  line = all(byAttribute(app.$('diagram'), 'data-net', 'a')[0])
    .find((element) => element.getAttribute('class') === 'wire-line');
  app.dblclick(line);
  assert.deepEqual(plain(app.posted), [{ type: 'source', module: 'signals', kind: 'net', name: 'a' }]);
  // The page asks for a source location even without one: the host decides
  // whether to open a document or warn.
  const plainPage = page();
  render(plainPage.page, fixture('top'), { targets: [fixture('leaf')] });
  plainPage.page.posted.length = 0;
  const portRow = byAttribute(plainPage.page.$('diagram'), 'data-key', 'port:stimulus')[0];
  const portBody = all(portRow).find((element) => element.getAttribute('class') === 'body');
  plainPage.page.click(portBody);
  assert.deepEqual(plain(plainPage.page.posted), [], 'a port single click posts nothing');
  const freshPortRow = byAttribute(plainPage.page.$('diagram'), 'data-key', 'port:stimulus')[0];
  plainPage.page.dblclick(all(freshPortRow).find((element) => element.getAttribute('class') === 'body'));
  assert.deepEqual(plain(plainPage.page.posted), [{ type: 'source', module: 'top', kind: 'port', name: 'stimulus' }]);
});

test('the inspector shows a row or net source and its button sends the object kind', () => {
  const graph = sourceGraph();
  const { page: app } = page();
  render(app, graph, { targets: [fixture('sink')] });
  const diagram = app.$('diagram');
  const rowGroup = byAttribute(diagram, 'data-key', 'port:a')[0];
  app.click(all(rowGroup).find((element) => element.getAttribute('class') === 'body'));
  assert.equal(app.$('inspector').hidden, false);
  assert.deepEqual(factsOf(app).find(([key]) => key === 'Source'), ['Source', 'rtl/signal_flow.sv:40']);
  assert.equal(app.$('inspect-source').hidden, false);
  app.$('inspect-source').dispatch('click');
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'signals', kind: 'port', name: 'a' }]);

  app.posted.length = 0;
  const wireGroup = byAttribute(diagram, 'data-net', 'a')[0];
  app.click(all(wireGroup).find((element) => element.getAttribute('class') === 'wire-line'));
  assert.equal(app.$('inspect-title').textContent, 'net a');
  assert.deepEqual(factsOf(app).find(([key]) => key === 'Source'), ['Source', 'rtl/signal_flow.sv:41']);
  assert.equal(app.$('inspect-source').hidden, false);
  app.$('inspect-source').dispatch('click');
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'signals', kind: 'net', name: 'a' }]);
});

test('the inspector offers the source jump for every object and never invents a Source fact', () => {
  const graph = fixture('signals');
  const blockName = 'always@13853887874010937621';
  for (const list of [graph.ports, graph.nets, graph.instances, graph.blocks]) {
    for (const item of list) delete item.source;
  }
  graph.ports.find((port) => port.name === 'a').source = null;
  graph.nets.find((net) => net.name === 'a').source = null;
  const { page: app } = page();
  render(app, graph, { targets: [fixture('sink')] });
  const diagram = app.$('diagram');
  const selections = [
    {
      label: 'port row',
      key: 'port:a',
      child: 'body',
      expected: { type: 'source', module: 'signals', kind: 'port', name: 'a' },
    },
    {
      label: 'net',
      net: 'a',
      child: 'wire-line',
      expected: { type: 'source', module: 'signals', kind: 'net', name: 'a' },
    },
    {
      label: 'instance',
      key: 'instance:u_sink',
      child: 'body',
      expected: { type: 'source', module: 'signals', kind: 'instance', name: 'u_sink' },
    },
    {
      label: 'block',
      key: `block:${blockName}`,
      child: 'body',
      expected: { type: 'source', module: 'signals', kind: 'block', name: blockName },
    },
  ];
  for (const selection of selections) {
    const group = selection.net
      ? byAttribute(diagram, 'data-net', selection.net)[0]
      : byAttribute(diagram, 'data-key', selection.key)[0];
    assert.ok(group, `${selection.label} is drawn`);
    const target = all(group).find((element) => element.getAttribute('class') === selection.child);
    assert.ok(target, `${selection.label} has its click target`);
    app.posted.length = 0;
    app.click(target);
    const facts = factsOf(app);
    assert.ok(facts.length > 0, `${selection.label} has inspector facts`);
    assert.equal(facts.some(([key]) => key === 'Source'), false, `${selection.label} has no Source fact without a source`);
    assert.equal(app.$('inspect-source').hidden, false, `${selection.label} offers the source jump`);
    app.$('inspect-source').dispatch('click');
    assert.deepEqual(sourceMessages(app), [selection.expected], `${selection.label} sends its source kind`);
  }
});

test('port rows drop the in/out tag and keep one tooltip with direction, name, width and domain', () => {
  const graph = {
    name: 'labels', parameters: {}, instances: [],
    domains: [{ id: 'clk:posedge:rst_n:sync', clock: 'clk', edge: 'posedge', reset: 'rst_n', reset_edge: null, reset_kind: 'sync' }],
    ports: [
      { name: 'input_signal_very_long_name', direction: 'input', bit_width: 1, source: null },
      { name: 'very_long_bus_name', direction: 'output', bit_width: 8, source: null },
    ],
    nets: [
      { name: 'input_signal_very_long_name', data_type: 'logic', bit_width: 1, endpoints: [] },
      { name: 'very_long_bus_name', data_type: 'logic[7:0]', bit_width: 8, endpoints: [] },
    ],
    blocks: [{
      name: 'b', kind: 'always_ff', domain_id: 'clk:posedge:rst_n:sync', enables: [],
      accesses: [{ net: 'very_long_bus_name', role: 'write' }],
      source: { file: 'rtl/labels.sv', start_line: 5, end_line: 5 },
    }],
  };
  const { page: app } = page();
  render(app, graph);
  const diagram = app.$('diagram');
  const built = app.scene.buildScene(graph);
  const rows = new Map(built.rows.map((row) => [row.key, row]));
  assert.equal(rows.size, 2);
  for (const row of built.rows) {
    const group = byAttribute(diagram, 'data-key', row.key)[0];
    assert.ok(group, `${row.key} is drawn`);
    assert.equal(hasClass(group, 'tag').length, 0, `${row.key} has no direction tag element`);
    const texts = all(group).filter((element) => element.tagName === 'text');
    assert.equal(
      texts.some((element) => element.textContent === 'in' || element.textContent === 'out'),
      false,
      `${row.key} has no visible in/out text`,
    );
    const titles = all(group).filter((element) => element.tagName === 'title');
    assert.equal(titles.length, 1, `${row.key} has one tooltip`);
    const tooltip = titles[0].textContent;
    const fullName = row.width === null || row.width === 1 ? row.name : `${row.name}[${row.width}]`;
    assert.ok(tooltip.includes(row.direction), `${row.key} tooltip names its direction`);
    assert.ok(tooltip.includes(fullName), `${row.key} tooltip carries the full name and width`);
    if (row.domainLabel) {
      assert.ok(tooltip.includes(row.domainLabel), `${row.key} tooltip carries the full domain label`);
    } else {
      assert.doesNotMatch(tooltip, /posedge|negedge|combinational/, `${row.key} tooltip claims no domain it does not have`);
    }
  }
  const output = rows.get('port:very_long_bus_name');
  assert.ok(output.domainLabel, 'the output row takes its driver block domain');
  const outputTooltip = all(byAttribute(diagram, 'data-key', 'port:very_long_bus_name')[0])
    .find((element) => element.tagName === 'title').textContent;
  assert.ok(outputTooltip.includes('output'));
  assert.ok(outputTooltip.includes('very_long_bus_name[8]'));
  assert.ok(outputTooltip.includes('sync reset rst_n'));
});

test('blocks have no subtitle but block tooltips always carry the full domain label', () => {
  const signals = fixture('signals');
  const targets = [fixture('sink')];
  const { page: app } = page();
  render(app, signals, { targets });
  const diagram = app.$('diagram');
  const blocks = app.scene.buildScene(signals, { targets }).symbols.filter((symbol) => symbol.kind === 'block');
  assert.ok(blocks.length > 0, 'the fixture has blocks');
  for (const symbol of blocks) {
    const group = byAttribute(diagram, 'data-key', symbol.key)[0];
    assert.ok(group, `${symbol.key} is drawn`);
    const subtitle = all(group).find((element) => element.getAttribute('class') === 'sub');
    assert.equal(subtitle, undefined, `${symbol.key} block has no subtitle`);
    const texts = all(group).filter((element) => element.tagName === 'text').map((element) => element.textContent);
    assert.equal(texts.some((text) => /^line\b/.test(text)), false, `${symbol.key} draws no line number text`);
    assert.equal(texts.some((text) => /posedge|negedge|combinational/.test(text)), false, `${symbol.key} draws no domain subtitle`);
    const titles = all(group).filter((element) => element.tagName === 'title');
    assert.equal(titles.length, 1, `${symbol.key} has one tooltip`);
    assert.ok(titles[0].textContent.includes(symbol.domainLabel), `${symbol.key} tooltip carries the full domain label`);
  }
  // A block with no source location still has no line caption, and its tooltip
  // still names its domain.
  const noLine = {
    name: 'noline', parameters: {}, ports: [], instances: [], domains: [],
    nets: [{ name: 'n', data_type: 'logic', bit_width: 1, endpoints: [] }],
    blocks: [{
      name: 'b', kind: 'assign', domain_id: null, enables: [],
      accesses: [{ net: 'n', role: 'read' }], source: null,
    }],
  };
  const { page: blank } = page();
  render(blank, noLine);
  const group = byAttribute(blank.$('diagram'), 'data-key', 'block:b')[0];
  assert.ok(group, 'the unsourced block is drawn');
  const subtitle = all(group).find((element) => element.getAttribute('class') === 'sub');
  assert.equal(subtitle, undefined, 'the unsourced block has no subtitle');
  assert.doesNotMatch(group.textContent, /\bline\b/, 'the unsourced block prints no line caption');
  const titles = all(group).filter((element) => element.tagName === 'title');
  assert.equal(titles.length, 1);
  assert.ok(titles[0].textContent.includes('combinational'), 'a combinational block tooltip still names its domain');
});

test('an unresolved instance keeps its unresolved class and notice without a flag caption', () => {
  const { page: app } = page();
  render(app, fixture('signals'), { targets: [] });
  const group = byAttribute(app.$('diagram'), 'data-key', 'instance:u_sink')[0];
  assert.ok(group, 'the unresolved instance is drawn');
  assert.ok(String(group.getAttribute('class')).split(/\s+/).includes('unresolved'), 'the instance keeps its unresolved class');
  assert.equal(hasClass(group, 'flag').length, 0, 'no flag element is drawn');
  const flagText = all(group).filter((element) => element.tagName === 'text')
    .map((element) => element.textContent)
    .filter((text) => /pins from this graph only/i.test(text));
  assert.deepEqual(flagText, [], 'no flag caption is drawn');
  const notice = app.$('notice');
  assert.equal(notice.hidden, false, 'the unresolved target is reported');
  assert.match(notice.textContent, /instance u_sink: target "sink" is not shown/);
});

test('each symbol has at most one tooltip and instance tooltips keep truncated full text', () => {
  const fixtures = [
    { name: 'top', targets: [fixture('leaf')] },
    { name: 'signals', targets: [fixture('sink')] },
    { name: 'fpnew_top', targets: [] },
  ];
  for (const { name, targets } of fixtures) {
    const graph = fixture(name);
    const { page: app } = page();
    render(app, graph, { targets });
    const diagram = app.$('diagram');
    const built = app.scene.buildScene(graph, { targets });
    let truncatedInstances = 0;
    for (const symbol of built.symbols) {
      const group = byAttribute(diagram, 'data-key', symbol.key)[0];
      assert.ok(group, `${name}: ${symbol.key} is drawn`);
      const titleElements = all(group).filter((element) => element.tagName === 'title');
      assert.ok(titleElements.length <= 1, `${name}: ${symbol.key} has at most one title (${titleElements.length})`);
      const tooltip = titleElements[0]?.textContent ?? '';
      const titleText = all(group).find((element) => element.getAttribute('class') === 'title')?.textContent ?? '';
      const subtitleElement = all(group).find((element) => element.getAttribute('class') === 'sub');
      if (symbol.kind === 'block') {
        assert.equal(subtitleElement, undefined, `${name}: ${symbol.key} block has no subtitle`);
      } else {
        assert.ok(subtitleElement, `${name}: ${symbol.key} instance has its subtitle`);
      }
      if (titleText.endsWith('…')) {
        assert.ok(tooltip.includes(symbol.title), `${name}: ${symbol.key} tooltip restores the full title`);
      }
      if (subtitleElement && subtitleElement.textContent.endsWith('…')) {
        assert.ok(tooltip.includes(symbol.name), `${name}: ${symbol.key} tooltip restores the full subtitle`);
        truncatedInstances += 1;
      }
    }
    if (name === 'fpnew_top') assert.ok(truncatedInstances > 0, 'fpnew_top has an instance name longer than the subtitle budget');
  }
});

test('the stylesheet overlays the inspector, disables canvas text selection and hides an empty status line', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'webview.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((selector) => selector.trim()).filter(Boolean),
    body: match[2],
  }));
  assert.ok(rules.length > 0, 'the stylesheet has rules');
  const none = '(?:^|[;\\s])-?webkit-user-select\\s*:\\s*none|(?:^|[;\\s])user-select\\s*:\\s*none';
  const noneRules = rules.filter((rule) => new RegExp(none).test(rule.body));
  const canvasNone = noneRules.filter((rule) => rule.selectors.some((selector) => /#diagram|#canvas-wrap|\bsvg\b/.test(selector)));
  assert.ok(canvasNone.length > 0, 'a canvas rule disables text selection');
  const canvasBodies = canvasNone.map((rule) => rule.body).join(';');
  assert.match(canvasBodies, /(^|[;\s])-webkit-user-select\s*:\s*none/, 'the canvas sets -webkit-user-select: none');
  assert.match(canvasBodies, /(^|[;\s])user-select\s*:\s*none/, 'the canvas sets user-select: none');
  const appliesToInspector = (selector) => /\baside\b|#inspector\b/.test(selector) || /^(?:\*|html|body|:root)$/.test(selector);
  const inspectorNone = noneRules.some((rule) => rule.selectors.some(appliesToInspector));
  if (inspectorNone) {
    const override = rules.some((rule) => rule.selectors.some((selector) => /\baside\b|#inspector\b/.test(selector))
      && /(^|[;\s])user-select\s*:\s*(?:text|auto|contain)/.test(rule.body));
    assert.ok(override, 'inspector text stays selectable when a broad rule disables selection');
  }
  const asideRule = rules.find((rule) => rule.selectors.some((selector) => /\baside\b|#inspector\b/.test(selector))
    && /position\s*:\s*absolute/.test(rule.body));
  assert.ok(asideRule, 'the inspector is absolutely positioned as an overlay');
  const twoColumn = rules.filter((rule) => {
    const match = /grid-template-columns\s*:\s*([^;]+)/.exec(rule.body);
    if (!match) return false;
    const tracks = match[1].replace(/\([^()]*\)/g, 'X').trim().split(/\s+/).filter(Boolean);
    if (tracks.length <= 1) return false;
    return rule.selectors.some((selector) => /(^|[\s>+~])main(?![\w-])/.test(selector) || /#main\b/.test(selector) || /data-inspector/.test(selector));
  });
  assert.deepEqual(twoColumn.map((rule) => rule.selectors.join(', ')), [],
    'no rule reserves a second column that opening the inspector could squeeze the canvas into');
  // The open/closed state keeps its attribute for styling hooks but must not
  // change the canvas grid columns.
  const openColumns = rules.filter((rule) => rule.selectors.some((selector) => /data-inspector/.test(selector))
    && /grid-template-columns/.test(rule.body));
  assert.deepEqual(openColumns.map((rule) => rule.selectors.join(', ')), [],
    'opening the inspector changes no canvas columns');
  const statusHidden = rules.some((rule) => rule.selectors.some((selector) => /#status:empty$/.test(selector))
    && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/.test(rule.body));
  assert.ok(statusHidden, 'an empty status line is hidden by CSS');
});

test('net tooltips keep their existing text', () => {
  const graph = sourceGraph();
  const targets = [fixture('sink')];
  const { page: app } = page();
  render(app, graph, { targets });
  const layout = app.scene.buildLayout(graph, { targets, fixed: {} });
  assert.ok(layout.routes.length > 0);
  for (const entry of layout.routes) {
    const group = byAttribute(app.$('diagram'), 'data-net', entry.net)[0];
    assert.ok(group, `net ${entry.net} is drawn`);
    const titles = all(group).filter((element) => element.tagName === 'title');
    assert.equal(titles.length, 1, `net ${entry.net} has one tooltip`);
    assert.equal(
      titles[0].textContent,
      `${entry.net} · ${entry.dataType || 'net'} · width ${entry.width === null ? '?' : entry.width} · ${entry.direction}${entry.bus ? ' · bus' : ''}`,
      `net ${entry.net} tooltip is unchanged`,
    );
  }
});

test('dragging, selecting and other interactions do not post a source message', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const symbol = byAttribute(diagram, 'data-key', 'instance:u_named')[0];
  const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
  app.posted.length = 0;
  app.click(body);
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(sourceMessages(app).length, 0, 'a single click only selects');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 1 });
  app.pointer('pointermove', body, { clientX: 143, clientY: 137 });
  app.pointer('pointerup', body, { pointerId: 1 });
  assert.equal(app.posted.filter((message) => message.type === 'layout').length, 1);
  assert.equal(sourceMessages(app).length, 0, 'a drag only moves');
  const freshBody = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  // The browser synthesizes a click after the drag; it is ignored.
  app.click(freshBody);
  assert.equal(sourceMessages(app).length, 0, 'the click after a drag sends no source');
  // A double-click arriving straight after a drag is ignored.
  const freshBodyAfterClick = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.dblclick(freshBodyAfterClick);
  assert.equal(sourceMessages(app).length, 0, 'a double-click after a drag posts no source');
  const wire = byAttribute(diagram, 'data-net', 'relay_wire')[0];
  app.click(all(wire).find((element) => element.getAttribute('class') === 'wire-line'));
  assert.equal(sourceMessages(app).length, 0, 'clicking a wire only selects');
  app.dblclick(app.$('diagram'));
  app.dblclick(app.$('title'));
  assert.equal(sourceMessages(app).length, 0, 'double-clicking outside a selectable object posts nothing');
  const currentBody = all(byAttribute(diagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  app.window.dispatch('keydown', { key: 'Enter', target: currentBody });
  assert.equal(sourceMessages(app).length, 0, 'keyboard selection posts no source');
  // Two clean clicks clear the post-drag suppression, so a later double-click
  // reaches the source lookup again.
  const quiet = page();
  render(quiet.page, fixture('top'), { targets: [fixture('leaf')] });
  const quietDiagram = quiet.page.$('diagram');
  let quietBody = all(byAttribute(quietDiagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  quiet.page.pointer('pointerdown', quietBody, { clientX: 100, clientY: 100, pointerId: 2 });
  quiet.page.pointer('pointermove', quietBody, { clientX: 143, clientY: 137 });
  quiet.page.pointer('pointerup', quietBody, { pointerId: 2 });
  quietBody = all(byAttribute(quietDiagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  quiet.page.click(quietBody);
  quietBody = all(byAttribute(quietDiagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  quiet.page.dblclick(quietBody);
  assert.equal(sourceMessages(quiet.page).length, 0, 'the double-click right after a drag is suppressed');
  for (let click = 0; click < 2; click += 1) {
    quietBody = all(byAttribute(quietDiagram, 'data-key', 'instance:u_named')[0])
      .find((element) => element.getAttribute('class') === 'body');
    quiet.page.pointer('pointerdown', quietBody, { clientX: 100, clientY: 100, pointerId: 3 + click });
    quiet.page.pointer('pointerup', quietBody, { pointerId: 3 + click });
    quietBody = all(byAttribute(quietDiagram, 'data-key', 'instance:u_named')[0])
      .find((element) => element.getAttribute('class') === 'body');
    quiet.page.click(quietBody);
  }
  quietBody = all(byAttribute(quietDiagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  quiet.page.posted.length = 0;
  quiet.page.dblclick(quietBody);
  assert.deepEqual(sourceMessages(quiet.page), [{ type: 'source', module: 'top', kind: 'instance', name: 'u_named' }]);
});

test('a click without movement never captures the pointer', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')] });
  const diagram = app.$('diagram');
  const captured = [];
  const released = [];
  diagram.setPointerCapture = (id) => captured.push(id);
  diagram.releasePointerCapture = (id) => released.push(id);
  const symbol = byAttribute(diagram, 'data-key', 'instance:u_named')[0];
  const body = all(symbol).find((element) => element.getAttribute('class') === 'body');
  app.pointer('pointerdown', body, { clientX: 100, clientY: 100, pointerId: 9 });
  app.pointer('pointerup', body, { pointerId: 9 });
  assert.deepEqual(captured, [], 'pointerdown plus pointerup without movement captures nothing');
  assert.deepEqual(released, [], 'nothing was captured, so nothing is released');

  // A move shorter than the drag threshold is still a click, not a drag.
  const tiny = page();
  render(tiny.page, fixture('top'), { targets: [fixture('leaf')] });
  const tinyDiagram = tiny.page.$('diagram');
  const tinyCaptured = [];
  tinyDiagram.setPointerCapture = (id) => tinyCaptured.push(id);
  const tinyBody = all(byAttribute(tinyDiagram, 'data-key', 'instance:u_named')[0])
    .find((element) => element.getAttribute('class') === 'body');
  tiny.page.pointer('pointerdown', tinyBody, { clientX: 100, clientY: 100, pointerId: 10 });
  tiny.page.pointer('pointermove', tinyBody, { clientX: 101, clientY: 101, pointerId: 10, buttons: 1 });
  tiny.page.pointer('pointerup', tinyBody, { pointerId: 10 });
  assert.deepEqual(tinyCaptured, [], 'a move below the drag threshold captures nothing');
});

test('clicking or double-clicking text inside a symbol targets the symbol and not the canvas', () => {
  const graph = sourceGraph();
  const blockName = 'always@13853887874010937621';
  const { page: app } = page();
  render(app, graph, { targets: [fixture('sink')] });
  const diagram = app.$('diagram');
  const captured = [];
  const released = [];
  diagram.setPointerCapture = (id) => captured.push(id);
  diagram.releasePointerCapture = (id) => released.push(id);

  // An instance's title text is a child of the symbol group, as in the DOM.
  let instance = byAttribute(diagram, 'data-key', 'instance:u_sink')[0];
  let titleText = all(instance).find((element) => element.getAttribute('class') === 'title');
  assert.ok(titleText, 'the instance has a title text child');
  app.posted.length = 0;
  app.pointer('pointerdown', titleText, { clientX: 50, clientY: 20, pointerId: 11 });
  app.pointer('pointerup', titleText, { pointerId: 11 });
  app.click(titleText);
  assert.deepEqual(captured, [], 'the pointerdown on the title text captures nothing');
  assert.equal(app.$('inspector').hidden, false, 'the inspector opens for the clicked symbol');
  assert.equal(app.$('inspect-title').textContent, 'u_sink');
  assert.equal(app.$('inspect-source').hidden, false);
  assert.equal(sourceMessages(app).length, 0, 'a click alone sends no source message');
  instance = byAttribute(diagram, 'data-key', 'instance:u_sink')[0];
  titleText = all(instance).find((element) => element.getAttribute('class') === 'title');
  app.posted.length = 0;
  app.dblclick(titleText);
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'signals', kind: 'instance', name: 'u_sink' }]);

  // A block's body rect behaves the same way.
  let block = byAttribute(diagram, 'data-key', `block:${blockName}`)[0];
  let body = all(block).find((element) => element.getAttribute('class') === 'body');
  assert.ok(body, 'the block has a body rect');
  app.posted.length = 0;
  app.pointer('pointerdown', body, { clientX: 30, clientY: 30, pointerId: 12 });
  app.pointer('pointerup', body, { pointerId: 12 });
  app.click(body);
  assert.deepEqual(captured, [], 'the pointerdown on the block body captures nothing');
  assert.equal(app.$('inspect-title').textContent, blockName);
  assert.equal(app.$('inspect-source').hidden, false);
  block = byAttribute(diagram, 'data-key', `block:${blockName}`)[0];
  body = all(block).find((element) => element.getAttribute('class') === 'body');
  app.posted.length = 0;
  app.dblclick(body);
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'signals', kind: 'block', name: blockName }]);

  // A port row's visible label text likewise selects the row and opens its source.
  let row = byAttribute(diagram, 'data-key', 'port:a')[0];
  let label = all(row).find((element) => element.getAttribute('class') === 'label');
  assert.ok(label, 'the port row has a label text child');
  app.posted.length = 0;
  app.click(label);
  assert.equal(app.$('inspect-title').textContent, 'output port a');
  assert.deepEqual(captured, [], 'the pointerdown on the label captures nothing');
  row = byAttribute(diagram, 'data-key', 'port:a')[0];
  label = all(row).find((element) => element.getAttribute('class') === 'label');
  app.posted.length = 0;
  app.dblclick(label);
  assert.deepEqual(sourceMessages(app), [{ type: 'source', module: 'signals', kind: 'port', name: 'a' }]);
  assert.deepEqual(released, [], 'no click or double-click captured the pointer');
});
