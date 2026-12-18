# Testing annotation measurements

What has to be true for a number on this panel to be trusted, how each claim is
checked, and how to look at a measurement when a check fails.

The module prints numbers that end up in reports. A wrong number looks exactly
like a right one, so the plan is built around **ground truth** (values derived
independently of the implementation), not around agreement between two parts of
the code. The same plan covers the WebGL port
(`plugins/annotations-gl/src/measure`), which answers the same `measurements`
scripting namespace.

## 1. What the module promises

| # | Claim | Where it can go wrong |
|---|-------|-----------------------|
| C1 | Area and length are exact for every shape, in slide units | factory formulas, transforms, calibration |
| C2 | Pixel statistics count exactly the pixels **inside the shape** that **hold slide data** | mask, coverage gate, alpha of the render |
| C3 | The sampled picture is what the source says (`rendered` = what is shown, `background-raw` = slide only), never the annotation itself | layer stack selection |
| C4 | A measurement is taken from complete data or refused with a reason | completeness, timeouts, stalled tiles |
| C5 | A shown number belongs to the current shape, settings and rendering | cache keys |
| C6 | The threshold reported is the one used, and "auto" is flagged | config plumbing |
| C7 | Distances are boundary to boundary; crossing or touching is 0; inside keeps the margin | geometry |
| C8 | Ratios are quotients of areas; no area is "unavailable", never 0 % | geometry |
| C9 | Tissue ratio is against the current mask; a mask cut by the view is marked | tissue cache, view clipping |
| C10 | Every refusal reaches the user with its reason, in every surface | UI state, batch summary, locales |
| C11 | Scripting returns this call's result and leaves the user's settings alone | scripting adapter |
| C12 | Exports cannot execute in a spreadsheet | CSV |

## 2. Layers

Run everything for the module with:

```bash
npm test -- annotation-measurements          # all projects
npm test -- --project=unit annotation-measurements annotations-gl/test/unit/measurements
npm test -- --project=synthetic annotation-measurements
```

The browser lane needs a fresh client bundle: keep `npm run dev` running, the
harness refuses to run against a stale `src/dist`.

### 2.1 Unit — pure maths against hand-computed values (`test/unit`)

No browser, no GPU. Each file states the truth it asserts against.

| File | Claims | What it pins |
|------|--------|--------------|
| `geometry-truth.test.mjs` | C1, C7, C8 | real annotation factories: rect, ellipse, polygon either winding, holes, polyline length; crossing squares at distance 0; touching at 0; inside/contains relation with the margin kept; open path without closing edge; segment intersection cases; ratio reasons |
| `statistics-truth.test.mjs` | C2, C6 | mean, median, % positive at the boundary, histogram bin totals, Otsu between two modes and refusing a flat distribution |
| `tissue-filter.test.mjs`, `tissue-ratio-cache.test.mjs` | C9 | containment counts as reach, ranking, invalidation on subject change |
| `raster-source.test.mjs` | C3, C4 | the request sent to core: `transparent: true`, a named stack only, the viewer it is bound to, output size and cap; incomplete and stalled renders refused once; each refusal reason; split-slide region targeting and rotated regions |
| `engine-sampling.test.mjs` | C2, C5, C6, C10, C11 | the real engine on hand-built rasters: half/half region, alpha 0 excluded from every statistic, zero coverage refused, pixels outside the mask ignored, one render per measurement, downscale policy, cache state per settings/shape/rendering, slot replaced not merged, refusal returns no stale stats, one-off config not remembered, channel validation, batch skip counts, tissue-mask edit invalidation, rotated viewport bounds, inspector stages |
| `measurements-format.test.mjs` | C10, C12 | row grouping and help, coverage row, clipped tissue mark, stale summary, batch summary, CSV formula defusing, **every engine reason has its own text in `en` and `cs`** |
| `ui-classes.test.mjs` | — | every CSS class used exists in the purged stylesheet |

Rule for new unit cases: the expected value is written from the definition
(`πab`, "8 of 16 cells are light"), never copied from a run.

### 2.2 Integration — the GPU half, on a slide known in closed form (`test/integration`)

`pathologist-workflow.test.mjs` runs in the `synthetic` project against the
generated checkerboard slide (`test/harness/slides/make-synthetic.mjs`): 32 px
cells, `R = base ± tint` with `base` 200 / 120, tint constant per tile. Measure
**R** (or G); `V` is flat at the native level because blue is 230 everywhere.

| Case | Claims | Expected, and why |
|------|--------|-------------------|
| drawn region area | C1 | 128 × 128 = 16384 px² |
| region in region | C8 | ratio of the two drawn areas |
| margin distance | C7 | the drawn gap |
| intensity and objects | C2, C6 | mean (190 + 110) / 2, 50 % positive, Otsu strictly between the classes, density NaN on an uncalibrated slide |
| resized / rotated region | C1, C2 | area follows the transform, the mask moves with it |
| reported channel | C6 | R mean 150, G mean 170 |
| **region over the slide edge** | C2 | coverage ≈ 0.5, mean 161 (tile (0,1), tint 1) — an opaque backdrop would give ≈ 208 |
| **region off the slide** | C4 | `no-coverage`, no stats, the render kept for inspection |
| **cache state** | C5 | current / stale on threshold / none on other channel / stale after resize |
| **slide-only source** | C3 | equals the rendered source when nothing but the slide is shown |
| **own fill** | C3 | a solid red fill on the measured annotation does not move its R mean |

Still to add here (need fixtures the synthetic project does not have yet):

1. **Visualization layer on top** — a session with a heatmap overlay: `rendered`
   differs from `background-raw` by a known colour, and changing a shader
   parameter turns the cached result `stale` (C3, C5).
2. **Overlaid split slide** (`src/VIRTUAL_VIEWPORTS_SPLIT.md`) — `background-raw`
   still finds the slide, and a box in global space is read from the region that
   holds it (C3).
3. **Calibrated slide** — a synthetic slide with `micronsPerPixel`: µm² area,
   density per mm², `targetMpp` honoured and eased for small regions (C1).
4. **Rotated and flipped viewport** — "visible" scope picks what is on screen;
   the measurement itself is unchanged by the view (C2).
5. **Incomplete data** — throttle or abort tile requests through the harness
   proxy: `not-fully-loaded` / `render-stalled`, never a number (C4).
6. **WebGL engine** — the same file run with the `annotations/gl` fragment
   (`OSDAnnotations.isLegacyShim`), expecting identical numbers (parity).

### 2.3 End to end — the surfaces (`test/e2e`, to write)

Driven through the UI, asserting on what the user reads:

1. Popover: select an annotation → geometry rows at once; *Measure* → pixel rows;
   change threshold → rows dim and the summary reads "measured with other
   settings" until re-measured (C5).
2. Refusal: measure an off-slide annotation → the reason stays in the panel until
   the next action; it is not only a toast (C10).
3. Batch: scope *all* with one off-slide and one tiny annotation → summary line
   "n measured, skipped: …" with one entry per reason; *Cancel* stops within one
   annotation and says so (C10).
4. Compare: pick two sets, ratio and distance; crossing shapes read "boundaries
   cross"; a ruler as numerator reads "no area", not 0 % (C7, C8).
5. Tissue ratio with the pathology module stubbed: islands replace the previous
   mask; zoomed in so the tissue leaves the view → the row carries the clipped
   mark (C9).
6. CSV: copy and download; a class named `=1+1` arrives as text (C12).
7. Inspector: open from the panel, switch stages, *Show on slide* aligns with the
   annotation at several zooms and under viewport rotation (§3).
8. Scripting: `measurements.measure(id, {channel: "R", threshold: 10})` returns
   numbers for that call; the panel's settings are unchanged afterwards; a
   refused call has `skipped` set and no numbers (C11).

### 2.4 Performance and robustness (`@slow`)

- 500 annotations, scope *all*: one off-screen render per annotation (assert on
  the `module.annotation-measurements` log channel: `renderMs`, `totalMs`), the
  page keeps repainting, memory returns after the run (one debug frame kept at
  most).
- A 20 000 × 20 000 px annotation: capped at the pixel limit, downscale reported.
- Viewer closed or slide swapped mid-run: the run ends, nothing is written onto
  annotations of the new slide.
- Two viewports: measuring in viewport B while A is focused reads B's slide.

### 2.5 Static gates

`npm run i18n-audit`, `npm run net-audit`, `npm run storage-audit` — all three
must pass; the module has no networking and no storage of its own.

## 3. Visual debugging

When a number looks wrong, look at what was measured.

**Inspector** — the magnifier button next to a measured annotation (popover and
panel), or `AnnotationMeasurements.debug.open()`. It shows the last measurement
taken with it open or from a surface:

| Stage | Shows | Use it to answer |
|-------|-------|------------------|
| Rendered | the raw off-screen render, alpha included | did the right picture come back? is part of it empty? |
| Counted | the render where it was counted, transparent elsewhere | is the mask where the shape is? was the slide edge excluded? |
| Intensity | the chosen channel as grey | is this the channel I meant? |
| Positive | at/above threshold in magenta | is the threshold sensible? |
| Objects | one colour per connected blob | why this count? merged or split blobs? |

Below it: the histogram with the threshold marked, and the facts (grid size,
downscale, pixels in shape / counted, coverage, threshold and whether automatic,
render and total time, reason when refused). *Show on slide* lays the current
stage over the slide at the sampled box, so misalignment between mask and image
is visible directly. *Copy details* puts the facts on the clipboard for a bug
report. A refused measurement keeps its render, which is the point when the
refusal is `no-coverage`.

**Console** — the same data, for tests and bug reports:

```js
AnnotationMeasurements.debug.last()                 // facts of the last kept measurement
AnnotationMeasurements.debug.frame()                // raw buffers: rgba, mask, intensities, binary, labels
AnnotationMeasurements.debug.stage("positive", 256) // ImageData of one stage
AnnotationMeasurements.debug.open()
```

A frame is kept only for measurements asked with `keepDebug` (the popover, the
panel's single-subject measure, the inspector); batch runs keep none.

**Log channel** — `module.annotation-measurements` at `debug` prints one record
per measurement (`reason`, source, channel, grid size, `renderMs`, `totalMs`).
Enable it per deployment in `env.client.logging`.

## 4. Manual checklist before a release

On a real brightfield slide and a fluorescence slide with a visualization:

- [ ] Rectangle of known size (use the scalebar): area and perimeter match.
- [ ] Same region, `rendered` vs `slide only`, visualization on: numbers differ; off: equal.
- [ ] Annotation half off the tissue scan: coverage row appears and is plausible; inspector *Counted* stage ends at the slide edge.
- [ ] Zoomed far out, then measure a small annotation at once: either a number that does not change on repeat, or "not fully loaded" — never a different number the second time.
- [ ] Change threshold, channel, visualization opacity: old numbers are marked as measured with other settings.
- [ ] Two overlapping annotations: distance 0, "boundaries cross".
- [ ] Rotate the viewport 30°: *visible* scope lists what is on screen; inspector overlay still sits on the annotation.
- [ ] Split slide (side by side and overlaid): measure in each region.
- [ ] WebGL engine (`annotations/gl`): repeat the first four items, same numbers.
- [ ] Czech locale: no raw `annotation-measurements.*` key anywhere, including refusals.
