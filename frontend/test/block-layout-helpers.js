'use strict';

// Geometry and routing checks for the block-aware automatic layout tests.
// Everything here is asserted from the public scene API (buildScene,
// buildLayout, routes): no private state and no assumptions about the
// placement algorithm, only the invariants in
// docs/BLOCK_AWARE_LAYOUT_DESIGN.md section 2.

const assert = require('node:assert/strict');

const GRID = 8;
const PHASE = 4;
const ROW_WIDTH = 128;
const ROW_HEIGHT = 24;
const SYMBOL_GAP = 16;
const FRAME_PAD = 8;
const FRAME_TITLE = 24;
const FRAME_TOP = FRAME_PAD + FRAME_TITLE;

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;

const symbolBox = (symbol) => ({ x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height });
const rowBox = (row) => ({ x: row.x, y: row.y, width: row.width2, height: row.height });
const blockFrame = (block) => ({ x: block.frame.x, y: block.frame.y, width: block.frame.width, height: block.frame.height });
// The box a block occupies on screen: its expanded frame, its collapsed card
// or its empty placeholder.
const blockBox = (block) => (block.collapsed || block.empty
  ? { x: block.x, y: block.y, width: block.width, height: block.height }
  : blockFrame(block));
const blockLabel = (block) => `logicBlock:${block.id} (${block.name})`;

const intersects = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width
  && a.y < b.y + b.height && b.y < a.y + a.height;
const contains = (outer, inner) => outer.x <= inner.x && outer.y <= inner.y
  && outer.x + outer.width >= inner.x + inner.width
  && outer.y + outer.height >= inner.y + inner.height;

function ancestorIds(block, byId) {
  const result = [];
  let parentId = block.parentId;
  while (parentId !== null && parentId !== undefined) {
    result.push(parentId);
    const parent = byId.get(String(parentId));
    if (!parent) break;
    parentId = parent.parentId;
  }
  return result;
}

function related(a, b, byId) {
  if (a === b) return true;
  return ancestorIds(a, byId).includes(b.id) || ancestorIds(b, byId).includes(a.id);
}

// Unified geometry grid: every drawn box starts at 4+8n, every size is a
// multiple of 8, pins and port centers land on absolute multiples of 8, and
// every point follows its current box.
function assertUnifiedGeometry(scene, label = scene.name) {
  for (const symbol of scene.symbols) {
    assert.ok(onPhase(symbol.x), `${label}: ${symbol.key} x ${symbol.x} is not 4+8n`);
    assert.ok(onPhase(symbol.y), `${label}: ${symbol.key} y ${symbol.y} is not 4+8n`);
    assert.equal(symbol.width % GRID, 0, `${label}: ${symbol.key} width ${symbol.width} is not a multiple of ${GRID}`);
    assert.equal(symbol.height % GRID, 0, `${label}: ${symbol.key} height ${symbol.height} is not a multiple of ${GRID}`);
    const pins = [...symbol.inPins, ...symbol.controls, ...symbol.outPins];
    if (pins.length) {
      const firstPinDy = Math.min(...pins.map((pin) => pin.dy));
      assert.ok(firstPinDy - 2.5 > 31, `${label}: ${symbol.key} first pin dy ${firstPinDy} overlaps the title area`);
    }
    for (const pin of pins) {
      const pinY = symbol.y + pin.dy;
      assert.ok(Number.isInteger(pinY) && pinY % GRID === 0, `${label}: ${symbol.key}.${pin.name} absolute y ${pinY} is not a multiple of ${GRID}`);
      assert.deepEqual(plain(pin.point), { x: symbol.x + pin.dx, y: pinY }, `${label}: ${symbol.key}.${pin.name} point follows its box`);
    }
  }
  for (const row of scene.rows) {
    assert.ok(onPhase(row.x), `${label}: ${row.key} x ${row.x} is not 4+8n`);
    assert.ok(onPhase(row.y), `${label}: ${row.key} y ${row.y} is not 4+8n`);
    assert.equal(row.height, ROW_HEIGHT, `${label}: ${row.key} height must be ${ROW_HEIGHT}`);
    assert.equal(row.width2 % GRID, 0, `${label}: ${row.key} width ${row.width2} is not a multiple of ${GRID}`);
    const centerY = row.y + row.height / 2;
    assert.equal(centerY % GRID, 0, `${label}: ${row.key} port center y ${centerY} is not a multiple of ${GRID}`);
    assert.deepEqual(plain(row.point), { x: row.direction === 'input' ? row.x + row.width2 : row.x, y: centerY }, `${label}: ${row.key} point follows its box`);
  }
  for (const block of scene.logicBlocks) {
    if (block.hidden) continue;
    assert.ok(onPhase(block.x), `${label}: ${blockLabel(block)} x ${block.x} is not 4+8n`);
    assert.ok(onPhase(block.y), `${label}: ${blockLabel(block)} y ${block.y} is not 4+8n`);
    assert.equal(block.width % GRID, 0, `${label}: ${blockLabel(block)} width ${block.width} is not a multiple of ${GRID}`);
    assert.equal(block.height % GRID, 0, `${label}: ${blockLabel(block)} height ${block.height} is not a multiple of ${GRID}`);
    assert.ok(onPhase(block.frame.x), `${label}: ${blockLabel(block)} frame x ${block.frame.x} is not 4+8n`);
    assert.ok(onPhase(block.frame.y), `${label}: ${blockLabel(block)} frame y ${block.frame.y} is not 4+8n`);
    assert.equal(block.frame.width % GRID, 0, `${label}: ${blockLabel(block)} frame width ${block.frame.width} is not a multiple of ${GRID}`);
    assert.equal(block.frame.height % GRID, 0, `${label}: ${blockLabel(block)} frame height ${block.frame.height} is not a multiple of ${GRID}`);
    if (!block.collapsed && !block.empty) {
      assert.equal(block.x, block.frame.x, `${label}: expanded ${blockLabel(block)} x is its frame x`);
      assert.equal(block.y, block.frame.y, `${label}: expanded ${blockLabel(block)} y is its frame y`);
      assert.equal(block.width, block.frame.width, `${label}: expanded ${blockLabel(block)} width is its frame width`);
      assert.equal(block.height, block.frame.height, `${label}: expanded ${blockLabel(block)} height is its frame height`);
    }
    if (block.empty) {
      assert.equal(block.width, 176, `${label}: empty ${blockLabel(block)} placeholder width`);
      assert.equal(block.height, FRAME_TOP, `${label}: empty ${blockLabel(block)} placeholder height`);
    }
    if (block.collapsed) assert.equal(block.width, 176, `${label}: collapsed ${blockLabel(block)} card width`);
  }
}

// Smallest axis-aligned gap between two boxes (negative when they overlap).
function boxGap(a, b) {
  const gapX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
  const gapY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
  return Math.max(gapX, gapY);
}

// The block-aware placement contract for one scene:
//   * expanded frames contain all visible members and visible child blocks;
//   * non-ancestor visible blocks never overlap (unless an explicit fixed
//     conflict is being asserted);
//   * a block's box never intersects a non-member symbol or a port row;
//   * symbols and rows keep the unified grid and the 16 px minimum gap.
function assertBlockLayoutInvariants(scene, {
  label = scene.name,
  allowedBlockOverlaps = [],
  spacing = true,
} = {}) {
  assertUnifiedGeometry(scene, label);
  const byId = new Map(scene.logicBlocks.map((block) => [String(block.id), block]));
  const visibleBlocks = scene.logicBlocks.filter((block) => !block.hidden);
  const visibleSymbols = scene.symbols;
  const symbolByKey = new Map(visibleSymbols.map((symbol) => [symbol.key, symbol]));
  const allowed = new Set(allowedBlockOverlaps.map(([a, b]) => [String(a), String(b)].sort().join('|')));

  for (const block of visibleBlocks) {
    const box = blockBox(block);
    if (!block.collapsed && !block.empty) {
      // The expanded frame encloses every visible member and child block.
      for (const key of block.symbolKeys) {
        const symbol = symbolByKey.get(key);
        if (!symbol) continue;
        assert.ok(contains(box, symbolBox(symbol)),
          `${label}: ${blockLabel(block)} frame ${JSON.stringify(box)} does not enclose member ${key} ${JSON.stringify(symbolBox(symbol))}`);
      }
      for (const child of visibleBlocks) {
        if (child === block || !ancestorIds(child, byId).includes(block.id)) continue;
        assert.ok(contains(box, blockBox(child)),
          `${label}: ${blockLabel(block)} frame does not enclose child ${blockLabel(child)}`);
      }
    }
    // Nothing that is not a member or child of this block may be inside or cut
    // by its expanded frame, collapsed card or empty placeholder.
    for (const symbol of visibleSymbols) {
      if (block.symbolKeys.includes(symbol.key)) continue;
      assert.ok(!intersects(box, symbolBox(symbol)),
        `${label}: ${blockLabel(block)} box ${JSON.stringify(box)} intersects non-member symbol ${symbol.key} ${JSON.stringify(symbolBox(symbol))}`);
    }
    for (const row of scene.rows) {
      assert.ok(!intersects(box, rowBox(row)),
        `${label}: ${blockLabel(block)} box ${JSON.stringify(box)} intersects port row ${row.key} ${JSON.stringify(rowBox(row))}`);
    }
  }

  for (let i = 0; i < visibleBlocks.length; i += 1) {
    for (let j = i + 1; j < visibleBlocks.length; j += 1) {
      const a = visibleBlocks[i];
      const b = visibleBlocks[j];
      if (related(a, b, byId)) continue;
      if (allowed.has([String(a.id), String(b.id)].sort().join('|'))) continue;
      assert.ok(!intersects(blockBox(a), blockBox(b)),
        `${label}: sibling ${blockLabel(a)} box ${JSON.stringify(blockBox(a))} intersects ${blockLabel(b)} box ${JSON.stringify(blockBox(b))}`);
    }
  }

  if (spacing) {
    const boxes = [
      ...visibleSymbols.map((symbol) => ({ key: symbol.key, ...symbolBox(symbol) })),
      ...scene.rows.map((row) => ({ key: row.key, ...rowBox(row) })),
    ];
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const gap = boxGap(boxes[i], boxes[j]);
        assert.ok(gap >= SYMBOL_GAP,
          `${label}: ${boxes[i].key} and ${boxes[j].key} are only ${gap}px apart (need ${SYMBOL_GAP})`);
      }
    }
  }
}

// ---- routing invariants -----------------------------------------------------

const routeLength = (entry) => entry.segments.reduce((sum, [from, to]) => sum + Math.abs(to.x - from.x) + Math.abs(to.y - from.y), 0);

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

function crossesBox([from, to], box) {
  if (from.y === to.y) {
    return from.y > box.y && from.y < box.y + box.height && Math.min(from.x, to.x) < box.x + box.width && Math.max(from.x, to.x) > box.x;
  }
  return from.x > box.x && from.x < box.x + box.width && Math.min(from.y, to.y) < box.y + box.height && Math.max(from.y, to.y) > box.y;
}

function collapsedBlocks(scene) {
  return (scene.logicBlocks ?? []).filter((block) => !block.hidden && block.collapsed);
}

// The collapse button drawn in a block's top-right corner:
// translate(block.width - 22, 4) with a 16 x 16 hit rect in the page. For an
// expanded block only this control rectangle is a routing obstacle; the rest
// of the title band and the frame interior stay open.
function blockControlBox(block) {
  return { x: block.x + block.width - 22, y: block.y + 4, width: 16, height: 16 };
}

// Obstacles a logic block contributes to routing. A collapsed card and an
// empty placeholder are solid boxes; an expanded frame reserves only the
// collapse button rectangle, so a wire never covers that clickable control
// while the wide title band stays open for routing.
function blockRouteBoxes(scene) {
  const boxes = [];
  for (const block of scene.logicBlocks ?? []) {
    if (block.hidden) continue;
    if (block.collapsed || block.empty) {
      boxes.push({
        kind: 'block',
        key: `logicBlock:${block.id}`,
        x: block.x,
        y: block.y,
        width: block.width,
        height: block.height,
      });
    } else {
      boxes.push({
        kind: 'block',
        key: `logicBlock:${block.id}:control`,
        ...blockControlBox(block),
      });
    }
  }
  return boxes;
}

// No wire may pass through any visible block's routing chrome: the solid box
// of a collapsed card or empty placeholder, or the collapse control of an
// expanded block. Endpoints sit on symbol/port/card boundaries, never inside
// these boxes, so every crossing is a failure regardless of the net.
function assertRoutesClearOfBlockChrome(scene, entries, label) {
  const boxes = blockRouteBoxes(scene);
  for (const entry of entries) {
    for (const segment of entry.segments) {
      for (const box of boxes) {
        assert.ok(!crossesBox(segment, box),
          `${label}: net ${entry.net} crosses logic block chrome ${box.key} at ${JSON.stringify(segment)}`);
      }
    }
  }
}

function pinPointsOfNet(scene, net) {
  const points = [];
  for (const symbol of scene.symbols) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      if (pin.net !== net || pin.dx === undefined) continue;
      points.push({ key: `${symbol.key}.${pin.name}`, x: symbol.x + pin.dx, y: symbol.y + pin.dy });
    }
  }
  for (const block of collapsedBlocks(scene)) {
    for (const pin of [...block.inPins, ...block.outPins]) {
      if (pin.net !== net) continue;
      points.push({ key: `logicBlock:${block.id}.${pin.name}`, x: block.x + pin.dx, y: block.y + pin.dy });
    }
  }
  for (const row of scene.rows) {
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

function assertWiresAttached(scene, entries, label) {
  for (const entry of entries) {
    for (const [from, to] of entry.segments) {
      assert.ok(from.x === to.x || from.y === to.y, `${label}: net ${entry.net} has a diagonal segment ${JSON.stringify([from, to])}`);
      assert.ok(from.x !== to.x || from.y !== to.y, `${label}: net ${entry.net} has a zero-length segment ${JSON.stringify([from, to])}`);
      assert.ok(
        Number.isInteger(from.x) && Number.isInteger(from.y) && Number.isInteger(to.x) && Number.isInteger(to.y),
        `${label}: net ${entry.net} has a non-integer route coordinate ${JSON.stringify([from, to])}`,
      );
    }
    const wire = scene.wires.find((candidate) => candidate.net === entry.net);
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
    for (const point of pinPointsOfNet(scene, entry.net)) {
      assert.ok(entry.segments.some((segment) => onSegment(point, segment)),
        `${label}: net ${entry.net} does not reach ${point.key} at its current position ${point.x},${point.y}`);
    }
  }
}

function assertRouteRowGrid(scene, entries, label) {
  for (const entry of entries) {
    const endpoints = new Set(pinPointsOfNet(scene, entry.net).map((point) => `${point.x},${point.y}`));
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

// Every wire reaches its pins, different nets never share a closed collinear
// interval, no segment cuts a non-endpoint symbol row or any logic block
// chrome (title band, collapsed card, empty placeholder), no same-net span is
// drawn twice, and the route stays on the row grid.
function assertRoutingInvariants(scene, entries, label) {
  assert.equal(entries.length, scene.wires.length, `${label}: every wire has one route`);
  assertWiresAttached(scene, entries, label);
  assertRouteRowGrid(scene, entries, label);
  assertRoutesClearOfBlockChrome(scene, entries, label);

  const boxes = [
    ...scene.symbols.map((symbol) => ({ kind: 'symbol', key: symbol.key, ...symbolBox(symbol) })),
    ...scene.rows.map((row) => ({ kind: 'row', key: row.key, ...rowBox(row) })),
  ];

  let strictConflicts = 0;
  let crossings = 0;
  let sameNetLength = 0;
  let sameNetDuplicates = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const symbolEnds = new Set(scene.symbols
      .filter((symbol) => [...symbol.inPins, ...symbol.controls, ...symbol.outPins].some((pin) => pin.net === entry.net))
      .map((symbol) => symbol.key));
    const rowEnds = new Set(scene.rows.filter((row) => row.net === entry.net).map((row) => row.key));
    for (const segment of entry.segments) {
      for (const box of boxes) {
        if (box.kind === 'symbol' && symbolEnds.has(box.key)) continue;
        if (box.kind === 'row' && rowEnds.has(box.key)) continue;
        if (crossesBox(segment, box)) crossings += 1;
      }
    }
    for (let p = 0; p < entry.segments.length; p += 1) {
      for (let q = p + 1; q < entry.segments.length; q += 1) {
        const overlap = lineOverlap(entry.segments[p], entry.segments[q]);
        if (overlap === null || overlap <= 0) continue;
        sameNetLength += overlap;
        const [from, to] = entry.segments[p];
        const [otherFrom, otherTo] = entry.segments[q];
        if ((from.x === otherFrom.x && from.y === otherFrom.y && to.x === otherTo.x && to.y === otherTo.y)
          || (from.x === otherTo.x && from.y === otherTo.y && to.x === otherFrom.x && to.y === otherFrom.y)) sameNetDuplicates += 1;
      }
    }
    for (let j = i + 1; j < entries.length; j += 1) {
      const other = entries[j];
      if (other.net === entry.net) continue;
      for (const segment of entry.segments) {
        for (const otherSegment of other.segments) {
          const overlap = lineOverlap(segment, otherSegment);
          if (overlap !== null && overlap >= 0) strictConflicts += 1;
        }
      }
    }
  }
  assert.equal(strictConflicts, 0, `${label}: different nets share a closed collinear interval`);
  assert.equal(crossings, 0, `${label}: a route cuts through a non-endpoint symbol or port row`);
  assert.equal(sameNetDuplicates, 0, `${label}: a same-net span is drawn twice`);
  assert.equal(sameNetLength, 0, `${label}: same-net branches share ${sameNetLength}px of drawn wire`);
  return { strictConflicts, crossings, sameNetLength, sameNetDuplicates };
}

module.exports = {
  GRID,
  PHASE,
  ROW_WIDTH,
  ROW_HEIGHT,
  SYMBOL_GAP,
  FRAME_PAD,
  FRAME_TITLE,
  FRAME_TOP,
  plain,
  onPhase,
  symbolBox,
  rowBox,
  blockFrame,
  blockBox,
  contains,
  intersects,
  ancestorIds,
  related,
  assertUnifiedGeometry,
  assertBlockLayoutInvariants,
  blockControlBox,
  blockRouteBoxes,
  assertRoutesClearOfBlockChrome,
  assertRoutingInvariants,
  crossesBox,
  lineOverlap,
  routeLength,
};
