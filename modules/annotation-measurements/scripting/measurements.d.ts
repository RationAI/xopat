/**
 * `measurements` scripting namespace — quantify annotated regions on the
 * viewer bound to the current script context. All values are physical-unit
 * (µm / µm² / per-mm²) when the slide is calibrated. Geometry and pixel
 * sampling are deterministic (independent of the current zoom / pan);
 * `tissueRatio()` is not — see its `clippedByView`.
 *
 * Pixel metrics count only pixels that hold data: a region overhanging the
 * slide is measured over the part on the slide (`coverage` < 1). Open shapes
 * (ruler, polyline) have no area and are refused with `skipped: "not-area"`.
 *
 * Annotations are referenced by their integer `incrementId` (see
 * annotationsRead.getAnnotations()). Select the viewer first via
 * application.setActiveViewer(contextId).
 */
interface MeasurementSamplingOptions {
    /** Which pixels to read. "rendered" = the full visible composite as shown
     *  (best for colormapped / fluorescence data); "background-raw" = the raw
     *  background image (calibration-stable stain intensity). Default "rendered". */
    source?: "rendered" | "background-raw";
    /** Intensity channel. "V" = max(R,G,B), robust to colormaps (default);
     *  "L" = luminance; "R"/"G"/"B" = single channel. */
    channel?: "V" | "L" | "R" | "G" | "B";
    /** Positivity / component threshold in [0,255], or "auto" for per-region
     *  Otsu (default). */
    threshold?: number | "auto";
    /** Resolution to sample at, µm per pixel. Default 1. Ignored on an
     *  uncalibrated slide (native resolution); a region too small at this
     *  resolution is sampled finer, down to native. */
    targetMpp?: number;
}

interface MeasurementResult {
    annotationId: number;
    areaUm2: number;
    areaMm2: number;
    lengthUm: number;
    /** Mean masked intensity of the chosen channel. Every pixel metric is null
     *  when `skipped` is set — a refused call never returns an earlier result. */
    mean: number | null;
    median: number | null;
    /** Fraction (0–1) of the region at or above the threshold. */
    percentPositive: number | null;
    /** The cut actually used. With "auto" it is computed per annotation, so
     *  percentPositive of two annotations is not comparable. */
    threshold: number | null;
    thresholdAuto: boolean | null;
    /** Fraction (0–1) of the shape that held data. Below 1 the annotation
     *  overhangs the slide (or a hole in it) and the metrics describe the rest. */
    coverage: number | null;
    /** Connected-component (object) count above threshold. */
    componentCount: number | null;
    densityPerMm2: number | null;
    meanComponentAreaUm2: number | null;
    /** Non-null when the region could not be measured (reason code, e.g.
     *  "not-area", "no-coverage", "not-fully-loaded", "render-stalled", "too-small"). */
    skipped: string | null;
}

interface AreaRatioResult {
    /** area(numerator) / area(denominator). Unit-free. */
    ratio: number;
    numeratorAreaPx: number;
    denominatorAreaPx: number;
}

interface TissueRatioResult {
    /** annotation area / derived tissue area. */
    ratio: number;
    annotationAreaPx: number;
    tissueAreaPx: number;
    tissueRegions: number;
    /** True when the tissue mask ran off the edge of the current view: the
     *  ratio then covers the VISIBLE tissue only. Zoom out and call again. */
    clippedByView: boolean;
}

interface CompositionResult {
    parentAreaUm2: number;
    classes: Array<{ preset: string; areaUm2: number; fractionOfParent: number; count: number }>;
}

interface DensityResult {
    count?: number;
    densityPerMm2?: number;
    regionMm2?: number;
    threshold?: number;
    skipped?: string;
}

export interface MeasurementsScriptApi extends ScriptApiObject {
    /** Full metric set (area + intensity + components) for one annotation. */
    measure(annotationRef: number, options?: MeasurementSamplingOptions): Promise<MeasurementResult>;

    /** Exact area ratio between two annotations (geometry-based, zoom-independent). */
    areaRatio(numeratorRef: number, denominatorRef: number): AreaRatioResult;

    /** Ratio of an annotation's area to an auto-derived tissue mask. Derives the
     *  tissue outline of the CURRENT VIEW via the pathology module (throws if it
     *  is not loaded) and leaves it on the slide as annotations, replacing the
     *  mask a previous call derived for the same annotation. */
    tissueRatio(annotationRef: number, options?: { driver?: string }): Promise<TissueRatioResult>;

    /** Per-preset area breakdown of annotations contained inside a parent region. */
    composition(parentRef: number): CompositionResult | null;

    /** Object count and density per mm² inside an annotation. */
    density(annotationRef: number, options?: MeasurementSamplingOptions): Promise<DensityResult>;
}
