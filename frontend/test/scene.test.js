'use strict';

// The graph conversion, asserted against real backend responses captured from
// the C++ backend (test/fixtures). Every expectation names the backend field or
// rule it comes from, so a converter change that loses information fails here
// rather than in a rendering nobody reads.
//
// Captured with:
//   live-schematic-backend -f list.f db.sqlite --port 0
//   GET /api/modules/top, /leaf, /signals, /sink

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, loadScene } = require('./helpers');
const scene = loadScene();

// scene.js runs in its own context, so its arrays and objects have that
// context's prototypes; plain() turns a value into ordinary data for deepEqual.
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const byKey = (built, key) => built.symbols.find((symbol) => symbol.key === key);
const pinNames = (pins) => pins.map((pin) => pin.name);

test('rows: every module port on its side, keyed port:<name>', () => {
  const built = scene.buildScene(fixture('signals'), { targets: [fixture('sink')] });
  assert.deepEqual(plain(built.problems), []);
  assert.deepEqual(plain(built.rows.map((row) => [row.key, row.name, row.direction])), [
      ['port:b', 'b', 'input'], ['port:c', 'c', 'input'], ['port:clear', 'clear', 'input'],
      ['port:clk', 'clk', 'input'], ['port:fast_clk', 'fast_clk', 'input'], ['port:rst_n', 'rst_n', 'input'],
      ['port:sync_reset', 'sync_reset', 'input'],
      ['port:a', 'a', 'output'], ['port:q_async', 'q_async', 'output'], ['port:q_comb', 'q_comb', 'output'],
      ['port:q_fast', 'q_fast', 'output'], ['port:q_ff', 'q_ff', 'output'], ['port:q_neg', 'q_neg', 'output'],
      ['port:q_sync', 'q_sync', 'output'],
    ],
  );
  const input = built.rows.find((row) => row.direction === 'input');
  const output = built.rows.find((row) => row.direction === 'output');
  assert.ok(input.x < output.x, 'inputs sit left of outputs');
});

test('instances: pins, directions and nets come from the graph\'s endpoint rows', () => {
  const top = fixture('top');
  const built = scene.buildScene(top, { targets: [fixture('leaf')] });
  assert.deepEqual(plain(built.problems), []);
  const uNamed = byKey(built, 'instance:u_named');
  assert.equal(uNamed.kind, 'instance');
  assert.equal(uNamed.title, 'leaf');
  assert.equal(uNamed.resolved, true);
  assert.deepEqual(plain(uNamed.inPins.map((pin) => [pin.name, pin.direction, pin.net])), [['din', 'input', 'stimulus']]);
  assert.deepEqual(plain(uNamed.outPins.map((pin) => [pin.name, pin.direction, pin.net])), [['dout', 'output', 'relay_wire']]);
  const positional = byKey(built, 'instance:u_positional');
  assert.deepEqual(plain(positional.inPins.map((pin) => [pin.name, pin.net])), [['din', 'relay_wire']]);
  assert.deepEqual(plain(positional.outPins.map((pin) => [pin.name, pin.net])), [['dout', 'relay_logic']]);
  const tail = byKey(built, 'instance:u_tail');
  assert.deepEqual(plain(tail.inPins.map((pin) => [pin.name, pin.net])), [['din', 'relay_logic']]);
  assert.deepEqual(plain(tail.outPins.map((pin) => [pin.name, pin.net])), [['dout', 'result']]);
  // The leaf's own module graph is a different module: no instances.
  assert.deepEqual(plain(scene.buildScene(fixture('leaf')).symbols), []);
});

test('instances without the target graph keep the pins their nets prove', () => {
  const built = scene.buildScene(fixture('top'));
  const uNamed = byKey(built, 'instance:u_named');
  assert.equal(uNamed.resolved, false);
  assert.equal(uNamed.resolved, false, 'the target graph was not fetched');
  assert.match(built.problems.join('\n'), /instance u_named: target "leaf" is not shown/);
  assert.deepEqual(plain(uNamed.inPins.map((pin) => [pin.name, pin.direction, pin.net])), [['din', 'input', 'stimulus']]);
  assert.deepEqual(plain(uNamed.outPins.map((pin) => [pin.name, pin.net])), [['dout', 'relay_wire']]);
});

test('blocks: accesses become pins, enables are a badge, clock and reset are control pins', () => {
  const built = scene.buildScene(fixture('signals'), { targets: [fixture('sink')] });
  const multi = byKey(built, 'block:always@13853887874010937621');
  assert.equal(multi.kind, 'block');
  assert.equal(multi.title, 'always');
  assert.equal(multi.line, 25);
  assert.equal(multi.domain, 'clk:posedge:sync_reset:sync', 'the domain id, not the domain object');
  assert.equal(multi.domainLabel, '▲ posedge clk · sync reset sync_reset');
  assert.deepEqual(plain(pinNames(multi.inPins)), ['b', 'c']);
  assert.deepEqual(plain(pinNames(multi.outPins)), ['q_sync']);
  assert.deepEqual(plain(multi.controls.map((control) => [control.name, control.role, control.edge])), [['clk', 'clock', 'posedge'], ['sync_reset', 'reset', null]]);
  assert.deepEqual(plain(multi.enables), []);
  // A block whose domain has no reset shows only its clock.
  const negedge = byKey(built, 'block:always@5028635968005765175');
  assert.equal(negedge.domainLabel, '▼ negedge clk');
  assert.deepEqual(plain(negedge.controls.map((control) => control.name)), ['clk']);
  // No domain: no control pins and a combinational label.
  const assign = byKey(built, 'block:assign@6089434014292587876');
  assert.equal(assign.domain, null);
  assert.equal(assign.domainLabel, 'combinational');
  assert.deepEqual(plain(assign.controls), []);
  assert.deepEqual(plain(pinNames(assign.inPins)), ['b', 'c']);
  assert.deepEqual(plain(pinNames(assign.outPins)), ['a']);
});

test('enables are listed on the block and are never a pin or a read', () => {
  const graph = fixture('signals');
  const block = graph.blocks.find((candidate) => candidate.kind === 'always' && candidate.domain_id === 'clk:posedge:sync_reset:sync');
  block.enables = ['en', 'hold'];
  const built = scene.buildScene(graph, { targets: [fixture('sink')] });
  const symbol = byKey(built, `block:${block.name}`);
  assert.deepEqual(plain(symbol.enables), ['en', 'hold']);
  assert.ok(!symbol.pins.some((pin) => pin.name === 'en'));
  assert.ok(!symbol.controls.some((pin) => pin.name === 'en'));
  assert.deepEqual(plain(symbol.inPins.map((pin) => pin.net)), ['b', 'c']);
});

test('wires: one per connected net, with driver and consumer points', () => {
  const built = scene.buildScene(fixture('signals'), { targets: [fixture('sink')] });
  const byNet = new Map(built.wires.map((wire) => [wire.net, wire]));
  assert.equal(byNet.size, 14);
  const clk = byNet.get('clk');
  assert.equal(clk.drivers.length, 1, 'the clk port drives');
  assert.equal(clk.consumers.length, 4, 'four blocks use clk as their clock');
  assert.equal(byNet.get('rst_n').consumers.length, 2);
  assert.equal(byNet.get('a').consumers.length, 2, 'the output port and u_sink consume a');
  assert.equal(byNet.get('q_comb').drivers.length, 1);
  assert.equal(byNet.get('q_comb').bus, false);
  assert.deepEqual(plain(byNet.get('b').consumers.length), 4);
});

test('wires: buses are the nets with more than one bit', () => {
  const graph = {
    name: 'wide',
    parameters: {},
    instances: [],
    domains: [],
    blocks: [{ name: 'a', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'bus8', role: 'read' }, { net: 'bus8', role: 'write' }], source: null }],
    ports: [{ name: 'bus8', direction: 'output', bit_width: 8 }, { name: 'flag', direction: 'input', bit_width: 1 }],
    nets: [
      { name: 'bus8', data_type: 'logic[7:0]', bit_width: 8, endpoints: [] },
      { name: 'flag', data_type: 'logic', bit_width: 1, endpoints: [] },
      { name: 'wild', data_type: 'logic[$bits(x)-1:0]', bit_width: null, endpoints: [] },
    ],
  };
  const built = scene.buildScene(graph);
  const bus = built.wires.find((wire) => wire.net === 'bus8');
  assert.equal(bus.bus, true);
  assert.equal(bus.width, 8);
  assert.equal(built.wires.find((wire) => wire.net === 'flag').bus, false);
  assert.equal(built.wires.some((wire) => wire.net === 'wild'), false, 'an unconnected net is not drawn');
  const routed = scene.routes(built).find((entry) => entry.net === 'bus8');
  assert.equal(routed.bus, true, 'the page draws it as a bus');
  assert.equal(routed.direction, 'flow');
});

test('a net on a second net of one instance port is reported and the pin keeps the first', () => {
  const graph = fixture('top');
  graph.nets.push({ name: 'wide', data_type: 'logic[7:0]', bit_width: 8, endpoints: [{ instance: 'u_named', port: 'din', role: 'consumer' }] });
  const built = scene.buildScene(graph, { targets: [fixture('leaf')] });
  assert.match(built.problems.join('\n'), /u_named port din is on stimulus and wide/);
  const named = byKey(built, 'instance:u_named');
  assert.deepEqual(plain(named.inPins.map((pin) => [pin.name, pin.net])), [['din', 'stimulus']], 'one pin, one net');
});

test('a block that reads and writes one net keeps both pins', () => {
  // A handshake or a register that feeds itself: the read and the write are two
  // connections on one symbol, and dropping either loses a wire.
  const graph = {
    name: 'loop',
    parameters: {},
    ports: [],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: [{ name: 'n', data_type: 'logic', bit_width: 1, endpoints: [] }],
    blocks: [{ name: 'a', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'n', role: 'read' }, { net: 'n', role: 'write' }], source: null }],
  };
  const built = scene.buildScene(graph);
  const symbol = byKey(built, 'block:a');
  assert.deepEqual(plain(symbol.inPins.map((pin) => [pin.name, pin.direction])), [['n', 'input']]);
  assert.deepEqual(plain(symbol.outPins.map((pin) => [pin.name, pin.direction])), [['n', 'output']]);
  const wire = built.wires.find((candidate) => candidate.net === 'n');
  assert.equal(wire.drivers.length, 1);
  assert.equal(wire.consumers.length, 1);
  assert.equal(scene.routes(built)[0].direction, 'flow');
});

test('layout points move a symbol and its pins with it', () => {
  const graph = fixture('top');
  const automatic = scene.buildScene(graph, { targets: [fixture('leaf')] });
  const target = byKey(automatic, 'instance:u_positional');
  const moved = scene.buildScene(graph, { targets: [fixture('leaf')], fixed: { 'instance:u_positional': { x: 1000, y: 500 } } });
  const symbol = byKey(moved, 'instance:u_positional');
  assert.equal(symbol.x, 1000);
  assert.equal(symbol.y, 500);
  const pin = symbol.inPins[0];
  assert.deepEqual(plain(pin.point), { x: 1000, y: 500 + pin.dy });
  assert.equal(symbol.anchor.x, target.anchor.x, 'the automatic anchor is still known');
  const wire = moved.wires.find((candidate) => candidate.net === 'relay_wire');
  assert.deepEqual(plain(wire.consumers[0]), plain(pin.point), 'the wire follows the pin');
  const autoWire = automatic.wires.find((candidate) => candidate.net === 'relay_wire');
  assert.notDeepEqual(plain(wire.consumers[0]), plain(autoWire.consumers[0]));
});

test('geometry: deterministic, and columns follow the read chain', () => {
  const graph = fixture('top');
  const first = scene.buildScene(graph, { targets: [fixture('leaf')] });
  const second = scene.buildScene(fixture('top'), { targets: [fixture('leaf')] });
  assert.deepEqual(plain(JSON.parse(JSON.stringify(first))), JSON.parse(JSON.stringify(second)));
  const column = (key) => byKey(first, key).x;
  assert.ok(column('instance:u_named') < column('instance:u_positional'));
  assert.ok(column('instance:u_positional') < column('instance:u_tail'));
  for (const wire of first.wires) {
    for (const point of wire.drivers) assert.ok(point.x <= first.width && point.x >= 0);
    for (const point of wire.consumers) assert.ok(point.x <= first.width && point.x >= 0);
  }
});

test('routing: orthogonal segments, arrow end at the consumer, bus thickness', () => {
  const built = scene.buildScene(fixture('signals'), { targets: [fixture('sink')] });
  const routed = scene.routes(built);
  assert.equal(routed.length, built.wires.length);
  for (const entry of routed) {
    assert.ok(entry.segments.length > 0, `${entry.net} has a route`);
    for (const [from, to] of entry.segments) {
      assert.ok(from.x === to.x || from.y === to.y, `${entry.net} segment ${JSON.stringify([from, to])} is not orthogonal`);
      assert.ok(Number.isFinite(from.x) && Number.isFinite(to.x) && Number.isFinite(from.y) && Number.isFinite(to.y));
    }
  }
  const clk = routed.find((entry) => entry.net === 'clk');
  assert.equal(clk.direction, 'flow');
  assert.equal(clk.weight, 'fanout');
  // The consumer stub ends exactly on the consumer's pin point.
  const consumer = built.wires.find((wire) => wire.net === 'clk').consumers[0];
  assert.ok(clk.segments.some(([, to]) => to.x === consumer.x && to.y === consumer.y));
  // A multi-driver net is drawn warning-coloured (weight `multi`): two
  // instances drive the same physical net, so it has two drivers.
  const graph = fixture('top');
  // A second instance of the same target drives the same net: a resolved net
  // with two drivers, which the page must mark as a conflict.
  graph.instances.push({ name: 'u_extra', target: 'leaf', parameters: {}, source: { file: 'rtl/top.sv', start_line: 9, end_line: 9 } });
  graph.nets.find((net) => net.name === 'relay_wire').endpoints.push({ instance: 'u_extra', port: 'dout', role: 'driver' });
  const multi = scene.routes(scene.buildScene(graph, { targets: [fixture('leaf')] })).find((entry) => entry.net === 'relay_wire');
  assert.equal(multi.direction, 'multi');
  assert.equal(multi.weight, 'multi');
  // A net that only consumers reach is drawn dashed: nothing in this graph
  // drives it.
  const undriven = scene.routes(scene.buildScene({ ...fixture('signals'), nets: [{ name: 'wide', data_type: 'logic[7:0]', bit_width: 8, endpoints: [{ instance: 'u_sink', port: 'd', role: 'consumer' }] }] })).find((entry) => entry.net === 'wide');
  assert.equal(undriven.bus, true);
  assert.equal(undriven.direction, 'undriven');
});

test('routing: a cycle routes below both ends instead of overlapping them', () => {
  const graph = {
    name: 'cyc',
    parameters: {},
    ports: [],
    instances: [],
    domains: [],
    nets: [{ name: 'n', data_type: 'logic', bit_width: 1, endpoints: [] }],
    // Both blocks read and write n (a handshake loop), so both sit in the
    // other's column chain and the net must not be drawn as a straight line.
    blocks: [
      { name: 'a', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'n', role: 'read' }, { net: 'n', role: 'write' }], source: null },
      { name: 'b', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'n', role: 'read' }, { net: 'n', role: 'write' }], source: null },
      { name: 'c', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'n', role: 'read' }], source: null },
    ],
  };
  const routed = scene.routes(scene.buildScene(graph));
  assert.equal(routed.length, 1);
  const entry = routed[0];
  assert.equal(entry.direction, 'multi');
  assert.ok(entry.segments.length >= 3);
  for (const [from] of entry.segments) assert.ok(from.y <= 400);
});

test('unknown vocabulary is reported with its location and the object is still drawn', () => {
  const graph = fixture('signals');
  graph.ports[0].direction = 'bidirectional';
  graph.blocks[0].accesses.push({ net: 'ghost', role: 'read' });
  graph.blocks[0].accesses[0] = { ...graph.blocks[0].accesses[0], role: 'touches' };
  graph.blocks[1].domain_id = 'clk:posedge:missing:sync';
  graph.nets[0].endpoints.push({ instance: 'nowhere', port: 'x', role: 'driver' });
  graph.nets[0].endpoints.push({ instance: 'u_sink', port: 'q', role: 'source' });
  const built = scene.buildScene(graph);
  const problems = built.problems.join('\n');
  assert.match(problems, /port b: unknown direction "bidirectional"/);
  assert.match(problems, /accesses unknown net ghost/);
  assert.match(problems, /unknown access role "touches"/);
  assert.match(problems, /names unknown domain clk:posedge:missing:sync/);
  assert.match(problems, /net \S+ is connected to unknown instance nowhere/);
  assert.match(problems, /unknown role "source"/);
  assert.equal(built.rows.length, graph.ports.length, 'the port is still a row');
  assert.ok(built.symbols.length > 0);
});

test('a duplicated block name keeps a unique key and the copy is still drawn', () => {
  const graph = fixture('signals');
  const copy = structuredClone(graph.blocks[0]);
  copy.accesses = [];
  graph.blocks.push(copy);
  const built = scene.buildScene(graph, { targets: [fixture('sink')] });
  const keys = built.symbols.map((symbol) => symbol.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.includes(`block:${graph.blocks[0].name}`));
  assert.ok(keys.includes(`block:${graph.blocks[0].name}#1`));
  // Both copies are drawn: a layout key names exactly one symbol, so the
  // second copy must never share the first copy's key.
  assert.equal(built.symbols.filter((symbol) => symbol.name === graph.blocks[0].name).length, 2);
});

test('the scene carries the module identity, its variant and its source', () => {
  const built = scene.buildScene(fixture('signals'));
  assert.equal(built.name, 'signals');
  assert.deepEqual(plain(built.parameters), {});
  assert.deepEqual(plain(built.source), { file: 'rtl/signal_flow.sv', start_line: 4, end_line: 39 });
  assert.deepEqual(plain(built.logicBlocks), []);
  assert.ok(built.width > 0 && built.height > 0);
});

test('domain labels keep sync and async resets apart', () => {
  const label = (domain) => scene.domainLabel(domain);
  assert.equal(label(null), 'combinational');
  assert.equal(label({ clock: 'clk', edge: 'posedge', reset: null, reset_edge: null, reset_kind: null }), '▲ posedge clk');
  assert.equal(label({ clock: 'clk', edge: 'negedge', reset: null }), '▼ negedge clk');
  assert.equal(label({ clock: 'clk', edge: 'posedge', reset: 'rst_n', reset_edge: 'negedge', reset_kind: 'async' }), '▲ posedge clk · async reset rst_n (negedge)');
  assert.equal(label({ clock: 'clk', edge: 'posedge', reset: 'rst_n', reset_edge: null, reset_kind: 'sync' }), '▲ posedge clk · sync reset rst_n');
  assert.notEqual(
    label({ clock: 'clk', edge: 'posedge', reset: 'rst_n', reset_edge: null, reset_kind: 'sync' }),
    label({ clock: 'clk', edge: 'posedge', reset: 'rst_n', reset_edge: 'negedge', reset_kind: 'async' }),
    'the same reset signal in two ways is two domains',
  );
});

test('the legend colours distinct domains differently and the combinational one not at all', () => {
  const built = scene.buildScene(fixture('signals'));
  const keys = new Set(built.symbols.filter((symbol) => symbol.domainKey).map((symbol) => symbol.domainKey));
  assert.equal(keys.size, 4);
  assert.deepEqual([...keys].sort(), [
    'clk:negedge::',
    'clk:posedge:rst_n:async',
    'clk:posedge:sync_reset:sync',
    'fast_clk:posedge:clear:async',
  ]);
  // Same clock and reset combination, two blocks: one key, so one colour. The
  // combinational blocks have no key and are drawn in the plain style.
  assert.equal(built.symbols.find((symbol) => symbol.name === 'always@12290643383460525354').domainKey, built.symbols.find((symbol) => symbol.name === 'always_ff@12509683876659186542').domainKey);
  assert.ok(built.symbols.filter((symbol) => symbol.domainKey === null).length > 0);
  // The page's hue: distinct keys must not collide on the visible hue.
  const hue = (value) => {
    let hash = 0;
    for (let index = 0; index < value.length; ++index) hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
    return ((hash % 360) + 360) % 360;
  };
  const hues = [...keys].map(hue);
  assert.equal(new Set(hues).size, hues.length, `hues ${hues.join(',')} are distinct for keys ${[...keys].join(' | ')}`);
});

// ---- layout contract -------------------------------------------------------
//
// The first layout node promises: a real cycle is condensed to one layer and
// its edges are marked `feedback: true` and routed in a channel below the
// symbols; a DAG puts every driver strictly left of its consumers; saved
// points keep their exact coordinates and every automatic node steps around
// them; orthogonal wires never cut through a symbol that is not one of their
// ends; and the same semantic graph always yields the same geometry.
// `layer` is the integer column of a symbol, `feedback` is the explicit marker
// on the route entry (`direction` keeps its flow/multi/undriven/dangling
// meaning).

const isFeedback = (entry) => entry.feedback === true;
const symbolBox = (symbol) => ({ x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height });
const rowBox = (row) => ({ x: row.x, y: row.y, width: row.width2, height: row.height });
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const bottomOf = (symbol) => symbol.y + symbol.height;
const symbolsOnNet = (built, net) => built.symbols.filter((symbol) => [...symbol.pins, ...symbol.controls].some((pin) => pin.net === net));
const routesByNet = (built) => Object.fromEntries(scene.routes(built).map((entry) => [entry.net, plain(entry)]));

// True only when the segment passes through the open interior of the box:
// touching an edge is not crossing, and a pin sits on the symbol's edge.
function crossesBox([from, to], box) {
  if (from.y === to.y) {
    return from.y > box.y && from.y < box.y + box.height && Math.min(from.x, to.x) < box.x + box.width && Math.max(from.x, to.x) > box.x;
  }
  return from.x > box.x && from.x < box.x + box.width && Math.min(from.y, to.y) < box.y + box.height && Math.max(from.y, to.y) > box.y;
}

function assertNoCrossing(built, label) {
  for (const entry of scene.routes(built)) {
    const ends = new Set(symbolsOnNet(built, entry.net).map((symbol) => symbol.key));
    for (const symbol of built.symbols) {
      if (ends.has(symbol.key)) continue;
      for (const segment of entry.segments) {
        assert.ok(!crossesBox(segment, symbolBox(symbol)), `${label}: net ${entry.net} cuts through ${symbol.key} at ${JSON.stringify(segment)}`);
      }
    }
  }
}

// The semantic feedback set, read from the scene alone: a net is feedback when
// one of its consumers can reach one of its drivers through other data edges.
// That is the same cycle the SCC condensation sees, so the route assertions do
// not have to trust a particular implementation order.
function feedbackNetsOf(built) {
  const ends = new Map();
  for (const symbol of built.symbols) {
    for (const pin of [...symbol.pins, ...symbol.controls]) {
      if (!pin.net) continue;
      if (!ends.has(pin.net)) ends.set(pin.net, { drivers: new Set(), consumers: new Set() });
      const end = ends.get(pin.net);
      (pin.direction === 'output' ? end.drivers : end.consumers).add(symbol.key);
    }
  }
  const adjacency = new Map();
  for (const end of ends.values()) {
    for (const driver of end.drivers) {
      if (!adjacency.has(driver)) adjacency.set(driver, new Set());
      for (const consumer of end.consumers) adjacency.get(driver).add(consumer);
    }
  }
  const reaches = (start, target) => {
    const queue = [start];
    const seen = new Set(queue);
    while (queue.length) {
      const key = queue.shift();
      if (key === target) return true;
      for (const next of adjacency.get(key) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return false;
  };
  return new Set([...ends].filter(([, end]) => [...end.consumers].some((consumer) => [...end.drivers].some((driver) => consumer !== driver && reaches(consumer, driver)))).map(([net]) => net));
}

// ---- wire geometry ---------------------------------------------------------
//
// Two drawing rules are asserted from the geometry alone, so they survive any
// change of router:
//
//   * every net reaches every pin it serves, at the pin's CURRENT position
//     (`symbol.x + pin.dx`), not at whatever `pin.point` happened to be when
//     the scene was built: a drag moves the symbol and the wire must follow;
//   * two different nets never run along the same stretch of one line. Touching
//     at one point (an end meeting a trunk, a crossing) and two branches of the
//     SAME net sharing a trunk are fine; sharing a positive-length stretch is
//     two wires drawn on top of each other, which a reader cannot untangle.

// Overlap of two collinear axis-aligned segments, in pixels. Zero when they are
// not collinear, meet at a single point, or do not touch at all.
function sharedLength([from, to], [otherFrom, otherTo]) {
  const horizontal = from.y === to.y && otherFrom.y === otherTo.y && from.y === otherFrom.y;
  const vertical = from.x === to.x && otherFrom.x === otherTo.x && from.x === otherFrom.x;
  if (!horizontal && !vertical) return 0;
  const axis = horizontal ? 'x' : 'y';
  return Math.min(Math.max(from[axis], to[axis]), Math.max(otherFrom[axis], otherTo[axis]))
    - Math.max(Math.min(from[axis], to[axis]), Math.min(otherFrom[axis], otherTo[axis]));
}

// Every point a net must be drawn to, computed from the boxes as they are now.
function pinPointsOfNet(built, net) {
  const points = [];
  for (const symbol of built.symbols) {
    for (const pin of [...symbol.pins, ...symbol.controls]) {
      if (pin.net !== net || pin.dx === undefined) continue;
      points.push({ key: `${symbol.key}.${pin.name}`, x: symbol.x + pin.dx, y: symbol.y + pin.dy });
    }
  }
  for (const row of built.rows) {
    if (row.net !== net) continue;
    points.push({ key: row.key, x: row.direction === 'input' ? row.x + row.width2 : row.x, y: row.y + row.height / 2 });
  }
  return points;
}

// Is the point on the segment (edges included)?
function onSegment(point, [from, to]) {
  if (point.x < Math.min(from.x, to.x) || point.x > Math.max(from.x, to.x)) return false;
  if (point.y < Math.min(from.y, to.y) || point.y > Math.max(from.y, to.y)) return false;
  return (from.y === to.y && point.y === from.y) || (from.x === to.x && point.x === from.x);
}

// Do two axis-aligned segments share at least one point? Used for connectivity,
// where a corner counts.
function touching([a, b], [c, d]) {
  return Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) <= Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x))
    && Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) <= Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
}

// A route is orthogonal, is one connected piece when it joins a driver to a
// consumer, and reaches every pin of its net. A net with ends of only one kind
// (a dangling driver, an undriven consumer) is drawn as separate stubs, so its
// pieces are not expected to join. `entries` default to a fresh `routes` call.
function assertWiresAttached(built, entries = scene.routes(built), label = built.name) {
  for (const entry of entries) {
    for (const [from, to] of entry.segments) {
      assert.ok(from.x === to.x || from.y === to.y, `${label}: net ${entry.net} has a diagonal segment ${JSON.stringify([from, to])}`);
      assert.ok(from.x !== to.x || from.y !== to.y, `${label}: net ${entry.net} has a zero-length segment ${JSON.stringify([from, to])}`);
    }
    const wire = built.wires.find((candidate) => candidate.net === entry.net);
    const routed = wire.drivers.length > 0 && wire.consumers.length > 0;
    if (routed && entry.segments.length > 1) {
      const parent = entry.segments.map((_, index) => index);
      const find = (index) => (parent[index] === index ? index : (parent[index] = find(parent[index])));
      for (let i = 0; i < entry.segments.length; ++i) {
        for (let j = i + 1; j < entry.segments.length; ++j) {
          if (touching(entry.segments[i], entry.segments[j])) parent[find(i)] = find(j);
        }
      }
      const pieces = new Set(entry.segments.map((_, index) => find(index)));
      assert.equal(pieces.size, 1, `${label}: net ${entry.net} is drawn as ${pieces.size} disconnected pieces: ${JSON.stringify(entry.segments)}`);
    }
    for (const point of pinPointsOfNet(built, entry.net)) {
      assert.ok(entry.segments.some((segment) => onSegment(point, segment)),
        `${label}: net ${entry.net} does not reach ${point.key} at its current position ${point.x},${point.y}`);
    }
  }
}

// No two nets share a stretch of line. Same-net sharing is allowed, and so is
// meeting at a single point.
function assertNetsSeparated(built, label = built.name) {
  const entries = scene.routes(built);
  const clashes = [];
  for (let i = 0; i < entries.length; ++i) {
    for (let j = i + 1; j < entries.length; ++j) {
      if (entries[i].net === entries[j].net) continue;
      for (const segment of entries[i].segments) {
        for (const other of entries[j].segments) {
          const shared = sharedLength(segment, other);
          if (shared > 0) clashes.push(`${entries[i].net} ${JSON.stringify(segment)} runs ${shared}px on ${entries[j].net} ${JSON.stringify(other)}`);
        }
      }
    }
  }
  assert.deepEqual(clashes, [], `${label}: different nets share a wire:\n  ${clashes.join('\n  ')}`);
  return entries;
}

// A two-node ring, not a self loop: a writes to_b and reads to_a, b does
// the opposite, so both nets sit on one A<->B cycle.
function twoNodeRing() {
  return {
    name: 'ring',
    parameters: {},
    ports: [],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: [
      { name: 'to_b', data_type: 'logic', bit_width: 1, endpoints: [] },
      { name: 'to_a', data_type: 'logic', bit_width: 1, endpoints: [] },
    ],
    blocks: [
      { name: 'a', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'to_b', role: 'write' }, { net: 'to_a', role: 'read' }], source: null },
      { name: 'b', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'to_a', role: 'write' }, { net: 'to_b', role: 'read' }], source: null },
    ],
  };
}

test('layout: a two-node co-dependency is one layer, its edges are feedback and route below', () => {
  const built = scene.buildScene(twoNodeRing());
  assert.deepEqual(plain(built.problems), []);
  assert.deepEqual([...feedbackNetsOf(built)].sort(), ['to_a', 'to_b'], 'both nets are on the cycle');
  const a = byKey(built, 'block:a');
  const b = byKey(built, 'block:b');
  assert.ok(Number.isInteger(a.layer) && Number.isInteger(b.layer), `layers are integers: ${a.layer}, ${b.layer}`);
  assert.equal(a.layer, b.layer, 'an SCC is condensed before layering, so both members share a layer');
  assert.equal(a.x, b.x, 'one layer is one column');
  assert.ok(!overlaps(symbolBox(a), symbolBox(b)), 'the two members do not overlap');
  const wired = scene.routes(built);
  assert.equal(wired.length, 2);
  for (const entry of wired) {
    assert.equal(isFeedback(entry), true, `${entry.net} must carry feedback: true`);
    assert.equal(entry.direction, 'flow', `${entry.net} still has one driver and one consumer`);
    const ends = symbolsOnNet(built, entry.net);
    const floor = Math.max(...ends.map(bottomOf));
    const channel = entry.segments.filter(([from, to]) => from.y === to.y && from.x !== to.x && from.y >= floor);
    assert.ok(channel.length > 0, `${entry.net} feedback channel must run below the symbols' bottom (${floor})`);
    const points = new Set();
    for (const [from, to] of entry.segments) {
      points.add(`${from.x},${from.y}`);
      points.add(`${to.x},${to.y}`);
    }
    const wire = built.wires.find((candidate) => candidate.net === entry.net);
    for (const point of [...wire.drivers, ...wire.consumers]) assert.ok(points.has(`${point.x},${point.y}`), `${entry.net} route reaches its pin at ${point.x},${point.y}`);
  }
  // Both nets of the ring must fall into the same bottom channel, so a router
  // that gives them one shared lane draws one wire exactly on top of the other.
  assertWiresAttached(built, wired, 'ring');
  assertNetsSeparated(built, 'ring');
});

test('layout: a DAG puts each driver one column left of every consumer', () => {
  const built = scene.buildScene(fixture('top'), { targets: [fixture('leaf')] });
  assert.deepEqual(plain(built.problems), []);
  for (const symbol of built.symbols) assert.ok(Number.isInteger(symbol.layer), `${symbol.key} has an integer layer`);
  const layer = (key) => byKey(built, key).layer;
  const x = (key) => byKey(built, key).x;
  assert.ok(layer('instance:u_named') < layer('instance:u_positional'));
  assert.ok(layer('instance:u_positional') < layer('instance:u_tail'));
  assert.ok(x('instance:u_named') < x('instance:u_positional'));
  assert.ok(x('instance:u_positional') < x('instance:u_tail'));
  for (const wire of built.wires) {
    const drivers = built.symbols.filter((symbol) => symbol.pins.some((pin) => pin.net === wire.net && pin.direction === 'output'));
    const consumers = built.symbols.filter((symbol) => symbol.pins.some((pin) => pin.net === wire.net && pin.direction !== 'output'));
    for (const driver of drivers) for (const consumer of consumers) {
      assert.ok(driver.layer < consumer.layer, `${wire.net}: ${driver.key} (${driver.layer}) is not left of ${consumer.key} (${consumer.layer})`);
      assert.ok(driver.x + driver.width <= consumer.x, `${wire.net}: ${driver.key} overlaps the column of ${consumer.key}`);
    }
  }
  const inputs = built.rows.filter((row) => row.direction === 'input');
  const outputs = built.rows.filter((row) => row.direction === 'output');
  assert.ok(inputs.every((row) => row.x + row.width2 <= Math.min(...built.symbols.map((symbol) => symbol.x))), 'input ports sit left of the symbols');
  assert.ok(outputs.every((row) => row.x >= Math.max(...built.symbols.map((symbol) => symbol.x + symbol.width))), 'output ports sit right of the symbols');
  for (const symbol of built.symbols) {
    for (const pin of symbol.inPins) assert.equal(pin.point.x, symbol.x, `${symbol.key} input pin ${pin.name} is on the left edge`);
    for (const pin of symbol.outPins) assert.equal(pin.point.x, symbol.x + symbol.width, `${symbol.key} output pin ${pin.name} is on the right edge`);
  }
  assert.ok(scene.routes(built).every((entry) => !isFeedback(entry)), 'a DAG has no feedback edge');
});

test('layout: a multi-driver net is layered after its deepest driver', () => {
  const graph = {
    name: 'multi_driver',
    parameters: {},
    ports: [
      { name: 'p', direction: 'input', bit_width: 1 },
      { name: 'q', direction: 'input', bit_width: 1 },
      { name: 'r', direction: 'output', bit_width: 1 },
    ],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: ['p', 'q', 'x', 'm', 'r'].map((name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] })),
    blocks: [
      { name: 'a', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'p', role: 'read' }, { net: 'x', role: 'write' }], source: null },
      { name: 'b', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'x', role: 'read' }, { net: 'm', role: 'write' }], source: null },
      { name: 'd', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'q', role: 'read' }, { net: 'm', role: 'write' }], source: null },
      { name: 'e', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'm', role: 'read' }, { net: 'r', role: 'write' }], source: null },
    ],
  };
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  for (const symbol of built.symbols) assert.ok(Number.isInteger(symbol.layer), `${symbol.key} has an integer layer`);
  const layer = (key) => byKey(built, key).layer;
  const x = (key) => byKey(built, key).x;
  assert.equal(layer('block:a'), layer('block:d'), 'drivers fed only by input ports share a layer');
  assert.ok(layer('block:b') > layer('block:a'), 'a driver downstream of another driver is right of it');
  assert.equal(layer('block:e'), Math.max(layer('block:b'), layer('block:d')) + 1, 'the consumer is one past its deepest driver');
  assert.equal(x('block:a'), x('block:d'));
  assert.ok(x('block:e') > x('block:b'));
  assert.ok(x('block:e') > x('block:d'));
  const route = scene.routes(built).find((entry) => entry.net === 'm');
  assert.equal(route.direction, 'multi');
  assert.equal(route.weight, 'multi');
  assert.ok(!isFeedback(route), 'm is a plain resolved net, not feedback');
  for (const [left, right] of [['block:a', 'block:d'], ['block:a', 'block:b'], ['block:b', 'block:e'], ['block:d', 'block:e']]) {
    assert.ok(!overlaps(symbolBox(byKey(built, left)), symbolBox(byKey(built, right))), `${left} overlaps ${right}`);
  }
});

test('layout: a second driver on a fixture net shares the first driver\'s column', () => {
  const graph = fixture('top');
  graph.instances.push({ name: 'u_extra', target: 'leaf', parameters: {}, source: { file: 'rtl/top.sv', start_line: 9, end_line: 9 } });
  graph.nets.find((net) => net.name === 'relay_wire').endpoints.push({ instance: 'u_extra', port: 'dout', role: 'driver' });
  const built = scene.buildScene(graph, { targets: [fixture('leaf')] });
  assert.deepEqual(plain(built.problems), []);
  const named = byKey(built, 'instance:u_named');
  const extra = byKey(built, 'instance:u_extra');
  const positional = byKey(built, 'instance:u_positional');
  assert.ok(Number.isInteger(named.layer) && Number.isInteger(extra.layer) && Number.isInteger(positional.layer));
  assert.equal(extra.layer, named.layer, 'both sources of one net share a layer');
  assert.equal(extra.x, named.x, 'one layer is one column');
  assert.notEqual(extra.y, named.y, 'the two sources stack instead of sitting on each other');
  assert.ok(!overlaps(symbolBox(named), symbolBox(extra)));
  assert.ok(named.layer < positional.layer);
  assert.ok(named.x + named.width <= positional.x);
  const route = scene.routes(built).find((entry) => entry.net === 'relay_wire');
  assert.equal(route.direction, 'multi');
  assert.equal(route.weight, 'multi');
  assert.ok(!isFeedback(route));
});

test('layout: a control use of a net never drops the data dependency on the same net', () => {
  // `shared` drives B's clock and `gate` its reset, while both nets also carry
  // ordinary data. The control pins are not layering edges, but the data pins
  // of the very same nets are: the filter is the pin, not the net.
  const graph = {
    name: 'control_data',
    parameters: {},
    ports: [
      { name: 'd', direction: 'input', bit_width: 1 },
      { name: 'g', direction: 'input', bit_width: 1 },
      { name: 'e', direction: 'input', bit_width: 1 },
      { name: 'out', direction: 'output', bit_width: 1 },
      { name: 'q', direction: 'output', bit_width: 1 },
      { name: 'tick', direction: 'output', bit_width: 1 },
    ],
    instances: [],
    logic_blocks: [],
    domains: [{ id: 'shared:posedge:gate:sync', clock: 'shared', edge: 'posedge', reset: 'gate', reset_edge: null, reset_kind: 'sync' }],
    nets: ['shared', 'gate', 'd', 'g', 'e', 'out', 'q', 'tick'].map((name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] })),
    blocks: [
      { name: 'drive_shared', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'd', role: 'read' }, { net: 'shared', role: 'write' }], source: null },
      { name: 'drive_gate', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'g', role: 'read' }, { net: 'gate', role: 'write' }], source: null },
      { name: 'use_shared', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'shared', role: 'read' }, { net: 'out', role: 'write' }], source: null },
      { name: 'use_gate', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'gate', role: 'read' }, { net: 'q', role: 'write' }], source: null },
      { name: 'clocked', kind: 'always', domain_id: 'shared:posedge:gate:sync', enables: [], accesses: [{ net: 'e', role: 'read' }, { net: 'tick', role: 'write' }], source: null },
    ],
  };
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const layer = (key) => byKey(built, key).layer;
  const x = (key) => byKey(built, key).x;
  const clocked = byKey(built, 'block:clocked');
  assert.deepEqual(plain(clocked.controls.map((control) => [control.name, control.role])), [['shared', 'clock'], ['gate', 'reset']]);
  assert.deepEqual(plain(clocked.inPins.map((pin) => pin.net)), ['e'], 'the control nets are not data pins of the block');
  // The control pins are consumers on the same wires as the data pins: the
  // net really is both a clock/reset and data.
  for (const [net, dataPin] of [['shared', 'block:use_shared'], ['gate', 'block:use_gate']]) {
    const wire = built.wires.find((candidate) => candidate.net === net);
    assert.equal(wire.drivers.length, 1, `${net} has one data driver`);
    assert.equal(wire.consumers.length, 2, `${net} reaches the data consumer and the control pin`);
    const route = scene.routes(built).find((entry) => entry.net === net);
    assert.ok(route.feedback !== true, `${net} is not feedback`);
    assert.ok(layer(dataPin) === layer(net === 'shared' ? 'block:drive_shared' : 'block:drive_gate') + 1, `${net} data dependency is still a layering edge`);
    assert.ok(x(dataPin) > x(net === 'shared' ? 'block:drive_shared' : 'block:drive_gate'), `${net} data consumer is one column right`);
  }
  // The clocked block is fed only by its input port: a control edge would have
  // pushed it right of the blocks driving its clock and reset.
  assert.equal(layer('block:clocked'), layer('block:drive_shared'), 'a clock/reset use is not a data dependency');
  assert.equal(layer('block:clocked'), layer('block:drive_gate'), 'a reset use is not a data dependency');
  assert.equal(x('block:clocked'), x('block:drive_shared'));
  for (const key of ['block:drive_shared', 'block:drive_gate', 'block:use_shared', 'block:use_gate', 'block:clocked']) {
    assert.ok(Number.isInteger(layer(key)), `${key} has an integer layer`);
  }
  // The clocked block avoids the column of the blocks it merely controls.
  assert.ok(x('block:clocked') < x('block:use_shared'));
});

test('layout: fixed points keep their coordinates and automatic nodes step around them', () => {
  const graph = fixture('top');
  const targets = [fixture('leaf')];
  const automatic = scene.buildScene(graph, { targets });
  const named = byKey(automatic, 'instance:u_named');
  // A saved symbol exactly where the automatic layout would place another one,
  // and a saved port on the input side: both must be avoided without moving
  // the saved coordinates.
  const fixed = { 'instance:u_positional': { x: named.x, y: named.y }, 'port:result': { x: 32, y: 32 } };
  const built = scene.buildScene(graph, { targets, fixed });
  assert.deepEqual(plain(built.problems), []);
  for (const [key, point] of Object.entries(fixed)) {
    const node = key.startsWith('port:') ? built.rows.find((row) => row.key === key) : byKey(built, key);
    assert.equal(node.x, point.x, `${key} keeps x`);
    assert.equal(node.y, point.y, `${key} keeps y`);
  }
  const moved = byKey(built, 'instance:u_named');
  assert.ok(moved.x !== fixed['instance:u_positional'].x || moved.y !== fixed['instance:u_positional'].y, 'the automatic symbol cannot stay on the saved point');
  for (const symbol of built.symbols) assert.ok(Number.isInteger(symbol.layer), `${symbol.key} has an integer layer`);
  for (let i = 0; i < built.symbols.length; ++i) for (let j = i + 1; j < built.symbols.length; ++j) {
    assert.ok(!overlaps(symbolBox(built.symbols[i]), symbolBox(built.symbols[j])), `${built.symbols[i].key} overlaps ${built.symbols[j].key}`);
  }
  for (let i = 0; i < built.rows.length; ++i) for (let j = i + 1; j < built.rows.length; ++j) {
    assert.ok(!overlaps(rowBox(built.rows[i]), rowBox(built.rows[j])), `${built.rows[i].key} overlaps ${built.rows[j].key}`);
  }
  for (const symbol of built.symbols) for (const row of built.rows) {
    assert.ok(!overlaps(symbolBox(symbol), rowBox(row)), `${symbol.key} overlaps ${row.key}`);
  }
  const positional = byKey(built, 'instance:u_positional');
  for (const pin of [...positional.inPins, ...positional.outPins]) {
    assert.deepEqual(plain(pin.point), { x: positional.x + pin.dx, y: positional.y + pin.dy }, `${pin.name} follows the saved symbol`);
  }
  // The saved result row sits where the automatic stimulus row would be, so
  // the automatic input row has to move.
  const stimulus = built.rows.find((row) => row.key === 'port:stimulus');
  assert.ok(stimulus.x !== 32 || stimulus.y !== 32, 'the automatic input row avoided the saved output row');
});

test('routing: orthogonal wires never cut through a symbol that is not one of their ends', () => {
  assertNoCrossing(scene.buildScene(fixture('signals'), { targets: [fixture('sink')] }), 'signals');
  assertNoCrossing(scene.buildScene(fixture('top'), { targets: [fixture('leaf')] }), 'top');
  // A ring plus a saved obstacle below it: a channel that only drops below the
  // ring's own pins would cut through the obstacle.
  const graph = twoNodeRing();
  graph.name = 'ring_obstacle';
  graph.ports = [{ name: 'p', direction: 'input', bit_width: 1 }, { name: 'q', direction: 'output', bit_width: 1 }];
  graph.nets.push({ name: 'p', data_type: 'logic', bit_width: 1, endpoints: [] });
  graph.nets.push({ name: 'q', data_type: 'logic', bit_width: 1, endpoints: [] });
  graph.blocks.push({ name: 'c', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'p', role: 'read' }, { net: 'q', role: 'write' }], source: null });
  const built = scene.buildScene(graph, { fixed: { 'block:c': { x: 268, y: 200 } } });
  assert.deepEqual(plain(built.problems), []);
  assertNoCrossing(built, 'ring_obstacle');
});

test('routing: a dragged scene stays inside its viewBox and repeated routes calls do not grow it', () => {
  // Mirrors the page's pointermove: only symbol.x/y and each pin.point change,
  // then routes(scene) runs again. The unconnected block has no wires at all,
  // so only the box loop can keep it inside the viewBox; the feedback channel
  // is recomputed from the moved boxes, so it must drop below them as well.
  const graph = {
    name: 'drag',
    parameters: {},
    ports: [
      { name: 'p0', direction: 'input', bit_width: 1 },
      { name: 'p1', direction: 'input', bit_width: 1 },
      { name: 'p2', direction: 'input', bit_width: 1 },
      { name: 'p3', direction: 'input', bit_width: 1 },
      { name: 'p4', direction: 'input', bit_width: 1 },
      { name: 'p5', direction: 'input', bit_width: 1 },
      { name: 'p6', direction: 'input', bit_width: 1 },
      { name: 'p7', direction: 'input', bit_width: 1 },
      { name: 'out', direction: 'output', bit_width: 1 },
    ],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: ['p0', 'out', 'n1', 'n2'].map((name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] })),
    blocks: [
      { name: 'a', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'p0', role: 'read' }, { net: 'n1', role: 'write' }, { net: 'n2', role: 'read' }], source: null },
      { name: 'b', kind: 'always', domain_id: null, enables: [], accesses: [{ net: 'n1', role: 'read' }, { net: 'n2', role: 'write' }, { net: 'out', role: 'write' }], source: null },
      { name: 'island', kind: 'assign', domain_id: null, enables: [], accesses: [], source: null },
    ],
  };
  const drag = (built, key, x, y) => {
    const symbol = byKey(built, key);
    symbol.x = x;
    symbol.y = y;
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) pin.point = symbol.pointOf(pin);
  };
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const island = byKey(built, 'block:island');
  assert.deepEqual(plain(island.pins), [], 'the dragged island has no wire at all');
  // Drag it clear of the automatic viewBox, plus a connected cycle member.
  drag(built, 'block:island', 1500, 1000);
  drag(built, 'block:b', 900, 500);
  assert.ok(byKey(built, 'block:island').x + island.width > built.width, 'the island is now right of the old viewBox');
  assert.ok(byKey(built, 'block:island').y + island.height > built.height, 'the island is now below the old viewBox');
  assert.equal(byKey(built, 'block:b').x, 900);

  // A drag rewrites symbol.x/y and each pin.point. The route has to follow the
  // moved boxes: those are the positions the page draws, and a wire that only
  // reaches the stale, pre-drag points is drawn to nowhere.
  const stale = new Map(built.wires.map((wire) => [wire.net, [...wire.drivers, ...wire.consumers]]));
  const first = scene.routes(built);
  assertWiresAttached(built, first, 'dragged');
  for (const net of ['n1', 'n2', 'out']) {
    const before = stale.get(net);
    const now = pinPointsOfNet(built, net);
    assert.notDeepEqual(plain(before), plain(now), `${net} must really have moved, otherwise the attachment check proves nothing`);
  }
  const inView = (x, y) => x >= 0 && y >= 0 && x <= built.width && y <= built.height;
  for (const symbol of built.symbols) {
    assert.ok(inView(symbol.x, symbol.y) && inView(symbol.x + symbol.width, symbol.y + symbol.height), `${symbol.key} is clamped by the viewBox`);
  }
  for (const row of built.rows) {
    assert.ok(inView(row.x, row.y) && inView(row.x + row.width2, row.y + row.height), `${row.key} is clamped by the viewBox`);
  }
  for (const entry of first) {
    for (const [from, to] of entry.segments) {
      assert.ok(inView(from.x, from.y) && inView(to.x, to.y), `net ${entry.net} segment ${JSON.stringify([from, to])} is inside the viewBox`);
    }
  }
  const feedback = first.filter((entry) => entry.feedback === true);
  assert.ok(feedback.length >= 2, 'the ring still has feedback channels');
  const highestBottom = Math.max(...built.symbols.map((symbol) => symbol.y + symbol.height));
  const channel = Math.max(...feedback.flatMap((entry) => entry.segments.filter(([from, to]) => from.y === to.y && from.x !== to.x).map(([from]) => from.y)));
  assert.ok(channel > highestBottom, `the feedback channel (${channel}) is below every dragged symbol (${highestBottom})`);
  assert.ok(inView(0, channel), 'the feedback channel is inside the viewBox height');

  // Repeated routes calls must neither move the drawing nor grow the viewBox.
  const size = [built.width, built.height];
  const second = scene.routes(built);
  assert.deepEqual([built.width, built.height], size, 'a second routes call does not grow the viewBox');
  assert.deepEqual(plain(second), plain(first), 'a redraw draws the same segments');
  scene.routes(built);
  scene.routes(built);
  assert.deepEqual([built.width, built.height], size, 'later routes calls do not grow the viewBox either');

  // The page's own pointermove updates symbol.x/y, and whether it also
  // refreshes pin.point is the page's business. The route must not depend on
  // that copy: move a symbol while leaving every pin.point at its build-time
  // coordinate and the wire still has to end on the box's current edge.
  const moved = byKey(built, 'block:b');
  const frozen = [...moved.pins, ...moved.controls].map((pin) => ({ pin, point: plain(pin.point) }));
  moved.x = 1120;
  moved.y = 640;
  const afterBareDrag = scene.routes(built);
  for (const { pin, point } of frozen) {
    assert.equal(pin.point.x, point.x, `${moved.key}.${pin.name}: this drag deliberately left pin.point stale`);
    assert.equal(pin.point.y, point.y, `${moved.key}.${pin.name}: this drag deliberately left pin.point stale`);
  }
  assertWiresAttached(built, afterBareDrag, 'dragged without pin.point');
  for (const { pin, point } of frozen) {
    const current = { x: moved.x + pin.dx, y: moved.y + pin.dy };
    const entry = afterBareDrag.find((candidate) => candidate.net === pin.net);
    assert.ok(entry.segments.some((segment) => onSegment(current, segment)),
      `net ${pin.net} must end on ${moved.key}.${pin.name} at ${current.x},${current.y}`);
    assert.ok(!entry.segments.some((segment) => onSegment(point, segment)),
      `net ${pin.net} must not be drawn to the stale point ${point.x},${point.y} of ${pin.name}`);
  }

  // The same drag, now on top of the rest of the scene: the route is redrawn
  // from the boxes alone, so it must not grow the viewBox on every call either.
  const bareSize = [built.width, built.height];
  assert.deepEqual(plain(scene.routes(built)), plain(afterBareDrag), 'a bare drag redraws the same segments');
  assert.deepEqual([built.width, built.height], bareSize, 'a bare drag does not grow the viewBox on redraw');
  // Different nets never share a lane, however far the drag pushed the boxes.
  assertNetsSeparated(built, 'dragged');
});

test('layout: identical graphs give identical geometry, whatever the backend array order', () => {
  const targets = [fixture('leaf')];
  const first = plain(scene.buildScene(fixture('top'), { targets }));
  assert.deepEqual(plain(scene.buildScene(fixture('top'), { targets })), first, 'the same input twice is the same scene');

  const reordered = fixture('top');
  reordered.instances.reverse();
  reordered.nets.reverse();
  const shuffled = scene.buildScene(reordered, { targets });
  assert.deepEqual(plain(shuffled.symbols), first.symbols, 'instances in another order keep their columns');
  assert.deepEqual(plain(shuffled.rows), first.rows, 'rows do not depend on instance order');
  assert.deepEqual(routesByNet(shuffled), routesByNet(scene.buildScene(fixture('top'), { targets })), 'nets in another order keep their routes');

  const fixedA = scene.buildScene(fixture('top'), { targets, fixed: { 'instance:u_tail': { x: 900, y: 600 }, 'instance:u_named': { x: 1200, y: 600 } } });
  const fixedB = scene.buildScene(fixture('top'), { targets, fixed: { 'instance:u_named': { x: 1200, y: 600 }, 'instance:u_tail': { x: 900, y: 600 } } });
  assert.deepEqual(plain(fixedA.symbols), plain(fixedB.symbols), 'the order of saved points is irrelevant');

  const signals = plain(scene.buildScene(fixture('signals'), { targets: [fixture('sink')] }));
  const signalsReordered = fixture('signals');
  signalsReordered.blocks.reverse();
  signalsReordered.nets.reverse();
  const signalsBuilt = scene.buildScene(signalsReordered, { targets: [fixture('sink')] });
  assert.deepEqual(plain(signalsBuilt.symbols), signals.symbols, 'blocks in another order keep their columns');
  assert.deepEqual(routesByNet(signalsBuilt), routesByNet(scene.buildScene(fixture('signals'), { targets: [fixture('sink')] })), 'nets in another order keep their routes');
});

// ---- different nets never share a wire -------------------------------------

// The demo module of the desktop acceptance project
// (backend/build/vscode-tooling/verify-desktop.cjs), captured from
//   live-schematic-backend -f project.f db.sqlite --port 0
//   GET /api/modules/demo   and   GET /api/modules/child
// so the layout sees the same two always_ff blocks, the same child instance
// and the same clocks/resets the real preview sees. It is the smallest real
// response that draws a clock trunk beside a data trunk in one corridor.
function demoGraph() {
  return {
    name: 'demo',
    parameters: {},
    ports: [
      { name: 'clk', direction: 'input', bit_width: 1 },
      { name: 'rst_n', direction: 'input', bit_width: 1 },
      { name: 'en', direction: 'input', bit_width: 1 },
      { name: 'd', direction: 'input', bit_width: 4 },
      { name: 'q_sync', direction: 'output', bit_width: 4 },
      { name: 'q_async', direction: 'output', bit_width: 4 },
      { name: 'result', direction: 'output', bit_width: 4 },
    ],
    instances: [
      { name: 'g[0].u', target: 'child', parameters: { W: '4' }, source: { file: 'demo.sv', start_line: 6, end_line: 6 } },
    ],
    domains: [
      { clock: 'clk', edge: 'posedge', id: 'clk:posedge:rst_n:sync', reset: 'rst_n', reset_edge: null, reset_kind: 'sync' },
      { clock: 'clk', edge: 'posedge', id: 'clk:posedge:rst_n:negedge', reset: 'rst_n', reset_edge: 'negedge', reset_kind: 'async' },
    ],
    logic_blocks: [],
    nets: [
      { name: 'clk', data_type: 'wire logic', bit_width: 1, endpoints: [] },
      { name: 'rst_n', data_type: 'wire logic', bit_width: 1, endpoints: [] },
      { name: 'en', data_type: 'wire logic', bit_width: 1, endpoints: [] },
      { name: 'd', data_type: 'wire logic[3:0]', bit_width: 4, endpoints: [{ instance: 'g[0].u', port: 'd', role: 'consumer' }] },
      { name: 'q_sync', data_type: 'logic[3:0]', bit_width: 4, endpoints: [] },
      { name: 'q_async', data_type: 'logic[3:0]', bit_width: 4, endpoints: [] },
      { name: 'result', data_type: 'wire[3:0]', bit_width: 4, endpoints: [{ instance: 'g[0].u', port: 'q', role: 'driver' }] },
    ],
    blocks: [
      { name: 'always_ff@10764450616928332286', kind: 'always_ff', domain_id: 'clk:posedge:rst_n:sync', enables: ['en'], accesses: [{ net: 'q_sync', role: 'write' }, { net: 'result', role: 'read' }], source: { start_line: 8, end_line: 11 } },
      { name: 'always_ff@9675904770457129969', kind: 'always_ff', domain_id: 'clk:posedge:rst_n:negedge', enables: [], accesses: [{ net: 'q_async', role: 'write' }, { net: 'result', role: 'read' }], source: { start_line: 12, end_line: 15 } },
    ],
  };
}

// GET /api/modules/child?W=4: the instance overrides W, so this is the
// variant the page fetches for it. The parameter set is part of the graph's
// identity, and without it the instance would not resolve and the scene would
// report a problem before any wire was routed.
function demoChild() {
  return {
    name: 'child',
    parameters: { W: '4' },
    ports: [
      { name: 'd', direction: 'input', bit_width: 4 },
      { name: 'q', direction: 'output', bit_width: 4 },
    ],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: [
      { name: 'd', data_type: 'wire logic[3:0]', bit_width: 4, endpoints: [] },
      { name: 'q', data_type: 'wire[3:0]', bit_width: 4, endpoints: [] },
    ],
    blocks: [
      { name: 'assign@8316634867932978327', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'q', role: 'write' }, { net: 'd', role: 'read' }], source: { start_line: 2, end_line: 2 } },
    ],
  };
}

test('routing: two nets never share a lane on the demo module, a saved child or not', () => {
  const automatic = scene.buildScene(demoGraph(), { targets: [demoChild()] });
  assert.deepEqual(plain(automatic.problems), []);
  assertWiresAttached(automatic, scene.routes(automatic), 'demo');
  assertNetsSeparated(automatic, 'demo');

  // The desktop run drags instance g[0].u to 360,110 and saves it. That point
  // puts the child in the corridor the clock, reset and result trunks cross, so
  // the router cannot keep the old lanes: it has to move them apart.
  const saved = { 'instance:g[0].u': { x: 360, y: 110 } };
  const built = scene.buildScene(demoGraph(), { targets: [demoChild()], fixed: saved });
  assert.deepEqual(plain(built.problems), []);
  const child = byKey(built, 'instance:g[0].u');
  assert.deepEqual(plain({ x: child.x, y: child.y }), saved['instance:g[0].u'], 'the saved child keeps the desktop coordinates');
  assertWiresAttached(built, scene.routes(built), 'demo saved');
  assertNetsSeparated(built, 'demo saved');
});

test('routing: a minimal corridor puts two nets in one gap and keeps them apart', () => {
  // Four blocks in two columns. Column 2 holds drivers, column 3 consumers, and
  // both n1 and n2 have to cross the one gap between them. The old router put
  // both trunks on the same x; the routes must not share a single strip of it.
  const graph = {
    name: 'corridor',
    parameters: {},
    ports: [
      { name: 'p', direction: 'input', bit_width: 1 },
      { name: 'q', direction: 'input', bit_width: 1 },
      { name: 'r', direction: 'output', bit_width: 1 },
      { name: 's', direction: 'output', bit_width: 1 },
    ],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: ['p', 'q', 'n1', 'n2', 'r', 's'].map((name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] })),
    blocks: [
      { name: 'a', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'p', role: 'read' }, { net: 'n1', role: 'write' }], source: null },
      { name: 'c', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'q', role: 'read' }, { net: 'n2', role: 'write' }], source: null },
      { name: 'd', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'n1', role: 'read' }, { net: 's', role: 'write' }], source: null },
      { name: 'b', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'n2', role: 'read' }, { net: 'r', role: 'write' }], source: null },
    ],
  };
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const a = byKey(built, 'block:a');
  const d = byKey(built, 'block:d');
  assert.ok(a.x + a.width < d.x, 'the two columns are really separated by a gap');
  const entries = assertNetsSeparated(built, 'corridor');
  for (const net of ['n1', 'n2']) {
    const entry = entries.find((candidate) => candidate.net === net);
    const vertical = entry.segments.filter(([from, to]) => from.x === to.x && from.y !== to.y);
    assert.ok(vertical.length > 0, `${net} crosses the corridor on a vertical trunk`);
    assert.ok(vertical.some(([from]) => from.x > a.x + a.width && from.x < d.x), `${net} keeps its trunk inside the gap between the columns`);
  }
});
