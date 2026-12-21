#!/usr/bin/env node
'use strict';

// Test harness shared by the frontend tests. No dependencies beyond Node.
//
//   loadScene()     evaluates src/scene.js the way the page does: as a plain
//                   script in a fresh context that only has `window`
//   loadPage()      the same for media/ui.js plus src/scene.js, against a
//                   minimal DOM that records what the page draws
//   MockClient      a scripted backend: asserts every request, serves fixtures
//   Fixtures        the real backend responses under test/fixtures
//
// The DOM is deliberately small: the page may only use the APIs implemented
// here, which keeps it to the ones available in a webview.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

// ---- script loading -------------------------------------------------------

function runScript(file, sandbox) {
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  return context;
}

function loadScene() {
  const context = runScript(path.join(ROOT, 'media', 'scene.js'), { window: {} });
  return context.window.LiveSchematicScene;
}

function loadPage() {
  const context = runScript(path.join(ROOT, 'media', 'scene.js'), { window: {} });
  return { scene: context.window.LiveSchematicScene, file: path.join(ROOT, 'media', 'ui.js') };
}

// ---- the minimal DOM ------------------------------------------------------

class TextNode {
  constructor(value) {
    this.nodeType = 3;
    this.data = String(value);
    this.parentNode = null;
  }
  get textContent() {
    return this.data;
  }
  set textContent(value) {
    this.data = String(value);
  }
}

class Element {
  constructor(tagName, namespaceURI = null, ownerDocument) {
    this.nodeType = 1;
    this.tagName = tagName;
    this.namespaceURI = namespaceURI;
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = { cssText: '', values: new Map(), setProperty: (name, value) => this.style.values.set(name, value) };
    this.hidden = false;
    this.title = '';
    this.disabled = false;
    this.dataset = {};
    this.className = '';
  }
  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  get classList() {
    const self = this;
    return {
      add: (name) => self.setAttribute('class', `${self.getAttribute('class') ?? ''} ${name}`.trim()),
      contains: (name) => String(self.getAttribute('class') ?? '').split(/\s+/).includes(name),
    };
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  get textContent() {
    return this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    if (value !== '' && value !== null && value !== undefined) this.appendChild(new TextNode(value));
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatch(type, event) {
    const target = { ...event, target: event?.target ?? this, defaultPrevented: false, propagationStopped: false };
    target.preventDefault = () => { target.defaultPrevented = true; };
    target.stopPropagation = () => { target.propagationStopped = true; };
    for (const listener of this.listeners.get(type) ?? []) listener(target);
    return target;
  }
  querySelector(selector) {
    const found = this.querySelectorAll(selector);
    return found.length ? found[0] : null;
  }
  querySelectorAll(selector) {
    const [attribute, value] = splitSelector(selector);
    const result = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue;
        if (!attribute) {
          if (child.tagName === selector || child.className.split(/\s+/).includes(selector.replace(/^\./, ''))) result.push(child);
        } else if (value === undefined) {
          if (child.getAttribute(attribute) !== null) result.push(child);
        } else if (child.getAttribute(attribute) === value) {
          result.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  closest(selector) {
    const parts = selector.split(',').map((part) => part.trim());
    let node = this;
    while (node && node.nodeType === 1) {
      for (const part of parts) {
        const [attribute, value] = splitSelector(part);
        if (attribute && node.getAttribute(attribute) !== null && (value === undefined || node.getAttribute(attribute) === value)) return node;
        if (!attribute && String(node.getAttribute('class') ?? '').split(/\s+/).includes(part.replace(/^\./, ''))) return node;
      }
      node = node.parentNode;
    }
    return null;
  }
  getElementById(id) {
    return this.querySelector(`[id=${id}]`);
  }
  setPointerCapture() {}
}

// "[a=b]", "[a]" or ".class" (classes are handled by the caller of this
// helper through classList) -> [attribute, value]
function splitSelector(selector) {
  const match = /^\[\s*([\w-]+)\s*(?:=\s*"?([^"\]]*)"?\s*)?\]$/.exec(selector);
  return match ? [match[1], match[2]] : [null, undefined];
}

// The page's document with the elements webview.js emits, so the tests load the
// real id set and the real attributes: the ids and the initial `hidden` flags
// are read from the generator's output rather than duplicated here.
function loadDocument(html) {
  const document = {
    createElementNS: (namespace, name) => new Element(name, namespace, document),
    createElement: (name) => new Element(name, null, document),
    getElementById: (id) => document.body.getElementById(id),
  };
  document.documentElement = new Element('html', null, document);
  document.head = new Element('head', null, document);
  document.body = new Element('body', null, document);
  document.documentElement.appendChild(document.body);
  // Every tag of the page becomes an element under the body, nested as far as
  // the generator nests it would not matter: the page only reaches elements by
  // id and by [data-key] / [data-net] lookups on the live drawing.
  for (const match of String(html).matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)) {
    const [, tag, attributes] = match;
    const id = /\bid="([^"]+)"/.exec(attributes)?.[1];
    if (!id) continue;
    const element = new Element(tag, tag === 'svg' ? 'http://www.w3.org/2000/svg' : null, document);
    for (const attribute of attributes.matchAll(/([[\w-]+)(?:="([^"]*)")?/g)) {
      const [, name, value] = attribute;
      if (name === 'id' || name === 'hidden') continue;
      element.setAttribute(name, value ?? '');
    }
    element.setAttribute('id', id);
    element.hidden = /\bhidden\b/.test(attributes);
    element.disabled = /\bdisabled\b/.test(attributes);
    document.body.appendChild(element);
  }
  // The nested <code> of the error URL, which the page writes to by id.
  document.body.dataset = {};
  return document;
}

// ---- page under test ------------------------------------------------------

// Builds the page exactly as webview.js does (same scripts, same ids) and
// returns it with the recorded posts. `messages` are dispatched to the window.
function createPage({ html, kind = 'dark' }) {
  const { scene } = loadPage();
  const document = loadDocument(html);
  document.body.setAttribute('data-kind', kind);
  const posted = [];
  const window = new Element('window');
  window.document = document;
  window.getComputedStyle = () => ({ getPropertyValue: () => '' });
  window.LiveSchematicScene = scene;
  // The page script is the file the packaging ships; it is evaluated in a
  // context that only sees this window, like the webview.
  const api = { postMessage: (message) => posted.push(message) };
  window.acquireVsCodeApi = () => api;
  const sandbox = { window, acquireVsCodeApi: () => api, getComputedStyle: window.getComputedStyle, console };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'media', 'ui.js'), 'utf8'), sandbox, { filename: 'media/ui.js' });
  window.LiveSchematicPage.createPage({ api, root: window });
  return {
    document,
    window,
    posted,
    scene,
    send: (message) => window.dispatch('message', { data: message }),
    click: (node) => window.dispatch('click', { target: node }),
    dblclick: (node) => window.dispatch('dblclick', { target: node }),
    pointer: (type, node, event = {}) => window.dispatch(type, { target: node, button: 0, ...event }),
    $: (id) => document.getElementById(id),
  };
}

// ---- fixtures -------------------------------------------------------------

const FIXTURES = ['top', 'leaf', 'signals', 'sink'];

function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `${name}.json`), 'utf8'));
}

// ---- mock backend ---------------------------------------------------------

class MockClient {
  constructor({ graphs = {}, layout = null, failures = {} } = {}) {
    this.graphs = graphs;
    this.layout = layout;
    this.failures = failures;
    this.calls = [];
    this.writes = [];
  }
  async getGraph(module, parameters = {}, signal) {
    this.calls.push({ method: 'getGraph', module, parameters: { ...parameters } });
    this.throwIf('getGraph', module);
    if (!(module in this.graphs)) throw fail(404, `module not found: ${module}`);
    return structuredClone(this.graphs[module]);
  }
  async getLayout(module, parameters = {}) {
    this.calls.push({ method: 'getLayout', module, parameters: { ...parameters } });
    this.throwIf('getLayout', module);
    return structuredClone(this.layout);
  }
  async putLayout(module, parameters, document) {
    this.calls.push({ method: 'putLayout', module, parameters: { ...parameters } });
    this.throwIf('putLayout', module);
    this.writes.push(structuredClone(document));
    this.layout = structuredClone(document);
    return { status: 'ok' };
  }
  async getSource(module, parameters = {}, signal) {
    this.calls.push({ method: 'getSource', module, parameters: { ...parameters }, signal });
    this.throwIf('getSource', module);
    return { file: 'rtl/top.sv', start_line: 2, end_line: 10 };
  }
  async getInstanceSource(module, instance, parameters = {}, signal) {
    this.calls.push({ method: 'getInstanceSource', module, instance, parameters: { ...parameters }, signal });
    this.throwIf('getInstanceSource', module);
    return { file: 'rtl/top.sv', start_line: 6, end_line: 6 };
  }
  async getPortSource(module, port, parameters = {}, signal) {
    this.calls.push({ method: 'getPortSource', module, port, parameters: { ...parameters }, signal });
    this.throwIf('getPortSource', module);
    return { file: 'rtl/top.sv', start_line: 2, end_line: 2 };
  }
  async getNetSource(module, net, parameters = {}, signal) {
    this.calls.push({ method: 'getNetSource', module, net, parameters: { ...parameters }, signal });
    this.throwIf('getNetSource', module);
    return { file: 'rtl/top.sv', start_line: 3, end_line: 3 };
  }
  async getBlockSource(module, block, parameters = {}, signal) {
    this.calls.push({ method: 'getBlockSource', module, block, parameters: { ...parameters }, signal });
    this.throwIf('getBlockSource', module);
    return { file: 'rtl/top.sv', start_line: 4, end_line: 4 };
  }
  throwIf(method, module) {
    const failure = this.failures[`${method}:${module}`];
    if (failure) throw failure;
  }
  methods() {
    return this.calls.map((call) => `${call.method}:${call.module}`);
  }
}

function fail(status, message) {
  const error = new Error(message);
  error.name = 'BackendError';
  error.status = status;
  return error;
}

module.exports = { Element, MockClient, FIXTURES, createPage, fail, fixture, loadDocument, loadPage, loadScene, runScript };
