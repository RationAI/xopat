# Z-Stack (Focal-Plane) Navigation

A z-stack is **one logical slide parameterized by a focal-plane index** — not a
time-series shader (which swaps between N distinct data entries at the
shader-slot level). The plane lives on the tile source; the core drives plane
switches with an in-place tile swap, so scrubbing depth never blanks the view.

Runtime pieces:

- `src/classes/app/viewer-depth-controller.ts` — per-viewer `ViewerDepthController`,
  installed as `viewer.__depthController` (its file header is the detailed design doc).
- `src/classes/app/z-plane-prefetcher.ts` — idle-time prefetch of neighboring planes.
- `src/tile-source.ts` — the typed contract surface (`zStack` / `setZDepth`).

## Tile-source contract (opt-in)

The contract is duck-typed; any `OpenSeadragon.TileSource` opts in by providing:

| Member | Requirement |
|---|---|
| `zStack` | `{ count, index, spacingUm?, labels? }`. `count > 1` is the opt-in signal; absent or `count: 1` keeps the slide single-plane. |
| `setZDepth(index)` | Mutate **identity state only** (active plane, `zStack.index`), **synchronously**. No fetching, no cache work — the controller performs the repaint, and it also flips the plane briefly to ask `getTileUrl` about planes you are not showing. |
| `getTileUrl` | Must bake the active plane into the URL (e.g. append `&z=<n>`, or address a different DICOM instance). Emit nothing when `count <= 1` so plain-slide URLs stay byte-stable. Distinct planes must yield distinct URLs. |
| `getTileHashKey` | Must stay **z-independent** — one tile identity across planes — and must **contain the source identity** (`fileId` or `tileSourceId`), which is how the plane-change zombie purge finds this source's records. The OSD default returns the tile URL and is therefore *plane-dependent*: overriding it is mandatory (a `debugMode` warning fires if you don't). The controller layers plane pixels on top via extra `z://<plane>/<key>` cache records. |
| `downloadTileStart` | Nothing z-specific — but it is also the **plane loader**: the controller and the prefetcher fetch other planes by running your own downloader through a stock `OpenSeadragon.ImageJob` with `src` set to the plane URL. Honour `context.src` (OSD already requires this) and the plane data arrives in your native type. |

That is the whole contract. There are no z-only tile-source methods: an arbitrary
plane's URL is obtained by flipping `setZDepth` around a `getTileUrl` call, and
"does the tile's original record already hold plane p?" is answered by comparing
that URL with `tile.getUrl()` — no plane number is ever parsed out of a URL.

**Non-blob sources.** Any data type works. The plane record stores whatever your
`downloadTileStart` finished with (`rasterBlob`, `rawTiff`, `imageBitmap`,
`gpuTextureSet`, …); the controller decides how to handle it by asking OSD's
converter, not the source — a type with a registered self-copy edge
(`converter.copyings`) is copied out of the cache, a type without a registered
destructor (`converter.destructors`) is shared by reference, and a type with
neither is refetched instead of cached. `_isVector` / `multifetch` sources are no
longer excluded: they participate as soon as their `getTileUrl` returns a
per-plane string.

**Static `configure()` gotcha:** OSD calls `configure()` with `this` bound to a
generic autodetect `TileSource`, not your subclass — any helper that builds the
`zStack` descriptor inside `configure()` must be `static` and merged into the
returned config object.

**Reference implementation:** `modules/rationai-wsi-tile-source/tile-source.js`
(`RationaiStandaloneV3TileSource`): `static _buildZStack(...)` builds the
descriptor from server extent, `setZDepth` clamps + stores `_activeZ`,
`_zQuery()` appends `&z=<n>` in `getUrl`, and `getTileHashKey` keys by
`x_y/level/fileId` only. The smallest complete implementation is the core
`ZStackDziTileSource` below (~80 lines).

## Static multi-plane DeepZoom (xOpat extension)

**Not a standard.** Deep Zoom has no focal-plane axis and no common convention
adds one. For real acquisitions prefer a format that standardises z — DICOM WSI
(the `dicom` plugin) or OME-TIFF / OME-Zarr. This format exists so a z-stack can
be served as plain files from any static server, with no image server; the
synthetic fixture (`test/harness/slides/make-synthetic-zstack.mjs`,
`npm run up -- data/synthetic-zstack`) uses it.

`OpenSeadragon.ZStackDziTileSource`
(`src/classes/tile-sources/zstack-dzi-tile-source.ts`, always loaded by core)
claims a JSON descriptor that wraps an ordinary DZI `Image` object in a `ZStack`
envelope — the envelope is what keeps the stock `DziTileSource`, which claims
any `Image` root, from opening it as a single plane:

```json
{"ZStack": {
  "planes": 5,
  "spacingUm": 1.5,
  "labels": ["-3 µm", "-1.5 µm", "0", "+1.5 µm", "+3 µm"],
  "Image": {"xmlns": "http://schemas.microsoft.com/deepzoom/2008",
            "Format": "png", "Overlap": "0", "TileSize": "256",
            "Size": {"Width": "4096", "Height": "4096"}}
}}
```

`spacingUm` and `labels` are optional (`labels` is dropped unless it is a string
array naming every plane). Tiles live next to the descriptor, one DeepZoom
pyramid per plane:

    slide.json
    slide_files/p<plane>/<level>/<col>_<row>.<Format>

All planes must share the geometry declared in `Image`. One way to produce it:

```bash
for z in 0 1 2 3 4; do
  vips dzsave plane-$z.tif tmp-$z --suffix .png --overlap 0 --tile-size 256
  mkdir -p slide_files && mv tmp-${z}_files slide_files/p$z
done
# then write slide.json from tmp-0.dzi's <Image> attributes, as above
```

## What the core does

`ViewerDepthController` public API: `hasZStack()`, `getRange()`,
`setDepth(index, {force?})`, `step(delta)`.

Depth scrubs **bypass the open pipeline entirely**. `setDepth`:

1. calls `setZDepth(...)` on every z-capable world item, each with **its own**
   index for that depth (see *Heterogeneous stacks* below),
2. swaps loaded tiles **in place** through OSD's invalidation pipeline
   (scoped `tile-invalidated` handler + `requestInvalidate`) — old pixels stay
   on screen until new-plane data resolves, so there is no white flash;
   viewport tiles first, then the off-viewport set,
3. raises `z-depth-changed` (see [`EVENTS.md`](EVENTS.md)).

Every plane fetched or prefetched is parked as a `z://<plane>/<originalCacheKey>`
cache record (in the source's own data type), budget-managed by a
controller-owned LRU — revisiting a plane is served from memory.
`ZPlanePrefetcher` prefetches `z±radius` planes for drawn tiles during idle time,
through the same `downloadTileStart` path, bounded by the shared background
request lane.

## Heterogeneous stacks (background + visualization layers)

A visualization data layer is an ordinary TiledImage in `viewer.world` and
resolves through the same tile-source classes as a background, so **a viz layer
that declares `zStack` scrubs together with its background automatically** — it
needs no registration and no per-layer wiring.

Their stacks rarely match, though, so the core does not push one integer
everywhere. Every public index (`getRange`, `setDepth`, `step`,
`z-depth-changed`, `overlay.zStack`) is on the **reference axis** — the
scalebar's referenced image, else the first z-capable item — and each other
source receives `mapPlaneIndex(reference, its own stack, index)`:

1. **Physical** — both declare `spacingUm`: same depth in micrometers. Equal
   spacings degenerate to identity, and an overlay covering only part of the
   depth range correctly stops at its own end instead of being stretched over it.
2. **Exact** — equal plane counts: identity.
3. **Proportional** — otherwise: the normalized position is scaled.

Always clamped to the target's range. So a 40-plane background at 1 µm, an
overlay sampled every 4 µm and a 3-plane mask land on planes 20 / 5 / 1 from a
single scrub to 20.

**Cross-viewport propagation is opt-in and never automatic.** Scrubbing one
viewport moves only that viewport unless the viewports are linked through the
sync routine (the per-viewer SYNC button / `core.sync.*`), which carries the
plane alongside pan/zoom/rotation/flip and translates it through the same
mapping — the two viewers show different slides, so their axes differ. Live
collaboration mirrors the plane per viewer through the `core:viewport` session
provider.

## Configuration

All read via `APPLICATION_CONTEXT.getOption(...)`, defaults + inline docs in
`src/config.json`:

- `zPlaneCacheEnabled` (`true`) — keep visited/prefetched planes as z-records.
- `zPlaneCacheMaxItems` (`400`) — LRU budget for those records (they also count
  toward OSD's `maxImageCacheCount`).
- `zPrefetchRadius` (`1`) — idle prefetch distance; `0` disables prefetch.
- `zPrefetchConcurrency` (`4`) — **deprecated / no-op.** Prefetch concurrency is now
  bounded globally by `APPLICATION_CONTEXT.requestScheduler` (background lane, per tile
  origin — shared across all viewers), not per-viewer here. Tune
  `requestSchedulerBgIdle` / `requestSchedulerBgBusy` instead.
- `zRepaintOffViewport` (`"cached-only"`) — off-viewport tiles on a plane
  change: `"cached-only"` swaps only already-cached planes and unloads the rest
  (reloaded on pan), `"fetch"` refetches all of them (full fidelity, heavy).

## UI, input, scripting, persistence

- **Depth ruler** (`ui/classes/components/depthRuler.mjs`, one per viewer,
  created in `ViewerManager.add`): a tick ruler along the bottom edge of the
  viewport, shown while `__depthController.getRange()` is non-null. Drag or
  click the track, scroll over it, use its arrow buttons, or focus it and use
  the arrow / Home / End keys. The readout is the 1-based plane position plus
  `labels[index]`, or `index * spacingUm` when the source gives a spacing.
  The ruler reserves its strip instead of overlapping other chrome: its owner
  lifts the scalebar dock (`scalebar.setBottomInset(px)`) and the side menu
  (`--xo-viewer-bottom-inset` on the viewer cell). Per-viewer chrome that sits
  on the bottom edge should honour the same inset.
- **Input**: modifier + mouse wheel over the canvas — binding
  `core.viewport.zDepthWheel`, defaults Primary (Ctrl / ⌘, the same modifier
  that drag-rotates) and Alt. A trackpad pinch carries a synthetic `ctrlKey`
  and still zooms. Keyboard shortcuts `core.viewport.zDepthNext` / `zDepthPrev`
  (defaults `]` / `[`). All remappable via the Keymap panel.
- **Scripting API** (`src/classes/scripting/viewer-api.ts`):
  `viewer.getZStack()`, `viewer.setZDepth(index)`, `viewer.stepZDepth(delta)`.
- **Persistence**: the active plane round-trips through the canonical scene
  (session/URL) as `overlay.zStack` (`src/classes/app/canonical-scene.ts`),
  written only when the index is non-zero.

## Interplay

- Compatible with the synthetic preview level (`src/classes/preview-level.ts`) —
  the in-place swap preserves the level count.
- Virtual regions keep their parent's planes: `CroppedTileSource`
  (`src/classes/virtual-region-protocol.ts`) delegates `zStack` / `setZDepth`,
  stamps the plane into its border-tile token (so distinct planes stay distinct
  identities), and resolves the parent's URLs *at that tile's plane* rather than
  at the live one — compositing and prefetch are asynchronous. Interior
  pass-through tiles need nothing: they already carry the parent's real URL.

## Annotations

**`annotations-gl` scopes annotations to planes.** A record carries `zRange: [first, last]`
(plane indices on the controller's reference axis); absent = every plane, so data written
before needs no migration. A drawn annotation is pinned to the plane in view; off-plane ones
are hidden (or ghosted with `zOffPlane: "ghost"`) and not pickable. The layer listens to
`z-depth-changed` and switching planes is one shader uniform — no geometry is touched. See
`modules/annotations-gl/README.md` → *Focal planes*.

**Known limitation.** The fabric `annotations` engine still has no z coordinate (an annotation
renders on every plane), and the DICOM SR round-trip does not carry a plane yet.
