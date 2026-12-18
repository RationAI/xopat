ScriptingManager.registerExternalApi(
    /**
     * @implements MeasurementsScriptApi
     */
    async manager => manager.ingestApi(new class XOpatMeasurementsScriptApi extends ScriptingManager.XOpatScriptingApi {

        static ScriptApiMetadata = {
            dtypesSource: {
                kind: "url",
                value: APPLICATION_CONTEXT.url + "modules/annotation-measurements/scripting/measurements.d.ts"
            },
            assistant: {
                intentPatterns: [/measur|distance|\barea\b|perimeter|diameter|calibrat|µm|micron|micrometer|scale ?bar|\bmm\b/i],
            },
        };

        constructor(namespace) {
            super(
                namespace,
                "Annotation Measurements",
                "Quantify annotated regions on the viewer bound to this script context: physical-unit area, intensity statistics, connected-component density, area ratios (including against an auto-derived tissue mask), preset composition, and nearest-neighbour distance. Geometry and pixel sampling are deterministic and independent of the current zoom/pan; tissueRatio() is the exception — its mask is derived from the CURRENT VIEW, so check clippedByView. Select the viewer first with application.setActiveViewer(contextId)."
            );
        }

        _module() {
            const m = (typeof singletonModule === "function") ? singletonModule("annotation-measurements") : null;
            const engine = m?.getEngine?.();
            if (!engine) throw new Error("The annotation-measurements module is not available.");
            return engine;
        }

        _annotations() {
            const m = OSDAnnotations.instance();
            if (!m) throw new Error("The annotations module is not available.");
            return m;
        }

        _fabric() {
            return this._annotations().getFabric(this.activeViewer);
        }

        _list() {
            const f = this._fabric();
            return (f.canvas?.getObjects?.() || []).filter((o) => f.isAnnotation?.(o));
        }

        _find(ref) {
            const f = this._fabric();
            if (typeof ref === "number" && Number.isFinite(ref)) {
                return f.findObjectOnCanvasByIncrementId?.(ref)
                    || this._list().find((o) => Number(o.incrementId) === ref) || null;
            }
            const needle = String(ref);
            return this._list().find((o) => String(o.incrementId ?? "") === needle || String(o.id ?? "") === needle) || null;
        }

        _requireAnnotation(ref) {
            const o = this._find(ref);
            if (!o) throw new Error(`No annotation matches "${ref}".`);
            return o;
        }

        _pathology() {
            return (typeof singletonModule === "function") ? singletonModule("pathology-foundation") : null;
        }

        /**
         * A script's sampling settings, complete and validated. Every field has a
         * documented default, so a result never depends on what the panel was
         * last set to, and `persistConfig: false` keeps it from changing that.
         */
        _sampling(options = {}) {
            const source = options.source ?? "rendered";
            if (source !== "rendered" && source !== "background-raw") {
                throw new Error(`Unknown source "${source}". Use "rendered" or "background-raw".`);
            }
            const channel = options.channel ?? "V";
            if (!["V", "L", "R", "G", "B"].includes(channel)) {
                throw new Error(`Unknown channel "${channel}". Use one of "V", "L", "R", "G", "B".`);
            }
            const threshold = options.threshold ?? "auto";
            if (threshold !== "auto" && !(Number.isFinite(threshold) && threshold >= 0 && threshold <= 255)) {
                throw new Error('threshold must be "auto" or a number in [0, 255].');
            }
            const targetMpp = options.targetMpp ?? 1;
            if (!(Number.isFinite(targetMpp) && targetMpp > 0)) {
                throw new Error("targetMpp must be a positive number (µm per pixel).");
            }
            return { source, channel, threshold, targetMpp, persistConfig: false };
        }

        async measure(annotationRef, options = {}) {
            const engine = this._module();
            const viewer = this.activeViewer;
            const object = this._requireAnnotation(annotationRef);
            const res = await engine.computeForObject(viewer, object, {
                ...this._sampling(options), includeComponents: true,
            });
            const geo = engine.getGeometric(viewer, object);
            // What THIS call measured — never the cache, which can hold an earlier
            // run when this one was refused. A refused call reports no pixel metric.
            const stats = res.stats || {};
            const comp = stats.components || {};
            const orNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
            return {
                annotationId: Number(object.incrementId),
                areaUm2: geo.areaUm2,
                areaMm2: geo.areaMm2,
                lengthUm: geo.lengthUm,
                mean: orNull(stats.mean),
                median: orNull(stats.median),
                percentPositive: orNull(stats.percentPositive),
                threshold: orNull(stats.threshold),
                thresholdAuto: stats.thresholdAuto ?? null,
                coverage: orNull(stats.coverage),
                componentCount: orNull(comp.count),
                densityPerMm2: orNull(comp.densityPerMm2),
                meanComponentAreaUm2: orNull(comp.meanAreaUm2),
                skipped: res.stats ? null : (res.reason || "unknown"),
            };
        }

        areaRatio(numeratorRef, denominatorRef) {
            const engine = this._module();
            const num = this._requireAnnotation(numeratorRef);
            const den = this._requireAnnotation(denominatorRef);
            const r = engine.areaRatio(this.activeViewer, num, den);
            return { ratio: r.ratio, numeratorAreaPx: r.numeratorAreaPx, denominatorAreaPx: r.denominatorAreaPx };
        }

        async tissueRatio(annotationRef, options = {}) {
            const module = (typeof singletonModule === "function") ? singletonModule("annotation-measurements") : null;
            if (!module?.deriveTissueMask) throw new Error("The annotation-measurements module is not available.");
            const object = this._requireAnnotation(annotationRef);
            // The shared derivation: keeps the island(s) around the annotation, prunes
            // the rest, sends the mask back and caches the ratio on the annotation.
            const res = await module.deriveTissueMask(this.activeViewer, { subject: object, driver: options.driver });
            if (res.reason === "no-pathology") throw new Error("Tissue derivation needs the pathology-foundation module, which is not loaded.");
            if (res.reason) throw new Error(`Tissue derivation failed: ${res.reason}`);
            return {
                ratio: res.ratio, annotationAreaPx: res.annotationAreaPx, tissueAreaPx: res.tissueAreaPx,
                tissueRegions: res.islands.length, clippedByView: res.clippedByView,
            };
        }

        composition(parentRef) {
            const engine = this._module();
            const parent = this._requireAnnotation(parentRef);
            const res = engine.composition(this.activeViewer, parent, this._list(), (pid) => {
                const p = this._annotations().presets?.get?.(pid);
                return p?.getMetaValue?.("category") || p?.objectFactory?.title?.() || String(pid);
            });
            if (!res) return null;
            return {
                parentAreaUm2: res.parentAreaUm2,
                classes: res.rows.map((r) => ({ preset: r.label, areaUm2: r.areaUm2, fractionOfParent: r.fractionOfParent, count: r.count })),
            };
        }

        async density(annotationRef, options = {}) {
            const engine = this._module();
            const object = this._requireAnnotation(annotationRef);
            const comp = await engine.computeComponents(this.activeViewer, object, this._sampling(options));
            if (comp.reason) return { skipped: comp.reason };
            return { count: comp.count, densityPerMm2: comp.densityPerMm2, regionMm2: comp.regionMm2, threshold: comp.threshold };
        }
    }("measurements")),
    { label: "measurements" }
);
