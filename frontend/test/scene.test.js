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
const { assign, net, makeGraph, logicGraph, twoBlockGraph, recursiveOverlapGraph } = require('./logic-fixtures');
const scene = loadScene();

// scene.js runs in its own context, so its arrays and objects have that
// context's prototypes; plain() turns a value into ordinary data for deepEqual.
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const byKey = (built, key) => built.symbols.find((symbol) => symbol.key === key);
const pinNames = (pins) => pins.map((pin) => pin.name);

// Unified geometry grid: every drawn box starts at PHASE + GRID * n, sizes are
// multiples of GRID, and pins and port centers land on absolute multiples of
// GRID. The phase offset is what puts pins on the center of an 8 px lane.
const GRID = 8;
const PHASE = 4;
const ROW_HEIGHT = 24;
const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;
const snapPhase = (value) => PHASE + Math.round((value - PHASE) / GRID) * GRID;

function assertUnifiedGeometry(built, label = built.name) {
  for (const symbol of built.symbols) {
    assert.ok(onPhase(symbol.x), `${label}: ${symbol.key} x ${symbol.x} is not 4+8n`);
    assert.ok(onPhase(symbol.y), `${label}: ${symbol.key} y ${symbol.y} is not 4+8n`);
    assert.equal(symbol.width % GRID, 0, `${label}: ${symbol.key} width ${symbol.width} is not a multiple of ${GRID}`);
    assert.equal(symbol.height % GRID, 0, `${label}: ${symbol.key} height ${symbol.height} is not a multiple of ${GRID}`);
    const pins = [...symbol.inPins, ...symbol.controls, ...symbol.outPins];
    if (pins.length) {
      // The page draws the title at y=17 and the subtitle at y=31; the first
      // pin's dot (radius 2.5) must clear the subtitle line.
      const firstPinDy = Math.min(...pins.map((pin) => pin.dy));
      assert.ok(
        firstPinDy - 2.5 > 31,
        `${label}: ${symbol.key} first pin dy ${firstPinDy} overlaps the title/subtitle area`,
      );
    }
    for (const pin of pins) {
      const pinY = symbol.y + pin.dy;
      assert.ok(Number.isInteger(pinY) && pinY % GRID === 0, `${label}: ${symbol.key}.${pin.name} absolute y ${pinY} is not a multiple of ${GRID}`);
      assert.deepEqual(plain(pin.point), { x: symbol.x + pin.dx, y: pinY }, `${label}: ${symbol.key}.${pin.name} point follows its box`);
    }
  }
  for (const row of built.rows) {
    assert.ok(onPhase(row.x), `${label}: ${row.key} x ${row.x} is not 4+8n`);
    assert.ok(onPhase(row.y), `${label}: ${row.key} y ${row.y} is not 4+8n`);
    assert.equal(row.height, ROW_HEIGHT, `${label}: ${row.key} height must be ${ROW_HEIGHT}`);
    assert.equal(row.width2 % GRID, 0, `${label}: ${row.key} width ${row.width2} is not a multiple of ${GRID}`);
    const centerY = row.y + row.height / 2;
    assert.equal(centerY % GRID, 0, `${label}: ${row.key} port center y ${centerY} is not a multiple of ${GRID}`);
    assert.deepEqual(plain(row.point), { x: row.direction === 'input' ? row.x + row.width2 : row.x, y: centerY }, `${label}: ${row.key} point follows its box`);
  }
}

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
  const moved = scene.buildScene(graph, { targets: [fixture('leaf')], fixed: { 'instance:u_positional': { x: 1004, y: 500 } } });
  const symbol = byKey(moved, 'instance:u_positional');
  assert.equal(symbol.x, 1004);
  assert.equal(symbol.y, 500);
  const pin = symbol.inPins[0];
  assert.deepEqual(plain(pin.point), { x: 1004, y: 500 + pin.dy });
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

test('grid: automatic symbols, pins and ports use the unified 4+8n geometry', () => {
  assertUnifiedGeometry(scene.buildScene(fixture('signals'), { targets: [fixture('sink')] }), 'signals');
  const top = scene.buildScene(fixture('top'), { targets: [fixture('leaf')] });
  assertUnifiedGeometry(top, 'top');
  for (const row of top.rows) {
    // The port row is 24 px tall, so its center is on the lane grid.
    assert.equal(row.point.y, row.y + 12);
    assert.equal(row.point.y % GRID, 0);
  }
  // An enable badge adds a row before the height is rounded to 8 px.
  const enabled = fixture('signals');
  const block = enabled.blocks.find((candidate) => candidate.kind === 'always');
  block.enables = ['en', 'hold'];
  const withEnables = scene.buildScene(enabled, { targets: [fixture('sink')] });
  assertUnifiedGeometry(withEnables, 'enabled');
  assert.ok(withEnables.symbols.some((symbol) => symbol.enables.length > 0));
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

test('routing: a cycle detours locally and stays joined at both ends', () => {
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
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const routed = scene.routes(built);
  assert.equal(routed.length, 1);
  const entry = routed[0];
  assert.equal(entry.direction, 'multi');
  assert.equal(isFeedback(entry), true, 'the cycle net keeps feedback: true');
  assertWiresAttached(built, routed, 'cycle');
  assertNoCrossing(built, 'cycle');
  assertLocalBendsOnGrid(built, entry, 'cycle');
  assert.ok(maxRouteY(entry) <= globalFloor(built), `the cycle detour stays above the graph floor ${globalFloor(built)}`);
  assert.ok(
    routeLength(entry) < bottomDetourLength(built, entry),
    `the local cycle route (${routeLength(entry)}) is shorter than a whole-graph bottom detour (${bottomDetourLength(built, entry)})`,
  );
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

test('port and net sources reach rows and wires, and missing sources are null', () => {
  const graph = fixture('signals');
  const portA = { file: 'rtl/signal_flow.sv', start_line: 40, end_line: 40 };
  const netA = { file: 'rtl/signal_flow.sv', start_line: 41, end_line: 42 };
  graph.ports.find((port) => port.name === 'a').source = portA;
  graph.ports.find((port) => port.name === 'b').source = null;
  delete graph.ports.find((port) => port.name === 'c').source;
  graph.nets.find((net) => net.name === 'a').source = netA;
  graph.nets.find((net) => net.name === 'b').source = null;
  delete graph.nets.find((net) => net.name === 'c').source;
  const built = scene.buildScene(graph, { targets: [fixture('sink')] });
  const row = (name) => built.rows.find((candidate) => candidate.name === name);
  const wire = (name) => built.wires.find((candidate) => candidate.net === name);
  assert.deepEqual(plain(row('a').source), portA);
  assert.equal(row('b').source, null);
  assert.equal(row('c').source, null);
  assert.ok(Object.prototype.hasOwnProperty.call(row('b'), 'source'), 'an explicit null source is kept');
  assert.ok(Object.prototype.hasOwnProperty.call(row('c'), 'source'), 'a missing source is still a null field');
  assert.deepEqual(plain(wire('a').source), netA);
  assert.equal(wire('b').source, null);
  assert.equal(wire('c').source, null);
  assert.ok(Object.prototype.hasOwnProperty.call(wire('b'), 'source'), 'an explicit null net source is kept');
  assert.ok(Object.prototype.hasOwnProperty.call(wire('c'), 'source'), 'a missing net source is still a null field');
  // Fixtures captured before port and net sources existed still yield nulls.
  const old = scene.buildScene(fixture('top'), { targets: [fixture('leaf')] });
  assert.equal(old.rows.find((candidate) => candidate.name === 'stimulus').source, null);
  assert.equal(old.wires.find((candidate) => candidate.net === 'stimulus').source, null);
  // buildLayout only changes geometry, never the source carried by the scene.
  const layout = scene.buildLayout(graph, { targets: [fixture('sink')] });
  assert.deepEqual(plain(layout.scene.rows.find((candidate) => candidate.name === 'a').source), portA);
  assert.deepEqual(plain(layout.scene.wires.find((candidate) => candidate.net === 'a').source), netA);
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
// its edges are marked `feedback: true` and routed in a local detour that hugs
// their ends, not necessarily below every symbol; a DAG puts every driver
// strictly left of its consumers; saved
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
const symbolsOnNet = (built, net) => built.symbols.filter((symbol) => [...symbol.pins, ...symbol.controls].some((pin) => pin.net === net));
const routesByNet = (built) => Object.fromEntries(scene.routes(built).map((entry) => [entry.net, plain(entry)]));
const globalFloor = (built) => Math.max(
  0,
  ...built.symbols.map((symbol) => symbol.y + symbol.height),
  ...built.rows.map((row) => row.y + row.height),
);
const maxRouteY = (entry) => Math.max(...entry.segments.flatMap(([from, to]) => [from.y, to.y]));
const routeLength = (entry) => entry.segments.reduce((sum, [from, to]) => sum + Math.abs(to.x - from.x) + Math.abs(to.y - from.y), 0);

// A distance baseline for the old whole-graph bottom detour: every end steps
// 12px out of its box, drops to one lane 32px below every box, and the lane
// spans the outermost drops. It is a comparable construction, not a copy of
// the router: the local route only has to beat it.
function bottomDetourLength(built, entry) {
  const wire = built.wires.find((candidate) => candidate.net === entry.net);
  const ends = [
    ...wire.drivers.map((point) => ({ point, outward: 1 })),
    ...wire.consumers.map((point) => ({ point, outward: -1 })),
  ];
  const laneY = globalFloor(built) + 32;
  const drops = ends.map(({ point, outward }) => point.x + outward * 12);
  return ends.reduce((sum, { point }) => sum + 12 + (laneY - point.y), 0)
    + Math.max(...drops) - Math.min(...drops);
}

// New bends of a local detour use the 8px lane grid; exact pin endpoints and
// the rows they sit on are excluded, since pins are not on that grid.
function assertLocalBendsOnGrid(built, entry, label) {
  const pins = pinPointsOfNet(built, entry.net);
  const pinPoints = new Set(pins.map((point) => `${point.x},${point.y}`));
  const pinXs = new Set(pins.map((point) => point.x));
  const pinYs = new Set(pins.map((point) => point.y));
  for (const [from, to] of entry.segments) {
    for (const point of [from, to]) {
      if (pinPoints.has(`${point.x},${point.y}`)) continue;
      if (!pinXs.has(point.x)) assert.equal(point.x % 8, 0, `${label}: net ${entry.net} bend x ${point.x} is off the 8px grid`);
      if (!pinYs.has(point.y)) assert.equal(point.y % 8, 0, `${label}: net ${entry.net} bend y ${point.y} is off the 8px grid`);
    }
  }
}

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

// Signed overlap of two collinear axis-aligned segments, in pixels; null when
// they are not on one line. Zero is a shared endpoint, negative is a gap.
function lineOverlap([from, to], [otherFrom, otherTo]) {
  const horizontal = from.y === to.y && otherFrom.y === otherTo.y && from.y === otherFrom.y;
  const vertical = from.x === to.x && otherFrom.x === otherTo.x && from.x === otherFrom.x;
  if (!horizontal && !vertical) return null;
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
      assert.ok(
        Number.isInteger(from.x) && Number.isInteger(from.y) && Number.isInteger(to.x) && Number.isInteger(to.y),
        `${label}: net ${entry.net} has a non-integer route coordinate ${JSON.stringify([from, to])}`,
      );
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

// No two nets share a stretch of one line, including a shared endpoint: closed
// integer intervals on one y or one x must be disjoint (touching is a clash).
// Same-net sharing is allowed, and perpendicular crossings still are.
function assertNetsSeparated(built, label = built.name) {
  const entries = scene.routes(built);
  const clashes = [];
  for (let i = 0; i < entries.length; ++i) {
    for (let j = i + 1; j < entries.length; ++j) {
      if (entries[i].net === entries[j].net) continue;
      for (const segment of entries[i].segments) {
        for (const other of entries[j].segments) {
          const overlap = lineOverlap(segment, other);
          if (overlap !== null && overlap >= 0) clashes.push(`${entries[i].net} ${JSON.stringify(segment)} meets ${entries[j].net} ${JSON.stringify(other)} on one line (overlap ${overlap}px)`);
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

test('layout: a two-node co-dependency is one layer, its edges are feedback and route locally', () => {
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
    const floor = globalFloor(built);
    assert.ok(maxRouteY(entry) <= floor, `${entry.net} local detour stays above the graph floor ${floor}`);
    assert.ok(
      routeLength(entry) < bottomDetourLength(built, entry),
      `${entry.net} local route (${routeLength(entry)}) is shorter than a whole-graph bottom detour (${bottomDetourLength(built, entry)})`,
    );
    assertLocalBendsOnGrid(built, entry, 'ring');
  }
  // Both nets of the ring still need separate lanes wherever they run together,
  // and each route must reach every pin it serves as one connected piece.
  assertWiresAttached(built, wired, 'ring');
  assertNoCrossing(built, 'ring');
  assertNetsSeparated(built, 'ring');

  const reordered = twoNodeRing();
  reordered.blocks.reverse();
  reordered.nets.reverse();
  const reversed = scene.buildScene(reordered);
  assert.deepEqual(plain(reversed.symbols), plain(built.symbols), 'reversed blocks keep the ring in one column');
  assert.deepEqual(routesByNet(reversed), routesByNet(built), 'reversed blocks and nets keep both feedback routes');
  assertWiresAttached(reversed, scene.routes(reversed), 'ring reversed');
  assertNetsSeparated(reversed, 'ring reversed');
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
  // the saved coordinates (both are already on the 4+8n grid).
  const fixed = { 'instance:u_positional': { x: named.x, y: named.y }, 'port:result': { x: 36, y: 36 } };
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
  // A saved point only fixes that node's position; it never changes the
  // column/layer assignment of the automatic nodes or of the saved node.
  for (const symbol of built.symbols) {
    const original = byKey(automatic, symbol.key);
    assert.equal(symbol.layer, original.layer, `${symbol.key} keeps its layer`);
    if (!fixed[symbol.key]) assert.equal(symbol.x, original.x, `${symbol.key} keeps its column`);
  }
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
  assert.ok(
    stimulus.x !== fixed['port:result'].x || stimulus.y !== fixed['port:result'].y,
    'the automatic input row avoided the saved output row',
  );
  assertUnifiedGeometry(built, 'fixed');
});

test('grid: off-grid fixed points snap to 4+8n before placement', () => {
  const targets = [fixture('leaf')];
  const automatic = scene.buildScene(fixture('top'), { targets });
  const autoSymbol = byKey(automatic, 'instance:u_positional');
  const autoPort = automatic.rows.find((row) => row.key === 'port:result');
  // Off-grid inputs close to the automatic positions: both snap up by 8 px.
  const rawFixed = {
    'instance:u_positional': { x: autoSymbol.x + 5, y: autoSymbol.y + 5 },
    'port:result': { x: autoPort.x + 5, y: autoPort.y + 5 },
  };
  const expected = {
    'instance:u_positional': { x: snapPhase(rawFixed['instance:u_positional'].x), y: snapPhase(rawFixed['instance:u_positional'].y) },
    'port:result': { x: snapPhase(rawFixed['port:result'].x), y: snapPhase(rawFixed['port:result'].y) },
  };
  // The inputs really are off the grid and snap to the nearest 4+8n point.
  for (const [key, point] of Object.entries(rawFixed)) {
    assert.ok(!onPhase(point.x) || !onPhase(point.y), `${key} input must be off-grid`);
  }
  assert.deepEqual(expected['instance:u_positional'], { x: autoSymbol.x + 8, y: autoSymbol.y + 8 });
  assert.deepEqual(expected['port:result'], { x: autoPort.x + 8, y: autoPort.y + 8 });

  const built = scene.buildScene(fixture('top'), { targets, fixed: rawFixed });
  assert.deepEqual(plain(built.problems), []);
  for (const [key, point] of Object.entries(expected)) {
    const node = key.startsWith('port:') ? built.rows.find((row) => row.key === key) : byKey(built, key);
    assert.deepEqual(plain({ x: node.x, y: node.y }), point, `${key} must take its snapped coordinates`);
    assert.ok(onPhase(node.x) && onPhase(node.y), `${key} must sit on the 4+8n grid after snapping`);
  }

  // Snapping the fixed point never changes the layer contract or an automatic
  // node's column.
  for (const symbol of built.symbols) {
    const original = byKey(automatic, symbol.key);
    assert.equal(symbol.layer, original.layer, `${symbol.key} keeps its layer`);
    if (!rawFixed[symbol.key]) assert.equal(symbol.x, original.x, `${symbol.key} keeps its automatic column`);
  }
  const positional = byKey(built, 'instance:u_positional');
  for (const pin of [...positional.inPins, ...positional.outPins]) {
    assert.deepEqual(plain(pin.point), { x: positional.x + pin.dx, y: positional.y + pin.dy }, `${pin.name} follows the snapped symbol`);
    assert.equal(pin.point.y % GRID, 0, `${pin.name} absolute y stays a multiple of 8`);
  }

  assertUnifiedGeometry(built, 'fixed snap');
  assertNoLayoutOverlap(built, 'fixed snap');
  const entries = scene.routes(built);
  assertWiresAttached(built, entries, 'fixed snap');
  assertNoCrossing(built, 'fixed snap');
  const separated = assertNetsSeparated(built, 'fixed snap');
  assertRouteRowGrid(built, separated, 'fixed snap');

  const again = scene.buildScene(fixture('top'), { targets, fixed: rawFixed });
  assert.deepEqual(plain(again.symbols), plain(built.symbols), 'the same fixed input gives the same symbols');
  assert.deepEqual(plain(again.rows), plain(built.rows), 'the same fixed input gives the same rows');
  assert.deepEqual(routesByNet(again), routesByNet(built), 'the same fixed input gives the same routes');
  const reordered = fixture('top');
  reordered.instances.reverse();
  reordered.nets.reverse();
  const reversed = scene.buildScene(reordered, { targets, fixed: rawFixed });
  assert.deepEqual(plain(reversed.symbols), plain(built.symbols), 'reversed arrays keep the snapped symbols');
  assert.deepEqual(plain(reversed.rows), plain(built.rows), 'reversed arrays keep the snapped rows');
  assert.deepEqual(routesByNet(reversed), routesByNet(built), 'reversed arrays keep the fixed-snap routes');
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
  const built = scene.buildScene(graph, { fixed: { 'block:c': { x: 268, y: 204 } } });
  assert.deepEqual(plain(built.problems), []);
  assertNoCrossing(built, 'ring_obstacle');
});

test('routing: an ordinary net blocked by a symbol takes a local channel, not the canvas bottom', () => {
  const graph = {
    name: 'blocked',
    parameters: {},
    ports: [{ name: 'o', direction: 'output', bit_width: 1 }],
    instances: [],
    domains: [],
    logic_blocks: [],
    nets: ['n', 'n1', 'n2', 'o'].map((name) => ({ name, data_type: 'logic', bit_width: 1, endpoints: [] })),
    blocks: [
      { name: 'a', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'n', role: 'write' }, { net: 'n1', role: 'write' }], source: null },
      { name: 'b', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'n1', role: 'read' }, { net: 'n2', role: 'write' }], source: null },
      { name: 'c', kind: 'assign', domain_id: null, enables: [], accesses: [{ net: 'n', role: 'read' }, { net: 'n2', role: 'read' }, { net: 'o', role: 'write' }], source: null },
    ],
  };
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const entries = scene.routes(built);
  const entry = entries.find((candidate) => candidate.net === 'n');
  const wire = built.wires.find((candidate) => candidate.net === 'n');
  const blocker = byKey(built, 'block:b');
  assert.ok(
    crossesBox([wire.drivers[0], wire.consumers[0]], symbolBox(blocker)),
    'the middle block really sits on the straight span between the net\'s ends',
  );
  assert.equal(isFeedback(entry), false, 'an ordinary net keeps feedback: false');
  assertWiresAttached(built, entries, 'blocked');
  assertNoCrossing(built, 'blocked');
  assertNetsSeparated(built, 'blocked');
  assertLocalBendsOnGrid(built, entry, 'blocked');
  const floor = globalFloor(built);
  assert.ok(maxRouteY(entry) <= floor, `the obstacle detour stays above the graph floor ${floor}`);
  assert.ok(
    routeLength(entry) < bottomDetourLength(built, entry),
    `the local obstacle detour (${routeLength(entry)}) is shorter than a whole-graph bottom detour (${bottomDetourLength(built, entry)})`,
  );

  // Reordering the backend's blocks and nets does not change the local detour
  // or which lane each net keeps.
  const reordered = { ...graph, blocks: [...graph.blocks].reverse(), nets: [...graph.nets].reverse() };
  const reversed = scene.buildScene(reordered);
  assert.deepEqual(plain(reversed.symbols), plain(built.symbols), 'reversed blocks keep symbol positions');
  assert.deepEqual(plain(reversed.rows), plain(built.rows), 'reversed blocks keep row positions');
  assert.deepEqual(routesByNet(reversed), routesByNet(built), 'reversed blocks and nets keep every route');
  assertWiresAttached(reversed, scene.routes(reversed), 'blocked reversed');
});

test('routing: a dragged scene stays inside its viewBox and repeated routes calls do not grow it', () => {
  // Mirrors the page's pointermove: only symbol.x/y and each pin.point change,
  // then routes(scene) runs again. The unconnected block has no wires at all,
  // so only the box loop can keep it inside the viewBox; the feedback detour
  // is recomputed from the moved boxes, so it follows them without dropping
  // below the whole drawing.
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
  drag(built, 'block:island', 1500, 1004);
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
  assert.ok(feedback.length >= 2, 'the ring still has feedback edges');
  const floor = globalFloor(built);
  for (const entry of feedback) {
    assert.ok(maxRouteY(entry) <= floor, `feedback net ${entry.net} detours locally above the graph floor ${floor}`);
  }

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
  moved.x = 1124;
  moved.y = 644;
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

  const fixedA = scene.buildScene(fixture('top'), { targets, fixed: { 'instance:u_tail': { x: 900, y: 604 }, 'instance:u_named': { x: 1204, y: 604 } } });
  const fixedB = scene.buildScene(fixture('top'), { targets, fixed: { 'instance:u_named': { x: 1204, y: 604 }, 'instance:u_tail': { x: 900, y: 604 } } });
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

  // A desktop drag snaps instance g[0].u to 364,108 and saves it. That point
  // puts the child in the corridor the clock, reset and result trunks cross, so
  // the router cannot keep the old lanes: it has to move them apart.
  const saved = { 'instance:g[0].u': { x: 364, y: 108 } };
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
    for (const [from, to] of entry.segments) {
      assert.ok(from.x === to.x || from.y === to.y, `${net} segment ${JSON.stringify([from, to])} is not orthogonal`);
    }
    const xs = entry.segments.flatMap(([from, to]) => [from.x, to.x]);
    assert.ok(Math.min(...xs) <= a.x + a.width && Math.max(...xs) >= d.x, `${net} crosses the gap between the columns`);
  }
});

// ---- layer order and pin alignment -----------------------------------------

const assignBlock = (name, reads, writes, extra = {}) => ({
  name,
  kind: 'assign',
  domain_id: null,
  enables: [],
  accesses: [...reads.map((net) => ({ net, role: 'read' })), ...writes.map((net) => ({ net, role: 'write' }))],
  source: null,
  ...extra,
});

const graphOf = (name, ports, nets, blocks, domains = []) => ({
  name,
  parameters: {},
  ports: ports.map(([port, direction]) => ({ name: port, direction, bit_width: 1 })),
  instances: [],
  domains,
  logic_blocks: [],
  nets: nets.map((net) => ({ name: net, data_type: 'logic', bit_width: 1, endpoints: [] })),
  blocks,
});

const absolutePinY = (symbol, name) => {
  const pin = [...symbol.inPins, ...symbol.controls, ...symbol.outPins].find((candidate) => candidate.name === name);
  return symbol.y + pin.dy;
};

test('layout: neighbour order untangles a crossed pair of data edges', () => {
  const graph = graphOf('cross', [['pa', 'input'], ['pb', 'input'], ['oc', 'output'], ['od', 'output']],
    ['pa', 'pb', 'a_to_d', 'b_to_c', 'oc', 'od'], [
      assignBlock('a', ['pa'], ['a_to_d']),
      assignBlock('b', ['pb'], ['b_to_c']),
      assignBlock('c', ['b_to_c'], ['oc']),
      assignBlock('d', ['a_to_d'], ['od']),
    ]);
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => byKey(built, `block:${name}`));
  assert.equal(a.x, b.x);
  assert.equal(c.x, d.x);
  assert.ok(a.x < c.x, 'the pair spans two columns');
  // a→d and b→c cross when both pairs run the same way top to bottom.
  assert.ok((a.y - b.y) * (d.y - c.y) > 0, `a→d and b→c still cross: ${a.y},${b.y} against ${c.y},${d.y}`);
});

test('layout: data pins on different rows align to a fixed neighbour in both directions', () => {
  const graph = () => graphOf('pins', [['p', 'input'], ['o', 'output']], ['p', 'q0', 'q1', 'o'], [
    assignBlock('a', ['p'], ['q0', 'q1']),
    assignBlock('b', ['q1'], ['o']),
  ]);
  const automatic = scene.buildScene(graph());
  const ax = byKey(automatic, 'block:a').x;
  const bx = byKey(automatic, 'block:b').x;
  const downstream = scene.buildScene(graph(), { fixed: { 'block:a': { x: ax, y: 204 } } });
  const a = byKey(downstream, 'block:a');
  const b = byKey(downstream, 'block:b');
  assert.deepEqual(plain({ x: a.x, y: a.y }), { x: ax, y: 204 }, 'the fixed source keeps its point');
  assert.equal(absolutePinY(a, 'q1'), absolutePinY(b, 'q1'), 'the downstream pin aligns to the fixed source');
  const upstream = scene.buildScene(graph(), { fixed: { 'block:b': { x: bx, y: 300 } } });
  const a2 = byKey(upstream, 'block:a');
  const b2 = byKey(upstream, 'block:b');
  assert.deepEqual(plain({ x: b2.x, y: b2.y }), { x: bx, y: 300 }, 'the fixed consumer keeps its point');
  assert.equal(absolutePinY(a2, 'q1'), absolutePinY(b2, 'q1'), 'the upstream pin aligns to the fixed consumer');
});

test('layout: alignment avoids a fixed obstacle and still lines up the free side', () => {
  const graph = () => graphOf('obstacle', [['p', 'input'], ['o', 'output']], ['p', 'q0', 'q1', 'o'], [
    assignBlock('a', ['p'], ['q0', 'q1']),
    assignBlock('b', ['q1'], ['o']),
    assignBlock('wall', [], []),
  ]);
  const automatic = scene.buildScene(graph());
  const bx = byKey(automatic, 'block:b').x;
  const built = scene.buildScene(graph(), { fixed: { 'block:wall': { x: bx, y: 52 } } });
  const a = byKey(built, 'block:a');
  const b = byKey(built, 'block:b');
  const wall = byKey(built, 'block:wall');
  assert.deepEqual(plain({ x: wall.x, y: wall.y }), { x: bx, y: 52 }, 'the fixed obstacle keeps its point');
  for (let i = 0; i < built.symbols.length; ++i) for (let j = i + 1; j < built.symbols.length; ++j) {
    assert.ok(!overlaps(symbolBox(built.symbols[i]), symbolBox(built.symbols[j])), `${built.symbols[i].key} overlaps ${built.symbols[j].key}`);
  }
  assert.equal(absolutePinY(a, 'q1'), absolutePinY(b, 'q1'), 'the free symbols still bring the pins onto one line');
});

test('layout: fan-in, fan-out and control pins do not prevent an aligned data edge', () => {
  const fanOut = scene.buildScene(graphOf('fanout', [['p', 'input'], ['o1', 'output'], ['o2', 'output']], ['p', 'q0', 'n', 'o1', 'o2'], [
    assignBlock('a', ['p'], ['q0', 'n']),
    assignBlock('b', ['n'], ['o1']),
    assignBlock('c', ['n'], ['o2']),
  ]));
  const out = byKey(fanOut, 'block:a');
  const outConsumers = ['b', 'c'].map((name) => byKey(fanOut, `block:${name}`));
  assert.ok(outConsumers.some((symbol) => absolutePinY(symbol, 'n') === absolutePinY(out, 'n')), 'a fan-out aligns at least one consumer');

  const fanIn = scene.buildScene(graphOf('fanin', [['p', 'input'], ['q', 'input'], ['o', 'output']],
    ['p', 'q', 'ua', 'n1', 'ub', 'n2', 'o'], [
      assignBlock('a', ['p'], ['ua', 'n1']),
      assignBlock('b', ['q'], ['ub', 'n2']),
      assignBlock('c', ['n1', 'n2'], ['o']),
    ]));
  const sink = byKey(fanIn, 'block:c');
  const drivers = [['a', 'n1'], ['b', 'n2']];
  assert.ok(drivers.some(([name, net]) => absolutePinY(byKey(fanIn, `block:${name}`), net) === absolutePinY(sink, net)), 'a fan-in aligns at least one driver');

  const graph = () => graphOf('control', [['p', 'input'], ['c', 'input'], ['o', 'output']], ['p', 'c', 'ua', 'q', 'o'], [
    assignBlock('a', ['p'], ['ua', 'q']),
    assignBlock('clock', ['c'], ['tick']),
    assignBlock('b', ['q'], ['o'], { kind: 'always', domain_id: 'c:posedge::' }),
  ], [{ id: 'c:posedge::', clock: 'c', edge: 'posedge', reset: null, reset_edge: null, reset_kind: null }]);
  const automatic = scene.buildScene(graph());
  const cx = byKey(automatic, 'block:clock').x;
  const controlled = scene.buildScene(graph(), { fixed: { 'block:clock': { x: cx, y: 404 } } });
  const source = byKey(controlled, 'block:a');
  const consumer = byKey(controlled, 'block:b');
  const clock = byKey(controlled, 'block:clock');
  assert.deepEqual(plain({ x: clock.x, y: clock.y }), { x: cx, y: 404 }, 'the fixed control driver keeps its point');
  assert.ok(consumer.controls.some((control) => control.name === 'c'));
  assert.equal(absolutePinY(source, 'q'), absolutePinY(consumer, 'q'), 'the data pins still align despite the control pin');
});

test('layout: ordering and alignment are deterministic and ignore array order', () => {
  const graph = () => graphOf('deterministic', [['p', 'input'], ['o1', 'output'], ['o2', 'output']], ['p', 'q0', 'n', 'o1', 'o2'], [
    assignBlock('a', ['p'], ['q0', 'n']),
    assignBlock('b', ['n'], ['o1']),
    assignBlock('c', ['n'], ['o2']),
  ]);
  const first = plain(scene.buildScene(graph()));
  assert.deepEqual(plain(scene.buildScene(graph())), first, 'the same graph twice gives the same scene');
  const reordered = graph();
  reordered.blocks.reverse();
  reordered.nets.reverse();
  const shuffled = scene.buildScene(reordered);
  assert.deepEqual(plain(shuffled.symbols), first.symbols, 'reversed backend arrays keep symbols and pins');
  const wiresByNet = (wires) => Object.fromEntries(wires.map((wire) => [wire.net, plain(wire)]));
  assert.deepEqual(wiresByNet(shuffled.wires), wiresByNet(first.wires), 'reversed backend arrays keep every wire');
});

test('layout: a fixed source pulls its automatic neighbours onto its pin row without overlap', () => {
  const graph = () => graphOf('attached', [['p', 'input'], ['o1', 'output'], ['o2', 'output']], ['p', 'q0', 'n', 'o1', 'o2'], [
    assignBlock('a', ['p'], ['q0', 'n']),
    assignBlock('b', ['n'], ['o1']),
    assignBlock('c', ['n'], ['o2']),
  ]);
  const automatic = scene.buildScene(graph());
  const fixed = { 'block:a': { x: byKey(automatic, 'block:a').x, y: 244 }, 'port:o1': { x: 1004, y: 68 } };
  const built = scene.buildScene(graph(), { fixed });
  assert.deepEqual(plain(built.problems), []);
  const a = byKey(built, 'block:a');
  const b = byKey(built, 'block:b');
  const c = byKey(built, 'block:c');
  assert.deepEqual(plain({ x: a.x, y: a.y }), fixed['block:a'], 'the fixed source keeps its point');
  const o1 = built.rows.find((row) => row.key === 'port:o1');
  assert.deepEqual(plain({ x: o1.x, y: o1.y }), fixed['port:o1'], 'the fixed port keeps its point');
  // The automatic consumers keep the layering and x of their columns, and they
  // follow the fixed source vertically even when that means they no longer sit
  // at the top of the column.
  for (const [symbol, name] of [[b, 'block:b'], [c, 'block:c']]) {
    const original = byKey(automatic, name);
    assert.equal(symbol.layer, original.layer, `${name} keeps its layer`);
    assert.equal(symbol.x, original.x, `${name} keeps its column`);
  }
  assert.equal(b.layer, c.layer, 'the fan-out consumers share one layer');
  assert.equal(b.x, c.x, 'one layer is one column');
  assert.equal(absolutePinY(a, 'n'), absolutePinY(b, 'n'), 'the first consumer pin lines up with the fixed source');
  assert.ok(b.y > byKey(automatic, 'block:b').y, 'the automatic consumer moved down to stay near its source');
  // Non-top staggering inside a column is allowed; overlap is not.
  for (const [left, right] of [[a, b], [a, c], [b, c]]) {
    assert.ok(!overlaps(symbolBox(left), symbolBox(right)), `${left.key} overlaps ${right.key}`);
  }
  for (const symbol of built.symbols) for (const row of built.rows) {
    assert.ok(!overlaps(symbolBox(symbol), rowBox(row)), `${symbol.key} overlaps ${row.key}`);
  }
  for (let i = 0; i < built.rows.length; ++i) for (let j = i + 1; j < built.rows.length; ++j) {
    assert.ok(!overlaps(rowBox(built.rows[i]), rowBox(built.rows[j])), `${built.rows[i].key} overlaps ${built.rows[j].key}`);
  }
  // The wires stay local, attached and separated, and the same graph or its
  // reversed backend arrays always produce the same geometry.
  const entries = scene.routes(built);
  assertWiresAttached(built, entries, 'attached');
  assertNoCrossing(built, 'attached');
  assertNetsSeparated(built, 'attached');
  for (const entry of entries) {
    assert.ok(maxRouteY(entry) <= globalFloor(built), `net ${entry.net} stays above the graph floor`);
    assert.ok(routeLength(entry) < bottomDetourLength(built, entry), `net ${entry.net} beats a whole-graph bottom detour`);
  }
  const again = scene.buildScene(graph(), { fixed });
  assert.deepEqual(plain(again.symbols), plain(built.symbols), 'the same fixed input gives the same symbols');
  assert.deepEqual(routesByNet(again), routesByNet(built), 'the same fixed input gives the same routes');
  const reordered = graph();
  reordered.blocks.reverse();
  reordered.nets.reverse();
  const reversed = scene.buildScene(reordered, { fixed });
  assert.deepEqual(plain(reversed.symbols), plain(built.symbols), 'reversed blocks keep the symbol positions');
  assert.deepEqual(plain(reversed.rows), plain(built.rows), 'reversed blocks keep the row positions');
  assert.deepEqual(routesByNet(reversed), routesByNet(built), 'reversed blocks and nets keep every route');
});

// ---- column auto offset ----------------------------------------------------
//
// A fixed point or a fixed obstacle may move an automatic symbol vertically
// inside its column, but that offset is an internal placement detail. The
// external contract stays: layers and automatic columns never change, every
// fixed input snaps to 4+8n, every box top-left is 4+8n with 8 px multiple
// widths and heights, each pin's absolute y and each 24 px port row's center
// are multiples of 8, no two boxes overlap, pin rows share one pitch, and
// routes stay integral, attached, separated by closed intervals and on the
// row grid.

const FLOOR_MARGIN = 32;

function columnOffsetGraph({ ring = false } = {}) {
  const nets = ['p', 'q', 'q0', 'n', 'm', 'o1', 'o2', 'o3'];
  const blocks = [
    assignBlock('a', ['p'], ['q0', 'n']),
    assignBlock('b', ['n', 'q'], ['m']),
    assignBlock('c', ['m'], ['o1']),
    assignBlock('d', ['q0'], ['o2']),
    assignBlock('wall', [], []),
  ];
  if (ring) {
    nets.push('to_a', 'to_b');
    blocks.push(assignBlock('r1', ['to_a'], ['to_b']), assignBlock('r2', ['to_b'], ['to_a']));
  }
  return graphOf('column_offset',
    [['p', 'input'], ['q', 'input'], ['o1', 'output'], ['o2', 'output'], ['o3', 'output']],
    nets, blocks);
}

function assertNoLayoutOverlap(built, label) {
  for (let i = 0; i < built.symbols.length; i += 1) {
    for (let j = i + 1; j < built.symbols.length; j += 1) {
      assert.ok(!overlaps(symbolBox(built.symbols[i]), symbolBox(built.symbols[j])),
        `${label}: ${built.symbols[i].key} overlaps ${built.symbols[j].key}`);
    }
  }
  for (let i = 0; i < built.rows.length; i += 1) {
    for (let j = i + 1; j < built.rows.length; j += 1) {
      assert.ok(!overlaps(rowBox(built.rows[i]), rowBox(built.rows[j])),
        `${label}: ${built.rows[i].key} overlaps ${built.rows[j].key}`);
    }
  }
  for (const symbol of built.symbols) for (const row of built.rows) {
    assert.ok(!overlaps(symbolBox(symbol), rowBox(row)), `${label}: ${symbol.key} overlaps ${row.key}`);
  }
}

function assertPortsOnSides(built) {
  const minSymbolX = Math.min(...built.symbols.map((symbol) => symbol.x));
  const maxSymbolRight = Math.max(...built.symbols.map((symbol) => symbol.x + symbol.width));
  const inputs = built.rows.filter((row) => row.direction === 'input');
  const outputs = built.rows.filter((row) => row.direction === 'output');
  assert.ok(inputs.length > 0 && outputs.length > 0, 'the graph has input and output ports');
  assert.ok(inputs.every((row) => row.x + row.width2 <= minSymbolX), 'input ports stay left of the symbols');
  assert.ok(outputs.every((row) => row.x >= maxSymbolRight), 'output ports stay right of the symbols');
}

// Pin rows live at PIN_TOP + index * pitch below the symbol top. That pitch
// and the first offset are shared across symbols; because the symbol top is
// 4+8n and the first row is 4+8n, every absolute pin y is a multiple of 8.
function assertPinRowGrid(built, label) {
  const offsets = new Set();
  const pitches = new Set();
  for (const symbol of built.symbols) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      const y = symbol.y + pin.dy;
      assert.ok(Number.isInteger(y) && y % GRID === 0, `${label}: ${symbol.key}.${pin.name} absolute y ${y} is not a multiple of ${GRID}`);
    }
    const rows = [...new Set([...symbol.inPins, ...symbol.controls, ...symbol.outPins].map((pin) => pin.dy))]
      .sort((a, b) => a - b);
    if (!rows.length) continue;
    offsets.add(rows[0]);
    for (let index = 1; index < rows.length; index += 1) pitches.add(rows[index] - rows[index - 1]);
  }
  assert.equal(offsets.size, 1, `${label}: every symbol starts its pins at one row offset`);
  assert.equal(pitches.size, 1, `${label}: every symbol uses one row pitch`);
  assert.ok([...pitches][0] > 0, `${label}: the row pitch is positive`);
  assert.equal([...pitches][0] % GRID, 0, `${label}: the row pitch is a multiple of ${GRID}`);
}

// Every route endpoint is a pin, control or port center, so every route point
// y must be a multiple of 8. Every non-endpoint bend, including trunks and
// local/channel drop columns, must also sit on the 8 px grid on both axes;
// exact pin and port endpoints keep their 4+8n x coordinates.
function assertRouteRowGrid(built, entries, label) {
  for (const entry of entries) {
    const endpoints = new Set(pinPointsOfNet(built, entry.net).map((point) => `${point.x},${point.y}`));
    for (const segment of entry.segments) {
      for (const point of segment) {
        assert.ok(Number.isInteger(point.y), `${label}: net ${entry.net} has a non-integer route y ${point.y}`);
        assert.equal(point.y % GRID, 0, `${label}: net ${entry.net} y ${point.y} is not on the ${GRID} px grid`);
        if (!endpoints.has(`${point.x},${point.y}`)) {
          assert.equal(point.x % GRID, 0, `${label}: net ${entry.net} bend x ${point.x} is not on the ${GRID} px grid`);
        }
      }
    }
  }
}

test('layout: column auto offset keeps layers, snapped fixed points, pin rows and port grid', () => {
  const graph = () => columnOffsetGraph();
  const automatic = scene.buildScene(graph());
  const autoA = byKey(automatic, 'block:a');
  const fixedInput = {
    'block:a': { x: autoA.x, y: 242 },
    // Deliberately off-grid: both fixed points must snap to 4+8n.
    'port:o1': { x: 1202, y: 67 },
  };
  const fixed = {
    'block:a': { x: snapPhase(fixedInput['block:a'].x), y: snapPhase(fixedInput['block:a'].y) },
    'port:o1': { x: snapPhase(fixedInput['port:o1'].x), y: snapPhase(fixedInput['port:o1'].y) },
  };
  assert.ok(!onPhase(fixedInput['block:a'].y), 'the saved symbol y is off-grid');
  assert.ok(!onPhase(fixedInput['port:o1'].x) && !onPhase(fixedInput['port:o1'].y), 'the saved port is off-grid');
  const built = scene.buildScene(graph(), { fixed: fixedInput });
  assert.deepEqual(plain(built.problems), []);

  assert.ok(
    built.symbols.some((symbol) => !fixed[symbol.key] && symbol.y !== byKey(automatic, symbol.key).y),
    'a fixed neighbour shifts automatic symbols vertically inside their columns',
  );
  for (const symbol of built.symbols) {
    const original = byKey(automatic, symbol.key);
    assert.equal(symbol.layer, original.layer, `${symbol.key} keeps its layer`);
    if (fixed[symbol.key]) {
      assert.deepEqual(plain({ x: symbol.x, y: symbol.y }), fixed[symbol.key], `${symbol.key} takes its snapped saved point`);
    } else {
      assert.equal(symbol.x, original.x, `${symbol.key} keeps its automatic column`);
    }
    assert.ok(symbol.y >= FLOOR_MARGIN, `${symbol.key} stays below the top margin: ${symbol.y}`);
  }
  for (const row of built.rows) {
    assert.ok(row.y >= FLOOR_MARGIN, `${row.key} stays below the top margin: ${row.y}`);
    if (fixed[row.key]) {
      assert.deepEqual(plain({ x: row.x, y: row.y }), fixed[row.key], `${row.key} takes its snapped saved point`);
    } else {
      assert.ok(onPhase(row.y), `${row.key} automatic port y ${row.y} is on the 4+8n grid`);
      assert.equal((row.y + row.height / 2) % GRID, 0, `${row.key} port center y is on the 8 px grid`);
    }
  }
  assertUnifiedGeometry(built, 'column offset');
  assertNoLayoutOverlap(built, 'column offset');
  assertPinRowGrid(built, 'column offset');
  assertPortsOnSides(built);

  const entries = scene.routes(built);
  assertWiresAttached(built, entries, 'column offset');
  const separated = assertNetsSeparated(built, 'column offset');
  assertRouteRowGrid(built, separated, 'column offset');

  const again = scene.buildScene(graph(), { fixed: fixedInput });
  assert.deepEqual(plain(again.symbols), plain(built.symbols), 'the same fixed input gives the same symbols');
  assert.deepEqual(plain(again.rows), plain(built.rows), 'the same fixed input gives the same rows');
  assert.deepEqual(routesByNet(again), routesByNet(built), 'the same fixed input gives the same routes');
  const reordered = graph();
  reordered.blocks.reverse();
  reordered.nets.reverse();
  const reversed = scene.buildScene(reordered, { fixed: fixedInput });
  assert.deepEqual(plain(reversed.symbols), plain(built.symbols), 'reversed blocks keep the offset symbols');
  assert.deepEqual(plain(reversed.rows), plain(built.rows), 'reversed blocks keep the offset rows');
  assert.deepEqual(routesByNet(reversed), routesByNet(built), 'reversed blocks and nets keep every route');
});

test('layout: column auto offset avoids a fixed obstacle and keeps local routes on the grid', () => {
  const graph = () => columnOffsetGraph({ ring: true });
  const automatic = scene.buildScene(graph());
  const autoA = byKey(automatic, 'block:a');
  const autoB = byKey(automatic, 'block:b');
  const fixedInput = {
    'block:a': { x: autoA.x, y: 242 },
    'block:wall': { x: autoB.x + 2, y: 101 },
    'port:o1': { x: 1202, y: 67 },
  };
  const fixed = {
    'block:a': { x: snapPhase(fixedInput['block:a'].x), y: snapPhase(fixedInput['block:a'].y) },
    'block:wall': { x: snapPhase(fixedInput['block:wall'].x), y: snapPhase(fixedInput['block:wall'].y) },
    'port:o1': { x: snapPhase(fixedInput['port:o1'].x), y: snapPhase(fixedInput['port:o1'].y) },
  };
  assert.deepEqual(fixed['block:wall'], { x: autoB.x, y: 100 }, 'the off-grid obstacle snaps back into the column and onto the grid');
  const built = scene.buildScene(graph(), { fixed: fixedInput });
  assert.deepEqual(plain(built.problems), []);

  assert.ok(
    built.symbols.some((symbol) => !fixed[symbol.key] && symbol.y !== byKey(automatic, symbol.key).y),
    'the fixed obstacle and saved source shift automatic symbols inside their columns',
  );
  for (const symbol of built.symbols) {
    const original = byKey(automatic, symbol.key);
    assert.equal(symbol.layer, original.layer, `${symbol.key} keeps its layer`);
    if (fixed[symbol.key]) {
      assert.deepEqual(plain({ x: symbol.x, y: symbol.y }), fixed[symbol.key], `${symbol.key} takes its snapped saved point`);
    } else {
      assert.equal(symbol.x, original.x, `${symbol.key} keeps its automatic column`);
      assert.ok(!overlaps(symbolBox(symbol), symbolBox(byKey(built, 'block:wall'))),
        `${symbol.key} steps around the fixed obstacle`);
    }
    assert.ok(symbol.y >= FLOOR_MARGIN, `${symbol.key} stays below the top margin: ${symbol.y}`);
  }
  for (const row of built.rows) {
    assert.ok(row.y >= FLOOR_MARGIN, `${row.key} stays below the top margin: ${row.y}`);
    if (fixed[row.key]) {
      assert.deepEqual(plain({ x: row.x, y: row.y }), fixed[row.key], `${row.key} takes its snapped saved point`);
    } else {
      assert.ok(onPhase(row.y), `${row.key} automatic port y ${row.y} is on the 4+8n grid`);
      assert.equal((row.y + row.height / 2) % GRID, 0, `${row.key} port center y is on the 8 px grid`);
    }
  }
  assertUnifiedGeometry(built, 'offset obstacle');
  assertNoLayoutOverlap(built, 'offset obstacle');
  assertPinRowGrid(built, 'offset obstacle');
  assertPortsOnSides(built);

  const entries = scene.routes(built);
  assertWiresAttached(built, entries, 'offset obstacle');
  const separated = assertNetsSeparated(built, 'offset obstacle');
  assertRouteRowGrid(built, separated, 'offset obstacle');
  const feedback = separated.filter((entry) => entry.feedback === true);
  assert.ok(feedback.length >= 2, 'the ring keeps its feedback edges');
  for (const entry of feedback) assertLocalBendsOnGrid(built, entry, 'offset obstacle');

  const reordered = graph();
  reordered.blocks.reverse();
  reordered.nets.reverse();
  const reversed = scene.buildScene(reordered, { fixed: fixedInput });
  assert.deepEqual(plain(reversed.symbols), plain(built.symbols), 'reversed blocks keep the obstacle offset symbols');
  assert.deepEqual(plain(reversed.rows), plain(built.rows), 'reversed blocks keep the obstacle offset rows');
  assert.deepEqual(routesByNet(reversed), routesByNet(built), 'reversed blocks and nets keep every route');
});

test('layout: automatic port rows follow symbol height and step around a fixed row', () => {
  const graph = () => graphOf('row_align',
    [['p0', 'input'], ['p1', 'input'], ['p2', 'input'], ['o0', 'output'], ['o1', 'output'], ['o2', 'output']],
    ['p0', 'p1', 'p2', 'o0', 'o1', 'o2'],
    [
      assignBlock('a', ['p0'], ['o0']),
      assignBlock('b', ['p1'], ['o1']),
      assignBlock('c', ['p2'], ['o2']),
    ]);
  const rowGap = (a, b) => Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height));
  const horizontalOverlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width;
  const assertRowSpacing = (built, label, skip = null) => {
    assertNoLayoutOverlap(built, label);
    const boxes = [
      ...built.symbols.map((symbol) => ({ key: symbol.key, box: symbolBox(symbol) })),
      ...built.rows.map((row) => ({ key: row.key, box: rowBox(row) })),
    ];
    for (const row of built.rows) {
      if (row.key === skip) continue;
      const box = rowBox(row);
      for (const other of boxes) {
        if (other.key === row.key || !horizontalOverlap(box, other.box)) continue;
        assert.ok(rowGap(box, other.box) >= 16, `${label}: ${row.key} keeps a 16px vertical gap from ${other.key}`);
      }
    }
  };
  const rowForPin = (built, pin) => built.rows.find((row) => row.net === pin.net);
  const pinOf = (symbol, direction) => (direction === 'input' ? symbol.inPins : symbol.outPins)[0];

  const automatic = scene.buildScene(graph());
  assert.deepEqual(plain(automatic.problems), []);
  const stacked = [...automatic.symbols].sort((a, b) => a.y - b.y);
  assert.equal(stacked.length, 3);
  assert.ok(stacked.every((symbol, index) => index === 0 || symbol.y > stacked[index - 1].y), 'the three symbols stack vertically');
  assert.equal(new Set(stacked.map((symbol) => symbol.x)).size, 1, 'the stacked symbols share one column');
  assertPortsOnSides(automatic);
  for (const row of automatic.rows) assert.ok(onPhase(row.x) && onPhase(row.y), `${row.key} automatic top-left is 4+8n`);
  assertRowSpacing(automatic, 'row align');

  // Rows connected to lower symbols sit lower than the rows of the top symbol,
  // and each row keeps its top near the pin it serves instead of piling up at the top.
  for (const direction of ['input', 'output']) {
    const top = rowForPin(automatic, pinOf(stacked[0], direction));
    const bottom = rowForPin(automatic, pinOf(stacked[2], direction));
    assert.ok(top && bottom, `${direction} rows exist for the top and bottom symbols`);
    assert.ok(bottom.y > top.y, `${direction} row of the lower symbol (${bottom.y}) is below the top symbol's (${top.y})`);
  }
  for (const row of automatic.rows) {
    const symbol = automatic.symbols.find((candidate) => [...candidate.inPins, ...candidate.outPins].some((pin) => pin.net === row.net));
    const pin = [...symbol.inPins, ...symbol.outPins].find((candidate) => candidate.net === row.net);
    const pinY = symbol.y + pin.dy;
    assert.ok(
      Math.abs(row.y - (pinY - ROW_HEIGHT / 2)) <= GRID,
      `${row.key} top ${row.y} stays near its pin ${pinY} minus ${ROW_HEIGHT / 2}`,
    );
  }

  // Fix one output row at the automatic coordinate of an input row on the
  // side, so both share a y: the fixed row keeps its saved point while the
  // automatic row steps around its box.
  const fixedRowAuto = automatic.rows.find((row) => row.direction === 'output');
  const collidedAuto = automatic.rows.find((row) => row.direction === 'input' && row.y === fixedRowAuto.y);
  const fixed = { [fixedRowAuto.key]: { x: collidedAuto.x, y: collidedAuto.y } };
  const built = scene.buildScene(graph(), { fixed });
  assert.deepEqual(plain(built.problems), []);
  const fixedRow = built.rows.find((row) => row.key === fixedRowAuto.key);
  assert.deepEqual(plain({ x: fixedRow.x, y: fixedRow.y }), fixed[fixedRowAuto.key], 'the fixed row keeps its saved point');
  const moved = built.rows.find((row) => row.key === collidedAuto.key);
  assert.ok(
    moved.y >= fixedRow.y + ROW_HEIGHT + 16,
    `${moved.key} (${moved.y}) steps below the fixed row (${fixedRow.y}) with a 16px gap`,
  );
  assert.notEqual(moved.y, collidedAuto.y, `${moved.key} moves away from the fixed row's box`);
  const minSymbolX = Math.min(...built.symbols.map((symbol) => symbol.x));
  const maxSymbolRight = Math.max(...built.symbols.map((symbol) => symbol.x + symbol.width));
  for (const row of built.rows) {
    if (row.key === fixedRowAuto.key) continue;
    assert.ok(onPhase(row.x) && onPhase(row.y), `${row.key} automatic top-left stays 4+8n`);
    if (row.direction === 'input') assert.ok(row.x + row.width2 <= minSymbolX, `${row.key} stays left of the symbols`);
    else assert.ok(row.x >= maxSymbolRight, `${row.key} stays right of the symbols`);
  }
  assertRowSpacing(built, 'row align fixed', fixedRowAuto.key);

  // The rows still route cleanly: connected, separated and on the row grid.
  const automaticEntries = scene.routes(automatic);
  assertRoutingInvariants(automatic, automaticEntries, 'row align');
  assertRouteRowGrid(automatic, automaticEntries, 'row align');
  const fixedEntries = scene.routes(built);
  assertRoutingInvariants(built, fixedEntries, 'row align fixed');
  assertRouteRowGrid(built, fixedEntries, 'row align fixed');
});

test('routing: closed lanes keep different nets apart, even at a shared endpoint', () => {
  // Integer closed intervals on one line: [1,5] and [6,10] are apart, while a
  // shared endpoint or an overlap is a clash. The helper guards the router's
  // different-net runs without forbidding same-net branches from sharing one.
  assert.equal(lineOverlap([{ x: 1, y: 0 }, { x: 1, y: 5 }], [{ x: 0, y: 2 }, { x: 5, y: 2 }]), null);
  assert.equal(lineOverlap([{ x: 1, y: 0 }, { x: 5, y: 0 }], [{ x: 6, y: 0 }, { x: 10, y: 0 }]), -1);
  assert.equal(lineOverlap([{ x: 1, y: 0 }, { x: 5, y: 0 }], [{ x: 5, y: 0 }, { x: 10, y: 0 }]), 0);
  assert.equal(lineOverlap([{ x: 1, y: 0 }, { x: 5, y: 0 }], [{ x: 4, y: 0 }, { x: 10, y: 0 }]), 1);
  assert.equal(lineOverlap([{ x: 3, y: 1 }, { x: 3, y: 5 }], [{ x: 3, y: 6 }, { x: 3, y: 10 }]), -1);
  assert.equal(lineOverlap([{ x: 3, y: 1 }, { x: 3, y: 5 }], [{ x: 3, y: 5 }, { x: 3, y: 10 }]), 0);
  // The routed scenes obey it, including fan-out nets that share their own
  // trunk and feedback nets that share local lanes with other branches.
  assertNetsSeparated(scene.buildScene(fixture('signals'), { targets: [fixture('sink')] }), 'signals');
  assertNetsSeparated(scene.buildScene(twoNodeRing()), 'ring');
});

// Merge consecutive collinear pieces of one route, so the metrics count the
// visual segments and bends a reader sees rather than each A* grid step.
function mergedSegments(segments) {
  const merged = [];
  for (const [from, to] of segments) {
    if (from.x === to.x && from.y === to.y) continue;
    const previous = merged[merged.length - 1];
    if (previous) {
      const [previousFrom, previousTo] = previous;
      const horizontal = previousFrom.y === previousTo.y && previousTo.y === from.y && to.y === from.y;
      const vertical = previousFrom.x === previousTo.x && previousTo.x === from.x && to.x === from.x;
      if ((horizontal || vertical) && previousTo.x === from.x && previousTo.y === from.y) {
        const axis = horizontal ? 'x' : 'y';
        if ((previousTo[axis] - previousFrom[axis]) * (to[axis] - from[axis]) > 0) {
          merged[merged.length - 1] = [previousFrom, to];
          continue;
        }
      }
    }
    merged.push([from, to]);
  }
  return merged;
}

// Same-net branches may share a stretch of line (that is how a fan-out tree
// works), so measure it separately from the strict different-net check:
// `pairs` and `length` are positive-length collinear overlaps inside one net,
// and `duplicates` counts two branches drawn over the exact same span.
function sameNetOverlapStats(entries) {
  let pairs = 0;
  let length = 0;
  let duplicates = 0;
  for (const entry of entries) {
    for (let i = 0; i < entry.segments.length; i += 1) {
      for (let j = i + 1; j < entry.segments.length; j += 1) {
        const [from, to] = entry.segments[i];
        const [otherFrom, otherTo] = entry.segments[j];
        const overlap = lineOverlap([from, to], [otherFrom, otherTo]);
        if (overlap === null || overlap <= 0) continue;
        pairs += 1;
        length += overlap;
        if ((from.x === otherFrom.x && from.y === otherFrom.y && to.x === otherTo.x && to.y === otherTo.y)
          || (from.x === otherTo.x && from.y === otherTo.y && to.x === otherFrom.x && to.y === otherFrom.y)) duplicates += 1;
      }
    }
  }
  return { pairs, length, duplicates };
}

function strictNetConflicts(entries) {
  let count = 0;
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (entries[i].net === entries[j].net) continue;
      for (const segment of entries[i].segments) {
        for (const other of entries[j].segments) {
          const overlap = lineOverlap(segment, other);
          if (overlap !== null && overlap >= 0) count += 1;
        }
      }
    }
  }
  return count;
}

// Real geometry measurements for a routed scene: visual segments and bends
// after merging collinear grid steps, Manhattan wire length, routes that enter
// the global bottom channel, strict different-net conflicts, box crossings and
// node overlaps, plus the allowed same-net branch sharing.
function routingMetrics(built, entries = scene.routes(built)) {
  const floor = globalFloor(built);
  const bottomThreshold = floor + 32;
  let rawSegments = 0;
  let segments = 0;
  let bends = 0;
  let wireLength = 0;
  let rawWireLength = 0;
  let bottomRouting = 0;
  for (const entry of entries) {
    rawSegments += entry.segments.length;
    rawWireLength += routeLength(entry);
    const merged = mergedSegments(entry.segments);
    segments += merged.length;
    bends += Math.max(0, merged.length - 1);
    wireLength += merged.reduce((sum, [from, to]) => sum + Math.abs(to.x - from.x) + Math.abs(to.y - from.y), 0);
    if (entry.segments.some(([from, to]) => from.y >= bottomThreshold || to.y >= bottomThreshold)) bottomRouting += 1;
  }
  let nodeOverlaps = 0;
  const nodes = [...built.symbols.map(symbolBox), ...built.rows.map(rowBox)];
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) if (overlaps(nodes[i], nodes[j])) nodeOverlaps += 1;
  }
  let crossings = 0;
  for (const entry of entries) {
    const ends = new Set(symbolsOnNet(built, entry.net).map((symbol) => symbol.key));
    const rowEnds = new Set(built.rows.filter((row) => row.net === entry.net).map((row) => row.key));
    for (const segment of entry.segments) {
      for (const symbol of built.symbols) {
        if (!ends.has(symbol.key) && crossesBox(segment, symbolBox(symbol))) crossings += 1;
      }
      for (const row of built.rows) {
        if (!rowEnds.has(row.key) && crossesBox(segment, rowBox(row))) crossings += 1;
      }
    }
  }
  const sameNet = sameNetOverlapStats(entries);
  return {
    routes: entries.length,
    rawSegments,
    segments,
    bends,
    rawWireLength,
    wireLength,
    bottomRouting,
    strictConflicts: strictNetConflicts(entries),
    nodeOverlaps,
    crossings,
    sameNet,
  };
}

// Generic contract for every routed scene: each route stays one connected
// piece reaching every pin, different nets never share a closed collinear
// interval, no segment enters a non-endpoint symbol or port row, and a same-net
// branch never covers positive length or draws the exact same span twice.
function assertRoutingInvariants(
  built,
  entries = scene.routes(built),
  label = built.name,
) {
  assertWiresAttached(built, entries, label);
  const metrics = routingMetrics(built, entries);
  assert.equal(metrics.strictConflicts, 0, `${label}: different nets share a closed collinear interval`);
  assert.equal(metrics.crossings, 0, `${label}: a route cuts through a non-endpoint symbol or port row`);
  assert.equal(metrics.sameNet.duplicates, 0, `${label}: a same-net span is drawn twice`);
  assert.equal(
    metrics.sameNet.length,
    0,
    `${label}: same-net branches share ${metrics.sameNet.length}px of drawn wire`,
  );
  return metrics;
}

// Multiple consumers on one net, with the consumers' array order and their
// pins spread over several rows. The route is a shared tree, not one path per
// consumer, so reversing or shuffling the consumer list must not leave a pin
// unreachable, change the shared geometry, or relax any strict check.
function fanoutGraph() {
  return graphOf('fanout', [['p', 'input'], ['q0', 'output'], ['q1', 'output'], ['q2', 'output'], ['q3', 'output'], ['q4', 'output']],
    ['p', 'bus', 'q0', 'q1', 'q2', 'q3', 'q4'],
    [
      assignBlock('src', ['p'], ['bus']),
      assignBlock('c0', ['bus'], ['q0']),
      assignBlock('c1', ['bus'], ['q1']),
      assignBlock('c2', ['bus'], ['q2']),
      assignBlock('c3', ['bus'], ['q3']),
      assignBlock('c4', ['bus'], ['q4']),
    ]);
}

const normalizedRoutes = (entries) => Object.fromEntries(entries
  .map((entry) => [entry.net, { ...plain(entry), segments: plain(entry.segments).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) }])
  .sort((a, b) => (a[0] < b[0] ? -1 : 1)));

test('routing: multi-consumer branches stay reachable and deterministic under reordered consumers', () => {
  const graph = fanoutGraph();
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), []);
  const entries = scene.routes(built);
  const bus = entries.find((entry) => entry.net === 'bus');
  assert.equal(bus.direction, 'flow');
  assert.equal(bus.weight, 'fanout');
  const busWire = built.wires.find((wire) => wire.net === 'bus');
  assert.equal(busWire.drivers.length, 1, 'one driver feeds the shared tree');
  assert.equal(busWire.consumers.length, 5, 'all five consumers are wired');
  assertWiresAttached(built, entries, 'fanout');
  assertNoCrossing(built, 'fanout');
  assertNetsSeparated(built, 'fanout');
  assertRouteRowGrid(built, entries, 'fanout');
  const baseline = routingMetrics(built, entries);
  assert.equal(baseline.strictConflicts, 0);
  assert.equal(baseline.crossings, 0);
  assert.equal(baseline.sameNet.duplicates, 0);
  assert.equal(baseline.sameNet.length, 0, 'the fan-out branches split at points instead of covering one span twice');
  assert.deepEqual(plain(scene.routes(scene.buildScene(fanoutGraph()))), plain(entries), 'the same graph twice keeps the same routes');

  // The backend array order is not the branch connection order.
  const reordered = fanoutGraph();
  reordered.blocks.reverse();
  reordered.nets.reverse();
  reordered.ports.reverse();
  const shuffled = scene.buildScene(reordered);
  assert.deepEqual(plain(shuffled.symbols), plain(built.symbols), 'reordered arrays keep the symbols');
  const shuffledRoutes = scene.routes(shuffled);
  assert.deepEqual(routesByNet(shuffled), routesByNet(built), 'reordered arrays keep every route');
  assertWiresAttached(shuffled, shuffledRoutes, 'fanout shuffled');
  assertNetsSeparated(shuffled, 'fanout shuffled');
  assertRouteRowGrid(shuffled, shuffledRoutes, 'fanout shuffled');

  // Reverse the actual terminal order routes() sees: symbols are fed to the
  // router in this order, so wire consumers arrive bottom-up. Reachability,
  // the strict checks and the measured geometry must all survive.
  const branchOrder = scene.buildScene(fanoutGraph());
  branchOrder.symbols.reverse();
  const branchRoutes = scene.routes(branchOrder);
  const baselineConsumers = plain(built.wires.find((wire) => wire.net === 'bus').consumers);
  const reversedConsumers = plain(branchOrder.wires.find((wire) => wire.net === 'bus').consumers);
  assert.deepEqual(reversedConsumers, [...baselineConsumers].reverse(), 'the branch terminal order really changed');
  assertWiresAttached(branchOrder, branchRoutes, 'fanout branch order');
  assertNoCrossing(branchOrder, 'fanout branch order');
  assertNetsSeparated(branchOrder, 'fanout branch order');
  assertRouteRowGrid(branchOrder, branchRoutes, 'fanout branch order');
  assert.deepEqual(normalizedRoutes(branchRoutes), normalizedRoutes(entries), 'the branch connection order does not change the shared geometry');
  assert.deepEqual(routingMetrics(branchOrder, branchRoutes), baseline, 'the branch connection order keeps the geometry metrics');

  // Another independent permutation of the input, built twice: same reachable
  // tree and byte-for-byte the same route segments both times.
  const rotate = (list) => list.length ? [...list.slice(2), ...list.slice(0, 2)] : list;
  const rotatedGraph = fanoutGraph();
  rotatedGraph.blocks = rotate(rotatedGraph.blocks);
  rotatedGraph.nets = rotate(rotatedGraph.nets);
  const rotated = scene.buildScene(rotatedGraph);
  const rotatedRoutes = scene.routes(rotated);
  assertWiresAttached(rotated, rotatedRoutes, 'fanout rotated');
  assertNetsSeparated(rotated, 'fanout rotated');
  assert.deepEqual(routesByNet(rotated), routesByNet(built), 'a rotation of the backend arrays keeps every route');
  assert.deepEqual(plain(scene.routes(scene.buildScene(rotatedGraph))), plain(rotatedRoutes), 'the rotated input is deterministic');
});

test('routing: real fpnew_top geometry metrics keep bottom routing and same-net coverage zero', () => {
  const built = scene.buildScene(fixture('fpnew_top'));
  const entries = scene.routes(built);
  const metrics = assertRoutingInvariants(built, entries, 'fpnew_top');
  assert.equal(metrics.routes, fixture('fpnew_top').nets.length, 'every net has a route');
  assert.ok(metrics.rawWireLength > 0 && metrics.rawWireLength === metrics.wireLength, 'merging collinear steps preserves wire length');
  assert.ok(metrics.segments <= metrics.rawSegments, 'merged segments never exceed the raw grid steps');
  assert.equal(metrics.bends, metrics.segments - metrics.routes, 'each route has one fewer bend than its visual segments');
  assert.equal(metrics.bottomRouting, 0, 'no net falls into the global bottom channel');
  assert.equal(metrics.nodeOverlaps, 0, 'no symbol or port row overlaps another');

  // Each route is shorter than the old whole-graph bottom detour construction;
  // the measured total is the real geometry, not only an invariant.
  const detour = entries.reduce((sum, entry) => sum + bottomDetourLength(built, entry), 0);
  assert.ok(metrics.wireLength < detour, `wire length ${metrics.wireLength} must beat the bottom detour ${detour}`);
  for (const entry of entries) {
    assert.ok(routeLength(entry) < bottomDetourLength(built, entry), `net ${entry.net} stays shorter than its bottom detour`);
  }

  // Same-net branches split at points rather than covering positive length or
  // drawing one span twice; the invariant helper already asserts both, and the
  // real fixture states them explicitly as well.
  assert.equal(metrics.sameNet.duplicates, 0, 'fpnew_top draws no same-net span twice');
  assert.equal(metrics.sameNet.length, 0, 'fpnew_top has no positive-length same-net coverage');
});

test('routing: every routed sample keeps connected paths and strict geometry clean', () => {
  const scenes = [
    ['signals', () => scene.buildScene(fixture('signals'), { targets: [fixture('sink')] })],
    ['top', () => scene.buildScene(fixture('top'), { targets: [fixture('leaf')] })],
    ['leaf', () => scene.buildScene(fixture('leaf'))],
    ['sink', () => scene.buildScene(fixture('sink'))],
    ['demo', () => scene.buildScene(demoGraph(), { targets: [demoChild()] })],
    ['ring', () => scene.buildScene(twoNodeRing())],
    ['fanout', () => scene.buildScene(fanoutGraph())],
  ];
  for (const [label, build] of scenes) {
    const built = build();
    assert.deepEqual(plain(built.problems), [], `${label}: scene build reports no problems`);
    assertRoutingInvariants(built, scene.routes(built), label);
  }
});

test('routing: overlap metrics distinguish positive coverage, duplicates and strict clashes', () => {
  const segment = (x0, y0, x1, y1) => [{ x: x0, y: y0 }, { x: x1, y: y1 }];
  const sameNet = (segments) => sameNetOverlapStats([{ net: 'n', segments }]);
  assert.deepEqual(sameNet([segment(0, 0, 16, 0), segment(8, 0, 24, 0)]), { pairs: 1, length: 8, duplicates: 0 });
  assert.deepEqual(sameNet([segment(0, 0, 16, 0), segment(0, 0, 16, 0)]), { pairs: 1, length: 16, duplicates: 1 }, 'two branches over one span are duplicates');
  assert.deepEqual(sameNet([segment(0, 0, 16, 0), segment(16, 0, 0, 0)]), { pairs: 1, length: 16, duplicates: 1 }, 'reversed endpoints still duplicate one span');
  assert.deepEqual(sameNet([segment(0, 0, 16, 0), segment(16, 0, 32, 0)]), { pairs: 0, length: 0, duplicates: 0 }, 'a shared endpoint is not positive-length coverage');
  assert.deepEqual(sameNet([segment(0, 0, 16, 0), segment(24, 0, 32, 0)]), { pairs: 0, length: 0, duplicates: 0 }, 'a gap is not coverage');
  assert.deepEqual(sameNet([segment(0, 0, 16, 0), segment(8, 0, 8, 16)]), { pairs: 0, length: 0, duplicates: 0 }, 'perpendicular segments do not cover one line');

  const entries = (segmentsA, segmentsB) => [
    { net: 'a', segments: segmentsA },
    { net: 'b', segments: segmentsB },
  ];
  assert.equal(strictNetConflicts(entries([segment(0, 0, 16, 0)], [segment(16, 0, 32, 0)])), 1, 'different nets touching on one line are a strict clash');
  assert.equal(strictNetConflicts(entries([segment(0, 0, 16, 0), segment(8, 0, 24, 0)], [])), 0, 'same-net sharing is not a strict clash');
  assert.equal(strictNetConflicts(entries([segment(0, 0, 16, 0)], [segment(8, 0, 8, 16)])), 0, 'perpendicular crossings are not collinear clashes');

  const crossed = routingMetrics({
    name: 'crossed',
    symbols: [{ key: 'block:x', x: 0, y: 0, width: 80, height: 80, pins: [], controls: [] }],
    rows: [],
  }, [{ net: 'n', segments: [segment(8, 8, 72, 8)] }]);
  assert.equal(crossed.crossings, 1, 'a route through a non-endpoint symbol counts as a crossing');
  const ownEnd = routingMetrics({
    name: 'own end',
    symbols: [{ key: 'block:x', x: 0, y: 0, width: 80, height: 80, pins: [{ name: 'p', net: 'n', dx: 0, dy: 40 }], controls: [] }],
    rows: [],
  }, [{ net: 'n', segments: [segment(0, 40, 72, 40)] }]);
  assert.equal(ownEnd.crossings, 0, 'a symbol of its own net is an endpoint, not a crossing');
});

// ---- the real fpnew_top graph ----------------------------------------------
//
// fixture('fpnew_top') is the live backend's /api/modules/fpnew_top graph for
// the fixed parameter set, trimmed to the fields the scene conversion reads
// (name, ports, instances, nets, blocks) so it carries no absolute source
// paths. Its 30 blocks, five unresolved instances, 22 ports and 42 nets make
// the crowded corridors where the router ran out of clean exits while the
// generic fixtures stayed green.

test('layout: real fpnew_top keeps the unified grid, no overlaps and deterministic geometry', () => {
  const graph = fixture('fpnew_top');
  assert.equal(graph.name, 'fpnew_top');
  assert.equal(graph.nets.length, 42);
  const built = scene.buildScene(graph);
  assert.equal(built.symbols.length, 35);
  assert.equal(built.rows.length, 22);
  assert.equal(built.wires.length, 42, 'every fpnew_top net reaches a drawn pin or port row');
  assertUnifiedGeometry(built, 'fpnew_top');
  assertNoLayoutOverlap(built, 'fpnew_top');
  assertPinRowGrid(built, 'fpnew_top');
  assertPortsOnSides(built);

  const again = scene.buildScene(fixture('fpnew_top'));
  assert.deepEqual(plain(again.symbols), plain(built.symbols), 'the same fpnew_top keeps its symbols');
  assert.deepEqual(plain(again.rows), plain(built.rows), 'the same fpnew_top keeps its rows');
  assert.deepEqual(plain(again.wires), plain(built.wires), 'the same fpnew_top keeps its wires');
});

test('routing: real fpnew_top routes every net with zero strict collinear conflicts', () => {
  const graph = fixture('fpnew_top');
  const built = scene.buildScene(graph);
  const entries = assertNetsSeparated(built, 'fpnew_top');
  assert.equal(entries.length, graph.nets.length, 'every net has exactly one route');
  const routed = new Set(entries.map((entry) => entry.net));
  for (const net of graph.nets) assert.ok(routed.has(net.name), `net ${net.name} has no route`);
  assertWiresAttached(built, entries, 'fpnew_top');
  assertRouteRowGrid(built, entries, 'fpnew_top');

  // No segment may pass through the interior of any symbol or port row, even
  // one of the net's own ends: its terminals sit on the box edge, never inside.
  for (const entry of entries) {
    for (const segment of entry.segments) {
      for (const symbol of built.symbols) {
        assert.ok(!crossesBox(segment, symbolBox(symbol)),
          `fpnew_top: net ${entry.net} cuts through symbol ${symbol.key} at ${JSON.stringify(segment)}`);
      }
      for (const row of built.rows) {
        assert.ok(!crossesBox(segment, rowBox(row)),
          `fpnew_top: net ${entry.net} cuts through port row ${row.key} at ${JSON.stringify(segment)}`);
      }
    }
  }

  // The router is deterministic: a second build of the same trimmed capture
  // produces byte-for-byte the same routes.
  const rerun = scene.routes(scene.buildScene(fixture('fpnew_top')));
  assert.deepEqual(plain(rerun), plain(entries), 'the same fpnew_top keeps its routes');
});

// ---- logic blocks ----------------------------------------------------------

test('logic blocks: expanded frames enclose their members and child blocks on the unified grid', () => {
  const graph = logicGraph();
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), [], 'the logic graph has no graph problems');
  const block = (id) => built.logicBlocks.find((candidate) => candidate.id === id);
  const alpha = block(7);
  const inner = block(10);
  const beta = block(8);
  const empty = block(11);
  assert.ok(alpha && inner && beta && empty, 'every logic block is present');
  assert.deepEqual(plain(alpha.children), [10]);
  assert.equal(alpha.parentId, null);
  assert.equal(inner.parentId, 7);
  assert.deepEqual(plain(alpha.symbolKeys), ['block:fa', 'block:fb']);
  assert.deepEqual(plain(inner.symbolKeys), ['block:fb']);
  assert.deepEqual(plain(beta.symbolKeys), ['block:fc', 'block:fd']);

  const contains = (frame, x, y, width, height) => frame.x <= x && frame.y <= y
    && frame.x + frame.width >= x + width && frame.y + frame.height >= y + height;
  for (const item of [alpha, inner, beta]) {
    assert.equal(item.collapsed, false);
    assert.equal(item.hidden, false);
    assert.equal(item.empty, false);
    assert.ok(onPhase(item.x) && onPhase(item.y), `${item.name} top-left is on 4+8n`);
    assert.equal(item.width % GRID, 0, `${item.name} width is a multiple of 8`);
    assert.equal(item.height % GRID, 0, `${item.name} height is a multiple of 8`);
    assert.equal(item.x, item.frame.x, `${item.name} expanded x is its frame x`);
    assert.equal(item.y, item.frame.y, `${item.name} expanded y is its frame y`);
    assert.equal(item.width, item.frame.width);
    assert.equal(item.height, item.frame.height);
    for (const key of item.symbolKeys) {
      const symbol = built.allSymbols.find((candidate) => candidate.key === key);
      assert.ok(symbol, `${item.name} member ${key} exists`);
      assert.ok(contains(item.frame, symbol.x, symbol.y, symbol.width, symbol.height), `${item.name} frame encloses ${key}`);
    }
    for (const childId of item.children) {
      const child = block(childId);
      assert.ok(contains(item.frame, child.x, child.y, child.width, child.height), `${item.name} frame encloses child ${child.name}`);
    }
  }
  assert.ok(alpha.frame.x <= inner.frame.x && alpha.frame.y <= inner.frame.y);
  assert.ok(alpha.frame.x + alpha.frame.width >= inner.frame.x + inner.frame.width);
  assert.ok(alpha.frame.y + alpha.frame.height >= inner.frame.y + inner.frame.height);

  assert.equal(empty.empty, true);
  assert.equal(empty.collapsed, false);
  assert.equal(empty.hidden, false);
  assert.ok(onPhase(empty.x) && onPhase(empty.y), 'the empty placeholder is on 4+8n');
  assert.equal(empty.width, 176);
  assert.equal(empty.height, 32);
  assert.deepEqual(plain(empty.frame), { x: empty.x, y: empty.y, width: 176, height: 32 });
});

test('logic block layout entries position collapsed cards and empty placeholders, snapping to 4+8n', () => {
  const built = scene.buildScene(logicGraph(), {
    logicBlocks: {
      '11': { collapsed: false, x: 300, y: 404 },
      '8': { collapsed: true, x: 141, y: 221 },
    },
  });
  const block = (id) => built.logicBlocks.find((candidate) => candidate.id === id);
  const empty = block(11);
  assert.equal(empty.empty, true);
  assert.equal(empty.x, 300);
  assert.equal(empty.y, 404);
  assert.equal(empty.width, 176);
  assert.equal(empty.height, 32);
  assert.deepEqual(plain(empty.frame), { x: 300, y: 404, width: 176, height: 32 });

  const beta = block(8);
  assert.equal(beta.collapsed, true);
  assert.equal(beta.hidden, false);
  // 141 -> 140 and 221 -> 220 on the unified grid.
  assert.equal(beta.x, 140);
  assert.equal(beta.y, 220);
  assert.ok(onPhase(beta.x) && onPhase(beta.y));
  assert.equal(beta.width, 176);
  assert.equal(beta.height % GRID, 0);
  assert.equal(beta.height, beta.cardHeight);
  assert.ok(beta.width % GRID === 0 && beta.height % GRID === 0);
  assert.deepEqual(plain(beta.inPins.map((pin) => pin.name)), ['in2']);
  assert.deepEqual(plain(beta.outPins.map((pin) => pin.name)), ['out2']);
  assert.equal(beta.inPins[0].direction, 'input');
  assert.equal(beta.outPins[0].direction, 'output');
  assert.equal(beta.inPins[0].dx, 0);
  assert.equal(beta.outPins[0].dx, 176);
  assert.deepEqual(plain(beta.inPins[0].point), { x: 140, y: 264 });
  assert.deepEqual(plain(beta.outPins[0].point), { x: 316, y: 264 });
});

test('a collapsed logic block hides its descendants and internal wires and exposes direction-aware boundary pins', () => {
  const built = scene.buildScene(logicGraph(), {
    logicBlocks: { '7': { collapsed: true, x: 100, y: 204 } },
  });
  const block = (id) => built.logicBlocks.find((candidate) => candidate.id === id);
  const alpha = block(7);
  const inner = block(10);
  const beta = block(8);
  assert.equal(alpha.collapsed, true);
  assert.equal(alpha.hidden, false);
  assert.equal(inner.hidden, true, 'a child of a collapsed block is hidden');
  assert.equal(beta.hidden, false, 'a sibling stays visible');
  assert.equal(beta.collapsed, false);
  assert.deepEqual(plain(alpha.inPins.map((pin) => pin.name)), ['in1']);
  assert.deepEqual(plain(alpha.outPins.map((pin) => pin.name)), ['out1']);
  assert.equal(alpha.inPins[0].direction, 'input');
  assert.equal(alpha.outPins[0].direction, 'output');
  assert.equal(alpha.inPins[0].dx, 0);
  assert.equal(alpha.outPins[0].dx, 176);
  assert.deepEqual(plain(alpha.inPins[0].point), { x: 100, y: 248 });
  assert.deepEqual(plain(alpha.outPins[0].point), { x: 276, y: 248 });

  const symbol = (key) => built.allSymbols.find((candidate) => candidate.key === key);
  assert.equal(symbol('block:fa').hidden, true);
  assert.equal(symbol('block:fb').hidden, true);
  assert.equal(built.symbols.some((item) => item.key === 'block:fa'), false, 'hidden members are not drawn');
  assert.equal(built.symbols.some((item) => item.key === 'block:fb'), false, 'hidden descendants are not drawn');
  assert.equal(built.symbols.some((item) => item.key === 'block:fc'), true, 'visible siblings stay drawn');

  const wire = (name) => built.wires.find((entry) => entry.net === name);
  assert.equal(wire('mid1'), undefined, 'the internal net has no visible endpoint');
  const in1 = wire('in1');
  assert.ok(in1, 'the crossing input net is still drawn');
  assert.equal(in1.drivers.length, 1);
  assert.equal(in1.consumers.length, 1, 'only the boundary pin consumes the input net');
  assert.deepEqual(plain(in1.consumers[0]), { x: 100, y: 248 });
  const out1 = wire('out1');
  assert.ok(out1, 'the crossing output net is still drawn');
  assert.equal(out1.drivers.length, 1, 'only the boundary pin drives the output net');
  assert.equal(out1.consumers.length, 1);
  assert.deepEqual(plain(out1.drivers[0]), { x: 276, y: 248 });
});

test('nested logic blocks keep independent collapse state across parent collapse and expand', () => {
  const built = scene.buildScene(logicGraph(), {
    logicBlocks: {
      '7': { collapsed: true, x: 100, y: 204 },
      '10': { collapsed: true, x: 300, y: 404 },
    },
  });
  const block = (id) => built.logicBlocks.find((candidate) => candidate.id === id);
  const symbol = (key) => built.allSymbols.find((candidate) => candidate.key === key);
  let alpha = block(7);
  const inner = block(10);
  assert.equal(alpha.collapsed, true);
  assert.equal(inner.collapsed, true);
  assert.equal(inner.hidden, true);

  // Expanding the parent reveals the child as a collapsed card, not expanded.
  alpha.collapsed = false;
  scene.syncScene(built);
  alpha = block(7);
  assert.equal(alpha.collapsed, false);
  assert.equal(inner.collapsed, true, 'the child keeps its own collapsed state');
  assert.equal(inner.hidden, false, 'the child card is visible again');
  assert.equal(inner.x, 300);
  assert.equal(inner.y, 404);
  assert.equal(symbol('block:fa').hidden, false);
  assert.equal(symbol('block:fb').hidden, true);
  assert.deepEqual(plain(inner.inPins.map((pin) => pin.name)), ['mid1']);
  assert.deepEqual(plain(inner.outPins.map((pin) => pin.name)), ['out1']);
  const mid1 = built.wires.find((entry) => entry.net === 'mid1');
  assert.ok(mid1, 'the net leaving the child is drawn');
  assert.equal(mid1.drivers.length, 1);
  assert.equal(mid1.consumers.length, 1);
  assert.deepEqual(plain(mid1.consumers[0]), { x: 300, y: 448 }, 'the net ends on the child card input pin');
  const out1 = built.wires.find((entry) => entry.net === 'out1');
  assert.ok(out1);
  assert.deepEqual(plain(out1.drivers[0]), { x: 476, y: 448 }, 'the child card output pin drives the net');

  // Collapsing the parent while expanding the child keeps the child collapsed
  // underneath (hidden but state preserved).
  alpha.collapsed = true;
  inner.collapsed = false;
  scene.syncScene(built);
  assert.equal(alpha.collapsed, true);
  assert.equal(inner.collapsed, false);
  assert.equal(inner.hidden, true);
  assert.equal(symbol('block:fa').hidden, true);
  assert.equal(symbol('block:fb').hidden, true);
  assert.deepEqual(plain(alpha.inPins.map((pin) => pin.name)), ['in1']);
  assert.deepEqual(plain(alpha.outPins.map((pin) => pin.name)), ['out1']);
  const alphaIn = built.wires.find((entry) => entry.net === 'in1');
  assert.ok(alphaIn, 'the input net crosses the collapsed parent');
  assert.deepEqual(plain(alpha.inPins[0].point), { x: alpha.x, y: alpha.y + 44 });
  assert.deepEqual(plain(alphaIn.consumers[0]), plain(alpha.inPins[0].point));
});

test('blockSubtree returns the recursive symbols and logic blocks of a subtree', () => {
  const built = scene.buildScene(logicGraph());
  const subtree = (id) => {
    const result = scene.blockSubtree(built, id);
    return { symbols: result.symbols.map((item) => item.key), blocks: result.blocks.map((item) => item.id) };
  };
  assert.deepEqual(plain(subtree(7)), { symbols: ['block:fa', 'block:fb'], blocks: [7, 10] });
  assert.deepEqual(plain(subtree(10)), { symbols: ['block:fb'], blocks: [10] });
  assert.deepEqual(plain(subtree(8)), { symbols: ['block:fc', 'block:fd'], blocks: [8] });
  assert.deepEqual(plain(subtree(11)), { symbols: [], blocks: [11] });
  assert.deepEqual(plain(subtree(999)), { symbols: [], blocks: [] });
});

test('resolveOverlaps shifts an overlapping sibling down on a tie, by only y and on the 8 px grid, and never compresses', () => {
  const graph = twoBlockGraph();
  const fixed = { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 100 } };
  const built = scene.buildScene(graph, { fixed, logicBlocks: {} });
  const block = (id) => built.logicBlocks.find((candidate) => candidate.id === id);
  const a = block(1);
  const b = block(2);
  const symbolB = built.allSymbols.find((candidate) => candidate.key === 'block:b');
  assert.equal(a.frame.y, b.frame.y, 'the two frames start at the same y');
  assert.equal(a.frame.height, b.frame.height);
  const initialBx = b.x;
  const initialBy = b.y;
  const updates = scene.resolveOverlaps(built, { blocks: [1] });
  assert.equal(a.collapsed, false);
  assert.equal(b.x, initialBx, 'the moved sibling keeps its x');
  assert.equal(b.frame.x, initialBx);
  assert.equal(b.frame.y, 196, 'up and down tie at 128 px; the lower position wins');
  assert.equal(b.y, b.frame.y, 'an expanded block y follows its frame');
  assert.equal(b.frame.y - (a.frame.y + a.frame.height), 16, 'the frames keep the standard 16 px gap');
  assert.equal(b.y - initialBy, 128);
  assert.ok(onPhase(b.x) && onPhase(b.y));
  assert.equal(symbolB.x, 100);
  assert.equal(symbolB.y, 228, 'the member of the moved block also moved by 128 px');
  assert.deepEqual(plain(updates.nodes), { 'block:b': { x: 100, y: 228 } });
  assert.deepEqual(plain(updates.logicBlocks), {});

  // A sibling with a larger gap is not moved closer (no compression).
  const spaced = scene.buildScene(graph, {
    fixed: { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 404 } },
    logicBlocks: {},
  });
  const spacedB = spaced.logicBlocks.find((candidate) => candidate.id === 2);
  const spacedSymbol = spaced.allSymbols.find((candidate) => candidate.key === 'block:b');
  const spacedY = spacedB.y;
  const spacedSymbolY = spacedSymbol.y;
  const untouched = scene.resolveOverlaps(spaced, { blocks: [1] });
  assert.deepEqual(plain(untouched), { nodes: {}, logicBlocks: {} });
  assert.equal(spacedB.y, spacedY, 'the non-overlapping sibling stays put');
  assert.equal(spacedSymbol.y, spacedSymbolY, 'the non-overlapping sibling member stays put');
  const unknown = scene.resolveOverlaps(spaced, { blocks: [999] });
  assert.deepEqual(plain(unknown), { nodes: {}, logicBlocks: {} }, 'an unknown block id changes nothing');
});

test('resolveOverlaps treats top-level port rows and unowned symbols as siblings', () => {
  const rowGraph = makeGraph({
    name: 'row-sibling',
    ports: [{ name: 'in', direction: 'input', bit_width: 1, source: null }],
    nets: [net('in')],
    blocks: [assign('a', ['in'], [])],
    logic_blocks: [{ id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }] }],
  });
  const fixed = { 'block:a': { x: 100, y: 100 }, 'port:in': { x: 100, y: 100 } };
  const rowScene = scene.buildScene(rowGraph, { fixed, logicBlocks: {} });
  const row = rowScene.rows.find((candidate) => candidate.key === 'port:in');
  const rowBlock = rowScene.logicBlocks.find((candidate) => candidate.id === 1);
  assert.equal(row.y, 100);
  assert.equal(rowBlock.frame.y + rowBlock.frame.height, 180);
  const rowUpdates = scene.resolveOverlaps(rowScene, { blocks: [1] });
  assert.equal(row.x, 100, 'a row moves only in y');
  assert.equal(row.y, 28, 'the row moves up because that is the smaller grid shift');
  assert.equal(rowBlock.frame.y - (row.y + row.height), 16);
  assert.deepEqual(plain(rowUpdates.nodes), { 'port:in': { x: 100, y: 28 } });
  assert.deepEqual(plain(rowUpdates.logicBlocks), {});

  const freeGraph = makeGraph({
    name: 'free-sibling',
    blocks: [assign('a'), assign('free')],
    logic_blocks: [{ id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }] }],
  });
  const freeScene = scene.buildScene(freeGraph, {
    fixed: { 'block:a': { x: 100, y: 100 }, 'block:free': { x: 100, y: 100 } },
    logicBlocks: {},
  });
  const free = freeScene.symbols.find((candidate) => candidate.key === 'block:free');
  const freeBlock = freeScene.logicBlocks.find((candidate) => candidate.id === 1);
  assert.equal(free.y, 100);
  const freeUpdates = scene.resolveOverlaps(freeScene, { blocks: [1] });
  assert.equal(free.x, 100);
  assert.equal(free.y, 196, 'the unowned symbol moves down by the smaller grid shift');
  assert.equal(free.y - (freeBlock.frame.y + freeBlock.frame.height), 16);
  assert.deepEqual(plain(freeUpdates.nodes), { 'block:free': { x: 100, y: 196 } });
  assert.deepEqual(plain(freeUpdates.logicBlocks), {});
});

test('resolveOverlaps moves a sibling block with its subtree and recurses to ancestors whose frame grows', () => {
  const graph = recursiveOverlapGraph();
  const fixed = {
    'block:fc': { x: 100, y: 100 },
    'block:fd': { x: 100, y: 116 },
    'block:fs': { x: 100, y: 236 },
  };
  const built = scene.buildScene(graph, { fixed, logicBlocks: {} });
  const block = (id) => built.logicBlocks.find((candidate) => candidate.id === id);
  const symbol = (key) => built.allSymbols.find((candidate) => candidate.key === key);
  const P = block(10);
  const C = block(11);
  const S = block(12);
  const fd = symbol('block:fd');
  const fs = symbol('block:fs');
  const before = {
    pHeight: P.frame.height,
    sY: S.frame.y,
    fsY: fs.y,
    cY: C.frame.y,
    cHeight: C.frame.height,
  };
  assert.equal(P.frame.y + P.frame.height, 196);
  assert.equal(S.frame.y, 204);
  assert.ok(P.frame.y + P.frame.height < S.frame.y, 'P and S do not overlap before the child adjustment');

  // Starting from C: its direct sibling fd moves, growing P, which then
  // pushes its root sibling S (and fs with it) down.
  const updates = scene.resolveOverlaps(built, { blocks: [11] });
  assert.equal(fd.x, 100);
  assert.equal(fd.y, 196, 'fd moves down minimally inside P');
  assert.equal(fs.x, 100);
  assert.equal(fs.y, 324, 'fs moves with its block S');
  assert.equal(S.frame.y, 292);
  assert.equal(S.frame.y - before.sY, fs.y - before.fsY, 'the whole S subtree translates by one displacement');
  assert.ok(S.frame.y > before.sY);
  assert.ok(P.frame.height > before.pHeight, 'P frame grew after fd moved');
  assert.equal(P.frame.height, 240);
  assert.equal(P.frame.y + P.frame.height, 276);
  assert.equal(S.frame.y - (P.frame.y + P.frame.height), 16, 'P and S keep the standard 16 px gap');
  assert.equal(C.frame.y, before.cY);
  assert.equal(C.frame.height, before.cHeight);
  assert.deepEqual(plain(updates.nodes), { 'block:fd': { x: 100, y: 196 }, 'block:fs': { x: 100, y: 324 } });
  assert.deepEqual(plain(updates.logicBlocks), {});
});

test('buildLayout only resolves overlaps when explicit blocks are requested and returns the updates', () => {
  const graph = twoBlockGraph();
  const fixed = { 'block:a': { x: 100, y: 100 }, 'block:b': { x: 100, y: 100 } };
  const automatic = scene.buildLayout(graph, { fixed, logicBlocks: {} });
  assert.deepEqual(plain(automatic.updates), { nodes: {}, logicBlocks: {} });
  const plainA = automatic.scene.logicBlocks.find((candidate) => candidate.id === 1);
  const plainB = automatic.scene.logicBlocks.find((candidate) => candidate.id === 2);
  assert.equal(plainB.frame.y, plainA.frame.y, 'without options.blocks the overlap is left alone');
  assert.ok(Array.isArray(automatic.routes));

  const adjusted = scene.buildLayout(graph, { fixed, logicBlocks: {}, blocks: [1] });
  assert.deepEqual(plain(adjusted.updates), { nodes: { 'block:b': { x: 100, y: 228 } }, logicBlocks: {} });
  const adjustedA = adjusted.scene.logicBlocks.find((candidate) => candidate.id === 1);
  const adjustedB = adjusted.scene.logicBlocks.find((candidate) => candidate.id === 2);
  assert.equal(adjustedB.frame.y - (adjustedA.frame.y + adjustedA.frame.height), 16);
  assert.ok(Array.isArray(adjusted.routes));

  // A collapsed card that is pushed by an explicit block is written back as a
  // logicBlocks entry, along with the hidden member that moved with it.
  const collapsed = scene.buildLayout(graph, {
    fixed,
    logicBlocks: { '2': { collapsed: true, x: 100, y: 100 } },
    blocks: [1],
  });
  assert.deepEqual(plain(collapsed.updates), {
    nodes: { 'block:b': { x: 100, y: 196 } },
    logicBlocks: { '2': { collapsed: true, x: 100, y: 196 } },
  });
  const collapsedB = collapsed.scene.logicBlocks.find((candidate) => candidate.id === 2);
  assert.equal(collapsedB.collapsed, true);
  assert.equal(collapsedB.y, 196);
  assert.equal(collapsedB.x, 100);
  assert.equal(collapsedB.height, 72);
});
