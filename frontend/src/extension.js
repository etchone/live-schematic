'use strict';

// VS Code entry point. Two responsibilities only:
//
//   * commands: the module prompt, opening a preview beside the editor,
//     refreshing it, and going to the RTL source of the selection;
//   * panels: one webview per module variant, created like the Markdown
//     preview, fed by PreviewModel and torn down when closed.
//
// Everything network-facing is in backend.js, everything decidable without
// `vscode` in preview.js, layout.js and scene.js, and the hosted backend process
// in process.js: this file is the thin shell.

const path = require('node:path');
const vscode = require('vscode');
const { createClient } = require('./backend');
const { createHost } = require('./process');
const { bounds, variantLabel } = require('./request');
const { PreviewModel } = require('./preview');
const { withLayout } = require('./layout');
const { documentFor, nonce } = require('./webview');

const VIEW_TYPE = 'liveSchematic.preview';
const THEME_KIND = {
  [vscode.ColorThemeKind.Light]: 'light',
  [vscode.ColorThemeKind.Dark]: 'dark',
  [vscode.ColorThemeKind.HighContrast]: 'high-contrast',
  [vscode.ColorThemeKind.HighContrastLight]: 'high-contrast',
};

/** @type {Map<string, { panel: import('vscode').WebviewPanel, model: import('./preview').PreviewModel, key: string }>} */
const panels = new Map();
let current = null;
// Set by activate: the extension's own subscriptions, so a panel's listeners are
// released with the extension as well as with the panel.
let subscriptions = [];
// The backend this window hosts. One per window, so two workspaces never share
// a process, a file list or a database.
let host = null;
let backendOutput = null;

// A configured path as the backend expects it: absolute, or resolved against
// the first workspace folder so a setting such as `rtl/project.f` means the
// same thing whatever directory VS Code was started from.
function absolutePath(value) {
  const text = String(value ?? '');
  if (!text || path.isAbsolute(text)) return text;
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? path.join(folder.uri.fsPath, text) : text;
}

function configuration() {
  const config = vscode.workspace.getConfiguration('liveSchematic');
  return {
    timeoutMs: config.get('requestTimeoutMs', 8000),
    executable: absolutePath(config.get('backendExecutable', '')),
    filelist: absolutePath(config.get('filelist', '')),
    database: absolutePath(config.get('database', '')),
  };
}

// A client for the hosted backend selected by the settings, started if it is
// not running. Starting can fail, and the caller shows that message.
async function client() {
  const settings = configuration();
  const baseUrl = await host.url(settings);
  return createClient({ baseUrl, timeoutMs: settings.timeoutMs });
}

function panelKey({ module, parameters }) {
  const entries = Object.entries(parameters).sort(([a], [b]) => (a < b ? -1 : 1));
  return [module, ...entries.map(([key, value]) => `${key}=${value}`)].join('\u0000');
}

// The module the active editor declares, if it is SystemVerilog, so a preview
// can be opened without typing a name.
function moduleOfActiveEditor() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'systemverilog') return null;
  const line = editor.document.lineAt(editor.selection.active.line).text;
  const match = /\b(?:module|interface)\s+(?:automatic\s+|static\s+)?([A-Za-z_][\w$]*)/.exec(line);
  if (match) return match[1];
  const first = /^\s*(?:module|interface)\s+([A-Za-z_][\w$]*)/m.exec(editor.document.getText());
  return first ? first[1] : null;
}

async function askModule(initial) {
  const editorModule = moduleOfActiveEditor();
  const name = await vscode.window.showInputBox({
    title: 'Live Schematic: open module preview',
    prompt: 'Module name, optionally followed by parameter overrides such as  Aligner N=4 V=2',
    value: initial ?? (editorModule ? `${editorModule} ` : ''),
    validateInput: (text) => (text.trim() ? undefined : 'Enter the module name.'),
  });
  if (name === undefined) return null;
  return parseRequest(name);
}

function parseRequest(text) {
  const tokens = String(text).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error('Enter a module name.');
  const parameters = {};
  for (const token of tokens.slice(1)) {
    const [key, ...rest] = token.split('=');
    if (!key || !rest.length) throw new Error(`Expected NAME=VALUE for a parameter override, got ${JSON.stringify(token)}`);
    parameters[key] = rest.join('=');
  }
  return { module: tokens[0], parameters };
}

async function resolveRequest(input) {
  const request = bounds(input);
  if (!request) return askModule();
  return request;
}

function refreshContext() {
  vscode.commands.executeCommand('setContext', 'liveSchematic.previewOpen', panels.size > 0).then(undefined, () => {});
}

async function openPreview(input) {
  let request;
  try {
    request = await resolveRequest(input);
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
    return undefined;
  }
  if (!request) return undefined;
  const key = panelKey(request);
  const existing = panels.get(key);
  if (existing) {
    existing.panel.reveal(undefined, true);
    return reload(existing.model);
  }
  // The hosted backend is started before the panel exists, so a process that
  // cannot start leaves the user with an error instead of an empty panel.
  let startClient;
  try {
    startClient = await client();
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
    return undefined;
  }
  const panel = vscode.window.createWebviewPanel(VIEW_TYPE, `Live Schematic: ${variantLabel(request)}`, vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: false,
  });
  const kind = THEME_KIND[vscode.window.activeColorTheme.kind] ?? 'dark';
  const document = documentFor(panel.webview, vscode.Uri.joinPath, vscode.Uri.file(extensionRoot()), { title: `Live Schematic: ${variantLabel(request)}`, kind, nonce: nonce() });
  panel.webview.options = document.options;
  panel.webview.html = document.html;
  const model = new PreviewModel({
    client: startClient,
    onUpdate: (message) => {
      if (panel.visible) panel.webview.postMessage(message).then(undefined, () => {});
      if (message.type === 'error') vscode.window.showErrorMessage(message.message);
    },
    onStatus: (text) => panel.webview.postMessage({ type: 'status', text }).then(undefined, () => {}),
  });
  subscriptions.push(panel.webview.onDidReceiveMessage((message) => handleMessage(model, message)));
  panel.onDidChangeViewState(() => {
    if (panel.visible) setActive(key);
  });
  panel.onDidDispose(() => {
    panels.delete(key);
    model.dispose();
    setActive(current === key ? [...panels.keys()].pop() ?? null : current);
  });
  panels.set(key, { panel, model, key });
  setActive(key);
  await model.open(request);
  return undefined;
}

function handleMessage(model, message) {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'ready':
      // The page loaded after the panel was created; the model re-sends its
      // last render so a message posted before the page was listening is not
      // lost.
      model.replay();
      break;
    case 'refresh':
      // The page's Refresh and Retry buttons are explicit user requests: they
      // rescan the project before reloading this panel's graph.
      reload(model, { reloadProject: true });
      break;
    case 'layout': {
      const updates = layoutUpdates(message);
      if (updates) model.saveLayout(updates);
      break;
    }
    case 'move':
      if (typeof message.key !== 'string' || !Number.isFinite(message.x) || !Number.isFinite(message.y)) return;
      {
        const updates = layoutUpdates({ nodes: { [message.key]: { x: message.x, y: message.y } } });
        if (updates) model.saveLayout(updates);
      }
      break;
    case 'group':
      createLogicBlock(model, message);
      break;
    case 'rename':
      renameLogicBlock(model, message);
      break;
    case 'remove-members':
      removeLogicBlockMembers(model, message);
      break;
    case 'source':
      revealSource(model, message);
      break;
    default:
      break;
  }
}

// The shape the layout layer accepts: a layout message with unknown or
// malformed entries is ignored rather than sent to the backend.
function layoutUpdates(message) {
  const updates = {};
  if (message.nodes !== undefined) updates.nodes = message.nodes;
  if (message.logicBlocks !== undefined) updates.logicBlocks = message.logicBlocks;
  if (!('nodes' in updates) && !('logicBlocks' in updates)) return null;
  try {
    withLayout({}, updates);
    return updates;
  } catch {
    return null;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function membersOf(value) {
  if (!Array.isArray(value) || !value.every((member) => isObject(member) && typeof member.kind === 'string' && typeof member.name === 'string')) return null;
  return value.map(({ kind, name }) => ({ kind, name }));
}

async function createLogicBlock(model, message) {
  if (message.parent !== null && !Number.isInteger(message.parent)) return;
  const members = membersOf(message.members);
  if (!members) return;
  try {
    const name = await vscode.window.showInputBox({
      title: 'Live Schematic: new logic block',
      prompt: 'Logic block name',
      validateInput: (text) => (text.trim() ? undefined : 'Enter a logic block name.'),
    });
    if (name === undefined) return;
    await model.createLogicBlock({ name, parent: message.parent, members });
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
  }
}

async function renameLogicBlock(model, message) {
  if (!Number.isInteger(message.id) || typeof message.current !== 'string') return;
  try {
    const name = await vscode.window.showInputBox({
      title: 'Live Schematic: rename logic block',
      prompt: 'New logic block name',
      value: message.current,
      validateInput: (text) => (text.trim() ? undefined : 'Enter a logic block name.'),
    });
    if (name === undefined) return;
    await model.renameLogicBlock(message.id, name);
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
  }
}

async function removeLogicBlockMembers(model, message) {
  if (!Number.isInteger(message.owner)) return;
  const members = membersOf(message.members);
  if (!members) return;
  if (message.box !== undefined && (!isObject(message.box) || !Number.isFinite(message.box.x) || !Number.isFinite(message.box.y))) return;
  try {
    await model.removeLogicBlockMembers({ owner: message.owner, members, box: message.box });
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
  }
}

// Names the object a source lookup was for, for a "no source location" warning.
function sourceTarget(kind, name, module) {
  if (typeof name === 'string' && (kind === 'instance' || kind === 'port' || kind === 'net' || kind === 'block')) {
    return `${kind} "${name}" in ${module}`;
  }
  return `module "${module}"`;
}

function noSourceLocation(kind, name, module) {
  return `The backend has no source location for ${sourceTarget(kind, name, module)}.`;
}

// Opens the RTL of a module, instance, port, net or function block at its first
// line.
async function revealSource(model, message) {
  const request = model.variant;
  if (!request) return;
  const module = typeof message?.module === 'string' ? message.module : request.module;
  const parameters = request.parameters ?? {};
  const kind = message?.kind;
  const name = typeof message?.name === 'string' ? message.name : null;
  const targetKind = name !== null && (kind === 'instance' || kind === 'port' || kind === 'net' || kind === 'block') ? kind : 'module';
  const missing = () => vscode.window.showWarningMessage(noSourceLocation(targetKind, name, module));
  try {
    const backend = await client();
    let range;
    if (targetKind === 'instance') range = await backend.getInstanceSource(module, name, parameters);
    else if (targetKind === 'port') range = await backend.getPortSource(module, name, parameters);
    else if (targetKind === 'net') range = await backend.getNetSource(module, name, parameters);
    else if (targetKind === 'block') range = await backend.getBlockSource(module, name, parameters);
    else range = await backend.getSource(module, parameters);
    if (!range || typeof range.file !== 'string') {
      missing();
      return;
    }
    const uri = vscode.Uri.file(range.file);
    const document = await vscode.workspace.openTextDocument(uri);
    const line = Math.max(0, (range.start_line ?? 1) - 1);
    const start = new vscode.Position(line, 0);
    const end = new vscode.Position(Math.max(line, (range.end_line ?? range.start_line ?? 1) - 1), 0);
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(start, start), preserveFocus: false });
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.uri.toString() === uri.toString()) editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter);
  } catch (error) {
    if (error?.status === 404) {
      missing();
      return;
    }
    vscode.window.showErrorMessage(`Could not open the source: ${error.message}`);
  }
}

// Go to Source from the command palette: asks for a module (or takes it from
// the active editor) and opens the module definition.
async function goToSource() {
  const active = panels.get(current)?.model.variant;
  const initial = active?.module ?? moduleOfActiveEditor() ?? undefined;
  const name = await vscode.window.showInputBox({
    title: 'Live Schematic: go to source',
    prompt: 'Module name, or  module/instance  for one instance',
    value: initial,
  });
  if (!name) return;
  const [module, instance] = String(name).trim().split('/');
  if (!module) return;
  const kind = instance ? 'instance' : 'module';
  try {
    const backend = await client();
    let range;
    try {
      range = instance ? await backend.getInstanceSource(module, instance) : await backend.getSource(module);
    } catch (error) {
      if (error?.status !== 404) throw error;
      return vscode.window.showWarningMessage(noSourceLocation(kind, instance, module));
    }
    if (!range || typeof range.file !== 'string') return vscode.window.showWarningMessage(noSourceLocation(kind, instance, module));
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(range.file));
    const position = new vscode.Position(Math.max(0, (range.start_line ?? 1) - 1), 0);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
  } catch (error) {
    vscode.window.showErrorMessage(`Could not open the source: ${error.message}`);
  }
}

function setActive(key) {
  current = key;
  refreshContext();
}

function refreshActive() {
  const entry = panels.get(current) ?? [...panels.values()][0];
  if (!entry) return vscode.window.showInformationMessage('No Live Schematic preview is open. Run "Live Schematic: Open Module Preview".');
  return reload(entry.model, { reloadProject: true });
}

// Points a preview at the backend the current settings select — starting,
// replacing or reusing the hosted process — and loads again. A backend that
// cannot be started leaves the panel with its last render and an error.
async function reload(model, options) {
  try {
    model.client = await client();
  } catch (error) {
    vscode.window.showErrorMessage(error.message);
    return undefined;
  }
  return model.reload(options);
}

function extensionRoot() {
  return __dirname.replace(/[\\/]src$/, '');
}

function activate(context, dependencies = {}) {
  subscriptions = context.subscriptions;
  backendOutput = vscode.window.createOutputChannel('Live Schematic Backend');
  context.subscriptions.push(backendOutput);
  host = createHost({
    ...dependencies,
    report: (text) => vscode.window.showErrorMessage(text),
    log: (stream, text) => backendOutput?.append(`[${stream}] ${text}`),
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('liveSchematic.openPreview', (input) => openPreview(input)),
    vscode.commands.registerCommand('liveSchematic.refresh', () => refreshActive()),
    vscode.commands.registerCommand('liveSchematic.goToSource', () => goToSource()),
    vscode.commands.registerCommand('liveSchematic.showBackendLog', () => backendOutput?.show()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('liveSchematic')) return;
      // An executable, file list or database change replaces the process: the
      // backend binds them when it starts, so it is restarted and the open
      // previews reload.
      for (const entry of panels.values()) reload(entry.model);
    }),
  );
}

function deactivate() {
  for (const entry of panels.values()) entry.panel.dispose();
  host?.stop();
  const output = backendOutput;
  backendOutput = null;
  output?.dispose();
}

module.exports = { activate, deactivate, moduleOfActiveEditor, parseRequest, panelKey };
