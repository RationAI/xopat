import type {GLLayer} from "../env";
import type {MeasurementEngine, SamplingConfig, SkipReason} from "./engine";

/**
 * How measurements read: the rows of one annotation, a table of many, and the
 * sentences that explain a refusal. Text comes from the translator it is
 * given, so the same rows serve the popover, the panel and a CSV.
 */
export const EMPTY = "—";
export const TABLE_COLUMNS = ["label", "area", "mean", "percentPositive", "components", "density"] as const;
export type Column = typeof TABLE_COLUMNS[number];
type T = (key: string, options?: Record<string, unknown>) => string;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const num = (v: unknown, digits = 1) => (isNum(v) ? v.toFixed(digits) : EMPTY);
export const pct = (v: unknown) => (isNum(v) ? `${(v * 100).toFixed(1)} %` : EMPTY);

export interface StatRow {
    key: string;
    group: "geometry" | "pixels";
    label: string;
    help: string;
    value: string;
    /** False while the value has not been measured. */
    computed: boolean;
}

/** Everything known about one annotation: geometry (always there) and pixel statistics (when sampled). */
export function statRows(engine: MeasurementEngine, layer: GLLayer, id: number, cfg: Pick<SamplingConfig, "source" | "channel">, t: T): StatRow[] {
    const geo = engine.geometric(layer, id);
    const cached = engine.cached(layer, id, cfg);
    const comp = cached?.components;
    const rows: StatRow[] = [];
    if (geo.areaLabel || !geo.lengthLabel) {
        rows.push({key: "area", group: "geometry", label: t("measure.metrics.area"), help: t("measure.metricHelp.area"), value: geo.areaLabel ?? EMPTY, computed: !!geo.areaLabel});
    }
    if (geo.lengthLabel) {
        rows.push(geo.isClosed
            ? {key: "length", group: "geometry", label: t("measure.metrics.perimeter"), help: t("measure.metricHelp.perimeter"), value: geo.lengthLabel, computed: true}
            : {key: "length", group: "geometry", label: t("measure.metrics.length"), help: t("measure.metricHelp.length"), value: geo.lengthLabel, computed: true});
    }
    rows.push(
        {key: "mean", group: "pixels", label: t("measure.metrics.mean"), help: t("measure.metricHelp.mean"), value: num(cached?.mean), computed: isNum(cached?.mean)},
        {key: "percentPositive", group: "pixels", label: t("measure.metrics.percentPositive"), help: t("measure.metricHelp.percentPositive"),
            value: pct(cached?.percentPositive), computed: isNum(cached?.percentPositive)},
        {key: "components", group: "pixels", label: t("measure.metrics.components"), help: t("measure.metricHelp.components"),
            value: comp ? String(comp.count) : EMPTY, computed: !!comp},
        {key: "density", group: "pixels", label: t("measure.metrics.density"), help: t("measure.metricHelp.density"),
            value: isNum(comp?.densityPerMm2) ? `${comp!.densityPerMm2.toFixed(1)} /mm²` : EMPTY, computed: isNum(comp?.densityPerMm2)},
    );
    return rows;
}

/** "Rendered · Value · auto threshold 131" — what the pixel statistics were sampled from; "" before any sampling. */
export function samplingSummary(engine: MeasurementEngine, layer: GLLayer, id: number, cfg: Pick<SamplingConfig, "source" | "channel">, t: T): string {
    const cached = engine.cached(layer, id, cfg);
    if (!cached || (!isNum(cached.mean) && !cached.components)) return "";
    const source = cached.source === "rendered" ? t("measure.source.rendered") : t("measure.source.background");
    const channel = t(`measure.channels.${cached.channel}`);
    if (!isNum(cached.threshold)) return t("measure.sampledWithNoThreshold", {source, channel});
    return t(cached.thresholdAuto ? "measure.sampledWithAuto" : "measure.sampledWith", {source, channel, threshold: Math.round(cached.threshold)});
}

const REASON_KEYS: Record<SkipReason, string> = {
    "empty-bbox": "measure.reason.emptyBbox",
    "too-small": "measure.reason.tooSmall",
    "unsupported-shape": "measure.reason.unsupportedShape",
    "no-coverage": "measure.reason.noCoverage",
    "not-fully-loaded": "measure.reason.notFullyLoaded",
    "render-stalled": "measure.reason.renderStalled",
    "render-failed": "measure.reason.renderFailed",
    "no-image": "measure.reason.noImage",
    "aborted": "measure.reason.aborted",
};

export function reasonText(t: T, reason: SkipReason, count = 1): string {
    return t(REASON_KEYS[reason] ?? "measure.reason.unknown", {count});
}

export type TableRow = Record<Column, string> & {id: number};

export function tableRow(engine: MeasurementEngine, layer: GLLayer, id: number, cfg: Pick<SamplingConfig, "source" | "channel">, label: string): TableRow {
    const geo = engine.geometric(layer, id);
    const cached = engine.cached(layer, id, cfg);
    const comp = cached?.components;
    return {
        id, label,
        area: geo.areaLabel ?? EMPTY,
        mean: num(cached?.mean),
        percentPositive: pct(cached?.percentPositive),
        components: comp ? String(comp.count) : EMPTY,
        density: num(comp?.densityPerMm2),
    };
}

/** A table as CSV. Every cell is quoted, and a cell a spreadsheet would run as a formula is defused. */
export function rowsToCsv(rows: TableRow[], t: T): string {
    const quote = (v: unknown) => {
        const s = String(v ?? "");
        return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, "\"\"")}"`;
    };
    const header = TABLE_COLUMNS.map(c => quote(t(`measure.col.${c}`))).join(",");
    return [header, ...rows.map(r => TABLE_COLUMNS.map(c => quote(r[c])).join(","))].join("\n");
}
