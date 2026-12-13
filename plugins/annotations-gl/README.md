# Annotations (WebGL) — the user interface of `annotations-gl`

Plugin id: `gui_annotations_gl`. TypeScript, Van.js, DaisyUI.

This plugin is to the [`annotations-gl`](../../modules/annotations-gl/README.md) module what
[`plugins/annotations`](../annotations) is to the fabric-based `annotations` module: the engine
lives in the module, the plugin renders it and turns clicks into calls on it. It offers what the
fabric UI offers — see [Parity](#parity-with-the-fabric-ui) for the item-by-item account and the
few things that are different or not available.

The two annotation UIs never share a page. When `gui_annotations` or the fabric module is loaded
(at start, or later on demand), this plugin stays unmounted and logs why on the
`plugin.gui_annotations_gl` channel.

## Trying it

```bash
npm run up:dev -- annotations-gl
```

The `annotations-gl` preset loads the module and this plugin in place of the fabric annotations UI
(`env/parts/annotations/gl.json`; compose it over any `data/*`). The toolbar appears in the drawing slot, the *Annotations*
tab in each viewer's right side menu, settings under *Plugins → Annotations*, and measurements
under *Tools → Annotations → Measurements*.

## Configuration (`include.json`, overridable per deployment in `ENV.plugins.gui_annotations_gl`)

| Key | Default | Meaning |
|---|---|---|
| `factories` | polygon, rect, ellipse, polyline, point, angle, line, arrow, text | Shapes in the toolbar, in this order (ids of the module's shape tools). A session may narrow it. |
| `enablePresetModify` | `true` | May classes be created, changed and deleted. A session can take this away, never grant it. |
| `classSlots` | `true` | `Digit1`–`9` bind the n-th class to the left button, `Shift+Digit` gives it to the selection. |
| `quickDrawShapes` | `true` | One unbound shortcut per shape: switch to it, draw one annotation, return to selecting. |
| `quickDraw` | `[]` | Composite quick-draw shortcuts: `[{id, factory?, preset?: {id?, index?}, side?, combo?}]`. A session entry replaces the deployment's entry with the same id. |
| `commentsClosedMethod` | `"global"` | How the comments window remembers being open: `none`, `global`, `individual`. |
| `commentsDefaultOpened` | `true` | Whether it opens the first time. |
| `focusWithZoom` | `true` | Picking a row in the list zooms onto the annotation (`false`: only pans). |
| `ioFormat` | `"auto"` | Format offered first for file export/import. The user's last pick is remembered and outranks it. |
| `importReplace` | `true` | Importing a file replaces the slide's annotations. |

Session-only options: `staticPresets` (classes to add), `convertors` (options handed to every file
format, e.g. `imageCoordinatesOffset: [x, y]`).

Engine settings (label limits, GPU budget, layers on/off, comments on/off, the developer panel)
belong to the module: `ENV.modules["annotations-gl"]`.

## Structure

```
index.ts                  addPlugin
src/gui.ts                the plugin: lifecycle, options, rights gating, tutorial, stand-down
src/toolbar.ts            toolbar; mirrors the module's active tool (tool-slots.ts says where each tool lives)
src/presets/              class controller, picker list, class card, editor dialog, toolbar swatch
src/side-menu.ts          per-viewer "Annotations" tab
src/board/                annotation list: row model, virtual list, panel, filter dialog
src/actions.ts            everything a menu can do to annotations (shared by slide menu and list)
src/context-menu.ts       the slide's right-click menu provider
src/comments.ts           comments window
src/io.ts, settings-menu.ts   file import/export, settings panel, generic format options
src/shortcuts.ts          class slots, select-all, quick-draw, tool keys
src/measure/              measurements: statistics, geometry, engine, window + panel, scripting
```

Views are handed data and report intent; what they do to the engine goes through
`PresetController`, `AnnotationActions`, `AnnotationFiles` and `MeasurementEngine`. Those are
what the unit tests exercise (`test/unit`, no browser needed).

## Performance

The module is built for slides with millions of annotations; the UI must not be the part that
does not scale.

- **Nothing is built per annotation.** The list is a row model over typed arrays
  (`layer.listing`) and a virtual list: a repaint builds the few dozen rows on screen, whatever
  the count. Past the height a browser can lay out, the scrollbar scales (`virtualWindow`).
- **A class with 50 or more annotations on one level is one row** until the user unfolds it.
- **Counts come from the engine** (`layer.stats`), never from walking annotations.
- **Refreshes are coalesced** to one per frame from the module's `change` event. While its tab
  is closed, the list does nothing; it catches up when shown.
- **The summed area of a layer** is computed in idle slices, only for layers in view, and cached
  until the data changes.
- **Search is bounded** (`layer.search`, 500 matches, then "refine your search").
- **Bulk edits are capped** at 50 000 annotations per undoable step (the engine's own history
  limit) and refused with an explanation above that.
- **Measurement runs are capped** at 5 000 annotations: each one is an off-screen render.
- **Tissue ratio** (context menu → Measurements, scripting `measurements.tissueRatio`) needs
  `pathology-foundation`: it outlines the tissue of the current view as annotations, keeps the
  regions near the annotation (the nearest always, others within a quarter of the view width),
  removes the rest, and shows the ratio as the annotation's label value. Not looked at in a
  running viewer yet.
- The module's render and hit-test code is untouched by this work. Reference timings on one
  million rectangles (Node, engine only): a full listing 15 ms, counts per layer/class 4 ms, an
  unmatched search 19 ms, `find` paging 30 ms (44 ms before), one hit-test 0.01–0.02 ms (unchanged).

## Integration

```js
const gui = plugin("gui_annotations_gl");
gui.showPresets();                               // open the class editor
gui.setPreferredPresets(["tumor", "stroma"]);    // dim every other class in the pickers
gui.setPresetScope({                             // pickers show one group, with a switcher and "all";
    groups: [{id: "set-a", name: "Set A", presetIds: ["tumor", "stroma"]}, …],   // classes outside
    selected: "set-a",                           // it are listed apart, smaller ("Other classes");
    onSelect: id => …,                           // the user switched (null: all groups)
});
gui.addHandler("render-annotation-presets", e => e.presets.push(myNode));  // add entries to the editor
gui.addHandler("history-select", e => …);        // the user picked a row: {viewer, id, originalEvent}
gui.measurements.openPanel(layer, id);
gui.measurements.engine.computeFor(layer, id, {includeComponents: true});
```

Tools an extension registers with `module.registerTool(...)` get a toolbar button by themselves,
and their `controls()` show in the tool-options panel. Everything else an integration needs —
kinds, guards, lock policies, a privacy provider, filters, formats — is the module's API.

## Regions of interest

Counting inside regions takes no extra panel; the engine does the work (module README,
*Regions of interest*), the plugin shows it:

1. **Make ROIs.** Tick *Region of interest class* on a class in the class editor and bind it
   to the right mouse button: any tool then draws cells with the left button and ROIs with
   the right. Or drop fixed-size boxes with the fixed-area tool (`F`, its *Region of
   interest* option is on), or right-click any shape → *Use as region of interest*.
2. **Keep drawing inside them.** The crop button in the toolbar (also in the right-click
   menu and the ROI section) switches *draw only inside ROIs*: shapes are cut to the ROIs,
   points outside are refused.
3. **Read the counts.** Each ROI's label shows `ROI n · count` live; the chart button on a
   selected ROI's pill breaks it down per class. The side tab lists the ROIs (count, density
   per mm², top classes; click to zoom) and copies all counts as CSV (one row per ROI and
   class, µm² on a calibrated slide). Right-click an ROI for *Select annotations inside* or
   its own CSV.

Keys (unbound by default, set them in the Keymap panel): mark/unmark the selection as ROI,
next/previous ROI, toggle *draw only inside ROIs*. The ROI label uses the annotation's display
value: an integration that sets its own display value on an ROI is overwritten on the next
refresh.

## Parity with the fabric UI

Everything in `plugins/annotations` has a counterpart here unless listed below.

**Different on purpose**

- *Selection* follows the module's interaction model: Ctrl toggles, Alt removes, double-click
  cycles through overlapping annotations; rectangle and lasso selection are tools of their own.
- *Annotation list*: virtualized, no 20-match cap on search, group rows unfold, every reorder and
  layer change is undoable. Ctrl+click on a layer row picks the layer for bulk actions.
- *Every annotation lives in a layer* (the module's model): there is no "(no layer)" entry.
- *Import target* is asked for in a dialog, not a browser prompt.
- *Format options* that older formats described as HTML are shown as plain text; options of type
  `button` (code in a descriptor) are not rendered.
- *Filters*: annotation ids are typed in, not picked from a list of every id; layer and group
  filters are added.
- *Magic wand*: gaps between fills are closed and only the largest piece is kept — one stroke, one outline — smoothed by simplification rather than a border blur.
- *Mode keys* keep their letters (Q select; hold W draw, E/R brush, Z correct, T wand, U segment,
  F fixed area) and are remappable in the Keymap panel.

**Not available**

- *"Save" falling back to a file download*: the IO pipeline's own local-file route covers a
  deployment without a sink, so the plugin does not add a second one.
- *Per-author border styling*: its switch was already a no-op in the fabric plugin.

**Dropped as dead code** (agreed): the inline rename path of the old list, the authors list, the
workspace selector, the legacy `DropDown` menu fallback, `customHtml()` tool options, the legacy
preset HTML helpers, the `Previewer` hook, the "Stored on a server" head element.

**What was verified how.** Unit tests cover the logic against simulated viewer events and
stand-ins for the engine. In a running viewer (headless Chromium, a placeholder slide, plugin
loaded on demand) these were exercised with real pointer and key events: the toolbar, drawing a
rectangle with the left button and one with the class bound to the right button, a polygon by
clicks, undo/redo, the side tab with classes and the annotation list, picking a row, the
right-click menu, native / QuPath / ASAP export and a native re-import, the settings panel —
without a console error or an untranslated key.

Not looked at in a running viewer: pixel sampling of measurements, the magic wand and viewport
segmentation on real slide pixels (there was no real slide), comments, the filter dialog, the
class editor, touch input, and several viewports at once. DICOM SR and EMPAIA formats reach the
module through `registerNativeFormat` and were exercised with a stand-in codec only — not with
real SR files or a Workbench session.

## Tests

```bash
npm test -- --grep annotations-gl      # module + plugin
```
