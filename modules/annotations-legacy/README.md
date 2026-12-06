# annotations-legacy (deprecated)

The fabric annotation engine's `OSDAnnotations` API, served by the WebGL
annotation engine (`modules/annotations`). It exists so **external** plugins
written against the old API keep working. Code in this repository uses the WebGL
API directly — see the engine README, section *Extending*, for the fabric → WebGL
mapping.

- **Opt-in: loaded only by what needs it.** The WebGL engine does not require it,
  so a deployment without old code pays nothing and has no `OSDAnnotations`
  global. Once loaded it defines `OSDAnnotations` (`OSDAnnotations.engine === "gl"`,
  `isLegacyShim === true`) and finds the engine at runtime (`singletonModule`),
  never importing it. See *Loading it* below.
- When the deprecated fabric engine (`annotations-fabric`) is the deployment's
  engine, it owns `OSDAnnotations` (`engine === "fabric"`) and this module stays
  inactive — also when the fabric engine overwrites the global after this module
  installed it.
- **Costs nothing until used.** No engine subscription and no object per
  annotation exist until old code calls in: annotation objects are made when asked
  for, event translation starts with the first legacy listener.
- To know which engine runs, read `OSDAnnotations.engine` — never `typeof OSDAnnotations`.

## Loading it

Whoever uses the old API declares the dependency, so it is loaded before that
code runs (dependency order) and only where it is needed:

| Who | How |
|---|---|
| A plugin calling `OSDAnnotations…` | `"modules": ["annotations-legacy"]` in its `include.json` |
| A module calling `OSDAnnotations…` | `"requires": ["annotations-legacy"]` in its `include.json` |
| An external plugin you cannot edit | load it for the deployment (ENV `modules`), next to the plugin |

Do not make the engine, a core element or an env fragment load it "just in case":
new code uses the WebGL API directly, and an unconditional load hides which
elements still depend on the old one. Nothing breaks when it is loaded without
the WebGL engine — it waits for the engine (`singletonModule`) and defines
nothing while the fabric engine is in use.

## Configuration (`include.json` / `ENV.modules["annotations-legacy"]`)

| Key | Default | Meaning |
|---|---|---|
| `materializeCap` | 50000 | Full passes of old code over every annotation (`canvas.getObjects().forEach`, visibility gates, visual policies, `toModel`) stop after this many, with one `perf` log entry. |
| `eventFanout` | 1000 | Batches up to this size raise one legacy event per annotation; larger ones one `annotation-loaded` / `layer-objects-changed`. |
| `proxyStrongCache` | 512 | Recently handed-out annotation objects kept alive. |
| `logDeprecations` | true | Deprecation notices at `info` (false: `debug`). |

Logs: channel `module.annotations-legacy:{deprecated,unsupported,perf}`, each
message once, at most 500 distinct messages.

## Identity

- `incrementId` is the engine's runtime id. Ids are unique across viewers, so an
  `incrementId` alone names one annotation on the page, as before. It **stays the
  same** across `replaceAnnotation` (fabric made a new object with a new id).
- `id` is the persisted `uid`. Reading it on an annotation without one assigns one
  (bookkeeping: no undo step, not "unsaved"), as fabric always gave annotations an id.
- An object handed out is the same (`===`) for as long as the caller holds it.

## Annotation objects

Objects are stand-ins, not fabric objects. States: *detached* (made by a factory,
not added yet; reads its own data), *live*, *tombstone* (deleted; reads its last
state, writes ignored). An object added under history is *pending* until the
change applies (`await wrapper.whenSettled()`).

| Field / method | | Behaviour |
|---|---|---|
| `factoryID`, `type`, geometry (`left`, `top`, `width`, `height`, `points`, `x1…y2`, `rx`, `ry`, `text`, `angle`, `scaleX/Y`, …) | E | read from the fabric-shaped serialization of the record |
| `presetID`, `layerID`, `meta`, `comments`, `label`, `author`, `created`, `sessionID`, `private`, `locked`, `readOnly`, `incrementId`, `id` | E | read from the record; writes go to `update` / `setFlags` / `setLayer` / `setUid` |
| `visible` | M | read: `!layer.isHidden(id)`; write: `layer.hide/show([id], "annotations-legacy")` (an owner of the visibility, not a property) |
| registered persisted properties (`registerPersistedProperties`) | E | `record.props` (engine `registerProps`) |
| `displayValue` | E | `setDisplayValue` |
| geometry writes | M | buffered; one `update` per microtask (or `setCoords()`) |
| `fill`, `stroke`, `opacity`, `strokeWidth`, `strokeDashArray` writes | M | an interned transient style (`defineStyle` + `setStyle`), at most 200 distinct |
| `color`, `fill`, `stroke`, `opacity`, `strokeWidth` reads | M | the class colour and the display settings |
| `selectable`, `evented` | M | from the lock state |
| any other field | M | kept on that object only, logged once |
| `get`, `set`, `toObject`, `getBoundingRect`, `getCenterPoint`, `getCoords`, `setCoords`, `containsPoint`, `isOnScreen` | E | |
| `clone`, `animate`, `render`, `_render`, `drawObject`, `rotate`, `toDataURL`, … | U | logged once, return the object / undefined |

## Module (`OSDAnnotations.instance()`)

| Member | | Behaviour |
|---|---|---|
| `getFabric(viewerOrId)`, `addFabricHandler`, `removeFabricHandler` | E | wrappers per viewer; broadcast also reaches viewers wrapped later |
| `fabric`, `viewer`, `resolveImplicitViewer`, `claimGestureViewer` | M | the viewer of the gesture in progress, else the one last worked in (deprecated: implicit viewer) |
| `Modes`, `mode`, `setMode`, `setModeById`, `isModeAuto`, `setModeUsed` | E | `AUTO`→`select`, `CUSTOM`→ tool of the active factory, `FREE_FORM_TOOL_ADD/REMOVE/CORRECT`→`brush-add/-remove/-correct`, `MAGIC_WAND`, `VIEWPORT_SEGMENTATION`, `FIXED_AREA`, `EDIT_SELECTION`→`edit` |
| `setCustomModeUsed(id, Class)` | E | the mode runs as engine tool `legacy-<modeId>` (see *Modes*); raises `custom-mode-added` |
| `getActiveFactory`, `setActiveFactory`, `getAnnotationObjectFactory`, `polygonFactory`, `objectFactories` | E | |
| `registerAnnotationFactory` (static) | M | built-in ids: ignored; others: an engine kind of the base `fabricStructure()` names, drawn generically |
| `resolveFactoryID`, `retiredFactoryAliases` | E | |
| `registerPersistedProperties`, `forceExportsProp`, `persistedProperties` | E/M | `registerProps("annotations-legacy", {name: "json"})`; declare before data arrives |
| `registerVisibilityGate`, `reapplyVisibility`, `annotationPassesVisibilityGates` | M | the predicate is asked per annotation in a batch (capped), never per frame; result → visibility owner `legacy-gate:<owner>` |
| `registerVisualPolicy`, `reapplyVisuals`, `resolveAnnotationVisuals`, `updateSingleAnnotationVisuals` | M | visuals become interned styles (capped) |
| `registerLockPolicy`, `getAnnotationLockState`, `registerPrivacyProvider`, `isPrivacySupported`, `getPrivacyExcludesExport` | E | |
| `get/set/add/remove/clearAnnotationFilters`, `describeAnnotationFilter`, `getAnnotationFilterDisplayName`, `isAnnotationFilteredOut`, `annotationMatchesFilters`, `getAvailableAnnotationFilterValues` | E | fabric filter types (`presetName`, `factoryType`, `instanceId`, `boundingRect`) are translated by the engine |
| `getExportOptions`, `setIOOption`, `setFormatOption`, `getFormatOptions`, `defaultFormat`, `getFormatSuffix` | E | |
| `requestExport` | E | raises `save-annotations`; throws when nobody handles it |
| `enableInteraction`, `disabledInteraction`, `enableAnnotations` | E | |
| `setMouseOSDInteractive`, `isMouseOSDInteractive`, `setOSDTracking` | M | inside a custom mode: its tool's navigation; else logged (navigation is a property of the engine tool) |
| `setCursors`, `cursor` | M | |
| `get/setAnnotationCommonVisualProperty`, comments and label switches, `getSnap`/`setSnap` | E | engine settings |
| `getAnnotationLabel`, `getMeasurementLabel`, `invalidateAnnotationLabel` | E | `getLabelTint`: M (class colour only) |
| edit selection (`isEditSelectionModeActive`, `hasOngoingEdit`, `finishSelectionEdit`, `getEditedObject`, `startEditModeForObject`, …) | E | |
| `isAnnotation`, `serializeAnnotation`, `makeMagicWand().traceContours` | E | |
| per-author styling (`setAuthorGetter`, `get/setAuthorsConfig`, `get/setAuthorConfig`, `updateAuthor*`, `toggleStrokeStyling`) | U | not ported |
| `toggleAuthorShown` | M | showing works; hiding → use an author filter |
| `HistoryProvider`, `SpatialIndex`, private members | U | |

Statics: `FabricWrapper`, `PresetManager`, `Preset`, `Layer`, `AnnotationObjectFactory`,
`AnnotationState`, `StateAuto`, `StateCustomCreate`, `StateFreeFormTool(Add/Remove)`,
`StateCorrectionTool`, `StateEditSelection`, `MagicWand`, `ViewportSegmentation`,
`FixedAreaMode`, `PolygonUtilities`, `Convertor`, `makeMagicWand`,
`freezeHelperInteractivity` (no-op), `engine`.

## FabricWrapper (`getFabric(viewer)`) and its `canvas`

| Member | | Behaviour |
|---|---|---|
| `instance`, `instances`, `broadcastHandler`, `cancelBroadcast`, `viewer` | E | |
| `toModel`, `toObject`, `export`, `exportPartial`, `import(data, {format}, clear)`, `loadObjects(…, recordHistory)` | E | `loadObjects` without history = engine `load` (no undo, no unsaved mark) |
| `import` with `presetMode` other than merge/replace | M | classes merge by id |
| `addAnnotation`, `addAnnotationsBulk`, `deleteAnnotation`, `deleteObject`, `deleteSelection`, `deleteAllAnnotations`, `dropAnnotations`, `changeAnnotationPreset`, `setAnnotationPrivate/ReadOnly/Locked`, `addComment`, `deleteComment` | E | bulk past 50 000 or `history: false` loads |
| `replaceAnnotation(previous, next)` | M | updates in place; keeps the id |
| `addHelperAnnotation`, `promoteHelperAnnotation`, `deleteHelperAnnotation` | M | engine previews |
| selection (`getSelectedAnnotations`, `getSelectedAnnotationIds`, `selectAnnotation(s)`, `deselectAnnotation`, `clearAnnotationSelection`, `isAnnotationSelected`, snapshots) | E | lists are lazy |
| editing (`isEditing`, `getEditedObject`, `beginSelectionEdit`, `endSelectionEdit`, …), `getFocusBBox`, `focusArea`, `focusObjectOrArea`, `highlightAnnotation`, `removeHighlight`, `findSnapTarget`, `findIntersectingObjectsByBBox`, `findObjectOnCanvasByIncrementId` | E | |
| layers (`createLayer`, `deleteLayer`, `renameLayer`, `setActiveLayer`, `getActiveLayer`, `getLayer`, `getAllLayers`, `selectLayer`, `setLayerVisibility`, `moveLayer`, `setAnnotationLayer(s)`, `groupAnnotationsIntoLayer`, `groupSiblingsByCriterion`, `moveAnnotation(Block)`) | E | `createLayer(id)`: the engine picks the id (M) |
| `removeAnnotationFromLayer` | U | annotations always sit in a layer |
| board order (`get/upsert/replace/removeBoardItem`, `getBoardOrder`, …) | U | fabric UI internals |
| `canvas.getObjects()`, `_objects`, `forEachObject`, `size`, `item` | E | a lazy list: `length` free, an index makes one object, full passes stop at `materializeCap` |
| `canvas.contains`, `findTarget`, `getActiveObject(s)`, `setActiveObject`, `discardActiveObject`, `sendToBack`, `bringToFront`, `sendBackwards`, `bringForward`, `requestRenderAll`, `renderAll`, `getZoom`, `viewportTransform`, `width`, `height` | E | |
| `canvas.add`, `canvas.remove` | M | annotation-shaped objects are added; others become a preview |
| `canvas.on(…)` | M | `selection:*`, `object:added/removed/modified` map to annotation events; others logged |
| `canvas.getContext`, `getElement`, `setViewportTransform`, `clear`, `contextTop`, … | U | there is no fabric canvas |

## Presets, Preset, Layer, factories

- `presets` (PresetManager): `left`, `right`, `get`, `exists`, `getExistingIds`, `getActivePreset`, `ensureActivePreset`, `addPreset(id?, name, color?, factory?)`, `getOrCreate`, `updatePreset`, `removePreset`, `selectPreset(id, isLeft)`, `addCustomMeta`, `deleteCustomMeta`, `getAnnotationOptions(FromInstance)`, `getCommonProperties`, `foreach`, `toObject`, `import`, `isUnusedPreset`, vocabulary (`setVocabulary`, `extendVocabulary`, `classValueOf`, `unusedVocabularyEntries`, `addVocabularyPreset`), `randomColorHexString` — **E**. `unknownPreset` — **M** (the engine makes a stand-in class per unknown id).
- `Preset`: `presetID`, `color` (settable), `meta`, `factoryID`, `objectFactory`, `category`, `getMetaName`, `getMetaValue`, `toJSONFriendlyObject`, `fromJSONFriendlyObject`, temporary meta (page only, as before) — **E**.
- `Layer`: `id`, `name`, `position`, `visible`, `opacity`, `setActive`, `toggleVisibility`, `getAnnotationCount`, `getObjects`, `iterate`, `addObject(s)`, `toObject` — **E**; `removeObject(s)` — **U**.
- Factories (`rect`, `ellipse`, `text`, `point`, `line`, `polygon`, `polyline`, `multipolygon`, `angle`, `arrow`; `group` reads only): `create` / `copy` (detached objects), `toPointArray`, `fromPointArray`, `getArea`, `getLength`, `getDescription`, `title`, `getIcon`, `copy*Properties`, `getSnapVertices`, statics (`withObjectPoint`, `withArrayPoint`, `copiedProperties`, `necessaryProperties`, …) — **E**. Interactive creation (`initCreate`, `updateCreate`, `finishDirect`, …) — **M**: switches to the engine tool of the factory. `renderIcon`, `canvasOf` — **U**.
- `PolygonUtilities`: `simplify`, `simplifyQuality`, `polygonArea`, `approximatePolygonArea`, `getBoundingBox`, `intersectAABB`, `polygonsIntersect` — **E**.
- `Convertor`: `DOMAIN` (the engine's domain), `get`, `formats`, `CONVERTERS`, `getSuffix`, `detectFromFilename`, `traits`, `filterUnusedPresets` — **E**; `register(format, Class)` — **E, deprecated**: the two-stage class is served as a format of the engine's domain speaking the fabric model; `encodePartial`, `encodeFinalize`, `decode` — **M** (through the registry).

## Modes

`setCustomModeUsed(id, Class)` makes one mode instance (modes are page-wide, as
before) and registers engine tool `legacy-<modeId>`:

| AnnotationState | Engine tool |
|---|---|
| `handleClickDown(o, point, isLeftClick, factory)` | `onPress` (also the right button: `isLeftClick` false) |
| `handleMouseMove`, `handleMouseHover` | `onDrag`, `onMove` |
| `handleClickUp` → `CLICK_NOT_CONSUMED` | `onRelease`; not consumed → select what is under the pointer |
| `scroll` | `onWheel` |
| `setFromAuto()` returning false / `setToAuto` | `onActivate` refusing the switch / `onDeactivate` |
| `getHistoryDelegate()` | `canUndo/undo/canRedo/redo` |
| `customControls()` (a Node or component) | descriptor `controls` |
| `customHtml()` | **U** — HTML text is never rendered (no `innerHTML`) |
| `rejects` overridden | `hold: true` (press-and-hold shortcut) |
| `defaultKeyCombo` | `defaultCombos` |
| `this.context.fabric` inside a call | the wrapper of the viewer of the gesture |
| `objectSelected` / `objectDeselected` | called from selection changes while the mode is active |

A subclass of a shipped mode (`StateCustomCreate`, `StateFreeFormToolAdd`, …)
that calls `super.handleX` reaches the engine tool the shipped mode stands for.
Navigation: the tool keeps the slide still (wheel zooms); `setOSDTracking(true)`
inside the mode lets it navigate.

## Events

Translation starts with the first legacy listener. Handlers run isolated (a
throwing one is logged). Above `eventFanout` (or when the engine reports no ids,
past 10 000), per-object events become one bulk event.

| Legacy event | | Source |
|---|---|---|
| `annotation-create {object}` | E | engine `annotation-create`; `origin: load` or a large batch → `annotation-loaded {bulk, objects, count, reason}` |
| `annotation-delete {object}` | E | engine `annotation-delete` with `previous` (the object reads the deleted state); large → `layer-objects-changed` |
| `annotation-replace {previous, next}` | M | geometry update; same `incrementId` |
| `annotation-preset-change {object, presetID, oldPresetID}`, `annotation-set-private`, `annotation-readonly-change`, `annotation-lock-change`, `annotation-add-comment`, `annotation-delete-comment` | E | property / meta updates diffed against `previous` |
| `annotation-selection-changed {selected, deselected, fromCanvas}` | E | selection diff |
| `annotation-edit`, `annotation-edit-end` | E | `annotation-edit-start` / `-end` |
| `annotation-persisted` | E | same name |
| `annotation-loaded` | E | `import`, loads, bulk adds |
| `layer-added`, `layer-removed`, `active-layer-changed`, `layer-visibility-changed`, `layer-selection-changed` | E | layer registry diff |
| `layer-objects-changed` | M | moves, large batches |
| `annotations-visibility-changed`, `visual-property-changed` | E | engine `state` diff |
| `export`, `export-partial` | M | only for exports through the wrapper |
| `canvas-release`, `nonprimary-release-not-handled` | M | not raised (viewer `canvas-*` events) |
| `annotation-replace-doppelganger` | U | there are no doppelgängers |
| module `mode-changed {mode}` | E | engine `tool` |
| module `preset-create`, `preset-update`, `preset-delete`, `preset-meta-add`, `preset-meta-remove` | E | class registry diff |
| module `preset-select {preset, isLeftClick}`, `preset-vocabulary-changed`, `annotation-filter-change`, `annotation-sync-failed`, `annotation-sync-reverted`, `comments-control-clicked`, `annotation-more-clicked` (+ `object`) | E | |
| module `import {owner}` | E | `owner` is the wrapper |
| module `factory-registered`, `custom-mode-added`, `active-factory-change`, `save-annotations`, `osd-interactivity-toggle` | E | |
| module `enabled`, `measurement-labels-visibility`, `free-form-tool-radius` | E | engine `state` diff |
| module `free-form-tool-mode-add` | M | `mode-changed` covers it |
| module `author-annotation-styling-toggle` | U | never raised |

## `singletonModule("annotations")` is the WebGL module

After the engine switch, `singletonModule("annotations")` / `xmodule.annotations`
return the **WebGL** module. So that old code calling fabric names on it keeps
working, this module defines these names on the engine instance, non-enumerable,
**only where the engine has no member of that name**, forwarding to
`OSDAnnotations.instance()`:

`getFabric`, `fabric`, `addFabricHandler`, `removeFabricHandler`, `setMode`,
`setModeById`, `Modes`, `mode`, `getAnnotationObjectFactory`, `setCustomModeUsed`,
`setModeUsed`, `getActiveFactory`, `setActiveFactory`, `isModeAuto`,
`polygonFactory`, `registerVisibilityGate`, `reapplyVisibility`,
`registerPersistedProperties`, `forceExportsProp`, `registerVisualPolicy`,
`reapplyVisuals`, `getAnnotationFilters`, `setAnnotationFilters`,
`clearAnnotationFilters`, `getExportOptions`, `requestExport`, `enableInteraction`,
`enableAnnotations`, `getAnnotationLockState`, `isAnnotation`, `serializeAnnotation`,
`objectFactories`, `cursor`, `setCursors`, `setMouseOSDInteractive`,
`setOSDTracking`, `getCommentsEnabled`, `getSnap`, `setSnap`,
`getPrivacyExcludesExport`, `integrateWithPlugin`.

**Known break:** names both define stay the engine's — most notably `presets`
(the engine's class registry, not the fabric `PresetManager`), `addHandler` /
`raiseEvent` (engine events), `setVisible`, `setTool`. Old code reaching
`singletonModule("annotations").presets.addPreset(...)` must use
`OSDAnnotations.instance().presets` or move to the engine API.

## `AnnotationsGUI` (the fabric UI plugin)

The WebGL UI plugin (`gui_annotations`) installs `globalThis.AnnotationsGUI` and
the members other plugins called: `importFromFile`, `exportToFile`,
`getExportData`, `setExportScope`, `enableComments`, `switchModeActive`
(`plugins/annotations/src/legacy-aliases.ts`); `setPreferredPresets`,
`addPreferredPreset`, `removePreferredPreset` are its own.

## Tests

```bash
npm test -- modules/annotations-legacy/test/unit
```

Against a real headless engine layer: ownership and stand-down, zero cost,
objects for every factory, writes, tombstones, uids, lazy lists and caps, event
translation (fan-out, missing ids, update diffs, selection diff, broadcast,
isolation), module and layer events, custom modes (per viewer, refusal, not
consumed, history), shipped modes, presets, factories, wrapper IO, convertor,
forwarders, logging bounds, the magic wand tracer, visibility gates, and the
`AnnotationsGUI` aliases.

Not verified: a third-party plugin in a running browser; DOM-level behaviour of
custom-mode `customControls`; `setMouseOSDInteractive` inside a running mode.
