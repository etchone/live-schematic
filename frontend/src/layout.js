'use strict';

const { snapPhase } = require('../media/scene');

// The preview's part of a layout document. A document is opaque to the backend,
// so the preview keeps its own data in one namespaced key and carries every
// other key through untouched:
//
//   { "liveSchematic.preview": { "version": 1,
//       "nodes": { "instance:u": { "x": 40, "y": 80 } },
//       "logicBlocks": { "7": { "collapsed": true, "x": 100, "y": 200 } } } }
//
// A document the preview does not recognise is read-only, never rewritten:
//   * null             -> no document yet; the first saved move creates ours
//   * our unit, version 1 -> read and written (other keys preserved)
//   * our unit, other version, or a document without our unit, or a body that
//                         is not an object -> foreign: shown with automatic
//                         positions and never written back
//
// Node keys are the scene keys: `instance:<name>`, `block:<name>` and
// `port:<name>`. Entries for objects that no longer exist are left in place;
// the graph is the only source of truth for what exists.

const KEY = 'liveSchematic.preview';
const VERSION = 1;
const NODE_KEY = /^(instance|block|port):(.+)$/;
const LOGIC_BLOCK_ID = /^(0|[1-9][0-9]*)$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function emptyDocument() {
  return { [KEY]: { version: VERSION, nodes: {} } };
}

// -> { document, nodes, logicBlocks, foreign, reason }
function readLayout(stored) {
  if (stored === null || stored === undefined) return { document: emptyDocument(), nodes: {}, logicBlocks: {}, foreign: false, reason: 'empty' };
  if (!isObject(stored)) return { document: null, nodes: {}, logicBlocks: {}, foreign: true, reason: 'document is not a JSON object' };
  const unit = stored[KEY];
  if (!isObject(unit)) return { document: null, nodes: {}, logicBlocks: {}, foreign: true, reason: `document has no ${KEY} section` };
  if (unit.version !== VERSION) return { document: null, nodes: {}, logicBlocks: {}, foreign: true, reason: `unsupported ${KEY} version ${JSON.stringify(unit.version)}` };
  const nodes = {};
  for (const [key, point] of Object.entries(isObject(unit.nodes) ? unit.nodes : {})) {
    if (!NODE_KEY.test(key) || !isObject(point) || !finite(point.x) || !finite(point.y)) continue;
    nodes[key] = { x: snapPhase(point.x), y: snapPhase(point.y) };
  }
  const logicBlocks = {};
  for (const [id, entry] of Object.entries(isObject(unit.logicBlocks) ? unit.logicBlocks : {})) {
    if (!LOGIC_BLOCK_ID.test(id) || !isObject(entry) || typeof entry.collapsed !== 'boolean' || !finite(entry.x) || !finite(entry.y)) continue;
    logicBlocks[id] = { collapsed: entry.collapsed, x: snapPhase(entry.x), y: snapPhase(entry.y) };
  }
  return { document: structuredClone(stored), nodes, logicBlocks, foreign: false, reason: 'ours' };
}

// A copy of `document` with the given node points and logic block entries
// merged in. A foreign document has no document to write, so the caller never
// reaches here for one.
function withLayout(document, updates = {}) {
  if (!isObject(updates)) throw new Error(`not a layout update: ${JSON.stringify(updates)}`);
  const copy = structuredClone(document ?? emptyDocument());
  const unit = isObject(copy[KEY]) ? copy[KEY] : { version: VERSION };
  const next = { ...unit, version: VERSION };
  if (updates.nodes !== undefined) {
    if (!isObject(updates.nodes)) throw new Error(`not a node map: ${JSON.stringify(updates.nodes)}`);
    const entries = Object.entries(updates.nodes);
    const nodes = { ...(isObject(unit.nodes) ? unit.nodes : {}) };
    for (const [key, point] of entries) {
      if (!NODE_KEY.test(String(key))) throw new Error(`not a scene node key: ${JSON.stringify(key)}`);
      if (!isObject(point) || !finite(point.x) || !finite(point.y)) throw new Error(`not a point: ${JSON.stringify(point)}`);
      nodes[key] = { x: snapPhase(point.x), y: snapPhase(point.y) };
    }
    if (entries.length || isObject(unit.nodes)) next.nodes = nodes;
  }
  if (updates.logicBlocks !== undefined) {
    if (!isObject(updates.logicBlocks)) throw new Error(`not a logic block map: ${JSON.stringify(updates.logicBlocks)}`);
    const entries = Object.entries(updates.logicBlocks);
    const logicBlocks = { ...(isObject(unit.logicBlocks) ? unit.logicBlocks : {}) };
    for (const [id, entry] of entries) {
      if (!LOGIC_BLOCK_ID.test(id)) throw new Error(`not a logic block id: ${JSON.stringify(id)}`);
      if (!isObject(entry) || typeof entry.collapsed !== 'boolean' || !finite(entry.x) || !finite(entry.y)) {
        throw new Error(`not a logic block entry: ${JSON.stringify(entry)}`);
      }
      logicBlocks[id] = { collapsed: entry.collapsed, x: snapPhase(entry.x), y: snapPhase(entry.y) };
    }
    if (entries.length || isObject(unit.logicBlocks)) next.logicBlocks = logicBlocks;
  }
  copy[KEY] = next;
  return copy;
}

// A copy of `document` with one point recorded. A foreign document has no
// document to write, so the caller never reaches here for one.
function withPoint(document, key, x, y) {
  return withLayout(document, { nodes: { [key]: { x, y } } });
}

module.exports = { KEY, NODE_KEY, VERSION, emptyDocument, readLayout, withLayout, withPoint };
