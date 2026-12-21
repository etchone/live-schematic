'use strict';

// The preview's document and the static files it loads. The page is served
// from the extension with asWebviewUri under a nonce CSP: no inline script, no
// eval, and no `connect-src` at all, because the page never makes a request.
// Every backend call belongs to the extension host.

const crypto = require('node:crypto');

function nonce() {
  return crypto.randomBytes(24).toString('base64url');
}

// -> { csp, html, nonce, options } for one panel.
//    webview:      the vscode.Webview that owns the resource URIs
//    joinPath:     vscode.Uri.joinPath
//    extensionUri: the extension folder (Uri)
//    options:      kind: 'dark' | 'light' | 'high-contrast' (stamped on the body
//                  so computed domain colours follow it), title, nonce
function documentFor(webview, joinPath, extensionUri, options = {}) {
  const media = joinPath(extensionUri, 'media');
  const asset = (name) => String(webview.asWebviewUri(joinPath(media, name)));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${options.nonce ?? nonce()}'`,
    `img-src ${webview.cspSource} data:`,
  ].join('; ');
  const html = document(csp, asset('webview.css'), asset('scene.js'), asset('ui.js'), options);
  return { csp, html, options: { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: false } };
}

function document(csp, style, scene, ui, options) {
  const nonce = /'nonce-([^']+)'/.exec(csp)[1];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title ?? 'Live Schematic')}</title>
<link rel="stylesheet" href="${escapeHtml(style)}">
</head>
<body data-state="busy" data-kind="${escapeHtml(options.kind ?? 'dark')}">
<header>
  <h1 id="title">Live Schematic</h1>
  <span class="chip" id="variant" hidden></span>
  <span class="badge" id="layout-state" hidden></span>
  <button id="group-selection" type="button" disabled title="Put the selected objects in a logic block">Group</button>
  <button id="rename-block" type="button" disabled title="Rename the selected logic block">Rename</button>
  <button id="remove-members" type="button" disabled title="Remove the selected objects from their logic block">Remove from block</button>
  <button id="refresh" type="button" title="Reload the graph and the stored layout from the backend">Refresh</button>
</header>
<section id="notice" hidden></section>
<section id="error" role="alert" hidden>
  <h2 id="error-title">Could not load the schematic</h2>
  <p id="error-message"></p>
  <code id="error-url" hidden></code>
  <button id="retry" type="button">Retry</button>
</section>
<main id="main" data-inspector="closed">
  <div id="canvas-wrap">
    <svg id="diagram" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Module schematic"></svg>
  </div>
  <aside id="inspector" aria-live="polite" hidden>
    <h2 id="inspect-title"></h2>
    <dl id="inspect-facts"></dl>
    <h2 id="inspect-pins-title">Pins</h2>
    <ul id="inspect-pins"></ul>
    <button id="inspect-source" type="button">Go to source</button>
  </aside>
</main>
<div id="status" role="status"></div>
<script nonce="${escapeHtml(nonce)}" src="${escapeHtml(scene)}"></script>
<script nonce="${escapeHtml(nonce)}" src="${escapeHtml(ui)}"></script>
<script nonce="${escapeHtml(nonce)}">
(function () {
  const vscode = acquireVsCodeApi();
  window.LiveSchematicPage.createPage({ api: { postMessage: (message) => vscode.postMessage(message) }, root: window });
})();
</script>
</body>
</html>
`;
}

// Only the generated values that could ever contain a quote are escaped; the
// CSP and the URIs are produced by VS Code, but escaping keeps the document
// well-formed whatever a future setting carries.
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

module.exports = { documentFor, escapeHtml, nonce };
