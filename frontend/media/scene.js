// Scene builder and wire routing, loaded by the preview page as one plain
// script. Everything is wrapped so the page gets exactly one global and no
// variables leak: `buildScene(graph, options)` turns a backend module graph into
// the schematic model, `routes(scene)` routes every net.
//
// This is the single copy of the conversion: the tests and the page load the
// same file, so what is tested is what is packaged.
(function () {
'use strict';

const GRID = 8;
const PHASE = 4;
const MARGIN = 32;
const COLUMN_STEP = 312;
const SYMBOL_WIDTH = 176;
const PIN_TOP = 44;
const PIN_ROW = 16;
const SYMBOL_GAP = 16;
const ROW_WIDTH = 128;
const ROW_HEIGHT = 24;
const STUB = 12;
const ALIGN_WINDOW = SYMBOL_GAP + PIN_ROW * 4;

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const byCanonical = (a, b) => {
  const order = byName(a, b);
  if (order) return order;
  const aKey = JSON.stringify(a);
  const bKey = JSON.stringify(b);
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
};
const widthOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
// Automatic and saved rectangles share one phase grid: every left edge and top
// is 4 + 8n. Saved points snap to the nearest such coordinate and stay hard
// constraints afterwards.
const snapPhase = (value) => PHASE + Math.round((value - PHASE) / GRID) * GRID;
const phaseUp = (value) => PHASE + Math.ceil((value - PHASE) / GRID) * GRID;

// Logic block frames: an expanded block is padded around its members and has
// a title band above them. Every size below is a multiple of the grid and the
// padding leaves a frame's top-left on the same 4+8n phase as a symbol.
const FRAME_PAD = 8;
const FRAME_TITLE = 24;
const FRAME_TOP = FRAME_PAD + FRAME_TITLE;
const EMPTY_BLOCK_WIDTH = SYMBOL_WIDTH;
const EMPTY_BLOCK_HEIGHT = FRAME_TOP;
const DEFAULT_BLOCK_X = PHASE + Math.ceil((MARGIN - PHASE) / GRID) * GRID;
const DEFAULT_BLOCK_Y = DEFAULT_BLOCK_X;
const sceneMeta = new WeakMap();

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
  // that end drives or consumes it. Sort by name (and content for duplicate
  // names) so the wire order never follows the backend array order.
  const nets = [];
  const netByName = new Map();
  const rawNets = [...(graph.nets ?? [])].sort(byCanonical);
  for (const raw of rawNets) {
    const net = {
      name: raw.name,
      dataType: raw.data_type,
      width: widthOf(raw.bit_width),
      bus: typeof raw.bit_width === 'number' && raw.bit_width > 1,
      source: raw.source ?? null,
      endpoints: (raw.endpoints ?? []).map((endpoint, index) => {
        if (!ENDPOINT_ROLES.includes(endpoint.role)) unknown(`net ${raw.name} endpoint ${index} (${endpoint.instance})`, 'role', endpoint.role);
        return { instance: endpoint.instance, port: endpoint.port || null, role: endpoint.role, driver: endpoint.role === 'driver' };
      }),
    };
    nets.push(net);
    if (!netByName.has(net.name)) netByName.set(net.name, net);
  }

  // Module ports: rows on the left (inputs) and right (outputs) edges.
  const ports = [...(graph.ports ?? [])].sort(byCanonical).map((raw) => {
    if (!PORT_DIRECTIONS.includes(raw.direction)) unknown(`port ${raw.name}`, 'direction', raw.direction);
    return { name: raw.name, direction: raw.direction, width: widthOf(raw.bit_width), net: raw.name, source: raw.source ?? null };
  });

  // Instances, with the pins their endpoint rows name. A port that appears on
  // two nets is reported and keeps its first net.
  const instances = (graph.instances ?? [])
    .map((raw, index) => ({ raw, index, name: raw.name, target: raw.target ?? null, parameters: raw.parameters ?? {}, source: raw.source ?? null, pins: new Map() }))
    .sort((a, b) => {
      const order = byCanonical(a.raw, b.raw);
      return order || a.index - b.index;
    });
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
  }).sort((a, b) => {
    const order = byCanonical(a.raw, b.raw);
    return order || a.index - b.index;
  });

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
      // what they connect to. Pins use a canonical descending port-name order,
      // never the order the backend listed the nets in. A port's width is the
      // width of its net.
      pins = known
        ? [...instance.pins.values()]
          .sort((a, b) => byName(b, a))
          .map((pin) => ({ name: pin.name, direction: pin.direction, net: pin.net, width: netByName.get(pin.net)?.width ?? null }))
        : [];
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
      source: port.source,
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
  const xOf = (column) => MARGIN + PHASE + ROW_WIDTH + COLUMN_STEP - SYMBOL_WIDTH + (column - 1) * COLUMN_STEP;
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const pointOf = (key) => {
    const point = fixed[key];
    return point && Number.isFinite(point.x) && Number.isFinite(point.y)
      ? { x: snapPhase(point.x), y: snapPhase(point.y) }
      : null;
  };
  // Pin rows are needed before placement: vertical alignment follows the real
  // row of the pin a data edge connects to.
  for (const symbol of symbols) {
    symbol.inPins = symbol.pins.filter((pin) => pin.direction !== 'output');
    symbol.outPins = symbol.pins.filter((pin) => pin.direction === 'output');
    symbol.inPins.forEach((pin, index) => {
      pin.dx = 0;
      pin.dy = PIN_TOP + index * PIN_ROW;
    });
    symbol.controls = symbol.controls.map((control, index) => ({ ...control, dx: 0, dy: PIN_TOP + (symbol.inPins.length + index) * PIN_ROW }));
    symbol.outPins.forEach((pin, index) => {
      pin.dx = symbol.width ?? SYMBOL_WIDTH;
      pin.dy = PIN_TOP + index * PIN_ROW;
    });
  }
  for (const row of rows) {
    row.width2 = ROW_WIDTH;
    row.height = ROW_HEIGHT;
  }
  rows.sort((a, b) => (a.direction === b.direction ? byName(a, b) : a.direction === 'input' ? -1 : 1));
  // Logic block ownership and hierarchy are parsed before placement so the
  // automatic layout treats blocks as hard constraints. Boundary pins give
  // every block its reserved collapsed-card height up front.
  const blockMeta = parseLogicBlocks({ problems }, graph, symbols, rows, nets, feedbackNets);
  for (const block of blockMeta.blocks) block.cardReserve = boundaryPinsOf(blockMeta, block).cardHeight;

  // Cross-layer data edges between symbols. Control pins are deliberately not
  // here, and an edge inside one SCC is feedback rather than a column relation.
  const dataEdges = [];
  const neighbors = new Map(symbols.map((symbol) => [symbol.key, new Set()]));
  const incident = new Map(symbols.map((symbol) => [symbol.key, []]));
  for (const pair of pairs) {
    const from = symbolByKey.get(pair.driver);
    const to = symbolByKey.get(pair.consumer);
    if (!from || !to || from.layer === to.layer) continue;
    const fromPin = from.outPins.find((pin) => pin.net === pair.net);
    const toPin = to.inPins.find((pin) => pin.net === pair.net);
    if (!fromPin || !toPin) continue;
    const edge = { from, to, fromPin, toPin, net: pair.net };
    dataEdges.push(edge);
    neighbors.get(from.key).add(to.key);
    neighbors.get(to.key).add(from.key);
    incident.get(from.key).push(edge);
    incident.get(to.key).push(edge);
  }

  // Barycentre sweeps, left to right and right to left, put each layer in an
  // order that follows its neighbours. Ties keep the previous order, and then
  // the key, so the geometry does not depend on the backend's array order.
  const layerNumbers = [...new Set(symbols.map((symbol) => symbol.layer))].sort((a, b) => a - b);
  const orders = new Map(layerNumbers.map((layer) => [layer, symbols.filter((symbol) => symbol.layer === layer)]));
  const position = new Map();
  const reindex = (layer, list) => {
    orders.set(layer, list);
    list.forEach((symbol, index) => position.set(symbol.key, index));
  };
  for (const layer of layerNumbers) reindex(layer, orders.get(layer).slice());
  const reorder = (direction) => {
    let changed = false;
    const sequence = direction > 0 ? layerNumbers : [...layerNumbers].reverse();
    for (const layer of sequence) {
      const current = orders.get(layer);
      const scored = current.map((symbol, index) => {
        const scores = [...neighbors.get(symbol.key)]
          .filter((key) => (direction > 0 ? symbolByKey.get(key).layer < layer : symbolByKey.get(key).layer > layer))
          .sort()
          .map((key) => position.get(key));
        return { symbol, index, score: scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : index };
      });
      scored.sort((a, b) => a.score - b.score || a.index - b.index || (a.symbol.key < b.symbol.key ? -1 : a.symbol.key > b.symbol.key ? 1 : 0));
      if (scored.some((entry, index) => entry.symbol !== current[index])) {
        reindex(layer, scored.map((entry) => entry.symbol));
        changed = true;
      }
    }
    return changed;
  };
  for (let pass = 0; pass < 2; ++pass) {
    const forward = reorder(1);
    const backward = reorder(-1);
    if (!forward && !backward) break;
  }

  const fixedBoxes = [];
  const taken = [];
  for (const symbol of symbols) {
    symbol.width = SYMBOL_WIDTH;
    const inputs = symbol.inPins.length + symbol.controls.length;
    const outputs = symbol.outPins.length;
    // A block with enables keeps one extra row for the badge, so the badge
    // never sits on a pin or a label.
    const height = PIN_TOP + Math.max(inputs, outputs, 1) * PIN_ROW + 12 + (symbol.enables.length ? 18 : 0);
    // Round up to the grid so every box height is a multiple of 8 and its
    // bottom stays on the phase grid.
    symbol.height = Math.ceil(height / GRID) * GRID;
    const at = pointOf(symbol.key);
    if (at) {
      const box = { key: symbol.key, x: at.x, y: at.y, w: symbol.width, h: symbol.height };
      fixedBoxes.push(box);
      taken.push(box);
    }
  }
  for (const row of rows) {
    const at = pointOf(row.key);
    if (at) {
      const box = { key: row.key, x: at.x, y: at.y, w: ROW_WIDTH, h: ROW_HEIGHT };
      fixedBoxes.push(box);
      taken.push(box);
    }
  }
  // Automatic nodes start at the first phase coordinate below the margin and
  // every collision step stays on that grid.
  const nodeTop = phaseUp(MARGIN);
  // Rank automatic symbols inside their column by the y-span of every net,
  // including port rows and every pin of a shared tree. A high fan-out net
  // spans once, not once per symbol pair. Insertion moves keep the current
  // order as the starting point; fixed boxes, columns, layers, the phase grid
  // and the 16 px gap are hard constraints.
  let rowRight = xOf(1);
  const boxOfSymbol = new Map(symbols.map((symbol) => {
    const at = pointOf(symbol.key);
    const box = { x: at ? at.x : xOf(symbol.layer), w: symbol.width, h: symbol.height };
    rowRight = Math.max(rowRight, box.x + box.w);
    return [symbol.key, box];
  }));
  rowRight = Math.max(rowRight, xOf(1)) + GRID * 12;
  const fixedKeys = new Set(fixedBoxes.map((box) => box.key));
  const fixedPlaced = fixedBoxes.map((box) => ({ ...box }));
  const slotIn = (placed, x, w, h, own) => {
    let y = nodeTop;
    for (;;) {
      const box = { x, y, w, h };
      const hit = placed.find((other) => other.key !== own && overlaps(box, other));
      if (!hit) return y;
      y = phaseUp(hit.y + hit.h + SYMBOL_GAP);
    }
  };
  const spanScore = (order) => {
    const fixedRowKeys = new Set(rows.filter((row) => pointOf(row.key)).map((row) => row.key));
    const placed = fixedPlaced.slice();
    const yByKey = new Map(fixedPlaced.map((box) => [box.key, box.y]));
    for (let index = 0; index < layerNumbers.length; ++index) {
      for (const symbol of order[index]) {
        if (fixedKeys.has(symbol.key)) continue;
        const box = boxOfSymbol.get(symbol.key);
        const y = slotIn(placed, box.x, box.w, box.h, symbol.key);
        yByKey.set(symbol.key, y);
        placed.push({ key: symbol.key, x: box.x, y, w: box.w, h: box.h });
      }
    }
    // Auto rows follow the same target and collision rules as the real layout,
    // using the candidate symbol anchors above and keeping fixed rows put.
    const rowTaken = [];
    for (const symbol of symbols) {
      const box = boxOfSymbol.get(symbol.key);
      const y = yByKey.get(symbol.key);
      rowTaken.push({ key: symbol.key, x: box.x, y, w: box.w, h: box.h });
    }
    for (const box of fixedPlaced) {
      if (fixedRowKeys.has(box.key)) rowTaken.push(box);
    }
    for (const direction of ['input', 'output']) {
      const pending = rows
        .filter((row) => row.direction === direction && !fixedKeys.has(row.key))
        .map((row) => {
          const pinYs = [];
          for (const symbol of symbols) {
            for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
              if (pin.net === row.net) pinYs.push(yByKey.get(symbol.key) + pin.dy);
            }
          }
          pinYs.sort((a, b) => a - b);
          const target = pinYs.length
            ? snapPhase(pinYs[Math.floor((pinYs.length - 1) / 2)] - ROW_HEIGHT / 2)
            : nodeTop;
          return { row, target };
        });
      pending.sort((a, b) => a.target - b.target
        || byName(a.row, b.row)
        || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0));
      for (const { row, target } of pending) {
        const x = direction === 'input' ? MARGIN + PHASE : rowRight;
        let y = Math.max(nodeTop, target);
        for (;;) {
          const box = { x, y, w: ROW_WIDTH, h: ROW_HEIGHT };
          const hit = rowTaken.find((other) => other.key !== row.key
            && box.x < other.x + other.w && other.x < box.x + box.w
            && y + box.h + SYMBOL_GAP > other.y && y < other.y + other.h + SYMBOL_GAP);
          if (!hit) break;
          y = phaseUp(hit.y + hit.h + SYMBOL_GAP);
        }
        yByKey.set(row.key, y);
        rowTaken.push({ key: row.key, x, y, w: ROW_WIDTH, h: ROW_HEIGHT });
      }
    }
    const spans = new Map();
    const add = (net, y) => {
      if (!net) return;
      const range = spans.get(net);
      if (!range) spans.set(net, [y, y]);
      else if (y < range[0]) range[0] = y;
      else if (y > range[1]) range[1] = y;
    };
    for (const symbol of symbols) {
      const y = yByKey.get(symbol.key);
      for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) add(pin.net, y + pin.dy);
    }
    for (const row of rows) add(row.net, yByKey.get(row.key) + ROW_HEIGHT / 2);
    let total = 0;
    for (const [low, high] of spans.values()) total += high - low;
    return total;
  };
  const orderKey = (order) => order.map((list) => list.map((symbol) => symbol.key).join('\u0000')).join('\u0001');
  let spanOrders = layerNumbers.map((layer) => orders.get(layer).slice());
  let spanBest = spanScore(spanOrders);
  for (let step = 0; step < 100; ++step) {
    let best = null;
    for (let index = 0; index < layerNumbers.length; ++index) {
      const list = spanOrders[index];
      for (let from = 0; from < list.length; ++from) {
        if (fixedKeys.has(list[from].key)) continue;
        const without = list.slice(0, from).concat(list.slice(from + 1));
        for (let to = 0; to < list.length; ++to) {
          if (to === from) continue;
          const candidate = without.slice();
          candidate.splice(to, 0, list[from]);
          const trial = spanOrders.slice();
          trial[index] = candidate;
          const score = spanScore(trial);
          if (score >= spanBest) continue;
          if (!best || score < best.score || (score === best.score && orderKey(trial) < best.key)) {
            best = { score, trial, key: orderKey(trial) };
          }
        }
      }
    }
    if (!best) break;
    spanOrders = best.trial;
    spanBest = best.score;
  }
  for (let index = 0; index < layerNumbers.length; ++index) reindex(layerNumbers[index], spanOrders[index]);
  let rightmost = MARGIN;
  if (blockMeta.blocks.length) {
    for (const symbol of symbols) {
      const at = pointOf(symbol.key);
      symbol.x = at ? at.x : xOf(symbol.layer);
      if (at) symbol.y = at.y;
    }
    const symbolRight = symbols.reduce((max, symbol) => Math.max(max, symbol.x + symbol.width), MARGIN);
    const rightX = Math.max(symbolRight, xOf(1)) + GRID * 12;
    placeLogicBlocks({
      meta: blockMeta,
      symbols,
      rows,
      options,
      pointOf,
      xOf,
      nodeTop,
      orders,
      layerNumbers,
      rightX,
    });
    for (const symbol of symbols) rightmost = Math.max(rightmost, symbol.x + symbol.width);
    for (const row of rows) rightmost = Math.max(rightmost, row.x + ROW_WIDTH);
  } else {
  const freeSlot = (x, w, h, own) => {
    let y = nodeTop;
    for (;;) {
      const box = { x, y, w, h };
      const hit = taken.find((other) => other.key !== own && overlaps(box, other));
      if (!hit) return { x, y };
      y = phaseUp(hit.y + hit.h + SYMBOL_GAP);
    }
  };
  for (const layer of layerNumbers) {
    for (const symbol of orders.get(layer)) {
      const x = xOf(symbol.layer);
      symbol.anchor = freeSlot(x, symbol.width, symbol.height, symbol.key);
      const at = pointOf(symbol.key);
      symbol.x = at ? at.x : symbol.anchor.x;
      symbol.y = at ? at.y : symbol.anchor.y;
      if (!at) taken.push({ key: symbol.key, x: symbol.x, y: symbol.y, w: symbol.width, h: symbol.height });
    }
  }
  const anchorY = new Map(symbols.map((symbol) => [symbol.key, symbol.y]));

  // Align connected pins vertically in one bounded pass. A data edge wants its
  // two endpoint pins on one line, so the target y is the neighbour's pin row
  // plus the offset between their rows; fan-in/fan-out use the median target.
  // Each automatic symbol has two candidates, its current anchor and that
  // target. A fixed neighbour is an exact reference; a free one only pulls
  // inside ALIGN_WINDOW, so a chain cannot walk a column away from its anchor.
  // Symbols are tried one by one in layer and order, and a candidate is only
  // accepted when it needs no push from a fixed box or the preceding symbol.
  const clearY = (symbol, y) => {
    for (;;) {
      const box = { x: symbol.x, y, w: symbol.width, h: symbol.height };
      const hits = fixedBoxes.filter((other) => overlaps(box, other));
      if (!hits.length) return y;
      y = Math.max(...hits.map((other) => other.y + other.h)) + SYMBOL_GAP;
    }
  };
  const fixedNeighbor = new Set();
  for (const edge of dataEdges) {
    if (Boolean(pointOf(edge.from.key)) !== Boolean(pointOf(edge.to.key))) {
      fixedNeighbor.add((pointOf(edge.from.key) ? edge.to : edge.from).key);
    }
  }
  for (const layer of layerNumbers) {
    let previous = null;
    for (const symbol of orders.get(layer)) {
      if (pointOf(symbol.key)) continue;
      const targets = [];
      for (const edge of incident.get(symbol.key)) {
        const other = edge.from === symbol ? edge.to : edge.from;
        const otherPin = edge.from === symbol ? edge.toPin : edge.fromPin;
        const ownPin = edge.from === symbol ? edge.fromPin : edge.toPin;
        targets.push(other.y + otherPin.dy - ownPin.dy);
      }
      const anchor = anchorY.get(symbol.key);
      const candidates = [];
      if (targets.length) {
        targets.sort((a, b) => a - b);
        let target = targets[Math.floor((targets.length - 1) / 2)];
        if (!fixedNeighbor.has(symbol.key)) {
          target = Math.min(Math.max(target, anchor - ALIGN_WINDOW), anchor + ALIGN_WINDOW);
        }
        candidates.push(target);
      }
      candidates.push(anchor);
      const lowerBound = (candidate) => Math.max(candidate, nodeTop, previous ? previous.y + previous.height + SYMBOL_GAP : nodeTop);
      let y = null;
      for (const candidate of candidates) {
        const place = lowerBound(candidate);
        if (place === Math.max(candidate, nodeTop) && clearY(symbol, place) === place) {
          y = place;
          break;
        }
      }
      if (y === null) y = clearY(symbol, lowerBound(anchor));
      symbol.y = y;
      previous = symbol;
    }
  }

  for (const symbol of symbols) if (!pointOf(symbol.key)) symbol.anchor = { x: symbol.x, y: symbol.y };

  for (const symbol of symbols) rightmost = Math.max(rightmost, symbol.x + symbol.width);
  // Leave a full 12-track corridor between the last symbol column and output
  // port rows so every 8 px pin escape has room before reaching the boundary.
  const rightX = Math.max(rightmost, xOf(1)) + GRID * 12;
  taken.length = 0;
  for (const symbol of symbols) taken.push({ key: symbol.key, x: symbol.x, y: symbol.y, w: symbol.width, h: symbol.height });
  for (const row of rows) {
    const at = pointOf(row.key);
    if (at) {
      row.x = at.x;
      row.y = at.y;
      row.anchor = freeSlot(row.direction === 'input' ? MARGIN + PHASE : rightX, ROW_WIDTH, ROW_HEIGHT, row.key);
      taken.push({ key: row.key, x: at.x, y: at.y, w: ROW_WIDTH, h: ROW_HEIGHT });
    }
  }
  // Automatic port rows line up with the median y of the symbol pins they
  // connect to. Inputs and outputs keep their sides and are placed top-down
  // in target order; any occupied box pushes the row down by the global gap.
  const rowAt = (x, target, own) => {
    let y = Math.max(nodeTop, target);
    for (;;) {
      const box = { x, y, w: ROW_WIDTH, h: ROW_HEIGHT };
      const hit = taken.find((other) => other.key !== own
        && box.x < other.x + other.w && other.x < box.x + box.w
        && y + box.h + SYMBOL_GAP > other.y && y < other.y + other.h + SYMBOL_GAP);
      if (!hit) return { x, y };
      y = phaseUp(hit.y + hit.h + SYMBOL_GAP);
    }
  };
  for (const direction of ['input', 'output']) {
    const pending = rows
      .filter((row) => row.direction === direction && !pointOf(row.key))
      .map((row) => {
        const pinYs = [];
        for (const symbol of symbols) {
          for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
            if (pin.net === row.net) pinYs.push(symbol.y + pin.dy);
          }
        }
        pinYs.sort((a, b) => a - b);
        const target = pinYs.length
          ? snapPhase(pinYs[Math.floor((pinYs.length - 1) / 2)] - ROW_HEIGHT / 2)
          : nodeTop;
        return { row, target };
      });
    pending.sort((a, b) => a.target - b.target
      || byName(a.row, b.row)
      || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0));
    for (const { row, target } of pending) {
      const x = direction === 'input' ? MARGIN + PHASE : rightX;
      row.anchor = rowAt(x, target, row.key);
      row.x = row.anchor.x;
      row.y = row.anchor.y;
      taken.push({ key: row.key, x: row.x, y: row.y, w: ROW_WIDTH, h: ROW_HEIGHT });
    }
  }
  for (const row of rows) rightmost = Math.max(rightmost, row.x + ROW_WIDTH);
  for (const row of rows) if (!pointOf(row.key)) row.anchor = { x: row.x, y: row.y };
  }
  let bottom = MARGIN * 2;
  for (const symbol of symbols) bottom = Math.max(bottom, symbol.y + symbol.height);
  for (const row of rows) bottom = Math.max(bottom, row.y + row.height);
  // Feedback nets route after every other net, so the canvas keeps a bottom
  // margin for their detours.
  if (feedbackNets.size) bottom += MARGIN;

  // A point is relative to the symbol so a moved symbol keeps its wires.
  for (const symbol of symbols) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      pin.point = { x: symbol.x + pin.dx, y: symbol.y + pin.dy };
    }
    symbol.pointOf = (pin) => ({ x: symbol.x + pin.dx, y: symbol.y + pin.dy });
  }
  for (const row of rows) row.point = { x: row.direction === 'input' ? row.x + ROW_WIDTH : row.x, y: row.y + ROW_HEIGHT / 2 };

  // Wires: one per net that reaches a drawn pin or row. A net with a dependency
  // inside one component carries a real loop, so it is marked `feedback` and
  // routed after the other nets.
  const wires = [];
  for (const net of nets) {
    const wire = { net: net.name, width: net.width, dataType: net.dataType, bus: net.bus, source: net.source, feedback: feedbackNets.has(net.name), drivers: [], consumers: [] };
    for (const symbol of symbols) {
      for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
        if (pin.net !== net.name) continue;
        (pin.direction === 'output' ? wire.drivers : wire.consumers).push(pin.point);
      }
    }
    for (const row of rows) if (row.net === net.name) wire[row.direction === 'input' ? 'drivers' : 'consumers'].push(row.point);
    if (wire.drivers.length || wire.consumers.length) wires.push(wire);
  }

  const built = {
    name: graph.name ?? null,
    parameters: graph.parameters ?? {},
    source: graph.source ?? null,
    symbols,
    rows,
    wires,
    problems,
    logicBlocks: [],
    allSymbols: symbols,
    pointOf: (symbol, pin) => ({ x: symbol.x + pin.dx, y: symbol.y + pin.dy }),
    width: rightmost + MARGIN,
    height: bottom + MARGIN,
  };
  setupLogicBlocks(built, graph, options, nets, feedbackNets, symbols, rows, blockMeta);
  return built;
}

// ---- logic blocks ----------------------------------------------------
// A logic block is a named group of instances, function blocks and child
// logic blocks. The graph owns the membership; the layout only stores whether
// a block is collapsed and the card/placeholder position of a collapsed or
// empty block. Every block keeps its recursive member symbols, a frame that
// encloses them and, while collapsed, the boundary pins of the nets crossing
// its outline.

function setupLogicBlocks(scene, graph, options, nets, feedbackNets, allSymbols, rows, parsedMeta) {
  scene.allSymbols = allSymbols;
  const meta = parsedMeta ?? parseLogicBlocks(scene, graph, allSymbols, rows, nets, feedbackNets);
  sceneMeta.set(scene, meta);
  scene.logicBlocks = meta.blocks;
  for (const symbol of allSymbols) symbol.logicBlockId = meta.ownerOfSymbol.get(symbol.key) ?? null;
  if (!meta.blocks.length) return;
  applyLayoutEntries(scene, options.logicBlocks);
  syncScene(scene);
}

function parseLogicBlocks(scene, graph, allSymbols, rows, nets, feedbackNets) {
  const problems = scene.problems;
  const rawList = Array.isArray(graph.logic_blocks) ? graph.logic_blocks : [];
  const blocks = [];
  const blockById = new Map();
  const rawMembers = new Map();
  const rawParentById = new Map();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') {
      problems.push('logic_blocks: entry is not an object');
      continue;
    }
    if (!Number.isInteger(raw.id)) {
      problems.push(`logic block ${JSON.stringify(raw.name ?? null)} has invalid id ${JSON.stringify(raw.id)}`);
      continue;
    }
    const key = String(raw.id);
    if (blockById.has(key)) {
      problems.push(`duplicate logic block id ${raw.id}`);
      continue;
    }
    if (typeof raw.name !== 'string') problems.push(`logic block ${raw.id} has invalid name ${JSON.stringify(raw.name)}`);
    const block = {
      key: `logicBlock:${raw.id}`,
      kind: 'logicBlock',
      id: raw.id,
      name: typeof raw.name === 'string' ? raw.name : String(raw.name ?? ''),
      parentId: null,
      children: [],
      members: Array.isArray(raw.members)
        ? raw.members.filter((member) => member && typeof member === 'object').map((member) => ({ kind: member.kind, name: member.name }))
        : [],
      collapsed: false,
      hidden: false,
      empty: true,
      x: undefined,
      y: undefined,
      width: 0,
      height: 0,
      frame: { x: 0, y: 0, width: 0, height: 0 },
      pins: [],
      inPins: [],
      outPins: [],
      controls: [],
      symbolKeys: [],
    };
    blocks.push(block);
    blockById.set(key, block);
    rawMembers.set(block.key, Array.isArray(raw.members) ? raw.members : []);
    rawParentById.set(block.key, raw.parent_id ?? null);
  }
  blocks.sort((a, b) => a.id - b.id);
  for (const block of blocks) {
    const rawParent = rawParentById.get(block.key);
    if (rawParent === null || rawParent === undefined) continue;
    if (!Number.isInteger(rawParent)) {
      problems.push(`logic block ${block.name} has invalid parent ${JSON.stringify(rawParent)}`);
      continue;
    }
    if (rawParent === block.id) {
      problems.push(`logic block ${block.name} is its own parent`);
      continue;
    }
    if (!blockById.has(String(rawParent))) {
      problems.push(`logic block ${block.name} names unknown parent ${rawParent}`);
      continue;
    }
    block.parentId = rawParent;
  }
  // A cyclic parent chain would recurse forever: break it at the block that
  // closes the cycle, report it, and keep the rest of the tree intact.
  for (const block of blocks) {
    const seen = new Set();
    let current = block;
    while (current && current.parentId !== null) {
      if (seen.has(current.key)) {
        problems.push(`logic block ${block.name} has a cyclic parent chain`);
        current.parentId = null;
        break;
      }
      seen.add(current.key);
      const parent = blockById.get(String(current.parentId));
      if (!parent) {
        problems.push(`logic block ${block.name} names unknown parent ${current.parentId}`);
        current.parentId = null;
        break;
      }
      current = parent;
    }
  }
  const childrenOf = new Map(blocks.map((block) => [block.key, []]));
  for (const block of blocks) {
    if (block.parentId === null) continue;
    childrenOf.get(String(blockById.get(String(block.parentId)).key)).push(block);
  }
  for (const list of childrenOf.values()) list.sort((a, b) => a.id - b.id);
  for (const block of blocks) {
    block.parent_id = block.parentId;
    block.children = childrenOf.get(block.key).map((child) => child.id);
  }
  const roots = blocks.filter((block) => block.parentId === null);

  const symbolByKindName = new Map();
  for (const symbol of allSymbols) {
    const key = `${symbol.kind}\u0000${symbol.name}`;
    if (!symbolByKindName.has(key)) symbolByKindName.set(key, []);
    symbolByKindName.get(key).push(symbol);
  }
  const directSymbolsOf = new Map(blocks.map((block) => [block.key, []]));
  const ownerOfSymbol = new Map();
  for (const block of blocks) {
    for (const member of rawMembers.get(block.key) ?? []) {
      if (!member || typeof member !== 'object') {
        problems.push(`logic block ${block.name}: invalid member`);
        continue;
      }
      const { kind, name } = member;
      if (kind === 'instance' || kind === 'block') {
        const symbol = (symbolByKindName.get(`${kind}\u0000${name}`) ?? [])[0];
        if (!symbol) {
          problems.push(`logic block ${block.name}: unknown member ${kind} ${JSON.stringify(name)}`);
          continue;
        }
        const owned = ownerOfSymbol.get(symbol.key);
        if (owned !== undefined && owned !== block.id) {
          problems.push(`logic block ${block.name}: member ${kind} ${name} is already in logic block ${blockById.get(String(owned)).name}`);
          continue;
        }
        if (owned === block.id) continue;
        ownerOfSymbol.set(symbol.key, block.id);
        directSymbolsOf.get(block.key).push(symbol);
      } else if (kind === 'logic_block') {
        const target = blocks.find((candidate) => candidate !== block && candidate.name === name)
          ?? blocks.find((candidate) => candidate !== block && String(candidate.id) === String(name))
          ?? null;
        if (!target) {
          if (block.name === name || String(block.id) === String(name)) {
            problems.push(`logic block ${block.name}: cannot contain itself`);
          } else {
            problems.push(`logic block ${block.name}: unknown member logic_block ${JSON.stringify(name)}`);
          }
        }
      } else {
        problems.push(`logic block ${block.name}: unknown member kind ${JSON.stringify(kind)}`);
      }
    }
  }
  for (const block of blocks) {
    const symbols = directSymbolsOf.get(block.key);
    symbols.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    block.empty = symbols.length === 0 && childrenOf.get(block.key).length === 0;
  }

  const descendantSymbolsOf = new Map();
  const subtreeBlocksOf = new Map();
  const collect = (block) => {
    if (descendantSymbolsOf.has(block.key)) return;
    const symbols = directSymbolsOf.get(block.key).slice();
    const subtree = [block];
    for (const child of childrenOf.get(block.key)) {
      collect(child);
      symbols.push(...descendantSymbolsOf.get(child.key));
      subtree.push(...subtreeBlocksOf.get(child.key));
    }
    symbols.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    descendantSymbolsOf.set(block.key, symbols);
    subtreeBlocksOf.set(block.key, subtree);
    block.symbolKeys = symbols.map((symbol) => symbol.key);
  };
  for (const block of blocks) collect(block);

  const depthOf = new Map();
  const markDepth = (block, depth) => {
    depthOf.set(block.key, depth);
    for (const child of childrenOf.get(block.key)) markDepth(child, depth + 1);
  };
  for (const root of roots) markDepth(root, 0);

  const netSymbolEndpoints = new Map();
  for (const symbol of allSymbols) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      if (pin.net === null || pin.net === undefined) continue;
      if (!netSymbolEndpoints.has(pin.net)) netSymbolEndpoints.set(pin.net, []);
      netSymbolEndpoints.get(pin.net).push({ symbol, driver: pin.direction === 'output' });
    }
  }
  const netRowEndpoints = new Map();
  for (const row of rows) {
    if (!netRowEndpoints.has(row.net)) netRowEndpoints.set(row.net, []);
    netRowEndpoints.get(row.net).push({ row, driver: row.direction === 'input' });
  }

  return {
    graph,
    blocks,
    blockById,
    roots,
    childrenOf,
    directSymbolsOf,
    descendantSymbolsOf,
    subtreeBlocksOf,
    ownerOfSymbol,
    depthOf,
    allSymbols,
    rows,
    nets,
    feedbackNets,
    netSymbolEndpoints,
    netRowEndpoints,
    savedEntries: new Set(),
  };
}

// Logic block aware placement. Blocks are resolved before any symbol moves so
// every automatic frame (or collapsed card / empty placeholder) reserves space
// up front: sibling blocks never intersect, and non-members and port rows stay
// outside a block. Blocks without fixed descendants are laid out locally and
// placed as rigid reserved boxes; blocks with fixed descendants keep those
// anchors and place their automatic members around them. Fixed symbols, rows
// and saved card positions are hard obstacles from the start.
function placeLogicBlocks({ meta, symbols, rows, options, pointOf, xOf, nodeTop, orders, layerNumbers, rightX }) {
  const layoutEntries = options.logicBlocks && typeof options.logicBlocks === 'object' && !Array.isArray(options.logicBlocks)
    ? options.logicBlocks
    : {};
  const entryOf = (block) => {
    const entry = layoutEntries[String(block.id)];
    return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
  };
  const fixedSymbol = new Map();
  for (const symbol of symbols) {
    const at = pointOf(symbol.key);
    if (at) fixedSymbol.set(symbol.key, at);
  }
  const fixedRows = new Map();
  for (const row of rows) {
    const at = pointOf(row.key);
    if (at) fixedRows.set(row.key, at);
  }
  const fixedBlockBox = new Map();
  for (const block of meta.blocks) {
    const entry = entryOf(block);
    if (!entry || !Number.isFinite(entry.x) || !Number.isFinite(entry.y)) continue;
    if (block.empty) {
      const collapsed = entry.collapsed === true;
      fixedBlockBox.set(block.key, {
        x: snapPhase(entry.x),
        y: snapPhase(entry.y),
        w: EMPTY_BLOCK_WIDTH,
        h: collapsed ? (block.cardReserve || EMPTY_BLOCK_HEIGHT) : EMPTY_BLOCK_HEIGHT,
      });
    } else if (entry.collapsed === true) {
      fixedBlockBox.set(block.key, {
        x: snapPhase(entry.x),
        y: snapPhase(entry.y),
        w: SYMBOL_WIDTH,
        h: block.cardReserve,
      });
    }
  }
  const autoEmptyX = xOf(1);
  const expandedLeft = new Map();
  const expandedWidth = new Map();
  const itemLeft = new Map();
  const itemRight = new Map();
  const horizontal = (block) => {
    if (expandedLeft.has(block.key)) return;
    if (block.empty) {
      const fixed = fixedBlockBox.get(block.key);
      const x = fixed ? fixed.x : autoEmptyX;
      expandedLeft.set(block.key, x);
      expandedWidth.set(block.key, EMPTY_BLOCK_WIDTH);
      itemLeft.set(block.key, x);
      itemRight.set(block.key, x + EMPTY_BLOCK_WIDTH);
      return;
    }
    let minLeft = Infinity;
    let maxRight = -Infinity;
    for (const symbol of meta.directSymbolsOf.get(block.key)) {
      minLeft = Math.min(minLeft, symbol.x);
      maxRight = Math.max(maxRight, symbol.x + symbol.width);
    }
    for (const child of meta.childrenOf.get(block.key)) {
      horizontal(child);
      minLeft = Math.min(minLeft, itemLeft.get(child.key));
      maxRight = Math.max(maxRight, itemRight.get(child.key));
    }
    const left = minLeft - FRAME_PAD;
    const width = maxRight - minLeft + FRAME_PAD * 2;
    expandedLeft.set(block.key, left);
    expandedWidth.set(block.key, width);
    let unionLeft = left;
    let unionRight = left + width;
    const fixed = fixedBlockBox.get(block.key);
    if (fixed) {
      unionLeft = Math.min(unionLeft, fixed.x);
      unionRight = Math.max(unionRight, fixed.x + fixed.w);
    }
    itemLeft.set(block.key, unionLeft);
    itemRight.set(block.key, unionRight);
  };
  for (const root of meta.roots) horizontal(root);

  const anchored = new Map();
  const determineAnchored = (block) => {
    if (anchored.has(block.key)) return anchored.get(block.key);
    if (block.empty) {
      anchored.set(block.key, false);
      return false;
    }
    let anchor = false;
    for (const symbol of meta.directSymbolsOf.get(block.key)) {
      if (fixedSymbol.has(symbol.key)) anchor = true;
    }
    for (const child of meta.childrenOf.get(block.key)) {
      if (determineAnchored(child)) anchor = true;
      if (fixedBlockBox.has(child.key)) anchor = true;
    }
    anchored.set(block.key, anchor);
    return anchor;
  };
  for (const root of meta.roots) determineAnchored(root);

  const rankOfSymbol = new Map();
  for (const layer of layerNumbers) {
    (orders.get(layer) ?? []).forEach((symbol, index) => {
      rankOfSymbol.set(symbol.key, { layer, index, key: symbol.key });
    });
  }
  const cmpRank = (a, b) => {
    if (a.layer !== b.layer) return a.layer < b.layer ? -1 : 1;
    if (a.index !== b.index) return a.index < b.index ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  };
  const blockRank = (block) => {
    let best = null;
    for (const key of block.symbolKeys) {
      const rank = rankOfSymbol.get(key);
      if (!rank) continue;
      if (!best || cmpRank(rank, best) < 0) best = rank;
    }
    return best ?? { layer: Infinity, index: block.id, key: `logicBlock:${block.id}` };
  };
  const itemKey = (block) => `logicFrame:${block.key}`;
  const emptyReserve = (block) => Math.max(EMPTY_BLOCK_HEIGHT, block.cardReserve || 0);
  const unionBoxes = (a, b) => {
    const left = Math.min(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const right = Math.max(a.x + a.w, b.x + b.w);
    const bottom = Math.max(a.y + a.h, b.y + b.h);
    return { x: left, y: top, w: right - left, h: bottom - top };
  };

  const taken = [];
  for (const symbol of symbols) {
    const at = fixedSymbol.get(symbol.key);
    if (!at) continue;
    taken.push({ key: symbol.key, x: at.x, y: at.y, w: symbol.width, h: symbol.height });
  }
  for (const row of rows) {
    const at = fixedRows.get(row.key);
    if (!at) continue;
    taken.push({ key: row.key, x: at.x, y: at.y, w: ROW_WIDTH, h: ROW_HEIGHT });
  }
  for (const [key, box] of fixedBlockBox) taken.push({ key: `logicFixed:${key}`, x: box.x, y: box.y, w: box.w, h: box.h });
  const collides = (box, other) => box.x < other.x + other.w && other.x < box.x + box.w
    && box.y + box.h + SYMBOL_GAP > other.y && other.y + other.h + SYMBOL_GAP > box.y;
  const slotFrom = (x, w, h, own, start) => {
    let y = start;
    for (;;) {
      const box = { x, y, w, h };
      let hit = null;
      for (const other of taken) {
        if (other.key === own) continue;
        if (collides(box, other)) {
          hit = other;
          break;
        }
      }
      if (!hit) return y;
      y = phaseUp(hit.y + hit.h + SYMBOL_GAP);
    }
  };
  const localUp = (value) => Math.ceil(value / GRID) * GRID;
  const compareItems = (a, b) => cmpRank(a.rank, b.rank) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  // A free block has no fixed descendants: its whole expanded footprint is
  // laid out relative to its frame top and translated to a free global slot.
  const freeLayouts = new Map();
  const layoutFree = (block) => {
    if (freeLayouts.has(block.key)) return freeLayouts.get(block.key);
    const items = [];
    for (const symbol of meta.directSymbolsOf.get(block.key)) {
      items.push({
        kind: 'symbol',
        key: symbol.key,
        symbol,
        x: symbol.x,
        w: symbol.width,
        h: symbol.height,
        rank: rankOfSymbol.get(symbol.key) ?? { layer: Infinity, index: block.id, key: symbol.key },
      });
    }
    for (const child of meta.childrenOf.get(block.key)) {
      if (child.empty) {
        items.push({
          kind: 'empty',
          key: itemKey(child),
          block: child,
          x: autoEmptyX,
          w: EMPTY_BLOCK_WIDTH,
          h: emptyReserve(child),
          rank: blockRank(child),
        });
      } else {
        const layout = layoutFree(child);
        items.push({
          kind: 'block',
          key: itemKey(child),
          block: child,
          x: expandedLeft.get(child.key),
          w: expandedWidth.get(child.key),
          h: layout.height,
          rank: blockRank(child),
        });
      }
    }
    items.sort(compareItems);
    const placedBoxes = [];
    for (const item of items) {
      let y = FRAME_TOP;
      for (;;) {
        const box = { x: item.x, y, w: item.w, h: item.h };
        const hit = placedBoxes.find((other) => collides(box, other));
        if (!hit) break;
        y = localUp(hit.y + hit.h + SYMBOL_GAP);
      }
      item.y = y;
      placedBoxes.push({ x: item.x, y, w: item.w, h: item.h });
    }
    let bottom = 0;
    for (const item of items) bottom = Math.max(bottom, item.y + item.h);
    const leaves = [];
    for (const item of items) {
      if (item.kind === 'symbol') {
        leaves.push({ kind: 'symbol', symbol: item.symbol, y: item.y });
      } else if (item.kind === 'empty') {
        leaves.push({ kind: 'empty', block: item.block, x: item.x, y: item.y });
      } else {
        const childLayout = freeLayouts.get(item.block.key);
        for (const leaf of childLayout.leaves) leaves.push({ ...leaf, y: leaf.y + item.y });
      }
    }
    const layout = { height: Math.max(bottom + FRAME_PAD, block.cardReserve || 0), leaves };
    freeLayouts.set(block.key, layout);
    return layout;
  };
  const translateFree = (block, frameTop, layout) => {
    for (const leaf of layout.leaves) {
      if (leaf.kind === 'symbol') {
        leaf.symbol.y = frameTop + leaf.y;
        leaf.symbol.anchor = { x: leaf.symbol.x, y: leaf.symbol.y };
      } else {
        leaf.block.x = leaf.x;
        leaf.block.y = frameTop + leaf.y;
      }
    }
  };

  // A block with fixed descendants keeps the fixed anchors in place and places
  // every automatic member around them, then reserves the frame that encloses
  // both fixed and automatic boxes.
  const itemBoxes = new Map();
  const layoutAnchored = (block) => {
    if (itemBoxes.has(block.key)) return itemBoxes.get(block.key);
    const boxes = [];
    const children = meta.childrenOf.get(block.key).map((child) => ({ child, rank: blockRank(child) }));
    children.sort((a, b) => cmpRank(a.rank, b.rank) || a.child.id - b.child.id);
    for (const { child } of children) {
      if (child.empty) {
        const fixed = fixedBlockBox.get(child.key);
        if (fixed) {
          boxes.push({ x: fixed.x, y: fixed.y, w: fixed.w, h: fixed.h });
        } else {
          const h = emptyReserve(child);
          const y = slotFrom(autoEmptyX, EMPTY_BLOCK_WIDTH, h, itemKey(child), nodeTop);
          child.x = autoEmptyX;
          child.y = y;
          taken.push({ key: itemKey(child), x: autoEmptyX, y, w: EMPTY_BLOCK_WIDTH, h });
          boxes.push({ x: autoEmptyX, y, w: EMPTY_BLOCK_WIDTH, h });
        }
      } else if (anchored.get(child.key)) {
        boxes.push(layoutAnchored(child));
      } else {
        const layout = layoutFree(child);
        const y = slotFrom(expandedLeft.get(child.key), expandedWidth.get(child.key), layout.height, itemKey(child), nodeTop);
        translateFree(child, y, layout);
        const frame = { x: expandedLeft.get(child.key), y, w: expandedWidth.get(child.key), h: layout.height };
        taken.push({ key: itemKey(child), x: frame.x, y: frame.y, w: frame.w, h: frame.h });
        const fixed = fixedBlockBox.get(child.key);
        const item = fixed ? unionBoxes(frame, fixed) : frame;
        itemBoxes.set(child.key, item);
        boxes.push(item);
      }
    }
    const direct = meta.directSymbolsOf.get(block.key).map((symbol) => ({
      symbol,
      rank: rankOfSymbol.get(symbol.key) ?? { layer: Infinity, index: block.id, key: symbol.key },
    }));
    direct.sort((a, b) => cmpRank(a.rank, b.rank) || (a.symbol.key < b.symbol.key ? -1 : a.symbol.key > b.symbol.key ? 1 : 0));
    for (const { symbol } of direct) {
      const fixed = fixedSymbol.get(symbol.key);
      if (fixed) {
        boxes.push({ x: fixed.x, y: fixed.y, w: symbol.width, h: symbol.height });
      } else {
        const y = slotFrom(symbol.x, symbol.width, symbol.height, symbol.key, nodeTop);
        symbol.y = y;
        symbol.anchor = { x: symbol.x, y };
        taken.push({ key: symbol.key, x: symbol.x, y, w: symbol.width, h: symbol.height });
        boxes.push({ x: symbol.x, y, w: symbol.width, h: symbol.height });
      }
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const box of boxes) {
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.w);
      maxY = Math.max(maxY, box.y + box.h);
    }
    const frame = {
      x: minX - FRAME_PAD,
      y: minY - FRAME_TOP,
      w: maxX - minX + FRAME_PAD * 2,
      h: Math.max(maxY - minY + FRAME_TOP + FRAME_PAD, block.cardReserve || 0),
    };
    taken.push({ key: itemKey(block), x: frame.x, y: frame.y, w: frame.w, h: frame.h });
    const fixed = fixedBlockBox.get(block.key);
    const item = fixed ? unionBoxes(frame, fixed) : frame;
    itemBoxes.set(block.key, item);
    return item;
  };

  const anchoredRoots = meta.roots
    .filter((block) => !block.empty && anchored.get(block.key))
    .sort((a, b) => cmpRank(blockRank(a), blockRank(b)) || a.id - b.id);
  for (const block of anchoredRoots) layoutAnchored(block);

  const rootItems = [];
  for (const symbol of symbols) {
    if (meta.ownerOfSymbol.has(symbol.key) || fixedSymbol.has(symbol.key)) continue;
    rootItems.push({
      kind: 'symbol',
      key: symbol.key,
      symbol,
      x: symbol.x,
      w: symbol.width,
      h: symbol.height,
      rank: rankOfSymbol.get(symbol.key) ?? { layer: Infinity, index: 0, key: symbol.key },
    });
  }
  for (const block of meta.roots) {
    if (block.empty) {
      if (fixedBlockBox.has(block.key)) continue;
      rootItems.push({
        kind: 'empty',
        key: itemKey(block),
        block,
        x: autoEmptyX,
        w: EMPTY_BLOCK_WIDTH,
        h: emptyReserve(block),
        rank: blockRank(block),
      });
      continue;
    }
    if (anchored.get(block.key)) continue;
    const layout = layoutFree(block);
    rootItems.push({
      kind: 'block',
      key: itemKey(block),
      block,
      layout,
      x: expandedLeft.get(block.key),
      w: expandedWidth.get(block.key),
      h: layout.height,
      rank: blockRank(block),
    });
  }
  rootItems.sort(compareItems);
  const rootFrameTop = phaseUp(MARGIN - FRAME_TOP);
  for (const item of rootItems) {
    if (item.kind === 'symbol') {
      const y = slotFrom(item.x, item.w, item.h, item.key, nodeTop);
      item.symbol.y = y;
      item.symbol.anchor = { x: item.x, y };
      taken.push({ key: item.key, x: item.x, y, w: item.w, h: item.h });
    } else if (item.kind === 'empty') {
      const y = slotFrom(item.x, item.w, item.h, item.key, nodeTop);
      item.block.x = item.x;
      item.block.y = y;
      taken.push({ key: item.key, x: item.x, y, w: item.w, h: item.h });
    } else {
      const y = slotFrom(item.x, item.w, item.h, item.key, rootFrameTop);
      translateFree(item.block, y, item.layout);
      taken.push({ key: item.key, x: item.x, y, w: item.w, h: item.h });
    }
  }

  for (const row of rows) {
    const at = fixedRows.get(row.key);
    if (!at) continue;
    row.x = at.x;
    row.y = at.y;
    const anchorX = row.direction === 'input' ? MARGIN + PHASE : rightX;
    row.anchor = { x: anchorX, y: slotFrom(anchorX, ROW_WIDTH, ROW_HEIGHT, row.key, nodeTop) };
  }
  for (const direction of ['input', 'output']) {
    const pending = rows
      .filter((row) => row.direction === direction && !fixedRows.has(row.key))
      .map((row) => {
        const pinYs = [];
        for (const symbol of symbols) {
          for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
            if (pin.net === row.net) pinYs.push(symbol.y + pin.dy);
          }
        }
        pinYs.sort((a, b) => a - b);
        const target = pinYs.length
          ? snapPhase(pinYs[Math.floor((pinYs.length - 1) / 2)] - ROW_HEIGHT / 2)
          : nodeTop;
        return { row, target };
      });
    pending.sort((a, b) => a.target - b.target
      || byName(a.row, b.row)
      || (a.row.key < b.row.key ? -1 : a.row.key > b.row.key ? 1 : 0));
    for (const { row, target } of pending) {
      const x = direction === 'input' ? MARGIN + PHASE : rightX;
      const y = slotFrom(x, ROW_WIDTH, ROW_HEIGHT, row.key, Math.max(nodeTop, target));
      row.x = x;
      row.y = y;
      row.anchor = { x, y };
      taken.push({ key: row.key, x, y, w: ROW_WIDTH, h: ROW_HEIGHT });
    }
  }
  for (const symbol of symbols) if (!symbol.anchor) symbol.anchor = { x: symbol.x, y: symbol.y };
  for (const row of rows) if (!row.anchor) row.anchor = { x: row.x, y: row.y };
}

function applyLayoutEntries(scene, entries) {
  const meta = sceneMeta.get(scene);
  if (!meta) return;
  const layout = entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {};
  for (const block of meta.blocks) {
    const entry = layout[String(block.id)];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      block.collapsed = false;
      continue;
    }
    block.collapsed = entry.collapsed === true;
    meta.savedEntries.add(block.key);
    if (Number.isFinite(entry.x) && Number.isFinite(entry.y)) {
      block.x = snapPhase(entry.x);
      block.y = snapPhase(entry.y);
    }
  }
}

function boundaryPinsOf(meta, block) {
  const inside = new Set(meta.descendantSymbolsOf.get(block.key));
  const inputs = [];
  const outputs = [];
  for (const net of meta.nets) {
    let insideDriver = false;
    let insideConsumer = false;
    let outsideDriver = false;
    let outsideConsumer = false;
    for (const endpoint of meta.netSymbolEndpoints.get(net.name) ?? []) {
      if (inside.has(endpoint.symbol)) {
        if (endpoint.driver) insideDriver = true;
        else insideConsumer = true;
      } else if (endpoint.driver) outsideDriver = true;
      else outsideConsumer = true;
    }
    for (const endpoint of meta.netRowEndpoints.get(net.name) ?? []) {
      if (endpoint.driver) outsideDriver = true;
      else outsideConsumer = true;
    }
    if (outsideDriver && insideConsumer) inputs.push(net);
    if (insideDriver && outsideConsumer) outputs.push(net);
  }
  inputs.sort(byName);
  outputs.sort(byName);
  const inPins = inputs.map((net, index) => ({
    name: net.name,
    direction: 'input',
    net: net.name,
    width: net.width,
    dx: 0,
    dy: PIN_TOP + index * PIN_ROW,
  }));
  const outPins = outputs.map((net, index) => ({
    name: net.name,
    direction: 'output',
    net: net.name,
    width: net.width,
    dx: SYMBOL_WIDTH,
    dy: PIN_TOP + index * PIN_ROW,
  }));
  return {
    inPins,
    outPins,
    pins: [...inPins, ...outPins],
    cardHeight: Math.ceil((PIN_TOP + Math.max(inPins.length, outPins.length, 1) * PIN_ROW + 12) / GRID) * GRID,
  };
}

function computeBlockPins(meta, block) {
  if (!block.collapsed) {
    block.inPins = [];
    block.outPins = [];
    block.pins = [];
    block.controls = [];
    block.cardHeight = 0;
    return;
  }
  const boundary = boundaryPinsOf(meta, block);
  block.inPins = boundary.inPins;
  block.outPins = boundary.outPins;
  block.pins = boundary.pins;
  block.controls = [];
  block.cardHeight = boundary.cardHeight;
}

// Recompute everything that depends on folding or on moved boxes: which
// members are hidden, each block's frame or card box, its boundary pins, the
// visible symbols and the wires between the visible endpoints.
function syncScene(scene) {
  const meta = sceneMeta.get(scene);
  if (!meta || !meta.blocks.length) return;
  const markHidden = (block, ancestorCollapsed) => {
    block.hidden = ancestorCollapsed;
    const collapsedHere = ancestorCollapsed || block.collapsed;
    for (const child of meta.childrenOf.get(block.key)) markHidden(child, collapsedHere);
  };
  for (const root of meta.roots) markHidden(root, false);
  for (const block of meta.blocks) computeBlockPins(meta, block);

  const ordered = meta.blocks.slice().sort((a, b) => (meta.depthOf.get(b.key) - meta.depthOf.get(a.key)) || a.id - b.id);
  for (const block of ordered) {
    if (block.empty) {
      if (!Number.isFinite(block.x) || !Number.isFinite(block.y)) {
        block.x = DEFAULT_BLOCK_X;
        block.y = DEFAULT_BLOCK_Y;
      }
      block.frame = { x: block.x, y: block.y, width: EMPTY_BLOCK_WIDTH, height: EMPTY_BLOCK_HEIGHT };
    } else {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const addBox = (x, y, width, height) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + width);
        maxY = Math.max(maxY, y + height);
      };
      for (const symbol of meta.directSymbolsOf.get(block.key)) addBox(symbol.x, symbol.y, symbol.width, symbol.height);
      for (const child of meta.childrenOf.get(block.key)) addBox(child.x, child.y, child.width, child.height);
      if (!Number.isFinite(minX)) {
        const x = Number.isFinite(block.x) ? block.x : DEFAULT_BLOCK_X;
        const y = Number.isFinite(block.y) ? block.y : DEFAULT_BLOCK_Y;
        addBox(x, y, EMPTY_BLOCK_WIDTH, EMPTY_BLOCK_HEIGHT);
      }
      block.frame = {
        x: minX - FRAME_PAD,
        y: minY - FRAME_TOP,
        width: maxX - minX + FRAME_PAD * 2,
        height: maxY - minY + FRAME_TOP + FRAME_PAD,
      };
    }
    if (block.collapsed) {
      if (!Number.isFinite(block.x) || !Number.isFinite(block.y)) {
        block.x = block.frame.x;
        block.y = block.frame.y;
      }
      block.width = SYMBOL_WIDTH;
      block.height = block.cardHeight || Math.ceil((PIN_TOP + PIN_ROW + 12) / GRID) * GRID;
    } else if (block.empty) {
      block.width = EMPTY_BLOCK_WIDTH;
      block.height = EMPTY_BLOCK_HEIGHT;
    } else {
      block.x = block.frame.x;
      block.y = block.frame.y;
      block.width = block.frame.width;
      block.height = block.frame.height;
    }
  }

  const visible = [];
  for (const symbol of meta.allSymbols) {
    const ownerId = meta.ownerOfSymbol.get(symbol.key);
    const owner = ownerId === undefined ? null : meta.blockById.get(String(ownerId)) ?? null;
    const hidden = Boolean(owner && (owner.hidden || owner.collapsed));
    symbol.hidden = hidden;
    if (!hidden) visible.push(symbol);
  }
  scene.symbols = visible;

  for (const symbol of meta.allSymbols) {
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      pin.point = { x: symbol.x + pin.dx, y: symbol.y + pin.dy };
    }
  }
  for (const block of meta.blocks) {
    for (const pin of [...block.inPins, ...block.outPins]) {
      pin.point = { x: block.x + pin.dx, y: block.y + pin.dy };
    }
  }
  for (const row of meta.rows) row.point = { x: row.direction === 'input' ? row.x + ROW_WIDTH : row.x, y: row.y + ROW_HEIGHT / 2 };

  const visibleBlocks = meta.blocks.filter((block) => !block.hidden && block.collapsed);
  const wires = [];
  for (const net of meta.nets) {
    const wire = {
      net: net.name,
      width: net.width,
      dataType: net.dataType,
      bus: net.bus,
      source: net.source,
      feedback: meta.feedbackNets.has(net.name),
      drivers: [],
      consumers: [],
    };
    for (const symbol of scene.symbols) {
      for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
        if (pin.net !== net.name) continue;
        (pin.direction === 'output' ? wire.drivers : wire.consumers).push({ x: symbol.x + pin.dx, y: symbol.y + pin.dy });
      }
    }
    for (const block of visibleBlocks) {
      for (const pin of block.pins) {
        if (pin.net !== net.name) continue;
        (pin.direction === 'output' ? wire.drivers : wire.consumers).push({ x: block.x + pin.dx, y: block.y + pin.dy });
      }
    }
    for (const row of meta.rows) {
      if (row.net !== net.name) continue;
      const point = { x: row.direction === 'input' ? row.x + ROW_WIDTH : row.x, y: row.y + ROW_HEIGHT / 2 };
      (row.direction === 'input' ? wire.drivers : wire.consumers).push(point);
    }
    if (wire.drivers.length || wire.consumers.length) wires.push(wire);
  }
  scene.wires = wires;

  let right = 0;
  let bottom = 0;
  for (const symbol of scene.symbols) {
    right = Math.max(right, symbol.x + symbol.width);
    bottom = Math.max(bottom, symbol.y + symbol.height);
  }
  for (const row of meta.rows) {
    right = Math.max(right, row.x + row.width2);
    bottom = Math.max(bottom, row.y + row.height);
  }
  for (const block of meta.blocks) {
    if (block.hidden) continue;
    right = Math.max(right, block.x + block.width);
    bottom = Math.max(bottom, block.y + block.height);
  }
  scene.width = Math.max(scene.width, right + MARGIN);
  scene.height = Math.max(scene.height, bottom + MARGIN);
}

function blockSubtree(scene, id) {
  const meta = sceneMeta.get(scene);
  const block = meta ? meta.blockById.get(String(id)) : null;
  if (!block) return { symbols: [], blocks: [] };
  return {
    symbols: meta.descendantSymbolsOf.get(block.key).slice(),
    blocks: meta.subtreeBlocksOf.get(block.key).slice(),
  };
}

const boxOf = (item, widthKey = 'width', heightKey = 'height') => ({
  x: item.x,
  y: item.y,
  width: item[widthKey],
  height: item[heightKey],
});
const boxesIntersect = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// Move the overlapping same-level siblings of a grown block vertically by the
// smallest grid displacement, keeping the standard 16 px gap and preferring
// downward on a tie. Moving a sibling can grow its parent frame, which is then
// processed at the next level up.
function resolveOverlaps(scene, options = {}) {
  const meta = sceneMeta.get(scene);
  if (!meta || !meta.blocks.length) return { nodes: {}, logicBlocks: {} };
  syncScene(scene);
  const beforeNodes = new Map();
  for (const symbol of meta.allSymbols) beforeNodes.set(symbol.key, { x: symbol.x, y: symbol.y });
  for (const row of meta.rows) beforeNodes.set(row.key, { x: row.x, y: row.y });
  const beforeBlocks = new Map();
  for (const block of meta.blocks) beforeBlocks.set(block.key, { x: block.x, y: block.y });

  const parentOf = (block) => (block.parentId === null ? null : meta.blockById.get(String(block.parentId)) ?? null);
  const blockElement = (block) => ({ kind: 'block', key: block.key, item: block, box: () => boxOf(block) });
  const symbolElement = (symbol) => ({ kind: 'symbol', key: symbol.key, item: symbol, box: () => boxOf(symbol) });
  const rowElement = (row) => ({ kind: 'row', key: row.key, item: row, box: () => boxOf(row, 'width2', 'height') });
  const siblingsOf = (block) => {
    const parent = parentOf(block);
    const list = [];
    if (parent) {
      for (const child of meta.childrenOf.get(parent.key)) if (child !== block) list.push(blockElement(child));
      for (const symbol of meta.directSymbolsOf.get(parent.key)) list.push(symbolElement(symbol));
    } else {
      for (const root of meta.roots) if (root !== block) list.push(blockElement(root));
      for (const symbol of meta.allSymbols) if (meta.ownerOfSymbol.get(symbol.key) === undefined) list.push(symbolElement(symbol));
      for (const row of meta.rows) list.push(rowElement(row));
    }
    return list;
  };
  const validShift = (box, obstacles, dy) => {
    const y = box.y + dy;
    for (const other of obstacles) {
      if (!(box.x < other.x + other.width && other.x < box.x + box.width)) continue;
      if (!(y + box.height + SYMBOL_GAP <= other.y || y >= other.y + other.height + SYMBOL_GAP)) return false;
    }
    return true;
  };
  const minimalShift = (box, obstacles) => {
    for (let step = 1; step <= 10000; ++step) {
      const down = GRID * step;
      if (validShift(box, obstacles, down)) return down;
      const up = -GRID * step;
      if (validShift(box, obstacles, up)) return up;
    }
    return null;
  };
  const translateBlock = (block, dy) => {
    for (const symbol of meta.descendantSymbolsOf.get(block.key)) symbol.y += dy;
    for (const sub of meta.subtreeBlocksOf.get(block.key)) sub.y += dy;
  };
  const queue = [];
  const queued = new Set();
  const enqueue = (block) => {
    if (!block || block.hidden || queued.has(block.key)) return;
    queued.add(block.key);
    queue.push(block);
  };
  const enqueueAncestors = (block) => {
    for (let parent = parentOf(block); parent; parent = parentOf(parent)) enqueue(parent);
  };
  if (Array.isArray(options.blocks) && options.blocks.length) {
    for (const reference of options.blocks) {
      const id = reference && typeof reference === 'object' ? reference.id ?? reference : reference;
      const block = meta.blockById.get(String(id));
      if (!block) continue;
      enqueue(block);
      enqueueAncestors(block);
    }
  } else if (options.detect !== false) {
    for (const block of meta.blocks) {
      if (block.hidden) continue;
      const box = boxOf(block);
      if (siblingsOf(block).some((sibling) => boxesIntersect(box, sibling.box()))) {
        enqueue(block);
        enqueueAncestors(block);
      }
    }
  }
  while (queue.length) {
    queue.sort((a, b) => (meta.depthOf.get(b.key) - meta.depthOf.get(a.key)) || a.id - b.id);
    const block = queue.shift();
    queued.delete(block.key);
    if (block.hidden) continue;
    const parent = parentOf(block);
    const siblings = siblingsOf(block);
    siblings.sort((a, b) => {
      const boxA = a.box();
      const boxB = b.box();
      return (boxA.y - boxB.y) || (boxA.x - boxB.x) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });
    for (const sibling of siblings) {
      if (sibling.kind === 'block' && sibling.item.hidden) continue;
      const blockBox = boxOf(block);
      const siblingBox = sibling.box();
      if (!boxesIntersect(blockBox, siblingBox)) continue;
      const obstacles = [blockBox, ...siblings.filter((entry) => entry !== sibling).map((entry) => entry.box())];
      const dy = minimalShift(siblingBox, obstacles);
      if (!dy) continue;
      const parentBefore = parent ? { width: parent.frame.width, height: parent.frame.height } : null;
      if (sibling.kind === 'symbol') sibling.item.y += dy;
      else if (sibling.kind === 'row') sibling.item.y += dy;
      else translateBlock(sibling.item, dy);
      syncScene(scene);
      if (parent) {
        const parentNow = meta.blockById.get(String(parent.key));
        if (parentNow && (parentNow.frame.width > parentBefore.width || parentNow.frame.height > parentBefore.height)) enqueue(parentNow);
      }
    }
  }
  syncScene(scene);

  const nodes = {};
  for (const symbol of meta.allSymbols) {
    const before = beforeNodes.get(symbol.key);
    if (before && (before.x !== symbol.x || before.y !== symbol.y)) nodes[symbol.key] = { x: symbol.x, y: symbol.y };
  }
  for (const row of meta.rows) {
    const before = beforeNodes.get(row.key);
    if (before && (before.x !== row.x || before.y !== row.y)) nodes[row.key] = { x: row.x, y: row.y };
  }
  const logicBlocks = {};
  for (const block of meta.blocks) {
    const before = beforeBlocks.get(block.key);
    if (!before || (before.x === block.x && before.y === block.y)) continue;
    if (!block.collapsed && !block.empty && !meta.savedEntries.has(block.key)) continue;
    logicBlocks[String(block.id)] = { collapsed: block.collapsed, x: block.x, y: block.y };
  }
  return { nodes, logicBlocks };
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
const LANE = GRID;

// The point a pin is drawn at *now*, recomputed from the box it belongs to. A
// drag changes symbol.x/y (or row.x/y) and the wire must follow on the next
// route pass, so nothing here reads the `point` a scene was built with.
function pinPointOf(symbol, pin) {
  return { x: symbol.x + pin.dx, y: symbol.y + pin.dy };
}

// Obstacles a logic block contributes to routing. A collapsed card and an
// empty placeholder are solid boxes; an expanded frame leaves its interior
// open for the members' wires and only reserves the collapse button rectangle
// (drawn at block.width - 22, 4 with size 16 x 16 in the page), so a wire
// never covers that control without blocking the wide title band.
function blockRouteBoxes(blocks) {
  const boxes = [];
  for (const block of blocks ?? []) {
    if (block.hidden) continue;
    if (block.collapsed || block.empty) {
      boxes.push({ key: block.key, x: block.x, y: block.y, width: block.width, height: block.height });
    } else {
      boxes.push({ key: block.key, x: block.x + block.width - 22, y: block.y + 4, width: 16, height: 16 });
    }
  }
  return boxes;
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
  for (const block of scene.logicBlocks ?? []) {
    if (block.hidden || !block.collapsed) continue;
    for (const pin of [...block.inPins, ...block.outPins]) {
      const wire = pin.net === null ? null : wires.get(pin.net);
      if (!wire) continue;
      (pin.direction === 'output' ? wire.drivers : wire.consumers).push(pinPointOf(block, pin));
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
// and colour the page draws. `feedback` marks a wire that closes a loop; such
// nets route after the others.
//
// Two rules make the drawing readable, and both are checked before a route is
// accepted:
//
//   * no segment cuts through a symbol that is not one of its ends;
//   * two different nets never run along the same line. They may cross, and
//     the branches of one net may share their own segments, but a positive-length
//     collinear run means one wire is hidden under another.
//
// Every multi-terminal net is routed by the deterministic grid tree A* router
// on the 8 px grid. Nets are ordered feedback last, then by shortest horizontal
// span, then fewer ends, then by name, so the same graph always draws the same
// picture whatever order it arrived in.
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
  // A port row is an obstacle like a symbol: a route that cut through one would
  // be drawn over a label. Its own end is safe, because the edge is open and a
  // stub leaves the box outward.
  const boxes = [
    ...symbols.map((symbol) => ({ x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height })),
    ...blockRouteBoxes(scene.logicBlocks),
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
  for (const block of scene.logicBlocks ?? []) {
    if (block.hidden || !block.collapsed) continue;
    for (const pin of [...block.inPins, ...block.outPins]) {
      if (pin.net !== null) indexPin({ x: block.x + pin.dx, y: block.y + pin.dy }, pin.net);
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
  const claim = (segments, net) => {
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
      table.get(key).push({ at, lo, hi, net });
    }
  };
  // Is this run beside a claimed run of another net? Same line, or closer than
  // `gap`, counts when the two overlap; a claim further away does not. Only the
  // buckets the run can reach are visited. A net never clashes with its own
  // claims: its branches share their own runs, and its pin stubs are its own arms.
  const clashes = (horizontalRun, at, lo, hi, gap, net) => {
    const table = horizontalRun ? horizontal : vertical;
    const first = bucketOf(at - gap);
    const last = bucketOf(at + gap);
    for (let key = first; key <= last; key += 1) {
      const bucket = table.get(key);
      if (!bucket) continue;
      for (const lane of bucket) {
        if (lane.net === net) continue;
        if (Math.abs(lane.at - at) < gap && Math.min(hi, lane.hi) >= Math.max(lo, lane.lo)) return true;
      }
    }
    return false;
  };
  // Reserve every pin's exit before routing: a short arm from the pin to the
  // first 8 px grid coordinate outward. Another net may never draw over it (its
  // candidate claims would collide with the stub), while the net that owns the
  // pin shares the stub with its own route.
  for (const wire of scene.wires) {
    for (const point of wire.drivers) claim([[point, { x: point.x + STUB, y: point.y }]], wire.net);
    for (const point of wire.consumers) claim([[point, { x: point.x - STUB, y: point.y }]], wire.net);
  }
  const gridUp = (value) => Math.ceil(value / LANE) * LANE;
  const gridDown = (value) => Math.floor(value / LANE) * LANE;

  const edge = (segments, from, to) => {
    if (from.x === to.x && from.y === to.y) return;
    segments.push([from, to]);
  };

  // Every multi-terminal net is routed by deterministic A* on the same 8 px
  // grid. Pin coordinates stay exact: a driver leaves by a 12 px stub to the
  // right grid point, a consumer ends with a 12 px stub from the left grid
  // point into its pin, which also keeps the arrowhead approach horizontal.
  // A* grows one shared tree from the terminal grids, treating boxes, foreign
  // pins and foreign occupied intervals as obstacles, and coalesces collinear
  // steps into single segments.
  const gridTreeRoute = (wire) => {
    const endpoints = [
      ...wire.drivers.map((point) => ({ point, driver: true })),
      ...wire.consumers.map((point) => ({ point, driver: false })),
    ].map((terminal) => {
      const rawX = terminal.point.x + (terminal.driver ? STUB : -STUB);
      return {
        ...terminal,
        grid: { x: terminal.driver ? gridUp(rawX) : gridDown(rawX), y: terminal.point.y },
      };
    });
    if (!endpoints.length) return [];
    const driverStubs = [];
    const consumerStubs = [];
    for (const endpoint of endpoints) {
      const stub = endpoint.driver ? [endpoint.point, endpoint.grid] : [endpoint.grid, endpoint.point];
      if (!clear(stub) || throughPin(stub[0], stub[1], wire.net)
        || clashes(true, endpoint.point.y, Math.min(endpoint.point.x, endpoint.grid.x), Math.max(endpoint.point.x, endpoint.grid.x), 1, wire.net)) return null;
      (endpoint.driver ? driverStubs : consumerStubs).push(stub);
    }
    if (endpoints.length === 1) return [...driverStubs, ...consumerStubs];
    const pointXs = endpoints.map((entry) => entry.grid.x);
    const pointYs = endpoints.map((entry) => entry.grid.y);
    const boxMinX = Math.min(...boxes.map((box) => box.x));
    const boxMaxX = Math.max(...boxes.map((box) => box.x + box.width));
    const boxMinY = Math.min(...boxes.map((box) => box.y));
    const boxMaxY = Math.max(...boxes.map((box) => box.y + box.height));
    const dirsX = [-1, 0, 1, 0];
    const dirsY = [0, -1, 0, 1];

    const attempt = (margin) => {
      const left = gridDown(Math.min(...pointXs, boxMinX) - margin);
      const right = gridUp(Math.max(...pointXs, boxMaxX) + margin);
      const top = gridDown(Math.min(...pointYs, boxMinY) - margin);
      const bottom = gridUp(Math.max(...pointYs, boxMaxY) + margin);
      const width = (right - left) / GRID + 1;
      const height = (bottom - top) / GRID + 1;
      const cells = width * height;
      const stateCount = cells * 4;
      const cellOf = (point) => ((point.y - top) / GRID) * width + (point.x - left) / GRID;
      const pointOf = (cell) => {
        const ix = cell % width;
        return { x: left + ix * GRID, y: top + ((cell - ix) / width) * GRID };
      };
      const treeCells = new Uint8Array(cells);
      const treeList = [];
      const markTree = (cell) => {
        if (treeCells[cell]) return;
        treeCells[cell] = 1;
        treeList.push(cell);
      };
      const edgeBlocked = new Int8Array(stateCount).fill(-1);
      const gScore = new Float64Array(stateCount);
      const parent = new Int32Array(stateCount);
      const closed = new Uint8Array(stateCount);
      const distance = new Int32Array(cells);
      const queue = new Int32Array(cells);
      const heapS = [];
      const heapF = [];
      const push = (state, f) => {
        let index = heapS.length;
        heapS.push(state);
        heapF.push(f);
        while (index > 0) {
          const ancestor = (index - 1) >> 1;
          if (heapF[ancestor] <= f) break;
          heapS[index] = heapS[ancestor];
          heapF[index] = heapF[ancestor];
          index = ancestor;
        }
        heapS[index] = state;
        heapF[index] = f;
      };
      const pop = () => {
        const state = heapS[0];
        const lastState = heapS.pop();
        const lastF = heapF.pop();
        if (heapS.length) {
          let index = 0;
          while (index * 2 + 1 < heapS.length) {
            let child = index * 2 + 1;
            if (child + 1 < heapS.length && heapF[child + 1] < heapF[child]) child += 1;
            if (heapF[child] >= lastF) break;
            heapS[index] = heapS[child];
            heapF[index] = heapF[child];
            index = child;
          }
          heapS[index] = lastState;
          heapF[index] = lastF;
        }
        return state;
      };
      const blocked = (cell, ix, iy, dir) => {
        const slot = cell * 4 + dir;
        const cached = edgeBlocked[slot];
        if (cached !== -1) return cached === 1;
        const nx = ix + dirsX[dir];
        const ny = iy + dirsY[dir];
        const x = left + ix * GRID;
        const y = top + iy * GRID;
        const from = { x, y };
        const to = { x: x + dirsX[dir] * GRID, y: y + dirsY[dir] * GRID };
        const horizontal = dirsY[dir] === 0;
        const bad = !clear([from, to]) || throughPin(from, to, wire.net)
          || clashes(horizontal, horizontal ? y : x,
            horizontal ? Math.min(x, to.x) : Math.min(y, to.y),
            horizontal ? Math.max(x, to.x) : Math.max(y, to.y), 1, wire.net);
        const reverse = (dir + 2) & 3;
        const neighbor = ny * width + nx;
        edgeBlocked[slot] = bad ? 1 : 0;
        edgeBlocked[neighbor * 4 + reverse] = bad ? 1 : 0;
        return bad;
      };
      // Obstacle-free distance from the current shared tree, in grid steps.
      // It is both the A* lower bound and the Prim choice metric: the next
      // terminal to connect is the one nearest to anything already routed.
      const treeDistances = () => {
        distance.fill(-1);
        let head = 0;
        let tail = 0;
        for (const cell of treeList) {
          distance[cell] = 0;
          queue[tail++] = cell;
        }
        while (head < tail) {
          const cell = queue[head++];
          const nextDistance = distance[cell] + 1;
          const ix = cell % width;
          const iy = (cell - ix) / width;
          if (ix > 0 && distance[cell - 1] === -1) { distance[cell - 1] = nextDistance; queue[tail++] = cell - 1; }
          if (ix + 1 < width && distance[cell + 1] === -1) { distance[cell + 1] = nextDistance; queue[tail++] = cell + 1; }
          if (iy > 0 && distance[cell - width] === -1) { distance[cell - width] = nextDistance; queue[tail++] = cell - width; }
          if (iy + 1 < height && distance[cell + width] === -1) { distance[cell + width] = nextDistance; queue[tail++] = cell + width; }
        }
      };
      const connect = (startCell) => {
        if (treeCells[startCell]) return [startCell];
        gScore.fill(Infinity);
        parent.fill(-1);
        closed.fill(0);
        heapS.length = 0;
        heapF.length = 0;
        for (let dir = 0; dir < 4; dir += 1) {
          const state = startCell * 4 + dir;
          gScore[state] = 0;
          push(state, distance[startCell] * GRID);
        }
        let goal = -1;
        while (heapS.length) {
          const state = pop();
          if (closed[state]) continue;
          closed[state] = 1;
          const cell = state >> 2;
          if (treeCells[cell]) { goal = state; break; }
          const ix = cell % width;
          const iy = (cell - ix) / width;
          const dirNow = state & 3;
          const g = gScore[state];
          for (let dir = 0; dir < 4; dir += 1) {
            const nx = ix + dirsX[dir];
            const ny = iy + dirsY[dir];
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
            if (blocked(cell, ix, iy, dir)) continue;
            const nextCell = ny * width + nx;
            const nextState = nextCell * 4 + dir;
            if (closed[nextState]) continue;
            const nextG = g + GRID + (dir === dirNow ? 0 : GRID * 2);
            if (nextG >= gScore[nextState]) continue;
            gScore[nextState] = nextG;
            parent[nextState] = state;
            push(nextState, nextG + distance[nextCell] * GRID);
          }
        }
        if (goal === -1) return null;
        const path = [];
        for (let state = goal; state !== -1; state = parent[state]) path.push(state >> 2);
        path.reverse();
        return path;
      };

      const gridSegments = [];
      const appendRun = (from, to) => {
        if (from.x === to.x && from.y === to.y) return;
        const previous = gridSegments[gridSegments.length - 1];
        if (previous) {
          const [pFrom, pTo] = previous;
          if (pFrom.y === pTo.y && pTo.y === from.y && to.y === from.y
            && pTo.x === from.x && (pTo.x - pFrom.x) * (to.x - from.x) > 0) {
            previous[1] = to;
            return;
          }
          if (pFrom.x === pTo.x && pTo.x === from.x && to.x === from.x
            && pTo.y === from.y && (pTo.y - pFrom.y) * (to.y - from.y) > 0) {
            previous[1] = to;
            return;
          }
        }
        gridSegments.push([from, to]);
      };
      // A grid path can step back along a terminal's own stub. Drop only the
      // grid run covered by a stub on the same line: the stub still reaches
      // the pin and covers that span, so the drawn union is unchanged and no
      // same-net span is drawn twice.
      const trimStubs = (segments) => {
        const stubs = [...driverStubs, ...consumerStubs];
        const out = [];
        for (const [from, to] of segments) {
          const horizontal = from.y === to.y;
          const line = horizontal ? from.y : from.x;
          const lo = horizontal ? Math.min(from.x, to.x) : Math.min(from.y, to.y);
          const hi = horizontal ? Math.max(from.x, to.x) : Math.max(from.y, to.y);
          const cuts = stubs
            .filter(([a, b]) => (horizontal ? a.y === line && b.y === line : a.x === line && b.x === line))
            .map(([a, b]) => (horizontal
              ? [Math.min(a.x, b.x), Math.max(a.x, b.x)]
              : [Math.min(a.y, b.y), Math.max(a.y, b.y)]))
            .sort((a, b) => a[0] - b[0]);
          let cursor = lo;
          const pieces = [];
          for (const [c, d] of cuts) {
            if (d <= cursor || c >= hi) continue;
            if (c > cursor) pieces.push([cursor, c]);
            cursor = Math.max(cursor, d);
            if (cursor >= hi) break;
          }
          if (cursor < hi) pieces.push([cursor, hi]);
          for (const [a, b] of pieces) {
            out.push(horizontal ? [{ x: a, y: line }, { x: b, y: line }] : [{ x: line, y: a }, { x: line, y: b }]);
          }
        }
        return out;
      };
      // Ties are broken by grid coordinate and role, never by the order the
      // endpoints arrived in, so the selected order is stable across inputs.
      const endpointBefore = (a, b) => {
        if (a.grid.x !== b.grid.x) return a.grid.x < b.grid.x;
        if (a.grid.y !== b.grid.y) return a.grid.y < b.grid.y;
        if (a.driver !== b.driver) return a.driver;
        if (a.point.x !== b.point.x) return a.point.x < b.point.x;
        return a.point.y < b.point.y;
      };
      markTree(cellOf(endpoints[0].grid));
      const remaining = endpoints.slice(1);
      while (remaining.length) {
        treeDistances();
        let bestIndex = 0;
        let bestDistance = distance[cellOf(remaining[0].grid)];
        for (let index = 1; index < remaining.length; index += 1) {
          const value = distance[cellOf(remaining[index].grid)];
          if (value < bestDistance
            || (value === bestDistance && endpointBefore(remaining[index], remaining[bestIndex]))) {
            bestIndex = index;
            bestDistance = value;
          }
        }
        const endpoint = remaining.splice(bestIndex, 1)[0];
        const path = connect(cellOf(endpoint.grid));
        if (!path) return null;
        for (let step = 1; step < path.length; step += 1) appendRun(pointOf(path[step - 1]), pointOf(path[step]));
        for (const cell of path) markTree(cell);
      }
      return [...driverStubs, ...trimStubs(gridSegments), ...consumerStubs];
    };

    for (const margin of [32, 128, 512]) {
      const route = attempt(margin);
      if (route) return route;
    }
    return null;
  };

  // Deterministic routing order: feedback last, then the nets with the shortest
  // horizontal span (min consumer x - max driver x), then fewer ends, then by
  // name. The order decides which net claims shared space first, and it never
  // depends on the order the backend listed the nets in.
  const spanWidth = (wire) => {
    if (!wire.drivers.length || !wire.consumers.length) return Infinity;
    return Math.min(...wire.consumers.map((point) => point.x)) - Math.max(...wire.drivers.map((point) => point.x));
  };
  const order = [...scene.wires].sort((a, b) => {
    if (Boolean(a.feedback) !== Boolean(b.feedback)) return a.feedback ? 1 : -1;
    const spanA = spanWidth(a);
    const spanB = spanWidth(b);
    if (spanA !== spanB) return spanA < spanB ? -1 : 1;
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
    } else {
      // Every multi-terminal net uses the same 8 px A* tree router.
      segments = gridTreeRoute(wire);
    }
    if (!segments) throw new Error(`routes: net ${wire.net} has no clear route`);
    claim(segments, wire.net);
    routed.set(wire, { net: wire.net, width: wire.width, dataType: wire.dataType, bus: wire.bus, direction, weight, feedback: Boolean(wire.feedback), segments });
  }
  return fitToRoutes(scene, scene.wires.map((wire) => routed.get(wire)));
}

// A dragged box enlarges the drawing, but only `routes` sees the moved pins:
// the router detours around whatever the boxes are now. Growing the scene here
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
  for (const block of scene.logicBlocks ?? []) {
    if (block.hidden) continue;
    right = Math.max(right, block.x + block.width);
    bottom = Math.max(bottom, block.y + block.height);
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

// ---- route-aware layout recalculation -------------------------------
// buildLayout(graph, options) -> { scene, routes }
//
// Places and routes exactly as buildScene/routes do, then uses the actual
// routed geometry to try one automatic placement candidate. Each net's
// horizontal runs give a length-weighted trunk height; each automatic symbol
// or row takes the route-length-weighted median of the trunk heights its pins
// reach and moves its target inside ALIGN_WINDOW. Automatic nodes only change
// y (x, layer and size stay), and the candidate keeps the phase grid, the
// 16 px gap and fixed points as hard constraints. The candidate is routed at
// most once more and adopted only when its actual route score
// [wire length, bends, visual segments] is strictly better than the baseline
// and it does not send more nets through the global bottom channel; otherwise
// the baseline scene and routes are returned unchanged.
function weightedMedian(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const total = sorted.reduce((sum, pair) => sum + pair[1], 0);
  let seen = 0;
  for (const [value, weight] of sorted) {
    seen += weight;
    if (seen >= total / 2) return value;
  }
  return sorted[sorted.length - 1][0];
}

function segmentOverlap([from, to], [otherFrom, otherTo]) {
  const horizontal = from.y === to.y && otherFrom.y === otherTo.y && from.y === otherFrom.y;
  const vertical = from.x === to.x && otherFrom.x === otherTo.x && from.x === otherFrom.x;
  if (!horizontal && !vertical) return null;
  const axis = horizontal ? 'x' : 'y';
  return Math.min(Math.max(from[axis], to[axis]), Math.max(otherFrom[axis], otherTo[axis]))
    - Math.max(Math.min(from[axis], to[axis]), Math.min(otherFrom[axis], otherTo[axis]));
}

function visualSegments(segments) {
  let count = 0;
  let last = null;
  for (const [from, to] of segments) {
    if (from.x === to.x && from.y === to.y) continue;
    if (last) {
      const [previousFrom, previousTo] = last;
      const horizontal = previousFrom.y === previousTo.y && previousTo.y === from.y && to.y === from.y;
      const vertical = previousFrom.x === previousTo.x && previousTo.x === from.x && to.x === from.x;
      if ((horizontal || vertical) && previousTo.x === from.x && previousTo.y === from.y) {
        const axis = horizontal ? 'x' : 'y';
        if ((previousTo[axis] - previousFrom[axis]) * (to[axis] - from[axis]) > 0) {
          last = [previousFrom, to];
          continue;
        }
      }
    }
    count += 1;
    last = [from, to];
  }
  return count;
}

function routeScore(entries) {
  let wireLength = 0;
  let bends = 0;
  let segments = 0;
  for (const entry of entries) {
    for (const [from, to] of entry.segments) wireLength += Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
    const count = visualSegments(entry.segments);
    segments += count;
    bends += Math.max(0, count - 1);
  }
  return [wireLength, bends, segments];
}

function scoreBetter(candidate, baseline) {
  for (let index = 0; index < candidate.length; ++index) {
    if (candidate[index] !== baseline[index]) return candidate[index] < baseline[index];
  }
  return false;
}

function bottomRouteCount(scene, entries) {
  let floor = 0;
  for (const symbol of scene.symbols ?? []) floor = Math.max(floor, symbol.y + symbol.height);
  for (const row of scene.rows ?? []) floor = Math.max(floor, row.y + row.height);
  const threshold = floor + MARGIN;
  let count = 0;
  for (const entry of entries) {
    if (entry.segments.some(([from, to]) => from.y >= threshold || to.y >= threshold)) count += 1;
  }
  return count;
}

function layoutValid(scene, nodes) {
  const symbols = scene.symbols ?? [];
  const rows = scene.rows ?? [];
  const onPhase = (value) => Number.isInteger(value) && (((value - PHASE) % GRID) + GRID) % GRID === 0;
  for (const node of nodes) {
    const item = node.item;
    if (item.x !== node.x || (node.kind === 'symbol' ? item.width !== node.w || item.height !== node.h || item.layer !== node.layer : item.width2 !== node.w || item.height !== node.h)) return false;
  }
  for (const symbol of symbols) {
    if (!onPhase(symbol.x) || !onPhase(symbol.y) || symbol.width % GRID !== 0 || symbol.height % GRID !== 0) return false;
  }
  for (const row of rows) {
    if (!onPhase(row.x) || !onPhase(row.y) || row.width2 % GRID !== 0 || row.height % GRID !== 0) return false;
  }
  const boxes = [
    ...symbols.map((symbol) => ({ x: symbol.x, y: symbol.y, w: symbol.width, h: symbol.height })),
    ...rows.map((row) => ({ x: row.x, y: row.y, w: row.width2, h: row.height })),
  ];
  for (let i = 0; i < boxes.length; ++i) {
    for (let j = i + 1; j < boxes.length; ++j) {
      const a = boxes[i];
      const b = boxes[j];
      if (!(a.x < b.x + b.w && b.x < a.x + a.w)) continue;
      if (Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)) < SYMBOL_GAP) return false;
    }
  }
  return true;
}

// The block-aware placement contract, checked on a candidate layout after its
// frames have been synced: expanded frames enclose their members and visible
// child blocks, blocks never contain or cut non-members or rows, and unrelated
// blocks never intersect. With checkCards, room is also required for the card
// every block would draw if collapsed (and for empty placeholders).
function blockConstraintsHold(scene, { checkCards = false } = {}) {
  const meta = sceneMeta.get(scene);
  if (!meta || !meta.blocks.length) return true;
  const visibleBlocks = meta.blocks.filter((block) => !block.hidden);
  const visibleSymbols = scene.symbols ?? [];
  const symbolByKey = new Map(visibleSymbols.map((symbol) => [symbol.key, symbol]));
  const intersects = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
  const contains = (outer, inner) => outer.x <= inner.x && outer.y <= inner.y
    && outer.x + outer.width >= inner.x + inner.width
    && outer.y + outer.height >= inner.y + inner.height;
  const boxOfBlock = (block) => (block.collapsed || block.empty
    ? { x: block.x, y: block.y, width: block.width, height: block.height }
    : { x: block.frame.x, y: block.frame.y, width: block.frame.width, height: block.frame.height });
  const ancestorIds = (block) => {
    const result = [];
    let parent = block.parentId;
    while (parent !== null && parent !== undefined) {
      result.push(parent);
      const next = meta.blockById.get(String(parent));
      if (!next) break;
      parent = next.parentId;
    }
    return result;
  };
  const related = (a, b) => a === b || ancestorIds(a).includes(b.id) || ancestorIds(b).includes(a.id);
  for (const block of visibleBlocks) {
    const box = boxOfBlock(block);
    for (const symbol of visibleSymbols) {
      if (block.symbolKeys.includes(symbol.key)) continue;
      if (intersects(box, { x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height })) return false;
    }
    for (const row of meta.rows) {
      if (intersects(box, { x: row.x, y: row.y, width: row.width2, height: row.height })) return false;
    }
    if (!block.collapsed && !block.empty) {
      for (const key of block.symbolKeys) {
        const symbol = symbolByKey.get(key);
        if (!symbol) continue;
        if (!contains(box, { x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height })) return false;
      }
      for (const child of visibleBlocks) {
        if (child === block || !ancestorIds(child).includes(block.id)) continue;
        if (!contains(box, boxOfBlock(child))) return false;
      }
    }
  }
  for (let i = 0; i < visibleBlocks.length; i += 1) {
    for (let j = i + 1; j < visibleBlocks.length; j += 1) {
      const a = visibleBlocks[i];
      const b = visibleBlocks[j];
      if (related(a, b)) continue;
      if (intersects(boxOfBlock(a), boxOfBlock(b))) return false;
    }
  }
  if (checkCards) {
    const potential = new Map();
    for (const block of visibleBlocks) {
      let box;
      if (block.empty) {
        box = {
          x: block.x,
          y: block.y,
          width: SYMBOL_WIDTH,
          height: Math.max(block.height, block.cardReserve || block.height),
        };
      } else if (block.collapsed) {
        box = boxOfBlock(block);
      } else {
        box = {
          x: block.frame.x,
          y: block.frame.y,
          width: SYMBOL_WIDTH,
          height: Math.max(block.frame.height, block.cardReserve || block.frame.height),
        };
      }
      potential.set(block.key, box);
    }
    for (const block of visibleBlocks) {
      const box = potential.get(block.key);
      for (const symbol of visibleSymbols) {
        if (block.symbolKeys.includes(symbol.key)) continue;
        if (intersects(box, { x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height })) return false;
      }
      for (const row of meta.rows) {
        if (intersects(box, { x: row.x, y: row.y, width: row.width2, height: row.height })) return false;
      }
      for (const other of visibleBlocks) {
        if (related(block, other)) continue;
        if (intersects(box, boxOfBlock(other))) return false;
        if (intersects(box, potential.get(other.key))) return false;
      }
    }
  }
  return true;
}

function routeInvariantsHold(scene, entries) {
  const symbols = scene.symbols ?? [];
  const rows = scene.rows ?? [];
  if (!Array.isArray(entries) || entries.length !== (scene.wires ?? []).length) return false;
  const boxes = [
    ...symbols.map((symbol) => ({ kind: 'symbol', key: symbol.key, x: symbol.x, y: symbol.y, width: symbol.width, height: symbol.height })),
    ...rows.map((row) => ({ kind: 'row', key: row.key, x: row.x, y: row.y, width: row.width2, height: row.height })),
    ...blockRouteBoxes(scene.logicBlocks).map((box) => ({ kind: 'block', ...box })),
  ];
  for (let i = 0; i < entries.length; ++i) {
    const entry = entries[i];
    const ends = new Set(symbols.filter((symbol) => [...symbol.inPins, ...symbol.controls, ...symbol.outPins].some((pin) => pin.net === entry.net)).map((symbol) => symbol.key));
    const rowEnds = new Set(rows.filter((row) => row.net === entry.net).map((row) => row.key));
    for (const segment of entry.segments) {
      const [from, to] = segment;
      for (const box of boxes) {
        if (box.kind === 'symbol' && ends.has(box.key)) continue;
        if (box.kind === 'row' && rowEnds.has(box.key)) continue;
        if (crossesBox(from, to, box)) return false;
      }
    }
    for (let p = 0; p < entry.segments.length; ++p) {
      for (let q = p + 1; q < entry.segments.length; ++q) {
        const overlap = segmentOverlap(entry.segments[p], entry.segments[q]);
        if (overlap !== null && overlap > 0) return false;
      }
    }
    for (let j = i + 1; j < entries.length; ++j) {
      const other = entries[j];
      if (other.net === entry.net) continue;
      for (const segment of entry.segments) {
        for (const otherSegment of other.segments) {
          const overlap = segmentOverlap(segment, otherSegment);
          if (overlap !== null && overlap >= 0) return false;
        }
      }
    }
  }
  return true;
}

function buildLayout(graph, options = {}) {
  // Placement and route-aware adjustment are independent of folding: the
  // collapsed view only hides members and reroutes the boundary pins. Build
  // the unfolded scene first, then apply the stored folding and positions.
  const scene = buildScene(graph, { ...options, logicBlocks: {} });
  const meta = sceneMeta.get(scene);
  const hasLogic = Boolean(meta && meta.blocks.length);
  const hasBlockEntries = hasLogic && options.logicBlocks && typeof options.logicBlocks === 'object'
    && !Array.isArray(options.logicBlocks)
    && meta.blocks.some((block) => {
      const entry = options.logicBlocks[String(block.id)];
      return entry && typeof entry === 'object' && !Array.isArray(entry);
    });
  const finishNeedsRoute = hasBlockEntries || (Array.isArray(options.blocks) && options.blocks.length > 0);
  const finish = (routes) => {
    if (!hasLogic) return { scene, routes, updates: { nodes: {}, logicBlocks: {} } };
    applyLayoutEntries(scene, options.logicBlocks);
    syncScene(scene);
    const updates = Array.isArray(options.blocks) && options.blocks.length
      ? resolveOverlaps(scene, { blocks: options.blocks })
      : { nodes: {}, logicBlocks: {} };
    return { scene, routes: finishNeedsRoute ? api.routes(scene) : routes, updates };
  };
  const baseline = api.routes(scene);
  const baselineBottom = bottomRouteCount(scene, baseline);
  const fixedBlockPositions = hasLogic && meta.blocks.some((block) => {
    const entry = options.logicBlocks?.[String(block.id)];
    return entry && typeof entry === 'object' && Number.isFinite(entry.x) && Number.isFinite(entry.y)
      && (block.empty || entry.collapsed === true);
  });
  if (fixedBlockPositions) return finish(baseline);
  const fixed = options.fixed ?? {};
  const isFixed = (key) => {
    const point = fixed[key];
    return Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));
  };
  const routesByNet = new Map();
  for (const entry of baseline) {
    const horizontal = [];
    let length = 0;
    for (const [from, to] of entry.segments) {
      length += Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
      if (from.y === to.y) {
        const run = Math.abs(to.x - from.x);
        if (run > 0) horizontal.push([from.y, run]);
      }
    }
    const trunk = weightedMedian(horizontal);
    if (trunk !== null) routesByNet.set(entry.net, { trunk, length });
  }
  const nodes = [];
  for (const symbol of scene.symbols ?? []) {
    if (isFixed(symbol.key)) continue;
    const values = [];
    for (const pin of [...symbol.inPins, ...symbol.controls, ...symbol.outPins]) {
      if (pin.net === null || pin.net === undefined) continue;
      const stat = routesByNet.get(pin.net);
      if (!stat) continue;
      values.push([stat.trunk - pin.dy, stat.length || 1]);
    }
    nodes.push({ kind: 'symbol', item: symbol, key: symbol.key, x: symbol.x, y: symbol.y, w: symbol.width, h: symbol.height, layer: symbol.layer, target: weightedMedian(values) });
  }
  for (const row of scene.rows ?? []) {
    if (isFixed(row.key)) continue;
    const stat = routesByNet.get(row.net);
    nodes.push({ kind: 'row', item: row, key: row.key, x: row.x, y: row.y, w: row.width2, h: row.height, target: stat ? stat.trunk - row.height / 2 : null });
  }
  if (!nodes.length) return finish(baseline);
  const fixedBoxes = [];
  for (const symbol of scene.symbols ?? []) if (isFixed(symbol.key)) fixedBoxes.push({ x: symbol.x, y: symbol.y, w: symbol.width, h: symbol.height });
  for (const row of scene.rows ?? []) if (isFixed(row.key)) fixedBoxes.push({ x: row.x, y: row.y, w: row.width2, h: row.height });
  const top = phaseUp(MARGIN);
  for (const node of nodes) {
    let low = top;
    let high = Infinity;
    for (const box of fixedBoxes) {
      if (!(node.x < box.x + box.w && box.x < node.x + node.w)) continue;
      if (box.y < node.y) low = Math.max(low, box.y + box.h + SYMBOL_GAP);
      else if (box.y > node.y) high = Math.min(high, box.y - SYMBOL_GAP - node.h);
    }
    if (low > high) return finish(baseline);
    const target = node.target === null ? node.y : node.target;
    node.low = low;
    node.high = high;
    node.y2 = Math.min(Math.max(snapPhase(Math.min(Math.max(target, node.y - ALIGN_WINDOW), node.y + ALIGN_WINDOW)), low), high);
  }
  const groups = [];
  const grouped = new Set();
  for (const node of nodes) {
    if (grouped.has(node)) continue;
    const group = [];
    const queue = [node];
    grouped.add(node);
    while (queue.length) {
      const current = queue.pop();
      group.push(current);
      for (const other of nodes) {
        if (grouped.has(other)) continue;
        if (current.x < other.x + other.w && other.x < current.x + current.w) {
          grouped.add(other);
          queue.push(other);
        }
      }
    }
    groups.push(group);
  }
  for (const group of groups) {
    group.sort((a, b) => a.y - b.y || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (let index = 1; index < group.length; ++index) {
      const before = group[index - 1];
      group[index].y2 = Math.max(group[index].y2, before.y2 + before.h + SYMBOL_GAP);
    }
    for (let index = group.length - 1; index >= 0; --index) {
      const node = group[index];
      let cap = node.high;
      if (index + 1 < group.length) cap = Math.min(cap, group[index + 1].y2 - SYMBOL_GAP - node.h);
      node.y2 = Math.min(node.y2, cap);
      if (node.y2 < node.low) return finish(baseline);
    }
  }
  let moved = false;
  for (const node of nodes) {
    if (node.y2 === node.y) continue;
    node.item.y = node.y2;
    moved = true;
  }
  if (!moved) return finish(baseline);
  const width = scene.width;
  const height = scene.height;
  if (!layoutValid(scene, nodes)) {
    for (const node of nodes) node.item.y = node.y;
    return finish(baseline);
  }
  if (hasLogic) {
    syncScene(scene);
    if (!blockConstraintsHold(scene, { checkCards: true })) {
      for (const node of nodes) node.item.y = node.y;
      syncScene(scene);
      scene.width = width;
      scene.height = height;
      return finish(baseline);
    }
  }
  const baselineScore = routeScore(baseline);
  let candidate = null;
  try {
    candidate = api.routes(scene);
  } catch {
    candidate = null;
  }
  if (!candidate
    || bottomRouteCount(scene, candidate) > baselineBottom
    || !routeInvariantsHold(scene, candidate)
    || !scoreBetter(routeScore(candidate), baselineScore)) {
    for (const node of nodes) node.item.y = node.y;
    if (hasLogic) syncScene(scene);
    else refreshWireEnds(scene);
    scene.width = width;
    scene.height = height;
    return finish(baseline);
  }
  for (const node of nodes) {
    const item = node.item;
    if (node.kind === 'symbol') {
      for (const pin of [...item.inPins, ...item.controls, ...item.outPins]) pin.point = { x: item.x + pin.dx, y: item.y + pin.dy };
    } else {
      item.point = { x: item.direction === 'input' ? item.x + item.width2 : item.x, y: item.y + item.height / 2 };
    }
    if (item.anchor) {
      item.anchor.x = item.x;
      item.anchor.y = item.y;
    }
  }
  return finish(candidate);
}

// The page gets one global; the extension host (src/preview.js) requires the
// same file, so the variant key that picks a target graph is one function, not
// two copies that could drift.
const api = {
  GRID,
  FRAME_PAD,
  FRAME_TITLE,
  snapPhase,
  buildScene,
  buildLayout,
  routes,
  syncScene,
  resolveOverlaps,
  blockSubtree,
  domainKey,
  domainLabel,
  domainSummary,
  variantKey,
};
if (typeof module === 'object' && module && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.LiveSchematicScene = api;
})();
