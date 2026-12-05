/**
 * Annotation label pills, drawn on the 2D overlay in screen space.
 *
 *  - the **toolbar pill** sits above the selected annotation: the label value
 *    plus icon slots (comments, lock, more…), each slot clickable;
 *  - **value pills** sit on the centre of every other labelled annotation.
 *
 * Geometry, fonts and tint match the fabric `annotations` module, so the two
 * renderings are interchangeable to the eye. Layout is a pure function (unit
 * tested); only the paint functions touch a canvas.
 */
import type {AnnotationRecord} from "./types";
import type {LabelValue} from "./labels";
import {colorBytes, normalizeColor} from "./presets";

// ------------------------------------------------------------------ tint

export interface Tint {
    fill: string;
    stroke: string;
}

const NEUTRAL_TINT: Tint = {fill: "#ffffff", stroke: "#000000"};

/** Class colour mixed toward white: a pale fill and a stronger outline. */
export function tintOf(color: unknown, fillMix = 0.16, strokeMix = 0.7): Tint {
    const hex = normalizeColor(color);
    if (!hex) return NEUTRAL_TINT;
    const rgb = colorBytes(hex);
    const mix = (k: number) => `rgb(${rgb.map(c => Math.round(255 + (c - 255) * k)).join(",")})`;
    return {fill: mix(fillMix), stroke: mix(strokeMix)};
}

// ------------------------------------------------------------------ icons

export const ICON_FONT_FAMILY = "Phosphor-Light";

/** Used only until the stylesheet answers (or when it cannot be read). */
const GLYPH_FALLBACK: Record<string, string> = {
    "ph-chat-teardrop-dots": "",
    "ph-lock": "",
    "ph-lock-open": "",
    "ph-dots-three": "",
};

const glyphCache = new Map<string, string>();
/** Icon class → time of the last failed stylesheet read, so a frame loop does not retry it every frame. */
const glyphMiss = new Map<string, number>();
const GLYPH_RETRY_MS = 2000;

/**
 * Glyph of a Phosphor icon class, read from the icon stylesheet itself
 * (`.ph-light.ph-x::before {content}`), so any icon the app ships works and no
 * codepoint table has to be kept in sync.
 */
export function glyphFor(iconClass: string, doc: Document | undefined): string {
    const hit = glyphCache.get(iconClass);
    if (hit) return hit;
    if (!/^ph-[a-z0-9-]+$/.test(iconClass)) return "";
    let glyph = "";
    const now = Date.now();
    const retry = now - (glyphMiss.get(iconClass) ?? -Infinity) >= GLYPH_RETRY_MS;
    try {
        if (retry && doc?.body && doc.defaultView) {
            const el = doc.createElement("i");
            el.className = `ph-light ${iconClass}`;
            el.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
            doc.body.appendChild(el);
            const content = doc.defaultView.getComputedStyle(el, "::before").content;
            el.remove();
            const m = /^["'](.+)["']$/.exec(content || "");
            if (m) glyph = m[1];
        }
    } catch {
        // fall through to the table
    }
    if (glyph) {
        glyphCache.set(iconClass, glyph);
        glyphMiss.delete(iconClass);
        return glyph;
    }
    if (retry) glyphMiss.set(iconClass, now);
    return GLYPH_FALLBACK[iconClass] ?? "";
}

let iconFontReady: Promise<void> | null = null;

/** Resolves once the icon font can be painted on a canvas. */
export function whenIconFontReady(doc: Document | undefined): Promise<void> {
    if (!iconFontReady) {
        const fonts: any = (doc as any)?.fonts;
        iconFontReady = fonts?.load
            ? Promise.resolve(fonts.load(`16px "${ICON_FONT_FAMILY}"`)).then(() => undefined, () => undefined)
            : Promise.resolve();
    }
    return iconFontReady;
}

// ------------------------------------------------------------------ slots

/** What a pill slot is told about the annotation it is drawn for. */
export interface PillContext {
    viewer: any;
    layer: any;
    id: number;
    record: AnnotationRecord;
    label: LabelValue;
}

export interface PillClick extends PillContext {
    clientX: number;
    clientY: number;
    /** The DOM event behind the click, when there is one. */
    event: any;
}

/**
 * One slot of the toolbar pill. A slot shows `text`, or an `icon` (Phosphor
 * class) with an optional `count` beside it. `onClick` makes it a button.
 */
export interface PillSlot {
    id: string;
    /** Left to right, ascending. */
    order: number;
    visible?(c: PillContext): boolean;
    text?(c: PillContext): string;
    icon?(c: PillContext): string;
    color?(c: PillContext): string | undefined;
    count?(c: PillContext): number | undefined;
    onClick?(c: PillClick): void;
}

export class PillSlots {
    private _list: PillSlot[] = [];
    private _listeners = new Set<() => void>();

    register(slot: PillSlot): () => void {
        if (!slot || typeof slot.id !== "string" || !slot.id) throw new Error("registerPillSlot needs a slot with an id");
        this._list = this._list.filter(s => s.id !== slot.id);
        this._list.push(slot);
        this._list.sort((a, b) => (a.order || 0) - (b.order || 0));
        this._emit();
        return () => {
            const n = this._list.length;
            this._list = this._list.filter(s => s !== slot);
            if (this._list.length !== n) this._emit();
        };
    }

    on(fn: () => void): () => void {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    private _emit() {
        for (const fn of Array.from(this._listeners)) fn();
    }

    /** Slots to draw for one annotation. A throwing slot is left out. */
    resolve(c: PillContext, onError?: (id: string, e: unknown) => void): ResolvedSlot[] {
        const out: ResolvedSlot[] = [];
        for (const s of this._list) {
            try {
                if (s.visible && !s.visible(c)) continue;
                const text = s.text ? String(s.text(c) ?? "") : "";
                const icon = s.icon ? String(s.icon(c) ?? "") : "";
                if (!text && !icon) continue;
                const n = s.count ? s.count(c) : undefined;
                out.push({
                    slot: s, text, icon,
                    color: s.color ? s.color(c) : undefined,
                    count: typeof n === "number" && Number.isFinite(n) && n > 0 ? String(Math.floor(n)) : "",
                });
            } catch (e) {
                onError?.(s.id, e);
            }
        }
        return out;
    }
}

export interface ResolvedSlot {
    slot: PillSlot;
    text: string;
    icon: string;
    color?: string;
    count: string;
}

// ------------------------------------------------------------------ toolbar pill

export const TOOLBAR = {
    ICON: 13,
    PAD_X: 5,
    SLOT_GAP: 5,
    TEXT_GAP: 3,
    HEIGHT: 19,
    /** Distance of the pill centre from the annotation's top edge. */
    ANCHOR_OFFSET: 16,
    /** Distance of a docked pill from the viewport's top edge. */
    DOCK_TOP: 8,
    /** Class-colour swatch leading a docked pill. */
    SWATCH: 8,
    TEXT_FONT: "600 10px Arial",
    ICON_FONT: `400 13px "${ICON_FONT_FAMILY}"`,
    TEXT_COLOR: "#444",
} as const;

export interface PillZone {
    slot: ResolvedSlot;
    /** Offset of the slot from the pill's left edge. */
    x: number;
    w: number;
    /** Width of the count text (0 when there is none). */
    countW: number;
}

export interface ToolbarLayout {
    w: number;
    h: number;
    zones: PillZone[];
    /** The pill leads with a class-colour swatch (docked pills, away from their annotation). */
    swatch?: boolean;
}

export type MeasureText = (text: string, font: string) => number;

export function layoutToolbar(slots: ResolvedSlot[], measure: MeasureText, options: {swatch?: boolean} = {}): ToolbarLayout {
    const zones: PillZone[] = [];
    const swatch = !!options.swatch && slots.length > 0;
    let x: number = TOOLBAR.PAD_X + (swatch ? TOOLBAR.SWATCH + TOOLBAR.SLOT_GAP : 0);
    for (const s of slots) {
        let w: number, countW = 0;
        if (s.icon) {
            w = TOOLBAR.ICON;
            if (s.count) {
                countW = measure(s.count, TOOLBAR.TEXT_FONT);
                w += TOOLBAR.TEXT_GAP + countW;
            }
        } else {
            w = measure(s.text, TOOLBAR.TEXT_FONT);
        }
        zones.push({slot: s, x, w, countW});
        x += w + TOOLBAR.SLOT_GAP;
    }
    const w = zones.length ? x - TOOLBAR.SLOT_GAP + TOOLBAR.PAD_X : 0;
    return swatch ? {w, h: TOOLBAR.HEIGHT, zones, swatch} : {w, h: TOOLBAR.HEIGHT, zones};
}

/** Screen box of an annotation, CSS pixels. */
export interface ScreenBox {
    minX: number;
    maxX: number;
    minY: number;
}

/**
 * Top-left corner of the toolbar pill. `anchored` sits above the annotation's
 * box and is clamped into the viewport; `docked` sits at the viewport's top centre.
 */
export function placeToolbar(layout: ToolbarLayout, box: ScreenBox, viewW: number, viewH: number,
                             placement: "anchored" | "docked"): {x: number; y: number} {
    if (placement === "docked") {
        return {x: Math.round(Math.max(2, (viewW - layout.w) / 2)), y: TOOLBAR.DOCK_TOP};
    }
    const x = (box.minX + box.maxX) / 2 - layout.w / 2;
    const y = box.minY - TOOLBAR.ANCHOR_OFFSET - layout.h / 2;
    // Keep it reachable when the annotation runs off the viewport.
    return {
        x: Math.round(Math.max(2, Math.min(viewW - layout.w - 2, x))),
        y: Math.round(Math.max(2, Math.min(viewH - layout.h - 2, y))),
    };
}

/** The zone under a pill-local x, extended by half a gap on each side. */
export function zoneAt(layout: ToolbarLayout, localX: number): PillZone | null {
    const half = TOOLBAR.SLOT_GAP / 2;
    for (const z of layout.zones) if (localX >= z.x - half && localX <= z.x + z.w + half) return z;
    return null;
}

function capsule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
    const r = Math.min(h, w) / 2;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    ctx.lineTo(x + r, y + h);
    ctx.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
    ctx.closePath();
}

export function canvasMeasure(ctx: CanvasRenderingContext2D): MeasureText {
    return (text, font) => {
        ctx.font = font;
        return ctx.measureText(text).width;
    };
}

/** Paint the toolbar pill with its top-left corner at (x, y), CSS pixels. */
export function drawToolbar(ctx: CanvasRenderingContext2D, x: number, y: number, layout: ToolbarLayout, tint: Tint, alpha: number) {
    if (!layout.zones.length || alpha <= 0) return;
    const doc = ctx.canvas?.ownerDocument;
    ctx.save();
    ctx.globalAlpha *= Math.min(1, alpha);
    capsule(ctx, x + 0.5, y + 0.5, layout.w - 1, layout.h - 1);
    ctx.fillStyle = tint.fill;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = tint.stroke;
    ctx.stroke();
    if (layout.swatch) {
        const s = TOOLBAR.SWATCH;
        ctx.beginPath();
        ctx.arc(x + TOOLBAR.PAD_X + s / 2, y + layout.h / 2, s / 2, 0, Math.PI * 2);
        ctx.fillStyle = tint.stroke;
        ctx.fill();
    }
    ctx.textBaseline = "middle";
    const cy = y + layout.h / 2 + 1;
    for (const z of layout.zones) {
        const s = z.slot;
        const left = x + z.x;
        if (s.icon) {
            ctx.font = TOOLBAR.ICON_FONT;
            ctx.textAlign = "center";
            ctx.fillStyle = s.color || "#000";
            ctx.fillText(glyphFor(s.icon, doc) || "?", left + TOOLBAR.ICON / 2, cy);
            if (s.count) {
                ctx.font = TOOLBAR.TEXT_FONT;
                ctx.textAlign = "left";
                ctx.fillStyle = "#000";
                ctx.fillText(s.count, left + TOOLBAR.ICON + TOOLBAR.TEXT_GAP, cy);
            }
        } else {
            ctx.font = TOOLBAR.TEXT_FONT;
            ctx.textAlign = "left";
            ctx.fillStyle = s.color || TOOLBAR.TEXT_COLOR;
            ctx.fillText(s.text, left, cy);
        }
    }
    ctx.restore();
}

/** Thin dashed line from a docked pill (x0, y0) to the annotation it belongs to (x1, y1). */
export function drawLeader(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, tint: Tint, alpha: number) {
    if (alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha *= Math.min(1, alpha) * 0.7;
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = tint.stroke;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    ctx.restore();
}

// ------------------------------------------------------------------ value pills

export const VALUE_PILL = {
    FONT: "600 11px Arial",
    PAD_X: 6,
    HEIGHT: 17,
    ICON: 11,
    ICON_GAP: 4,
    FG: "#333",
    /** Glyph size of a leading icon (`ValuePillCache.get(…, icon)`). */
    GLYPH: 13,
} as const;

/** What the count pill of a crowded region leads with, so the number reads as "annotations". */
export const COUNT_PILL_ICON = "ph-polygon";

export interface PillBitmap {
    canvas: HTMLCanvasElement;
    /** CSS pixel size. */
    w: number;
    h: number;
}

/** Speech bubble with a tail, 11×11, top-left at (x, y). */
function commentBubble(ctx: CanvasRenderingContext2D, x: number, y: number) {
    const w = 11, h = 8, r = 2.2;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.lineTo(x + 5.5, y + h);
    ctx.lineTo(x + 2.5, y + 11);
    ctx.lineTo(x + 2.5, y + h);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
    ctx.fill();
}

/**
 * Value pills as cached bitmaps: a slide full of nuclei shows a handful of
 * distinct (text, class colour) pairs many times, so each is rasterised once and
 * blitted. FIFO bounded.
 */
export class ValuePillCache {
    private _map = new Map<string, PillBitmap>();

    constructor(private readonly _limit = 512) {}

    clear() {
        this._map.clear();
    }

    /** @param icon Phosphor class of a glyph drawn before the text (the comment mark takes its place). */
    get(doc: Document, text: string, tint: Tint, commented: boolean, dpr: number, icon = ""): PillBitmap | null {
        if (!text && !commented) return null;
        // Until the icon stylesheet and font answer, the pill is the one without a
        // glyph (cached as such), so the icon appears as soon as it can be painted.
        const glyphFont = `${VALUE_PILL.GLYPH}px "${ICON_FONT_FAMILY}"`;
        let glyph = icon && !commented ? glyphFor(icon, doc) : "";
        if (glyph) {
            try { if ((doc as any).fonts?.check?.(glyphFont) === false) glyph = ""; } catch { /* assume paintable */ }
        }
        const key = `${dpr}|${commented ? 1 : 0}|${tint.fill}|${tint.stroke}|${glyph ? icon : ""}|${text}`;
        const hit = this._map.get(key);
        if (hit) return hit;
        const canvas = doc.createElement("canvas");
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.font = VALUE_PILL.FONT;
        const textW = text ? Math.ceil(ctx.measureText(text).width) : 0;
        const iconW = commented ? VALUE_PILL.ICON + (text ? VALUE_PILL.ICON_GAP : 0)
            : glyph ? VALUE_PILL.GLYPH + (text ? VALUE_PILL.ICON_GAP : 0) : 0;
        const w = textW + iconW + VALUE_PILL.PAD_X * 2;
        const h = VALUE_PILL.HEIGHT;
        canvas.width = Math.max(1, Math.ceil(w * dpr));
        canvas.height = Math.max(1, Math.ceil(h * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        capsule(ctx, 0.5, 0.5, w - 1, h - 1);
        ctx.fillStyle = tint.fill;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = tint.stroke;
        ctx.stroke();
        ctx.fillStyle = VALUE_PILL.FG;
        let x: number = VALUE_PILL.PAD_X;
        if (commented) {
            commentBubble(ctx, x, Math.round(h / 2 - 5.5));
            x += VALUE_PILL.ICON + VALUE_PILL.ICON_GAP;
        } else if (glyph) {
            ctx.font = glyphFont;
            ctx.textBaseline = "middle";
            ctx.textAlign = "center";
            ctx.fillText(glyph, x + VALUE_PILL.GLYPH / 2, h / 2 + 1);
            x += VALUE_PILL.GLYPH + VALUE_PILL.ICON_GAP;
        }
        if (text) {
            ctx.font = VALUE_PILL.FONT;
            ctx.textBaseline = "middle";
            ctx.textAlign = "left";
            ctx.fillText(text, x, h / 2 + 0.5);
        }
        const bmp: PillBitmap = {canvas, w, h};
        if (this._map.size >= this._limit) this._map.delete(this._map.keys().next().value as string);
        this._map.set(key, bmp);
        return bmp;
    }
}

/** Blit a pill centred on (cx, cy), snapped to device pixels. */
export function drawPillBitmap(ctx: CanvasRenderingContext2D, bmp: PillBitmap, cx: number, cy: number, dpr: number) {
    const x = Math.round((cx - bmp.w / 2) * dpr) / dpr;
    const y = Math.round((cy - bmp.h / 2) * dpr) / dpr;
    ctx.drawImage(bmp.canvas, x, y, bmp.canvas.width / dpr, bmp.canvas.height / dpr);
}

export function hasLiveComments(comments: {removed?: boolean}[] | undefined): boolean {
    if (!comments) return false;
    for (const c of comments) if (!c.removed) return true;
    return false;
}

export function liveCommentCount(comments: {removed?: boolean}[] | undefined): number {
    let n = 0;
    if (comments) for (const c of comments) if (!c.removed) n++;
    return n;
}
