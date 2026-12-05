# Virtual-region slide split

> !! THIS IS AN EXPERIMENTAL FEATURE !!

A single slide (one `background`) often carries **multiple distinct tissue areas** on one glass
mount. xOpat can treat those areas as **virtual sub-sources** — cropped sub-regions of the
parent slide, each with its own local origin — and render them in one of three modes. This lets
you view the pieces side by side, or stack them in one viewer.

> **Authoring rule:** only **one** background may carry a `virtualization` split per session.
> Mixing several splittable backgrounds makes child indices and the active selection ambiguous;
> `expandVirtualBackgrounds` logs a console warning if it finds more than one.

---

## Model

A **parent** background carries a `virtualization` decomposition. At config-parse time
(`BackgroundConfig.expandVirtualBackgrounds`, `src/classes/background-config.ts`) it is expanded
into one **child** background per region, **appended** to `config.background[]` in region order:

```jsonc
"background": [
  { "id": "slide", "dataReference": 0, "visualizationIndex": 0, "microns": 0.5,
    "virtualizationMode": "overlaid",                 // none | sidebyside | overlaid
    "virtualization": {
      "detectorId": "manual",
      "regions": [
        // region/transform are RELATIVE FRACTIONS (0..1) of the source's own dimensions,
        // so co-registered sources of different resolution crop proportionally.
        { "id": "r0", "region": {"x":0,   "y":0,"w":0.5,"h":1}, "transform": {"dx":0,"dy":0,"rotation":0,"flip":false} },
        { "id": "r1", "region": {"x":0.5, "y":0,"w":0.5,"h":1}, "transform": {"dx":0,"dy":0,"rotation":0,"flip":false} }
      ] } }
  // ↓ appended by expansion (do not author these by hand):
  // { "id": "slide::r0", "virtualOf": "slide", "croppingContext": {...},
  //   "dataReference": { "dataID": <parent>, "protocol": "virtual-region", "croppingContext": {...} } },
  // { "id": "slide::r1", ... }
]
```

- **`region`** is a fraction (0..1) of each source's own full-resolution dimensions — not pixels.
- **`croppingContext`** ( `{ region, transform }` ) is carried on each child and threads through
  every co-registered data source it renders (background image **and** every visualization data
  layer), so the whole stack crops together.
- Each child gets a distinct **`id`** (`<parent>::<region>`) and a **`virtualOf`** link.
- A child's tiles render via the **`virtual-region`** slide protocol + `CroppedTileSource`
  (`src/classes/virtual-region-protocol.ts`): interior tiles **pass through** to the parent's
  real tile (shared OSD cache, no recompositing); only **border** tiles are cropped/composited.

## Portability — what "composited" costs

A border tile is not a cheap clip of data already in hand. `_composeTile` **re-fetches** the
overlapping parent tiles from `parent.getTileUrl(...)`, decodes them with the **browser**
(`createImageBitmap` / `<img>`), blits them onto a 2D canvas and publishes the result as cache
type `context2d`. So the split carries three constraints that the pass-through path does not:

- the parent's tiles must be a format the **browser image decoder** understands;
- `getTileUrl()` must return a **plainly fetchable** URL needing no request shaping
  (no `Accept: multipart/related`, no synthetic ids, no zip multiplexing);
- a border tile does **not** go through the parent's own decode, so ICC correction, window/level,
  channel selection and preview-level substitution do not apply to it, and `HttpClient` is used
  only if the parent exposes `__xopatHttpClient`.

Interior tiles have none of these constraints — they are literally the parent's tiles. The border
ring is the entire portability problem.

| parent / overlay | tile payload | split |
|---|---|---|
| xOpat default, DZI | `rasterBlob` from a plain URL | works |
| WSI-Service jpeg/png (`rationai-wsi-tile-source`, opts in via `supportsRegionCompositing`) | `rasterBlob` from a plain URL | works |
| webtiff multi-channel TIFF | `gpuTextureSet`, synthetic tile ids | refused |
| DICOM WSI / derived SEG, PMAP / radiology | WADO-RS, `gpuTextureSet` | refused |
| MVT vector tiles (`rationai-wsi-tile-source`, `demo-vector-layers`) | `vector-mesh` from `.pbf` | refused |
| WSI-Service `image_format=tiff` (`_dataFormat: "rawTiff"`) | worker-decoded TIFF | refused |
| EMPAIA pixelmap | `context2d`, non-URL | refused |

The crop is threaded through **every** data layer of a stack, not just the background, so one
non-raster overlay is enough to refuse the split. The refusal is
`canCompositeRegions(source)` (`src/classes/virtual-region-protocol.ts`), derived from whether
the source still uses the base `downloadTileStart` rather than from a list of ids; it is enforced
both when the parent source is instantiated (covers a session authored straight into a split) and
up front in `setVirtualizationMode` (covers the runtime toggle, while the un-split slide is still
on screen). A source that overrides the download path but does serve plain image URLs opts in
with `supportsRegionCompositing = true` — a getter when the verdict depends on runtime state
(WSI-Service: raster transfer, not multiplex, not MVT). A session opened straight into a split of
a refused parent shows the same warning once per parent slide and logs the reason on
`core.virtual-region`; the tiles' own failure message carries the reason too.

### Follow-ups that remove the constraint

- **Drawer clipping.** A region is an axis-aligned sub-rect of the parent at the same pyramid
  level, which is exactly `TiledImage._clip` — honoured by the canvas drawer and by **FlexDrawer**
  (`flex-renderer.js`, where `_clip` becomes a stencil clip polygon in the same payload that
  carries `tiles` *and* `vectors`). Rendering a region as the **real parent source plus a clip**
  needs no synthetic tile source, no recompositing and no per-payload knowledge, and
  `getClippedBounds` / `fitBounds` / `World.getHomeBounds` are already clip-aware, so `sidebyside`
  home framing and `overlaid` placement come for free. `addTiledImage`
  (`src/classes/app/viewer-open-pipeline.ts`) simply never passes `clip` today. The two library
  optimisations this route wants — tile selection and payload build culled against the clip — are
  filed in [`UPSTREAM.md`](../UPSTREAM.md).
- **Tile-grid-snapped regions.** A region snapped outward to the parent's tile grid has no border
  ring at all, so every tile is a pass-through and any payload works — at the cost of up to one
  tile of extra tissue per edge.

---

## Render modes & their identity / IO semantics

Switch at runtime with `APPLICATION_CONTEXT.setVirtualizationMode(parentId, mode)`.

| mode | viewers | viewer identity (`uniqueId`) | IO / annotations | notes |
|---|---|---|---|---|
| **`none`** | 1 (parent, whole) | parent | parent | the un-split slide |
| **`sidebyside`** | N (one per region) | **parent** | **parent** (global coords) ✓ | data demuxed per region — see below |
| **`overlaid`** | 1 (regions stacked) | **parent** | **parent** (global coords, via workspaces) ✓ | per-region workspaces — see below |

> **One slide, one identity, global coordinates.** A virtual child resolves its identity to the
> **parent** in every mode: `explicitSlotBackgroundId`/`findViewerUniqueId` and
> `UTILITIES.currentBackgroundIdFor` (`src/loader.ts`) return the child's `virtualOf` parent when the
> shown tiled image is a `CroppedTileSource`. So all IO keys by the **parent** (`parent::parent`) and
> binds to the parent's sinks/capabilities regardless of split. Position-dependent consumers see the
> **un-split parent's GLOBAL pixel coordinates** — a crop is an axis-aligned sub-rect at the same
> resolution, so region-local ↔ parent-global is a pure translation by the region's parent-pixel
> origin, exposed by the `CroppedTileSource` coordinate API
> (`getParentId`/`getRegionPx`/`getParentDimensions`/`toParentImageCoordinates`/
> `fromParentImageCoordinates`/`containsParentImagePoint`, `src/classes/virtual-region-protocol.ts`).
> The scripting coordinate API (`src/classes/scripting/viewer-api.ts`) reports parent-global too.

### `overlaid` (recommended)
All region chunks render **co-resident in one viewer**, each its full cropped stack (background +
visualization). The viewer's selection stays the **parent** (`activeBackgroundIndex` points at
it), so `viewer.uniqueId`, `UTILITIES.currentBackgroundIdFor`, and the IO pipeline all key by the
**parent** — annotations and saved state behave **exactly like the un-split slide**. Only the
*rendering* changes; the *identity* does not.

Because the cuts come from the **same** slide, every cut is placed at **`width = region.w`** (its
fraction of the parent) so they all render at the **identical pixel scale** — a pixel in one cut
is the same on-screen size as in another (NOT OSD's default fit-each-to-the-viewport). Position
comes from each region's **`transform`** (`dx`/`dy` viewport offset, `rotation` degrees, `flip`):
the **identity transform stacks all cuts at the common origin**. A future image-registration step
just writes each region's `transform` to align the tissue pieces; the open pipeline already
consumes it. Per-region opacity (the identity-shader opacity control) lets you compare overlapping
cuts.

**A data entry may bring its own scale.** `DataSpecification.pixelScale` says how many pixels of the
stack's background one pixel of that entry covers — the knob that lets a coarser overlay (a
prediction map on a 512-px grid, say) sit on its slide instead of being normalized to the slide's
width. It **multiplies** the region width rather than replacing it: a cropped stack scales its
overlay by the crop too, or the overlay would ignore the crop entirely. The region says how much of
the slide this stack shows; `pixelScale` says how big the overlay's pixels are; they are
independent questions. Unlike `width`, which is stack-wide by construction, `pixelScale` is
**per data entry** — that is the whole point, since a stack-wide value could not express "the
overlay is coarser than the background". See `src/classes/app/overlay-pixel-scale.ts`.

**A source may bring its own placement.** `TileSource.getIntrinsicPlacement()` reports placement the
*file* asks for rather than the session — DICOM `ImageOrientationSlide` is the canonical case for
the rotation, and a derived object whose raster covers only part of the matrix it declares is the
case for the rect. Neither overrides the other, because they answer different questions: the session
says which region of the viewport this image's **frame** occupies, the file says where the image sits
**inside** that frame.

```
x       = transform.dx + region.w * intrinsic.x
y       = transform.dy + region.w * intrinsic.y
width   = region.w     * intrinsic.width
degrees = transform.rotation + intrinsic.degrees
```

Omitted intrinsic fields default to `(0, 0, 1, 0)` — the whole frame, unrotated — so a source that
reports only a rotation composes exactly as it always did. A source returning both a rotation and a
sub-region must rotate that rect's centre about the frame's centre itself: OSD rotates each tiled
image about *its own* bounds centre, so two images sharing an angle but not a bounding rect drift
apart by `(R - I)·dc`. A source must still never ask for a flip, since OSD honours a flip when
drawing but not when converting coordinates, which would leave annotations unmirrored on mirrored
pixels (`src/tile-source.ts`).

**Telling background from visualization layers.** Each region's stack is shader-id namespaced by the
region (`v<viewer>_r<region>_<id>`) and the stacks are appended one after another, so the renderer
order alternates background and visualization layers. Neither a config background id nor a single
split position (`UTILITIES.getBackgroundShaderSplitIndex`) separates them. The open pipeline records
the background renderer ids as it assembles them (`viewer.__backgroundShaderIds`); use
`UTILITIES.getBackgroundShaderIds(viewer)`, which falls back to the positional split for a renderer
the pipeline did not configure. Load keys carry the region crop (`#crop:` suffix), so the faulty-source
registry and item reuse on rebuild treat each region's items separately.

**What the scripting API reports.** `application.getGlobalInfo()` describes the split per viewer
(`virtualization: {mode, regionCount, regions}`), so an assistant knows the pane shows cuts of one slide.
`visualization.describeData()` reads the pipeline's data→world map (`viewer.__dataToWorldIndex`):
an overlay drawn once per region lists every world item in `worldIndices`, and the synthetic
per-region `config.data` entries are reported as `role: "region"` rows (`regionOf` = the parent's
data reference) instead of unrelated backgrounds. `viewer.captureRegion` takes parent-global pixels
but resolves them through the FIRST region's cut, since in an overlaid pane one parent pixel may
appear in several regions or in none. `viewer.getViewportScreenshot()` shows the composed pane.

### `sidebyside`
Each region opens as a **separate viewer**, but all of them resolve identity to the **parent**
(above), so IO keys by `parent::parent` and binds to the parent's sinks — exactly like the un-split
slide. **Annotations** are persisted in **parent-global** coordinates and demuxed per region
(`modules/annotations/annotations.js`):
- **Export** aggregates every region viewer's fabric, lifting each object local→global
  (`source.toParentImageCoordinates`), into ONE native payload (shape-identical to a normal native
  export — reopening the parent in `none` loads it straight through).
- **Import** demuxes that payload: each region viewer gets only the objects whose global centre falls
  in its crop (`source.containsParentImagePoint`, **frame attribution**), translated back to
  region-local. A seam-straddling object lands by its centre, not duplicated.

The slide-switcher shows children in `sidebyside`, the parent otherwise — never both.
`setVirtualizationMode(_, "sidebyside")` still surfaces a one-time informational warning.

> **Known limitations.** Annotation **layers** and non-`native` formats (e.g. DICOM SR) are not
> split across regions — the native object list is the supported virtual wire format. The per-item
> CRUD/live-sync path (`defineResource("annotation")`) is **not** yet coordinate-translated;
> live-collaboration writes would carry region-local coords. Both are follow-ups.

### Region frames — placing anything on a split slide

`viewer.regionFrames` (`src/classes/app/viewer-region-frames.ts`) is the one coordinate contract
for elements that put content on the slide (annotations, measurements, overlays, tool gestures):

- **Store in parent-global pixels.** Export then needs no translation and a file opens in any mode.
- **Draw and interact through a frame.** `list()` gives the frames (one unbounded frame, index
  `-1`, when the slide is not split); `matrix(frame)` maps global pixels to viewer CSS pixels,
  with the crop origin, the region transform, viewport rotation and both flips OSD applies only
  when drawing (the tiled image's, image-locally; the viewport's, across the canvas width);
  `frameAt(screenPt)` is the topmost region under a pointer, with the global point. Screen points
  are raw canvas CSS pixels — a DOM offset or a `canvas-press` position. OSD hands `canvas-click`
  an already-mirrored position under a viewport flip; un-mirror it first (`UPSTREAM.md`).
- **Attribute with `attribute(box)`** — the one rule: the region containing the box centre
  (`-1` when none). `partition(items, boxOf)` groups by it, which is what a `sidebyside` region
  viewer takes of the parent's shared payload.
- `toGlobal` / `toLocal` / `globalSize()` / `parentId()`; `region-frames-changed` fires on the
  viewer when the set of frames changes.
- **Keep interaction upright on screen.** A frame's matrix may rotate or mirror; a tool that drags
  an axis-aligned box builds it in screen space and maps the corners back (a rotated rectangle in
  the image), never on the image axes.

The canvas context menu reports `pixelPosition` in global pixels through it (plus `frame`), and
the scripting viewer API's image conversions are flip-aware through the same rules.

> **`annotations-gl`** (the WebGL engine) needs none of the translation above: its store is
> always in parent-global pixels and a region is only a *view* through a region frame
> (`modules/annotations-gl/src/region-views.ts` adapts `viewer.regionFrames`). In `sidebyside` it merges/demuxes the one
> parent bundle by centre (`split-io.ts`); in `overlaid` it attributes each annotation to the
> region containing its centre and draws one pass per region — no workspace selection is needed,
> a gesture works in the region it starts in. Its per-item CRUD therefore carries global
> coordinates, and every format (not just native) round-trips. See its README → *Split slides*.

### `overlaid` — annotations via WORKSPACES
Overlaid stacks N regions on **one** fabric canvas, so "which region does this annotation belong to"
is otherwise ambiguous. A **workspace** (`modules/annotations/workspace.js`) resolves it: a spatial
container with one *active* selection. The annotation module **auto-creates one LOCKED workspace per
region** (`FabricWrapper.rebuildOverlaidWorkspaces`, bound to that region's `CroppedTileSource` via
`regionRef`); the user must **select** one (no create/escape) — the selector appears in the
annotations panel. New annotations are constrained to the active workspace (a draw starting outside
is rejected with a `W_OUTSIDE_WORKSPACE` warning; drags are clamped to its area) and tagged at
runtime with `_workspaceID`. Only the active workspace's annotations are shown.

Workspaces are **never persisted** (`_workspaceID` is absent from
`AnnotationObjectFactory.copiedProperties`). On **export**, each annotation is translated
fabric→parent-global through its workspace's region (`Workspace.fabricToParentGlobal`) into ONE
native global payload — identical in shape to side-by-side, so reopening in `none` loads it straight.
On **import**, workspaces are rebuilt and each annotation is assigned to a region by **greedy
bounding-box overlap** (`_bestOverlapWorkspace` vs `source.getRegionPx()`), translated
parent-global→fabric, placed and re-tagged. The fabric↔parent-global round-trip routes through the
shared viewport using the overlay's referenced tiled image (`Workspace.fabricToParentGlobal` /
`parentGlobalToFabric`), so it holds under registration `transform`s too.

Workspaces are a generic primitive; this phase wires the virtual/overlaid (auto, locked) case fully.
User-created/escapable workspaces for ordinary slides are a follow-up.

---

## Session authoring

`setVirtualizationMode` is the runtime entry point. To open *already split* from a session,
author `params.activeBackgroundIndex` against the **post-expansion** indices (children are
appended after the authored backgrounds, in region order). With a single authored splittable
background `slide` at index 0, its children land at indices 1 (`r0`) and 2 (`r1`):

- `"activeBackgroundIndex": [0]` → `none` (parent whole).
- `"activeBackgroundIndex": [1, 2]` → `sidebyside` (two viewers, one per region).
- For `overlaid`, select the parent (`[0]`) and set `background[0].virtualizationMode = "overlaid"`.

`background[i].virtualizationMode` is consumed by the runtime toggle and (for `overlaid`) by the
open pipeline; on a fresh load `activeBackgroundIndex` is the source of truth for which viewers open.
