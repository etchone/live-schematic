'use strict';

// VS Code entry point. Two responsibilities only:
//
//   * commands: the module prompt, opening a preview beside the editor,
//     refreshing it, and going to the RTL source of the selection;
//   * panels: one webview per module variant, created like the Markdown
//     preview, fed by PreviewModel and torn down when closed.
//
// Everything network-facing is in backend.js, everything decidable without
// `vscode` in preview.js, layout.js and scene.js: this file is the thin shell.

const vscode = require('vscode');
const { createClient } = require('./backend');
const { bounds, variantLabel } = require('./request');
const { PreviewModel } = require('./preview');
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

function configuration() {
  const config = vscode.workspace.getConfiguration('liveSchematic');
  return { baseUrl: config.get('backendUrl', 'http://127.0.0.1:8080'), timeoutMs: config.get('requestTimeoutMs', 8000) };
}

function client() {
  return createClient(configuration());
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
    return existing.model.reload();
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
    client: client(),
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
      model.reload();
      break;
    case 'move':
      if (typeof message.key !== 'string' || !Number.isFinite(message.x) || !Number.isFinite(message.y)) return;
      model.savePosition(message.key, message.x, message.y);
      break;
    case 'source':
      revealSource(model, message);
      break;
    default:
      break;
  }
}

// Opens the RTL of a module, instance or function block at its first line.
async function revealSource(model, message) {
  const request = model.variant;
  if (!request) return;
  const module = typeof message?.module === 'string' ? message.module : request.module;
  try {
    let range;
    if (message?.kind === 'instance' && typeof message.name === 'string') range = await client().getInstanceSource(module, message.name);
    else range = await client().getSource(module);
    if (!range || typeof range.file !== 'string') {
      vscode.window.showWarningMessage(`The backend has no source range for ${module}.`);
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
  try {
    const range = instance ? await client().getInstanceSource(module, instance) : await client().getSource(module);
    if (!range) return vscode.window.showWarningMessage(`The backend has no source range for ${name.trim()}.`);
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
  return entry.model.reload();
}

function extensionRoot() {
  return __dirname.replace(/[\\/]src$/, '');
}

function activate(context) {
  subscriptions = context.subscriptions;
  context.subscriptions.push(
    vscode.commands.registerCommand('liveSchematic.openPreview', (input) => openPreview(input)),
    vscode.commands.registerCommand('liveSchematic.refresh', () => refreshActive()),
    vscode.commands.registerCommand('liveSchematic.goToSource', () => goToSource()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('liveSchematic')) return;
      for (const entry of panels.values()) {
        entry.model.client = client();
        entry.model.reload();
      }
    }),
  );
}

function deactivate() {
  for (const entry of panels.values()) entry.panel.dispose();
}

module.exports = { activate, deactivate, moduleOfActiveEditor, parseRequest, panelKey };
