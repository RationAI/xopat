# annotations-gl (experimental)

A WebGL2 annotation layer built to show and edit **millions** of annotations
interactively. It is the Phase 1 candidate to replace the fabric.js rendering of
the [`annotations`](../annotations/README.md) module.

The module is **independent** of `annotations`. Either one, or both, can be
loaded. Each keeps its own data, IO bundle and UI. Nothing outside this
directory references it.

## Trying it

The user interface is a plugin of its own: [`plugins/annotations-gl`](../../plugins/annotations-gl/README.md)
(`gui_annotations_gl`) — toolbar, classes, annotation list, comments, file import/export,
measurements. `npm run up:dev -- annotations-gl` starts a deployment with both.

The module also carries a developer panel, independent of that plugin (switch it off with
`"testPanel": false`):

1. Enable the module in a deployment or session, as for any module.
2. Open **Tools → Annotations GL → Annotations GL panel** in the app bar.
3. Use **Data → Load test** to generate e.g. 1 000 000 polygons, then pan and zoom.
4. **Data → Copy from Annotations module** pulls the fabric module's annotations
   for the same viewer, so both renderings can be compared side by side.
   Native/GeoJSON files exported by either module import into the other.

**Core requirement.** The engine maps screen ↔ image through the core's `viewer.regionFrames`
(introduced after xOpat 3.3.2, see *Split slides* below). On an older core it falls back to one
un-split view of the reference image and logs a warning once: drawing works, split slides do not.

When both modules are loaded, both react to clicks. Use **Tools → Behaviour →
React to mouse input** (or **Show the annotation layer**) to switch this one off
while working with the other.

## Architecture

| Piece | File | Notes |
|---|---|---|
| Column store | `src/store.ts` | Struct-of-arrays; coordinates in one `Float32Array` pool; rare fields (comments, meta, text) in a sparse map. ~85 MB heap + ~115 MB coordinates for 1 M polygons. Slots are never reused. |
| Spatial chunks | `src/chunks.ts` | kd-tree split by count (default ≤ 2 048 members per chunk). It is the unit of culling, GPU buffers and incremental rebuild, so an edit re-tessellates one chunk (~10 ms), never the slide. |
| Tessellation | `src/tessellate.ts`, `src/vendor/earcut.js` | Fills by earcut (even-odd rings grouped into polygons with holes); strokes as instanced segments; one dot per feature. Vertices are chunk-relative for float32 precision at deep zoom. |
| GPU renderer | `src/gl/renderer.ts`, `src/gl/shaders.ts` | Its own WebGL2 canvas over the viewer. Preset colour, layer visibility and opacity, selection, hover, hidden-while-editing and private (dashed) are read from per-feature textures, so none of them re-tessellates. Features smaller than `lodPx` on screen draw as dots. A chunk with no explicit stacking order and one layer is built largest member first, so only the prefix of members above `lodPx` is submitted: zoomed out over a dense slide the fill and stroke passes skip the rest instead of discarding it per vertex. Geometry builds lazily for visible chunks within `buildBudgetMs` per frame; far chunks are evicted past `gpuBudgetMB`. |
| Picking | `src/hit-test.ts` | Chunk bounds → member boxes → exact geometry, with a screen-constant tolerance (`hitTolerancePx`). `regionQuery` (rectangle / lasso selection) takes a chunk lying wholly inside the region without testing its members, decides a rectangle from the box columns alone, and reads geometry only for members the lasso outline passes near. |
| Overlay | `src/overlay.ts` | 2D canvas for the few objects being edited/drawn, handles and text glyphs. |
| Labels | `src/labels.ts`, `src/pill.ts` | The label *value slot* (what an annotation's pill says and why) and the pills themselves, drawn on the overlay. |
| Scripting | `src/scripting/*.ts`, `scripting/annotations-gl.d.ts` | The `annotationsRead` / `annotationsWrite` namespaces. |
| Tools | `src/tools.ts`, `src/brush.ts` | Navigate/select (click, box select, overlap cycling), edit (move, vertex drag/insert/delete, rect/ellipse resize), select by rectangle, select by lasso, polygon/polyline (click or freehand), rect, ellipse, point, line, arrow, angle, text, brush add/remove (live; vector clipping in `src/brush-vector.ts`, or the raster boolean + crack-following tracer of `src/brush.ts` — see *The brush*). |
| Layer controller | `src/layer.ts` | One per viewer. Wires everything, owns history and exposes the record API. |
| Formats | `src/formats/*.ts`, `src/fabric-compat.ts` | Native (fabric-shaped) JSON and GeoJSON, both registered in `IO_PIPELINE.formats` under the `annotations-gl` domain. `fabric-compat.ts` reproduces fabric 5.2's object matrix, so native files written by the fabric module decode exactly, without fabric. |
| Module | `src/index.ts` | Viewer attach/detach, IO bundle (`per-viewer-background`), context-menu provider, contextual keys, keymap entries (unbound by default), AppBar Tools entry. |
| Test UI | `src/ui/panel.ts` | One floating window that reaches every feature. |

## Interaction model

Whether the slide navigates is a property of the **tool**, not of a gesture —
the contract of the fabric module's modes, where only AUTO left OpenSeadragon
navigation on.

| Tool | Slide | What a press does |
|---|---|---|
| `select` (default) | pans and zooms | click selects, Ctrl+click toggles, Shift+drag box-selects, double-click cycles overlapping |
| `edit` | still (wheel zooms) | handles of the one selected annotation; drag moves or reshapes; click retargets; Escape → `select` |
| `select-rect`, `select-lasso` | still (wheel zooms) | drag selects everything **entirely inside**; Ctrl adds, Alt removes; a click picks one |
| drawing tools | still (wheel zooms) | draw |

- **Selecting never edits.** Handles and move-by-drag exist only in the `edit`
  tool, entered from the toolbar, its shortcut or `layer.edit(id)`. There is no
  double-click-to-edit.
- **A drawing tool can not pan by accident.** While a tool with
  `navigation: "zoom"` (the default) is active, drag-pan, flick, click-zoom and
  double-click-zoom are withheld for every gesture, whether or not the tool has
  a use for it. The wheel and a pinch still zoom. `navigation: "off"` stops
  those too; `"on"` is the select tool's behaviour.
- **Hold-to-navigate.** The keymap entry *Hold to pan and zoom while a drawing
  tool is active* (`annotations-gl.navigate`, unbound by default;
  `gl.setNavigationHeld(on)` from code) hands the pointer back to the viewer
  while it is down. The tool stays active and an unfinished polygon is kept.
- **OpenSeadragon stays the source of gestures.** The lock is
  `preventDefaultAction` on the viewer's own `canvas-*` events, never
  `viewer.setMouseNavEnabled(false)`: that call stops the tracker and with it
  every `canvas-click` / `canvas-double-click` the tools are built on.
- With the slide held still a click is judged by distance alone (5 px from the
  press), so a slow, careful click still places a vertex; while navigating, it
  is OpenSeadragon's `quick`.

## Record API (per viewer)

```js
const gl = singletonModule("annotations-gl");
const layer = gl.layerFor(viewer);          // never window.VIEWER
const ids = layer.add([{type: 1, presetId: "p1", rings: [[0,0, 100,0, 50,80]]}]);
layer.get(ids[0]);                          // AnnotationRecord (plain object)
layer.update(ids[0], {presetId: "p2"});     // undoable
layer.query({minX, minY, maxX, maxY});      // ids by box
layer.hitTest(x, y);                        // ids under an image point, topmost first
layer.selectIds(ids); layer.selectedIds();           // modes: replace | add | toggle | remove
layer.selectWithin({ bounds });                      // everything entirely inside a rectangle → ids
layer.selectWithin({ polygon: [x0, y0, x1, y1, …] }, "add");   // …or inside a closed outline
layer.setFlags(ids, {locked: true, private: false});
layer.hide(ids, "my-plugin"); layer.show(ids, "my-plugin");   // transient, per owner
layer.focus(id); layer.remove(ids);
layer.exportModel(); layer.importModel(model, replace);
```

Shape codes are in `src/types.ts` (`Shape`). Coordinates are image pixels.

Every edit is applied when the call returns: read it back right away. Edits
return what was applied (`add` the new ids, `update` true/false, `updateMany`/
`remove`/`setFlags` the ids) — a guard may refuse part of a change. All take
`{history, source}` (`MutationOptions`); `updateMany` also `label`, the name of
its undo step. The undo step is recorded afterwards; `await layer.whenSettled()`
only when you need the history entry itself.

The full contract — every member of the module, the layer and the statics,
grouped by purpose — is [`src/api.ts`](src/api.ts). The classes `implements` it,
and `annotations-gl.ext.d.ts` only aliases it, so it cannot drift.

### Switches have owners

`setEditingEnabled`, `setInteractionEnabled` and `setVisible` take an owner
(default `"user"`, the user's own controls). A switch is on unless *some* owner
turned it off, so a capability gate, an integration and the user never undo each
other's decision. `switchedOffBy(name)` says who holds it off.

```js
gl.setEditingEnabled(false, "my-plugin");   // stays off until my-plugin turns it back on
gl.editingEnabled;                          // false while any owner holds it off
gl.switchedOffBy("editing");                // ["my-plugin"]
```

### Finding annotations

A slide can hold millions, so nothing here returns "all records":

```js
layer.count;                                          // live annotations
layer.find({bounds, presetId, layerId, type, ids, limit, offset});  // {ids, total}
for (const rec of layer.records({presetId: "p1"})) { /* lazy */ }
layer.getByUid("persisted-id"); layer.idOfUid("persisted-id");
layer.ringsOf(id);                                    // geometry only
layer.metrics(id);                                    // {areaPx, perimeterPx} | {lengthPx} | {angleDeg}
```

`bounds` matches by bounding-box intersection (`query()` matches box centres).

### Comments

```js
layer.addComment(id, {content: "check the margin"});  // author = current user; undoable
layer.removeComment(id, commentId);                   // soft delete (`removed: true`)
```

### Events

`singletonModule("annotations-gl").addHandler(name, fn)`:

| Event | Payload |
|---|---|
| `annotation-create`, `annotation-delete` | `{viewer, layer, ids, count}` |
| `annotation-update` | `{viewer, layer, ids, count, kind}` — `kind` is `geometry`, `properties` (class, flags) or `meta` (label, meta, comments) |
| `annotation-selection-changed` | `{viewer, layer, ids, count, fromCanvas}` |
| `comments-control-clicked` | `{viewer, layer, id}` — the pill's comment button |
| `annotation-more-clicked` | `{viewer, layer, id, clientX, clientY}` — the pill's "…" button |
| `change` | `{viewer, layer, kind}` — coalesced to one per frame, for UI refresh |
| `import` | `{viewer, layer, count, replace, format, source}` — a model was loaded; `source` is `restore` (the IO pipeline restoring a slide), `file` or `api` |
| `tool`, `state`, `preset-select`, `viewer-attached`, `viewer-detached` | |

One event is raised per batch. Above 10 000 annotations `ids` is `null` and only
`count` is given: a listener that needs them reads the layer.

## Labels

Every annotation has one label value, shown in a pill:

- the **toolbar pill** above the selected annotation: the value, a comment
  button with the comment count, the lock, and "…" (opens the context menu).
  While a drawing tool is active it docks to the viewport's top centre instead,
  led by a class-colour swatch, so the area next to the annotation stays free to
  draw in; hovering it draws a dashed line to its annotation. A tool chooses with
  `pillPlacement` (`"docked"` by default; the select, edit and marquee tools are
  `"anchored"`);
- a **value pill** on the centre of every other annotation that is at least
  `labelMinPx` on screen. When more than `labelMaxCount` such annotations are in
  view, none is drawn. Annotations with comments get a comment mark.

The value is resolved in this order (first non-empty wins; `0` and `false` are
values):

1. a display value attached to the annotation,
2. a registered label provider,
3. the annotation's own `meta` key named by its preset's `meta.labelSource`,
4. the measurement: area for closed shapes, length for polylines and lines,
   degrees for angles. Arrows have none.

```js
// 1. per annotation. Pre-formatted; transient (not exported); null takes it back.
layer.setDisplayValue(id, "Tumor ratio 0.62");

// 2. for many annotations at once
const off = gl.registerLabelProvider("my-plugin", (record, {viewer, layer}) =>
    record.meta?.score ? `score ${record.meta.score.value}` : null /* next source decides */, /* priority */ 0);

// 3. per class
gl.presets.update(presetId, {meta: {...preset.meta, labelSource: {value: "grade"}}});

layer.labelOf(id);            // {text, source: "value" | "area" | "length" | "angle" | ""}
layer.invalidateLabels(ids);  // only for a provider that reads state outside the annotation
```

A value that describes the annotation never goes into `meta.category` — that is
the class name.

Add your own button to the toolbar pill:

```js
const off = gl.registerPillSlot({
    id: "my-plugin.flag", order: 15,                 // built-ins: value 0, comments 10, lock 20, more 30
    icon: c => "ph-flag",                            // any Phosphor icon class; or text: c => "…"
    color: c => c.record.meta?.flagged ? "#dc2626" : undefined,
    count: c => undefined,
    visible: c => true,
    onClick: c => { /* c.viewer, c.layer, c.id, c.record, c.clientX, c.clientY */ },
});
```

## Scripting

The module registers `annotationsRead` and `annotationsWrite` — the names the
fabric `annotations` module uses, so scripts and assistants reach whichever
backend a deployment runs. When the fabric module is loaded it owns both names
and this module does not register.

The shapes are this module's own (declared in `scripting/annotations-gl.d.ts`):
annotations carry `kind` and a per-kind `geometry`, and `list()` is paged and
filterable instead of returning everything.

```js
const p = await annotationsWrite.createPreset({name: "Tumor", color: "#e53935", activate: true});
const a = await annotationsWrite.create({kind: "rect", geometry: {x: 100, y: 100, width: 500, height: 300}});
await annotationsWrite.setDisplayValue(a.id, "0.62");
const page = await annotationsRead.list({kind: "rect", limit: 50, geometry: false});
```

Writes are refused while editing is switched off, never touch read-only
annotations, and creating more than 10 annotations in one call asks the user.

## Extending

Everything below is called on the module (`singletonModule("annotations-gl")`) or
on a viewer layer (`module.layerFor(viewer)`), returns a function that undoes the
registration, and raises a module event. It is the counterpart of the fabric
module's factories, modes and policies — same capabilities, different shape,
because nothing here may cost a JS call per annotation per frame. Types:
[`annotations-gl.ext.d.ts`](annotations-gl.ext.d.ts).

| Fabric `annotations` | Here |
|---|---|
| `registerAnnotationFactory(class extends AnnotationObjectFactory)` | `registerKind({id, base, …})` |
| `setCustomModeUsed(id, class extends AnnotationState)` | `registerTool({id, icon, create})` |
| `setActiveFactory` + `setMode(CUSTOM)` + wait for `annotation-create` + restore | `await armTool(id, {presetId})` |
| `registerVisualPolicy(owner, obj => visuals)` | `defineStyle(id, spec)` + `layer.setStyle(ids, id)` |
| `presets.updatePreset(id, {color})`, `setAnnotationCommonVisualProperty` | `presets.update(id, {color})`, `updateSettings({…})` |
| `registerVisibilityGate(owner, predicate)` + `reapplyVisibility()` | `layer.hide(ids, owner)` / `show(ids, owner)` / `showAll(owner)` |
| `registerPersistedProperties(...names)` | `registerProps(owner, {name: type})` |
| `IO_PIPELINE.registerGuard({resource: "annotation", …})` | `registerGuard(owner, change => …)` |
| `setAnnotationReadOnly(obj, true)` | `layer.setFlags(ids, {readOnly: true}, {history: false})` |
| `highlightAnnotation(obj)`, `canvas.findTarget(event)` | `layer.highlight(id)`, `layer.hitTestAt(event)` |
| `object.displayValue = text` | `layer.setDisplayValue(ids, text)` |
| `import(data, {history: false})`, `dropAnnotations(objects)` | `layer.load(records, {group})`, `layer.evict(ids \| {group})` |
| `findObjectOnCanvasByIncrementId`, scans of `canvas.getObjects()` | `layer.get(id)`, `layer.idOfUid(uid)`, `layer.find({…})` |
| `annotationResource` + `annotation-persisted` / `-sync-failed` | `crud:annotation` resource, same events (see *Integrating a data source*) |
| `presets.setVocabulary`, `addVocabularyPreset`, `classValueOf` | `setVocabulary`, `addVocabularyPreset`, `classValueOf` |
| `setAnnotationFilters` / `getAnnotationFilters` | `layer.setFilters` / `getFilters` |
| left / right mouse-button presets | `setActivePreset(id, "primary" \| "secondary")` |
| `addHelperAnnotation` / `promoteHelperAnnotation` | `layer.setPreview` / `promotePreview` |
| `AnnotationState.readViewportLayers`, `findSnapTarget` | `ToolHost.readViewport`, `ToolHost.snap` |
| `getHistoryDelegate()` on a mode | `Tool.canUndo/undo/canRedo/redo` |
| `startEditModeForObject`, `canvas.sendToBack` | `layer.edit(id)`, `layer.moveOrder(ids, "back")` |

Code that cannot be ported yet (an external plugin) can keep calling
`OSDAnnotations` through the deprecated
[`annotations-legacy`](../annotations-legacy/README.md) compatibility module. This
engine does not load it: the code that needs it declares it (`modules` /
`requires` in its `include.json`).

The pattern that changes most: the fabric module *asks* a callback about every
object (`obj => visuals`, `obj => visible`); here the owner *tells* the layer
which ids are affected, when its own state changes. React to the
`annotation-create` / `annotation-update` events to keep the assignment current.

### A shape kind

A kind renders through the three shared GPU passes, chosen by `base`: `"area"`
(closed rings, filled), `"path"` (open stroke) or `"marker"` (a screen-constant
dot). It shapes its picture by the rings it derives — there are no custom
shaders. Up to six numeric parameters; vertex kinds need none.

```js
const gl = singletonModule("annotations-gl");
const { ellipseRing } = gl.constructor.geometry;

const CIRCLE = gl.registerKind({
    id: "circle",                       // persisted in files; never the numeric code
    base: "area",
    icon: "ph-circle",
    titleKey: "my-plugin:shape.circle",
    paramLayout: ["cx", "cy", "r"],
    // Untrusted input → rings + params, or null to reject.
    normalize(rec) {
        const p = rec.params;
        if (!p || ![p.cx, p.cy, p.r].every(Number.isFinite) || !(p.r > 0)) return null;
        return { rings: [ellipseRing({ cx: p.cx, cy: p.cy, rx: p.r, ry: p.r, angle: 0 })], params: [p.cx, p.cy, p.r] };
    },
    handles: rec => [{ kind: "custom", ring: 0, index: 0, x: rec.params.cx + rec.params.r, y: rec.params.cy }],
    drag(rec, handle, p) {
        const params = { ...rec.params, r: Math.max(1e-3, Math.hypot(p.x - rec.params.cx, p.y - rec.params.cy)) };
        return { ...rec, params };      // rings are re-derived by normalize()
    },
});
layer.add([{ type: CIRCLE, rings: [], params: { cx: 500, cy: 500, r: 120 } }]);
```

Hit testing, area/length, the label, GeoJSON (`Polygon` / `LineString` / `Point`
by base, parameters in `properties.xopatParams`) and the scripting geometry (the
parameters by name) follow from `base`; `segments(rings)` adds decoration strokes
(an arrow head), `metrics`, `wire`, `translate` override the defaults; `fit(rings)`
recovers the parameters from an outline (see *File formats*). A kind
cannot be removed: live annotations reference its code.

In the native format a custom kind is written as `{type: "gl-kind", factoryID,
glBase, glRings, glParams}`, which the fabric module skips. A page that does not
have the kind registered still imports the annotation as plain geometry and
writes the original kind back on export.

### A tool (mode)

```js
const { CreateTool } = gl.constructor;   // also Tool, PathTool, DragShapeTool

class CircleTool extends CreateTool {
    id = "circle";
    #c = null; #r = 0;
    get busy() { return !!this.#c; }
    onActivate() { return jobIsReady() }             // false refuses the switch
    onDeactivate() { /* release what onActivate took */ }
    onPress(p) { this.#c = p; this.#r = 0; return true; }   // true: this press's drag and release come here
    onDrag(p) { this.#r = Math.hypot(p.x - this.#c.x, p.y - this.#c.y); this.host.requestRender(); }
    onRelease() {
        if (this.#r > 0) this.host.create({ type: CIRCLE, rings: [], params: { cx: this.#c.x, cy: this.#c.y, r: this.#r } });
        this.#c = null;
    }
    onKey(key) { if (key === "Escape" && this.#c) { this.#c = null; return true; } return false; }
    draw(ctx, view) { /* preview on the 2D overlay: this.preview(ctx, view, record) */ }
    cancel() { this.#c = null; }
}

const off = gl.registerTool({
    id: "circle", icon: "ph-circle", titleKey: "my-plugin:tools.circle",
    order: 50, defaultCombos: [],
    create: host => new CircleTool(host),          // one instance per viewer
    controls: ({ host, tool, refresh }) => someNodeOrComponent,   // optional options under the toolbar
});
gl.setTool("circle");
```

Positions arrive in image pixels from OpenSeadragon gestures (`canvas-press`,
`canvas-drag`, `canvas-click`, …); never attach DOM listeners to the canvas.
`this.host` (`ToolHost`) is the tool's whole world: `create`, `hitAll`,
`select`, `selectInRegion`, `beginEdit`/`commitEdit`, `brush` (or `beginBrush`/`extendBrush`/`endBrush` for a stroke painted live), `view`, `viewer`,
`requestTool`. A registered tool appears in the toolbar and in the Keymap panel
on its own.

A tool holds the slide still while it is active (see *Interaction model*); set
`navigation = "on"` on a tool that only inspects and should let the user pan,
or `"off"` to stop the wheel as well. Declare `readOnly: true` on the
descriptor of a tool that never changes annotations, so it stays available
while editing is switched off.

To offer a built-in tool under an entry of your own (same drawing, your own
toolbar button and `annotation-drawn` `tool` id), create the built-in and set its
`id`: `create: host => Object.assign(gl.tools.get("rect").create(host), {id: "my-rect"})`.
`id` is identity only — built-in tools never decide what they draw from it.

To borrow the toolbar for one annotation — "draw the region to analyse":

```js
const id = await gl.armTool("rect", { presetId: roiPreset, viewer });
if (id !== null) submit(gl.layerFor(viewer).get(id));
```

It resolves with `null` when the tool refuses, the user picks another tool, or
the `signal` aborts, and restores the previous tool and class either way.
`src/ext/fixed-area.ts` is a complete tool written against this surface only.

### Styles

```js
gl.defineStyle("job-running", { fillOpacity: 0, strokeScale: 1.5, dash: [4, 3], dashSpeed: 24 });
gl.defineStyle("job-failed",  { color: "#dc2626", dash: [4, 2] });

layer.setStyle(ids, "job-running");      // one byte per annotation on the GPU
layer.setStyle(ids, null);               // back to the class look
gl.updateStyle("job-running", { … });    // every carrier follows at once
```

A style overrides colour, fill and stroke opacity, stroke width and the dash
pattern for the annotations it is assigned to; anything it leaves out is
inherited. At most 255 styles. Assignments are transient (not exported, no
undo), because they express outside state the owner re-derives after a reload.
For a *class-wide* look change the preset (`presets.update`), for the *global*
look `updateSettings`.

### Custom properties, guards, visibility

```js
gl.registerProps("my-plugin", { jobId: "string", score: "number", tags: "json" });
layer.add([{ type, rings, props: { jobId: "j-17" } }]);   // undeclared names are dropped

gl.registerGuard("my-plugin", change => {
    if (change.kind === "create") return { ...change.after, props: { ...change.after.props, jobId: currentJob } };
    if (change.before?.props?.jobId && isRunning(change.before.props.jobId)) return { reason: $.t("my-plugin:jobRunning") };
});

layer.hide(ids, "my-plugin");      // hidden until *every* owner shows it
layer.showAll("my-plugin");        // take back everything this owner hid
```

Properties are written at the top level of a native object and among a GeoJSON
feature's `properties`, like the fabric module does. Declared with
`{transient: true}` (`registerProps(owner, schema, {transient: true})`) they stay
in the page — records, scripting, labels — and are never written out: for data an
integration re-derives on load, such as values a server computed.

`layer.setProps(ids, {name: value | null})` attaches properties without it being
an edit — no undo step, no guards, not unsaved, never sent to a destination —
for data about annotations an integration does not edit (a platform's id, job
results). Its `annotation-update` event carries `bookkeeping: true`. Declare them before the
data arrives: a property undeclared at import time is gone from that import.

A guard is synchronous and is asked once per record when a tool or the layer API
requests a change — not on undo/redo, not on bulk import or IO restore. It may
accept, refuse (`false` / `{reason}`; a throwing guard refuses), or return the
record to commit instead. Refusals raise `annotation-refused` and, for the
user's own gesture, show the reason in that viewport. Guards are business rules
of a data owner; whether a user may export or persist at all stays with the IO
pipeline's capability gates.

Extension events: `kind-registered`, `tool-registered`, `tool-unregistered`,
`annotation-drawn` (`{viewer, layer, id, tool}`, a tool created an annotation),
`annotation-refused` (`{viewer, layer, ids, kind, source, reason, ownerId}`).

## Layers are optional

`"layers": false` in `include.json` (or the deployment's `ENV.modules["annotations-gl"]`)
switches layers off, as in the fabric module: no layer is created, annotations
carry no `layerId`, files and per-record storage neither get nor yield layer
data (a file's layers are ignored on import), the Layers tab and the "Layer"
menu entry are hidden, and the scripting layer calls refuse. Draw order is then
insertion order plus `moveOrder`. Groups, class visibility and filters do not
depend on layers and keep working.

## Integrating a data source

What a backend integration needs beyond drawing: bringing data in without it
counting as an edit, addressing it by the backend's ids, switching whole result
sets on and off, and having edits sent back one record at a time.

### Loading, evicting, groups

```js
const ids = layer.load(records, { group: "job:42" });   // not an edit
layer.setGroupVisible("job:42", false);                  // also hides what is loaded into it later
layer.find({ group: "job:42", limit: 100 });             // {ids, total}
layer.groupCounts();                                     // [{group, count, visible}]
layer.evict({ group: "job:42" });                        // or evict(ids)
```

| | `add` / `update` / `remove` | `load` / `evict` | `setProps` / `setUid` / `setDisplayValue` |
|---|---|---|---|
| undo step | yes | no | no |
| guards (`registerGuard`, IO guards) | asked | not asked | not asked |
| slide marked unsaved | yes | no | no |
| sent to a `crud:annotation` destination | yes | never | never |
| event `origin` | `user` or `api` | `load` | `api` (`bookkeeping: true`) |
| in a saved bundle / exported file | yes | yes, unless `persist: false` | yes |

A **group** is a tag of whoever brought the annotations in — one small integer
per annotation, so hiding, counting or dropping a result set costs a column
scan, not a list of ids. Groups sit next to the user's layers, not in them, and
are never written to a file. `layer.setGroup(ids, name | null)` retags.

`load(records, {group, persist: false})` marks the group as **reference data**:
its annotations stay out of every export (bundle, file, SR), so a save never
writes a source's annotations back as the user's.

### Bulk data: `addColumns`

For sources of hundreds of thousands of shapes (DICOM Microscopy Bulk Simple
Annotations, cell-segmentation output), `addColumns` skips the per-annotation
record entirely and writes typed arrays straight into the column store:

```js
layer.addColumns({
    type: "polygon",                 // "polygon" | "polyline" | "point"
    coords: Float32Array,            // flat x,y in image pixels (Float64Array accepted)
    offsets: Uint32Array,            // first VERTEX of each annotation; not needed for points
    presetId: "dicom-ann:<group>",
    group: "dicom-ann:<instance>:1",
    // readOnly: true, persist: false  ← the defaults
});
```

Same contract as `load` (no undo, no guards, not unsaved, `origin: "load"`), but
the batch is read-only and not exported unless it says otherwise. Annotations
with too few vertices or a non-finite coordinate are skipped. A format may
return such batches in its decoded model as `columns: ColumnBatch[]`; an import
or IO restore (`importModel`) ingests them after the model's `objects`, which is
how the DICOM plugin hydrates ANN objects through its annotation sink.

Every `annotation-create` / `-update` / `-delete` event carries `origin`:
`user` (a tool, menu or key), `api` (a call on the layer), `load` (data
management: `load`, `evict`, an import, IO restore) or `history` (undo/redo). An
integration that reacts to "the user drew something" filters on it; the
`annotation-drawn` event is the shortcut for exactly that.

### Persisted ids

```js
layer.idOfUid("backend-id");        // indexed
layer.getByUid("backend-id");
layer.setUid(id, "backend-id");     // bookkeeping: no undo, not "unsaved"
```

### Per-item persistence

The module declares the `crud:annotation` and `crud:preset` resources (see
`src/IO_PIPELINE.md`). Both are inert until a deployment binds them to a sink in
`ENV.client.io.bindings`; the per-slide bundle keeps working either way.

With a destination bound, every committed edit is dispatched per annotation —
create, update or delete, also for undo and redo (marked `fromUndo` /
`fromRedo`). On the wire, as the fabric engine sent it: a create carries the
native, fabric-shaped object plus `incrementId` (the runtime id); an update only
the fields that changed, in native names (`{presetID, incrementId}` for a class
change), or the whole object when the geometry changed; guards see the
annotation record itself. `meta` carries `kind`, `localId`, `viewerId`, and — for
changes of up to 5 000 annotations — `object` (native, after; the deleted one
for a delete), `previous` (native, before) and `oldPresetID` on a class change.

- **Refusal up front.** Before a change is applied the pipeline's own guards are
  asked (role capability gates, a platform's lock rules) together with
  `registerGuard` — one refusal path, one `annotation-refused` event
  (`ownerId: "io"` for the pipeline's).
- **Refusal later.** A destination that refuses after the fact gets that one
  record rolled back locally; `annotation-sync-failed` and
  `annotation-sync-reverted` report it.
- **Ids.** The id a destination answers a create with becomes the annotation's
  `uid`; `annotation-persisted` (`{viewer, layer, id, uid}`) announces it.
- **Large changes.** A change is dispatched whole whatever its size. The
  outbox keeps up to `crudOutboxMaxEntries` pending operations on disk (they
  survive a reload); a longer backlog is still accepted and sent in order, and
  the part past that number counts as unsaved until the queue drains. A sink
  that offers `createMany` / `updateMany` / `deleteMany` receives runs instead
  of single calls. No bundle sink is needed for any of this.
- **Unsaved state.** While `crud:annotation` is bound the outbox tracks what is
  owed, so edits no longer mark the slide dirty.

Both formats register `encodeItem` / `decodeItem`, so a sink can ask the format
registry for one record in the format it declares. Explicit class edits
(`presets.create/update/remove`) go to `crud:preset` the same way; classes that
appear implicitly (an import, a stand-in for an unknown id) do not.

### Classes, vocabulary, filters

```js
gl.presets.setVisible(presetId, false);      // one texel: every viewer, any number of annotations
gl.presets.setOpacity(presetId, 0.4);
gl.setActivePreset(presetId, "secondary");   // the class for the other mouse button
gl.setTool("polygon", { presetId });         // shape and class in one step (quick-draw)

const off = gl.setVocabulary({ ownerId: "platform", values: [{ value: "tumor", label: "Tumor", color: "#e53935" }, "stroma"] });
gl.addVocabularyPreset("stroma");            // the class standing for a value, created when missing
gl.classValueOf(presetId); gl.unusedVocabularyEntries(); gl.extendVocabulary("platform", ["necrosis"]);
```

A vocabulary is the closed set of class values a backend accepts. Unless
`allowFreeform`, giving an annotation a class outside it is refused; annotations
that already carry a foreign class stay editable.

```js
const specs = layer.setFilters([
    { id: "cls", type: "preset", values: [presetId] },
    { id: "roi", type: "rect", rect: { x, y, width, height } },
], "my-plugin");                      // types: preset, kind, author, id, uid, group, layer, rect
layer.getFilters("my-plugin");        // the same data — store it with a recording, restore it later
layer.clearFilters("my-plugin");
layer.activeFilters();                // everything in force: page-wide + every owner's
```

An annotation shows only while it passes every filter *and* no other owner hides
it (`hide` owners, hidden groups, hidden classes, hidden layers).

Filters belong to an **owner** (default `"user"`, the user's own filter UI). An
annotation must pass every owner's filters, so a recording restoring its filters
and the user filtering in a panel never overwrite each other.

### Asking for an annotation; previews; masks

```js
const picked = await gl.requestSelection({ message: "Pick the region to analyse", viewer,
    filter: (record, layer) => layer.isArea(layer.store.slotOf(record.id)) });   // {viewer, layer, id} | null

layer.setPreview("my-tool", records);              // dashed, not annotations yet (max 5000)
layer.previewAt("my-tool", x, y);                  // index under an image point, or -1
layer.promotePreview("my-tool", [index]);          // → ids, one undo step

const { traceMask, maskToRings } = gl.constructor.brush;
layer.applyMask({ w, h, data, x0, y0, cell }, { target: id });   // outline of a binary mask; no target = new
```

A tool reads pixels with `this.host.readViewport({ layers: { shaderIds }, width, height })`
(what the viewer shows, per shader layer) and snaps with `this.host.snap(x, y)`.
Further tool hooks: `onWheel`, `onSecondaryPress` / `onSecondaryRelease` (claiming
it suppresses the context menu), `canUndo` / `undo` / `canRedo` / `redo` for
steps inside an unfinished drawing, and `hold: true` on the descriptor for a
press-and-hold shortcut.

Also: `layer.edit(id)` (edit tool + selection), `layer.isEditing`, `layer.busy`
(a gesture or unfinished drawing is in progress), `layer.finishDrawing()` /
`layer.cancelDrawing()`, events `annotation-edit-start`,
`annotation-edit-end` (`committed`), `annotation-hover`, `import`,
`annotation-filter-change`, `vocabulary-changed`.

## What a UI builds on

The surface [`plugins/annotations-gl`](../../plugins/annotations-gl/README.md) is written against.
Types: `annotations-gl.ext.d.ts` → "what a UI builds on".

**Lists of millions.** `layer.listing({layerId})` hands a layer's annotations over as parallel
typed arrays (id, class index, shape code) in stacking order — one pass, seven bytes per
annotation. `layer.rowOf(id)` is what one row shows, without the geometry. `layer.stats()` counts
per layer and class; `layer.search(text, {limit})` is a bounded text search; `layer.dataRevision`
changes whenever any of that may have changed. None of these build a record per annotation.

**Stacking order.** `layer.moveOrder(ids, "up" | "down" | "front" | "back")` is undoable and
kept: files carry the order as the order of their objects. Keys live in slot space and only
moved annotations have one, so reordering a few among millions costs a few map entries and
re-tessellates only their chunks. Per-item sinks are not
told about order: a destination that stores records one by one has nowhere to put it.

**Layers.** `layer.setLayer(ids, layerId)`, `layer.removeLayer(id, {withAnnotations})` (undo
brings the layer back with its annotations), `layer.groupByCriterion(id, "kind" | "preset" |
"author" | "category", target)`, `layer.selectAll({layerId})`,
`layer.selectSimilar(id, criterion, {sameLayer})` (same criteria, selects instead of moving); on the registry `select` /
`selected` (layers picked for a bulk action), `setCollapsed`, `unsetActive`.

**Mouse buttons.** `setActivePreset(id, "secondary")` binds a class to the right button;
`boundPresetId(button)` reads a binding without falling back. A tool says what the right button
does with `Tool.secondaryGesture`: `"preset"` (every `CreateTool`) lets it drive the tool exactly
as the left one while a class is bound to it — what it creates gets that class; `"always"` is for
tools that give it a meaning of their own (`host.button` tells which). The bindings and the
display settings are remembered between sessions.

**Locks and privacy.** `registerLockPolicy(owner, (record, state) => partial)` says what locking
means for annotations an integration owns (`locked`, `mutable`, `releasable`, `reason`);
`layer.lockStateOf(id)` is what every reader asks. `registerPrivacyProvider(owner)` is what makes
the private toggle appear at all.

**Filters.** `module.setFilters / addFilter / removeFilter` (per owner, default `"user"`) apply to
every viewer and to viewers opened later, on top of each layer's own; a `rect` filter takes `mode: "contain"`; `layer.availableFilterValues()` lists what
is on the slide; `module.describeFilter(spec)` is the text of a badge.

**Tools.** Next to the drawing tools: `brush-correct` (left paints, right erases), `magic-wand`,
`viewport-segmentation` and `fixed-area` (drag: the area snaps to 1-2-5 in calibrated units;
or a set box per click). The pixel tools read the viewport through `host.readViewport`; their
helpers are public as `Module.raster`. `host.combine(target, rings, "add" | "remove", cell)` is
the brush's boolean for any outline, and `applyMask` takes `mode: "add" | "remove"`.

**The brush.** A stroke edits the annotation while it is painted and becomes one undo step on
release. It takes the area annotation its disc touches where it is pressed — a selected one
first, else the topmost. Painting on empty ground starts a new annotation whatever is selected;
an erasing stroke pressed beside every shape starts on the first one it reaches. An annotation
is one outline with holes, never several islands: when an eraser (or `combine`) cuts a shape
apart, the largest piece stays the annotation and each other piece becomes an annotation of its
own with the same class and layer, in the same undo step. Custom properties (`props`, `carry`)
stay with the original only: they may hold a remote record id. Pieces under 16 screen pixels
(`cell`²) are crumbs and are dropped, as are rings with fewer than three distinct whole-pixel
vertices.

Two engines do the adding and cutting (`src/brush-engine.ts`), chosen by the `brushEngine`
setting in `include.json` / the deployment ENV:

- `"vector"` (default) clips polygons with [Clipper2](https://github.com/AngusJohnson/Clipper2)
  (`clipper2-ts`) on integer coordinates, so self-intersecting or zero-area rings and repeated
  vertices are ordinary input. The outline keeps its vertices wherever the stroke does not
  reach; only the stroke is simplified, to a fraction of a screen pixel. Needs no canvas.
- `"raster"` paints target and stroke on a grid of about one screen pixel and traces the result
  back (`src/brush.ts`). Every stroke re-samples the whole outline, and the grid is capped (see
  *Known limitations*).

A failing step is logged and skipped — one engine never silently stands in for the other. Both
are public as `Module.brush.engines`, next to `Module.brush.splitIslands`.
`module.setToolKeys({...})` gives tools default keys — for the one annotation UI of a page, since
the module itself ships every tool unbound.

**Pixels under an annotation.** `layer.readRegion({region, size, layers})` renders a slide
region off-screen through the core `visualization.renderRegionPixels`.

**File formats.** `native`, `geo-json`, `asap-xml` and `qupath` are registered under the domain
`annotations-gl`. `module.registerNativeFormat(format)` takes a format written for the fabric
module — one whose codec speaks that module's `{objects, presets}` model — and serves it here
unchanged: the model is converted around the codec, and what the codec asks an "object factory"
is answered from this module's geometry code (`formats/native-bridge.ts`). DICOM SR
(`plugins/dicom`) and EMPAIA (`modules/empaia-workbench`) register this way. Options a user chose
for a format live in `module.formatOptions(format)` / `setFormatOption` (`"*"` for every format).

**Rects and ellipses stay rects and ellipses.** Every format writes the real outline, so other
tools see the right shape, plus a hint naming the kind: GeoJSON's `factoryID` (with the exact
parameters in `xopatParams`), QuPath's `isEllipse` / `isRectangle`, ASAP's own `Type="Rectangle"`.
On import, `shapeFromOutline` (`kinds.ts`) restores the kind. Stored parameters are used while
they still match the outline; if another tool reshaped it, the kind's `fit(rings)` recovers
them from the outline; if the outline is no longer that shape it stays a polygon. Nothing
becomes an ellipse without the hint, however round it is. ASAP has no ellipse type, so an
ellipse comes back from ASAP as a polygon. A custom kind gets the same treatment by
implementing `fit`.

## Undo

Interactive edits, creation, deletion and property changes are undoable through
`APPLICATION_CONTEXT.history`. Changes touching more than 50 000 annotations
(imports, generation, clearing) are applied without an undo entry, because an
undo snapshot of millions of records does not fit in memory.

## Focal planes (z-stack)

On a slide with a z-stack (`src/ZSTACK.md`), an annotation carries `zRange: [first, last]`
(plane indices of the viewer's depth axis, inclusive); absent means *every plane*, which is
what all data written before has, so nothing needs migrating.

- **Drawing** pins a new annotation to the plane in view; so does `annotationsWrite.create`
  unless it passes `zRange` (`null` = every plane). `layer.setZRange(ids, range | null)`
  re-scopes (one undo step); the plugin offers it as *Focal plane* in the right-click menu.
- **Off-plane** annotations are hidden and not pickable. With the setting
  `zOffPlane: "ghost"` they are drawn faded instead (still not pickable).
- **Cost.** The plane range is a texel of a per-slot `RGBA16UI` feature texture
  (8 B per annotation, shared with the region index below). Changing the plane writes one
  uniform — no geometry, buffer or texel is touched, whatever the annotation count. Chunks
  are still culled in 2D: off-plane geometry is submitted and dropped in the vertex shader.
- **Files.** Native writes `zRange` on the object, GeoJSON in `properties.zRange`, QuPath as
  its `geometry.plane.z` (one plane: a range keeps its first). A `{type: "plane", values}`
  filter keeps annotations on any of the listed planes.

## Regions of interest

An annotation is a **region of interest** (ROI) when its record says so (`roi: true`,
persisted) or when its class has the ROI role (`presets.setRoi(id, true)` →
`meta.role = "roi"`). Any closed shape can be one; the fixed-area tool creates ROIs by
default (its *Region of interest* option). ROIs are drawn dashed and unfilled (style
`annotations-gl.roi`; another owner's `setStyle` on the same annotation wins).

```js
const layer = gl.layerFor(viewer);
layer.setRoi(ids, true);              // one undo step; `false` takes the flag back
layer.rois();                         // ids of this viewer's ROIs
layer.inRoi(roiId);                   // Uint32Array of ids whose centroid lies inside
layer.roiOf(id);                      // ROIs holding an annotation
layer.roiStats();                     // [{roiId, areaPx, areaUm2?, total, densityPerMm2?, byPreset: [...]}]
layer.roiSummary(roiId);              // cached; refreshed in the background (event `roi-stats`)
gl.updateSettings({roiConstraint: "clip"});   // draw only inside ROIs
```

- **Membership** is *centroid inside* (area centroid of the outline; the box middle for
  lines, points, text), even-odd (holes count as outside), on overlapping focal planes. ROIs
  are regions, never members of another ROI. Hidden or filtered annotations still count.
- **Areas** are clipped: a member crossing the border contributes only the part inside
  (Clipper2, `src/clip.ts`); members wholly inside skip the clipper.
- **Cost.** The ROI set is kept from store events (a full rescan only after a clear or when a
  class gains or loses the role). A query walks the chunks under the ROI's box; a chunk wholly
  inside the ROI contributes its members without a per-member test. Statistics are cached per
  data revision; `roiSummary` never computes in a render path after the first time.
- **Constraint** (`roiConstraint: "clip"`, a user preference, default `"off"`) is a guard
  registered only while on: new and reshaped closed shapes are cut to the union of the ROIs on
  their planes (a cut rectangle or ellipse becomes a polygon, several pieces a multipolygon);
  lines, points and text must lie inside as they are; anything wholly outside is refused. A
  viewer with no ROI is not constrained, an ROI itself never is, and a change that leaves the
  shape alone (class, comment) passes. Like every guard it does not run for load, import or
  undo.
- **Events.** `roi-changed` `{viewer, layer, added, removed}`, `roi-stats` `{viewer, layer}`.
- **Files.** Native writes `roi: true` on the object, GeoJSON in `properties.roi`. QuPath,
  ASAP and the native bridges (DICOM SR, EMPAIA) drop it; a class role travels with the
  class (`meta.role`).
- **Scripting.** `annotationsRead.listRois()`, `roiStats(ref?)`, `listInRoi(ref, page)`;
  `annotationsWrite.setRoi(refs, value)`, `setRoiConstraint(mode)`. Records carry `roi: true`.

## Split slides (virtual regions)

When the core shows one slide as cropped regions (`src/VIRTUAL_VIEWPORTS_SPLIT.md`), the
store keeps **parent-global** pixels, exactly as on the un-split slide. A region is only a
*view* through a core region frame (`viewer.regionFrames`, adapted in `src/region-views.ts`):
its matrix is the region's own image→screen transform composed with the translation by its
crop origin (and the mirrors OSD applies to pixels only: a flipped region, a flipped viewport). Rendering,
picking, tools, IO and the scripting API therefore all stay in one coordinate system, and a
file saved while split opens unchanged on the un-split slide. Attribution and the region under
the pointer are the core's answers too, so every element placing things on a split slide agrees.

Interaction is **upright on screen**: under a rotated region (or viewport rotation) a dragged
rectangle, ellipse or selection box stays axis-aligned on screen and is stored rotated in the
image (`angle` in its params), not tilted along the region's axes. `readRegion` takes global
pixels and renders them from the region that holds them.

- **`overlaid`** (regions stacked in one viewer): each annotation is attributed to the region
  containing its bbox centre; the renderer draws one pass per region, each only over the chunks
  overlapping that region and only that region's annotations. A gesture stays in the region it
  was pressed in. Annotations whose centre is in no region are not shown (but are kept).
- **`sidebyside`** (one viewer per region, one parent bundle): export merges every region
  viewer's annotations; import is split by centre and each viewer claims its share once its
  crop is known. Anything not yet claimed is exported with the rest (`src/split-io.ts`).
- Without a split there is one view and none of this costs anything.
- Without `viewer.regionFrames` (an older core) the engine builds that one view itself and warns
  once; split slides are then not understood. When no view can be built at all (no slide open),
  pointer input is passed to the viewer instead of being swallowed, and that is logged once too.

## Crowded views (density handling)

Below `lodPx` an annotation draws as a dot of constant screen size. A point marker is
`pointPx` at native resolution and closer, and below it shrinks with the square root of
the zoom down to `pointMinPx` (deployment setting, default 2) — drawing, picking, the
density planner and the pill above a marker all use the same size (`src/marker-size.ts`). Zoomed out over hundreds of thousands of annotations those dots
would paint the viewport one colour, so `densityMode` decides what happens where
they are too dense to tell apart:

| `densityMode` | Behaviour |
|---|---|
| `cluster` (default) | A crowded region draws one pill with the number of annotations in it, as the fabric module does. |
| `cull` | Shapes smaller than `cullPx` on screen are not drawn; chunks crowded with markers stop drawing markers. |
| `off` | Every dot is drawn. |

It is a user preference (settings → Display, or `updateSettings({densityMode})`)
whose default comes from `include.json` / the deployment ENV. The thresholds are
deployment settings: a region is *crowded* when its dots and markers would paint
more than `densityCoverage` (0.35) of it — about 440 dots or 45 markers per
100 × 100 px, far above the fabric module's 20 — and holds at least 20 of them;
`clusterCellPx` (96) is the widest region merged into one pill.

- Regions are cells of the chunk kd-tree (`src/density.ts`), anchored to the
  image: pills stay put while the slide is panned. A plan costs a few operations
  per chunk and is recomputed every frame. A single chunk is never divided, so
  with markers a pill can stand for a region wider than `clusterCellPx`; lower
  `chunkCapacity` for finer pills.
- Counts are of drawable annotations: hidden classes, layers and filtered
  annotations are not counted.
- **Picking follows the picture.** What is withheld cannot be hovered or clicked
  and is skipped by `hitTest`. Rectangle and lasso selection, `query` and `find`
  still reach it, and whatever is selected, hovered or highlighted is always
  drawn — select a crowded region and its annotations appear.
- Pills are render-only: a click passes through to the slide.

## Known limitations (Phase 1)

- Not ported: per-author border styling, and the integrations
  of the recorder, the pathology module (tissue masks) and the EMPAIA app panel,
  which still address the fabric module.
- DICOM SR and EMPAIA formats reach this module through `registerNativeFormat`.
  The bridge was tested with a stand-in codec; neither real SR files nor a
  Workbench session were run through it.
- The magic wand closes the gaps between its fills (a 3-cell morphological closing), keeps
  only the largest piece and smooths by simplification, where the fabric module blurs the
  mask border and keeps every island in one multipolygon: outlines of the same region differ
  slightly, and one stroke is always one outline. A removing stroke previews only the part
  inside the annotation it edits. Its target follows the brush: the area annotation the press
  lands on (a selected one first), else a new one — a selection elsewhere is never grown. While
  idle the wand hovers the annotation a press would grow.
- A right-button drag reaches a tool through the layer's own pointer tracker
  (the viewer raises no drag for that button).
- Value pills are drawn only while at most `labelMaxCount` labelled annotations
  are in view. Points get a pill only when a
  display value is attached to them.
- Rotated rect handles keep the rect's angle; there is no rotation handle (the
  fabric module has none either).
- With `brushEngine: "raster"` the brush rasterizes at about one screen pixel per
  cell, capped at 2048² cells: brushing a shape much larger than the screen
  coarsens its whole outline to the capped cell size. The default vector engine
  has no such cap; on an outline of tens of thousands of vertices one of its
  steps takes some tens of milliseconds, so a stroke there follows the pointer
  less smoothly.
- Lasso selection decides "entirely inside" for an annotation the outline
  passes near by its vertices: a concave lasso edge cutting across a long
  segment between two inside vertices is not noticed. The selection is computed
  on release; nothing is highlighted while the lasso is being drawn.
- The interaction model (navigation lock, edit tool, rectangle / lasso
  selection) is unit-tested against simulated viewer events only; touch
  gestures beyond the pinch gate were not exercised.
- Tessellation runs on the main thread within the frame budget. A worker
  pipeline is the next step if first-view build cost shows up in profiles.
- Text annotations are drawn by the 2D overlay (at most `labelMaxCount` per frame).
  They are typed in place (`layer.editText(slot)`, `src/text-editor.ts`): the text tool opens
  the editor on the text it just placed or on one it is clicked on, the edit tool on
  double-click. Click away or Ctrl+Enter commits as one undo step, Escape cancels, emptied
  text removes the annotation. The editor is a textarea over the glyphs, so its box is sized
  by character count, not by measured glyph widths.
- Drawing follows the fabric module: an ellipse grows around the press point, an arrow's
  head stays on the press point (rings are stored tail → head), and the angle tool shows
  each placed point and, from the second one on, the arc.
- A custom kind cannot bring its own shader, text or image: it is rings through
  the shared fill / stroke / marker passes.
- Custom properties are not exposed to the scripting namespaces.
- Per-item persistence was tested against a stub of the pipeline's resource
  façade, not against a bound sink in a running deployment.
- The fabric module's scripting method names (`getAnnotations`,
  `createAnnotation`, …) are kept as deprecated aliases; `getAnnotations()`
  returns the first page only.

## Roadmap

Found while checking this API against the fabric module's consumers and the
EMPAIA Annotation Service model. None of it is built.

**Scale and data channels**
- *Typed-array ingest* is built (`layer.addColumns`, see *Bulk data*); still open:
  GeoParquet / FlatGeobuf decoders on it, per-annotation measurements riding along
  (needs the value channel below), and ids/uids per column row.
- *Viewport-paged loading* — `registerLoader(owner, {load({bounds, scale, signal}), group})`
  with eviction by region, and centroid proxies at low zoom. Today whole result
  sets are loaded (EMPAIA: 500 per page, refused past 200 000) although the
  platform can query by viewport and resolution.
- *Value channel* — a number per annotation (`layer.setValues`) with a colour ramp
  and a GPU range filter: colour 100k cells by score, threshold with a slider.

**Model**
- Time / channel scope per annotation (focal planes are done, see *Focal planes*); true 3D
  annotations (volumes) — `zRange` is already an interval for that reason.
- Zoom range per annotation (`npp_viewing`).
- Hierarchy: nested collections, results tied to the ROI they were computed in. (Counting
  inside an ROI is done — see *Regions of interest*.)
- Per-annotation order beyond one render chunk.

**Integration**
- Vector → raster: render the layer, or one annotation's region, to an image
  (reports, training masks, DICOM SEG export, assistant vision). Raster → vector
  from SEG exists in pieces (`applyMask`).
- `applyMask` that combines with the target (union / subtract) instead of replacing it.
- Statistics per group (per class inside an ROI is done — see *Regions of interest*).
- Deep links: `#xopat-annotation?viewer=…&uid=…` in the `markdown` module.
- Live collaboration: a `SESSION` provider over record-level operations.
- A review workflow for AI output (accept / reject) as a reference extension —
  props, styles and pill slots already allow it.
- Convertors targeting `GLAnnotationModel`: EMPAIA, DICOM SR, QuPath, ASAP.
- Custom properties in the scripting namespaces; worker tessellation.

## Upstream requests

These would let this layer move into flex-renderer, sharing one GL context with
the slide:

1. A public tile-invalidation API (bbox + level range) that does not reopen the
   source. Today `tiledImage.reset()` drops every tile.
2. Per-feature styling for `vector-mesh` tiles (a style-table texture indexed by
   a feature attribute), so a class colour change is a texture write.
3. A feature-id vertex attribute for GPU picking.

## Tests

```bash
npm test -- modules/annotations-gl/test/unit
```

They cover:
- store and chunk-index consistency;
- fabric matrix decoding against hand-computed fabric 5 values;
- native and GeoJSON round-trips;
- rejection of hostile input;
- even-odd picking with tolerance;
- region queries: rectangle and lasso containment, the whole-chunk path;
- interaction modes: the navigation lock on simulated viewer events,
  hold-to-navigate, select without edit, the edit tool, bulk selection tools;
- tessellated area against even-odd area;
- the brush contour tracer, the vector brush engine on degenerate input, the
  brush's choice of target and the splitting of a shape cut apart;
- the label value slot, pill layout and tint;
- scripting wire shapes and refusal of hostile script input;
- the record API headless: events, paging, labels, comments;
- the extension surface: a custom kind end to end, tool lifecycle, the style
  table, custom properties, guards, visibility owners;
- the integration surface: load / evict, groups, persisted ids, event origin,
  class visibility, vocabulary, filters, previews, masks, snapping, draft undo,
  and per-item persistence against a stub destination.
