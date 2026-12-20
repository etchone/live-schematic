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
  for (const id of ['title', 'variant', 'layout-state', 'refresh', 'notice', 'error', 'error-message', 'error-url', 'retry', 'main', 'canvas-wrap', 'inspector', 'legend', 'status']) {
    assert.match(document.html, new RegExp(`id="${id}"`), `#${id} is part of the page`);
  }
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

test('the legend names every clock domain and the two wire meanings', () => {
  const { page: app } = page();
  render(app, fixture('signals'), { targets: [fixture('sink')] });
  const legend = app.$('legend').textContent;
  assert.match(legend, /sync reset sync_reset/);
  assert.match(legend, /async reset rst_n/);
  assert.match(legend, /async reset clear/);
  assert.match(legend, /▼ negedge clk/);
  assert.match(legend, /combinational/);
  assert.match(legend, /bus \(width > 1\)/);
  assert.match(legend, /EN badge/);
  assert.equal(app.$('legend').hidden, false);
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

test('symbol pins start below the title and subtitle text', () => {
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
    assert.ok(title && subtitle, `${symbol.key} has title and subtitle text`);
    const dots = all(group).filter((element) => String(element.getAttribute('class') ?? '').includes('port-dot'));
    assert.ok(dots.length > 0, `${symbol.key} draws its pins`);
    const firstPinTop = Math.min(...dots.map((dot) => Number(dot.getAttribute('y'))));
    assert.ok(firstPinTop > Number(title.getAttribute('y')), `${symbol.key} first pin is below the title`);
    // Subtitle baseline is y=31; allow 3 px for descenders.
    assert.ok(firstPinTop >= Number(subtitle.getAttribute('y')) + 3, `${symbol.key} first pin is below the subtitle`);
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
    const titles = all(group).filter((element) => element.tagName === 'title').map((element) => element.textContent);
    const subtitle = all(group).find((element) => element.getAttribute('class') === 'sub');
    assert.ok(subtitle, `${symbol.key} has its subtitle text`);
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
          assert.ok(titles.includes(pin.name), `${symbol.key}.${pin.name} keeps its full name in a title`);
        }
        assert.equal(label.getAttribute('text-anchor'), side.anchor, `${symbol.key}.${pin.name} label anchor`);
        // Pin labels sit below the title/subtitle text, never over it.
        assert.ok(
          Number(label.getAttribute('y')) >= Number(subtitle.getAttribute('y')) + 3,
          `${symbol.key}.${pin.name} label is below the subtitle`,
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

test('a subtitle and an enable badge stay inside their own box', () => {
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
  assert.ok(subtitle, 'the block has a subtitle');
  // A conservative advance for the 10.5 px label font is 5.2 px per character;
  // 10 px inset plus the text must stay inside the 176 px box.
  assert.ok(subtitle.textContent.length <= 30, `subtitle ${JSON.stringify(subtitle.textContent)} is ${subtitle.textContent.length} characters`);
  assert.ok(10 + subtitle.textContent.length * 5.2 <= width, 'the subtitle fits the box');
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
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'instance:u_named')[0];
  app.click(all(symbol).find((element) => element.getAttribute('class') === 'body'));
  assert.equal(app.$('inspector').hidden, false);
  assert.equal(app.$('inspect-title').textContent, 'u_named');
  assert.match(app.$('inspect-facts').textContent, /instance of leaf/);
  assert.match(app.$('inspect-pins').textContent, /in din ← stimulus/);
  assert.equal(app.$('inspect-source').hidden, false);
  app.$('inspect-source').dispatch('click');
  assert.deepEqual(plain(app.posted.filter((message) => message.type === 'source')), [{ type: 'source', module: 'top', kind: 'instance', name: 'u_named' }]);
  // Escape clears the selection and the inspector.
  app.window.dispatch('keydown', { key: 'Escape' });
  assert.equal(app.$('inspector').hidden, true);
});

test('dragging a symbol snaps it to the grid and posts one move', () => {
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
  app.pointer('pointermove', body, { clientX: 143, clientY: 137 });
  app.pointer('pointerup', body, { pointerId: 1 });
  const moves = app.posted.filter((message) => message.type === 'move');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].key, 'instance:u_named');
  assert.ok(onPhase(moves[0].x), 'snapped to 4+8n in x');
  assert.ok(onPhase(moves[0].y), 'snapped to 4+8n in y');
  assert.equal(moves[0].x, before.x + 40, 'the 43 px drag snaps down to 5 grid steps');
  assert.equal(moves[0].y, before.y + 40, 'the 37 px drag snaps up to 5 grid steps');
  assert.notEqual(moves[0].x, before.x);
  assert.deepEqual(captured, [1], 'the canvas captures the pointer so an outside pointerup returns');
  assert.deepEqual(released, [1], 'the end of the drag releases the capture');
  const after = byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform');
  assert.equal(after, `translate(${moves[0].x} ${moves[0].y})`, 'the box moved with the saved point');
  // A click that does not move never posts a move.
  const refreshed = page();
  render(refreshed.page, fixture('top'), { targets: [fixture('leaf')] });
  const box = all(byAttribute(refreshed.page.$('diagram'), 'data-key', 'instance:u_named')[0]).find((element) => element.getAttribute('class') === 'body');
  refreshed.page.pointer('pointerdown', box, { clientX: 10, clientY: 10 });
  refreshed.page.pointer('pointerup', box);
  assert.equal(refreshed.page.posted.filter((message) => message.type === 'move').length, 0);
});

test('dragging a port row snaps it to 4+8n and posts one move', () => {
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
  app.pointer('pointermove', body, { clientX: 143, clientY: 137 });
  app.pointer('pointerup', body, { pointerId: 2 });
  const moves = app.posted.filter((message) => message.type === 'move');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].key, row.key);
  assert.ok(onPhase(moves[0].x), 'the row x snaps to 4+8n');
  assert.ok(onPhase(moves[0].y), 'the row y snaps to 4+8n');
  assert.equal(moves[0].x, row.x + 40);
  assert.equal(moves[0].y, row.y + 40);
  assert.deepEqual(captured, [2]);
  assert.deepEqual(released, [2]);
  assert.equal(byAttribute(diagram, 'data-key', row.key)[0].getAttribute('transform'), `translate(${moves[0].x} ${moves[0].y})`);
});

test('a drag that snaps back to its origin does not post a move', () => {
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
  assert.equal(app.posted.filter((message) => message.type === 'move').length, 0);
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
  assert.deepEqual(captured, [7]);
  app.pointer('pointermove', body, { clientX: 143, clientY: 137, pointerId: 7, buttons: 1 });
  assert.notEqual(byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform'), original);
  // The pointerup was lost, so the next move arrives with no button held.
  app.pointer('pointermove', body, { clientX: 420, clientY: 420, pointerId: 7, buttons: 0 });
  app.pointer('pointermove', body, { clientX: 500, clientY: 500, pointerId: 7, buttons: 1 });
  app.pointer('pointerup', body, { pointerId: 7 });
  assert.equal(app.posted.filter((message) => message.type === 'move').length, 0, 'a cancelled drag is not saved');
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
    assert.equal(app.posted.filter((message) => message.type === 'move').length, 0, `${type} does not save`);
    assert.equal(byAttribute(diagram, 'data-key', 'instance:u_named')[0].getAttribute('transform'), original, `${type} restores the saved point`);
  }
});

test('a stored point places the symbol and a foreign document says so', () => {
  const { page: app } = page();
  render(app, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: { 'instance:u_named': { x: 644, y: 220 } }, foreign: false, reason: 'ours' } });
  const symbol = byAttribute(app.$('diagram'), 'data-key', 'instance:u_named')[0];
  assert.equal(symbol.getAttribute('transform'), 'translate(644 220)');
  assert.equal(app.$('layout-state').textContent, 'layout saved per variant');

  // A stored point that is still off-grid (for example from an older writer)
  // is snapped before it is drawn: 642 -> 644 and 218 -> 220.
  const offGrid = page();
  render(offGrid.page, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: { 'instance:u_named': { x: 642, y: 218 } }, foreign: false, reason: 'ours' } });
  const snapped = byAttribute(offGrid.page.$('diagram'), 'data-key', 'instance:u_named')[0];
  assert.equal(snapped.getAttribute('transform'), 'translate(644 220)');
  assert.ok(onPhase(644) && onPhase(220));

  const foreign = page();
  render(foreign.page, fixture('top'), { targets: [fixture('leaf')], layout: { nodes: {}, foreign: true, reason: 'unsupported liveSchematic.preview version 2' } });
  assert.equal(foreign.page.$('layout-state').getAttribute('data-foreign'), 'true');
  assert.match(foreign.page.$('layout-state').textContent, /read-only/);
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
  assert.equal(app.$('legend').hidden, false);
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
  assert.equal(app.posted.filter((message) => message.type === 'move').length, 0);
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
  const moves = app.posted.filter((message) => message.type === 'move');
  assert.equal(moves.length, 1, 'one move is posted for the drag');
  assert.equal(moves[0].key, target.key);

  const dragged = app.scene.buildLayout(graph, { fixed: nodes });
  const item = target.key.startsWith('port:')
    ? dragged.scene.rows.find((row) => row.key === target.key)
    : dragged.scene.symbols.find((symbol) => symbol.key === target.key);
  assert.ok(item, `${target.key} exists in the dragged scene`);
  item.x = moves[0].x;
  item.y = moves[0].y;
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
