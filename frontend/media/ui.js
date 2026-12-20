// The preview page: a draw.io-style schematic canvas, the inspector, and the
// message protocol with the extension host.
//
// Self-contained by design. It is loaded as a plain script (no modules, no
// require, no build step) and uses only DOM APIs, so it runs under the
// webview's CSP without inline handlers. The two collaborators come from
// scene.js, which is loaded first:
//
//   window.LiveSchematicScene.buildLayout(graph, { targets, fixed }) -> { scene, routes }
//   window.LiveSchematicScene.routes(scene) -> [{ net, weight, segments, ... }]
//
// Host -> page: { type: 'render', graph, targets, layout, notices }
//               { type: 'status', text } | { type: 'busy', text }
//               { type: 'error', title, message, url }
// Page -> host: { type: 'ready' }
//               { type: 'refresh' }
//               { type: 'source', module, kind: 'instance' | 'block' | 'port' | 'net', name }
//               { type: 'move', key, x, y }
//
// The page never fetches: every backend request, including the layout
// document, belongs to the extension host. Backend text reaches the page only
// through textContent, never innerHTML.
(function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const ARROW = 7;
  const { GRID, snapPhase } = window.LiveSchematicScene;
  const PHASE = GRID / 2;
  const snap = (value) => Math.max(PHASE, snapPhase(value));

  // The page renders inside a themed webview; webview.css stamps whether the
  // theme is dark on the body, which is all the computed colours need.
  function createPage({ api, root }) {
    const doc = root.document;
    const body = doc.body;
    const BODY_DARK = body.getAttribute('data-kind') === 'dark';
    const state = { graph: null, targets: [], layout: { nodes: {}, foreign: false, reason: 'empty' }, scene: null, routes: [], selection: null };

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
    // The subtitle of a box: `line N` for a block, the target name for an
    // instance. The full domain label, with reset and reset kind, is in the
    // box's tooltip and the inspector's line.
    function subtitleOf(symbol) {
      const text = symbol.kind === 'block' ? `line ${symbol.line === null ? '?' : symbol.line}` : symbol.name;
      return fit(text, budget(5.2));
    }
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

    function draw() {
      const scene = state.scene;
      const canvas = $('diagram');
      clear(canvas);
      if (!scene) return;
      canvas.setAttribute('viewBox', `0 0 ${Math.max(1, scene.width)} ${Math.max(1, scene.height)}`);
      canvas.setAttribute('width', String(Math.max(1, scene.width)));
      canvas.setAttribute('height', String(Math.max(1, scene.height)));
      gridPattern();
      svgNode('rect', { x: 0, y: 0, width: scene.width, height: scene.height, fill: 'url(#grid-major)', class: 'canvas' }, canvas);
      const wires = svgNode('g', { class: 'wires' }, canvas);
      for (const entry of state.routes) {
        const selected = state.selection && state.selection.kind === 'wire' && state.selection.net === entry.net;
        const group = svgNode('g', { class: `wire weight-${entry.weight} dir-${entry.direction}${entry.bus ? ' bus' : ''}${selected ? ' selected' : ''}`, 'data-net': entry.net, tabindex: 0, role: 'img', 'aria-label': `net ${entry.net}` }, wires);
        svgNode('path', { d: pathOf(entry.segments), class: 'wire-line', 'stroke-width': strokeWeight(entry) }, group);
        const wire = scene.wires.find((candidate) => candidate.net === entry.net);
        for (const point of wire.consumers) arrowHead(group, point);
        svgNode('title', { text: `${entry.net} · ${entry.dataType || 'net'} · width ${entry.width === null ? '?' : entry.width} · ${entry.direction}${entry.bus ? ' · bus' : ''}` }, group);
      }
      const symbols = svgNode('g', { class: 'symbols' }, canvas);
      for (const row of scene.rows) drawRow(symbols, row);
      for (const symbol of scene.symbols) drawSymbol(symbols, symbol);
      drawHandles();
    }

    // Selection handles: a dashed outline and eight square handles, the way a
    // diagram editor shows what a drag will move.
    function drawHandles() {
      const selection = state.selection;
      if (!selection || (selection.kind !== 'symbol' && selection.kind !== 'row')) return;
      const item = selection.kind === 'symbol' ? state.scene.symbols.find((symbol) => symbol.key === selection.key) : state.scene.rows.find((row) => row.key === selection.key);
      if (!item) return;
      const width = selection.kind === 'symbol' ? item.width : item.width2;
      const height = item.height;
      const layer = svgNode('g', { class: 'handles' }, $('diagram'));
      svgNode('rect', { x: item.x - 4, y: item.y - 4, width: width + 8, height: height + 8, class: 'selection-outline' }, layer);
      const points = [
        [item.x - 4, item.y - 4], [item.x + width / 2, item.y - 4], [item.x + width + 4, item.y - 4],
        [item.x - 4, item.y + height / 2], [item.x + width + 4, item.y + height / 2],
        [item.x - 4, item.y + height + 4], [item.x + width / 2, item.y + height + 4], [item.x + width + 4, item.y + height + 4],
      ];
      for (const [x, y] of points) svgNode('rect', { x: x - 3, y: y - 3, width: 6, height: 6, class: 'selection-handle' }, layer);
    }

    function drawSymbol(parent, symbol) {
      const selected = state.selection && state.selection.kind === 'symbol' && state.selection.key === symbol.key;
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
      // The subtitle is one line that must stay inside the box, and the full
      // domain label (reset, reset kind, reset edge) goes to the inspector,
      // where there is room for it, and to the block's tooltip.
      const subtitle = subtitleOf(symbol);
      svgNode('text', { x: 10, y: 31, class: 'sub', text: subtitle.text }, group);
      if (subtitle.full) details.push(subtitle.full);
      if (symbol.kind === 'block') details.push(symbol.domainLabel);
      if (symbol.kind === 'block' && symbol.enables.length) {
        // The badge takes its own row at the bottom of the box, under the pins,
        // so it never shares a line with the subtitle.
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
      if (symbol.resolved === false) svgNode('text', { x: 10, y: symbol.height - 7, class: 'flag', text: 'pins from this graph only' }, group);
    }

    function drawRow(parent, row) {
      const selected = state.selection && state.selection.kind === 'row' && state.selection.key === row.key;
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

    function drawLegend() {
      const box = $('legend');
      const items = [];
      const seen = new Set();
      for (const symbol of state.scene ? state.scene.symbols : []) {
        if (symbol.kind !== 'block' || seen.has(symbol.domainKey)) continue;
        seen.add(symbol.domainKey);
        const item = htmlNode('span', { class: 'item' });
        const swatch = htmlNode('span', { class: 'swatch' }, item);
        swatch.style.background = domainColour(symbol.domainKey) || 'transparent';
        if (!symbol.domainKey) swatch.classList.add('plain');
        htmlNode('span', { text: symbol.domainLabel }, item);
        items.push(item);
      }
      const bus = htmlNode('span', { class: 'item' });
      htmlNode('span', { class: 'line thick' }, bus);
      htmlNode('span', { text: 'bus (width > 1)' }, bus);
      items.push(bus);
      const flow = htmlNode('span', { class: 'item' });
      htmlNode('span', { class: 'line arrow' }, flow);
      htmlNode('span', { text: 'arrow at the consumer: signal flow' }, flow);
      items.push(flow);
      items.push(htmlNode('span', { class: 'item', text: 'EN badge · enables, outside the clock domain' }));
      fill(box, items);
      box.hidden = !state.scene;
    }

    // ---- inspector -------------------------------------------------------
    function select(target) {
      state.selection = target;
      $('inspector').hidden = !target;
      $('main').setAttribute('data-inspector', target ? 'open' : 'closed');
      if (target) describe(target);
      draw();
    }

    function describe(target) {
      const facts = [];
      const pins = [];
      let title = '';
      let source = false;
      if (target.kind === 'symbol') {
        const symbol = state.scene.symbols.find((candidate) => candidate.key === target.key);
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
        const row = state.scene.rows.find((candidate) => candidate.key === target.key);
        if (!row) return;
        title = `${row.direction} port ${row.name}`;
        facts.push(['Net', row.net]);
        facts.push(['Width', row.width === null ? 'unknown' : row.width]);
        if (row.domainLabel) facts.push(['Clock domain', row.domainLabel]);
        const location = sourceFact(row.source);
        if (location) facts.push(['Source', location]);
        source = true;
      } else {
        const wire = wiresOf(target.net);
        title = `net ${target.net}`;
        facts.push(['Type', wire ? wire.dataType : 'net']);
        facts.push(['Width', wire ? (wire.width === null ? 'unknown' : wire.width) : 'unknown']);
        facts.push(['Drivers', String(wire ? wire.drivers.length : 0)]);
        facts.push(['Consumers', String(wire ? wire.consumers.length : 0)]);
        const location = sourceFact(wire?.source);
        if (location) facts.push(['Source', location]);
        source = true;
      }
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

    function wiresOf(net) {
      return state.scene ? state.scene.wires.find((wire) => wire.net === net) : null;
    }

    const sourceFact = (source) => (source && typeof source.file === 'string' && source.start_line !== null && source.start_line !== undefined
      ? `${source.file}:${source.start_line}`
      : null);

    function sourceMessageOf(target) {
      if (!target || !state.scene || !state.graph) return null;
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

    function rebuild() {
      const layout = window.LiveSchematicScene.buildLayout(state.graph, { targets: state.targets, fixed: state.layout.nodes });
      state.scene = layout.scene;
      state.routes = layout.routes;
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
      $('legend').hidden = true;
      write($('status'), '');
      state.scene = null;
      state.routes = [];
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
      state.graph = message.graph;
      state.targets = message.targets || [];
      state.layout = message.layout || { nodes: {}, foreign: false, reason: 'empty' };
      state.selection = null;
      $('inspector').hidden = true;
      $('error').hidden = true;
      body.setAttribute('data-state', 'busy');
      $('main').setAttribute('data-inspector', 'closed');
      write($('title'), message.graph.name === null || message.graph.name === undefined ? 'Live Schematic' : message.graph.name);
      const parameters = Object.entries(message.graph.parameters || {});
      $('variant').hidden = parameters.length === 0;
      write($('variant'), parameters.map(([key, value]) => `${key}=${value}`).join(', '));
      const badge = $('layout-state');
      badge.hidden = false;
      if (state.layout.foreign) {
        badge.setAttribute('data-foreign', 'true');
        write(badge, 'foreign layout · read-only');
        badge.title = `The stored layout document cannot be used by this preview (${state.layout.reason}). It is shown with automatic positions and never overwritten.`;
      } else {
        badge.removeAttribute('data-foreign');
        write(badge, 'layout saved per variant');
        badge.title = 'Symbol positions are saved in this parameter variant\'s layout document. Drag a symbol to move it.';
      }
      rebuild();
      showNotices([].concat(message.notices || [], state.scene.problems.map((problem) => `Graph: ${problem}`)));
      drawLegend();
      draw();
      body.setAttribute('data-state', 'ready');
      write($('status'), `Ready · ${state.scene.rows.length} ports · ${state.scene.symbols.length} symbols · ${state.scene.wires.length} nets`);
    }

    // ---- interaction -----------------------------------------------------
    function targetOf(node) {
      const element = node && node.closest ? node.closest('[data-key]') : null;
      if (!element) {
        const wire = node && node.closest ? node.closest('[data-net]') : null;
        return wire ? { kind: 'wire', net: wire.getAttribute('data-net') } : null;
      }
      const key = element.getAttribute('data-key');
      return key.indexOf('port:') === 0 ? { kind: 'row', key: key } : { kind: 'symbol', key: key };
    }

    let pressed = null;
    let suppressDouble = false;
    let cleanClicks = 0;
    const canvas = $('diagram');
    const redraw = (item) => {
      if (item.pointOf) for (const pin of [...item.inPins, ...item.controls, ...item.outPins]) pin.point = item.pointOf(pin);
      state.routes = window.LiveSchematicScene.routes(state.scene);
      draw();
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
      cleanClicks = 0;
      if (!save) {
        if (drag.item.x !== drag.originX || drag.item.y !== drag.originY) {
          drag.item.x = drag.originX;
          drag.item.y = drag.originY;
          redraw(drag.item);
        }
        return;
      }
      if (drag.item.x === drag.originX && drag.item.y === drag.originY) return;
      api.postMessage({ type: 'move', key: drag.item.key, x: drag.item.x, y: drag.item.y });
      write($('status'), state.layout.foreign ? 'Moved on screen only: the stored layout document is read only.' : 'Saving position…');
    };
    root.addEventListener('pointerdown', (event) => {
      if (!state.scene || event.button !== 0) return;
      const target = targetOf(event.target);
      if (!target || (target.kind !== 'symbol' && target.kind !== 'row')) return;
      const item = target.kind === 'symbol'
        ? state.scene.symbols.find((candidate) => candidate.key === target.key)
        : state.scene.rows.find((candidate) => candidate.key === target.key);
      if (!item) return;
      pressed = { item, kind: target.kind, x: event.clientX, y: event.clientY, originX: item.x, originY: item.y, pointerId: event.pointerId, moved: false };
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
        select({ kind: pressed.kind, key: pressed.item.key });
        pressed.moved = true;
        // Capture only once the pointer has moved far enough to be a drag: a
        // plain click must keep its original text or shape as the click target.
        // The canvas survives draw() replacing its children, so a pointerup
        // outside the page still reaches this drag.
        if (pressed.pointerId !== undefined && typeof canvas.setPointerCapture === 'function') {
          try { canvas.setPointerCapture(pressed.pointerId); } catch (error) { /* the buttons check below still ends the drag */ }
        }
      }
      const item = pressed.item;
      const x = snap(pressed.originX + dx);
      const y = snap(pressed.originY + dy);
      if (item.x === x && item.y === y) return;
      item.x = x;
      item.y = y;
      redraw(item);
    });
    root.addEventListener('pointerup', () => release(true));
    root.addEventListener('pointercancel', () => release(false));
    root.addEventListener('lostpointercapture', () => release(false));
    root.addEventListener('click', (event) => {
      const target = targetOf(event.target);
      select(target);
    });
    root.addEventListener('dblclick', (event) => {
      if (!state.scene || suppressDouble) return;
      if (event.button !== undefined && event.button !== null && event.button !== 0) return;
      if (pressed && pressed.moved) return;
      const message = sourceMessageOf(targetOf(event.target));
      if (message) api.postMessage(message);
    });
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        select(null);
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = targetOf(event.target);
      if (target) {
        event.preventDefault();
        select(target);
      }
    });
    $('inspect-source').addEventListener('click', () => {
      const message = sourceMessageOf(state.selection);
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
    api.postMessage({ type: 'ready' });
  }

  // The webview runs this file as a plain script, so `window` is the one
  // global it may use; the page instance gets its own root from createPage.
  window.LiveSchematicPage = { createPage };
})();
