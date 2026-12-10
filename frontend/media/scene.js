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

// Tarjan's strongly connected components over the data edges. A loop is one
// component, so a real cycle becomes one layer instead of contradicting every
// longest-path rule; the edges inside it are the feedback edges.
//   -> { component: Map node -> index, groups: [[node, ...], ...] }
function componentsOf(nodes, adjacency) {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const component = new Map();
  const groups = [];
  let next = 0;
  const visit = (node) => {
    index.set(node, next);
    low.set(node, next);
    ++next;
    stack.push(node);
    onStack.add(node);
    for (const successor of adjacency.get(node) ?? []) {
      if (!index.has(successor)) {
        visit(successor);
        low.set(node, Math.min(low.get(node), low.get(successor)));
      } else if (onStack.has(successor)) {
        low.set(node, Math.min(low.get(node), index.get(successor)));
      }
    }
    if (low.get(node) !== index.get(node)) return;
    const group = [];
    for (;;) {
      const member = stack.pop();
      onStack.delete(member);
      component.set(member, groups.length);
      group.push(member);
      if (member === node) break;
    }
    groups.push(group);
  };
  for (const node of nodes) if (!index.has(node)) visit(node);
  return { component, groups };
}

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

  // Which symbol drives a net: rows take their domain colour from the block
  // that drives them.
  const driversOfNet = new Map();
  for (const symbol of symbols) {
    for (const pin of symbol.pins) {
      if (!pin.net) continue;
      if (!driversOfNet.has(pin.net)) driversOfNet.set(pin.net, []);
      if (pin.direction === 'output') driversOfNet.get(pin.net).push(symbol.key);
    }
  }
  for (const port of ports) {
    if (port.direction === 'input') continue;
    if (!driversOfNet.has(port.net)) driversOfNet.set(port.net, []);
    driversOfNet.get(port.net).push(`port:${port.name}`);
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

  // The data dependency graph: one node per symbol, one edge per driver ->
  // consumer pair on a data pin. Clock and reset reach a block as control pins
  // (`symbol.controls`), never as data pins, so a control use contributes no
  // edge while a data use of the very same net still does: the filter is the
  // pin, not the net. Left-hand ports are sources and right-hand ports are
  // sinks, so no symbol can collide with the port column.
  const adjacency = new Map(symbols.map((symbol) => [symbol.key, new Set()]));
  const pairs = [];
  for (const net of nets) {
    const drivers = [];
    const consumers = [];
    for (const symbol of symbols) {
      for (const pin of symbol.pins) {
        if (pin.net !== net.name) continue;
        (pin.direction === 'output' ? drivers : consumers).push(symbol.key);
      }
    }
    for (const port of ports) {
      if (port.net !== net.name) continue;
      (port.direction === 'input' ? drivers : consumers).push(`port:${port.name}`);
    }
    for (const driver of drivers) {
      for (const consumer of consumers) {
        pairs.push({ net: net.name, driver, consumer });
        if (adjacency.has(driver) && adjacency.has(consumer)) adjacency.get(driver).add(consumer);
      }
    }
  }

  // One layer per strongly connected component, one past its deepest driver.
  // Components are laid out in dependency order, ties broken by their first
  // key, so the same graph always gives the same drawing.
  const { component, groups } = componentsOf([...adjacency.keys()], adjacency);
  const predecessors = new Map(groups.map((group, index) => [index, new Set()]));
  const feedbackNets = new Set();
  for (const pair of pairs) {
    if (!adjacency.has(pair.driver) || !adjacency.has(pair.consumer)) continue;
    const from = component.get(pair.driver);
    const to = component.get(pair.consumer);
    if (from === to) feedbackNets.add(pair.net);
    else predecessors.get(to).add(from);
  }
  const layerOf = new Map();
  const firstKey = groups.map((group) => group.slice().sort()[0]);
  const pending = new Set(groups.map((group, index) => index));
  while (pending.size) {
    const ready = [...pending].filter((index) => [...predecessors.get(index)].every((from) => layerOf.has(from)));
    if (!ready.length) throw new Error('internal error: the component graph is not a DAG');
    ready.sort((a, b) => (firstKey[a] < firstKey[b] ? -1 : firstKey[a] > firstKey[b] ? 1 : a - b));
    for (const index of ready) {
      let layer = 1;
      for (const from of predecessors.get(index)) layer = Math.max(layer, layerOf.get(from) + 1);
      layerOf.set(index, layer);
      pending.delete(index);
    }
  }
  for (const symbol of symbols) symbol.layer = layerOf.get(component.get(symbol.key));

  // ---- placement ------------------------------------------------------
  // Fixed points are hard constraints: they enter the occupied set first and
  // automatic nodes flow around them, never the other way round. Every box
  // takes the first free slot of its column, scanning down from the top, so
  // two automatic boxes can never overlap and the result is deterministic.
  const xOf = (column) => MARGIN + column * COLUMN_STEP;
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const pointOf = (key) => {
    const point = fixed[key];
    return point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
  };
  const taken = [];
  for (const symbol of symbols) {
    symbol.width = SYMBOL_WIDTH;
    const inputs = symbol.pins.filter((pin) => pin.direction !== 'output').length + symbol.controls.length;
    const outputs = symbol.pins.filter((pin) => pin.direction === 'output').length;
    // A block with enables keeps one extra row for the badge, so the badge
    // never sits on a pin or a label.
    symbol.height = PIN_TOP + Math.max(inputs, outputs, 1) * PIN_ROW + 12 + (symbol.enables.length ? 18 : 0);
    const at = pointOf(symbol.key);
    if (at) taken.push({ key: symbol.key, x: at.x, y: at.y, w: symbol.width, h: symbol.height });
  }
  for (const row of rows) {
    row.width2 = ROW_WIDTH;
    row.height = ROW_HEIGHT;
    const at = pointOf(row.key);
    if (at) taken.push({ key: row.key, x: at.x, y: at.y, w: ROW_WIDTH, h: ROW_HEIGHT });
  }
  const freeSlot = (x, w, h, own) => {
    let y = MARGIN;
    for (;;) {
      const box = { x, y, w, h };
      const hit = taken.find((other) => other.key !== own && overlaps(box, other));
      if (!hit) return { x, y };
      y = hit.y + hit.h + SYMBOL_GAP;
    }
  };
  let rightmost = MARGIN;
  for (const symbol of symbols) {
    const x = xOf(symbol.layer);
    symbol.anchor = freeSlot(x, symbol.width, symbol.height, symbol.key);
    const at = pointOf(symbol.key);
    symbol.x = at ? at.x : symbol.anchor.x;
    symbol.y = at ? at.y : symbol.anchor.y;
    if (!at) taken.push({ key: symbol.key, x: symbol.x, y: symbol.y, w: symbol.width, h: symbol.height });
    rightmost = Math.max(rightmost, symbol.x + symbol.width);
  }
  const rightX = Math.max(rightmost, xOf(1)) + MARGIN;
  rows.sort((a, b) => (a.direction === b.direction ? byName(a, b) : a.direction === 'input' ? -1 : 1));
  for (const row of rows) {
    const x = row.direction === 'input' ? MARGIN : rightX;
    row.anchor = freeSlot(x, ROW_WIDTH, ROW_HEIGHT, row.key);
    const at = pointOf(row.key);
    row.x = at ? at.x : row.anchor.x;
    row.y = at ? at.y : row.anchor.y;
    if (!at) taken.push({ key: row.key, x: row.x, y: row.y, w: ROW_WIDTH, h: ROW_HEIGHT });
    rightmost = Math.max(rightmost, row.x + ROW_WIDTH);
  }
  let bottom = MARGIN * 2;
  for (const item of taken) bottom = Math.max(bottom, item.y + item.h);
  // The feedback channel drops below every box, so the canvas keeps room for
  // it: the same channel `routes` derives from the drawn boxes.
  if (feedbackNets.size) bottom += MARGIN;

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

  // Wires: one per net that reaches a drawn pin or row. A net with a dependency
  // inside one component carries a real loop, so it is marked `feedback` and
  // routed in the channel below every box.
  const wires = [];
  for (const net of nets) {
    const wire = { net: net.name, width: net.width, dataType: net.dataType, bus: net.bus, feedback: feedbackNets.has(net.name), drivers: [], consumers: [] };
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

// Does an axis-aligned segment pass through a box's interior? Edges are open,
// so a wire along a box's border (a pin's own row) is not a crossing, and a
// route that only touches a corner is not an obstacle.
function crossesBox(from, to, box) {
  const left = box.x;
  const right = box.x + box.width;
  const top = box.y;
  const bottom = box.y + box.height;
  if (from.y === to.y) return from.y > top && from.y < bottom && Math.max(from.x, to.x) > left && Math.min(from.x, to.x) < right;
  if (from.x === to.x) return from.x > left && from.x < right && Math.max(from.y, to.y) > top && Math.min(from.y, to.y) < bottom;
  return false;
}

// Two parallel wires closer than this share the same visible line: a 1.4 px
// stroke drawn 1 px away still reads as one wire, so a lane is only accepted
// when it keeps this distance from every other lane it runs beside.
const LANE = 8;
// The bottom channel stacks one level per net, so two backward wires never
// share a horizontal run.
const CHANNEL_STEP = 8;
const MAX_LANES = 64;

// The point a pin is drawn at *now*, recomputed from the box it belongs to. A
// drag changes symbol.x/y (or row.x/y) and the wire must follow on the next
// route pass, so nothing here reads the `point` a scene was built with.
function pinPointOf(symbol, pin) {
  return { x: symbol.x + pin.dx, y: symbol.y + pin.dy };
}

// Rewrite every wire's driver and consumer points from the boxes as they are,
// in the scene's own order (symbols, then rows), which is the order the page
// and the tests compare against. This is what makes a dragged wire and its
// arrowheads follow the pin: the page only has to move the box and call routes.
function refreshWireEnds(scene) {
  const wires = new Map(scene.wires.map((wire) => [wire.net, wire]));
  for (const wire of scene.wires) {
    wire.drivers.length = 0;
    wire.consumers.length = 0;
  }
  for (const symbol of scene.symbols ?? []) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      const wire = pin.net === null ? null : wires.get(pin.net);
      if (!wire) continue;
      (pin.direction === 'output' ? wire.drivers : wire.consumers).push(pinPointOf(symbol, pin));
    }
  }
  for (const row of scene.rows ?? []) {
    const wire = wires.get(row.net);
    if (!wire) continue;
    (row.direction === 'input' ? wire.drivers : wire.consumers).push({ x: row.direction === 'input' ? row.x + ROW_WIDTH : row.x, y: row.y + ROW_HEIGHT / 2 });
  }
}

// routes(scene) -> [{ net, width, dataType, bus, direction, weight, feedback, segments }]
//
// A net leaves every driver's output edge to the right and enters every
// consumer's input edge from the left, so a route does not depend on the
// distance between its ends. `direction` says what the wire means: `flow` (one
// driver, consumers), `multi` (several drivers: a resolved net), `undriven`
// (consumers but nothing in this graph drives it) or `dangling` (a driver
// without consumers in this graph). `weight` is `single`, `fanout` (one driver,
// several consumers) or `multi` (several drivers) and decides the stroke width
// and colour the page draws. `feedback` marks a wire that closes a loop: it
// leaves the trunk and drops into the channel below every symbol instead.
//
// Two rules make the drawing readable, and both are checked before a route is
// accepted:
//
//   * no segment cuts through a symbol that is not one of its ends;
//   * two different nets never run along the same line. They may cross, and
//     the branches of one net may share their own trunk, but a positive-length
//     collinear run means one wire is hidden under another.
//
// Every net gets its own lane: the trunk sits in one of the gaps between the
// columns, and when that lane is taken the next net shifts by LANE pixels, so
// parallel wires stay visibly apart. A net that cannot reach a trunk between
// its ends (a symbol sits in the way, the ends are stacked) drops into the
// bottom channel at a level of its own. Everything is ordered by net name, so
// the same graph always draws the same picture whatever order it arrived in.
//
// This function has one side effect: it widens `scene` so the drawing extent
// matches what is drawn now (see fitToRoutes). It also refreshes every wire's
// driver and consumer points from the symbols, so a dragged box moves its wire
// ends and arrowheads. Everything else is derived from the boxes and wires it
// is given, so repeated calls are idempotent.
function routes(scene) {
  const symbols = scene.symbols ?? [];
  const rows = scene.rows ?? [];
  refreshWireEnds(scene);

  // ---- occupancy ------------------------------------------------------
  // The router places one net at a time and remembers what is already drawn, so
  // a later net shifts aside instead of drawing over an earlier one. Claims are
  // bucketed by their fixed coordinate and, inside a bucket, kept as a sorted
  // interval list: a run only looks at the buckets it overlaps, which is what
  // keeps a crowded drawing linear instead of quadratic.
  const BUCKET = 16;
  const horizontal = new Map();
  const vertical = new Map();
  // A port row is an obstacle like a symbol: a trunk that cut through one would
  // be drawn over a label. Its own end is safe, because the edge is open and a
  // stub leaves the box outward.
  const boxes = [
    ...symbols.map((symbol) => ({ x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height })),
    ...rows.map((row) => ({ x: row.x, y: row.y, width: row.width2, height: row.height })),
  ];
  const bucketOf = (value) => Math.round(value / BUCKET);
  // Boxes are banded the same way: a box only meets a horizontal run whose y
  // falls inside its own vertical band, and a vertical run whose x falls inside
  // its horizontal band. So a crossing test visits the boxes of one bucket, not
  // every box of the drawing. A box straddling a bucket edge is in both.
  const bandOf = (lo, hi) => {
    const first = bucketOf(lo);
    const last = bucketOf(hi);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  };
  const byRow = new Map();
  const byColumn = new Map();
  for (const box of boxes) {
    for (const key of bandOf(box.y, box.y + box.height)) {
      if (!byRow.has(key)) byRow.set(key, []);
      byRow.get(key).push(box);
    }
    for (const key of bandOf(box.x, box.x + box.width)) {
      if (!byColumn.has(key)) byColumn.set(key, []);
      byColumn.get(key).push(box);
    }
  }
  // Pins are obstacles too: a run that passed through another net's pin would
  // read as a connection. Indexed by the exact coordinate of the line they sit
  // on, so a lookup is one map read and never a false positive from bucketing.
  const pinsX = new Map();
  const pinsY = new Map();
  const indexPin = (point, net) => {
    if (!pinsX.has(point.x)) pinsX.set(point.x, []);
    pinsX.get(point.x).push({ at: point.y, net });
    if (!pinsY.has(point.y)) pinsY.set(point.y, []);
    pinsY.get(point.y).push({ at: point.x, net });
  };
  for (const symbol of symbols) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      if (pin.net !== null) indexPin({ x: symbol.x + pin.dx, y: symbol.y + pin.dy }, pin.net);
    }
  }
  for (const row of rows) indexPin({ x: row.direction === 'input' ? row.x + ROW_WIDTH : row.x, y: row.y + ROW_HEIGHT / 2 }, row.net);

  const clear = (segment) => {
    const horizontalRun = segment[0].y === segment[1].y;
    const band = horizontalRun ? byRow.get(bucketOf(segment[0].y)) : byColumn.get(bucketOf(segment[0].x));
    return !band || !band.some((box) => crossesBox(segment[0], segment[1], box));
  };
  const throughPin = (from, to, net) => {
    const horizontalRun = from.y === to.y;
    const along = (horizontalRun ? pinsY : pinsX).get(horizontalRun ? from.y : from.x);
    if (!along) return false;
    const lo = horizontalRun ? Math.min(from.x, to.x) : Math.min(from.y, to.y);
    const hi = horizontalRun ? Math.max(from.x, to.x) : Math.max(from.y, to.y);
    return along.some((pin) => pin.net !== net && pin.at > lo && pin.at < hi);
  };
  const claim = (segments) => {
    for (const [from, to] of segments) {
      const horizontalRun = from.y === to.y;
      if (!horizontalRun && from.x !== to.x) continue;
      const at = horizontalRun ? from.y : from.x;
      const lo = horizontalRun ? Math.min(from.x, to.x) : Math.min(from.y, to.y);
      const hi = horizontalRun ? Math.max(from.x, to.x) : Math.max(from.y, to.y);
      if (lo === hi) continue;
      const table = horizontalRun ? horizontal : vertical;
      const key = bucketOf(at);
      if (!table.has(key)) table.set(key, []);
      table.get(key).push({ at, lo, hi });
    }
  };
  // Is this run beside a claimed run of another net? Same line, or closer than
  // `gap`, counts when the two overlap; a claim further away does not. Only the
  // buckets the run can reach are visited.
  const clashes = (horizontalRun, at, lo, hi, gap) => {
    const table = horizontalRun ? horizontal : vertical;
    const first = bucketOf(at - gap);
    const last = bucketOf(at + gap);
    for (let key = first; key <= last; key += 1) {
      const bucket = table.get(key);
      if (!bucket) continue;
      for (const lane of bucket) {
        if (Math.abs(lane.at - at) < gap && Math.min(hi, lane.hi) - Math.max(lo, lane.lo) > 0) return true;
      }
    }
    return false;
  };
  const fits = (segments, gap, net) => segments.every(([from, to]) => {
    if (!clear([from, to]) || throughPin(from, to, net)) return false;
    if (from.y === to.y) return !clashes(true, from.y, Math.min(from.x, to.x), Math.max(from.x, to.x), gap);
    return !clashes(false, from.x, Math.min(from.y, to.y), Math.max(from.y, to.y), gap);
  });

  const floor = Math.max(MARGIN, ...symbols.map((symbol) => symbol.y + symbol.height), ...rows.map((row) => row.y + row.height));
  const channelY = (level) => floor + MARGIN + level * CHANNEL_STEP;

  const edge = (segments, from, to) => {
    if (from.x === to.x && from.y === to.y) return;
    segments.push([from, to]);
  };

  // A trunk is only ever drawn between the two banks: strictly right of every
  // driver and strictly left of every consumer. That keeps every arm pointing
  // out of a driver and into a consumer, which is what the arrowhead assumes:
  // a head sits at the end of a horizontal approach from the left.
  const span = (wire) => ({
    after: Math.max(...wire.drivers.map((point) => point.x)),
    before: Math.min(...wire.consumers.map((point) => point.x)),
  });

  // One lane outward at a time: the middle of the span first, since that is
  // where the router has always put the trunk, then alternating left and right.
  // A taken lane shifts the next net by LANE pixels instead of drawing over it.
  const trunkCandidates = (wire) => {
    const { after, before } = span(wire);
    if (!(before - after > STUB)) return [];
    const mid = Math.round((after + before) / 2);
    const list = [mid];
    for (let step = 1; step <= MAX_LANES; step += 1) list.push(mid - step * LANE, mid + step * LANE);
    return [...new Set(list)].filter((x) => x > after && x < before);
  };

  const trunkAt = (wire, x) => {
    const segments = [];
    for (const point of wire.drivers) edge(segments, point, { x, y: point.y });
    for (const point of wire.consumers) edge(segments, { x, y: point.y }, point);
    const ys = [...wire.drivers, ...wire.consumers].map((point) => point.y);
    const top = Math.min(...ys);
    const bottom = Math.max(...ys);
    if (top !== bottom) edge(segments, { x, y: top }, { x, y: bottom });
    return segments;
  };

  // The channel is the fallback for a net that cannot keep a trunk between its
  // ends (a symbol in the way, or ends stacked on one column). Each end needs a
  // drop column outside its own box; the columns are joined below every box.
  //
  // This is the only unbounded search in the router, so it is bounded twice,
  // and both bounds rest on one fact: the channel only ever moves *down*, below
  // every box, so a drop column that is clear of boxes at the first level is
  // clear at every level below it. Columns are therefore chosen, and checked
  // against boxes and pins, once; only the two clash tests that really depend
  // on the level stay inside the loop.
  const channelRun = (wire, gap) => {
    const ends = [
      ...wire.drivers.map((point) => ({ point, outward: 1, driver: true })),
      ...wire.consumers.map((point) => ({ point, outward: -1, driver: false })),
    ];
    const offsets = [STUB];
    for (let step = 1; step <= MAX_LANES; step += 1) offsets.push(step * LANE);
    // Every column an end could drop on, nearest first, with the level-free
    // checks already done: its own arm, its own drop down to the first channel
    // level, and the arm's clash with an existing run. An end with no column at
    // all makes the whole fallback impossible, whatever the level.
    const choices = ends.map((end) => {
      const list = [];
      for (const offset of offsets) {
        const x = end.point.x + end.outward * offset;
        const arm = [end.point, { x, y: end.point.y }];
        if (!clear(arm) || throughPin(arm[0], arm[1], wire.net)) continue;
        if (clashes(true, end.point.y, Math.min(x, end.point.x), Math.max(x, end.point.x), gap)) continue;
        const drop = [{ x, y: end.point.y }, { x, y: channelY(0) }];
        if (!clear(drop) || throughPin(drop[0], drop[1], wire.net)) continue;
        list.push(x);
      }
      return list;
    });
    if (choices.some((list) => list.length === 0)) return null;
    for (let level = 0; level < MAX_LANES; level += 1) {
      const y = channelY(level);
      const picks = [];
      let lanesLeft = true;
      for (let index = 0; index < ends.length && lanesLeft; index += 1) {
        const end = ends[index];
        let lane = null;
        for (const x of choices[index]) {
          // A drop only ever grows downwards, so a column that already clashes
          // on the way stays a clash at every deeper level. A level that has no
          // column for one end therefore has none for any end below it.
          if (clashes(false, x, end.point.y, y, gap)) continue;
          lane = x;
          break;
        }
        if (lane === null) lanesLeft = false;
        else picks.push({ end, lane });
      }
      // No column for an end here: no deeper level can create one.
      if (!lanesLeft) return null;
      const xs = picks.map((pick) => pick.lane);
      const lo = Math.min(...xs);
      const hi = Math.max(...xs);
      // The joining run is at this level's own y, so it can be free here and
      // taken deeper: keep trying levels instead of failing the whole net.
      if (lo !== hi && (!clear([{ x: lo, y }, { x: hi, y }]) || throughPin({ x: lo, y }, { x: hi, y }, wire.net) || clashes(true, y, lo, hi, gap))) continue;
      const segments = [];
      for (const { end, lane } of picks) {
        if (end.driver) {
          edge(segments, end.point, { x: lane, y: end.point.y });
          edge(segments, { x: lane, y: end.point.y }, { x: lane, y });
        } else {
          edge(segments, { x: lane, y }, { x: lane, y: end.point.y });
          edge(segments, { x: lane, y: end.point.y }, end.point);
        }
      }
      edge(segments, { x: lo, y }, { x: hi, y });
      return segments;
    }
    return null;
  };

  // Deterministic routing order: feedback last, then the nets with fewer ends,
  // then by name. The order decides which net keeps the middle lane, and it
  // never depends on the order the backend listed the nets in.
  const order = [...scene.wires].sort((a, b) => {
    if (Boolean(a.feedback) !== Boolean(b.feedback)) return a.feedback ? 1 : -1;
    const ends = (wire) => wire.drivers.length + wire.consumers.length;
    return ends(a) - ends(b) || (a.net < b.net ? -1 : a.net > b.net ? 1 : 0);
  });

  const routed = new Map();
  for (const wire of order) {
    const direction = wire.drivers.length === 0 ? 'undriven' : wire.drivers.length > 1 ? 'multi' : wire.consumers.length === 0 ? 'dangling' : 'flow';
    // A driver that feeds several consumers is thicker, so the eye follows the
    // fan-out even on a one-bit net.
    const weight = direction === 'multi' ? 'multi' : wire.drivers.length === 1 && wire.consumers.length > 1 ? 'fanout' : 'single';
    const ends = wire.drivers.length + wire.consumers.length;
    let segments = null;
    if (ends === 0) segments = [];
    else if (wire.drivers.length === 0 || wire.consumers.length === 0) {
      // One end only: a stub out of the pin, drawn dashed or plain by weight.
      segments = [];
      for (const point of wire.drivers) edge(segments, point, { x: point.x + STUB, y: point.y });
      for (const point of wire.consumers) edge(segments, { x: point.x - STUB, y: point.y }, point);
    } else if (!wire.feedback) {
      for (const x of trunkCandidates(wire)) {
        const candidate = trunkAt(wire, x);
        if (fits(candidate, LANE, wire.net)) {
          segments = candidate;
          break;
        }
      }
    }
    // No clear trunk, or a wire that closes a loop: drop into the channel. The
    // first pass keeps the full lane spacing, the second accepts any gap rather
    // than draw two wires on one line, and the last one is a best effort that
    // still explains itself (the drawing shows why).
    if (!segments) segments = channelRun(wire, LANE) ?? channelRun(wire, 1) ?? channelRun(wire, 0);
    if (!segments) {
      const { after, before } = span(wire);
      segments = trunkAt(wire, Math.round((after + before) / 2));
    }
    claim(segments);
    routed.set(wire, { net: wire.net, width: wire.width, dataType: wire.dataType, bus: wire.bus, direction, weight, feedback: Boolean(wire.feedback), segments });
  }
  return fitToRoutes(scene, scene.wires.map((wire) => routed.get(wire)));
}

// A dragged box enlarges the drawing, but only `routes` sees the moved pins:
// the channel drops below whatever the boxes are now. Growing the scene here
// keeps the viewBox equal to what is drawn, so neither a wire nor an unconnected
// box is ever clipped, without the page having to recompute geometry of its
// own. It is a mutation of the scene, not a pure function: every call only ever
// grows the extent.
function fitToRoutes(scene, routed) {
  let right = 0;
  let bottom = 0;
  for (const symbol of scene.symbols ?? []) {
    right = Math.max(right, symbol.x + symbol.width);
    bottom = Math.max(bottom, symbol.y + symbol.height);
  }
  for (const row of scene.rows ?? []) {
    right = Math.max(right, row.x + ROW_WIDTH);
    bottom = Math.max(bottom, row.y + ROW_HEIGHT);
  }
  for (const entry of routed) {
    for (const [from, to] of entry.segments) {
      right = Math.max(right, from.x, to.x);
      bottom = Math.max(bottom, from.y, to.y);
    }
  }
  scene.width = Math.max(scene.width, right + MARGIN);
  scene.height = Math.max(scene.height, bottom + MARGIN);
  return routed;
}

// The page gets one global; the extension host (src/preview.js) requires the
// same file, so the variant key that picks a target graph is one function, not
// two copies that could drift.
const api = { buildScene, routes, domainKey, domainLabel, domainSummary, variantKey };
if (typeof module === 'object' && module && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.LiveSchematicScene = api;
})();
