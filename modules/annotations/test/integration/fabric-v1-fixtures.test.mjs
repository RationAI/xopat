/**
 * Generator of the frozen `fabric-v1` fixtures: what the fabric annotation engine
 * actually wrote, so the WebGL engine can be held to read it.
 *
 * Skipped unless `XOPAT_GEN_FABRIC_FIXTURES=1`. The fixtures are generated once,
 * from the last commit that shipped the fabric engine as the default, and are then
 * never regenerated — a fixture that follows the code proves nothing about data
 * stored before the code changed.
 *
 *   XOPAT_GEN_FABRIC_FIXTURES=1 npm test -- --project=synthetic --grep @fixture-gen
 *
 * Output: modules/annotations-gl/test/fixtures/fabric-v1/ (moves with the GL module).
 */
import fs from "node:fs";
import path from "node:path";
import { test, expect, ensureSyntheticSlide, fromRoot } from "@xopat/test-harness";

const OUT = process.env.XOPAT_FABRIC_FIXTURES_OUT || fromRoot("modules/annotations-gl/test/fixtures/fabric-v1");
const enabled = process.env.XOPAT_GEN_FABRIC_FIXTURES === "1";
const slide = enabled ? ensureSyntheticSlide() : null;

test.describe.configure({ timeout: 300_000 });

const session = () => ({
    data: [slide.dataId],
    background: [{ dataReference: 0, name: "Synthetic" }],
    plugins: { gui_annotations: {} },
    params: { bypassCookies: true, bypassCache: true, disablePluginsAutoload: true, debugMode: false },
});

/** Runs in the page: builds one annotation of every factory with every persisted trait. */
async function capture() {
    const module = window.OSDAnnotations.instance();
    const W = module.getFabric(window.VIEWER);
    module.registerPersistedProperties("presenterSids", "empaiaId");

    const polygon = module.getAnnotationObjectFactory("polygon");
    const tumor = module.presets.addPreset("tumor", "Tumor", "#c80000", polygon);
    module.presets.addCustomMeta(tumor.presetID, "Grade", "G2", "grade");
    const stroma = module.presets.addPreset("stroma", "Stroma", "#00a050", module.getAnnotationObjectFactory("rect"));
    module.presets.addPreset("unused", "Unused", "#000000", polygon);
    module.presets.selectPreset(tumor.presetID, true);

    const opts = (presetLeft = true) => module.presets.getAnnotationOptions(presetLeft);
    const make = (factoryId, params, presetId = "tumor") => {
        module.presets.selectPreset(presetId, true);
        const factory = module.getAnnotationObjectFactory(factoryId);
        return factory.create(params, opts());
    };

    const created = {
        rect: make("rect", { left: 100, top: 120, width: 300, height: 200 }, "stroma"),
        ellipse: make("ellipse", { left: 500, top: 100, rx: 80, ry: 40 }),
        text: make("text", { left: 900, top: 100, text: "Fixture note", fontSize: 32 }),
        point: make("point", { x: 1200, y: 150 }),
        polygon: make("polygon", [{ x: 100, y: 500 }, { x: 400, y: 450 }, { x: 450, y: 700 }, { x: 150, y: 750 }]),
        polyline: make("polyline", [{ x: 600, y: 500 }, { x: 700, y: 650 }, { x: 850, y: 520 }]),
        line: make("line", [1000, 500, 1300, 700]),
        multipolygon: make("multipolygon", [
            [{ x: 100, y: 900 }, { x: 500, y: 900 }, { x: 500, y: 1300 }, { x: 100, y: 1300 }],
            [{ x: 200, y: 1000 }, { x: 400, y: 1000 }, { x: 400, y: 1200 }, { x: 200, y: 1200 }],
        ]),
        angle: make("angle", [{ x: 700, y: 1000 }, { x: 800, y: 1200 }, { x: 1000, y: 1050 }]),
        arrow: make("arrow", [1200, 900, 1400, 1200]),
    };

    for (const obj of Object.values(created)) W.addAnnotation(obj);
    await new Promise(r => setTimeout(r, 300));

    // A second layer holding one annotation.
    const firstLayer = W.getActiveLayer()?.id;
    await W.createLayer("layer-b");
    const layerB = W.getActiveLayer()?.id;
    if (firstLayer) W.setActiveLayer(firstLayer);

    // Traits every stored annotation may carry.
    for (const obj of Object.values(created)) obj.author = { id: "u-1", name: "Fixture Author" };
    W.setAnnotationPrivate(created.ellipse, true);
    W.setAnnotationLocked(created.polygon, true);
    W.setAnnotationReadOnly(created.polyline, true);
    W.addComment(created.rect, {
        id: "c-1", author: { id: "u-1", name: "Fixture Author" }, content: "check the margin",
        createdAt: new Date(Date.UTC(2026, 0, 2)).toISOString(), removed: false,
    });
    created.polygon.meta = { note: { name: "Note", value: "fixture meta" } };
    created.polygon.presenterSids = ["step-1", "step-2"];
    created.rect.empaiaId = "empaia-annotation-17";
    created.rect.label = "R-1";
    if (layerB) W.setAnnotationLayer(created.arrow, layerB);
    await new Promise(r => setTimeout(r, 300));

    // A ruler written by an older xOpat: fabric migrates it to a line on import.
    const legacyRuler = {
        factoryID: "ruler", type: "group", presetID: "tumor", layerID: undefined,
        left: 1500, top: 300, width: 200, height: 120,
        objects: [
            { type: "line", x1: -100, y1: -60, x2: 100, y2: 60, left: -100, top: -60, width: 200, height: 120 },
            { type: "text", text: "233 px", left: 0, top: 0 },
        ],
        id: "legacy-ruler-1", author: { id: "u-0", name: "Old Author" }, created: 1600000000000,
    };

    const model = W.toModel();
    const encode = async (format, options) => {
        try { return await window.IO_PIPELINE.formats.encode("annotations", format, model, options ? { options } : undefined); }
        catch (e) { return { error: String(e?.message || e) }; }
    };

    const items = W.canvas.getObjects().filter(o => module.isAnnotation(o)).map(o => ({
        incrementId: o.incrementId, ...module.serializeAnnotation(o),
    }));

    const out = {
        native: await encode("native"),
        geojson: await encode("geo-json"),
        asap: await encode("asap-xml"),
        qupath: await encode("qupath", { addOffset: true, imageCoordinatesOffset: { x: 5, y: 7 } }),
        qupathNoOffset: await encode("qupath", { addOffset: false }),
        crudItems: items,
        crudPresets: module.presets.toObject().map(p => p),
        legacyRulerInput: legacyRuler,
    };

    // Fabric's own reading of the legacy ruler: the expected line. Loaded without
    // recording history — fabric's history-recorded import path drops it silently.
    const before = new Set(W.canvas.getObjects());
    try {
        await W.loadObjects({ objects: [structuredClone(legacyRuler)] }, false, true, false);
    } catch (e) { out.legacyRulerError = String(e?.message || e); }
    await new Promise(r => setTimeout(r, 1500));
    const migrated = W.canvas.getObjects().find(o => !before.has(o) && module.isAnnotation(o));
    out.legacyRulerExpected = migrated ? {
        factoryID: migrated.factoryID, id: migrated.id, x1: migrated.x1, y1: migrated.y1, x2: migrated.x2, y2: migrated.y2,
        endpoints: module.getAnnotationObjectFactory("line").toPointArray(migrated, (x, y) => ({ x, y })),
    } : null;

    // Geometry fabric reports for each factory — the decoding oracle.
    out.geometry = Object.fromEntries(Object.entries(created).map(([k, o]) => {
        const f = module.getAnnotationObjectFactory(o.factoryID);
        let pts = null;
        try { pts = f.toPointArray(o, (x, y) => ({ x, y })); } catch { /* not all factories */ }
        const b = o.getBoundingRect(true, true);
        return [k, { incrementId: o.incrementId, factoryID: o.factoryID, points: pts,
            bbox: { left: b.left, top: b.top, width: b.width, height: b.height } }];
    }));
    out.fabricVersion = window.fabric?.version;
    return out;
}

test("generate the fabric-v1 fixtures", { tag: ["@synthetic", "@fixture-gen"] }, async ({ xopat }) => {
    test.skip(!enabled, "set XOPAT_GEN_FABRIC_FIXTURES=1 to regenerate (never in CI)");
    await xopat.launch(session());
    await xopat.waitForViewer();
    await xopat.page.waitForFunction(() => !!window.OSDAnnotations?.instance?.()?.getFabric?.(window.VIEWER),
        null, { timeout: 120_000 });

    const out = await xopat.page.evaluate(capture);
    fs.mkdirSync(OUT, { recursive: true });
    const write = (name, data) => fs.writeFileSync(path.join(OUT, name),
        typeof data === "string" ? data : JSON.stringify(data, null, 2));
    write("native-bundle.json", out.native);
    write("annotations.xo.geo.json", out.geojson);
    write("annotations.asap.xml", out.asap);
    write("annotations.qu.geo.json", out.qupath);
    write("annotations-no-offset.qu.geo.json", out.qupathNoOffset);
    write("crud-items.json", out.crudItems);
    write("crud-presets.json", out.crudPresets);
    write("legacy-ruler.json", { input: out.legacyRulerInput, expected: out.legacyRulerExpected, error: out.legacyRulerError });
    write("geometry-oracle.json", { fabricVersion: out.fabricVersion, shapes: out.geometry });

    expect(Object.keys(out.geometry)).toHaveLength(10);
    expect(typeof out.native).toBe("string");
});
