'use strict';

// The routed layout contract: buildScene/routes stay the base conversion, and
// buildLayout may only move automatic symbol/row y coordinates when the real
// routes measured on the resulting scene score strictly better than the base
// scene's routes. Everything else is asserted from the geometry alone:
// fixed points stay put, automatic nodes stay on the 4+8n grid, columns and
// side x values keep their original x, boxes stay 16 px apart in a column, and
// the routed result keeps the same wire invariants as the base router.

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, loadScene } = require('./helpers');
const scene = loadScene();

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const byKey = (built, key) => built.symbols.find((symbol) => symbol.key === key);

const GRID = 8;
const PHASE = 4;
const ROW_HEIGHT = 24;
const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;

const symbolBox = (symbol) => ({ x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height });
const rowBox = (row) => ({ x: row.x, y: row.y, width: row.width2, height: row.height });
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const symbolsOnNet = (built, net) => built.symbols.filter((symbol) => [...symbol.pins, ...symbol.controls].some((pin) => pin.net === net));
const globalFloor = (built) => Math.max(
  0,
  ...built.symbols.map((symbol) => symbol.y + symbol.height),
  ...built.rows.map((row) => row.y + row.height),
);

// ---- the synthetic graphs ---------------------------------------------------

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

// A small DAG whose base layout has one obvious route-feedback improvement.
// With port p fixed 48 px below where the base layout would place it, block a
// sits high enough that the q port wire has to detour over a's box, while p's
// wire bends around a's pin row. Moving a's automatic y down 32 px (three pin
// rows, matching fixed port p's pin row) straightens both wires and reduces
// the measured wire length and bends.
function feedbackGraph() {
  return graphOf('feedback',
    [['p', 'input'], ['q', 'input'], ['o0', 'output'], ['o1', 'output']],
    ['p', 'q', 'n0', 'n1', 'o0', 'o1'],
    [
      assignBlock('a', ['p'], ['n0', 'n1']),
      assignBlock('b', ['q', 'n0'], ['o0']),
      assignBlock('c', ['n1'], ['o1']),
    ]);
}

// Derive the fixed points from the base layout's own column/side x values so
// the test does not pin the placement constants it is checking. The y offsets
// are on the 4+8n phase grid.
const baseInput = (graph) => {
  const probe = scene.buildScene(graph);
  return {
    portP: byKey(probe, 'port:p'),
    portRow: probe.rows.find((row) => row.key === 'port:p'),
    blockB: probe.symbols.find((symbol) => symbol.key === 'block:b'),
  };
};
const feedbackFixed = () => {
  const probe = baseInput(feedbackGraph());
  return { 'port:p': { x: probe.portRow.x, y: probe.portRow.y + 48 } };
};

// ---- geometry checks --------------------------------------------------------

function assertUnifiedGeometry(built, label = built.name) {
  for (const symbol of built.symbols) {
    assert.ok(onPhase(symbol.x), `${label}: ${symbol.key} x ${symbol.x} is not 4+8n`);
    assert.ok(onPhase(symbol.y), `${label}: ${symbol.key} y ${symbol.y} is not 4+8n`);
    assert.equal(symbol.width % GRID, 0, `${label}: ${symbol.key} width ${symbol.width} is not a multiple of ${GRID}`);
    assert.equal(symbol.height % GRID, 0, `${label}: ${symbol.key} height ${symbol.height} is not a multiple of ${GRID}`);
    const pins = [...symbol.inPins, ...symbol.controls, ...symbol.outPins];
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
  assert.ok(inputs.every((row) => row.x + row.width2 <= minSymbolX), 'input ports stay left of the symbols');
  assert.ok(outputs.every((row) => row.x >= maxSymbolRight), 'output ports stay right of the symbols');
}

// Every box in one column (same x, horizontally overlapping) keeps at least the
// 16 px gap apart, whether or not either end is fixed.
function assertColumnGap(built, label) {
  const boxes = [
    ...built.symbols.map((symbol) => ({ key: symbol.key, ...symbolBox(symbol) })),
    ...built.rows.map((row) => ({ key: row.key, ...rowBox(row) })),
  ];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.x !== b.x || !(a.x < b.x + b.width && b.x < a.x + a.width)) continue;
      const gap = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
      assert.ok(gap >= 16, `${label}: ${a.key} and ${b.key} in column x=${a.x} are only ${gap}px apart`);
    }
  }
}

function assertLayoutKeepsBase(built, base, fixed, label) {
  assert.equal(built.symbols.length, base.symbols.length, `${label}: same symbol count`);
  assert.equal(built.rows.length, base.rows.length, `${label}: same row count`);
  for (const symbol of built.symbols) {
    const original = byKey(base, symbol.key);
    assert.ok(original, `${label}: ${symbol.key} exists in the base scene`);
    assert.equal(symbol.x, original.x, `${label}: ${symbol.key} keeps its column x`);
    assert.equal(symbol.width, original.width, `${label}: ${symbol.key} keeps its width`);
    assert.equal(symbol.height, original.height, `${label}: ${symbol.key} keeps its height`);
    assert.equal(symbol.layer, original.layer, `${label}: ${symbol.key} keeps its layer`);
    assert.deepEqual(
      plain([...symbol.inPins, ...symbol.controls, ...symbol.outPins].map((pin) => [pin.name, pin.dx, pin.dy, pin.net, pin.direction])),
      plain([...original.inPins, ...original.controls, ...original.outPins].map((pin) => [pin.name, pin.dx, pin.dy, pin.net, pin.direction])),
      `${label}: ${symbol.key} keeps its pins in place relative to the box`,
    );
    if (fixed[symbol.key]) {
      assert.deepEqual(plain({ x: symbol.x, y: symbol.y }), plain({ x: fixed[symbol.key].x, y: fixed[symbol.key].y }),
        `${label}: fixed symbol ${symbol.key} keeps its stored point`);
    }
    assert.ok(onPhase(symbol.y), `${label}: ${symbol.key} y ${symbol.y} is not 4+8n`);
  }
  for (const row of built.rows) {
    const original = base.rows.find((candidate) => candidate.key === row.key);
    assert.ok(original, `${label}: ${row.key} exists in the base scene`);
    assert.equal(row.x, original.x, `${label}: ${row.key} keeps its side x`);
    assert.equal(row.direction, original.direction, `${label}: ${row.key} keeps its side`);
    assert.equal(row.width2, original.width2, `${label}: ${row.key} keeps its width`);
    assert.equal(row.height, original.height, `${label}: ${row.key} keeps its height`);
    assert.equal(row.net, original.net, `${label}: ${row.key} keeps its net`);
    if (fixed[row.key]) {
      assert.deepEqual(plain({ x: row.x, y: row.y }), plain({ x: fixed[row.key].x, y: fixed[row.key].y }),
        `${label}: fixed port row ${row.key} keeps its stored point`);
    }
    assert.ok(onPhase(row.y), `${label}: ${row.key} y ${row.y} is not 4+8n`);
  }
  assertUnifiedGeometry(built, label);
  assertNoLayoutOverlap(built, label);
  assertColumnGap(built, label);
  assertPortsOnSides(built);
}

// ---- routing measurements ---------------------------------------------------
//
// The same black-box geometry measurements the scene suite uses: after merging
// collinear grid steps, a route's visual segments and bends, Manhattan wire
// length, bottom-channel use, strict different-net conflicts, box crossings,
// node overlaps and same-net branch coverage.

const routeLength = (entry) => entry.segments.reduce((sum, [from, to]) => sum + Math.abs(to.x - from.x) + Math.abs(to.y - from.y), 0);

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

function crossesBox([from, to], box) {
  if (from.y === to.y) {
    return from.y > box.y && from.y < box.y + box.height && Math.min(from.x, to.x) < box.x + box.width && Math.max(from.x, to.x) > box.x;
  }
  return from.x > box.x && from.x < box.x + box.width && Math.min(from.y, to.y) < box.y + box.height && Math.max(from.y, to.y) > box.y;
}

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

function onSegment(point, [from, to]) {
  if (point.x < Math.min(from.x, to.x) || point.x > Math.max(from.x, to.x)) return false;
  if (point.y < Math.min(from.y, to.y) || point.y > Math.max(from.y, to.y)) return false;
  return (from.y === to.y && point.y === from.y) || (from.x === to.x && point.x === from.x);
}

function touching([a, b], [c, d]) {
  return Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) <= Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x))
    && Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) <= Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
}

function assertWiresAttached(built, entries, label) {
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
    assert.ok(wire, `${label}: net ${entry.net} has a wire`);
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

function routingMetrics(built, entries) {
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

// The observable routing contract: every wire reaches its pins, different nets
// never share a closed collinear interval, no segment cuts a non-endpoint box,
// no same-net span is drawn twice or covered for positive length, and the
// route stays on the row grid.
function assertRoutingInvariants(built, entries, label) {
  assertWiresAttached(built, entries, label);
  const metrics = routingMetrics(built, entries);
  assert.equal(metrics.strictConflicts, 0, `${label}: different nets share a closed collinear interval`);
  assert.equal(metrics.crossings, 0, `${label}: a route cuts through a non-endpoint symbol or port row`);
  assert.equal(metrics.sameNet.duplicates, 0, `${label}: a same-net span is drawn twice`);
  assert.equal(metrics.sameNet.length, 0, `${label}: same-net branches share ${metrics.sameNet.length}px of drawn wire`);
  assertRouteRowGrid(built, entries, label);
  return metrics;
}

// ---- tests -----------------------------------------------------------------

test('buildLayout is exported and the base buildScene/routes API stays intact', () => {
  assert.equal(typeof scene.buildLayout, 'function', 'buildLayout is a callable export');
  const graph = fixture('top');
  const targets = [fixture('leaf')];
  const base = scene.buildScene(graph, { targets });
  assert.ok(Array.isArray(base.symbols) && base.symbols.length > 0, 'buildScene still returns symbols');
  assert.ok(Array.isArray(base.rows) && base.rows.length > 0, 'buildScene still returns rows');
  const baseRoutes = scene.routes(base);
  assert.ok(Array.isArray(baseRoutes) && baseRoutes.length > 0, 'routes still returns routes');
  const baseline = plain({ symbols: base.symbols, rows: base.rows, wires: base.wires, width: base.width, height: base.height });

  const layout = scene.buildLayout(graph, { targets });
  assert.ok(layout && typeof layout === 'object', 'buildLayout returns a result object');
  assert.ok(layout.scene && Array.isArray(layout.scene.symbols), 'buildLayout returns a scene');
  assert.ok(Array.isArray(layout.routes), 'buildLayout returns routes');

  const after = scene.buildScene(graph, { targets });
  assert.deepEqual(
    plain({ symbols: after.symbols, rows: after.rows, wires: after.wires, width: after.width, height: after.height }),
    baseline,
    'buildScene keeps its result after buildLayout is called',
  );
  assert.deepEqual(plain(scene.routes(after)), plain(baseRoutes), 'routes keeps its result after buildLayout is called');
  assert.deepEqual(plain(scene.routes(layout.scene)), plain(layout.routes), 'buildLayout routes are the routes of its scene');
});

test('buildLayout keeps the base scene when every node is fixed', () => {
  const graph = feedbackGraph();
  const probe = scene.buildScene(graph);
  const fixed = Object.fromEntries([...probe.symbols, ...probe.rows].map((node) => [node.key, { x: node.x, y: node.y }]));
  const base = scene.buildScene(graph, { fixed });
  const baseRoutes = scene.routes(base);
  const baseline = plain({ symbols: base.symbols, rows: base.rows, wires: base.wires, width: base.width, height: base.height });
  const layout = scene.buildLayout(graph, { fixed });
  assert.deepEqual(plain(layout.scene.symbols), baseline.symbols, 'no automatic symbol moves when every point is fixed');
  assert.deepEqual(plain(layout.scene.rows), baseline.rows, 'no automatic row moves when every point is fixed');
  assert.deepEqual(plain(layout.scene.wires), baseline.wires, 'the wires keep the base geometry');
  assert.deepEqual(plain(layout.routes), plain(baseRoutes), 'the base routes are kept when nothing can move');
});

test('buildLayout moves an automatic node only when the real routed geometry improves', () => {
  const graph = feedbackGraph();
  const fixed = feedbackFixed();
  const base = scene.buildScene(graph, { fixed });
  const baseEntries = scene.routes(base);
  const baseMetrics = routingMetrics(base, baseEntries);
  assert.ok(baseMetrics.wireLength > 0);
  assert.equal(baseMetrics.strictConflicts, 0);
  assert.equal(baseMetrics.crossings, 0);

  const layout = scene.buildLayout(graph, { fixed });
  const moved = [...layout.scene.symbols, ...layout.scene.rows]
    .filter((node) => {
      const original = [...base.symbols, ...base.rows].find((candidate) => candidate.key === node.key);
      return original && original.y !== node.y;
    });
  assert.ok(moved.length > 0, 'the synthetic graph has an improving automatic y move (the base-only stub does not)');
  assert.ok(moved.every((node) => !fixed[node.key]), 'fixed points never move');

  const metrics = assertRoutingInvariants(layout.scene, layout.routes, 'feedback');
  assert.equal(metrics.nodeOverlaps, 0, 'the improved layout has no node overlap');
  assert.equal(metrics.bottomRouting, 0, 'the improved layout stays out of the global bottom channel');
  assert.ok(
    metrics.wireLength < baseMetrics.wireLength,
    `the accepted layout must strictly improve the measured wire length (${metrics.wireLength} < ${baseMetrics.wireLength})`,
  );
  assertLayoutKeepsBase(layout.scene, base, fixed, 'feedback');
  assert.deepEqual(plain(scene.routes(layout.scene)), plain(layout.routes), 'the returned routes are the scene routes');
});

test('buildLayout keeps fixed points, columns, sides, grid and spacing around a fixed obstacle', () => {
  const graph = feedbackGraph();
  const probe = baseInput(graph);
  const portFixed = { 'port:p': { x: probe.portRow.x, y: probe.portRow.y + 48 } };
  // Pin b where the fixed port leaves it in the base layout: it then sits in
  // the same column as automatic c and forces c to clear it by the 16 px gap.
  const withPort = scene.buildScene(graph, { fixed: portFixed });
  const baseB = byKey(withPort, 'block:b');
  const fixed = { ...portFixed, 'block:b': { x: baseB.x, y: baseB.y } };
  const base = scene.buildScene(graph, { fixed });
  const fixedB = byKey(base, 'block:b');
  const baseC = byKey(base, 'block:c');
  assert.equal(fixedB.x, baseC.x, 'blocks b and c share a column');
  assert.ok(baseC.y >= fixedB.y + fixedB.height + 16, 'the fixed block b forces automatic c below it');

  const layout = scene.buildLayout(graph, { fixed });
  assertLayoutKeepsBase(layout.scene, base, fixed, 'fixed obstacle');
  for (const [key, point] of Object.entries(fixed)) {
    const node = [...layout.scene.symbols, ...layout.scene.rows].find((candidate) => candidate.key === key);
    assert.ok(node, `${key} is still drawn`);
    assert.equal(node.x, point.x, `fixed ${key} x`);
    assert.equal(node.y, point.y, `fixed ${key} y`);
  }
  const b = byKey(layout.scene, 'block:b');
  const c = byKey(layout.scene, 'block:c');
  assert.equal(c.x, b.x, 'automatic c stays in its column');
  assert.ok(c.y >= b.y + b.height + 16, 'automatic c still clears the fixed block b by the 16px column gap');
  assert.ok(!overlaps(symbolBox(b), symbolBox(c)), 'the fixed obstacle and its automatic neighbour do not overlap');
  assertRoutingInvariants(layout.scene, layout.routes, 'fixed obstacle');
});

test('buildLayout on real fpnew_top keeps route invariants and the baseline score', () => {
  const graph = fixture('fpnew_top');
  assert.equal(graph.name, 'fpnew_top');
  const base = scene.buildScene(graph);
  const baseEntries = scene.routes(base);
  const baseMetrics = routingMetrics(base, baseEntries);
  const layout = scene.buildLayout(graph);
  assert.ok(layout && layout.scene && Array.isArray(layout.routes));

  const metrics = assertRoutingInvariants(layout.scene, layout.routes, 'fpnew_top buildLayout');
  assert.equal(metrics.routes, graph.nets.length, 'every fpnew_top net has one route');
  assert.equal(metrics.strictConflicts, 0);
  assert.equal(metrics.crossings, 0);
  assert.equal(metrics.nodeOverlaps, 0, 'no symbol or port row overlaps another');
  assert.equal(metrics.sameNet.duplicates, 0);
  assert.equal(metrics.sameNet.length, 0);
  assert.equal(metrics.bottomRouting, 0, 'no route falls into the bottom channel');
  assert.ok(
    metrics.wireLength <= baseMetrics.wireLength,
    `buildLayout must not worsen the real routed wire length (${metrics.wireLength} <= ${baseMetrics.wireLength})`,
  );
  assertLayoutKeepsBase(layout.scene, base, {}, 'fpnew_top buildLayout');

  const again = scene.buildLayout(fixture('fpnew_top'));
  assert.deepEqual(plain(again.scene.symbols), plain(layout.scene.symbols), 'a second buildLayout keeps the symbols');
  assert.deepEqual(plain(again.scene.rows), plain(layout.scene.rows), 'a second buildLayout keeps the rows');
  assert.deepEqual(plain(again.scene.wires), plain(layout.scene.wires), 'a second buildLayout keeps the wires');
  assert.deepEqual(normalizedRoutes(again.routes), normalizedRoutes(layout.routes), 'a second buildLayout keeps the routes');
});

function normalizedRoutes(entries) {
  return Object.fromEntries(entries
    .map((entry) => [entry.net, {
      ...plain(entry),
      segments: plain(entry.segments).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
    }])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

function assertSameLayout(actual, expected, label) {
  assert.deepEqual(plain(actual.scene.symbols), plain(expected.scene.symbols), `${label}: symbols stay the same`);
  assert.deepEqual(plain(actual.scene.rows), plain(expected.scene.rows), `${label}: rows stay the same`);
  assert.deepEqual(plain(actual.scene.wires), plain(expected.scene.wires), `${label}: wires stay in the same order`);
  assert.deepEqual(normalizedRoutes(actual.routes), normalizedRoutes(expected.routes), `${label}: routes stay the same`);
}

test('buildLayout on fpnew_top ignores backend array order', () => {
  const expected = scene.buildLayout(fixture('fpnew_top'));

  const semantic = fixture('fpnew_top');
  for (const key of ['instances', 'blocks', 'ports']) semantic[key].reverse();
  assertSameLayout(scene.buildLayout(semantic), expected, 'instances, blocks and ports reversed');

  const all = fixture('fpnew_top');
  for (const key of ['instances', 'blocks', 'ports', 'nets']) all[key].reverse();
  assertSameLayout(scene.buildLayout(all), expected, 'instances, blocks, ports and nets reversed');
});
