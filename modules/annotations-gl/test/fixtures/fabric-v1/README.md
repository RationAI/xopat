# fabric-v1 fixtures (frozen)

What the **fabric** annotation engine wrote, captured from the real engine in a
browser (fabric.js 5.2.1) at commit `33a96388` (2026-11-28), the last commit
shipping fabric as the default engine.

**Never regenerate these.** They stand for data users already stored (bundles on
MLflow / GitHub / DICOM SR / EMPAIA, per-item CRUD records, exported files). A
fixture that follows the code proves nothing about data written before the code
changed. If the WebGL engine cannot read one of them, fix the engine.

Generator: `modules/annotations/test/integration/fabric-v1-fixtures.test.mjs`
(after the engine rename: `modules/annotations-fabric/...`), skipped unless
`XOPAT_GEN_FABRIC_FIXTURES=1`.

| File | What |
|---|---|
| `native-bundle.json` | native bundle: all 10 creatable factories; private, locked, readOnly, comment, meta, label, author, custom props `presenterSids` / `empaiaId`, one annotation in a layer and nine in none, two used presets (one with extra meta) |
| `annotations.xo.geo.json` | the same as GeoJSON |
| `annotations.asap.xml` | the same as ASAP XML |
| `annotations.qu.geo.json` / `annotations-no-offset.qu.geo.json` | QuPath with `imageCoordinatesOffset {x:5,y:7}` and `addOffset` on / off |
| `crud-items.json` | per-item `crud:annotation` wire records (`serializeAnnotation` + `incrementId`) |
| `crud-presets.json` | `crud:preset` records |
| `legacy-ruler.json` | a pre-3.0 `ruler` group and fabric's migration of it to a `line` (`x1..y2` are the canonical endpoints) |
| `geometry-oracle.json` | per shape: fabric `toPointArray` and the bounding rect |

Note on `geometry-oracle.json`: fabric's `toPointArray` and `getBoundingRect`
include half the stroke width (here ≈ 4.51 px), so they do not equal the stored
coordinates. Compare decoded geometry with the stored fields (`left/top/width/height`,
`points`, `x1..y2`), and the oracle only within that stroke margin.
