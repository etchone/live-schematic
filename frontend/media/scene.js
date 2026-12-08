// Scene builder and wire routing, loaded by the preview page as one plain
// script. Everything is wrapped so the page gets exactly one global and no
// variables leak: `buildScene(graph, options)` turns a backend module graph into
// the schematic model, `routes(scene)` routes every net.
//
// This is the single copy of the conversion: the tests and the page load the
// same file, so what is tested is what is packaged.
(function () {
'use strict';

const MARGIN = 32;
const COLUMN_STEP = 236;
const SYMBOL_WIDTH = 176;
const PIN_TOP = 34;
const PIN_ROW = 18;
const SYMBOL_GAP = 22;
const ROW_WIDTH = 128;
const ROW_HEIGHT = 26;
const ROW_GAP = 6;
const STUB = 12;

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const widthOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// A value the frontend does not know would silently lose information (an
// enable, a domain, a direction), so it is reported with its location and the
// object is still drawn.
const PORT_DIRECTIONS = ['input', 'output', 'inout'];
const ACCESS_ROLES = ['read', 'write'];
const ENDPOINT_ROLES = ['driver', 'consumer'];
const EDGES = ['posedge', 'negedge'];
const RESET_KINDS = ['sync', 'async'];

// The colour anchor of a domain: a stable string per clock/reset combination.
// Blocks without a domain share the combinational style.
const domainKey = (domain) => (!domain ? null : `${domain.clock}:${domain.edge}:${domain.reset ?? ''}:${domain.reset_kind ?? ''}`);

// The one-line summary that fits inside a symbol box: edge and clock. The full
// label, with the reset and its kind, is a tooltip and the inspector's line, so
// nothing is lost while the box stays one column wide.
function domainSummary(domain) {
  if (!domain) return 'combinational';
  return `${domain.edge === 'negedge' ? '▼ negedge' : '▲ posedge'} ${domain.clock}`;
}

function domainLabel(domain) {
  if (!domain) return 'combinational';
  if (!domain.reset) return domainSummary(domain);
  const kind = domain.reset_kind === 'sync' ? 'sync' : 'async';
  const resetEdge = domain.reset_edge ? ` (${domain.reset_edge})` : '';
  return `${domainSummary(domain)} · ${kind} reset ${domain.reset}${resetEdge}`;
}

// A name that occurs more than once keeps the first as itself and numbers the
// rest, so two symbols can never share a layout key.
function uniqueKey(kind, name, counts) {
  const seen = counts.get(name) ?? 0;
  counts.set(name, seen + 1);
  return `${kind}:${seen === 0 ? name : `${name}#${seen}`}`;
}

// The identity of one module variant: the name plus its parameters, sorted so
// two instances with the same overrides find the same target graph. The backend
// selects a variant by exactly this pair, and one module name can be
// instantiated with several combinations, so a name alone is not a key.
const variantKey = (name, parameters) => {
  const entries = Object.entries(parameters ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${name}\u0000${entries.map(([key, value]) => `${key}=${value}`).join('\u0000')}`;
};

// buildScene(graph, { targets?, fixed? }) -> scene
//   targets: module graphs of the instances' targets, each carrying its own
//            name and parameters (one per variant, see variantKey)
//   fixed:   stored layout points by node key, from the layout document
//
// An instance's pins are the target variant's ports, in declaration order, with
// the net each one is connected to taken from the parent graph's endpoint rows.
// The parent graph is the only authority for the connections it has; the target
// graph contributes the ports the parent does not connect, which an instance
// box shows as unconnected rather than hiding.
function buildScene(graph, options = {}) {
  const problems = [];
  const unknown = (where, field, value) => problems.push(`${where}: unknown ${field} ${JSON.stringify(value)}`);
  const fixed = options.fixed ?? {};
  const targets = new Map();
  for (const target of options.targets ?? []) {
    if (!target || typeof target.name !== 'string') continue;
    const key = variantKey(target.name, target.parameters);
    if (!targets.has(key)) targets.set(key, target);
  }

  // Domains, keyed by the backend's signature id.
  const domains = new Map();
  for (const raw of graph.domains ?? []) {
    if (!EDGES.includes(raw.edge)) unknown(`domain ${raw.id}`, 'clock edge', raw.edge);
    if (raw.reset_edge !== null && raw.reset_edge !== undefined && !EDGES.includes(raw.reset_edge)) unknown(`domain ${raw.id}`, 'reset edge', raw.reset_edge);
    if (raw.reset_kind !== null && raw.reset_kind !== undefined && !RESET_KINDS.includes(raw.reset_kind)) unknown(`domain ${raw.id}`, 'reset kind', raw.reset_kind);
    if (!domains.has(raw.id)) domains.set(raw.id, raw);
  }

  // Nets and their endpoint rows: which instance port a net reaches and whether
  // that end drives or consumes it.
  const nets = [];
  const netByName = new Map();
  for (const raw of graph.nets ?? []) {
    const net = {
      name: raw.name,
      dataType: raw.data_type,
      width: widthOf(raw.bit_width),
      bus: typeof raw.bit_width === 'number' && raw.bit_width > 1,
      endpoints: (raw.endpoints ?? []).map((endpoint, index) => {
        if (!ENDPOINT_ROLES.includes(endpoint.role)) unknown(`net ${raw.name} endpoint ${index} (${endpoint.instance})`, 'role', endpoint.role);
        return { instance: endpoint.instance, port: endpoint.port || null, role: endpoint.role, driver: endpoint.role === 'driver' };
      }),
    };
    nets.push(net);
    if (!netByName.has(net.name)) netByName.set(net.name, net);
  }

  // Module ports: rows on the left (inputs) and right (outputs) edges.
  const ports = (graph.ports ?? []).map((raw) => {
    if (!PORT_DIRECTIONS.includes(raw.direction)) unknown(`port ${raw.name}`, 'direction', raw.direction);
    return { name: raw.name, direction: raw.direction, width: widthOf(raw.bit_width), net: raw.name };
  });

  // Instances, with the pins their endpoint rows name. A port that appears on
  // two nets is reported and keeps its first net.
  const instances = (graph.instances ?? [])
    .map((raw, index) => ({ raw, index, name: raw.name, target: raw.target ?? null, parameters: raw.parameters ?? {}, source: raw.source ?? null, pins: new Map() }))
    .sort((a, b) => byName(a, b) || a.index - b.index);
  const instanceByName = new Map();
  for (const instance of instances) {
    if (instanceByName.has(instance.name)) {
      problems.push(`duplicate instance ${instance.name}`);
      continue;
    }
    instanceByName.set(instance.name, instance);
  }
  for (const net of nets) {
    for (const endpoint of net.endpoints) {
      const instance = instanceByName.get(endpoint.instance);
      if (!instance) {
        problems.push(`net ${net.name} is connected to unknown instance ${endpoint.instance}`);
        continue;
      }
      if (!endpoint.port) continue;
      const pin = instance.pins.get(endpoint.port);
      if (!pin) instance.pins.set(endpoint.port, { name: endpoint.port, net: net.name, direction: endpoint.driver ? 'output' : 'input' });
      else if (pin.net !== net.name) problems.push(`instance ${instance.name} port ${endpoint.port} is on ${pin.net} and ${net.name}`);
    }
  }

  // Blocks: their pins are their accesses. A block may both read and write one
  // net (a handshake, a register feeding itself), and that is two pins on one
  // symbol, not one: the read and the write are separate connections. The clock
  // and reset of the block's domain are control pins, which the backend keeps
  // out of the accesses on purpose. Enables are a badge, never a wire.
  const blocks = (graph.blocks ?? []).map((raw, index) => {
    const domain = raw.domain_id ? domains.get(raw.domain_id) ?? null : null;
    if (raw.domain_id && !domain) problems.push(`block ${raw.kind} ${raw.name} names unknown domain ${raw.domain_id}`);
    const pins = [];
    const seen = new Set();
    for (const access of raw.accesses ?? []) {
      if (!ACCESS_ROLES.includes(access.role)) unknown(`block ${raw.kind} ${raw.name}`, 'access role', access.role);
      const net = netByName.get(access.net);
      if (!net) {
        problems.push(`block ${raw.kind} ${raw.name} accesses unknown net ${access.net}`);
        continue;
      }
      const direction = access.role === 'write' ? 'output' : 'input';
      const key = `${direction}\u0000${access.net}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pins.push({ name: access.net, width: net.width, direction, net: access.net });
    }
    const connected = new Set(pins.map((pin) => pin.net));
    const controls = [];
    for (const [name, role, edge] of [
      [domain?.clock, 'clock', domain?.edge],
      [domain?.reset, 'reset', domain?.reset_edge],
    ]) {
      if (!name || !netByName.has(name) || connected.has(name) || controls.some((control) => control.name === name)) continue;
      connected.add(name);
      controls.push({ name, role, edge: edge ?? null, net: name });
    }
    return { raw, index, name: raw.name, kind: raw.kind, source: raw.source ?? null, domain, domainLabel: domainLabel(domain), domainSummary: domainSummary(domain), enables: raw.enables ?? [], pins, controls };
  }).sort((a, b) => byName(a, b) || a.index - b.index);

  // Symbols: instances and blocks, one per element.
  const symbols = [];
  const instanceKeys = new Map();
  const blockKeys = new Map();
  for (const instance of instances) {
    const known = instanceByName.get(instance.name) === instance;
    const target = instance.target ? targets.get(variantKey(instance.target, instance.parameters)) ?? null : null;
    let pins;
    if (target) {
      // The target's own ports, in declaration order, each with the net this
      // instance connects to it (if any).
      pins = (target.ports ?? []).map((port) => {
        const connected = known ? instance.pins.get(port.name) : null;
        return { name: port.name, direction: port.direction === 'output' ? 'output' : 'input', net: connected ? connected.net : null, width: widthOf(port.bit_width) };
      });
    } else {
      // No target graph: the endpoint rows still prove which ports exist and
      // what they connect to. A port's width is the width of its net.
      pins = known ? [...instance.pins.values()].map((pin) => ({ name: pin.name, direction: pin.direction, net: pin.net, width: netByName.get(pin.net)?.width ?? null })) : [];
      problems.push(`instance ${instance.name}: target ${JSON.stringify(instance.target)} is not shown, only its connected pins are`);
    }
    symbols.push({
      key: uniqueKey('instance', instance.name, instanceKeys),
      kind: 'instance',
      name: instance.name,
      title: instance.target ?? '?',
      line: instance.source?.start_line ?? null,
      parameters: instance.parameters,
      source: instance.source,
      resolved: Boolean(target),
      domain: null,
      domainKey: null,
      domainLabel: 'combinational',
      domainSummary: 'combinational',
      controls: [],
      enables: [],
      pins,
    });
  }
  for (const block of blocks) {
    symbols.push({
      key: uniqueKey('block', block.name, blockKeys),
      kind: 'block',
      name: block.name,
      title: block.kind,
      line: block.source?.start_line ?? null,
      parameters: {},
      source: block.source,
      resolved: true,
      domain: block.domain?.id ?? null,
      domainKey: domainKey(block.domain),
      domainLabel: block.domainLabel,
      domainSummary: block.domainSummary,
      controls: block.controls,
      enables: block.enables,
      pins: block.pins,
    });
  }
  const symbolByKey = new Map(symbols.map((symbol) => [symbol.key, symbol]));

  // Columns: a symbol sits one column right of its deepest driver.
  const driversOfNet = new Map();
  for (const symbol of symbols) {
    for (const pin of symbol.pins) {
      if (!pin.net) continue;
      if (!driversOfNet.has(pin.net)) driversOfNet.set(pin.net, []);
      if (pin.direction === 'output') driversOfNet.get(pin.net).push(symbol.key);
    }
  }
  // A block that both reads and writes one net is its own driver, so its layer
  // depends on itself: give it no self-edge and keep a cycle from swallowing the
  // keys it depends on.
  const edgesOf = (symbol) => {
    const read = [...symbol.pins, ...symbol.controls].filter((pin) => pin.direction !== 'output').map((pin) => pin.net);
    const own = new Set(symbol.pins.filter((pin) => pin.direction === 'output').map((pin) => pin.net));
    return read.filter((net) => !own.has(net));
  };
  for (const port of ports) {
    if (port.direction === 'input') continue;
    if (!driversOfNet.has(port.net)) driversOfNet.set(port.net, []);
    driversOfNet.get(port.net).push(`port:${port.name}`);
  }
  // Keys are placed layer by layer: an input row is layer 0, a symbol one past
  // its deepest driver. A cycle leaves a symbol at a provisional layer until
  // every affected key settles.
  const keys = [...symbols.filter((symbol) => symbol.kind === 'instance'), ...symbols.filter((symbol) => symbol.kind === 'block')].map((symbol) => symbol.key);
  const layer = new Map();
  for (const port of ports) if (port.direction === 'input') layer.set(`port:${port.name}`, 0);
  const pending = new Set(keys);
  const layerOf = (key) => (layer.has(key) ? layer.get(key) : null);
  const placeKey = (key) => {
    let value = layerOf(key) === null ? 1 : layerOf(key);
    for (const net of edgesOf(symbolByKey.get(key))) for (const driver of driversOfNet.get(net) ?? []) {
      if (driver.startsWith('port:')) continue;
      const driverLayer = layerOf(driver);
      if (driverLayer === null) return false; // driver not placed yet
      value = Math.max(value, driverLayer + 1);
    }
    layer.set(key, value);
    return true;
  };
  while (pending.size) {
    const placed = [...pending].filter(placeKey);
    for (const key of placed) pending.delete(key);
    if (!placed.length) {
      // Everything left is in a cycle: start from its first key.
      for (const key of pending) {
        layer.set(key, 1);
        pending.delete(key);
        break;
      }
    }
  }

  // Rows. An output row is coloured by the domain of the block that drives it.
  const rows = ports.map((port) => {
    const sources = port.direction === 'input' ? [] : (driversOfNet.get(port.net) ?? []).filter((key) => !key.startsWith('port:'));
    const source = sources.map((key) => symbolByKey.get(key)).find((symbol) => symbol && symbol.domain);
    return {
      key: `port:${port.name}`,
      name: port.name,
      direction: port.direction,
      net: port.net,
      width: port.width,
      domain: source ? source.domain : null,
      domainKey: source ? source.domainKey : null,
      domainLabel: source ? source.domainLabel : null,
    };
  });

  // Geometry: symbols stack per column, rows stack per edge.
  const xOf = (column) => MARGIN + column * COLUMN_STEP;
  const stacks = new Map();
  for (const symbol of symbols) {
    if (!stacks.has(layer.get(symbol.key))) stacks.set(layer.get(symbol.key), []);
    stacks.get(layer.get(symbol.key)).push(symbol);
  }
  for (const list of stacks.values()) list.sort((a, b) => (a.kind === b.kind ? byName(a, b) : a.kind === 'instance' ? -1 : 1));
  const ordered = [...stacks.keys()].sort((a, b) => a - b);
  let rightmost = MARGIN;
  let bottom = MARGIN * 2;
  for (const column of ordered) {
    let y = MARGIN;
    for (const symbol of stacks.get(column)) {
      const inputs = symbol.pins.filter((pin) => pin.direction !== 'output').length + symbol.controls.length;
      const outputs = symbol.pins.filter((pin) => pin.direction === 'output').length;
      symbol.width = SYMBOL_WIDTH;
      // A block with enables keeps one extra row for the badge, so the badge
      // never sits on a pin or a label.
      symbol.height = PIN_TOP + Math.max(inputs, outputs, 1) * PIN_ROW + 12 + (symbol.enables.length ? 18 : 0);
      symbol.anchor = { x: xOf(column), y };
      symbol.x = fixed[symbol.key] ? fixed[symbol.key].x : symbol.anchor.x;
      symbol.y = fixed[symbol.key] ? fixed[symbol.key].y : symbol.anchor.y;
      y += symbol.height + SYMBOL_GAP;
      rightmost = Math.max(rightmost, symbol.x + SYMBOL_WIDTH);
      bottom = Math.max(bottom, symbol.y + symbol.height);
    }
  }
  const rightX = Math.max(rightmost, xOf(1)) + MARGIN;
  let leftY = MARGIN;
  let rightY = MARGIN;
  rows.sort((a, b) => (a.direction === b.direction ? byName(a, b) : a.direction === 'input' ? -1 : 1));
  for (const row of rows) {
    row.anchor = { x: row.direction === 'input' ? MARGIN : rightX, y: row.direction === 'input' ? leftY : rightY };
    row.x = fixed[row.key] ? fixed[row.key].x : row.anchor.x;
    row.y = fixed[row.key] ? fixed[row.key].y : row.anchor.y;
    row.width2 = ROW_WIDTH;
    row.height = ROW_HEIGHT;
    bottom = Math.max(bottom, row.y + ROW_HEIGHT);
    rightmost = Math.max(rightmost, row.x + ROW_WIDTH);
    if (row.direction === 'input') leftY += ROW_HEIGHT + ROW_GAP;
    else rightY += ROW_HEIGHT + ROW_GAP;
  }

  // Pins: data pins in declaration order on the left, then control pins; the
  // outputs on the right. A point is relative to the symbol so a moved symbol
  // keeps its wires.
  for (const symbol of symbols) {
    symbol.inPins = symbol.pins.filter((pin) => pin.direction !== 'output');
    symbol.outPins = symbol.pins.filter((pin) => pin.direction === 'output');
    symbol.inPins.forEach((pin, index) => {
      pin.dx = 0;
      pin.dy = PIN_TOP + index * PIN_ROW;
    });
    symbol.controls = symbol.controls.map((control, index) => ({ ...control, dx: 0, dy: PIN_TOP + (symbol.inPins.length + index) * PIN_ROW }));
    symbol.outPins.forEach((pin, index) => {
      pin.dx = symbol.width;
      pin.dy = PIN_TOP + index * PIN_ROW;
    });
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      pin.point = { x: symbol.x + pin.dx, y: symbol.y + pin.dy };
    }
    symbol.pointOf = (pin) => ({ x: symbol.x + pin.dx, y: symbol.y + pin.dy });
  }
  for (const row of rows) row.point = { x: row.direction === 'input' ? row.x + ROW_WIDTH : row.x, y: row.y + ROW_HEIGHT / 2 };

  // Wires: one per net that reaches a drawn pin or row.
  const wires = [];
  for (const net of nets) {
    const wire = { net: net.name, width: net.width, dataType: net.dataType, bus: net.bus, drivers: [], consumers: [] };
    for (const symbol of symbols) {
      for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
        if (pin.net !== net.name) continue;
        (pin.direction === 'output' ? wire.drivers : wire.consumers).push(pin.point);
      }
    }
    for (const row of rows) if (row.net === net.name) wire[row.direction === 'input' ? 'drivers' : 'consumers'].push(row.point);
    if (wire.drivers.length || wire.consumers.length) wires.push(wire);
  }

  return {
    name: graph.name ?? null,
    parameters: graph.parameters ?? {},
    source: graph.source ?? null,
    symbols,
    rows,
    wires,
    problems,
    logicBlocks: (graph.logic_blocks ?? []).map((block) => block.name),
    pointOf: (symbol, pin) => ({ x: symbol.x + pin.dx, y: symbol.y + pin.dy }),
    width: rightmost + MARGIN,
    height: bottom + MARGIN,
  };
}

// routes(scene) -> [{ net, width, dataType, bus, direction, weight, segments }]
//
// A net leaves every driver's output edge to the right and enters every
// consumer's input edge from the left, so a route does not depend on the
// distance between its ends. `direction` says what the wire means: `flow` (one
// driver, consumers), `multi` (several drivers: a resolved net), `undriven`
// (consumers but nothing in this graph drives it) or `dangling` (a driver
// without consumers in this graph). `weight` is `single`, `fanout` (one driver,
// several consumers) or `multi` (several drivers) and decides the stroke width
// and colour the page draws.
function routes(scene) {
  return scene.wires.map((wire) => {
    const direction = wire.drivers.length === 0 ? 'undriven' : wire.drivers.length > 1 ? 'multi' : wire.consumers.length === 0 ? 'dangling' : 'flow';
    const segments = [];
    const edge = (from, to) => {
      if (from.x !== to.x || from.y !== to.y) segments.push([from, to]);
    };
    const leaves = wire.drivers.map((point) => ({ x: point.x + STUB, y: point.y }));
    const enters = wire.consumers.map((point) => ({ x: point.x - STUB, y: point.y }));
    for (const point of wire.drivers) edge(point, { x: point.x + STUB, y: point.y });
    for (const point of wire.consumers) edge({ x: point.x - STUB, y: point.y }, point);
    const right = leaves.length ? Math.max(...leaves.map((point) => point.x)) : null;
    const left = enters.length ? Math.min(...enters.map((point) => point.x)) : null;
    if (right !== null && left !== null && left > right) {
      // The ordinary case: drivers on the left, one vertical trunk between the
      // two banks, consumers on the right.
      const bus = Math.round((right + left) / 2);
      const trunk = leaves[0].y;
      edge({ x: right, y: trunk }, { x: bus, y: trunk });
      edge({ x: bus, y: enters[0].y }, { x: left, y: enters[0].y });
      const ys = [...leaves, ...enters].map((point) => point.y);
      const top = Math.min(trunk, ...ys);
      const bottom = Math.max(trunk, ...ys);
      if (top !== bottom) edge({ x: bus, y: top }, { x: bus, y: bottom });
      for (const point of leaves) if (point.y !== trunk) edge({ x: bus, y: point.y }, point);
      for (const point of enters) if (point.y !== enters[0].y) edge({ x: bus, y: point.y }, point);
    } else if (right !== null && left !== null) {
      // A driver at or right of its consumer: a self loop (one block reading
      // and writing a net) or a cycle. Drop below every end and come back, so
      // the route never overlaps a symbol.
      const below = Math.max(...[...wire.drivers, ...wire.consumers].map((point) => point.y)) + STUB * 2;
      const xs = [...leaves, ...enters].map((point) => point.x);
      for (const point of leaves) edge({ x: point.x, y: point.y }, { x: point.x, y: below });
      for (const point of enters) edge({ x: point.x, y: below }, { x: point.x, y: point.y });
      if (Math.min(...xs) !== Math.max(...xs)) edge({ x: Math.min(...xs), y: below }, { x: Math.max(...xs), y: below });
    }
    // A driver that feeds several consumers is thicker, so the eye follows the
    // fan-out even on a one-bit net.
    const weight = direction === 'multi' ? 'multi' : wire.drivers.length === 1 && wire.consumers.length > 1 ? 'fanout' : 'single';
    return { net: wire.net, width: wire.width, dataType: wire.dataType, bus: wire.bus, direction, weight, segments };
  });
}

// The page gets one global; the extension host (src/preview.js) requires the
// same file, so the variant key that picks a target graph is one function, not
// two copies that could drift.
const api = { buildScene, routes, domainKey, domainLabel, domainSummary, variantKey };
if (typeof module === 'object' && module && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.LiveSchematicScene = api;
})();
