import type {GLLayer, Host} from "../env";
import type {MeasurementEngine, SamplingConfig} from "./engine";
import {deriveTissueRatio} from "./tissue";

/**
 * The `measurements` scripting namespace: the same calls the classic
 * measurement module offers, answered from the WebGL annotation layer. It
 * returns numbers only — no slide names, paths or identities.
 *
 * Registered once per page; the namespace is the engine's, so a script written
 * for one annotation backend runs on the other.
 */
export function registerMeasurementScripting(host: Host, engine: MeasurementEngine) {
    const g = globalThis as any;
    const SM = g.ScriptingManager;
    if (!SM?.registerExternalApi || !SM.XOpatScriptingApi) return;
    const Base = SM.XOpatScriptingApi as new (...args: any[]) => any;
    const gl = host.gl;

    type Ref = number | string;
    // Every field is given, and nothing is remembered: a script's one-off
    // settings must not become what the panel measures with next.
    const sampling = (options: any): Partial<SamplingConfig> & {persistConfig: false} => ({
        source: options?.source === "background-raw" ? "background-raw" : "rendered",
        channel: ["V", "L", "R", "G", "B"].includes(options?.channel) ? options.channel : "V",
        threshold: Number.isFinite(options?.threshold) ? Number(options.threshold) : "auto",
        targetMpp: Number.isFinite(options?.targetMpp) && options.targetMpp > 0 ? Number(options.targetMpp) : 1,
        persistConfig: false,
    });

    class MeasurementsApi extends Base {
        static ScriptApiMetadata = {
            dtypesSource: {kind: "url", value: `${g.APPLICATION_CONTEXT?.url ?? ""}plugins/annotations-gl/scripting/measurements.d.ts`},
            assistant: {
                intentPatterns: [/measur|distance|\barea\b|perimeter|diameter|calibrat|µm|micron|micrometer|scale ?bar|\bmm\b/i],
            },
        };

        constructor(namespace: string) {
            super(namespace, "Annotation Measurements",
                "Quantify annotated regions on the viewer bound to this script context: physical-unit area, intensity statistics, "
                + "connected-component density, area ratios and what a region is composed of.");
        }

        /** The classic measurement module owns the namespace where it is loaded. */
        isAvailable(): boolean {
            return g.OSDAnnotations?.engine !== "fabric";
        }

        _layer(): GLLayer {
            const layer = gl.layerFor((this as any).activeViewer);
            if (!layer) throw new Error("Annotations are not available for the bound viewer.");
            return layer;
        }

        /** Runtime id of a reference: a number is the id, a string the stored id (or a numeric id). */
        _require(layer: GLLayer, ref: Ref): number {
            let id: number | undefined;
            if (typeof ref === "number" && Number.isFinite(ref)) id = layer.rowOf(ref) ? ref : layer.idOfUid(ref);
            else if (typeof ref === "string" && ref) {
                id = layer.idOfUid(ref);
                const n = Number(ref);
                if (id === undefined && Number.isInteger(n) && layer.rowOf(n)) id = n;
            }
            if (id === undefined) throw new Error(`No annotation matches "${String(ref).slice(0, 64)}".`);
            return id;
        }

        async measure(annotationRef: Ref, options: any = {}) {
            const layer = this._layer();
            const id = this._require(layer, annotationRef);
            const cfg = sampling(options);
            const res = await engine.computeFor(layer, id, {...cfg, includeComponents: true});
            const geo = engine.geometric(layer, id);
            // This call's numbers, never an earlier run's: null when it was refused.
            const cached = res.stats;
            return {
                annotationId: id,
                areaUm2: geo.areaUm2, areaMm2: geo.areaMm2, lengthUm: geo.lengthUm,
                mean: cached?.mean, median: cached?.median, percentPositive: cached?.percentPositive, threshold: cached?.threshold,
                thresholdAuto: cached?.thresholdAuto, coverage: cached?.coverage,
                componentCount: cached?.components?.count, densityPerMm2: cached?.components?.densityPerMm2,
                meanComponentAreaUm2: cached?.components?.meanAreaUm2,
                skipped: res.reason,
            };
        }

        areaRatio(numeratorRef: Ref, denominatorRef: Ref) {
            const layer = this._layer();
            return engine.areaRatio(layer, [this._require(layer, numeratorRef)], [this._require(layer, denominatorRef)]);
        }

        composition(parentRef: Ref) {
            const layer = this._layer();
            const parent = this._require(layer, parentRef);
            const box = layer.bbox(parent);
            // Only what touches the region's box can lie inside it.
            const res = box ? engine.composition(layer, parent, layer.find({bounds: box, limit: 50_000}).ids) : null;
            if (!res) return null;
            const scale = engine.geometric(layer, parent);
            const um2PerPx2 = scale.areaPx > 0 ? scale.areaUm2 / scale.areaPx : NaN;
            return {
                parentAreaUm2: res.parentAreaPx * um2PerPx2,
                classes: res.rows.map(r => ({
                    preset: gl.presets.nameOf(gl.presets.byId(r.presetId)) || r.presetId,
                    areaUm2: r.areaPx * um2PerPx2, fractionOfParent: r.fractionOfParent, count: r.count,
                })),
            };
        }

        async density(annotationRef: Ref, options: any = {}) {
            const layer = this._layer();
            const id = this._require(layer, annotationRef);
            const cfg = sampling(options);
            const res = await engine.computeFor(layer, id, {...cfg, includeComponents: true});
            if (res.reason) return {skipped: res.reason};
            const cached = res.stats;
            const comp = cached?.components;
            return {count: comp?.count, densityPerMm2: comp?.densityPerMm2, regionMm2: comp?.regionMm2, threshold: cached?.threshold};
        }

        /**
         * Share of the surrounding tissue an annotation covers. The tissue of the
         * current view is outlined by the pathology module; islands within
         * `factor` × the view width (default 0.25) of the annotation count.
         */
        async tissueRatio(annotationRef: Ref, options: {factor?: number; driver?: string} = {}) {
            const layer = this._layer();
            const id = this._require(layer, annotationRef);
            const r = await deriveTissueRatio(engine, layer, id, {factor: options?.factor, driver: options?.driver});
            if (r.reason) return {skipped: r.reason};
            const scale = engine.geometric(layer, id);
            const um2PerPx2 = scale.areaPx > 0 ? scale.areaUm2 / scale.areaPx : NaN;
            return {
                annotationId: id, ratio: r.ratio, tissueIslandIds: r.islands,
                annotationAreaUm2: r.annotationAreaPx * um2PerPx2, tissueAreaUm2: r.tissueAreaPx * um2PerPx2,
            };
        }
    }

    SM.registerExternalApi(async (manager: any) => manager.ingestApi(new MeasurementsApi("measurements")), {label: "measurements"});
}
