# Live Schematic — VS Code extension

Open a SystemVerilog module as a draw.io-style schematic beside the editor. The
extension reads one module variant from the Live Schematic backend and draws its
ports, instances, function blocks, nets, clock domains and enables.

## Requirements

- VS Code 1.85 or newer.
- A running Live Schematic backend that has published the module.

The extension has no runtime dependencies and no build step: `src/` and `media/`
are plain CommonJS and plain browser scripts. Packaging needs `@vscode/vsce`
once, outside the extension.

## Package and install

Prepare the desktop dependencies once (this downloads VS Code, Xvfb and the
Node modules, and is the only step that needs the network):

```bash
cd frontend
node test/desktop/setup.cjs
```

Then package the extension. This reuses the `@vscode/vsce` installed under
`test/desktop/node_modules` and never runs `npm install` or accesses the
network; if vsce is missing it says so and exits without packaging.

```bash
npm run package
code --install-extension live-schematic-0.1.0.vsix
```

The VSIX lands in `frontend/` and is git-ignored. The package contains `src/`
(the extension host), `media/` (the page) and the manifest. `npm test` needs
only Node (20 or newer); it runs against captured backend responses and makes
no network calls.

## Use

1. Choose how the extension finds a backend.

   **Let the extension run it** (recommended). Set the executable once, and a
   file list and database per workspace:

   ```json
   {
     "liveSchematic.backendExecutable": "${workspaceFolder}/backend/build/current/live-schematic-backend",
     "liveSchematic.filelist": "rtl/project.f",
     "liveSchematic.database": ".live-schematic/index.db"
   }
   ```

   The extension starts the backend on the first preview, on a port it picks
   itself, and stops it when VS Code shuts down. Relative paths resolve against
   the first workspace folder. A change to the file list or the database
   restarts the backend, because it binds both when it starts.

   **Connect to one you run yourself.** Leave `backendExecutable` empty and set
   the address instead:

   ```json
   { "liveSchematic.backendUrl": "http://127.0.0.1:8080" }
   ```

   In that mode the extension starts nothing and only connects. Start the
   backend yourself:

   ```bash
   live-schematic-backend -f <filelist>.f <database>.db --port 8080
   ```

   It prints `Listening on 127.0.0.1:<port>` once it is ready. Paths inside the
   file list resolve from the backend's working directory, so start it from the
   directory the list's entries are relative to.

   `liveSchematic.requestTimeoutMs` (default `8000`) bounds one request.

2. Run **Live Schematic: Open Module Preview** from the command palette. In a
   SystemVerilog editor the module under the cursor is offered; otherwise type a
   name. Parameter overrides follow it: `Aligner N=4 V=2` selects that published
   variant.

3. The preview opens beside the editor:
   - module ports on the left (inputs) and right (outputs);
   - instance boxes with their connected pins, and function blocks with their
     reads, writes, clock and reset pins;
   - orthogonal wires with an arrowhead at each consumer, thick for buses and
     warning-coloured for a net with several drivers;
   - a coloured bar per clock domain (edge, clock, reset and reset kind in the
     legend) and an `EN` badge for enables, which are never drawn as wires.
4. Drag a box to move it. The position is saved in that module variant's layout
   document, so it survives **Refresh** and reopening. Refresh reloads the root
   and nested file lists before reading the graph, so saved `-I`/`-D` changes
   take effect without restarting the backend. Drags snap to a 10 px grid, and
   the eight-square outline shows the selection.
5. Select a box and press **Go to source** in the inspector (or run
   **Live Schematic: Go to Source**) to jump to the RTL definition or to one
   instance's line.

## Behaviour worth knowing

- **One panel per variant.** `top` and `top (W=4)` are different backend
  variants with different ports, so they are different panels. Opening a variant
  that is already open reveals and reloads it instead.
- **The page never fetches.** Every request runs in the extension host; the page
  gets messages and has no network access of its own. Backend text reaches it as
  text, never as markup.
- **Layout is per variant and read-only when unfamiliar.** The preview stores its
  points under one namespace, `liveSchematic.preview`, and carries every other
  key of the document through untouched. A document whose version it does not
  know — or one without that namespace — is shown with automatic positions,
  marked `foreign layout · read-only`, and never written back.
- **A failed load is visible.** A missing module, an unreachable backend, a
  timeout or a non-JSON answer shows a message with the URL, and **Retry**
  reloads. A page that loads after a failure still receives it.
- **Instance pins come from the parent graph.** The endpoint rows of the module
  you are looking at are the authority for how an instance is wired. The target
  module's graph supplies the pin order and the unconnected pins; it is fetched
  per variant and cached per load.
- **Unknown vocabulary is drawn, not dropped.** A direction, role, edge or domain
  the preview does not recognise is still shown as an object and listed in the
  notice bar.

## Layout document

```json
{
  "liveSchematic.preview": {
    "version": 1,
    "nodes": { "instance:u": { "x": 40, "y": 80 }, "block:always@1": { "x": 240, "y": 80 } }
  }
}
```

Node keys are `instance:<name>`, `block:<name>` and `port:<name>`; a duplicate
name gets `#1`, `#2`. Entries for objects that no longer exist are left in place.

## Backend API used

| Request | Purpose |
| --- | --- |
| `GET /api/modules/<module>[?P=V]` | The module graph, including its `layout` document. |
| `GET /api/modules/<module>/layout[?P=V]` | The stored document alone, for a save that must start from the latest copy. |
| `PUT /api/modules/<module>/layout[?P=V]` | Writes the whole document back. |
| `GET /api/modules/<module>/source` | The module definition range. |
| `GET /api/modules/<module>/instances/<name>/source` | One instance's range. |

The base URL is one setting; hierarchical instance names are one encoded path
segment, so `g[0].u` never changes the route.

## Layout of the source

```
src/extension.js   commands, panels, source jumps — the only file that knows `vscode`
src/preview.js     what to request and in which order; the page's messages
src/backend.js     HTTP: URLs, variants, timeouts, error messages
src/layout.js      the preview's part of an opaque layout document
src/request.js     command arguments
src/webview.js     the page document, its CSP and its nonce
media/scene.js     backend graph -> schematic model, and wire routing
media/ui.js        the page: SVG drawing, selection, drag, inspector
media/webview.css  VS Code theme tokens; the only computed colours are domains
```

`media/scene.js` is loaded by the page as a plain script and required by
`src/preview.js` for its variant key, so the tested conversion is the packaged
one.

## Tests

```bash
cd frontend
npm test
```

`test/` covers the request layer, the layout documents, the graph conversion and
routing, the page exactly as the webview runs it (real `webview.js` document,
real scripts, a DOM with the real ids and attributes), and the extension host
under a fake `vscode` (commands, panels, replay, saves, the source jump).

`test/desktop/` holds the desktop acceptance harness: it drives a real VS Code
under Xvfb against a real backend, which no unit test can do. Its heavy assets
are downloaded on demand rather than committed:

```bash
cd frontend
node test/desktop/setup.cjs                  # once per machine, idempotent
node test/desktop/verify-desktop.cjs --label desktop-$(date +%Y%m%d-%H%M)
node test/desktop/verify-desktop.cjs --hosted --label hosted-$(date +%Y%m%d-%H%M)
```

See `test/desktop/README.md` for the two modes, the asset table and the offline
story.
