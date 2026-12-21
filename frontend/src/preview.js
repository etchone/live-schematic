'use strict';

// The preview's model, without `vscode`. Extension.js supplies the requests and
// the panels; this file decides what to request, in which order, and what the
// page receives. node:test drives it with a scripted client.
//
// A load of one preview:
//   0. POST /api/reload                       only when the user asked to
//                                             refresh the project; rescans the
//                                             files before anything is read
//   1. GET /api/modules/<m>[?params]          the graph of one variant
//   2. GET /api/modules/<t>[?params]          the target graph of each distinct
//                                             instance target, for its pins
// The layout document comes from the graph itself (its `layout` field), so a
// failed read can never be mistaken for "no document": a failed graph read is
// an error and nothing is ever written over an unread document.
//
// Layout and logic block changes are saved through one queue per preview:
// each layout save re-reads the latest document, merges its entries and writes
// the whole document back, so two changes in a row cannot overwrite each other
// out of order.

const { readLayout, withLayout } = require('./layout');
const { variantKey } = require('../media/scene');

// One graph read answered with JSON but not with this module: the backend's
// routing or the URL is wrong, and drawing it would show the wrong schematic.
function checkGraph(graph, module) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) throw new Error(`The backend did not answer with a module graph for ${JSON.stringify(module)}.`);
  if (graph.name !== module) throw new Error(`The backend answered ${JSON.stringify(module)} with the graph of ${JSON.stringify(graph.name)}.`);
  for (const field of ['ports', 'instances', 'nets', 'blocks', 'domains', 'logic_blocks']) {
    if (!Array.isArray(graph[field])) throw new Error(`The graph of ${JSON.stringify(module)} has no ${field} list.`);
  }
  return graph;
}

class PreviewModel {
  constructor({ client, onUpdate, onStatus }) {
    this.client = client;
    this.onUpdate = onUpdate ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.request = null;
    this.generation = 0;
    this.phase = 'empty'; // empty | loading | ready | error
    this.layout = readLayout(null);
  }

  // The variant this preview shows, or null before the first load.
  get variant() {
    return this.request;
  }

  title() {
    if (!this.request) return 'Live Schematic';
    const parameters = Object.entries(this.request.parameters);
    return parameters.length ? `${this.request.module} (${parameters.map(([key, value]) => `${key}=${value}`).join(', ')})` : this.request.module;
  }

  // Drops a superseded load: the panel was closed or another module was asked
  // for before the answer arrived.
  dispose() {
    this.generation += 1;
    this.request?.controller?.abort();
  }

  // Re-sends the last message, for a page that finished loading after it: the
  // page reports `ready` once, and anything posted before that is dropped, so a
  // fast error or a cached render must be replayed rather than lost.
  replay() {
    if (this.last) this.onUpdate(this.last);
  }

  // Shows another module or variant and loads it.
  async open(request) {
    this.request = { module: request.module, parameters: { ...(request.parameters ?? {}) } };
    this.layout = readLayout(null);
    return this.reload();
  }

  // Reloads the current variant. A newer load supersedes a running one, aborting
  // whichever request (project rescan or graph read) is in flight. With
  // `reloadProject` the user explicitly refreshed the project: the rescan must
  // succeed first, and only then is the graph read again. Every other caller
  // (opening the panel, a settings change) reads the current publication
  // without rescanning the project.
  async reload(options = {}) {
    if (!this.request) return;
    const generation = ++this.generation;
    this.request.controller?.abort();
    const controller = new AbortController();
    this.request.controller = controller;
    this.phase = 'loading';
    this.last = null;
    this.error = null;
    const refreshProject = options.reloadProject === true;
    const { module, parameters } = this.request;
    this.onUpdate({ type: 'busy', text: refreshProject ? `Refreshing the project for ${this.title()}…` : `Loading ${this.title()}…` });
    try {
      let projectNotice = null;
      if (refreshProject) {
        const project = await this.client.reloadProject(controller.signal);
        if (generation !== this.generation) return;
        const changed = project?.changed === true;
        projectNotice = changed ? 'Project files changed; the preview was refreshed.' : 'No project files changed; the preview was refreshed.';
        this.onUpdate({ type: 'busy', text: `${changed ? 'Project files changed' : 'No project files changed'}; loading ${this.title()}…` });
      }
      const graph = checkGraph(await this.client.getGraph(module, parameters, controller.signal), module);
      if (generation !== this.generation) return;
      const notices = [];
      if (projectNotice) notices.push(projectNotice);
      const targets = [];
      const wanted = new Map();
      for (const instance of graph.instances ?? []) {
        // One target module can be instantiated with several parameter
        // combinations, and the backend publishes each as a separate variant
        // with its own ports. The graph name alone is not a key.
        const key = variantKey(instance.target, instance.parameters);
        if (!wanted.has(key)) wanted.set(key, { module: instance.target, parameters: { ...(instance.parameters ?? {}) } });
      }
      for (const target of wanted.values()) {
        try {
          const targetGraph = checkGraph(await this.client.getGraph(target.module, target.parameters, controller.signal), target.module);
          if (generation !== this.generation) return;
          targets.push(targetGraph);
        } catch (error) {
          if (generation !== this.generation) return;
          const variant = Object.entries(target.parameters).map(([key, value]) => `${key}=${value}`).join(', ');
          notices.push(`Pins of ${target.module}${variant ? ` (${variant})` : ''} are not shown: ${error.message}`);
        }
      }
      this.layout = readLayout(graph.layout ?? null);
      this.phase = 'ready';
      this.last = {
        type: 'render',
        graph,
        targets,
        layout: { nodes: this.layout.nodes, logicBlocks: this.layout.logicBlocks, foreign: this.layout.foreign, reason: this.layout.reason },
        notices,
      };
      this.onUpdate(this.last);
    } catch (error) {
      // A superseded load was aborted by reload/dispose: the newer load owns
      // the panel, so this error must not reach the page.
      if (generation !== this.generation) return;
      this.phase = 'error';
      this.error = error;
      this.last = { type: 'error', title: `Could not load ${this.title()}`, message: error.message, url: error.url ?? null };
      this.onUpdate(this.last);
    }
  }

  enqueue(work) {
    this.queue = (this.queue ?? Promise.resolve()).then(work, work);
    return this.queue;
  }

  // Starts from the document the backend holds, merges the entries and writes
  // the whole document back. The caller owns serialisation.
  async persistLayout(updates) {
    if (!this.request || this.layout.foreign) {
      this.onStatus('Layout not saved: the stored layout document is read-only.');
      return { written: false };
    }
    const { module, parameters } = this.request;
    try {
      const stored = await this.client.getLayout(module, parameters);
      const current = readLayout(stored);
      if (current.foreign) {
        // The stored document changed to one this preview cannot read since
        // it loaded (another editor wrote it). It stays untouched.
        this.layout = current;
        this.onStatus(`Layout not saved: ${current.reason}.`);
        return { written: false };
      }
      const document = withLayout(current.document, updates);
      await this.client.putLayout(module, parameters, document);
      this.layout = readLayout(document);
      this.onStatus('Layout saved.');
      return { written: true };
    } catch (error) {
      this.onStatus(`Layout not saved: ${error.message}`);
      return { written: false };
    }
  }

  // Records moved nodes and moved/collapsed logic blocks. Queued: only one
  // save runs at a time, and every save starts from the document the backend
  // holds, so a burst of drags ends with every entry stored.
  saveLayout(updates) {
    return this.enqueue(() => this.persistLayout(updates));
  }

  savePosition(key, x, y) {
    return this.saveLayout({ nodes: { [key]: { x, y } } });
  }

  createLogicBlock({ name, parent, members }) {
    return this.enqueue(async () => {
      if (!this.request) throw new Error('No preview is open.');
      const { module, parameters } = this.request;
      const block = await this.client.createLogicBlock(module, parameters, { name, parent: parent ?? null, members });
      await this.reload();
      return block ?? true;
    });
  }

  renameLogicBlock(id, name) {
    return this.enqueue(async () => {
      if (!this.request) throw new Error('No preview is open.');
      const { module, parameters } = this.request;
      await this.client.updateLogicBlock(module, id, parameters, { name });
      await this.reload();
      return true;
    });
  }

  removeLogicBlockMembers({ owner, members, box }) {
    return this.enqueue(async () => {
      if (!this.request) throw new Error('No preview is open.');
      const { module, parameters } = this.request;
      const answer = await this.client.getLogicBlocks(module, parameters);
      const blocks = answer && Array.isArray(answer.logic_blocks) ? answer.logic_blocks : null;
      if (!blocks) throw new Error('The backend did not answer with a logic block list.');
      const block = blocks.find((candidate) => candidate && String(candidate.id) === String(owner));
      if (!block) throw new Error(`Logic block ${owner} was not found.`);
      const current = Array.isArray(block.members) ? block.members.map(({ kind, name }) => ({ kind, name })) : [];
      for (const member of members) {
        if (!current.some((candidate) => candidate.kind === member.kind && candidate.name === member.name)) {
          throw new Error(`Logic block ${owner} has no member ${member.kind} ${JSON.stringify(member.name)}.`);
        }
      }
      const remove = new Set(members.map(({ kind, name }) => `${kind}\u0000${name}`));
      const remaining = current.filter((member) => !remove.has(`${member.kind}\u0000${member.name}`));
      await this.client.putLogicBlockMembers(module, owner, parameters, { members: remaining });
      let layoutFailure = null;
      if (remaining.length === 0 && box !== undefined) {
        const saved = await this.persistLayout({ logicBlocks: { [String(owner)]: { collapsed: false, x: box.x, y: box.y } } });
        if (!saved.written) {
          layoutFailure = this.layout.foreign
            ? 'The logic block position was not saved: the stored layout document is read-only.'
            : 'The logic block position was not saved.';
        }
      }
      await this.reload();
      if (layoutFailure) this.onStatus(layoutFailure);
      return true;
    });
  }
}

module.exports = { PreviewModel };
