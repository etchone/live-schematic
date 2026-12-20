'use strict';

const { snapPhase } = require('../media/scene');

// The preview's part of a layout document. A document is opaque to the backend,
// so the preview keeps its own data in one namespaced key and carries every
// other key through untouched:
//
//   { "liveSchematic.preview": { "version": 1,
//       "nodes": { "instance:u": { "x": 40, "y": 80 } } } }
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

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function emptyDocument() {
  return { [KEY]: { version: VERSION, nodes: {} } };
}

// -> { document, nodes, foreign, reason }
function readLayout(stored) {
  if (stored === null || stored === undefined) return { document: emptyDocument(), nodes: {}, foreign: false, reason: 'empty' };
  if (!isObject(stored)) return { document: null, nodes: {}, foreign: true, reason: 'document is not a JSON object' };
  const unit = stored[KEY];
  if (!isObject(unit)) return { document: null, nodes: {}, foreign: true, reason: `document has no ${KEY} section` };
  if (unit.version !== VERSION) return { document: null, nodes: {}, foreign: true, reason: `unsupported ${KEY} version ${JSON.stringify(unit.version)}` };
  const nodes = {};
  for (const [key, point] of Object.entries(isObject(unit.nodes) ? unit.nodes : {})) {
    if (!NODE_KEY.test(key) || !isObject(point) || !finite(point.x) || !finite(point.y)) continue;
    nodes[key] = { x: snapPhase(point.x), y: snapPhase(point.y) };
  }
  return { document: structuredClone(stored), nodes, foreign: false, reason: 'ours' };
}

// A copy of `document` with one point recorded. A foreign document has no
// document to write, so the caller never reaches here for one.
function withPoint(document, key, x, y) {
  if (!NODE_KEY.test(String(key))) throw new Error(`not a scene node key: ${JSON.stringify(key)}`);
  if (!finite(x) || !finite(y)) throw new Error(`not a point: ${JSON.stringify({ x, y })}`);
  const copy = structuredClone(document ?? emptyDocument());
  const unit = isObject(copy[KEY]) ? copy[KEY] : { version: VERSION };
  const nodes = { ...(isObject(unit.nodes) ? unit.nodes : {}), [key]: { x: snapPhase(x), y: snapPhase(y) } };
  copy[KEY] = { ...unit, version: VERSION, nodes };
  return copy;
}

module.exports = { KEY, NODE_KEY, VERSION, emptyDocument, readLayout, withPoint };
