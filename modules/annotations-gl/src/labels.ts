/**
 * The annotation label is a *value slot*, not a measurement readout.
 *
 * One funnel decides what the on-canvas pill (and any list row) shows for an
 * annotation. The first source that yields a value wins:
 *
 *   1. a display value attached to the annotation (`layer.setDisplayValue`),
 *   2. a registered label provider (`module.registerLabelProvider`),
 *   3. the annotation's own meta key named by its preset's `meta.labelSource`,
 *   4. the default measurement: area, else length, else angle.
 *
 * `0` and `false` are values; only `undefined`, `null` and `""` fall through.
 * Pure: no DOM, no globals — unit-testable in Node.
 */
import type {AnnotationRecord, MetaEntry} from "./types";
import type {Ring} from "./geometry";
import {KINDS, metricsOfKind} from "./kinds";

export type LabelSource = "value" | "area" | "length" | "angle" | "";

export interface LabelValue {
    text: string;
    source: LabelSource;
}

export const EMPTY_LABEL: LabelValue = Object.freeze({text: "", source: ""}) as LabelValue;

/** Preset meta key naming which of the annotation's own meta keys is the label. */
export const LABEL_SOURCE_META_KEY = "labelSource";

const MAX_LABEL = 256;

/** Raw geometry numbers of one annotation, in image pixels / degrees. */
export interface Metrics {
    areaPx?: number;
    perimeterPx?: number;
    lengthPx?: number;
    angleDeg?: number;
}

export interface UnitFormatter {
    area(px2: number): string;
    length(px: number): string;
}

export const PIXEL_UNITS: UnitFormatter = {
    area: v => `${Math.round(v)} px²`,
    length: v => `${Math.round(v * 10) / 10} px`,
};

/**
 * Formatter over a viewer's scalebar. The scalebar owns the unit decision
 * (an uncalibrated slide reports pixels by itself), so this never re-derives it.
 */
export function scalebarUnits(scalebar: any): UnitFormatter {
    if (typeof scalebar?.imageAreaToGivenUnits !== "function" || typeof scalebar?.imageLengthToGivenUnits !== "function") {
        return PIXEL_UNITS;
    }
    return {
        area: v => String(scalebar.imageAreaToGivenUnits(v)),
        length: v => String(scalebar.imageLengthToGivenUnits(v)),
    };
}

export function metricsOf(type: number, rings: Ring[]): Metrics {
    const kind = KINDS.get(type);
    return kind ? metricsOfKind(kind, rings) : {};
}

/**
 * The default label. An arrow points at something; its length means nothing,
 * so it has no default (a display value or provider still labels it).
 */
export function measurementLabel(type: number, m: Metrics, units: UnitFormatter): LabelValue {
    if (KINDS.get(type)?.measured === false) return EMPTY_LABEL;
    if (m.areaPx !== undefined && m.areaPx > 0) return {text: units.area(m.areaPx), source: "area"};
    if (m.lengthPx !== undefined && m.lengthPx > 0) return {text: units.length(m.lengthPx), source: "length"};
    if (m.angleDeg !== undefined) return {text: `${m.angleDeg.toFixed(1)}°`, source: "angle"};
    return EMPTY_LABEL;
}

/** "area · perimeter" style readout for detail views. */
export function measurementSummary(type: number, m: Metrics, units: UnitFormatter): string {
    if (m.areaPx !== undefined) return `${units.area(m.areaPx)} · ${units.length(m.perimeterPx ?? 0)}`;
    if (m.lengthPx !== undefined) return units.length(m.lengthPx);
    if (m.angleDeg !== undefined) return `${m.angleDeg.toFixed(1)}°`;
    return "";
}

const present = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

function asText(v: unknown): string {
    return String(v).slice(0, MAX_LABEL);
}

export interface LabelContext {
    viewer: any;
    layer: any;
}

/**
 * Custom label source. Return a string / `{text, source?}` to label the
 * annotation, or nothing to let the next source decide. Must be cheap and
 * synchronous: it runs for every labelled annotation in view (results are
 * cached until the annotation changes or `invalidateLabels` is called).
 */
export type LabelProvider = (record: AnnotationRecord, ctx: LabelContext) =>
    LabelValue | {text: unknown; source?: LabelSource} | string | number | boolean | null | undefined;

interface ProviderEntry {
    id: string;
    fn: LabelProvider;
    priority: number;
}

export class LabelProviders {
    private _list: ProviderEntry[] = [];
    private _listeners = new Set<() => void>();

    get size(): number { return this._list.length; }

    /** Higher priority is asked first. Re-registering an id replaces it. */
    register(id: string, fn: LabelProvider, priority = 0): () => void {
        if (typeof id !== "string" || !id || typeof fn !== "function") throw new Error("registerLabelProvider(id, fn) needs an id and a function");
        const entry: ProviderEntry = {id, fn, priority: Number.isFinite(priority) ? priority : 0};
        this._list = this._list.filter(e => e.id !== id);
        this._list.push(entry);
        this._list.sort((a, b) => b.priority - a.priority);
        this._emit();
        return () => {
            const before = this._list.length;
            this._list = this._list.filter(e => e !== entry);
            if (this._list.length !== before) this._emit();
        };
    }

    on(fn: () => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit() {
        for (const fn of Array.from(this._listeners)) fn();
    }

    /** First provider value, or null. A throwing provider is skipped, never fatal. */
    ask(record: AnnotationRecord, ctx: LabelContext, onError?: (id: string, e: unknown) => void): LabelValue | null {
        for (const e of this._list) {
            let out: any;
            try {
                out = e.fn(record, ctx);
            } catch (err) {
                onError?.(e.id, err);
                continue;
            }
            if (out && typeof out === "object") {
                if (present(out.text)) return {text: asText(out.text), source: out.source || "value"};
            } else if (present(out)) {
                return {text: asText(out), source: "value"};
            }
        }
        return null;
    }
}

export interface LabelInputs {
    type: number;
    /** Transient per-annotation override. */
    displayValue?: unknown;
    providers?: LabelProviders;
    /** Built only when a provider is registered (copies the geometry). */
    record: () => AnnotationRecord | null;
    ctx: LabelContext;
    presetMeta?: Record<string, MetaEntry>;
    meta?: Record<string, MetaEntry>;
    metrics: () => Metrics;
    units: UnitFormatter;
    onProviderError?: (id: string, e: unknown) => void;
}

export function resolveLabel(i: LabelInputs): LabelValue {
    if (present(i.displayValue)) return {text: asText(i.displayValue), source: "value"};
    if (i.providers?.size) {
        const rec = i.record();
        const v = rec ? i.providers.ask(rec, i.ctx, i.onProviderError) : null;
        if (v) return v;
    }
    const key = i.presetMeta?.[LABEL_SOURCE_META_KEY]?.value;
    if (typeof key === "string" && key && key !== "__proto__") {
        const entry = i.meta && Object.prototype.hasOwnProperty.call(i.meta, key) ? i.meta[key] : undefined;
        if (entry && present(entry.value)) return {text: asText(entry.value), source: "value"};
    }
    return measurementLabel(i.type, i.metrics(), i.units);
}
