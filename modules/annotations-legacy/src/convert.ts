/**
 * `OSDAnnotations.Convertor`, `OSDAnnotations.PolygonUtilities` and the magic
 * wand's contour tracer, over the format registry and the engine's geometry.
 */
import {gl, glStatics} from "./env";
import {LOG} from "./log";

const io = (): any => (globalThis as any).IO_PIPELINE;

/** The domain of annotation data in `IO_PIPELINE.formats`: the engine's. */
function domain(): string {
    return glStatics().DOMAIN ?? "annotations";
}

export class Convertor {
    static get DOMAIN(): string { return domain(); }

    static traits(format: string): Record<string, unknown> {
        return io()?.formats?.get?.(domain(), format)?.traits ?? {};
    }

    static get formats(): string[] {
        return (io()?.formats?.list?.(domain()) ?? []).map((f: any) => f.id);
    }

    static get CONVERTERS(): Record<string, unknown> {
        LOG.deprecated("Convertor.CONVERTERS", "IO_PIPELINE.formats.list(domain)");
        return Object.fromEntries((io()?.formats?.list?.(domain()) ?? []).map((f: any) => [f.id, f]));
    }

    static get(format: string): unknown {
        const f = io()?.formats?.get?.(domain(), format);
        if (!f) throw `Invalid format ${format}!`;
        return f;
    }

    static getSuffix(format: string): string {
        return io()?.formats?.get?.(domain(), format)?.extensions?.[0] ?? ".json";
    }

    static detectFromFilename(name: string): string | undefined {
        const lower = String(name || "").toLowerCase();
        let best: {id: string; len: number} | undefined;
        for (const f of io()?.formats?.list?.(domain()) ?? []) {
            for (const ext of f.extensions ?? []) {
                if (lower.endsWith(ext) && (!best || ext.length > best.len)) best = {id: f.id, len: ext.length};
            }
        }
        return best?.id;
    }

    static filterUnusedPresets(objects: any[], presets: any[]): any[] {
        const used = new Set((objects || []).map(o => o?.presetID));
        return (presets || []).filter(p => used.has(p?.presetID));
    }

    /**
     * Register a two-stage convertor class written for the fabric engine
     * (`new C(context, options)` with `encodePartial(annotations, presets)`,
     * a static `encodeFinalize(format, parts)`, and `decode(data)`). It is served
     * as a format of the engine's domain, speaking the fabric model.
     */
    static register(format: string, Convertor_: any) {
        LOG.deprecated("OSDAnnotations.Convertor.register", "IO_PIPELINE.formats.register({domain, id, encode, decode})");
        if (typeof format !== "string" || typeof Convertor_ !== "function") return;
        const engine = gl();
        const descriptor = {
            id: format,
            title: Convertor_.title ?? format,
            description: Convertor_.description,
            extensions: [Convertor_.suffix ?? ".json"].filter(Boolean),
            encode: async (model: any, fctx: any) => {
                const inst = new Convertor_(fctx?.context, fctx?.options ?? {});
                const parts = await inst.encodePartial(() => model.objects ?? [], () => model.presets ?? []);
                return typeof Convertor_.encodeFinalize === "function" ? Convertor_.encodeFinalize(format, parts) : parts;
            },
            decode: async (data: unknown, fctx: any) => new Convertor_(fctx?.context, fctx?.options ?? {}).decode(data),
        };
        if (engine?.registerNativeFormat) return engine.registerNativeFormat(descriptor);
        // The engine is not on the page yet (a codec loading first): the registry's model adapter wraps it later.
        return io()?.formats?.register?.({...descriptor, domain: domain()});
    }

    static async encodePartial(format: string, context: any, ...args: unknown[]): Promise<unknown> {
        LOG.deprecated("Convertor.encodePartial", "IO_PIPELINE.formats.encode");
        void args;
        const layer = gl()?.layerFor?.(context?.viewer);
        return layer ? gl().encode(layer, format) : undefined;
    }

    static encodeFinalize(_format: string, data: unknown): unknown {
        return data;
    }

    static async decode(format: string, data: unknown, context?: any): Promise<unknown> {
        LOG.deprecated("Convertor.decode", "IO_PIPELINE.formats.decode");
        const out = await io()?.formats?.decode?.(domain(), format, data, {context});
        return out?.model;
    }
}

type Pt = {x: number; y: number};
const flat = (pts: Pt[]): number[] => { const a: number[] = []; for (const p of pts || []) a.push(p.x, p.y); return a; };
const unflat = (r: ArrayLike<number>): Pt[] => { const a: Pt[] = []; for (let i = 0; i + 1 < r.length; i += 2) a.push({x: r[i], y: r[i + 1]}); return a; };

export const PolygonUtilities = {
    simplify(points: Pt[], tolerance = 1): Pt[] {
        const s = glStatics().geometry?.simplify;
        return s ? unflat(s(flat(points), tolerance)) : points;
    },
    simplifyQuality(points: Pt[], quality = 1): Pt[] {
        return PolygonUtilities.simplify(points, Math.max(0.1, 1 / Math.max(0.01, quality)));
    },
    polygonArea(points: Pt[]): number {
        return Math.abs(glStatics().geometry?.signedArea?.(flat(points)) ?? 0);
    },
    approximatePolygonArea(points: Pt[]): number { return PolygonUtilities.polygonArea(points); },
    getBoundingBox(points: Pt[]): {x: number; y: number; width: number; height: number} {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of points || []) {
            minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
            minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
        }
        return Number.isFinite(minX) ? {x: minX, y: minY, width: maxX - minX, height: maxY - minY} : {x: 0, y: 0, width: 0, height: 0};
    },
    intersectAABB(a: any, b: any): boolean {
        return !(a.x + a.width < b.x || b.x + b.width < a.x || a.y + a.height < b.y || b.y + b.height < a.y);
    },
    polygonsIntersect(p1: Pt[], p2: Pt[]): boolean {
        const inRing = glStatics().geometry?.pointInRing;
        if (!inRing) return false;
        const a = flat(p1), b = flat(p2);
        if (p1.some(p => inRing(p.x, p.y, b)) || p2.some(p => inRing(p.x, p.y, a))) return true;
        // edge crossings
        const seg = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) => {
            const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
            if (!d) return false;
            const u = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d;
            const v = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
            return u >= 0 && u <= 1 && v >= 0 && v <= 1;
        };
        for (let i = 0; i < p1.length; i++) {
            const A = p1[i], B = p1[(i + 1) % p1.length];
            for (let j = 0; j < p2.length; j++) {
                const C = p2[j], D = p2[(j + 1) % p2.length];
                if (seg(A.x, A.y, B.x, B.y, C.x, C.y, D.x, D.y)) return true;
            }
        }
        return false;
    },
};

/** `OSDAnnotations.makeMagicWand()`: only the contour tracer survives (the tool is the engine's). */
export function makeMagicWand() {
    return {
        /** Outlines of a binary mask `{width, height, data}`: `[{inner, points: [{x, y}]}]`, mask pixel space. */
        traceContours(mask: {width?: number; height?: number; w?: number; h?: number; data: ArrayLike<number>}) {
            const B = glStatics().brush, G = glStatics().geometry;
            const w = mask.width ?? mask.w ?? 0, h = mask.height ?? mask.h ?? 0;
            const data = mask.data instanceof Uint8Array ? mask.data : Uint8Array.from(mask.data as any);
            const rings: number[][] = B?.traceMask?.({w, h, data, x0: 0, y0: 0, cell: 1}) ?? [];
            const depths: number[] = G?.ringDepths?.(rings) ?? rings.map(() => 0);
            return rings.map((r, i) => ({inner: depths[i] % 2 === 1, points: unflat(r)}));
        },
    };
}
