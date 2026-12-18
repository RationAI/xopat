interface MeasurementSamplingOptions {
    /** What is sampled: the slide as shown (`rendered`, default) or the slide image alone. */
    source?: "rendered" | "background-raw";
    /** Channel projected to intensity. `V` (default) is the brightest of R, G, B; `L` is luminance. */
    channel?: "V" | "L" | "R" | "G" | "B";
    /** Cut (0–255) for "% positive" and objects. Default `auto`: chosen per annotation. */
    threshold?: number | "auto";
    /** Resolution to sample at, µm per pixel (default 1; ignored on an uncalibrated slide). */
    targetMpp?: number;
}

interface MeasurementResult {
    /** Runtime id of the annotation measured. */
    annotationId: number;
    /** NaN on a slide without µm calibration. */
    areaUm2: number;
    areaMm2: number;
    /** Perimeter of a closed shape, length of an open one. */
    lengthUm: number;
    mean?: number;
    median?: number;
    /** Share (0..1) of sampled pixels at or above the threshold. */
    percentPositive?: number;
    threshold?: number;
    /** True when the threshold was chosen per annotation: such rows are not comparable across annotations. */
    thresholdAuto?: boolean;
    /** Share (0..1) of the annotation that held slide data; below 1 it hangs over the slide edge. */
    coverage?: number;
    /** Separate positive blobs inside the annotation. */
    componentCount?: number;
    densityPerMm2?: number;
    meanComponentAreaUm2?: number;
    /** Why no pixels were sampled (`too-small`, `no-coverage`, `not-fully-loaded`, …), or null. Geometry is reported either way. */
    skipped: string | null;
}

interface AreaRatioResult {
    /** NaN when the denominator has no area. */
    ratio: number;
    numeratorAreaPx: number;
    denominatorAreaPx: number;
}

interface CompositionResult {
    parentAreaUm2: number;
    /** Annotations whose centre lies inside the parent, summed per class, largest first. */
    classes: Array<{ preset: string; areaUm2: number; fractionOfParent: number; count: number }>;
}

interface DensityResult {
    count?: number;
    densityPerMm2?: number;
    regionMm2?: number;
    threshold?: number;
    /** Set instead of the numbers when nothing could be sampled. */
    skipped?: string;
}

/**
 * Measurements of annotations on the viewer this script is bound to.
 * An annotation is referred to by its runtime id (a number) or its stored id (a string).
 */
export interface MeasurementsScriptApi extends ScriptApiObject {
    /** Geometry in physical units plus sampled pixel statistics of one annotation. */
    measure(annotationRef: number | string, options?: MeasurementSamplingOptions): Promise<MeasurementResult>;
    /** Area of one annotation over the area of another. */
    areaRatio(numeratorRef: number | string, denominatorRef: number | string): AreaRatioResult;
    /** What lies inside a region, per class. Null when the region has no outline. */
    composition(parentRef: number | string): CompositionResult | null;
    /** Count and density of positive blobs inside an annotation. */
    density(annotationRef: number | string, options?: MeasurementSamplingOptions): Promise<DensityResult>;
    /**
     * Share of the surrounding tissue an annotation covers. The tissue of the current
     * view is outlined (by the pathology module) as annotations; tissue regions within
     * `factor` × the view width (default 0.25) of the annotation count, the nearest
     * always. `skipped` says why nothing was derived.
     */
    tissueRatio(annotationRef: number | string, options?: { factor?: number; driver?: string }): Promise<
        { annotationId: number; ratio: number; tissueIslandIds: number[]; annotationAreaUm2: number; tissueAreaUm2: number }
        | { skipped: string }>;
}
