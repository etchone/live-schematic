'use strict';

// The slice of the `vscode` API src/extension.js uses, as a recording fake. The
// extension is loaded with require.cache pointing here, so its start-up path
// runs for real: activation, command registration, a command invocation, the
// webview messages and the source jump.

const path = require('node:path');

const Uri = {
  file: (value) => ({
    scheme: 'file',
    fsPath: path.resolve(value),
    path: path.resolve(value),
    toString() {
      return `file://${this.path}`;
    },
  }),
  joinPath: (base, ...parts) => ({ ...base, path: path.join(base.path, ...parts) }),
};

function createVscode(options = {}) {
  const commands = new Map();
  const executed = [];
  const info = [];
  const errors = [];
  const warnings = [];
  const outputChannels = [];
  const opened = [];
  const panels = [];
  const config = {
    backendUrl: 'http://127.0.0.1:8080',
    requestTimeoutMs: 8000,
    ...options.settings,
  };
  const configListeners = [];

  class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  }
  class Range {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  }

  class WebviewPanel {
    constructor(viewType, title, column, webviewOptions) {
      this.viewType = viewType;
      this.title = title;
      this.column = column;
      this.webview = {
        options: webviewOptions,
        html: '',
        cspSource: 'vscode-resource:',
        asWebviewUri: (uri) => uri,
        posted: [],
        onDidReceiveMessage: (listener) => {
          this.webview.listeners.push(listener);
          return { dispose() {} };
        },
        postMessage: (message) => {
          this.webview.posted.push(message);
          return Promise.resolve(true);
        },
      };
      this.webview.listeners = [];
      this.visible = true;
      this.disposed = false;
      this.listeners = { message: [], dispose: [], viewState: [] };
    }
    reveal() {
      this.visible = true;
      for (const listener of this.listeners.viewState) listener();
    }
    onDidDispose(listener) {
      this.listeners.dispose.push(listener);
      return { dispose() {} };
    }
    onDidChangeViewState(listener) {
      this.listeners.viewState.push(listener);
      return { dispose() {} };
    }
    dispose() {
      this.disposed = true;
      for (const listener of this.listeners.dispose) listener();
    }
    // Sends a message from the page to the host.
    receive(message) {
      for (const listener of this.webview.listeners) listener(message);
    }
  }

  const state = {
    input: options.input ?? 'top',
    selection: { active: new Position(1, 4) },
  };

  const vscode = {
    Uri,
    Position,
    Range,
    ViewColumn: { Beside: -2, One: 1 },
    TextEditorRevealType: { InCenter: 2 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    window: {
      activeColorTheme: { kind: options.themeKind ?? 2 },
      activeTextEditor: options.activeEditor ?? null,
      createWebviewPanel: (viewType, title, column, panelOptions) => {
        const panel = new WebviewPanel(viewType, title, column, panelOptions);
        panels.push(panel);
        return panel;
      },
      showInputBox: async (input = {}) => {
        opened.push({ kind: 'input', ...input });
        return options.inputValues ? options.inputValues.shift() : options.input ?? 'top';
      },
      showErrorMessage: (message) => {
        errors.push(message);
        return Promise.resolve(undefined);
      },
      showWarningMessage: (message) => {
        warnings.push(message);
        return Promise.resolve(undefined);
      },
      showInformationMessage: (message) => {
        info.push(message);
        return Promise.resolve(undefined);
      },
      createOutputChannel: (name) => {
        const channel = { name, text: '', shown: false, append(value) { this.text += value; }, appendLine(value) { this.text += `${value}\n`; }, show() { this.shown = true; }, dispose() { this.disposed = true; } };
        outputChannels.push(channel);
        return channel;
      },
      showTextDocument: async (document, showOptions = {}) => {
        state.selection = showOptions.selection;
        opened.push({ kind: 'document', uri: document.uri.toString(), selection: showOptions.selection });
        return { document, revealRange() {}, selection: showOptions.selection };
      },
    },
    workspace: {
      getConfiguration: () => ({ get: (key, fallback) => (key in config ? config[key] : fallback) }),
      openTextDocument: async (uri) => ({ uri }),
      onDidChangeConfiguration: (listener) => {
        configListeners.push(listener);
        return { dispose() {} };
      },
    },
    commands: {
      registerCommand: (id, handler) => {
        commands.set(id, handler);
        return { dispose() {} };
      },
      executeCommand: async (id, ...args) => {
        executed.push({ id, args });
        return commands.get(id)?.apply(undefined, args);
      },
    },
  };

  return {
    vscode,
    config,
    // Changes one setting and tells the extension, as VS Code does.
    setSetting: (key, value) => {
      config[key] = value;
      for (const listener of configListeners) listener({ affectsConfiguration: (section) => section === 'liveSchematic' });
    },
    panels,
    opened,
    errors,
    warnings,
    info,
    outputChannels,
    executed,
    state,
    commands,
    run: (id, ...args) => vscode.commands.executeCommand(id, ...args),
  };
}

// Loads src/extension.js with the fake API, after installing it as 'vscode'.
function loadExtension(fake) {
  const resolver = (request, parent, isMain) => {
    if (request === 'vscode') return path.join(__dirname, 'fake-vscode-module.js');
    return require.resolve(request, { paths: [parent?.path ? path.dirname(parent.path) : __dirname] });
  };
  const originalResolve = module.constructor._resolveFilename;
  module.constructor._resolveFilename = function resolve(request, parent, isMain, options_) {
    if (request === 'vscode') return resolver(request, parent, isMain);
    return originalResolve.call(this, request, parent, isMain, options_);
  };
  const modulePath = path.resolve(__dirname, '..', 'src', 'extension.js');
  // Both the extension and the `vscode` shim it requires are re-evaluated, so a
  // second test gets its own fake rather than the first test's module state.
  delete require.cache[modulePath];
  delete require.cache[path.join(__dirname, 'fake-vscode-module.js')];
  globalThis.__fakeVscode = fake.vscode;
  const extension = require(modulePath);
  module.constructor._resolveFilename = originalResolve;
  return extension;
}

module.exports = { createVscode, loadExtension };
