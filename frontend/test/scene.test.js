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
