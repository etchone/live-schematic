'use strict';

// Layout documents. The backend stores one opaque document per module variant;
// this module is the only place that interprets the preview's part of it.
//
// These tests pin the two promises the product depends on: a document in a
// shape the preview does not know is never overwritten, and everything the
// preview does not own survives a write unchanged. Preview node coordinates
// are snapped to the unified 4+8n grid on read and when a new point is written;
// the stored document itself is carried through without rewriting old nodes.

const test = require('node:test');
const assert = require('node:assert/strict');
const { KEY, VERSION, emptyDocument, readLayout, withPoint } = require('../src/layout');

const GRID = 8;
const PHASE = 4;
const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;

test('no document yet reads as empty and is writable', () => {
  for (const stored of [null, undefined]) {
    const read = readLayout(stored);
    assert.equal(read.foreign, false);
    assert.equal(read.reason, 'empty');
    assert.deepEqual(read.document, emptyDocument());
    assert.deepEqual(read.nodes, {});
  }
});

test('our document: points snap on read and write, other keys are preserved', () => {
  const stored = {
    description: 'written by another tool',
    [KEY]: {
      version: VERSION,
      notes: 'keep me',
      nodes: { 'instance:u': { x: 10, y: 20 }, 'block:always@1': { x: -6, y: 3 } },
    },
  };
  const read = readLayout(stored);
  assert.equal(read.foreign, false);
  // 10 -> 12, 20 -> 20, -6 -> -4, 3 -> 4.
  assert.deepEqual(read.nodes, { 'instance:u': { x: 12, y: 20 }, 'block:always@1': { x: -4, y: 4 } });
  // The stored document is cloned as-is; only the read nodes are snapped.
  assert.deepEqual(read.document, structuredClone(stored));
  for (const point of Object.values(read.nodes)) assert.ok(onPhase(point.x) && onPhase(point.y));

  // 101.4 -> 100 and 202.6 -> 204 while the other keys, including notes and
  // the existing unstored nodes in the document, stay intact.
  const written = withPoint(read.document, 'port:clk', 101.4, 202.6);
  assert.deepEqual(written, {
    description: 'written by another tool',
    [KEY]: {
      version: VERSION,
      notes: 'keep me',
      nodes: {
        'instance:u': { x: 10, y: 20 },
        'block:always@1': { x: -6, y: 3 },
        'port:clk': { x: 100, y: 204 },
      },
    },
  });
  // Neither the stored document nor the read copy is mutated by the write.
  assert.equal(stored[KEY].nodes['instance:u'].x, 10);
  assert.equal(stored[KEY].nodes['port:clk'], undefined);
  assert.equal(read.document[KEY].nodes['port:clk'], undefined);
});

test('layout points snap to 4+8n on read and write, negatives included', () => {
  const cases = [
    [0, 4], [1, 4], [7, 4], [8, 12], [12, 12],
    [-1, -4], [-4, -4], [-5, -4], [-6, -4],
    [100.4, 100], [101.4, 100], [202.6, 204],
  ];
  for (const [value, expected] of cases) {
    const stored = { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: value, y: value } } } };
    const read = readLayout(stored);
    assert.deepEqual(read.nodes, { 'instance:u': { x: expected, y: expected } }, `read ${value}`);
    assert.deepEqual(read.document[KEY].nodes['instance:u'], { x: value, y: value }, `document ${value} is a raw clone`);
    assert.ok(onPhase(expected), `${expected} is on 4+8n`);
    const written = withPoint(read.document, 'block:b', value, value);
    assert.deepEqual(written[KEY].nodes['block:b'], { x: expected, y: expected }, `write ${value}`);
    assert.deepEqual(written[KEY].nodes['instance:u'], { x: value, y: value }, `existing node ${value} is not rewritten`);
    assert.equal(stored[KEY].nodes['instance:u'].x, value, `stored input ${value} is not mutated`);
  }
});

test('withPoint snaps only the new point and leaves every other entry untouched', () => {
  const document = {
    description: 'keep me',
    [KEY]: {
      version: VERSION,
      notes: 'also keep me',
      nodes: {
        'instance:u': { x: 1, y: 8 },
        'block:b': { x: -5, y: 0 },
        nope: { x: 1, y: 2 },
        'instance:v': { x: '1', y: 2 },
        'instance:w': null,
      },
    },
  };
  const written = withPoint(document, 'port:p', 9, 9);
  assert.deepEqual(written, {
    description: 'keep me',
    [KEY]: {
      version: VERSION,
      notes: 'also keep me',
      nodes: {
        'instance:u': { x: 1, y: 8 },
        'block:b': { x: -5, y: 0 },
        nope: { x: 1, y: 2 },
        'instance:v': { x: '1', y: 2 },
        'instance:w': null,
        'port:p': { x: 12, y: 12 },
      },
    },
  });
  // The input document is not mutated.
  assert.deepEqual(document[KEY].nodes['instance:u'], { x: 1, y: 8 });
  assert.deepEqual(document[KEY].nodes['block:b'], { x: -5, y: 0 });
  assert.equal(document[KEY].nodes['port:p'], undefined);
});

test('entries that are not ours are ignored, not deleted', () => {
  const stored = { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: 4, y: 4 }, nope: { x: 1, y: 2 }, 'instance:v': { x: '1', y: 2 }, 'instance:w': null } } };
  const read = readLayout(stored);
  assert.deepEqual(read.nodes, { 'instance:u': { x: 4, y: 4 } });
  assert.deepEqual(Object.keys(read.document[KEY].nodes), ['instance:u', 'nope', 'instance:v', 'instance:w']);
  assert.deepEqual(read.document[KEY].nodes.nope, { x: 1, y: 2 });
  assert.deepEqual(read.document[KEY].nodes['instance:v'], { x: '1', y: 2 });
  assert.equal(read.document[KEY].nodes['instance:w'], null);
});

test('a document in another shape is foreign and never written', () => {
  const cases = [
    [{}, 'document has no liveSchematic.preview section'],
    [{ version: 1, nodes: {} }, 'document has no liveSchematic.preview section'],
    [{ [KEY]: { version: 2, nodes: {} } }, 'unsupported liveSchematic.preview version 2'],
    [{ [KEY]: { nodes: {} } }, 'unsupported liveSchematic.preview version undefined'],
    [{ [KEY]: 'text' }, 'document has no liveSchematic.preview section'],
    [[], 'document is not a JSON object'],
    ['text', 'document is not a JSON object'],
    [42, 'document is not a JSON object'],
  ];
  for (const [stored, reason] of cases) {
    const read = readLayout(stored);
    assert.equal(read.foreign, true, JSON.stringify(stored));
    assert.equal(read.reason, reason, JSON.stringify(stored));
    assert.equal(read.document, null, `${JSON.stringify(stored)} must have nothing to write`);
    assert.deepEqual(read.nodes, {});
  }
});

test('a point needs a scene key and finite coordinates', () => {
  const document = emptyDocument();
  assert.throws(() => withPoint(document, 'other:u', 1, 2), /not a scene node key/);
  assert.throws(() => withPoint(document, 'instance:', 1, 2), /not a scene node key/);
  assert.throws(() => withPoint(document, 'instance:u', Number.NaN, 2), /not a point/);
  assert.throws(() => withPoint(document, 'instance:u', 1, Infinity), /not a point/);
  assert.throws(() => withPoint(document, 'instance:u', '1', 2), /not a point/);
  const written = withPoint(document, 'instance:u', 0, 0);
  // 0 is a half-grid tie and snaps toward +infinity, like every layout point.
  assert.deepEqual(written, { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: 4, y: 4 } } } });
});

test('a read document is a copy: later edits cannot reach the stored value', () => {
  const stored = { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: 4, y: 4 } } } };
  const read = readLayout(stored);
  read.document[KEY].nodes['instance:u'].x = 99;
  assert.equal(stored[KEY].nodes['instance:u'].x, 4);
});
