'use strict';

// Block-aware automatic layout: the guarantees in
// docs/BLOCK_AWARE_LAYOUT_DESIGN.md section 2, asserted through the public
// scene API. The design places automatic logic blocks as hard constraints
// during the initial layout, so every expectation here checks the initial
// buildScene/buildLayout result, not a later resolveOverlaps repair.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { fixture, loadScene } = require('./helpers');
const { assign, net, makeGraph } = require('./logic-fixtures');
const {
  GRID,
  SYMBOL_GAP,
  plain,
  symbolBox,
  rowBox,
  blockBox,
  assertUnifiedGeometry,
  assertBlockLayoutInvariants,
  assertRoutesClearOfBlockChrome,
  assertRoutingInvariants,
  blockControlBox,
  blockRouteBoxes,
  crossesBox,
  lineOverlap,
  routeLength,
} = require('./block-layout-helpers');

const scene = loadScene();
const byKey = (built, key) => built.allSymbols.find((symbol) => symbol.key === key);
const blockOf = (built, id) => built.logicBlocks.find((block) => block.id === id);
const port = (name, direction) => ({ name, direction, bit_width: 1, source: null });

// ---- synthetic graphs matching the automatic block shapes ------------------

// Two sibling groups of three adjacent assigns each. Every group spans three
// data-flow layers; a free unowned symbol and top-level port rows share the
// module. The old placement gave the two groups the same y range.
function assignGroups() {
  return makeGraph({
    name: 'assign-groups',
    ports: [
      port('in_a', 'input'), port('in_b', 'input'), port('in_f', 'input'),
      port('out_a', 'output'), port('out_b', 'output'), port('out_f', 'output'),
    ],
    nets: ['in_a', 'a_mid', 'a_next', 'out_a', 'in_b', 'b_mid', 'b_next', 'out_b', 'in_f', 'out_f'].map(net),
    blocks: [
      assign('a1', ['in_a'], ['a_mid']),
      assign('a2', ['a_mid'], ['a_next']),
      assign('a3', ['a_next'], ['out_a']),
      assign('b1', ['in_b'], ['b_mid']),
      assign('b2', ['b_mid'], ['b_next']),
      assign('b3', ['b_next'], ['out_b']),
      assign('free', ['in_f'], ['out_f']),
    ],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a1' }, { kind: 'block', name: 'a2' }, { kind: 'block', name: 'a3' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b1' }, { kind: 'block', name: 'b2' }, { kind: 'block', name: 'b3' }] },
    ],
  });
}

// A generate outer scope (100) with two iteration children (101, 102), one of
// which has a nested child (103), plus an empty iteration child (105). A
// second root block (104) and an unowned symbol sit beside the tree.
function generateNested() {
  return makeGraph({
    name: 'generate-nested',
    ports: [
      port('in0', 'input'), port('in1', 'input'), port('sel_in', 'input'),
      port('free_in', 'input'), port('other_in', 'input'),
      port('out0', 'output'), port('out1', 'output'), port('sel_out', 'output'),
      port('free_out', 'output'), port('other_out', 'output'),
    ],
    nets: [
      'in0', 'i0_t0', 'i0_t1', 'i0_t2', 'out0',
      'in1', 'i1_t0', 'out1',
      'sel_in', 'sel_out', 'free_in', 'free_out', 'other_in', 'other_t', 'other_out',
    ].map(net),
    blocks: [
      assign('i0_a', ['in0'], ['i0_t0']),
      assign('i0_b', ['i0_t0'], ['i0_t1']),
      assign('deep_a', ['i0_t1'], ['i0_t2']),
      assign('deep_b', ['i0_t2'], ['out0']),
      assign('i1_a', ['in1'], ['i1_t0']),
      assign('i1_b', ['i1_t0'], ['out1']),
      assign('outer_sel', ['sel_in'], ['sel_out']),
      assign('free', ['free_in'], ['free_out']),
      assign('o_a', ['other_in'], ['other_t']),
      assign('o_b', ['other_t'], ['other_out']),
    ],
    logic_blocks: [
      { id: 100, name: 'gen_outer', parent_id: null, members: [
        { kind: 'block', name: 'outer_sel' },
        { kind: 'logic_block', name: 'iter_0' },
        { kind: 'logic_block', name: 'iter_1' },
        { kind: 'logic_block', name: 'empty_iter' },
      ] },
      { id: 101, name: 'iter_0', parent_id: 100, members: [
        { kind: 'block', name: 'i0_a' },
        { kind: 'block', name: 'i0_b' },
        { kind: 'logic_block', name: 'i0_inner' },
      ] },
      { id: 102, name: 'iter_1', parent_id: 100, members: [{ kind: 'block', name: 'i1_a' }, { kind: 'block', name: 'i1_b' }] },
      { id: 103, name: 'i0_inner', parent_id: 101, members: [{ kind: 'block', name: 'deep_a' }, { kind: 'block', name: 'deep_b' }] },
      { id: 104, name: 'other', parent_id: null, members: [{ kind: 'block', name: 'o_a' }, { kind: 'block', name: 'o_b' }] },
      { id: 105, name: 'empty_iter', parent_id: 100, members: [] },
    ],
  });
}

// Two ordinary root blocks, two anonymous empty blocks and an unowned symbol.
// The old empty-placeholder default overlapped the input port row and every
// other empty block.
function occupancyGraph() {
  return makeGraph({
    name: 'occupancy',
    ports: [
      port('in0', 'input'), port('in1', 'input'), port('in_free', 'input'),
      port('out0', 'output'), port('out1', 'output'), port('out_free', 'output'),
    ],
    nets: ['in0', 'out0', 'in1', 'out1', 'in_free', 'out_free'].map(net),
    blocks: [
      assign('a', ['in0'], ['out0']),
      assign('b', ['in1'], ['out1']),
      assign('free', ['in_free'], ['out_free']),
    ],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b' }] },
      { id: 3, name: 'empty_a', parent_id: null, members: [] },
      { id: 4, name: 'empty_b', parent_id: null, members: [] },
    ],
  });
}

// A (1) owns a1 -> a2 in layers 1 and 2; B (2) owns b1 -> b2; u is unowned.
function fixedGraph() {
  return makeGraph({
    name: 'fixed-logic',
    ports: [
      port('in_a', 'input'), port('in_b', 'input'), port('in_u', 'input'),
      port('out_a', 'output'), port('out_b', 'output'), port('out_u', 'output'),
    ],
    nets: ['in_a', 'a_mid', 'out_a', 'in_b', 'b_mid', 'out_b', 'in_u', 'out_u'].map(net),
    blocks: [
      assign('a1', ['in_a'], ['a_mid']),
      assign('a2', ['a_mid'], ['out_a']),
      assign('b1', ['in_b'], ['b_mid']),
      assign('b2', ['b_mid'], ['out_b']),
      assign('u', ['in_u'], ['out_u']),
    ],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a1' }, { kind: 'block', name: 'a2' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b1' }, { kind: 'block', name: 'b2' }] },
    ],
  });
}

// A (1) owns a, B (2) owns b, c is unowned; the fixed points of a and b force
// the two frames to overlap.
function fixedConflictGraph() {
  return makeGraph({
    name: 'fixed-conflict',
    ports: [port('in_a', 'input'), port('in_b', 'input'), port('in_c', 'input'), port('out_a', 'output'), port('out_b', 'output'), port('out_c', 'output')],
    nets: ['in_a', 'out_a', 'in_b', 'out_b', 'in_c', 'out_c'].map(net),
    blocks: [
      assign('a', ['in_a'], ['out_a']),
      assign('b', ['in_b'], ['out_b']),
      assign('c', ['in_c'], ['out_c']),
    ],
    logic_blocks: [
      { id: 1, name: 'A', parent_id: null, members: [{ kind: 'block', name: 'a' }] },
      { id: 2, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'b' }] },
    ],
  });
}

// A left-to-right wire crosses the middle column at y=176. A logic block in
// that column has its collapse button at the same y; without the control
// obstacle the direct route would cut through the button.
function titleBandGraph() {
  return makeGraph({
    name: 'title-band',
    nets: [net('n')],
    blocks: [
      assign('src', [], ['n']),
      assign('sink', ['n'], []),
      assign('mid'),
    ],
    logic_blocks: [
      { id: 1, name: 'B', parent_id: null, members: [{ kind: 'block', name: 'mid' }] },
    ],
  });
}

// The same direct wire crosses an empty placeholder docked in the middle
// column; its collapse button and placeholder box must both stay clear.
function emptyPlaceholderGraph() {
  return makeGraph({
    name: 'empty-placeholder',
    nets: [net('n')],
    blocks: [
      assign('src', [], ['n']),
      assign('sink', ['n'], []),
    ],
    logic_blocks: [
      { id: 1, name: 'empty', parent_id: null, members: [] },
    ],
  });
}

// ---- geometry helpers for the tests ----------------------------------------

const normalizedRoutes = (entries) => entries
  .map((entry) => ({
    ...plain(entry),
    segments: plain(entry.segments).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
  }))
  .sort((a, b) => (a.net < b.net ? -1 : a.net > b.net ? 1 : 0));

const routeDigest = (entries) => crypto.createHash('sha256')
  .update(JSON.stringify(normalizedRoutes(entries)))
  .digest('hex');

function geometryOf(built) {
  return {
    width: built.width,
    height: built.height,
    logicBlocks: built.logicBlocks.length,
    symbols: plain(built.symbols).map((symbol) => ({
      key: symbol.key,
      x: symbol.x,
      y: symbol.y,
      width: symbol.width,
      height: symbol.height,
      layer: symbol.layer,
    })),
    rows: plain(built.rows).map((row) => ({
      key: row.key,
      x: row.x,
      y: row.y,
      width: row.width2,
      height: row.height,
      direction: row.direction,
      net: row.net,
    })),
  };
}

function sceneGeometry(built) {
  return JSON.parse(JSON.stringify({
    width: built.width,
    height: built.height,
    symbols: built.symbols,
    allSymbols: built.allSymbols,
    rows: built.rows,
    logicBlocks: built.logicBlocks,
  }));
}

function columnX(layer) {
  return 300 + (layer - 1) * 312;
}

// Every automatic symbol keeps the data-flow layer column; frames may change
// y but never x, width or height.
function assertColumnsUnchanged(withLogic, withoutLogic, label) {
  assert.equal(withLogic.symbols.length, withoutLogic.symbols.length, `${label}: same visible symbols`);
  for (const symbol of withLogic.symbols) {
    const base = withoutLogic.allSymbols.find((candidate) => candidate.key === symbol.key);
    assert.ok(base, `${label}: ${symbol.key} exists in the base graph`);
    for (const field of ['layer', 'x', 'width', 'height']) {
      assert.equal(symbol[field], base[field], `${label}: ${symbol.key} keeps ${field}`);
    }
  }
  for (const row of withLogic.rows) {
    const base = withoutLogic.rows.find((candidate) => candidate.key === row.key);
    assert.ok(base, `${label}: ${row.key} exists in the base graph`);
    for (const field of ['x', 'width2', 'height', 'direction', 'net']) {
      assert.equal(row[field], base[field], `${label}: ${row.key} keeps ${field}`);
    }
  }
}

// ---- tests -----------------------------------------------------------------

test('automatic layout: sibling assign groups spanning layers do not overlap and enclose only their members', () => {
  const graph = assignGroups();
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), [], 'the synthetic graph has no problems');
  const baseline = scene.buildScene({ ...graph, logic_blocks: [] });
  assertColumnsUnchanged(built, baseline, 'assign groups');

  const a = blockOf(built, 1);
  const b = blockOf(built, 2);
  assert.ok(a && b);
  assert.ok(a.frame.x < a.frame.x + a.frame.width && a.frame.height > 0);
  // Both groups have members in layers 1..3, so their frames cover the same
  // columns and must be separated vertically.
  assert.ok(a.frame.x < baseline.allSymbols.find((symbol) => symbol.key === 'block:a3').x);
  assert.ok(a.frame.x + a.frame.width > baseline.allSymbols.find((symbol) => symbol.key === 'block:a3').x);
  assert.ok(!(a.frame.y < b.frame.y + b.frame.height && b.frame.y < a.frame.y + a.frame.height)
    || !(a.frame.x < b.frame.x + b.frame.width && b.frame.x < a.frame.x + a.frame.width),
  'sibling frames do not intersect');

  // The chain keeps its data-flow layers and columns: a1/b1/free in layer 1,
  // a2/b2 in layer 2, a3/b3 in layer 3.
  const layer = (key) => byKey(built, key).layer;
  assert.equal(layer('block:a1'), 1);
  assert.equal(layer('block:a2'), 2);
  assert.equal(layer('block:a3'), 3);
  assert.equal(layer('block:b1'), 1);
  assert.equal(layer('block:b2'), 2);
  assert.equal(layer('block:b3'), 3);
  assert.equal(layer('block:free'), 1);
  for (const symbol of built.symbols) assert.equal(symbol.x, columnX(symbol.layer), `${symbol.key} keeps its layer column`);

  assertBlockLayoutInvariants(built, { label: 'assign groups buildScene' });
  for (const block of built.logicBlocks) {
    assert.equal(block.collapsed, false);
    assert.equal(block.empty, false);
  }
  // The initial layout needs no resolveOverlaps repair.
  assert.deepEqual(plain(scene.resolveOverlaps(built)), { nodes: {}, logicBlocks: {} });

  const layout = scene.buildLayout(graph);
  assert.deepEqual(plain(layout.updates), { nodes: {}, logicBlocks: {} }, 'no explicit overlap repair is requested');
  assertBlockLayoutInvariants(layout.scene, { label: 'assign groups buildLayout' });
  assertColumnsUnchanged(layout.scene, baseline, 'assign groups buildLayout');
  assertRoutingInvariants(layout.scene, layout.routes, 'assign groups buildLayout');
});

test('automatic layout: generate outer block, iteration children and multi-level nesting', () => {
  const graph = generateNested();
  const built = scene.buildScene(graph);
  assert.deepEqual(plain(built.problems), [], 'the nested graph has no problems');
  const baseline = scene.buildScene({ ...graph, logic_blocks: [] });

  const outer = blockOf(built, 100);
  const iter0 = blockOf(built, 101);
  const iter1 = blockOf(built, 102);
  const inner = blockOf(built, 103);
  const other = blockOf(built, 104);
  const emptyIter = blockOf(built, 105);
  assert.ok(outer && iter0 && iter1 && inner && other && emptyIter);
  assert.equal(outer.parentId, null);
  assert.equal(iter0.parentId, 100);
  assert.equal(iter1.parentId, 100);
  assert.equal(inner.parentId, 101);
  assert.equal(emptyIter.parentId, 100);
  assert.equal(other.parentId, null);

  // Iteration children are siblings of each other and the empty iteration, but
  // all are enclosed by the outer frame; the nested inner frame is enclosed by
  // its iteration and the outer frame.
  const contains = (outerBox, innerBox) => outerBox.x <= innerBox.x && outerBox.y <= innerBox.y
    && outerBox.x + outerBox.width >= innerBox.x + innerBox.width
    && outerBox.y + outerBox.height >= innerBox.y + innerBox.height;
  for (const child of [iter0, iter1, inner, emptyIter]) {
    assert.ok(contains(outer.frame, blockBox(child)), `outer frame encloses ${child.name}`);
  }
  assert.ok(contains(iter0.frame, inner.frame), 'iter_0 encloses iter_0 inner');
  assert.ok(contains(iter0.frame, blockBox(emptyIter)) === false, 'empty iteration belongs to the outer scope only');

  // The empty iteration placeholder is a child block: it must not collide with
  // its siblings or non-members, and the outer frame must still contain it.
  assert.equal(emptyIter.empty, true);
  const innerLayers = ['block:i0_a', 'block:i0_b', 'block:deep_a', 'block:deep_b', 'block:i1_a', 'block:i1_b', 'block:o_a', 'block:o_b']
    .map((key) => [key, byKey(built, key).layer]);
  assert.deepEqual(Object.fromEntries(innerLayers), {
    'block:i0_a': 1,
    'block:i0_b': 2,
    'block:deep_a': 3,
    'block:deep_b': 4,
    'block:i1_a': 1,
    'block:i1_b': 2,
    'block:o_a': 1,
    'block:o_b': 2,
  });
  assertColumnsUnchanged(built, baseline, 'generate nested');
  assertBlockLayoutInvariants(built, { label: 'generate nested buildScene' });
  assertBlockLayoutInvariants(scene.buildLayout(graph).scene, { label: 'generate nested buildLayout' });

  const layout = scene.buildLayout(graph);
  assertRoutingInvariants(layout.scene, layout.routes, 'generate nested buildLayout');
});

test('automatic layout: empty placeholders and collapsed cards avoid siblings, symbols and port rows', () => {
  const graph = occupancyGraph();
  const built = scene.buildScene(graph);
  const emptyA = blockOf(built, 3);
  const emptyB = blockOf(built, 4);
  assert.ok(emptyA && emptyB);
  assert.equal(emptyA.empty, true);
  assert.equal(emptyB.empty, true);
  assert.ok(emptyA.x !== emptyB.x || emptyA.y !== emptyB.y, 'two automatic empty blocks do not share one placeholder');
  assert.ok(emptyA.x !== 36 || emptyA.y !== 36, 'an automatic empty block does not sit under the input port column');
  assertBlockLayoutInvariants(built, { label: 'occupancy buildScene' });

  // A collapsed block with no saved card position starts from the automatic
  // frame origin; the resulting card must avoid the sibling block, the unowned
  // symbol and the port rows.
  const collapsed = scene.buildScene(graph, { logicBlocks: { '1': { collapsed: true } } });
  const card = blockOf(collapsed, 1);
  assert.equal(card.collapsed, true);
  assert.equal(card.hidden, false);
  assert.ok(byKey(collapsed, 'block:a').hidden, 'the member of the collapsed block is hidden');
  assertBlockLayoutInvariants(collapsed, { label: 'occupancy collapsed' });

  // Collapsing and expanding keeps the frame and does not move siblings.
  const scene2 = occupancyGraph();
  const live = scene.buildScene(scene2);
  const beforeB = blockOf(live, 2);
  const beforeFrame = { ...blockOf(live, 1).frame };
  const block1 = blockOf(live, 1);
  block1.collapsed = true;
  scene.syncScene(live);
  assert.ok(blockOf(live, 1).width === 176, 'the collapsed card has the card width');
  assert.deepEqual(plain({
    x: blockOf(live, 2).x,
    y: blockOf(live, 2).y,
    width: blockOf(live, 2).width,
    height: blockOf(live, 2).height,
  }), plain({ x: beforeB.x, y: beforeB.y, width: beforeB.width, height: beforeB.height }));
  block1.collapsed = false;
  scene.syncScene(live);
  assert.deepEqual(plain(blockOf(live, 1).frame), plain(beforeFrame), 'expanding restores the automatic frame');
  assertBlockLayoutInvariants(live, { label: 'occupancy expanded again' });
});

test('fixed coordinates: fixed objects stay put and automatic objects/frames avoid them', () => {
  // 1) A fixed unowned symbol at the top of the first symbol column. It is not
  // a member of either block, so both frames and every automatic symbol must
  // keep clear of it.
  const fixedFree = { 'block:free': { x: 300, y: 36 } };
  const graph = assignGroups();
  const built = scene.buildScene(graph, { fixed: fixedFree });
  const free = byKey(built, 'block:free');
  assert.deepEqual(plain({ x: free.x, y: free.y }), fixedFree['block:free'], 'the fixed symbol keeps its stored point');
  assertBlockLayoutInvariants(built, { label: 'fixed unowned symbol buildScene' });
  const layout = scene.buildLayout(graph, { fixed: fixedFree });
  const laidFree = byKey(layout.scene, 'block:free');
  assert.deepEqual(plain({ x: laidFree.x, y: laidFree.y }), fixedFree['block:free'], 'buildLayout keeps the fixed symbol');
  assertBlockLayoutInvariants(layout.scene, { label: 'fixed unowned symbol buildLayout' });
  assertRoutingInvariants(layout.scene, layout.routes, 'fixed unowned symbol buildLayout');

  // 2) A fixed port row placed inside the first symbol column: automatic
  // symbols and block frames share that column and must step around it.
  const rowGraph = assignGroups();
  const rowFixed = { 'port:in_a': { x: 300, y: 36 } };
  const withRow = scene.buildScene(rowGraph, { fixed: rowFixed });
  const row = withRow.rows.find((candidate) => candidate.key === 'port:in_a');
  assert.deepEqual(plain({ x: row.x, y: row.y }), rowFixed['port:in_a'], 'the fixed port row keeps its stored point');
  assertBlockLayoutInvariants(withRow, { label: 'fixed row buildScene' });

  // 3) A fixed member of A: the automatic member a2 and A's frame still fit
  // around a1, while B, u and the port rows outside A stay out of A's frame.
  const memberGraph = fixedGraph();
  const memberFixed = { 'block:a1': { x: 300, y: 500 } };
  const withMember = scene.buildScene(memberGraph, { fixed: memberFixed });
  const a1 = byKey(withMember, 'block:a1');
  const a2 = byKey(withMember, 'block:a2');
  const blockA = blockOf(withMember, 1);
  assert.deepEqual(plain({ x: a1.x, y: a1.y }), memberFixed['block:a1'], 'the fixed member keeps its stored point');
  assert.equal(a2.x, columnX(a2.layer), 'the automatic member keeps its layer column');
  assert.ok(symbolBox(a1).x !== symbolBox(a2).x, 'the fixed and automatic members sit in their own layer columns');
  assert.ok(blockA.frame.x <= a1.x && blockA.frame.y <= a1.y
    && blockA.frame.x + blockA.frame.width >= a1.x + a1.width
    && blockA.frame.y + blockA.frame.height >= a1.y + a1.height, 'A frame encloses the fixed member');
  assertBlockLayoutInvariants(withMember, { label: 'fixed member buildScene' });
  const withMemberLayout = scene.buildLayout(memberGraph, { fixed: memberFixed });
  const laidA1 = byKey(withMemberLayout.scene, 'block:a1');
  assert.deepEqual(plain({ x: laidA1.x, y: laidA1.y }), memberFixed['block:a1'], 'buildLayout keeps the fixed member');
  assertBlockLayoutInvariants(withMemberLayout.scene, { label: 'fixed member buildLayout' });
  assertRoutingInvariants(withMemberLayout.scene, withMemberLayout.routes, 'fixed member buildLayout');

  // 4) Fixed coordinates that force two sibling frames to overlap are kept:
  // the fixed members never move and their frames overlap, while the automatic
  // non-member still stays clear of both.
  const conflictGraph = fixedConflictGraph();
  // The two fixed symbols keep the standard 16 px symbol gap (100..172 and
  // 204..276), but their expanded frames (pad above, title band and pad below)
  // necessarily overlap between y=172 and y=180.
  const conflictFixed = { 'block:a': { x: 300, y: 100 }, 'block:b': { x: 300, y: 204 } };
  const conflict = scene.buildScene(conflictGraph, { fixed: conflictFixed });
  const fixedA = byKey(conflict, 'block:a');
  const fixedB = byKey(conflict, 'block:b');
  const conflictA = blockOf(conflict, 1);
  const conflictB = blockOf(conflict, 2);
  const freeC = byKey(conflict, 'block:c');
  assert.deepEqual(plain({ x: fixedA.x, y: fixedA.y }), conflictFixed['block:a'], 'fixed a keeps its stored point');
  assert.deepEqual(plain({ x: fixedB.x, y: fixedB.y }), conflictFixed['block:b'], 'fixed b keeps its stored point');
  assert.ok(conflictA.frame.x < conflictB.frame.x + conflictB.frame.width
    && conflictB.frame.x < conflictA.frame.x + conflictA.frame.width
    && conflictA.frame.y < conflictB.frame.y + conflictB.frame.height
    && conflictB.frame.y < conflictA.frame.y + conflictA.frame.height,
  'the forced-overlap frames still overlap because the fixed points are kept');
  assertBlockLayoutInvariants(conflict, {
    label: 'fixed conflict buildScene',
    allowedBlockOverlaps: [[1, 2]],
  });
  assert.ok(!(freeC.x < conflictA.frame.x + conflictA.frame.width && conflictA.frame.x < freeC.x + freeC.width
    && freeC.y < conflictA.frame.y + conflictA.frame.height && conflictA.frame.y < freeC.y + freeC.height),
  'the automatic non-member stays out of the fixed frames');
  assert.ok(!(freeC.x < conflictB.frame.x + conflictB.frame.width && conflictB.frame.x < freeC.x + freeC.width
    && freeC.y < conflictB.frame.y + conflictB.frame.height && conflictB.frame.y < freeC.y + freeC.height),
  'the automatic non-member stays out of the second fixed frame');

  const conflictLayout = scene.buildLayout(conflictGraph, { fixed: conflictFixed });
  const laidConflictA = byKey(conflictLayout.scene, 'block:a');
  const laidConflictB = byKey(conflictLayout.scene, 'block:b');
  assert.deepEqual(plain({ x: laidConflictA.x, y: laidConflictA.y }), conflictFixed['block:a'], 'buildLayout keeps fixed a');
  assert.deepEqual(plain({ x: laidConflictB.x, y: laidConflictB.y }), conflictFixed['block:b'], 'buildLayout keeps fixed b');
  assertBlockLayoutInvariants(conflictLayout.scene, {
    label: 'fixed conflict buildLayout',
    allowedBlockOverlaps: [[1, 2]],
  });
});

test('automatic layout: reversing or reordering top-level input arrays keeps the geometry deterministic', () => {
  const original = generateNested();
  const expectedBase = scene.buildScene(original);
  const expectedLayout = scene.buildLayout(original);

  const variants = [
    {
      label: 'reversed',
      mutate: (graph) => {
        for (const key of ['instances', 'blocks', 'ports', 'nets', 'logic_blocks', 'domains']) {
          if (Array.isArray(graph[key])) graph[key].reverse();
        }
      },
    },
    {
      label: 'rotated',
      mutate: (graph) => {
        const rotate = (list, amount) => {
          if (!Array.isArray(list) || !list.length) return list;
          const offset = amount % list.length;
          return list.slice(offset).concat(list.slice(0, offset));
        };
        graph.instances = rotate(graph.instances, 1);
        graph.blocks = rotate(graph.blocks, 4);
        graph.ports = rotate(graph.ports, 3);
        graph.nets = rotate(graph.nets, 5);
        graph.logic_blocks = rotate(graph.logic_blocks, 2);
      },
    },
  ];

  for (const variant of variants) {
    const graph = structuredClone(original);
    variant.mutate(graph);
    const base = scene.buildScene(graph);
    assert.deepEqual(sceneGeometry(base), sceneGeometry(expectedBase), `${variant.label}: buildScene geometry stays the same`);
    assert.deepEqual(normalizedRoutes(scene.routes(base)), normalizedRoutes(scene.routes(expectedBase)), `${variant.label}: buildScene routes stay the same`);

    const layout = scene.buildLayout(graph);
    assert.deepEqual(sceneGeometry(layout.scene), sceneGeometry(expectedLayout.scene), `${variant.label}: buildLayout geometry stays the same`);
    assert.deepEqual(normalizedRoutes(layout.routes), normalizedRoutes(expectedLayout.routes), `${variant.label}: buildLayout routes stay the same`);
    assert.deepEqual(plain(layout.updates), plain(expectedLayout.updates), `${variant.label}: buildLayout updates stay the same`);
  }
});

test('graphs without logic blocks keep their previous geometry, routes and layout', () => {
  const golden = fixture('no-logic-geometry');
  const cases = [
    ['signals', fixture('signals'), { targets: [fixture('sink')] }],
    ['top', fixture('top'), { targets: [fixture('leaf')] }],
    ['fpnew_top', fixture('fpnew_top'), {}],
  ];
  for (const [name, graph, options] of cases) {
  const base = scene.buildScene(graph, options);
    assert.deepEqual(plain(geometryOf(base)), {
      width: golden.cases[name].base.width,
      height: golden.cases[name].base.height,
      logicBlocks: golden.cases[name].base.logicBlocks,
      symbols: golden.cases[name].base.symbols,
      rows: golden.cases[name].base.rows,
    }, `${name}: buildScene geometry matches the pre-logic-block snapshot`);
    assert.equal(routeDigest(scene.routes(base)), golden.cases[name].base.routeDigest, `${name}: buildScene routes match the snapshot`);

    const layout = scene.buildLayout(graph, options);
    assert.deepEqual(plain(geometryOf(layout.scene)), {
      width: golden.cases[name].layout.width,
      height: golden.cases[name].layout.height,
      logicBlocks: golden.cases[name].layout.logicBlocks,
      symbols: golden.cases[name].layout.symbols,
      rows: golden.cases[name].layout.rows,
    }, `${name}: buildLayout geometry matches the snapshot`);
    assert.equal(routeDigest(layout.routes), golden.cases[name].layout.routeDigest, `${name}: buildLayout routes match the snapshot`);
    assert.deepEqual(plain(layout.updates), golden.cases[name].layout.updates, `${name}: buildLayout updates stay empty`);
  }

  // A missing logic_blocks list and an explicit empty list are the same graph.
  for (const [graph, options] of [
    [fixture('top'), { targets: [fixture('leaf')] }],
    [fixture('signals'), { targets: [fixture('sink')] }],
  ]) {
    const missing = structuredClone(graph);
    delete missing.logic_blocks;
    const empty = { ...structuredClone(graph), logic_blocks: [] };
    assert.deepEqual(sceneGeometry(scene.buildScene(empty, options)), sceneGeometry(scene.buildScene(missing, options)));
    assert.deepEqual(normalizedRoutes(scene.buildLayout(empty, options).routes), normalizedRoutes(scene.buildLayout(missing, options).routes));
  }
});

test('real fpnew_top with automatic logic blocks lays out frames without overlaps and keeps routes valid', () => {
  const graph = fixture('fpnew_top_logic');
  assert.equal(graph.name, 'fpnew_top');
  assert.equal(graph.logic_blocks.length, 13, 'the captured graph carries the 13 automatic blocks');
  const nested = graph.logic_blocks.filter((block) => block.parent_id !== null);
  assert.ok(nested.length > 0, 'the real graph has nested automatic blocks');

  const base = scene.buildScene(graph);
  assert.deepEqual(
    plain(base.problems).filter((problem) => /logic block/i.test(problem)),
    [],
    'the captured logic blocks introduce no graph problems',
  );
  assert.equal(base.logicBlocks.length, 13);
  assertBlockLayoutInvariants(base, { label: 'fpnew_top logic buildScene' });

  // The automatic blocks introduce no frame overlap and no non-member
  // containment on the real layout.
  const visibleBlocks = base.logicBlocks.filter((block) => !block.hidden);
  const byId = new Map(visibleBlocks.map((block) => [String(block.id), block]));
  const ancestors = (block) => {
    const result = [];
    let parent = block.parentId;
    while (parent !== null && parent !== undefined) {
      result.push(parent);
      parent = byId.get(String(parent))?.parentId ?? null;
    }
    return result;
  };
  let siblingFrameOverlaps = 0;
  for (let i = 0; i < visibleBlocks.length; i += 1) {
    for (let j = i + 1; j < visibleBlocks.length; j += 1) {
      const a = visibleBlocks[i];
      const b = visibleBlocks[j];
      if (ancestors(a).includes(b.id) || ancestors(b).includes(a.id)) continue;
      const overlap = a.frame.x < b.frame.x + b.frame.width && b.frame.x < a.frame.x + a.frame.width
        && a.frame.y < b.frame.y + b.frame.height && b.frame.y < a.frame.y + a.frame.height;
      if (overlap) siblingFrameOverlaps += 1;
    }
  }
  assert.equal(siblingFrameOverlaps, 0, 'no two sibling or unrelated expanded frames intersect');

  let memberContainmentViolations = 0;
  for (const block of visibleBlocks) {
    if (block.collapsed || block.empty) continue;
    for (const symbol of base.symbols) {
      if (block.symbolKeys.includes(symbol.key)) continue;
      const inside = block.frame.x <= symbol.x && block.frame.y <= symbol.y
        && block.frame.x + block.frame.width >= symbol.x + symbol.width
        && block.frame.y + block.frame.height >= symbol.y + symbol.height;
      if (inside) memberContainmentViolations += 1;
    }
    for (const row of base.rows) {
      const inside = block.frame.x <= row.x && block.frame.y <= row.y
        && block.frame.x + block.frame.width >= row.x + row.width2
        && block.frame.y + block.frame.height >= row.y + row.height;
      if (inside) memberContainmentViolations += 1;
    }
  }
  assert.equal(memberContainmentViolations, 0, 'no frame contains a non-member symbol or a port row');

  // The same data-flow layers and columns as the graph without logic blocks.
  const baseline = scene.buildScene(fixture('fpnew_top'));
  assertColumnsUnchanged(base, baseline, 'fpnew_top logic');

  const layout = scene.buildLayout(graph);
  assert.deepEqual(plain(layout.updates), { nodes: {}, logicBlocks: {} }, 'initial automatic layout needs no explicit repair');
  assertBlockLayoutInvariants(layout.scene, { label: 'fpnew_top logic buildLayout' });
  assertColumnsUnchanged(layout.scene, baseline, 'fpnew_top logic buildLayout');
  const metrics = assertRoutingInvariants(layout.scene, layout.routes, 'fpnew_top logic buildLayout');
  assert.equal(metrics.strictConflicts, 0);
  assert.equal(metrics.crossings, 0);
  assert.equal(metrics.sameNetDuplicates, 0);
  assert.equal(metrics.sameNetLength, 0);
  assert.equal(layout.routes.length, graph.nets.length, 'every fpnew_top net has one route');

  const again = scene.buildLayout(fixture('fpnew_top_logic'));
  assert.deepEqual(sceneGeometry(again.scene), sceneGeometry(layout.scene), 'a second buildLayout keeps the scene');
  assert.deepEqual(normalizedRoutes(again.routes), normalizedRoutes(layout.routes), 'a second buildLayout keeps the routes');
});

test('routing: wires avoid an expanded block collapse control and a collapsed card across folding', () => {
  const graph = titleBandGraph();
  const fixed = {
    'block:src': { x: 300, y: 132 },
    'block:sink': { x: 924, y: 132 },
    'block:mid': { x: 612, y: 196 },
  };
  const built = scene.buildScene(graph, { fixed });
  const block = blockOf(built, 1);
  assert.equal(block.collapsed, false);
  assert.equal(block.empty, false);
  const control = blockControlBox(block);
  assert.deepEqual(plain(control), { x: 774, y: 168, width: 16, height: 16 });
  const wire = built.wires.find((candidate) => candidate.net === 'n');
  assert.ok(wire, 'the net n wire exists');
  const direct = [plain(wire.drivers[0]), plain(wire.consumers[0])];
  assert.deepEqual(direct, [{ x: 476, y: 176 }, { x: 924, y: 176 }]);
  assert.ok(crossesBox(direct, control), 'without avoidance the direct wire would cross the collapse button');
  assert.ok(blockRouteBoxes(built).some((box) => box.key === 'logicBlock:1:control'
    && box.x === control.x && box.y === control.y && box.width === 16 && box.height === 16));

  const expanded = scene.routes(built);
  assertRoutesClearOfBlockChrome(built, expanded, 'title control buildScene');
  assertRoutingInvariants(built, expanded, 'title control buildScene');
  for (const entry of expanded) {
    for (const segment of entry.segments) {
      assert.ok(!crossesBox(segment, control), `net ${entry.net} crosses the collapse button at ${JSON.stringify(segment)}`);
    }
  }

  // Prove the new failure mode is detected: routing the same wire straight
  // through the control must fail both the dedicated and the full check.
  const badExpanded = plain(expanded).map((entry) => (entry.net === 'n' ? { ...entry, segments: [direct] } : entry));
  assert.throws(() => assertRoutesClearOfBlockChrome(built, badExpanded, 'negative control'), /logicBlock:1:control/);
  assert.throws(() => assertRoutingInvariants(built, badExpanded, 'negative control'), /crosses logic block chrome/);

  const layout = scene.buildLayout(graph, { fixed });
  const laidBlock = blockOf(layout.scene, 1);
  assert.deepEqual(plain(blockControlBox(laidBlock)), plain(control));
  assertRoutesClearOfBlockChrome(layout.scene, layout.routes, 'title control buildLayout');
  assertRoutingInvariants(layout.scene, layout.routes, 'title control buildLayout');

  // Folding turns the whole card into a solid obstacle; expanding returns to
  // the control-only obstacle. Both route passes stay clean.
  block.collapsed = true;
  scene.syncScene(built);
  assert.equal(block.collapsed, true);
  assert.equal(block.width, 176);
  assert.equal(block.height, 72);
  const card = { x: block.x, y: block.y, width: block.width, height: block.height };
  assert.deepEqual(plain(card), { x: 604, y: 164, width: 176, height: 72 });
  assert.ok(crossesBox(direct, card), 'without avoidance the direct wire would cross the collapsed card');
  const folded = scene.routes(built);
  assertRoutesClearOfBlockChrome(built, folded, 'folded card buildScene');
  assertRoutingInvariants(built, folded, 'folded card buildScene');
  for (const entry of folded) {
    for (const segment of entry.segments) {
      assert.ok(!crossesBox(segment, card), `net ${entry.net} crosses the collapsed card at ${JSON.stringify(segment)}`);
    }
  }

  const foldedLayout = scene.buildLayout(graph, { fixed, logicBlocks: { '1': { collapsed: true } } });
  const foldedBlock = blockOf(foldedLayout.scene, 1);
  assert.equal(foldedBlock.collapsed, true);
  assert.equal(foldedBlock.width, 176);
  assertRoutesClearOfBlockChrome(foldedLayout.scene, foldedLayout.routes, 'folded card buildLayout');
  assertRoutingInvariants(foldedLayout.scene, foldedLayout.routes, 'folded card buildLayout');

  block.collapsed = false;
  scene.syncScene(built);
  assert.equal(block.collapsed, false);
  assert.deepEqual(plain(blockControlBox(block)), plain(control), 'expanding restores the button position');
  const reexpanded = scene.routes(built);
  assertRoutesClearOfBlockChrome(built, reexpanded, 'expanded again buildScene');
  assertRoutingInvariants(built, reexpanded, 'expanded again buildScene');
});

test('routing: an empty block placeholder and its collapse control stay clear of wires', () => {
  const graph = emptyPlaceholderGraph();
  const fixed = {
    'block:src': { x: 300, y: 132 },
    'block:sink': { x: 924, y: 132 },
  };
  const logicBlocks = { '1': { collapsed: false, x: 604, y: 164 } };
  const built = scene.buildScene(graph, { fixed, logicBlocks });
  const block = blockOf(built, 1);
  assert.equal(block.empty, true);
  assert.deepEqual(plain({ x: block.x, y: block.y, width: block.width, height: block.height }),
    { x: 604, y: 164, width: 176, height: 32 });
  const placeholder = { x: block.x, y: block.y, width: block.width, height: block.height };
  const control = blockControlBox(block);
  assert.deepEqual(plain(control), { x: 758, y: 168, width: 16, height: 16 });
  const wire = built.wires.find((candidate) => candidate.net === 'n');
  const direct = [plain(wire.drivers[0]), plain(wire.consumers[0])];
  assert.ok(crossesBox(direct, control), 'without avoidance the direct wire would cross the empty block button');
  assert.ok(crossesBox(direct, placeholder), 'without avoidance the direct wire would cross the empty placeholder');

  const entries = scene.routes(built);
  assertRoutesClearOfBlockChrome(built, entries, 'empty placeholder buildScene');
  assertRoutingInvariants(built, entries, 'empty placeholder buildScene');
  for (const entry of entries) {
    for (const segment of entry.segments) {
      assert.ok(!crossesBox(segment, control), `net ${entry.net} crosses the empty block button at ${JSON.stringify(segment)}`);
      assert.ok(!crossesBox(segment, placeholder), `net ${entry.net} crosses the empty placeholder at ${JSON.stringify(segment)}`);
    }
  }

  const bad = plain(entries).map((entry) => (entry.net === 'n' ? { ...entry, segments: [direct] } : entry));
  assert.throws(() => assertRoutesClearOfBlockChrome(built, bad, 'negative empty placeholder'), /logicBlock:1/);
  assert.throws(() => assertRoutingInvariants(built, bad, 'negative empty placeholder'), /crosses logic block chrome/);

  const layout = scene.buildLayout(graph, { fixed, logicBlocks });
  const laidBlock = blockOf(layout.scene, 1);
  assert.equal(laidBlock.empty, true);
  assert.deepEqual(plain({ x: laidBlock.x, y: laidBlock.y, width: laidBlock.width, height: laidBlock.height }),
    { x: 604, y: 164, width: 176, height: 32 });
  assertRoutesClearOfBlockChrome(layout.scene, layout.routes, 'empty placeholder buildLayout');
  assertRoutingInvariants(layout.scene, layout.routes, 'empty placeholder buildLayout');
});

test('real fpnew_fma with automatic logic blocks completes buildLayout with clean routes and controls', () => {
  const graph = fixture('fpnew_fma_logic');
  assert.equal(graph.name, 'fpnew_fma');
  assert.equal(graph.logic_blocks.length, 14, 'the captured graph carries the 14 automatic blocks');
  const layout = scene.buildLayout(graph);
  assert.ok(layout && layout.scene && Array.isArray(layout.routes));
  assert.equal(layout.routes.length, graph.nets.length, 'every fpnew_fma net has one route');
  assertBlockLayoutInvariants(layout.scene, { label: 'fpnew_fma logic buildLayout' });
  const metrics = assertRoutingInvariants(layout.scene, layout.routes, 'fpnew_fma logic buildLayout');
  assert.equal(metrics.strictConflicts, 0);
  assert.equal(metrics.crossings, 0);
  assert.equal(metrics.sameNetLength, 0);
  assert.equal(metrics.sameNetDuplicates, 0);
  for (const block of layout.scene.logicBlocks) {
    if (block.hidden || block.collapsed || block.empty) continue;
    const control = blockControlBox(block);
    for (const entry of layout.routes) {
      for (const segment of entry.segments) {
        assert.ok(!crossesBox(segment, control),
          `fpnew_fma: net ${entry.net} crosses the collapse button of logic block ${block.id} at ${JSON.stringify(segment)}`);
      }
    }
  }
});
