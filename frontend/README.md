# Live Schematic — VS Code extension

Open a SystemVerilog module as a draw.io-style schematic beside the editor. The
extension reads one module variant from the Live Schematic backend and draws its
ports, instances, function blocks, nets, clock domains and enables.

## Requirements

- VS Code 1.85 or newer.
- The Live Schematic backend executable. The extension starts and stops it for
  you; no separate server needs to be running.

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

1. Configure the executable once, and a file list and database per workspace:

   ```json
   {
     "liveSchematic.backendExecutable": "${workspaceFolder}/backend/build/current/live-schematic-backend",
     "liveSchematic.filelist": "rtl/project.f",
     "liveSchematic.database": ".live-schematic/index.db"
   }
   ```

   All three settings are required. The extension starts the backend on the
   first preview, on a port it picks itself, and stops it when VS Code shuts
   down. Relative paths resolve against the first workspace folder. A change to
   any of them restarts the backend, because it binds them when it starts. Paths
   inside the file list resolve from the file list's own directory, which is
   where the extension runs the backend. A missing setting or path is reported
   with the setting name and the path it used, instead of opening an empty
   preview.

   `liveSchematic.requestTimeoutMs` (default `8000`) bounds one request.
   **Live Schematic: Show Backend Log** opens the backend's stdout and stderr
   in the `Live Schematic Backend` output channel.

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
     box tooltip and inspector) and an `EN` badge for enables, which are never
     drawn as wires.
4. Drag a box to move it. The position is saved in that module variant's layout
   document, so it survives **Refresh** and reopening. Refresh reloads the root
   and nested file lists before reading the graph, so saved `-I`/`-D` changes
   take effect without restarting the backend. Drags snap to the drawing grid,
   the eight-square outline shows the selection, and starting a drag never
   opens the inspector or selects text.
5. Ctrl/Cmd-click instances, function blocks and logic blocks to add or remove
   them from a multi-selection, then drag any selected one to move them all by
   the same grid step. Ports and wires stay single-select; Ctrl/Cmd-clicking a
   port, wire or empty canvas leaves the selection unchanged.
6. Use the header buttons to group the selection, rename a logic block, or
   remove selected members from their current logic block. Grouping is enabled
   only when every selected object belongs to the same logic block or none
   does; a single object can be grouped. Logic blocks are nested, belong to
   one module variant, and an object belongs to at most one logic block. Empty
   logic blocks stay visible as titled placeholders.
7. A logic block draws an expanded frame around its members or a collapsed
   card with boundary pins derived from the nets that cross its outline. The
   frame's collapse button toggles between the two; the state and card
   position are saved in the layout document. Dragging a logic block moves its
   whole subtree; dragging a collapsed card also moves its hidden members. If
   a frame grows and overlaps a sibling, the sibling (including top-level port
   rows) shifts along y on the grid, recursively through enclosing blocks, and
   the adjusted coordinates are saved. Shrinking never compacts anything, and
   a plain drag never triggers overlap avoidance.
8. Double-click a port row, instance, function block or wire, or select it and
   press **Go to source** in the inspector (or run
   **Live Schematic: Go to Source**), to jump to its RTL declaration or to one
   instance's line. A missing source location is reported as a warning and does
   not open a document. Double-clicking a logic block itself does nothing
   because it has no RTL source.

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
- **A failed load is visible.** A missing module, a backend that stopped, a
  timeout or a non-JSON answer shows a message with the URL, and **Retry**
  reloads. A page that loads after a failure still receives it.
- **Instance pins come from the parent graph.** The endpoint rows of the module
  you are looking at are the authority for how an instance is wired. The target
  module's graph supplies the pin order and the unconnected pins; it is fetched
  per variant and cached per load.
- **Unknown vocabulary is drawn, not dropped.** A direction, role, edge or domain
  the preview does not recognise is still shown as an object and listed in the
  notice bar.
- **Labels stay compact.** There is no legend or ready summary; the status line
  appears only for loading, save feedback or errors, and the layout badge only
  for a foreign read-only document. Port rows have no visible `in`/`out` tag;
  direction comes from left/right placement, the inspector and the accessible
  label. Function blocks have no subtitle; an instance shows its target module
  and instance name. The clock domain is the colour bar, tooltip, inspector and
  accessible label. Each symbol and port row has one tooltip, merging any
  truncated full name with the full clock-domain label.
- **The inspector overlays the canvas.** Selecting an object opens it on the
  right without resizing or moving the drawing. Dragging leaves the selection
  and inspector unchanged, and text selection is disabled over the canvas.
- **Logic block edits are REST writes.** Creating, renaming and removing
  members call the backend REST endpoints; the graph is reloaded afterwards.
  Deleting a logic block, a context menu and adding members to an existing
  sibling logic block are not part of this first version.
- **Automatic logic blocks appear on first publish.** The backend creates
  initial logic blocks for a new module variant from adjacent assigns, adjacent
  same-kind `always*` blocks and generate scopes. They are ordinary logic
  blocks, so the same REST edits, folding and layout rules apply.
- **Logic block layout lives in the same document.** `logicBlocks` is keyed by
  the logic block's stable integer id, so it survives renames, reparses and
  restarts. Expanded frames are derived from member coordinates; only the
  collapsed card position and collapse state are stored. A foreign read-only
  document still allows REST logic block edits but never receives layout
  writes; local folds and moves last only for that view.
- **Automatic layout keeps logic blocks apart.** Blocks are parsed before
  symbols are placed, so expanded frames, collapsed cards and empty
  placeholders do not overlap siblings, non-members or port rows; fixed points
  stay fixed. Wires avoid collapsed cards, empty placeholders and the collapse
  control of expanded blocks.

## Layout document

```json
{
  "liveSchematic.preview": {
    "version": 1,
    "nodes": { "instance:u": { "x": 40, "y": 80 }, "block:always@1": { "x": 240, "y": 80 } },
    "logicBlocks": { "12": { "collapsed": false, "x": 40, "y": 80 } }
  }
}
```

Node keys are `instance:<name>`, `block:<name>` and `port:<name>`; a duplicate
name gets `#1`, `#2`. Logic block ids are decimal strings; their entries hold
`collapsed` and a snapped `x`/`y` for the collapsed card or empty placeholder.
All points snap to the `4+8n` grid. Entries for objects that no longer exist
are left in place.

## Backend API used

| Request | Purpose |
| --- | --- |
| `GET /api/modules/<module>[?P=V]` | The module graph, including its `layout` document. |
| `GET /api/modules/<module>/layout[?P=V]` | The stored document alone, for a save that must start from the latest copy. |
| `PUT /api/modules/<module>/layout[?P=V]` | Writes the whole document back. |
| `GET /api/modules/<module>/source[?P=V]` | The module definition range of that variant. |
| `GET /api/modules/<module>/instances/<name>/source[?P=V]` | One instance's range. |
| `GET /api/modules/<module>/ports/<name>/source[?P=V]` | One port declaration's range. |
| `GET /api/modules/<module>/nets/<name>/source[?P=V]` | One net declaration's range. |
| `GET /api/modules/<module>/blocks/<name>/source[?P=V]` | One function block's range. |
| `GET /api/modules/<module>/logic-blocks[?P=V]` | Logic blocks and member attribution. |
| `POST /api/modules/<module>/logic-blocks[?P=V]` | Create a logic block (`name`, optional `parent` and `members`). |
| `PATCH /api/modules/<module>/logic-blocks/<id>[?P=V]` | Rename or change the parent of a logic block. |
| `DELETE /api/modules/<module>/logic-blocks/<id>[?P=V]` | Delete a logic block, promoting its members. |
| `PUT /api/modules/<module>/logic-blocks/<id>/members[?P=V]` | Replace the direct member set. |

The extension reads the base URL from the process it hosts; hierarchical
instance names are one encoded path segment, so `g[0].u` never changes the
route.

## Layout of the source

```
src/extension.js   commands, panels, source jumps — the only file that knows `vscode`
src/process.js     the hosted backend: spawn, readiness, restart and shutdown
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
node test/desktop/verify-routes-local.cjs --label routes-$(date +%Y%m%d-%H%M)
```

See `test/desktop/README.md` for the hosted mode, the asset table and the
offline story.
