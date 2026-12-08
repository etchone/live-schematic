'use strict';

// Layout documents. The backend stores one opaque document per module variant;
// this module is the only place that interprets the preview's part of it.
//
// These tests pin the two promises the product depends on: a document in a
// shape the preview does not know is never overwritten, and everything the
// preview does not own survives a write unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');
const { KEY, VERSION, emptyDocument, readLayout, withPoint } = require('../src/layout');

test('no document yet reads as empty and is writable', () => {
  for (const stored of [null, undefined]) {
    const read = readLayout(stored);
    assert.equal(read.foreign, false);
    assert.equal(read.reason, 'empty');
    assert.deepEqual(read.document, emptyDocument());
    assert.deepEqual(read.nodes, {});
  }
});

test('our document: points are read, other keys are preserved on write', () => {
  const stored = {
    description: 'written by another tool',
    [KEY]: { version: VERSION, notes: 'keep me', nodes: { 'instance:u': { x: 10, y: 20 }, 'block:always@1': { x: -5, y: 0 } } },
  };
  const read = readLayout(stored);
  assert.equal(read.foreign, false);
  assert.deepEqual(read.nodes, { 'instance:u': { x: 10, y: 20 }, 'block:always@1': { x: -5, y: 0 } });
  const written = withPoint(read.document, 'port:clk', 100.4, 200.6);
  assert.deepEqual(written, {
    description: 'written by another tool',
    [KEY]: {
      version: VERSION,
      notes: 'keep me',
      nodes: { 'instance:u': { x: 10, y: 20 }, 'block:always@1': { x: -5, y: 0 }, 'port:clk': { x: 100, y: 201 } },
    },
  });
  // The input is not mutated: the write is a new document.
  assert.equal(stored[KEY].nodes['port:clk'], undefined);
});

test('entries that are not ours are ignored, not deleted', () => {
  const stored = { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: 1, y: 2 }, nope: { x: 1, y: 2 }, 'instance:v': { x: '1', y: 2 }, 'instance:w': null } } };
  const read = readLayout(stored);
  assert.deepEqual(read.nodes, { 'instance:u': { x: 1, y: 2 } });
  assert.deepEqual(Object.keys(read.document[KEY].nodes), ['instance:u', 'nope', 'instance:v', 'instance:w']);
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
  assert.deepEqual(written, { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: 0, y: 0 } } } });
});

test('a read document is a copy: later edits cannot reach the stored value', () => {
  const stored = { [KEY]: { version: VERSION, nodes: { 'instance:u': { x: 1, y: 2 } } } };
  const read = readLayout(stored);
  read.document[KEY].nodes['instance:u'].x = 99;
  assert.equal(stored[KEY].nodes['instance:u'].x, 1);
});
