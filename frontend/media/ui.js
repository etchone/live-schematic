// The preview page: a draw.io-style schematic canvas, the inspector, and the
// message protocol with the extension host.
//
// Self-contained by design. It is loaded as a plain script (no modules, no
// require, no build step) and uses only DOM APIs, so it runs under the
// webview's CSP without inline handlers. The two collaborators come from
// scene.js, which is loaded first:
//
//   window.LiveSchematicScene.buildLayout(graph, { targets, fixed, logicBlocks })
//     -> { scene, routes, updates }
//   window.LiveSchematicScene.routes(scene) -> [{ net, weight, segments, ... }]
//   window.LiveSchematicScene.syncScene(scene) -> refolds and rebuilds the wires
//   window.LiveSchematicScene.resolveOverlaps(scene, { blocks? })
//     -> { nodes, logicBlocks } moved by the overlap rule
//
// Host -> page: { type: 'render', graph, targets, layout, notices }
//               { type: 'status', text } | { type: 'busy', text }
//               { type: 'error', title, message, url }
// Page -> host: { type: 'ready' }
//               { type: 'refresh' }
//               { type: 'source', module, kind: 'instance' | 'block' | 'port' | 'net', name }
//               { type: 'group', parent, members } | { type: 'rename', id, current }
//               { type: 'remove-members', owner, members, box }
//               { type: 'layout', nodes?, logicBlocks? }
//
// The page never fetches: every backend request, including the layout
// document, belongs to the extension host. Backend text reaches the page only
// through textContent, never innerHTML.
(function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const ARROW = 7;
  const { GRID, FRAME_TITLE } = window.LiveSchematicScene;

  // The page renders inside a themed webview; webview.css stamps whether the
  // theme is dark on the body, which is all the computed colours need.
  function createPage({ api, root }) {
    const doc = root.document;
    const body = doc.body;
    const BODY_DARK = body.getAttribute('data-kind') === 'dark';
    const state = {
      graph: null,
      targets: [],
      layout: { nodes: {}, logicBlocks: {}, foreign: false, reason: 'empty' },
      scene: null,
      routes: [],
      selection: [],
    };

    const $ = (id) => doc.getElementById(id);
    const svgNode = (name, attributes = {}, parent) => {
      const node = doc.createElementNS(NS, name);
      for (const key of Object.keys(attributes)) {
        const value = attributes[key];
        if (value === undefined || value === null) continue;
        if (key === 'text') node.textContent = String(value);
        else node.setAttribute(key, String(value));
      }
      if (parent) parent.appendChild(node);
      return node;
    };
    const htmlNode = (name, attributes = {}, parent) => {
      const node = doc.createElement(name);
      for (const key of Object.keys(attributes)) {
        const value = attributes[key];
        if (value === undefined || value === null) continue;
        if (key === 'text') node.textContent = String(value);
        else if (key === 'class') node.className = String(value);
        else if (key === 'style') node.style.cssText = String(value);
        else node.setAttribute(key, String(value));
      }
      if (parent) parent.appendChild(node);
      return node;
    };
    const clear = (node) => {
      while (node.firstChild) node.removeChild(node.firstChild);
      return node;
    };
    const write = (node, value) => {
      node.textContent = value === undefined || value === null ? '' : String(value);
      return node;
    };
    const fill = (node, children) => {
      clear(node);
      for (const child of children) node.appendChild(child);
      return node;
    };

    // Colours: everything structural is a theme token via CSS. Clock domains are
    // the one computed colour: the hue is a hash of the domain id, so a domain
    // keeps its colour, and the lightness follows the theme kind the CSS file
    // declares on the body, so it stays readable on light and dark backgrounds.
    // `key` is scene.js's domainKey: blocks of one clock/reset combination share
    // a key and therefore a colour, and a null key is the combinational style.
    function domainColour(key) {
      if (!key) return null;
      let hash = 0;
      for (let index = 0; index < key.length; ++index) hash = ((hash << 5) - hash + key.charCodeAt(index)) | 0;
      const hue = ((hash % 360) + 360) % 360;
      const light = 40 + ((hash >>> 8) % 3) * 7;
      return `hsl(${hue} 58% ${BODY_DARK ? Math.min(72, light + 22) : light}%)`;
    }

    // ---- drawing helpers -------------------------------------------------
    function strokeWeight(entry) {
      if (entry.bus) return 3;
      if (entry.weight === 'multi') return 2.4;
      if (entry.weight === 'fanout') return 1.8;
      return 1.4;
    }

    function pathOf(segments) {
      const parts = [];
      for (const [from, to] of segments) parts.push(`M${from.x} ${from.y}L${to.x} ${to.y}`);
      return parts.join('');
    }

    // Arrowheads point into the consumer, which is always approached from the
    // left, so every head is a fixed triangle at the end of a horizontal stub.
    function arrowHead(parent, point) {
      svgNode('path', {
        d: `M${point.x} ${point.y}l${-ARROW} ${-ARROW / 2}v${ARROW}z`,
        class: 'arrow',
      }, parent);
    }

    // A symbol is one column wide and the column on its right holds the next
    // symbols, so a label must never draw past its box. The page cannot measure
    // a text run before the renderer has drawn it, so each label is cut to a
    // character budget from the advance of the font the CSS declares: 5.6 px per
    // pin label character at 10.5 px, 5.2 for a subtitle at 10.5 px, 7.2 at
    // 12.5 px bold. A cut label keeps its full text as a tooltip, which is also
    // what hovering a box gives a reader.
    //   176 px box − 10 px left inset − 8 px slack.
    const INNER = 158;
    const budget = (advance) => Math.max(4, Math.floor(INNER / advance));
    // Input and output labels share a row, so each side gets half the box minus
    // the inset and slack around its pin, and the two runs never meet.
    const pinBudget = (symbol) => Math.max(4, Math.floor((symbol.width / 2 - 18) / 5.6));
    const fit = (text, max) => (text.length <= max ? { text, full: null } : { text: `${text.slice(0, max - 1)}…`, full: text });
    const pinLabel = (name, symbol) => fit(name, pinBudget(symbol));
    // A symbol or row keeps one tooltip: header details and truncated pin
    // labels are merged instead of stacked as several <title> elements.
    const tooltipOf = (parts) => {
      const unique = [...new Set(parts.filter(Boolean))];
      return unique.length ? unique.join(' · ') : null;
    };

    function gridPattern() {
      const defs = svgNode('defs', {}, $('diagram'));
      const minor = svgNode('pattern', { id: 'grid-minor', width: GRID, height: GRID, patternUnits: 'userSpaceOnUse' }, defs);
      svgNode('path', { d: `M${GRID} 0H0V${GRID}`, class: 'grid-minor' }, minor);
      const major = svgNode('pattern', { id: 'grid-major', width: GRID * 5, height: GRID * 5, patternUnits: 'userSpaceOnUse' }, defs);
      svgNode('rect', { width: GRID * 5, height: GRID * 5, fill: 'url(#grid-minor)' }, major);
      svgNode('path', { d: `M${GRID * 5} 0H0V${GRID * 5}`, class: 'grid-major' }, major);
      return defs;
    }

    const isSelected = (kind, key) => state.selection.some((target) => target.kind === kind && target.key === key);
    const wireSelected = (net) => state.selection.length === 1
      && state.selection[0].kind === 'wire' && state.selection[0].net === net;

    function draw() {
      const scene = state.scene;
      const canvas = $('diagram');
      clear(canvas);
      if (!scene) return;
      let minX = 0;
      let minY = 0;
      const include = (x, y) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
      };
      for (const symbol of scene.symbols) include(symbol.x, symbol.y);
      for (const row of scene.rows) include(row.x, row.y);
      for (const block of scene.logicBlocks ?? []) if (!block.hidden) include(block.x, block.y);
      const viewWidth = Math.max(1, scene.width - minX);
      const viewHeight = Math.max(1, scene.height - minY);
      canvas.setAttribute('viewBox', `${minX} ${minY} ${viewWidth} ${viewHeight}`);
      canvas.setAttribute('width', String(viewWidth));
      canvas.setAttribute('height', String(viewHeight));
      gridPattern();
      svgNode('rect', { x: minX, y: minY, width: viewWidth, height: viewHeight, fill: 'url(#grid-major)', class: 'canvas' }, canvas);
      const blocks = svgNode('g', { class: 'logic-blocks' }, canvas);
      for (const block of scene.logicBlocks ?? []) if (!block.hidden && !block.collapsed) drawLogicBlockFrame(blocks, block);
      const wires = svgNode('g', { class: 'wires' }, canvas);
      for (const entry of state.routes) {
        const selected = wireSelected(entry.net);
        const group = svgNode('g', { class: `wire weight-${entry.weight} dir-${entry.direction}${entry.bus ? ' bus' : ''}${selected ? ' selected' : ''}`, 'data-net': entry.net, tabindex: 0, role: 'img', 'aria-label': `net ${entry.net}` }, wires);
        svgNode('path', { d: pathOf(entry.segments), class: 'wire-line', 'stroke-width': strokeWeight(entry) }, group);
        const wire = scene.wires.find((candidate) => candidate.net === entry.net);
        for (const point of wire.consumers) arrowHead(group, point);
        svgNode('title', { text: `${entry.net} · ${entry.dataType || 'net'} · width ${entry.width === null ? '?' : entry.width} · ${entry.direction}${entry.bus ? ' · bus' : ''}` }, group);
      }
      const symbols = svgNode('g', { class: 'symbols' }, canvas);
      for (const row of scene.rows) drawRow(symbols, row);
      for (const symbol of scene.symbols) drawSymbol(symbols, symbol);
      for (const block of scene.logicBlocks ?? []) if (!block.hidden && block.collapsed) drawLogicBlockCard(symbols, block);
      drawHandles();
    }

    // Selection handles: a dashed outline and eight square handles, the way a
    // diagram editor shows what a drag will move.
    function drawHandles() {
      if (!state.scene || !state.selection.length) return;
      const layer = svgNode('g', { class: 'handles' }, $('diagram'));
      for (const target of state.selection) {
        let item = null;
        let width = 0;
        let height = 0;
        if (target.kind === 'symbol') {
          item = state.scene.symbols.find((symbol) => symbol.key === target.key);
          if (item) { width = item.width; height = item.height; }
        } else if (target.kind === 'row') {
          item = state.scene.rows.find((row) => row.key === target.key);
          if (item) { width = item.width2; height = item.height; }
        } else if (target.kind === 'logicBlock') {
          item = (state.scene.logicBlocks ?? []).find((block) => block.key === target.key);
          if (item && item.hidden) item = null;
          if (item) { width = item.width; height = item.height; }
        }
        if (!item) continue;
        svgNode('rect', { x: item.x - 4, y: item.y - 4, width: width + 8, height: height + 8, class: 'selection-outline' }, layer);
        const points = [
          [item.x - 4, item.y - 4], [item.x + width / 2, item.y - 4], [item.x + width + 4, item.y - 4],
          [item.x - 4, item.y + height / 2], [item.x + width + 4, item.y + height / 2],
          [item.x - 4, item.y + height + 4], [item.x + width / 2, item.y + height + 4], [item.x + width + 4, item.y + height + 4],
        ];
        for (const [x, y] of points) svgNode('rect', { x: x - 3, y: y - 3, width: 6, height: 6, class: 'selection-handle' }, layer);
      }
    }

    function drawSymbol(parent, symbol) {
      const selected = isSelected('symbol', symbol.key);
      const group = svgNode('g', {
        class: `symbol kind-${symbol.kind}${selected ? ' selected' : ''}${symbol.resolved === false ? ' unresolved' : ''}`,
        transform: `translate(${symbol.x} ${symbol.y})`,
        'data-key': symbol.key,
        'data-kind': symbol.kind,
        tabindex: 0,
        role: 'button',
        'aria-label': symbol.kind === 'block' ? `${symbol.title} ${symbol.name}` : `instance ${symbol.name} of ${symbol.title}`,
      }, parent);
      const colour = domainColour(symbol.domainKey);
      if (colour) group.style.setProperty('--domain', colour);
      svgNode('rect', { x: 0, y: 0, width: symbol.width, height: symbol.height, class: 'body' }, group);
      svgNode('rect', { x: 0, y: 0, width: symbol.width, height: 3, class: 'domain-bar' }, group).style.fill = colour || 'var(--vscode-descriptionForeground)';
      const title = fit(symbol.title, budget(7.2));
      svgNode('text', { x: 10, y: 17, class: 'title', text: title.text }, group);
      const details = title.full ? [title.full] : [];
      // Only an instance has a subtitle: its target name, cut to the box. The
      // full domain label (reset, reset kind, reset edge) goes to the block's
      // tooltip and to the inspector, where there is room for it.
      if (symbol.kind !== 'block') {
        const subtitle = fit(symbol.name, budget(5.2));
        svgNode('text', { x: 10, y: 31, class: 'sub', text: subtitle.text }, group);
        if (subtitle.full) details.push(subtitle.full);
      }
      if (symbol.kind === 'block') details.push(symbol.domainLabel);
      if (symbol.kind === 'block' && symbol.enables.length) {
        // The badge takes its own row at the bottom of the box, under the pins.
        const badge = `EN ${symbol.enables.join(' ')}`;
        const width = Math.min(symbol.width - 16, 14 + badge.length * 5.6);
        const holder = svgNode('g', { class: 'badge', transform: `translate(${symbol.width - width - 6} ${symbol.height - 20})` }, group);
        svgNode('rect', { width: width, height: 14, rx: 7 }, holder);
        svgNode('text', { x: width / 2, y: 10.5, 'text-anchor': 'middle', text: badge }, holder);
      }
      for (const pin of [...symbol.inPins, ...symbol.controls]) {
        svgNode('rect', { x: -3, y: pin.dy - 2.5, width: 6, height: 5, class: `port-dot${pin.role ? ' control' : ''}` }, group);
        const label = pinLabel(pin.name, symbol);
        svgNode('text', { x: 9, y: pin.dy + 4, class: pin.role ? 'pin-control' : 'pin-label', text: label.text }, group);
        if (label.full) details.push(label.full);
      }
      for (const pin of symbol.outPins) {
        svgNode('rect', { x: symbol.width - 3, y: pin.dy - 2.5, width: 6, height: 5, class: 'port-dot' }, group);
        const label = pinLabel(pin.name, symbol);
        svgNode('text', { x: symbol.width - 9, y: pin.dy + 4, class: 'pin-label', 'text-anchor': 'end', text: label.text }, group);
        if (label.full) details.push(label.full);
      }
      const tooltip = tooltipOf(details);
      if (tooltip) svgNode('title', { text: tooltip }, group);
    }

    function collapseButton(parent, block, expanded) {
      const button = svgNode('g', {
        class: 'collapse',
        'data-collapse': String(block.id),
        transform: `translate(${block.width - 22} 4)`,
        role: 'button',
        'aria-label': `${expanded ? 'Collapse' : 'Expand'} logic block ${block.name}`,
      }, parent);
      svgNode('rect', { width: 16, height: 16, rx: 2, class: 'collapse-box' }, button);
      svgNode('text', { x: 8, y: 12, 'text-anchor': 'middle', class: 'collapse-sign', text: expanded ? '−' : '+' }, button);
    }

    function drawLogicBlockFrame(parent, block) {
      const selected = isSelected('logicBlock', block.key);
      const group = svgNode('g', {
        class: `logic-block expanded${selected ? ' selected' : ''}`,
        transform: `translate(${block.x} ${block.y})`,
        'data-key': block.key,
        'data-kind': 'logicBlock',
        tabindex: 0,
        role: 'button',
        'aria-label': `logic block ${block.name}`,
      }, parent);
      svgNode('rect', { x: 0, y: 0, width: block.width, height: block.height, class: 'body frame-body' }, group);
      svgNode('rect', { x: 0, y: 0, width: block.width, height: FRAME_TITLE, class: 'title-band' }, group);
      const title = fit(block.name, Math.max(4, Math.floor((block.width - 34) / 7.2)));
      svgNode('text', { x: 10, y: 17, class: 'title', text: title.text }, group);
      collapseButton(group, block, true);
      const tooltip = tooltipOf([block.name, title.full]);
      if (tooltip) svgNode('title', { text: tooltip }, group);
    }

    function drawLogicBlockCard(parent, block) {
      const selected = isSelected('logicBlock', block.key);
      const group = svgNode('g', {
        class: `symbol kind-logicBlock logic-block collapsed${selected ? ' selected' : ''}`,
        transform: `translate(${block.x} ${block.y})`,
        'data-key': block.key,
        'data-kind': 'logicBlock',
        tabindex: 0,
        role: 'button',
        'aria-label': `logic block ${block.name}`,
      }, parent);
      svgNode('rect', { x: 0, y: 0, width: block.width, height: block.height, class: 'body' }, group);
      const title = fit(block.name, Math.max(4, Math.floor((block.width - 34) / 7.2)));
      svgNode('text', { x: 10, y: 17, class: 'title', text: title.text }, group);
      const details = [block.name];
      if (title.full) details.push(title.full);
      collapseButton(group, block, false);
      for (const pin of [...block.inPins, ...block.controls]) {
        svgNode('rect', { x: -3, y: pin.dy - 2.5, width: 6, height: 5, class: 'port-dot' }, group);
        const label = pinLabel(pin.name, block);
        svgNode('text', { x: 9, y: pin.dy + 4, class: 'pin-label', text: label.text }, group);
        if (label.full) details.push(label.full);
      }
      for (const pin of block.outPins) {
        svgNode('rect', { x: block.width - 3, y: pin.dy - 2.5, width: 6, height: 5, class: 'port-dot' }, group);
        const label = pinLabel(pin.name, block);
        svgNode('text', { x: block.width - 9, y: pin.dy + 4, class: 'pin-label', 'text-anchor': 'end', text: label.text }, group);
        if (label.full) details.push(label.full);
      }
      const tooltip = tooltipOf(details);
      if (tooltip) svgNode('title', { text: tooltip }, group);
    }

    function drawRow(parent, row) {
      const selected = isSelected('row', row.key);
      const group = svgNode('g', {
        class: `row dir-${row.direction}${selected ? ' selected' : ''}`,
        transform: `translate(${row.x} ${row.y})`,
        'data-key': row.key,
        'data-kind': 'port',
        tabindex: 0,
        role: 'button',
        'aria-label': `${row.direction} port ${row.name}${row.domainLabel ? `, ${row.domainLabel}` : ''}`,
      }, parent);
      const width = row.width2;
      const height = row.height;
      svgNode('rect', { width, height, class: 'body' }, group);
      const colour = domainColour(row.domainKey);
      if (colour) group.style.setProperty('--domain', colour);
      svgNode('rect', { x: 0, y: 0, width: 3, height, class: 'domain-bar' }, group).style.fill = colour || 'var(--vscode-descriptionForeground)';
      const fullName = row.width !== null && row.width > 1 ? `${row.name}[${row.width}]` : row.name;
      const size = fit(fullName, 18);
      svgNode('text', { x: 9, y: 17, class: 'label', text: size.text }, group);
      svgNode('title', { text: `${row.direction} port ${fullName}${row.domainLabel ? ` · ${row.domainLabel}` : ''}` }, group);
    }

    // ---- inspector -------------------------------------------------------
    const targetId = (target) => (!target ? '' : target.kind === 'wire' ? `wire:${target.net}` : `${target.kind}:${target.key}`);
    const sameTarget = (a, b) => targetId(a) === targetId(b);
    const sameSelection = (a, b) => a.length === b.length && a.every((target, index) => sameTarget(target, b[index]));
    const findSymbol = (target) => (state.scene?.symbols ?? []).find((symbol) => symbol.key === target.key) ?? null;
    const findRow = (target) => (state.scene?.rows ?? []).find((row) => row.key === target.key) ?? null;
    const findBlock = (target) => (state.scene?.logicBlocks ?? []).find((block) => block.key === target.key) ?? null;

    function applySelection(next, redraw = true) {
      const changed = !sameSelection(state.selection, next);
      state.selection = next;
      const has = next.length > 0;
      $('inspector').hidden = !has;
      $('main').setAttribute('data-inspector', has ? 'open' : 'closed');
      if (has) describeSelection(next);
      updateButtons();
      if (changed && redraw) draw();
    }
    function select(target) {
      applySelection(target ? [target] : []);
    }
    function toggleTarget(target) {
      const current = state.selection;
      const selectable = current.length > 0 && current.every((item) => item.kind === 'symbol' || item.kind === 'logicBlock');
      if (!selectable) {
        applySelection([target]);
        return;
      }
      const index = current.findIndex((item) => sameTarget(item, target));
      const next = index >= 0 ? current.filter((_, at) => at !== index) : [...current, target];
      applySelection(next);
    }
    function refreshInspector() {
      const has = state.selection.length > 0;
      $('inspector').hidden = !has;
      $('main').setAttribute('data-inspector', has ? 'open' : 'closed');
      if (has) describeSelection(state.selection);
      updateButtons();
    }

    function describeSelection(selection) {
      if (selection.length > 1) {
        describeMany(selection);
        return;
      }
      describe(selection[0]);
    }

    function describeMany(selection) {
      const facts = [['Selected', String(selection.length)]];
      const labels = selection.map(targetLabel).filter(Boolean);
      facts.push(['Objects', labels.join(', ') || 'none']);
      writeFacts(`${selection.length} selected`, facts, [], false);
    }

    function targetLabel(target) {
      if (target.kind === 'symbol') {
        const symbol = findSymbol(target);
        if (!symbol) return null;
        return symbol.kind === 'block' ? `function block ${symbol.name}` : `instance ${symbol.name}`;
      }
      if (target.kind === 'logicBlock') {
        const block = findBlock(target);
        return block ? `logic block ${block.name}` : null;
      }
      if (target.kind === 'row') {
        const row = findRow(target);
        return row ? `port ${row.name}` : null;
      }
      if (target.kind === 'wire') return `net ${target.net}`;
      return null;
    }

    function writeFacts(title, facts, pins, source) {
      write($('inspect-title'), title);
      fill($('inspect-facts'), facts.map(([key, value]) => {
        const pair = htmlNode('div', { class: 'pair' });
        htmlNode('dt', { text: key }, pair);
        htmlNode('dd', { text: value }, pair);
        return pair;
      }));
      $('inspect-pins').hidden = pins.length === 0;
      fill($('inspect-pins'), pins.map((line) => htmlNode('li', { text: line })));
      $('inspect-source').hidden = !source;
    }

    function describe(target) {
      const facts = [];
      const pins = [];
      let title = '';
      let source = false;
      if (target.kind === 'symbol') {
        const symbol = findSymbol(target);
        if (!symbol) return;
        title = symbol.name;
        facts.push(['Kind', symbol.kind === 'block' ? `function block (${symbol.title})` : `instance of ${symbol.title}`]);
        if (symbol.kind === 'block') facts.push(['Clock domain', symbol.domainLabel]);
        if (Object.keys(symbol.parameters).length) facts.push(['Parameters', Object.entries(symbol.parameters).map(([key, value]) => `${key}=${value}`).join(', ')]);
        if (symbol.enables.length) facts.push(['Enables', symbol.enables.join(', ')]);
        const location = sourceFact(symbol.source);
        if (location) facts.push(['Source', location]);
        for (const pin of symbol.inPins) pins.push(`in ${pin.name}${pin.net ? ` ← ${pin.net}` : ' (unconnected)'}`);
        for (const control of symbol.controls) pins.push(`${control.role} ${control.name}`);
        for (const pin of symbol.outPins) pins.push(`out ${pin.name}${pin.net ? ` → ${pin.net}` : ''}`);
        source = true;
      } else if (target.kind === 'row') {
        const row = findRow(target);
        if (!row) return;
        title = `${row.direction} port ${row.name}`;
        facts.push(['Net', row.net]);
        facts.push(['Width', row.width === null ? 'unknown' : row.width]);
        if (row.domainLabel) facts.push(['Clock domain', row.domainLabel]);
        const location = sourceFact(row.source);
        if (location) facts.push(['Source', location]);
        source = true;
      } else if (target.kind === 'logicBlock') {
        const block = findBlock(target);
        if (!block) return;
        title = block.name;
        const parent = block.parentId === null ? null : (state.scene.logicBlocks ?? []).find((candidate) => candidate.id === block.parentId) ?? null;
        facts.push(['Kind', 'logic block']);
        facts.push(['Parent', parent ? parent.name : 'none']);
        facts.push(['Members', block.members.length ? block.members.map((member) => member.name).join(', ') : 'none']);
        facts.push(['Collapsed', String(block.collapsed)]);
        for (const pin of block.inPins) pins.push(`in ${pin.name}${pin.net ? ` ← ${pin.net}` : ''}`);
        for (const pin of block.outPins) pins.push(`out ${pin.name}${pin.net ? ` → ${pin.net}` : ''}`);
        source = false;
      } else if (target.kind === 'wire') {
        const wire = wiresOf(target.net);
        title = `net ${target.net}`;
        facts.push(['Type', wire ? wire.dataType : 'net']);
        facts.push(['Width', wire ? (wire.width === null ? 'unknown' : wire.width) : 'unknown']);
        facts.push(['Drivers', String(wire ? wire.drivers.length : 0)]);
        facts.push(['Consumers', String(wire ? wire.consumers.length : 0)]);
        const location = sourceFact(wire?.source);
        if (location) facts.push(['Source', location]);
        source = true;
      } else {
        return;
      }
      writeFacts(title, facts, pins, source);
    }

    function wiresOf(net) {
      return state.scene ? state.scene.wires.find((wire) => wire.net === net) : null;
    }

    const sourceFact = (source) => (source && typeof source.file === 'string' && source.start_line !== null && source.start_line !== undefined
      ? `${source.file}:${source.start_line}`
      : null);

    function sourceMessageOf(target) {
      if (!target || !state.scene || !state.graph) return null;
      if (target.kind === 'logicBlock') return null;
      if (target.kind === 'wire') return { type: 'source', module: state.graph.name, kind: 'net', name: target.net };
      if (target.kind === 'row') {
        const row = state.scene.rows.find((candidate) => candidate.key === target.key);
        return row ? { type: 'source', module: state.graph.name, kind: 'port', name: row.name } : null;
      }
      if (target.kind === 'symbol') {
        const symbol = state.scene.symbols.find((candidate) => candidate.key === target.key);
        return symbol ? { type: 'source', module: state.graph.name, kind: symbol.kind, name: symbol.name } : null;
      }
      return null;
    }

    function ownerOf(target) {
      if (target.kind === 'symbol') {
        const symbol = findSymbol(target);
        return symbol ? symbol.logicBlockId ?? null : null;
      }
      if (target.kind === 'logicBlock') {
        const block = findBlock(target);
        return block ? block.parentId ?? null : null;
      }
      return null;
    }

    function memberOf(target) {
      if (target.kind === 'symbol') {
        const symbol = findSymbol(target);
        return symbol ? { kind: symbol.kind === 'instance' ? 'instance' : 'block', name: symbol.name } : null;
      }
      if (target.kind === 'logicBlock') {
        const block = findBlock(target);
        return block ? { kind: 'logic_block', name: block.name } : null;
      }
      return null;
    }

    function membersOfSelection() {
      if (!state.scene || !state.selection.length) return null;
      const members = [];
      let owner;
      for (const target of state.selection) {
        if (target.kind !== 'symbol' && target.kind !== 'logicBlock') return null;
        const member = memberOf(target);
        if (!member) return null;
        const current = ownerOf(target) ?? null;
        if (owner === undefined) owner = current;
        else if (owner !== current) return null;
        members.push(member);
      }
      return owner === undefined ? null : { owner, members };
    }

    function groupMessage() {
      const selection = membersOfSelection();
      if (!selection) return null;
      return { type: 'group', parent: selection.owner, members: selection.members };
    }

    function renameMessage() {
      if (state.selection.length !== 1 || state.selection[0].kind !== 'logicBlock') return null;
      const block = findBlock(state.selection[0]);
      return block ? { type: 'rename', id: block.id, current: block.name } : null;
    }

    function removeMessage() {
      const selection = membersOfSelection();
      if (!selection || selection.owner === null) return null;
      const owner = (state.scene?.logicBlocks ?? []).find((block) => block.id === selection.owner);
      if (!owner) return null;
      return { type: 'remove-members', owner: selection.owner, members: selection.members, box: { x: owner.x, y: owner.y } };
    }

    function updateButtons() {
      const setDisabled = (id, disabled) => {
        const button = $(id);
        button.disabled = disabled;
        if (disabled) button.setAttribute('disabled', '');
        else button.removeAttribute('disabled');
      };
      setDisabled('group-selection', !groupMessage());
      setDisabled('rename-block', !renameMessage());
      setDisabled('remove-members', !removeMessage());
    }

    function rebuild() {
      const layout = window.LiveSchematicScene.buildLayout(state.graph, {
        targets: state.targets,
        fixed: state.layout.nodes,
        logicBlocks: state.layout.logicBlocks,
      });
      state.scene = layout.scene;
      state.routes = layout.routes;
      return layout.updates ?? { nodes: {}, logicBlocks: {} };
    }

    const graphLogicBlocks = (graph) => (graph && Array.isArray(graph.logic_blocks) ? graph.logic_blocks : []);
    const memberSignatures = (block) => (Array.isArray(block?.members) ? block.members : [])
      .map((member) => `${member?.kind}\u0000${member?.name}`)
      .sort();
    function changedLogicBlocks(previous, next) {
      if (!previous) return [];
      const before = new Map();
      for (const block of graphLogicBlocks(previous)) {
        if (block && block.id !== undefined && block.id !== null) before.set(String(block.id), block);
      }
      const changed = [];
      for (const block of graphLogicBlocks(next)) {
        if (!block || block.id === undefined || block.id === null) continue;
        const old = before.get(String(block.id));
        if (!old) {
          changed.push(block.id);
          continue;
        }
        if ((old.parent_id ?? null) !== (block.parent_id ?? null)) {
          changed.push(block.id);
          continue;
        }
        const oldMembers = memberSignatures(old);
        const newMembers = memberSignatures(block);
        if (oldMembers.length !== newMembers.length || oldMembers.some((value, index) => value !== newMembers[index])) {
          changed.push(block.id);
        }
      }
      return changed;
    }

    function mergeLayoutUpdates(updates) {
      const nodes = updates?.nodes ?? {};
      const logicBlocks = updates?.logicBlocks ?? {};
      const nodeKeys = Object.keys(nodes);
      const blockKeys = Object.keys(logicBlocks);
      if (!nodeKeys.length && !blockKeys.length) return false;
      if (nodeKeys.length) {
        state.layout.nodes = { ...(state.layout.nodes ?? {}) };
        for (const key of nodeKeys) state.layout.nodes[key] = { x: nodes[key].x, y: nodes[key].y };
      }
      if (blockKeys.length) {
        state.layout.logicBlocks = { ...(state.layout.logicBlocks ?? {}) };
        for (const id of blockKeys) {
          state.layout.logicBlocks[id] = {
            collapsed: Boolean(logicBlocks[id].collapsed),
            x: logicBlocks[id].x,
            y: logicBlocks[id].y,
          };
        }
      }
      if (!state.layout.foreign) {
        const message = { type: 'layout' };
        if (nodeKeys.length) message.nodes = nodes;
        if (blockKeys.length) message.logicBlocks = logicBlocks;
        api.postMessage(message);
      }
      return true;
    }

    // ---- host messages ---------------------------------------------------
    function showError(message) {
      body.setAttribute('data-state', 'error');
      // The section starts hidden in the document: an error is only visible
      // once this runs, and a later render hides it again.
      $('error').hidden = false;
      write($('error-title'), message.title || 'Could not load the schematic');
      write($('error-message'), message.message || '');
      $('error-url').hidden = !message.url;
      write($('error-url'), message.url ?? '');
      showNotices([]);
      $('layout-state').hidden = true;
      write($('status'), '');
      lastClick = null;
      state.scene = null;
      state.routes = [];
      state.selection = [];
      $('inspector').hidden = true;
      $('main').setAttribute('data-inspector', 'closed');
      updateButtons();
      clear($('diagram'));
    }

    // A stale notice must not outlive the load that produced it: every render
    // and every error replaces the list.
    function showNotices(notices) {
      const box = $('notice');
      box.hidden = notices.length === 0;
      fill(box, notices.map((notice) => htmlNode('p', { text: notice })));
    }

    function render(message) {
      if (!message.graph) {
        showError({ title: 'Unexpected response', message: 'The host sent a render without a graph.' });
        return;
      }
      const previousGraph = state.graph;
      state.graph = message.graph;
      state.targets = message.targets || [];
      const layout = message.layout || {};
      state.layout = {
        nodes: layout.nodes && typeof layout.nodes === 'object' ? { ...layout.nodes } : {},
        logicBlocks: layout.logicBlocks && typeof layout.logicBlocks === 'object' ? { ...layout.logicBlocks } : {},
        foreign: layout.foreign === true,
        reason: layout.reason ?? 'empty',
      };
      state.selection = [];
      lastClick = null;
      $('inspector').hidden = true;
      $('error').hidden = true;
      body.setAttribute('data-state', 'busy');
      $('main').setAttribute('data-inspector', 'closed');
      updateButtons();
      write($('title'), message.graph.name === null || message.graph.name === undefined ? 'Live Schematic' : message.graph.name);
      const parameters = Object.entries(message.graph.parameters || {});
      $('variant').hidden = parameters.length === 0;
      write($('variant'), parameters.map(([key, value]) => `${key}=${value}`).join(', '));
      const badge = $('layout-state');
      badge.hidden = !state.layout.foreign;
      badge.removeAttribute('data-foreign');
      write(badge, '');
      badge.title = '';
      if (state.layout.foreign) {
        badge.setAttribute('data-foreign', 'true');
        write(badge, 'foreign layout · read-only');
        badge.title = `The stored layout document cannot be used by this preview (${state.layout.reason}). It is shown with automatic positions and never overwritten.`;
      }
      let updates = rebuild();
      if (previousGraph && previousGraph.name === message.graph.name) {
        const changed = changedLogicBlocks(previousGraph, message.graph);
        if (changed.length) {
          const adjusted = window.LiveSchematicScene.resolveOverlaps(state.scene, { blocks: changed });
          state.routes = window.LiveSchematicScene.routes(state.scene);
          updates = {
            nodes: { ...(updates.nodes ?? {}), ...(adjusted.nodes ?? {}) },
            logicBlocks: { ...(updates.logicBlocks ?? {}), ...(adjusted.logicBlocks ?? {}) },
          };
        }
      }
      showNotices([].concat(message.notices || [], state.scene.problems.map((problem) => `Graph: ${problem}`)));
      draw();
      body.setAttribute('data-state', 'ready');
      write($('status'), '');
      if (state.layout.foreign && mergeLayoutUpdates(updates)) {
        write($('status'), 'Layout adjusted on screen only: the stored layout document is read only.');
      } else {
        mergeLayoutUpdates(updates);
      }
    }

    // ---- interaction -----------------------------------------------------
    function targetOf(node) {
      const element = node && node.closest ? node.closest('[data-key]') : null;
      if (!element) {
        const wire = node && node.closest ? node.closest('[data-net]') : null;
        return wire ? { kind: 'wire', net: wire.getAttribute('data-net') } : null;
      }
      const key = element.getAttribute('data-key');
      if (key.indexOf('port:') === 0) return { kind: 'row', key: key };
      if (key.indexOf('logicBlock:') === 0) return { kind: 'logicBlock', key: key };
      return { kind: 'symbol', key: key };
    }

    let pressed = null;
    let suppressDouble = false;
    let suppressClick = false;
    let cleanClicks = 0;
    let lastClick = null;
    const canvas = $('diagram');
    const canvasWrap = $('canvas-wrap');
    const inspector = $('inspector');
    const inInspector = (node) => {
      for (let element = node; element; element = element.parentNode) if (element === inspector) return true;
      return Boolean(node && node.closest && node.closest('#inspector'));
    };
    const inCanvas = (node) => {
      for (let element = node; element; element = element.parentNode) if (element === canvas || element === canvasWrap) return true;
      return Boolean(node && node.closest && node.closest('#diagram'));
    };
    const recentTarget = (event) => {
      const click = lastClick;
      if (!click
        || !Number.isFinite(click.x) || !Number.isFinite(click.y)
        || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)
        || Math.abs(event.clientX - click.x) > 4 || Math.abs(event.clientY - click.y) > 4) return null;
      const elapsed = typeof event.timeStamp === 'number' && typeof click.stamp === 'number'
        ? event.timeStamp - click.stamp : Date.now() - click.time;
      return elapsed >= 0 && elapsed <= 1000 ? click.target : null;
    };
    const collapseOf = (node) => (node && node.closest ? node.closest('[data-collapse]') : null);
    const snapshotNodes = () => {
      const before = new Map();
      for (const symbol of state.scene.allSymbols ?? state.scene.symbols ?? []) before.set(symbol.key, { x: symbol.x, y: symbol.y });
      for (const row of state.scene.rows ?? []) before.set(row.key, { x: row.x, y: row.y });
      return before;
    };
    const snapshotBlocks = () => {
      const before = new Map();
      for (const block of state.scene.logicBlocks ?? []) {
        before.set(block.key, { x: block.x, y: block.y, frameWidth: block.frame.width, frameHeight: block.frame.height });
      }
      return before;
    };
    const changedNodes = (before) => {
      const nodes = {};
      for (const symbol of state.scene.allSymbols ?? state.scene.symbols ?? []) {
        const old = before.get(symbol.key);
        if (old && (old.x !== symbol.x || old.y !== symbol.y)) nodes[symbol.key] = { x: symbol.x, y: symbol.y };
      }
      for (const row of state.scene.rows ?? []) {
        const old = before.get(row.key);
        if (old && (old.x !== row.x || old.y !== row.y)) nodes[row.key] = { x: row.x, y: row.y };
      }
      return nodes;
    };
    const changedEntries = (before, storedIds) => {
      const logicBlocks = {};
      for (const block of state.scene.logicBlocks ?? []) {
        const old = before.get(block.key);
        if (!old || (old.x === block.x && old.y === block.y)) continue;
        if (!block.collapsed && !block.empty && !storedIds.has(String(block.id))) continue;
        logicBlocks[String(block.id)] = { collapsed: Boolean(block.collapsed), x: block.x, y: block.y };
      }
      return logicBlocks;
    };
    const dragPlanFor = (target) => {
      const symbols = new Set();
      const rows = new Set();
      const blocks = new Set();
      const addSymbol = (symbol) => { if (symbol) symbols.add(symbol); };
      const addRow = (row) => { if (row) rows.add(row); };
      const addBlock = (block) => {
        if (!block) return;
        const subtree = window.LiveSchematicScene.blockSubtree(state.scene, block.id);
        for (const symbol of subtree.symbols) addSymbol(symbol);
        for (const item of subtree.blocks) blocks.add(item);
      };
      const expand = (item) => {
        if (item.kind === 'symbol') addSymbol(findSymbol(item));
        else if (item.kind === 'logicBlock') addBlock(findBlock(item));
        else if (item.kind === 'row') addRow(findRow(item));
      };
      if (state.selection.some((item) => sameTarget(item, target))) for (const item of state.selection) expand(item);
      else expand(target);
      return { symbols: [...symbols], rows: [...rows], blocks: [...blocks] };
    };
    const captureDrag = (target, event) => {
      const plan = dragPlanFor(target);
      const origins = [];
      for (const symbol of plan.symbols) origins.push({ kind: 'symbol', item: symbol, x: symbol.x, y: symbol.y });
      for (const row of plan.rows) origins.push({ kind: 'row', item: row, x: row.x, y: row.y });
      for (const block of plan.blocks) origins.push({ kind: 'block', item: block, x: block.x, y: block.y });
      if (!origins.length) return null;
      return {
        x: event.clientX,
        y: event.clientY,
        pointerId: event.pointerId,
        moved: false,
        origins,
        nodesBefore: snapshotNodes(),
        blocksBefore: snapshotBlocks(),
        storedIds: new Set(Object.keys(state.layout.logicBlocks ?? {})),
      };
    };
    const pruneSelection = () => {
      if (!state.scene) return false;
      const next = state.selection.filter((target) => {
        if (target.kind === 'row' || target.kind === 'wire') return true;
        if (target.kind === 'symbol') return Boolean(findSymbol(target));
        if (target.kind === 'logicBlock') {
          const block = findBlock(target);
          return Boolean(block && !block.hidden);
        }
        return false;
      });
      const changed = !sameSelection(next, state.selection);
      state.selection = next;
      refreshInspector();
      return changed;
    };
    const toggleCollapse = (id) => {
      if (!state.scene) return;
      const block = (state.scene.logicBlocks ?? []).find((candidate) => String(candidate.id) === String(id));
      if (!block || block.hidden) return;
      const nodesBefore = snapshotNodes();
      const blocksBefore = snapshotBlocks();
      const storedIds = new Set(Object.keys(state.layout.logicBlocks ?? {}));
      const previous = state.layout.logicBlocks?.[String(block.id)];
      const oldX = block.x;
      const oldY = block.y;
      const collapsing = !block.collapsed;
      block.collapsed = collapsing;
      const entry = collapsing
        ? { collapsed: true, x: oldX, y: oldY }
        : {
          collapsed: false,
          x: previous && Number.isFinite(previous.x) ? previous.x : oldX,
          y: previous && Number.isFinite(previous.y) ? previous.y : oldY,
        };
      window.LiveSchematicScene.syncScene(state.scene);
      if (!collapsing) window.LiveSchematicScene.resolveOverlaps(state.scene, { blocks: [block.id] });
      state.routes = window.LiveSchematicScene.routes(state.scene);
      pruneSelection();
      const logicBlocks = changedEntries(blocksBefore, storedIds);
      logicBlocks[String(block.id)] = entry;
      mergeLayoutUpdates({ nodes: changedNodes(nodesBefore), logicBlocks });
      draw();
      write($('status'), state.layout.foreign ? 'Layout changed on screen only: the stored layout document is read only.' : 'Saving layout…');
    };
    const release = (save) => {
      if (!pressed) return;
      const drag = pressed;
      pressed = null;
      if (drag.moved && drag.pointerId !== undefined && typeof canvas.releasePointerCapture === 'function') {
        try { canvas.releasePointerCapture(drag.pointerId); } catch (error) { /* no longer captured */ }
      }
      if (!drag.moved) {
        if (suppressDouble && ++cleanClicks >= 2) {
          suppressDouble = false;
          cleanClicks = 0;
        }
        return;
      }
      suppressDouble = true;
      suppressClick = save;
      cleanClicks = 0;
      if (!save) {
        let changed = false;
        for (const origin of drag.origins) {
          if (origin.item.x !== origin.x || origin.item.y !== origin.y) {
            origin.item.x = origin.x;
            origin.item.y = origin.y;
            changed = true;
          }
        }
        if (changed) {
          window.LiveSchematicScene.syncScene(state.scene);
          state.routes = window.LiveSchematicScene.routes(state.scene);
          draw();
        }
        return;
      }
      if (!drag.origins.some((origin) => origin.item.x !== origin.x || origin.item.y !== origin.y)) return;
      const grown = [];
      for (const block of state.scene.logicBlocks ?? []) {
        const before = drag.blocksBefore.get(block.key);
        if (before && (block.frame.width > before.frameWidth || block.frame.height > before.frameHeight)) grown.push(block.id);
      }
      if (grown.length) {
        window.LiveSchematicScene.resolveOverlaps(state.scene, { blocks: grown });
        state.routes = window.LiveSchematicScene.routes(state.scene);
        draw();
      }
      mergeLayoutUpdates({
        nodes: changedNodes(drag.nodesBefore),
        logicBlocks: changedEntries(drag.blocksBefore, drag.storedIds),
      });
      write($('status'), state.layout.foreign ? 'Moved on screen only: the stored layout document is read only.' : 'Saving position…');
    };
    root.addEventListener('pointerdown', (event) => {
      if (!state.scene || event.button !== 0) return;
      suppressClick = false;
      if (collapseOf(event.target)) return;
      const target = targetOf(event.target);
      if (!target || (target.kind !== 'symbol' && target.kind !== 'row' && target.kind !== 'logicBlock')) return;
      pressed = captureDrag(target, event);
    });
    root.addEventListener('pointermove', (event) => {
      if (!pressed) return;
      // A pointerup lost outside the page leaves the next move with no buttons
      // held: cancel the drag instead of following the pointer and saving it.
      if (event.buttons === 0) {
        release(false);
        return;
      }
      const dx = event.clientX - pressed.x;
      const dy = event.clientY - pressed.y;
      if (!pressed.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      if (!pressed.moved) {
        pressed.moved = true;
        // Capture only once the pointer has moved far enough to be a drag: a
        // plain click must keep its original text or shape as the click target.
        // The canvas survives draw() replacing its children, so a pointerup
        // outside the page still reaches this drag.
        if (pressed.pointerId !== undefined && typeof canvas.setPointerCapture === 'function') {
          try { canvas.setPointerCapture(pressed.pointerId); } catch (error) { /* the buttons check below still ends the drag */ }
        }
      }
      const stepX = Math.round(dx / GRID) * GRID;
      const stepY = Math.round(dy / GRID) * GRID;
      let changed = false;
      for (const origin of pressed.origins) {
        const x = origin.x + stepX;
        const y = origin.y + stepY;
        if (origin.item.x !== x || origin.item.y !== y) {
          origin.item.x = x;
          origin.item.y = y;
          changed = true;
        }
      }
      if (!changed) return;
      window.LiveSchematicScene.syncScene(state.scene);
      state.routes = window.LiveSchematicScene.routes(state.scene);
      draw();
    });
    root.addEventListener('pointerup', () => release(true));
    root.addEventListener('pointercancel', () => release(false));
    root.addEventListener('lostpointercapture', () => release(false));
    root.addEventListener('click', (event) => {
      if (!inCanvas(event.target)) return;
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      const collapse = collapseOf(event.target);
      if (collapse) {
        toggleCollapse(collapse.getAttribute('data-collapse'));
        return;
      }
      const target = targetOf(event.target);
      const modified = Boolean(event.ctrlKey || event.metaKey);
      if (modified) {
        if (!target || (target.kind !== 'symbol' && target.kind !== 'logicBlock')) return;
        lastClick = { target, x: event.clientX, y: event.clientY, time: Date.now(), stamp: event.timeStamp };
        toggleTarget(target);
        return;
      }
      lastClick = target ? { target, x: event.clientX, y: event.clientY, time: Date.now(), stamp: event.timeStamp } : null;
      select(target);
    });
    root.addEventListener('dblclick', (event) => {
      if (!state.scene || suppressDouble) return;
      if (event.button !== undefined && event.button !== null && event.button !== 0) return;
      if (pressed && pressed.moved) return;
      if (!inCanvas(event.target) && !inInspector(event.target)) return;
      if (collapseOf(event.target)) return;
      const target = inInspector(event.target) ? null : targetOf(event.target);
      const message = sourceMessageOf(target || recentTarget(event));
      if (message) {
        lastClick = null;
        api.postMessage(message);
      }
    });
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        select(null);
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (collapseOf(event.target)) return;
      const target = targetOf(event.target);
      if (target) {
        event.preventDefault();
        select(target);
      }
    });
    $('inspect-source').addEventListener('click', () => {
      if (state.selection.length !== 1) return;
      const message = sourceMessageOf(state.selection[0]);
      if (message) api.postMessage(message);
    });
    $('group-selection').addEventListener('click', () => {
      const message = groupMessage();
      if (message) api.postMessage(message);
    });
    $('rename-block').addEventListener('click', () => {
      const message = renameMessage();
      if (message) api.postMessage(message);
    });
    $('remove-members').addEventListener('click', () => {
      const message = removeMessage();
      if (message) api.postMessage(message);
    });
    $('refresh').addEventListener('click', () => api.postMessage({ type: 'refresh' }));
    $('retry').addEventListener('click', () => api.postMessage({ type: 'refresh' }));
    root.addEventListener('message', (event) => {
      const message = event.data;
      if (!message || typeof message !== 'object') return;
      if (message.type === 'render') render(message);
      else if (message.type === 'error') showError(message);
      else if (message.type === 'status') write($('status'), message.text || '');
      else if (message.type === 'busy') {
        body.setAttribute('data-state', 'busy');
        write($('status'), message.text || 'Loading…');
      }
    });
    updateButtons();
    api.postMessage({ type: 'ready' });
  }

  // The webview runs this file as a plain script, so `window` is the one
  // global it may use; the page instance gets its own root from createPage.
  window.LiveSchematicPage = { createPage };
})();
